import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readAutoUpdateState,
  writeAutoUpdateState,
} from "./auto-update-state.js";
import {
  checkCoreIdle,
  fetchConnectorUpdatePolicy,
  isAppManagedRuntime,
  reportConnectorStatusOnce,
  resolveInstallRootFromRuntime,
  resolveLocalBuildInfo,
  runAutoUpdateCheckOnce,
  type SimpleHttpRequest,
  startAutoUpdater,
} from "./auto-updater.js";
import type { RuntimeReleaseManifest } from "./release-download.js";
import type { RuntimeCliConfig } from "./runtime-cli.js";
import { claimRuntimeServiceForApp, claimRuntimeServiceForCli } from "./service-ownership.js";
import { recordSdkMigrationBlock } from "./sdk-migration-log.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeManagedFixture(options: {
  manifestBuild?: number | null;
  manifestVersion?: string;
  includeCurrentManifest?: boolean;
  owner?: "cli" | "app";
  cloudBaseUrl?: string;
  token?: string;
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "memcloud-updater-test-"));
  await chmod(root, 0o700);
  roots.push(root);
  const installRoot = path.join(root, "install");
  const dataDir = path.join(root, "data");
  const home = path.join(root, "home");
  const versionDir = path.join(installRoot, "versions", "0.20.2-b71-linux-x64");
  await mkdir(path.join(versionDir, "runtime"), { recursive: true, mode: 0o700 });
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await mkdir(home, { recursive: true, mode: 0o700 });
  await symlink("versions/0.20.2-b71-linux-x64", path.join(installRoot, "current"), "dir");

  if (options.includeCurrentManifest !== false) {
    const manifest: Record<string, unknown> = {
      schema_version: 1,
      product: "memcloud-runtime",
      version: options.manifestVersion ?? "0.20.2",
      platform: "linux",
      arch: "x64",
      files: {},
    };
    if (options.manifestBuild !== null) {
      manifest.build_number = options.manifestBuild ?? 71;
    }
    await writeFile(path.join(versionDir, "manifest.json"), JSON.stringify(manifest));
  }

  if (options.owner === "app") {
    await claimRuntimeServiceForApp({
      dataDir,
      appBundle: "/Applications/MemHub.app",
      appExecutable: "/Applications/MemHub.app/Contents/MacOS/MemHub",
    });
  } else if (options.owner === "cli") {
    await claimRuntimeServiceForCli(dataDir);
  }

  const cloudBaseUrl = options.cloudBaseUrl ?? "https://cloud.example.test";
  await writeFile(
    path.join(dataDir, "cloud-config.json"),
    JSON.stringify({ schema_version: 1, base_url: cloudBaseUrl }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(dataDir, "cloud-credential.json"),
    JSON.stringify({
      base_url: cloudBaseUrl,
      device_token: options.token ?? "dev-token-1",
    }),
    { mode: 0o600 },
  );

  const config: RuntimeCliConfig = {
    dataDir,
    runtimeEntry: path.join(versionDir, "runtime", "runtime.cjs"),
    coreCommand: path.join(versionDir, "core", "memcloud-core"),
    coreArgs: ["serve"],
    webDirectory: path.join(versionDir, "web"),
    mcpEntryPath: path.join(versionDir, "host-bridge", "mcp.cjs"),
    recallCliPath: path.join(versionDir, "host-bridge", "recall-cli.cjs"),
    syncHookAssetsDirectory: path.join(versionDir, "host-bridge", "sync-hook"),
    nodeCommand: path.join(versionDir, "bin", "node"),
    hostHome: home,
  };

  return { root, installRoot, dataDir, home, versionDir, config, cloudBaseUrl };
}

function releaseManifest(buildNumber: number, version = "0.21.0"): RuntimeReleaseManifest {
  return {
    schema_version: 1,
    product: "memcloud-release",
    version,
    build_number: buildNumber,
    git_commit: "a".repeat(40),
    channel: "stable",
    cli_protocol: 1,
    supported_runtime_protocol: { min: 1, max: 1 },
    runtime_protocol: 1,
    supported_cli_protocol: { min: 1, max: 1 },
    published_at: "2026-12-01T12:00:00Z",
    artifacts: [
      {
        kind: "runtime",
        platform: "linux",
        arch: "x64",
        format: "tar.gz",
        filename: `memcloud-runtime-v${version}-linux-x64.tar.gz`,
        url: "runtime.tar.gz",
        bytes: 100,
        unpacked_bytes: 1000,
        sha256: "b".repeat(64),
        runtime_manifest_schema: 1,
      },
    ],
  };
}

