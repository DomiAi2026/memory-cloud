import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readAutoUpdateState, readPreviousHealthy } from "./auto-update-state.js";
import {
  readSwapRecoveryIntent,
  recoverInterruptedSwapIfNeeded,
  restartUserService,
  startUserService,
  stopUserService,
  swapRecoveryIntentPath,
  writeSwapRecoveryIntent,
} from "./service-install.js";
import { waitForRuntimeProcess } from "./runtime-launcher.js";
import {
  disableRuntimeService,
  enableRuntimeService,
  runtimeServiceEnabled,
} from "./service-ownership.js";
import { planUserService, runtimeInstallLayout } from "./service-plan.js";
import { EventEmitter } from "node:events";
import {
  pendingSwapJobPath,
  readAndValidatePendingSwapJob,
  runSwapHelper,
  spawnDetachedSwapHelper,
  writePendingSwapJob,
} from "./swap-helper.js";
import { acquireUpgradeLock, releaseUpgradeLock } from "./upgrade-lock.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "memcloud-swap-test-"));
  await chmod(root, 0o700);
  roots.push(root);
  const installRoot = path.join(root, "install");
  const dataDir = path.join(root, "data");
  const home = path.join(root, "home");
  const versions = path.join(installRoot, "versions");
  await mkdir(versions, { recursive: true, mode: 0o700 });
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(path.join(versions, "0.20.2-b71-darwin-arm64"), { mode: 0o700 });
  await mkdir(path.join(versions, "0.21.0-b72-darwin-arm64"), { mode: 0o700 });
  await mkdir(path.join(versions, "0.19.0-b60-darwin-arm64"), { mode: 0o700 });
  await symlink("versions/0.20.2-b71-darwin-arm64", path.join(installRoot, "current"), "dir");
  await enableRuntimeService(dataDir);

  const jobPath = await writePendingSwapJob(dataDir, {
    schema_version: 1,
    install_root: installRoot,
    data_dir: dataDir,
    home,
    platform: "darwin",
    arch: "arm64",
    target_dir_name: "0.21.0-b72-darwin-arm64",
    target_version: "0.21.0",
    target_build_number: 72,
    previous_dir_name: "0.20.2-b71-darwin-arm64",
    previous_version: "0.20.2",
    previous_build_number: 71,
    cloud_base_url: "https://cloud.example.test",
    created_at: "2026-12-01T12:00:00.000Z",
    uid: 501,
  });

  return { root, installRoot, dataDir, home, versions, jobPath };
}