function policyPayload(enabled = true) {
  return {
    auto_update_enabled: enabled,
    pause_note: enabled ? "" : "emergency pause",
    channel: "stable",
    manifest_url: "https://dl.example.test/releases/latest/release-manifest.json",
    fallback_manifest_urls: ["https://backup.example.test/release-manifest.json"],
    check_interval_min_seconds: 21600,
    check_interval_max_seconds: 43200,
    checked_at: "2026-12-01T12:00:00Z",
  };
}

describe("auto-updater", () => {
  it("disables itself completely for app-managed runtimes", async () => {
    const f = await makeManagedFixture({ owner: "app" });
    expect(await isAppManagedRuntime(f.config)).toBe(true);
    const httpSpy = vi.fn();
    const controller = await startAutoUpdater({
      config: f.config,
      environment: {},
      platform: "linux",
      arch: "x64",
      httpRequest: httpSpy,
    });
    expect(controller.enabled).toBe(false);
    expect(controller.disabledReason).toBe("skipped_app_managed");
    expect(httpSpy).not.toHaveBeenCalled();

    const fError = await makeManagedFixture({ owner: "cli" });
    expect(
      await isAppManagedRuntime({
        ...fError.config,
        hostRuntimeError: "host_runtime_current_changed",
      }),
    ).toBe(true);
  });

  it("derives install root without realpath stripping and handles build_number === 0", async () => {
    const f = await makeManagedFixture({ manifestBuild: 0, manifestVersion: "0.1.0" });
    const resolvedRoot = await resolveInstallRootFromRuntime(f.config, {}, "linux");
    expect(resolvedRoot).toBe(f.installRoot);

    const buildInfo = await resolveLocalBuildInfo(f.config, resolvedRoot, "linux");
    expect(buildInfo).toEqual({
      version: "0.1.0",
      buildNumber: 0,
      currentDirName: "0.20.2-b71-linux-x64",
    });

    // Unmanaged layout fails closed.
    const unmanagedRoot = path.join(f.root, "random", "runtime", "runtime.cjs");
    expect(
      await resolveInstallRootFromRuntime({ runtimeEntry: unmanagedRoot }, {}, "linux"),
    ).toBeNull();
  });

  it("fails closed when local build_number is unknown and skips false up_to_date report", async () => {
    const f = await makeManagedFixture({ manifestBuild: null });
    const reports: unknown[] = [];
    const httpRequest: SimpleHttpRequest = async (req) => {
      if (req.method === "PUT") {
        reports.push(req.body);
        return { status: 204, headers: {}, data: null };
      }
      throw new Error("should not fetch policy");
    };
    const outcome = await runAutoUpdateCheckOnce({
      config: f.config,
      environment: { MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      platform: "linux",
      arch: "x64",
      httpRequest,
    });
    expect(outcome.result).toBe("skipped_unknown_local_build");
    expect(reports).toEqual([]);
  });

  it("fails closed on policy #1 unreachable/paused and respects 401 stop + 429 Retry-After", async () => {
    const f = await makeManagedFixture();
    const resolveSpy = vi.fn();

    // Unreachable policy
    const rUnreach = await runAutoUpdateCheckOnce({
      config: f.config,
      environment: { MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      platform: "linux",
      arch: "x64",
      httpRequest: async () => {
        throw new Error("network_down");
      },
      resolveLatest: resolveSpy,
    });
    expect(rUnreach.result).toBe("skipped_policy_unreachable");
    expect(resolveSpy).not.toHaveBeenCalled();

    // Paused policy
    const rPaused = await runAutoUpdateCheckOnce({
      config: f.config,
      environment: { MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      platform: "linux",
      arch: "x64",
      httpRequest: async () => ({ status: 200, headers: {}, data: policyPayload(false) }),
      resolveLatest: resolveSpy,
    });
    expect(rPaused.result).toBe("skipped_paused");
    expect(resolveSpy).not.toHaveBeenCalled();

    // 429 Retry-After respected
    const r429 = await runAutoUpdateCheckOnce({
      config: f.config,
      environment: { MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      platform: "linux",
      arch: "x64",
      httpRequest: async () => ({
        status: 429,
        headers: { "retry-after": "3600" },
        data: null,
      }),
      resolveLatest: resolveSpy,
    });
    expect(r429.result).toBe("skipped_policy_unreachable");
    expect(r429.nextDelayMs).toBeGreaterThanOrEqual(3_600_000);

    // 401 stops loop cleanly
    const r401 = await runAutoUpdateCheckOnce({
      config: f.config,
      environment: { MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      platform: "linux",
      arch: "x64",
      httpRequest: async () => ({ status: 401, headers: {}, data: null }),
      resolveLatest: resolveSpy,
    });
    expect(r401.result).toBe("skipped_unauthorized");
    expect(r401.stopLoop).toBe(true);
  });

  it("re-checks policy #2 after download and aborts swap if paused mid-download", async () => {
    const f = await makeManagedFixture();
    let policyCalls = 0;
    const spawnSpy = vi.fn();
    const cleanupSpy = vi.fn(async () => undefined);
    const release = releaseManifest(72);

    const outcome = await runAutoUpdateCheckOnce({
      config: f.config,
      environment: { MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      platform: "linux",
      arch: "x64",
      httpRequest: async (req) => {
        if (req.method === "GET") {
          policyCalls += 1;
          return {
            status: 200,
            headers: {},
            data: policyPayload(policyCalls === 1),
          };
        }
        return { status: 204, headers: {}, data: null };
      },
      resolveLatest: async () => ({
        release,
        artifact: release.artifacts[0] as never,
        manifest_url: "https://dl.example.test/releases/latest/release-manifest.json",
        allowed_hosts: ["dl.example.test"],
      }),
      isCoreIdle: async () => ({ idle: true, reason: null }),
      acquireLatest: async () => ({
        release,
        artifact: release.artifacts[0] as never,
        temporary_root: f.root,
        distribution: f.versionDir,
        cleanup: cleanupSpy,
        [Symbol.asyncDispose]: cleanupSpy,
      }),
      stageVersion: async () => ({
        installRoot: f.installRoot,
        versionDirectory: path.join(f.installRoot, "versions", "0.21.0-b72-linux-x64"),
        versionDirName: "0.21.0-b72-linux-x64",
        version: "0.21.0",
        buildNumber: 72,
        createdVersion: true,
      }),
      spawnSwapHelper: spawnSpy,
    });

    expect(policyCalls).toBe(2);
    expect(outcome.result).toBe("skipped_paused");
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
  });

  it("skips bad version <= skipped_bad_version.build_number and upgrades on higher build", async () => {
    const f = await makeManagedFixture();
    await writeAutoUpdateState(f.dataDir, {
      schema_version: 1,
      enabled: true,
      last_checked_at: null,
      last_result: "rolled_back",
      available_version: "0.21.0",
      available_build_number: 72,
      last_error_code: "startup_failed",
      skipped_bad_version: {
        version: "0.21.0",
        build_number: 72,
        error_code: "startup_failed",
        recorded_at: "2026-12-01T12:00:00.000Z",
      },
      failure_streak: 1,
      next_check_at: null,
    });

    const acquireSpy = vi.fn();
    const r72 = releaseManifest(72, "0.21.0");
    const skipRes = await runAutoUpdateCheckOnce({
      config: f.config,
      environment: { MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      platform: "linux",
      arch: "x64",
      httpRequest: async () => ({ status: 200, headers: {}, data: policyPayload(true) }),
      resolveLatest: async () => ({
        release: r72,
        artifact: r72.artifacts[0] as never,
        manifest_url: "https://dl.example.test/releases/latest/release-manifest.json",
        allowed_hosts: ["dl.example.test"],
      }),
      acquireLatest: acquireSpy,
    });
    expect(skipRes.result).toBe("skipped_bad_version");
    expect(acquireSpy).not.toHaveBeenCalled();

    // Higher build 73 proceeds to stage & spawn detached helper.
    const r73 = releaseManifest(73, "0.21.1");
    const spawnSpy = vi.fn(async () => ({ pid: 9999 }));
    const upRes = await runAutoUpdateCheckOnce({
      config: f.config,
      environment: { MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      platform: "linux",
      arch: "x64",
      httpRequest: async () => ({ status: 200, headers: {}, data: policyPayload(true) }),
      resolveLatest: async () => ({
        release: r73,
        artifact: r73.artifacts[0] as never,
        manifest_url: "https://dl.example.test/releases/latest/release-manifest.json",
        allowed_hosts: ["dl.example.test"],
      }),
      isCoreIdle: async () => ({ idle: true, reason: null }),
      acquireLatest: async () => ({
        release: r73,
        artifact: r73.artifacts[0] as never,
        temporary_root: f.root,
        distribution: f.versionDir,
        cleanup: async () => undefined,
        [Symbol.asyncDispose]: async () => undefined,
      }),
      stageVersion: async () => ({
        installRoot: f.installRoot,
        versionDirectory: path.join(f.installRoot, "versions", "0.21.1-b73-linux-x64"),
        versionDirName: "0.21.1-b73-linux-x64",
        version: "0.21.1",
        buildNumber: 73,
        createdVersion: true,
      }),
      spawnSwapHelper: spawnSpy,
    });
    expect(upRes.result).toBe("updating");
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const saved = await readAutoUpdateState(f.dataDir);
    expect(saved.skipped_bad_version?.build_number).toBe(72);
  });

  it("enforces exact Core idle rules (ignores waiting_for_model/backlog/paused)", async () => {
    const f = await makeManagedFixture();
    await writeFile(
      path.join(f.dataDir, "runtime-service.json"),
      JSON.stringify({ status: "running", core_port: 8765 }),
      { mode: 0o600 },
    );
    await writeFile(path.join(f.dataDir, "runtime-token"), "tok-abc", { mode: 0o600 });

    const idle = await checkCoreIdle({
      dataDir: f.dataDir,
      platform: "linux",
      httpGetLocal: async (url) => {
        if (url.endsWith("/api/v1/memory-processing")) {
          return {
            status: 200,
            data: {
              running: 0,
              in_flight_count: 0,
              assembling: 0,
              fresh_pending: 0,
              waiting_for_model: 50,
              outside_window_pending: 20,
              backlog_pending: 100,
              pending: 170,
            },
          };
        }
        return {
          status: 200,
          data: [
            { status: "paused" },
            { status: "interrupted" },
            { status: "completed" },
            { status: "failed" },
            { status: "cancelled" },
          ],
        };
      },
    });
    expect(idle).toEqual({ idle: true, reason: null });

    const busyFresh = await checkCoreIdle({
      dataDir: f.dataDir,
      platform: "linux",
      httpGetLocal: async (url) =>
        url.endsWith("/api/v1/memory-processing")
          ? {
              status: 200,
              data: { running: 0, in_flight_count: 0, assembling: 0, fresh_pending: 1 },
            }
          : { status: 200, data: [] },
    });
    expect(busyFresh).toEqual({ idle: false, reason: "memory_processing_busy" });

    const busyImport = await checkCoreIdle({
      dataDir: f.dataDir,
      platform: "linux",
      httpGetLocal: async (url) =>
        url.endsWith("/api/v1/memory-processing")
          ? { status: 200, data: { running: 0, in_flight_count: 0, fresh_pending: 0 } }
          : { status: 200, data: [{ status: "running" }] },
    });
    expect(busyImport).toEqual({ idle: false, reason: "import_job_busy" });

    await recordSdkMigrationBlock(f.dataDir, "sdk_migration_incomplete", "runtime-service");
    const busyMig = await checkCoreIdle({
      dataDir: f.dataDir,
      platform: "linux",
      httpGetLocal: async () => ({ status: 200, data: [] }),
    });
    expect(busyMig).toEqual({ idle: false, reason: "migration_blocked" });
  });

  it("exports fetchConnectorUpdatePolicy and reportConnectorStatusOnce cleanly", async () => {
    const policy = await fetchConnectorUpdatePolicy({
      cloudBaseUrl: "https://cloud.example.test",
      token: "t",
      httpRequest: async () => ({
        status: 200,
        headers: {},
        data: {
          ...policyPayload(true),
          fallback_manifest_urls: [
            "https://backup.example.test/release-manifest.json",
            "https://evil.r2.dev/release-manifest.json",
          ],
        },
      }),
    });
    expect(policy.kind).toBe("ok");
    if (policy.kind === "ok") {
      expect(policy.policy.fallback_manifest_urls).toEqual([
        "https://backup.example.test/release-manifest.json",
      ]);
    }

    const report = await reportConnectorStatusOnce({
      cloudBaseUrl: "https://cloud.example.test",
      token: "t",
      status: {
        connector_version: "0.21.0",
        connector_build_number: 0,
        auto_update_enabled: true,
        update_state: "up_to_date",
        update_error_code: "/secret/path/leak",
      },
      httpRequest: async (req) => {
        expect((req.body as { update_error_code: string }).update_error_code).toBe("unknown_error");
        expect((req.body as { connector_build_number: number }).connector_build_number).toBe(0);
        return { status: 204, headers: {}, data: null };
      },
    });
    expect(report).toEqual({ ok: true });
  });

  it("releases upgrade lock and cleans temp dir BEFORE spawning swap helper, and cleans job on spawn error", async () => {
    const f = await makeManagedFixture();
    const events: string[] = [];
    const release = releaseManifest(73, "0.21.1");
    let lockHeldDuringSpawn: boolean | null = null;

    const okOutcome = await runAutoUpdateCheckOnce({
      config: f.config,
      environment: { MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      platform: "linux",
      arch: "x64",
      httpRequest: async (req) => {
        if (req.method === "GET") {
          return { status: 200, headers: {}, data: policyPayload(true) };
        }
        events.push("report_updating");
        return { status: 204, headers: {}, data: null };
      },
      resolveLatest: async () => ({
        release,
        artifact: release.artifacts[0] as never,
        manifest_url: "https://dl.example.test/releases/latest/release-manifest.json",
        allowed_hosts: ["dl.example.test"],
      }),
      isCoreIdle: async () => ({ idle: true, reason: null }),
      acquireLatest: async () => ({
        release,
        artifact: release.artifacts[0] as never,
        temporary_root: f.root,
        distribution: f.versionDir,
        cleanup: async () => {
          events.push("cleanup");
        },
        [Symbol.asyncDispose]: async () => undefined,
      }),
      stageVersion: async () => ({
        installRoot: f.installRoot,
        versionDirectory: path.join(f.installRoot, "versions", "0.21.1-b73-linux-x64"),
        versionDirName: "0.21.1-b73-linux-x64",
        version: "0.21.1",
        buildNumber: 73,
        createdVersion: true,
      }),
      spawnSwapHelper: async () => {
        events.push("spawn");
        lockHeldDuringSpawn =
          (await lstat(path.join(f.dataDir, "auto-update.lock")).catch(() => null)) !==
          null;
        return { pid: 1234 };
      },
    });
    expect(okOutcome.result).toBe("updating");
    expect(lockHeldDuringSpawn).toBe(false);
    expect(events.indexOf("cleanup")).toBeLessThan(events.indexOf("spawn"));
    expect(events.indexOf("spawn")).toBeLessThan(
      events.indexOf("report_updating"),
    );

    // Spawn failure cleans up pending-swap.json, never sends "updating", and reports failed.
    const failReports: unknown[] = [];
    const failOutcome = await runAutoUpdateCheckOnce({
      config: f.config,
      environment: { MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      platform: "linux",
      arch: "x64",
      httpRequest: async (req) => {
        if (req.method === "GET") {
          return { status: 200, headers: {}, data: policyPayload(true) };
        }
        failReports.push(req.body);
        return { status: 204, headers: {}, data: null };
      },
      resolveLatest: async () => ({
        release,
        artifact: release.artifacts[0] as never,
        manifest_url: "https://dl.example.test/releases/latest/release-manifest.json",
        allowed_hosts: ["dl.example.test"],
      }),
      isCoreIdle: async () => ({ idle: true, reason: null }),
      acquireLatest: async () => ({
        release,
        artifact: release.artifacts[0] as never,
        temporary_root: f.root,
        distribution: f.versionDir,
        cleanup: async () => undefined,
        [Symbol.asyncDispose]: async () => undefined,
      }),
      stageVersion: async () => ({
        installRoot: f.installRoot,
        versionDirectory: path.join(f.installRoot, "versions", "0.21.1-b73-linux-x64"),
        versionDirName: "0.21.1-b73-linux-x64",
        version: "0.21.1",
        buildNumber: 73,
        createdVersion: true,
      }),
      spawnSwapHelper: async () => {
        throw new Error("spawn_eperm");
      },
    });
    expect(failOutcome.result).toBe("failed");
    expect(failOutcome.errorCode).toBe("spawn_eperm");
    expect(failReports).toHaveLength(1);
    expect(failReports[0]).toMatchObject({
      update_state: "failed",
      update_error_code: "spawn_eperm",
    });
    expect(
      await lstat(path.join(f.dataDir, "pending-swap.json")).catch(() => null),
    ).toBeNull();
  });

  it("rejects non-loopback http cloud URLs even when allowLoopbackHttp is true", async () => {
    const deniedNonLoopback = await fetchConnectorUpdatePolicy({
      cloudBaseUrl: "http://evil.example.test",
      token: "t",
      allowLoopbackHttp: true,
      httpRequest: async () => {
        throw new Error("must_not_be_called");
      },
    });
    expect(deniedNonLoopback).toEqual({
      kind: "unreachable",
      errorCode: "cloud_url_invalid",
    });

    const deniedLoopbackByDefault = await fetchConnectorUpdatePolicy({
      cloudBaseUrl: "http://127.0.0.1:8080",
      token: "t",
      httpRequest: async () => {
        throw new Error("must_not_be_called");
      },
    });
    expect(deniedLoopbackByDefault).toEqual({
      kind: "unreachable",
      errorCode: "cloud_url_invalid",
    });

    const allowedLoopback = await fetchConnectorUpdatePolicy({
      cloudBaseUrl: "http://127.0.0.1:8080",
      token: "t",
      allowLoopbackHttp: true,
      httpRequest: async () => ({
        status: 200,
        headers: {},
        data: {
          ...policyPayload(true),
          manifest_url: "http://127.0.0.1:9000/release-manifest.json",
          fallback_manifest_urls: [],
        },
      }),
    });
    expect(allowedLoopback.kind).toBe("ok");
  });

  it("fails closed when runtime-service-owner.json is corrupt", async () => {
    const f = await makeManagedFixture();
    await writeFile(
      path.join(f.dataDir, "runtime-service-owner.json"),
      "{not-json",
      { mode: 0o600 },
    );
    expect(await isAppManagedRuntime(f.config)).toBe(true);
  });

  it("stops loop on 401 from skipped_disabled, preserves skipped_bad_version error_code across policy outage, and makes startup report non-blocking", async () => {
    const fDisabled = await makeManagedFixture();
    await writeAutoUpdateState(fDisabled.dataDir, {
      schema_version: 1,
      enabled: false,
      last_checked_at: null,
      last_result: "skipped_disabled",
      available_version: null,
      available_build_number: null,
      last_error_code: null,
      skipped_bad_version: null,
      failure_streak: 0,
      next_check_at: null,
    });
    const rDisabled401 = await runAutoUpdateCheckOnce({
      config: fDisabled.config,
      environment: { MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      platform: "linux",
      arch: "x64",
      httpRequest: async () => ({ status: 401, headers: {}, data: null }),
    });
    expect(rDisabled401.result).toBe("skipped_unauthorized");
    expect(rDisabled401.stopLoop).toBe(true);

    // Transient skipped_policy_unreachable must NOT clobber skipped_bad_version.error_code
    const fBad = await makeManagedFixture();
    await writeAutoUpdateState(fBad.dataDir, {
      schema_version: 1,
      enabled: true,
      last_checked_at: null,
      last_result: "skipped_policy_unreachable",
      available_version: "0.21.0",
      available_build_number: 72,
      last_error_code: "policy_http_503",
      skipped_bad_version: {
        version: "0.21.0",
        build_number: 72,
        error_code: "new_version_timeout",
        recorded_at: "2026-12-01T12:00:00.000Z",
      },
      failure_streak: 1,
      next_check_at: null,
    });
    const startupReports: unknown[] = [];
    const ctrl = await startAutoUpdater({
      config: fBad.config,
      environment: { MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      platform: "linux",
      arch: "x64",
      initialDelayMs: 60_000,
      httpRequest: async (req) => {
        startupReports.push(req.body);
        return { status: 204, headers: {}, data: null };
      },
    });
    await vi.waitFor(() => expect(startupReports.length).toBeGreaterThan(0));
    ctrl.stop();
    expect(startupReports[0]).toMatchObject({
      update_state: "failed",
      update_error_code: "new_version_timeout",
    });

    // Stale available_build_number <= local build_number reports up_to_date instead of update_available
    const fStaleAvail = await makeManagedFixture({ manifestBuild: 72, manifestVersion: "0.21.0" });
    await writeAutoUpdateState(fStaleAvail.dataDir, {
      schema_version: 1,
      enabled: true,
      last_checked_at: null,
      last_result: "skipped_busy",
      available_version: "0.21.0",
      available_build_number: 72,
      last_error_code: null,
      skipped_bad_version: null,
      failure_streak: 0,
      next_check_at: null,
    });
    const staleReports: unknown[] = [];
    const ctrlStale = await startAutoUpdater({
      config: fStaleAvail.config,
      environment: { MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      platform: "linux",
      arch: "x64",
      initialDelayMs: 60_000,
      httpRequest: async (req) => {
        staleReports.push(req.body);
        return { status: 204, headers: {}, data: null };
      },
    });
    await vi.waitFor(() => expect(staleReports.length).toBeGreaterThan(0));
    ctrlStale.stop();
    expect(staleReports[0]).toMatchObject({ update_state: "up_to_date" });

    // Non-blocking startup report returns immediately and aborts on stop()
    let observedSignal: AbortSignal | undefined;
    const ctrlHang = await startAutoUpdater({
      config: fStaleAvail.config,
      environment: { MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      platform: "linux",
      arch: "x64",
      initialDelayMs: 60_000,
      httpRequest: (req) =>
        new Promise((_resolve, reject) => {
          observedSignal = req.signal;
          req.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    await vi.waitFor(() => expect(observedSignal).toBeDefined());
    ctrlHang.stop();
    expect(observedSignal?.aborted).toBe(true);
  });

  it("omits uid when running as Linux root (uid === 0) and forwards port/hourly/trimmed absolute overrides into pending-swap.json", async () => {
    const f = await makeManagedFixture();
    const release = releaseManifest(73, "0.21.1");
    let writtenJobPath = "";
    const outcome = await runAutoUpdateCheckOnce({
      config: { ...f.config, brokerPort: 19400 },
      environment: {
        MEMCLOUD_CREDENTIAL_BACKEND: "file",
        ONE_MEMORY_CORE_PORT: "9400",
        ONE_MEMORY_HOURLY_INSTANCE_ID: "19a77cd4-a6ca-4c1b-b503-a1c4f97c3cb4",
        ONE_MEMORY_HOURLY_PACKAGE_ID: "One-Memory-H08-10e78f9-c7-isolated",
        XDG_CONFIG_HOME: "  /root/.config  ",
        LOCALAPPDATA: "relative\\ignored",
      },
      platform: "linux",
      arch: "x64",
      getUid: () => 0,
      httpRequest: async (req) =>
        req.method === "GET"
          ? { status: 200, headers: {}, data: policyPayload(true) }
          : { status: 204, headers: {}, data: null },
      resolveLatest: async () => ({
        release,
        artifact: release.artifacts[0] as never,
        manifest_url: "https://dl.example.test/releases/latest/release-manifest.json",
        allowed_hosts: ["dl.example.test"],
      }),
      isCoreIdle: async () => ({ idle: true, reason: null }),
      acquireLatest: async () => ({
        release,
        artifact: release.artifacts[0] as never,
        temporary_root: f.root,
        distribution: f.versionDir,
        cleanup: async () => undefined,
        [Symbol.asyncDispose]: async () => undefined,
      }),
      stageVersion: async () => ({
        installRoot: f.installRoot,
        versionDirectory: path.join(f.installRoot, "versions", "0.21.1-b73-linux-x64"),
        versionDirName: "0.21.1-b73-linux-x64",
        version: "0.21.1",
        buildNumber: 73,
        createdVersion: true,
      }),
      spawnSwapHelper: async (opts) => {
        writtenJobPath = opts.jobPath;
        return { pid: 9001 };
      },
    });
    expect(outcome.result).toBe("updating");
    const job = JSON.parse(await readFile(writtenJobPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(job.uid).toBeUndefined();
    expect(job.core_port_override).toBe(9400);
    expect(job.broker_port_override).toBe(19400);
    expect(job.hourly_instance_id).toBe(
      "19a77cd4-a6ca-4c1b-b503-a1c4f97c3cb4",
    );
    expect(job.hourly_package_id).toBe("One-Memory-H08-10e78f9-c7-isolated");
    expect(job.xdg_config_home).toBe("/root/.config");
    expect(job.local_app_data).toBeUndefined();
  });
});