describe("swap-helper", () => {
  it("rejects path traversal, symlinks, and non-0600 pending-swap.json", async () => {
    const { dataDir, installRoot, home, versions } = await makeFixture();
    const evilJob = path.join(dataDir, "evil.json");
    await writeFile(
      evilJob,
      JSON.stringify({
        schema_version: 1,
        install_root: installRoot,
        data_dir: dataDir,
        home,
        platform: "darwin",
        arch: "arm64",
        target_dir_name: "../escape",
        target_version: "0.21.0",
        target_build_number: 72,
        previous_dir_name: null,
        previous_version: null,
        previous_build_number: null,
        cloud_base_url: null,
        created_at: "2026-12-01T12:00:00.000Z",
      }),
      { mode: 0o600 },
    );
    await expect(readAndValidatePendingSwapJob(evilJob)).rejects.toThrow(
      "pending_swap_invalid",
    );

    const symTarget = path.join(versions, "sym-version");
    const outside = await mkdtemp(path.join(os.tmpdir(), "memcloud-sym-"));
    roots.push(outside);
    await symlink(outside, symTarget);
    const symJob = path.join(dataDir, "symjob.json");
    await writeFile(
      symJob,
      JSON.stringify({
        schema_version: 1,
        install_root: installRoot,
        data_dir: dataDir,
        home,
        platform: "darwin",
        arch: "arm64",
        target_dir_name: "sym-version",
        target_version: "0.21.0",
        target_build_number: 72,
        previous_dir_name: null,
        previous_version: null,
        previous_build_number: null,
        cloud_base_url: null,
        created_at: "2026-12-01T12:00:00.000Z",
      }),
      { mode: 0o600 },
    );
    await expect(readAndValidatePendingSwapJob(symJob)).rejects.toThrow(
      "pending_swap_target_unsafe",
    );

    if (process.platform !== "win32") {
      await chmod(pendingSwapJobPath(dataDir), 0o644);
      await expect(
        readAndValidatePendingSwapJob(pendingSwapJobPath(dataDir)),
      ).rejects.toThrow("pending_swap_unsafe");
    }

    const linkJob = path.join(dataDir, "link-job.json");
    await symlink(evilJob, linkJob);
    await expect(readAndValidatePendingSwapJob(linkJob)).rejects.toThrow(
      "pending_swap_unsafe",
    );
  });

  it("flips current, migrates, verifies health, writes previous-healthy, clears intent, runs GC, and reports", async () => {
    const { installRoot, dataDir, jobPath } = await makeFixture();
    const events: string[] = [];
    const reports: unknown[] = [];
    let intentSeenDuringStop = false;

    const result = await runSwapHelper(jobPath, {
      stopService: async () => {
        events.push("stop");
        const intent = await readSwapRecoveryIntent(dataDir);
        intentSeenDuringStop = intent?.service_was_enabled === true;
        return { wasEnabled: true };
      },
      startService: async () => {
        events.push("start");
      },
      runMigration: async () => {
        events.push("migrate");
        return { state: "not_required" };
      },
      waitForReady: async () => {
        events.push("wait");
      },
      readToken: () => "tok-123",
      reportStatus: async (params) => {
        reports.push(params.status);
      },
    });

    expect(result).toEqual({ ok: true, outcome: "updated", errorCode: null });
    expect(intentSeenDuringStop).toBe(true);
    expect(events).toEqual(["stop", "migrate", "start", "wait"]);
    expect(await readlink(path.join(installRoot, "current"))).toBe(
      "versions/0.21.0-b72-darwin-arm64",
    );
    expect(await readPreviousHealthy(installRoot)).toMatchObject({
      version_dir_name: "0.20.2-b71-darwin-arm64",
      version: "0.20.2",
      build_number: 71,
    });
    const state = await readAutoUpdateState(dataDir);
    expect(state.last_result).toBe("updated");
    expect(state.skipped_bad_version).toBeNull();
    expect(state.last_error_code).toBeNull();
    expect(state.failure_streak).toBe(0);
    // Intent and job removed after verified startup.
    expect(await lstat(swapRecoveryIntentPath(dataDir)).catch(() => null)).toBeNull();
    expect(await lstat(jobPath).catch(() => null)).toBeNull();
    // Obsolete version was garbage collected while current + previous remain.
    expect(
      await lstat(path.join(installRoot, "versions", "0.19.0-b60-darwin-arm64")).catch(
        () => null,
      ),
    ).toBeNull();
    expect(reports).toEqual([
      {
        connector_version: "0.21.0",
        connector_build_number: 72,
        auto_update_enabled: true,
        update_state: "up_to_date",
        update_target_version: null,
        update_target_build_number: null,
        update_error_code: null,
      },
    ]);
  });

  it("rolls back automatically on pre-migration start failure without deleting target dir", async () => {
    const { installRoot, dataDir, jobPath } = await makeFixture();
    let startCalls = 0;
    const reports: Array<{ update_state: string; update_error_code?: string | null }> = [];

    const result = await runSwapHelper(jobPath, {
      stopService: async () => ({ wasEnabled: true }),
      startService: async () => {
        startCalls += 1;
      },
      runMigration: async () => ({ state: "not_required" }),
      waitForReady: async () => {
        if (startCalls === 1) {
          throw new Error("new_version_timeout");
        }
      },
      readToken: () => "tok-123",
      reportStatus: async (params) => {
        reports.push(params.status);
      },
    });

    expect(result).toEqual({
      ok: false,
      outcome: "rolled_back",
      errorCode: "new_version_timeout",
    });
    expect(await readlink(path.join(installRoot, "current"))).toBe(
      "versions/0.20.2-b71-darwin-arm64",
    );
    // Target directory MUST NOT be deleted inside the helper (Windows locks helper binary).
    expect(
      (await lstat(path.join(installRoot, "versions", "0.21.0-b72-darwin-arm64"))).isDirectory(),
    ).toBe(true);
    const state = await readAutoUpdateState(dataDir);
    expect(state.last_result).toBe("rolled_back");
    expect(state.skipped_bad_version).toMatchObject({
      version: "0.21.0",
      build_number: 72,
      error_code: "new_version_timeout",
    });
    expect(await lstat(swapRecoveryIntentPath(dataDir)).catch(() => null)).toBeNull();
    expect(reports[0]).toMatchObject({
      connector_version: "0.20.2",
      connector_build_number: 71,
      update_state: "failed",
      update_target_version: "0.21.0",
      update_target_build_number: 72,
      update_error_code: "new_version_timeout",
    });
  });

  it("refuses rollback when migration cutover already happened or migration deferred", async () => {
    const f1 = await makeFixture();
    const r1 = await runSwapHelper(f1.jobPath, {
      stopService: async () => ({ wasEnabled: true }),
      startService: async () => undefined,
      runMigration: async () => ({ state: "cutover" }),
      waitForReady: async () => {
        throw new Error("post_migration_crash");
      },
      readToken: () => "tok-123",
      reportStatus: async () => undefined,
    });
    expect(r1).toEqual({
      ok: false,
      outcome: "failed",
      errorCode: "post_migration_crash",
    });
    // Must stay on target version after cutover!
    expect(await readlink(path.join(f1.installRoot, "current"))).toBe(
      "versions/0.21.0-b72-darwin-arm64",
    );

    const f2 = await makeFixture();
    const startSpy = vi.fn();
    const r2 = await runSwapHelper(f2.jobPath, {
      stopService: async () => ({ wasEnabled: true }),
      startService: startSpy,
      runMigration: async () => ({ state: "deferred", code: "sdk_migration_incomplete" }),
      waitForReady: async () => undefined,
      readToken: () => "tok-123",
      reportStatus: async () => undefined,
    });
    expect(r2).toEqual({
      ok: false,
      outcome: "failed",
      errorCode: "sdk_migration_incomplete",
    });
    expect(startSpy).not.toHaveBeenCalled();
    expect(await readlink(path.join(f2.installRoot, "current"))).toBe(
      "versions/0.21.0-b72-darwin-arm64",
    );
  });

  it("stopUserService/startUserService/restartUserService accept proxy-stripped plan & record recovery intent", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "memcloud-svc-proxy-"));
    await chmod(root, 0o700);
    roots.push(root);
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(root, "install");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await enableRuntimeService(dataDir);

    const layout = runtimeInstallLayout({
      platform: "darwin",
      home,
      installRoot,
      dataDir,
    });
    // Installed WITHOUT proxy env vars.
    const installedPlan = planUserService(layout, { uid: 501, environment: {} });
    await mkdir(path.dirname(installedPlan.service_file!.path), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(
      installedPlan.service_file!.path,
      installedPlan.service_file!.content,
      { mode: 0o600 },
    );

    const cmds: string[][] = [];
    const runCommand = async (cmd: readonly string[]) => {
      cmds.push([...cmd]);
    };
    const proxyEnv = { HTTPS_PROXY: "http://127.0.0.1:7890" };

    // Stop while HTTPS_PROXY is present in env -> still verifies exact withoutProxy shape!
    const stopped = await stopUserService(layout, {
      uid: 501,
      platform: "darwin",
      environment: proxyEnv,
      disableMarker: true,
      recordRecoveryIntent: true,
      runCommand,
    });
    expect(stopped.wasEnabled).toBe(true);
    expect(await runtimeServiceEnabled(dataDir)).toBe(false);
    expect(await readSwapRecoveryIntent(dataDir)).toMatchObject({
      service_was_enabled: true,
    });

    await startUserService(layout, {
      uid: 501,
      platform: "darwin",
      environment: proxyEnv,
      enableMarker: true,
      clearRecoveryIntent: true,
      runCommand,
    });
    expect(await runtimeServiceEnabled(dataDir)).toBe(true);
    expect(await readSwapRecoveryIntent(dataDir)).toBeNull();

    await restartUserService(layout, {
      uid: 501,
      platform: "darwin",
      environment: proxyEnv,
      runCommand,
    });
    expect(cmds.length).toBe(3);

    // Tampered plist must still fail closed!
    await writeFile(
      installedPlan.service_file!.path,
      `${installedPlan.service_file!.content}\n`,
      { mode: 0o600 },
    );
    await expect(
      stopUserService(layout, {
        uid: 501,
        platform: "darwin",
        environment: proxyEnv,
        runCommand,
      }),
    ).rejects.toThrow("runtime_service_file_modified");
  });

  it("retries UpgradeLockBusyError during brief handoff overlap", async () => {
    const { dataDir, jobPath } = await makeFixture();
    const held = await acquireUpgradeLock(dataDir, {
      pid: process.pid,
      processIsAlive: () => true,
    });
    const timer = setTimeout(() => {
      void releaseUpgradeLock(held);
    }, 30);

    try {
      const result = await runSwapHelper(jobPath, {
        lockRetryTimeoutMs: 2_000,
        lockRetryDelayMs: 15,
        stopService: async () => ({ wasEnabled: true }),
        startService: async () => undefined,
        runMigration: async () => ({ state: "not_required" }),
        waitForReady: async () => undefined,
        readToken: () => null,
      });
      expect(result).toEqual({ ok: true, outcome: "updated", errorCode: null });
    } finally {
      clearTimeout(timer);
      await releaseUpgradeLock(held).catch(() => undefined);
    }
  });

  it("reports failed (not rolled_back) and keeps recovery intent when rollback fails", async () => {
    const { dataDir, jobPath } = await makeFixture();
    const reports: Array<{
      connector_version: string;
      connector_build_number: number | null;
      update_state: string;
    }> = [];
    const result = await runSwapHelper(jobPath, {
      stopService: async () => ({ wasEnabled: true }),
      startService: async () => undefined,
      runMigration: async () => ({ state: "not_required" }),
      flipCurrent: async (opts) => {
        if (opts.targetDirName === "0.20.2-b71-darwin-arm64") {
          throw new Error("rollback_flip_failed");
        }
      },
      waitForReady: async () => {
        throw new Error("new_version_timeout");
      },
      readToken: () => "tok-123",
      reportStatus: async (params) => {
        reports.push(params.status);
      },
    });
    expect(result).toEqual({
      ok: false,
      outcome: "failed",
      errorCode: "new_version_timeout",
    });
    const state = await readAutoUpdateState(dataDir);
    expect(state.last_result).toBe("failed");
    expect(state.skipped_bad_version?.build_number).toBe(72);
    expect((await readSwapRecoveryIntent(dataDir))?.service_was_enabled).toBe(true);
    // Flip back failed -> must NOT falsely claim previous_version is active.
    expect(reports[0]).toMatchObject({
      connector_version: "0.21.0",
      connector_build_number: 72,
      update_state: "failed",
    });
  });

  it("clears recovery intent when stopService fails before disabling enable marker", async () => {
    const { dataDir, jobPath } = await makeFixture();
    const result = await runSwapHelper(jobPath, {
      stopService: async () => {
        throw new Error("stop_failed_early");
      },
      readToken: () => null,
    });
    expect(result).toEqual({
      ok: false,
      outcome: "failed",
      errorCode: "stop_failed_early",
    });
    expect(await readSwapRecoveryIntent(dataDir)).toBeNull();
  });

  it("rejects invalid optional fields and non-loopback http cloud URL in pending-swap.json", async () => {
    const { dataDir, installRoot, home } = await makeFixture();
    const base = {
      schema_version: 1 as const,
      install_root: installRoot,
      data_dir: dataDir,
      home,
      platform: "darwin" as const,
      arch: "arm64",
      target_dir_name: "0.21.0-b72-darwin-arm64",
      target_version: "0.21.0",
      target_build_number: 72,
      previous_dir_name: null,
      previous_version: null,
      previous_build_number: null,
      cloud_base_url: null,
      created_at: "2026-12-01T12:00:00.000Z",
    };
    await expect(
      writePendingSwapJob(
        dataDir,
        { ...base, cloud_base_url: "http://evil.example.test" },
        { allowLoopbackHttp: true },
      ),
    ).rejects.toThrow("pending_swap_invalid");
    await expect(
      writePendingSwapJob(dataDir, { ...base, local_app_data: "relative/dir" }),
    ).rejects.toThrow("pending_swap_invalid");
    await expect(
      writePendingSwapJob(dataDir, { ...base, xdg_config_home: "relative/xdg" }),
    ).rejects.toThrow("pending_swap_invalid");
    await expect(
      writePendingSwapJob(dataDir, { ...base, uid: -1 }),
    ).rejects.toThrow("pending_swap_invalid");
    // Linux root uid === 0 is valid in pending-swap.json.
    const rootJobPath = await writePendingSwapJob(dataDir, {
      ...base,
      platform: "linux",
      arch: "x64",
      uid: 0,
    });
    const parsedRootJob = await readAndValidatePendingSwapJob(rootJobPath);
    expect(parsedRootJob.uid).toBe(0);
    await expect(
      writePendingSwapJob(dataDir, {
        ...base,
        core_port_override: 9500,
        broker_port_override: 9500,
      }),
    ).rejects.toThrow("pending_swap_invalid");
    await expect(
      writePendingSwapJob(dataDir, { ...base, core_port_override: 80 }),
    ).rejects.toThrow("pending_swap_invalid");
  });

  it("handles async child spawn error cleanly without crashing parent", async () => {
    const { installRoot, jobPath } = await makeFixture();
    const versionDir = path.join(installRoot, "versions", "0.21.0-b72-darwin-arm64");
    await mkdir(path.join(versionDir, "bin"), { recursive: true, mode: 0o700 });
    await mkdir(path.join(versionDir, "runtime"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(versionDir, "bin", "node"), "", { mode: 0o700 });
    await writeFile(path.join(versionDir, "runtime", "runtime.cjs"), "", { mode: 0o600 });

    const fakeChild = Object.assign(new EventEmitter(), {
      pid: undefined,
      unref: vi.fn(),
    });
    const spawnImpl = vi.fn((_cmd, _args, opts: { shell?: boolean }) => {
      expect(opts.shell).toBe(false);
      setImmediate(() => fakeChild.emit("error", new Error("ENOENT")));
      return fakeChild as never;
    });

    await expect(
      spawnDetachedSwapHelper({
        newVersionDir: versionDir,
        jobPath,
        platform: "darwin",
        spawnImpl: spawnImpl as never,
      }),
    ).rejects.toThrow("ENOENT");
    expect(fakeChild.unref).not.toHaveBeenCalled();
  });

  it("uses systemd-run --user --scope on Linux when user systemd is active and falls back to direct node spawn on ENOENT", async () => {
    const { installRoot, jobPath } = await makeFixture();
    const versionDir = path.join(installRoot, "versions", "0.21.0-b72-darwin-arm64");
    await mkdir(path.join(versionDir, "bin"), { recursive: true, mode: 0o700 });
    await mkdir(path.join(versionDir, "runtime"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(versionDir, "bin", "node"), "", { mode: 0o700 });
    await writeFile(path.join(versionDir, "runtime", "runtime.cjs"), "", { mode: 0o600 });

    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const spawnOk = vi.fn((cmd: string, args: readonly string[]) => {
      calls.push({ cmd, args });
      const child = Object.assign(new EventEmitter(), {
        pid: 4242,
        unref: vi.fn(),
      });
      setImmediate(() => child.emit("spawn"));
      return child as never;
    });
    const scoped = await spawnDetachedSwapHelper({
      newVersionDir: versionDir,
      jobPath,
      platform: "linux",
      canUseUserSystemd: async () => true,
      spawnImpl: spawnOk as never,
    });
    expect(scoped.pid).toBe(4242);
    expect(calls[0]?.cmd).toBe("systemd-run");
    expect(calls[0]?.args.slice(0, 4)).toEqual([
      "--user",
      "--scope",
      "--quiet",
      "--",
    ]);

    // Fallback when systemd-run fails with ENOENT before spawn.
    const fbCalls: string[] = [];
    const spawnFallback = vi.fn((cmd: string) => {
      fbCalls.push(cmd);
      const child = Object.assign(new EventEmitter(), {
        pid: 5151,
        unref: vi.fn(),
      });
      if (cmd === "systemd-run") {
        setImmediate(() => child.emit("error", Object.assign(new Error("ENOENT"), { code: "ENOENT" })));
      } else {
        setImmediate(() => child.emit("spawn"));
      }
      return child as never;
    });
    const direct = await spawnDetachedSwapHelper({
      newVersionDir: versionDir,
      jobPath,
      platform: "linux",
      canUseUserSystemd: async () => true,
      spawnImpl: spawnFallback as never,
    });
    expect(direct.pid).toBe(5151);
    expect(fbCalls).toEqual(["systemd-run", path.join(versionDir, "bin", "node")]);
  });

  it("captures previousInstanceId before stop and verifies restarted Runtime has a new instance_id", async () => {
    const { dataDir, jobPath } = await makeFixture();
    await writeFile(
      path.join(dataDir, "runtime-service.json"),
      JSON.stringify({
        schema_version: 1,
        service: "one-memory-runtime",
        status: "running",
        instance_id: "old-inst-1",
        pid: 4321,
        core_port: 8765,
        started_at: "now",
      }),
      { mode: 0o600 },
    );
    let observedPrevId: string | undefined;
    const res = await runSwapHelper(jobPath, {
      stopService: async () => ({ wasEnabled: true }),
      startService: async () => undefined,
      runMigration: async () => ({ state: "not_required" }),
      waitForReady: async (opts) => {
        observedPrevId = opts.previousInstanceId;
      },
      readToken: () => null,
    });
    expect(res).toEqual({ ok: true, outcome: "updated", errorCode: null });
    expect(observedPrevId).toBe("old-inst-1");

    // Verify waitForRuntimeProcess refuses to attach to previousInstanceId and resolves on a new instance_id.
    await writeFile(path.join(dataDir, "runtime-token"), "tok", { mode: 0o600 });
    let currentInstance = "old-inst-1";
    const writeReceipts = async (inst: string) => {
      await writeFile(
        path.join(dataDir, "runtime.json"),
        JSON.stringify({
          schema_version: 1,
          service: "one-memory-core",
          instance_id: inst,
          pid: 1234,
          parent_pid: 4321,
          host: "127.0.0.1",
          port: 8765,
          started_at: "now",
        }),
      );
      await writeFile(
        path.join(dataDir, "runtime-service.json"),
        JSON.stringify({
          schema_version: 1,
          service: "one-memory-runtime",
          status: "running",
          instance_id: inst,
          pid: 4321,
          core_port: 8765,
          started_at: "now",
        }),
        { mode: 0o600 },
      );
    };
    await writeReceipts(currentInstance);
    let polls = 0;
    await waitForRuntimeProcess({
      dataDir,
      attempts: 10,
      delayMs: 5,
      processIsAlive: () => true,
      previousInstanceId: "old-inst-1",
      probeIdentity: async () => {
        polls += 1;
        const matchedInstance = currentInstance;
        if (polls === 2) {
          currentInstance = "new-inst-2";
          await writeReceipts(currentInstance);
        }
        return {
          status: "ok",
          service: "one-memory-core",
          version: "0.21.0",
          instance_id: matchedInstance,
        };
      },
    });
    expect(polls).toBe(3);
  });

  it("reverts cloud status on UpgradeLockBusyError and recovers interrupted swap intent", async () => {
    const { dataDir, jobPath } = await makeFixture();
    const held = await acquireUpgradeLock(dataDir, {
      pid: process.pid,
      processIsAlive: () => true,
    });
    const reports: unknown[] = [];
    try {
      const busy = await runSwapHelper(jobPath, {
        lockRetryTimeoutMs: 10,
        lockRetryDelayMs: 5,
        readToken: () => "tok-busy",
        reportStatus: async (params) => {
          reports.push(params.status);
        },
      });
      expect(busy).toEqual({
        ok: false,
        outcome: "skipped_busy",
        errorCode: "upgrade_lock_busy",
      });
      expect(reports[0]).toMatchObject({
        connector_version: "0.20.2",
        connector_build_number: 71,
        update_state: "update_available",
      });
      expect(await lstat(jobPath).catch(() => null)).toBeNull();
    } finally {
      await releaseUpgradeLock(held);
    }

    // Crash-recovery intent consumer restores enable marker once lock is free.
    await disableRuntimeService(dataDir);
    await writeSwapRecoveryIntent(dataDir, {
      schema_version: 1,
      created_at: new Date().toISOString(),
      service_was_enabled: true,
    });
    expect(await recoverInterruptedSwapIfNeeded(dataDir)).toBe(true);
    expect(await runtimeServiceEnabled(dataDir)).toBe(true);
    expect(await readSwapRecoveryIntent(dataDir)).toBeNull();
  });
});
