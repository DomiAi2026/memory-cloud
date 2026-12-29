import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  acquireUpgradeLock,
  readAutoUpdateState,
  readPreviousHealthy,
  releaseUpgradeLock,
  writeAutoUpdateState,
} from "@one-memory/runtime-control";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtimeMocks = vi.hoisted(() => ({
  planLocalInstall: vi.fn(),
  applyLocalInstall: vi.fn(),
  rollbackLocalInstall: vi.fn(async () => undefined),
  planCliLink: vi.fn(),
  restartUserService: vi.fn(async () => undefined),
  runSdkMigration: vi.fn(async () => ({ state: "not_required" as const })),
}));

vi.mock("@one-memory/runtime-control", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@one-memory/runtime-control")>();
  return {
    ...original,
    planLocalInstall: runtimeMocks.planLocalInstall,
    applyLocalInstall: runtimeMocks.applyLocalInstall,
    rollbackLocalInstall: runtimeMocks.rollbackLocalInstall,
    planCliLink: runtimeMocks.planCliLink,
    restartUserService: runtimeMocks.restartUserService,
    runSdkMigration: runtimeMocks.runSdkMigration,
  };
});

import { defaultInstallRoot, run, selectReleaseManifestTemplate } from "./cli.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function captureStreams() {
  let out = "";
  let err = "";
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = ((chunk: string) => {
    out += chunk;
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string) => {
    err += chunk;
    return true;
  }) as typeof process.stderr.write;
  return {
    stdout: () => out,
    stderr: () => err,
    restore: () => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    },
  };
}

async function setupVersionsFixture(
  installRoot: string,
  versions: Array<{ dirName: string; version: string; buildNumber: number }>,
  currentDirName: string,
): Promise<void> {
  const versionsDir = path.join(installRoot, "versions");
  await mkdir(versionsDir, { recursive: true, mode: 0o700 });
  for (const entry of versions) {
    const dir = path.join(versionsDir, entry.dirName);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(dir, "manifest.json"),
      JSON.stringify({
        schema_version: 1,
        product: "memcloud-runtime",
        version: entry.version,
        build_number: entry.buildNumber,
        platform: process.platform === "win32" ? "win32" : process.platform,
        arch: process.arch,
        files: {},
      }),
      { mode: 0o600 },
    );
  }
  await symlink(
    path.join("versions", currentDirName),
    path.join(installRoot, "current"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

async function writeCloudSession(
  dataDir: string,
  baseUrl: string,
  token: string,
): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const credPath = path.join(dataDir, "cloud-credential.json");
  await writeFile(
    credPath,
    JSON.stringify({ device_token: token, base_url: baseUrl }),
    { mode: 0o600 },
  );
  await chmod(credPath, 0o600);
  await writeFile(
    path.join(dataDir, "cloud-config.json"),
    JSON.stringify({ schema_version: 1, base_url: baseUrl }),
    { mode: 0o600 },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  runtimeMocks.restartUserService.mockResolvedValue(undefined);
  runtimeMocks.runSdkMigration.mockResolvedValue({ state: "not_required" });
  runtimeMocks.rollbackLocalInstall.mockResolvedValue(undefined);
});

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("defaultInstallRoot ONE_MEMORY_INSTALL_ROOT precedence", () => {
  it("honors ONE_MEMORY_INSTALL_ROOT first and strips a trailing current segment", () => {
    expect(
      defaultInstallRoot("darwin", "/Users/alice", undefined, undefined, {
        ONE_MEMORY_INSTALL_ROOT: "/Users/alice/.memcloud",
      }),
    ).toBe("/Users/alice/.memcloud");

    expect(
      defaultInstallRoot("darwin", "/Users/alice", undefined, undefined, {
        ONE_MEMORY_INSTALL_ROOT: "/Users/alice/.memcloud/current",
      }),
    ).toBe("/Users/alice/.memcloud");

    expect(
      defaultInstallRoot("win32", "C:\\Users\\Alice", "C:\\Local", undefined, {
        ONE_MEMORY_INSTALL_ROOT: "C:\\Users\\Alice\\.memcloud",
      }),
    ).toBe("C:\\Users\\Alice\\.memcloud");

    expect(
      defaultInstallRoot("linux", "/home/alice", undefined, undefined, {
        ONE_MEMORY_INSTALL_ROOT: "   ",
      }),
    ).toBe("/home/alice/.local/share/memcloud");
  });
});

describe("memcloud upgrade dynamic manifest discovery and cross-version flow", () => {
  it("discovers manifest_url from cloud update-policy and ignores auto_update_enabled=false", async () => {
    const root = await makeTempDir("mc-upg-policy-");
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(home, ".memcloud");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await setupVersionsFixture(
      installRoot,
      [{ dirName: "0.20.2-b71-darwin-arm64", version: "0.20.2", buildNumber: 71 }],
      "0.20.2-b71-darwin-arm64",
    );
    await writeCloudSession(
      dataDir,
      "https://cloud.example.test",
      ["hmd", "upg", "policy"].join("_"),
    );

    const fetchPolicy = vi.fn(async () => ({
      kind: "ok" as const,
      policy: {
        auto_update_enabled: false,
        pause_note: "emergency stop",
        channel: "stable" as const,
        manifest_url: "https://cdn.example.test/releases/latest/release-manifest.json",
        fallback_manifest_urls: [
          "https://backup.example.test/releases/latest/release-manifest.json",
        ],
        check_interval_min_seconds: 21600,
        check_interval_max_seconds: 43200,
        checked_at: "2026-12-28T12:00:00Z",
      },
    }));

    const resolveLatest = vi.fn(async (opts: Record<string, unknown>) => ({
      release: {
        schema_version: 1 as const,
        product: "memcloud-release" as const,
        version: "0.21.0",
        build_number: 72,
        git_commit: "b".repeat(40),
        channel: "stable" as const,
        cli_protocol: 1,
        supported_runtime_protocol: { min: 1, max: 1 },
        runtime_protocol: 1,
        supported_cli_protocol: { min: 1, max: 1 },
        published_at: "2026-12-28T12:00:00Z",
        artifacts: [],
      },
      artifact: {
        kind: "runtime" as const,
        platform: "darwin" as const,
        arch: "arm64" as const,
        format: "tar.gz" as const,
        filename: "memcloud-runtime-v0.21.0-darwin-arm64.tar.gz",
        url: "https://cdn.example.test/releases/latest/memcloud-runtime-v0.21.0-darwin-arm64.tar.gz",
        bytes: 1000,
        unpacked_bytes: 2000,
        sha256: "a".repeat(64),
        runtime_manifest_schema: 1 as const,
      },
      manifest_url: String(opts.manifestUrl),
      allowed_hosts: ["cdn.example.test"],
    }));

    const streams = captureStreams();
    let code: number;
    try {
      code = await run(
        ["upgrade", "--home", home, "--data-dir", dataDir, "--json"],
        {
          HOME: home,
          ONE_MEMORY_INSTALL_ROOT: installRoot,
          ONE_MEMORY_TEST_ISOLATED: "1",
        },
        {
          fetchConnectorUpdatePolicy: fetchPolicy as never,
          resolveLatestRuntimeRelease: resolveLatest as never,
        },
      );
    } finally {
      streams.restore();
    }

    expect(code!).toBe(0);
    expect(fetchPolicy).toHaveBeenCalledOnce();
    expect(resolveLatest).toHaveBeenCalledWith(
      expect.objectContaining({
        manifestUrl: "https://cdn.example.test/releases/latest/release-manifest.json",
        fallbackManifestUrls: [
          "https://backup.example.test/releases/latest/release-manifest.json",
        ],
        currentBuildNumber: 71,
        allowDowngrade: false,
      }),
    );
    const doc = JSON.parse(streams.stdout());
    expect(doc).toMatchObject({
      install_root: installRoot,
      apply: false,
      release: { version: "0.21.0", build_number: 72 },
    });
  });

  it("falls back to <cloudBaseUrl>/releases/latest/release-manifest.json when policy is unreachable", async () => {
    const root = await makeTempDir("mc-upg-fb-");
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(home, ".memcloud");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeCloudSession(
      dataDir,
      "https://selfhosted.example.test",
      ["hmd", "upg", "fb"].join("_"),
    );

    const fetchPolicy = vi.fn(async () => ({
      kind: "unreachable" as const,
      errorCode: "policy_http_503",
      status: 503,
    }));
    const resolveLatest = vi.fn(async () => {
      throw new Error("release_not_newer");
    });

    const streams = captureStreams();
    let code: number;
    try {
      code = await run(
        ["upgrade", "--home", home, "--data-dir", dataDir, "--json"],
        {
          HOME: home,
          ONE_MEMORY_INSTALL_ROOT: installRoot,
          ONE_MEMORY_TEST_ISOLATED: "1",
        },
        {
          fetchConnectorUpdatePolicy: fetchPolicy as never,
          resolveLatestRuntimeRelease: resolveLatest as never,
        },
      );
    } finally {
      streams.restore();
    }

    expect(code!).toBe(0);
    expect(resolveLatest).toHaveBeenCalledWith(
      expect.objectContaining({
        manifestUrl:
          "https://selfhosted.example.test/releases/latest/release-manifest.json",
        fallbackManifestUrls: [
          "https://dl.memcloud.app/releases/latest/release-manifest.json",
          "https://www.memcloud.app/releases/latest/release-manifest.json",
        ],
      }),
    );
    expect(JSON.parse(streams.stdout())).toMatchObject({
      command: "upgrade",
      status: "up_to_date",
      up_to_date: true,
      apply: false,
    });
  });

  it("coordinates with auto-update.lock and refuses concurrent upgrade with upgrade_lock_busy", async () => {
    const root = await makeTempDir("mc-upg-lock-");
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(home, ".memcloud");
    await mkdir(home, { recursive: true, mode: 0o700 });

    const lockHandle = await acquireUpgradeLock(dataDir, { pid: process.pid });
    const streams = captureStreams();
    let code: number;
    try {
      code = await run(
        [
          "upgrade",
          "--source",
          path.join(root, "offline"),
          "--home",
          home,
          "--install-root",
          installRoot,
          "--data-dir",
          dataDir,
          "--yes",
        ],
        { HOME: home, ONE_MEMORY_TEST_ISOLATED: "1" },
      );
    } finally {
      streams.restore();
      await releaseUpgradeLock(lockHandle);
    }

    expect(code!).toBe(1);
    expect(JSON.parse(streams.stderr())).toMatchObject({
      command: "upgrade",
      code: "upgrade_lock_busy",
    });
    expect(runtimeMocks.applyLocalInstall).not.toHaveBeenCalled();
  });

  it("rolls back current and restarts previous service on health failure when migration is not_required", async () => {
    const root = await makeTempDir("mc-upg-rb-health-");
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(root, "install");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await setupVersionsFixture(
      installRoot,
      [
        { dirName: "0.20.2-b71-darwin-arm64", version: "0.20.2", buildNumber: 71 },
        { dirName: "0.21.0-b72-darwin-arm64", version: "0.21.0", buildNumber: 72 },
      ],
      "0.20.2-b71-darwin-arm64",
    );

    const plan = {
      schema_version: 1 as const,
      source: path.join(root, "dist"),
      install_root: installRoot,
      version_directory: path.join(
        installRoot,
        "versions",
        "0.21.0-b72-darwin-arm64",
      ),
      current_link: path.join(installRoot, "current"),
      version: "0.21.0",
      build_number: 72,
      allow_downgrade: false,
      same_build_replace: false,
      require_protocol_compatibility: true,
      platform: "linux" as const,
      arch: "x64",
      files: 5,
    };
    runtimeMocks.planLocalInstall.mockResolvedValueOnce(plan);
    runtimeMocks.applyLocalInstall.mockResolvedValueOnce({
      ...plan,
      previous_current_target: "versions/0.20.2-b71-darwin-arm64",
      created_version: true,
    });
    runtimeMocks.planCliLink.mockResolvedValueOnce({
      schema_version: 1,
      platform: "linux",
      home,
      install_root: installRoot,
      bin_directory: path.join(home, ".local", "bin"),
      status: "present",
      blocked_reason: null,
      link_path: path.join(home, ".local", "bin", "memcloud"),
      target_path: path.join(installRoot, "current", "bin", "memcloud"),
    });

    let readyChecks = 0;
    const streams = captureStreams();
    let code: number;
    try {
      code = await run(
        [
          "upgrade",
          "--source",
          plan.source,
          "--home",
          home,
          "--install-root",
          installRoot,
          "--data-dir",
          dataDir,
          "--yes",
        ],
        { HOME: home, ONE_MEMORY_TEST_ISOLATED: "1" },
        {
          waitForRuntimeReady: async () => {
            readyChecks += 1;
            return readyChecks > 1;
          },
        },
      );
    } finally {
      streams.restore();
    }

    expect(code!).toBe(1);
    expect(readyChecks).toBe(2);
    expect(JSON.parse(streams.stderr())).toMatchObject({
      command: "upgrade",
      code: "upgrade_health_check_failed",
      rolled_back: true,
    });
    expect(runtimeMocks.rollbackLocalInstall).toHaveBeenCalledOnce();
    // 1st call restarts new version, 2nd call restarts rolled-back previous version.
    expect(runtimeMocks.restartUserService).toHaveBeenCalledTimes(2);
  });

  it("rolls back current and restarts previous service when restartUserService throws with migration not_required", async () => {
    const root = await makeTempDir("mc-upg-rb-restart-");
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(root, "install");
    await mkdir(home, { recursive: true, mode: 0o700 });

    const plan = {
      schema_version: 1 as const,
      source: path.join(root, "dist"),
      install_root: installRoot,
      version_directory: path.join(
        installRoot,
        "versions",
        "0.21.0-b72-linux-x64",
      ),
      current_link: path.join(installRoot, "current"),
      version: "0.21.0",
      build_number: 72,
      allow_downgrade: false,
      same_build_replace: false,
      require_protocol_compatibility: true,
      platform: "linux" as const,
      arch: "x64",
      files: 5,
    };
    runtimeMocks.planLocalInstall.mockResolvedValueOnce(plan);
    runtimeMocks.applyLocalInstall.mockResolvedValueOnce({
      ...plan,
      previous_current_target: "versions/0.20.2-b71-linux-x64",
      created_version: true,
    });
    runtimeMocks.planCliLink.mockResolvedValueOnce({
      schema_version: 1,
      platform: "linux",
      home,
      install_root: installRoot,
      bin_directory: path.join(home, ".local", "bin"),
      status: "present",
      blocked_reason: null,
      link_path: path.join(home, ".local", "bin", "memcloud"),
      target_path: path.join(installRoot, "current", "bin", "memcloud"),
    });
    runtimeMocks.restartUserService
      .mockRejectedValueOnce(new Error("service_restart_boom"))
      .mockResolvedValueOnce(undefined);

    const streams = captureStreams();
    let code: number;
    try {
      code = await run(
        [
          "upgrade",
          "--source",
          plan.source,
          "--home",
          home,
          "--install-root",
          installRoot,
          "--data-dir",
          dataDir,
          "--yes",
        ],
        { HOME: home, ONE_MEMORY_TEST_ISOLATED: "1" },
        { waitForRuntimeReady: async () => true },
      );
    } finally {
      streams.restore();
    }

    expect(code!).toBe(1);
    expect(JSON.parse(streams.stderr())).toMatchObject({
      command: "upgrade",
      code: "service_restart_boom",
      rolled_back: true,
    });
    expect(runtimeMocks.rollbackLocalInstall).toHaveBeenCalledOnce();
    expect(runtimeMocks.restartUserService).toHaveBeenCalledTimes(2);
  });

  it("after successful upgrade: clears skipped_bad_version, writes previous-healthy, GCs obsolete versions, and reports version", async () => {
    const root = await makeTempDir("mc-upg-ok-");
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(root, "install");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await setupVersionsFixture(
      installRoot,
      [
        { dirName: "0.19.0-b60-linux-x64", version: "0.19.0", buildNumber: 60 },
        { dirName: "0.20.2-b71-linux-x64", version: "0.20.2", buildNumber: 71 },
        { dirName: "0.21.0-b72-linux-x64", version: "0.21.0", buildNumber: 72 },
      ],
      "0.21.0-b72-linux-x64",
    );
    const token = ["hmd", "upg", "success"].join("_");
    await writeCloudSession(dataDir, "https://cloud.example.test", token);
    await writeAutoUpdateState(dataDir, {
      schema_version: 1,
      enabled: true,
      last_checked_at: "2026-12-28T08:00:00.000Z",
      last_result: "rolled_back",
      available_version: "0.21.0",
      available_build_number: 72,
      last_error_code: "swap_health_timeout",
      skipped_bad_version: {
        version: "0.21.0",
        build_number: 72,
        error_code: "swap_health_timeout",
        recorded_at: "2026-12-28T08:00:00.000Z",
      },
      failure_streak: 2,
      next_check_at: null,
    });

    const plan = {
      schema_version: 1 as const,
      source: path.join(root, "dist"),
      install_root: installRoot,
      version_directory: path.join(
        installRoot,
        "versions",
        "0.21.0-b72-linux-x64",
      ),
      current_link: path.join(installRoot, "current"),
      version: "0.21.0",
      build_number: 72,
      allow_downgrade: false,
      same_build_replace: false,
      require_protocol_compatibility: true,
      platform: "linux" as const,
      arch: "x64",
      files: 5,
    };
    runtimeMocks.planLocalInstall.mockResolvedValueOnce(plan);
    runtimeMocks.applyLocalInstall.mockResolvedValueOnce({
      ...plan,
      previous_current_target: "versions/0.20.2-b71-linux-x64",
      created_version: true,
    });
    runtimeMocks.planCliLink.mockResolvedValueOnce({
      schema_version: 1,
      platform: "linux",
      home,
      install_root: installRoot,
      bin_directory: path.join(home, ".local", "bin"),
      status: "present",
      blocked_reason: null,
      link_path: path.join(home, ".local", "bin", "memcloud"),
      target_path: path.join(installRoot, "current", "bin", "memcloud"),
    });

    const reportSpy = vi.fn(async () => ({ ok: true as const }));
    const streams = captureStreams();
    let code: number;
    try {
      code = await run(
        [
          "upgrade",
          "--source",
          plan.source,
          "--home",
          home,
          "--install-root",
          installRoot,
          "--data-dir",
          dataDir,
          "--yes",
        ],
        { HOME: home, ONE_MEMORY_TEST_ISOLATED: "1" },
        {
          waitForRuntimeReady: async () => true,
          reportConnectorStatusOnce: reportSpy as never,
        },
      );
    } finally {
      streams.restore();
    }

    expect(code!).toBe(0);
    const state = await readAutoUpdateState(dataDir);
    expect(state.skipped_bad_version).toBeNull();
    expect(state.last_error_code).toBeNull();
    expect(state.enabled).toBe(true);

    const prevHealthy = await readPreviousHealthy(installRoot);
    expect(prevHealthy).toMatchObject({
      version_dir_name: "0.20.2-b71-linux-x64",
      version: "0.20.2",
      build_number: 71,
    });

    // Obsolete 0.19.0 removed by GC; 0.20.2 and 0.21.0 preserved.
    await expect(
      lstat(path.join(installRoot, "versions", "0.19.0-b60-linux-x64")),
    ).rejects.toThrow();
    expect(
      (await lstat(path.join(installRoot, "versions", "0.20.2-b71-linux-x64"))).isDirectory(),
    ).toBe(true);
    expect(
      (await lstat(path.join(installRoot, "versions", "0.21.0-b72-linux-x64"))).isDirectory(),
    ).toBe(true);

    expect(reportSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudBaseUrl: "https://cloud.example.test",
        token,
        status: expect.objectContaining({
          connector_version: "0.21.0",
          connector_build_number: 72,
          auto_update_enabled: true,
          update_state: "up_to_date",
        }),
      }),
    );
  });

  it("supports cross-version remote upgrade with --yes and forwards --allow-downgrade", async () => {
    const root = await makeTempDir("mc-upg-remote-yes-");
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(home, ".memcloud");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await setupVersionsFixture(
      installRoot,
      [{ dirName: "0.21.0-b72-linux-x64", version: "0.21.0", buildNumber: 72 }],
      "0.21.0-b72-linux-x64",
    );

    const cleanup = vi.fn(async () => undefined);
    const acquireLatest = vi.fn(async () => ({
      release: {
        schema_version: 1 as const,
        product: "memcloud-release" as const,
        version: "0.20.2",
        build_number: 71,
        git_commit: "c".repeat(40),
        channel: "stable" as const,
        cli_protocol: 1,
        supported_runtime_protocol: { min: 1, max: 1 },
        runtime_protocol: 1,
        supported_cli_protocol: { min: 1, max: 1 },
        published_at: "2026-12-28T12:00:00Z",
        artifacts: [],
      },
      artifact: {
        kind: "runtime" as const,
        platform: "linux" as const,
        arch: "x64" as const,
        format: "tar.gz" as const,
        filename: "memcloud-runtime-v0.20.2-linux-x64.tar.gz",
        url: "https://dl.example.test/memcloud-runtime-v0.20.2-linux-x64.tar.gz",
        bytes: 1000,
        unpacked_bytes: 2000,
        sha256: "d".repeat(64),
        runtime_manifest_schema: 1 as const,
      },
      temporary_root: path.join(root, "tmp-dl"),
      distribution: path.join(root, "tmp-dl", "dist"),
      cleanup,
      [Symbol.asyncDispose]: cleanup,
    }));

    const plan = {
      schema_version: 1 as const,
      source: path.join(root, "tmp-dl", "dist"),
      install_root: installRoot,
      version_directory: path.join(
        installRoot,
        "versions",
        "0.20.2-b71-linux-x64",
      ),
      current_link: path.join(installRoot, "current"),
      version: "0.20.2",
      build_number: 71,
      allow_downgrade: true,
      same_build_replace: false,
      require_protocol_compatibility: true,
      platform: "linux" as const,
      arch: "x64",
      files: 5,
    };
    runtimeMocks.planLocalInstall.mockResolvedValueOnce(plan);
    runtimeMocks.applyLocalInstall.mockResolvedValueOnce({
      ...plan,
      previous_current_target: "versions/0.21.0-b72-linux-x64",
      created_version: true,
    });
    runtimeMocks.planCliLink.mockResolvedValueOnce({
      schema_version: 1,
      platform: "linux",
      home,
      install_root: installRoot,
      bin_directory: path.join(home, ".local", "bin"),
      status: "present",
      blocked_reason: null,
      link_path: path.join(home, ".local", "bin", "memcloud"),
      target_path: path.join(installRoot, "current", "bin", "memcloud"),
    });

    const streams = captureStreams();
    let code: number;
    try {
      code = await run(
        [
          "upgrade",
          "--home",
          home,
          "--data-dir",
          dataDir,
          "--release-manifest-url",
          "https://dl.example.test/release-manifest.json",
          "--allow-downgrade",
          "--yes",
        ],
        {
          HOME: home,
          ONE_MEMORY_INSTALL_ROOT: installRoot,
          ONE_MEMORY_TEST_ISOLATED: "1",
        },
        {
          acquireLatestRuntimeDistribution: acquireLatest as never,
          waitForRuntimeReady: async () => true,
        },
      );
    } finally {
      streams.restore();
    }

    expect(code!).toBe(0);
    expect(acquireLatest).toHaveBeenCalledWith(
      expect.objectContaining({
        manifestUrl: "https://dl.example.test/release-manifest.json",
        currentBuildNumber: 72,
        allowDowngrade: true,
      }),
    );
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("skips baked embeddedReleaseManifestTemplate during upgrade while honoring explicit env overrides and empty-string fallback", async () => {
    const embedded =
      "https://baked.example.test/releases/v{version}/release-manifest.json";
    // `install` still uses baked embedded template when env template is absent
    expect(
      selectReleaseManifestTemplate(
        {},
        { useDefaultUpgradeManifest: false, embeddedTemplate: embedded },
      ),
    ).toBe(embedded);
    // `upgrade` skips baked embedded template so dynamic policy discovery runs
    expect(
      selectReleaseManifestTemplate(
        {},
        { useDefaultUpgradeManifest: true, embeddedTemplate: embedded },
      ),
    ).toBeUndefined();
    // Explicit env MEMHUB_RELEASE_MANIFEST_URL_TEMPLATE still overrides for `upgrade`
    expect(
      selectReleaseManifestTemplate(
        {
          MEMHUB_RELEASE_MANIFEST_URL_TEMPLATE:
            "https://explicit.example.test/v{version}/release-manifest.json",
        },
        { useDefaultUpgradeManifest: true, embeddedTemplate: embedded },
      ),
    ).toBe("https://explicit.example.test/v{version}/release-manifest.json");

    // Empty MEMCLOUD_RELEASE_MANIFEST_URL="" falls back to MEMHUB_RELEASE_MANIFEST_URL
    const root = await makeTempDir("mc-upg-emptyenv-");
    const home = path.join(root, "home");
    const installRoot = path.join(home, ".memcloud");
    await mkdir(home, { recursive: true, mode: 0o700 });
    const resolveLatest = vi.fn(async () => {
      throw new Error("release_not_newer");
    });
    const streams = captureStreams();
    try {
      expect(
        await run(
          ["upgrade", "--home", home, "--install-root", installRoot, "--json"],
          {
            HOME: home,
            MEMCLOUD_RELEASE_MANIFEST_URL: "",
            MEMHUB_RELEASE_MANIFEST_URL:
              "https://fallback-env.example.test/release-manifest.json",
            ONE_MEMORY_TEST_ISOLATED: "1",
          },
          { resolveLatestRuntimeRelease: resolveLatest as never },
        ),
      ).toBe(0);
    } finally {
      streams.restore();
    }
    expect(resolveLatest).toHaveBeenCalledWith(
      expect.objectContaining({
        manifestUrl: "https://fallback-env.example.test/release-manifest.json",
      }),
    );
  });

  it("does not enable allowLoopbackHttp for release downloads unless explicitly opted in", async () => {
    const root = await makeTempDir("mc-upg-loopback-");
    const home = path.join(root, "home");
    const installRoot = path.join(home, ".memcloud");
    await mkdir(home, { recursive: true, mode: 0o700 });

    const resolveLatestProd = vi.fn(async () => {
      throw new Error("release_not_newer");
    });
    const streams1 = captureStreams();
    try {
      await run(
        [
          "upgrade",
          "--home",
          home,
          "--install-root",
          installRoot,
          "--release-manifest-url",
          "http://127.0.0.1:9999/release-manifest.json",
          "--json",
        ],
        { HOME: home },
        { resolveLatestRuntimeRelease: resolveLatestProd as never },
      );
    } finally {
      streams1.restore();
    }
    expect(resolveLatestProd).toHaveBeenCalledWith(
      expect.not.objectContaining({ allowLoopbackHttp: true }),
    );

    const resolveLatestDev = vi.fn(async () => {
      throw new Error("release_not_newer");
    });
    const streams2 = captureStreams();
    try {
      await run(
        [
          "upgrade",
          "--home",
          home,
          "--install-root",
          installRoot,
          "--release-manifest-url",
          "http://127.0.0.1:9999/release-manifest.json",
          "--json",
        ],
        { HOME: home, ONE_MEMORY_TEST_ISOLATED: "1" },
        { resolveLatestRuntimeRelease: resolveLatestDev as never },
      );
    } finally {
      streams2.restore();
    }
    expect(resolveLatestDev).toHaveBeenCalledWith(
      expect.objectContaining({ allowLoopbackHttp: true }),
    );
  });

  it("defaultInstallRoot ignores unsafe ONE_MEMORY_INSTALL_ROOT values (.., root, UNC, drive-relative)", () => {
    expect(
      defaultInstallRoot("darwin", "/Users/alice", undefined, undefined, {
        ONE_MEMORY_INSTALL_ROOT: "/current",
      }),
    ).toBe("/Users/alice/Library/Application Support/Memory Cloud");
    expect(
      defaultInstallRoot("linux", "/home/alice", undefined, undefined, {
        ONE_MEMORY_INSTALL_ROOT: "/home/alice/../etc",
      }),
    ).toBe("/home/alice/.local/share/memcloud");
    expect(
      defaultInstallRoot("win32", "C:\\Users\\Alice", "C:\\Local", undefined, {
        ONE_MEMORY_INSTALL_ROOT: "\\\\evil\\share\\memcloud",
      }),
    ).toBe("C:\\Local\\Memory Cloud");
  });

  it("acquires upgrade lock BEFORE querying cloud policy on --yes", async () => {
    const root = await makeTempDir("mc-upg-lock-early-");
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(home, ".memcloud");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeCloudSession(
      dataDir,
      "https://cloud.example.test",
      ["hmd", "lock", "early"].join("_"),
    );

    const fetchPolicy = vi.fn(async () => ({
      kind: "unreachable" as const,
      errorCode: "should_not_be_called",
    }));
    const lockHandle = await acquireUpgradeLock(dataDir, { pid: process.pid });
    const streams = captureStreams();
    let code: number;
    try {
      code = await run(
        [
          "upgrade",
          "--home",
          home,
          "--install-root",
          installRoot,
          "--data-dir",
          dataDir,
          "--yes",
        ],
        { HOME: home, ONE_MEMORY_TEST_ISOLATED: "1" },
        { fetchConnectorUpdatePolicy: fetchPolicy as never },
      );
    } finally {
      streams.restore();
      await releaseUpgradeLock(lockHandle);
    }

    expect(code!).toBe(1);
    expect(JSON.parse(streams.stderr())).toMatchObject({
      command: "upgrade",
      code: "upgrade_lock_busy",
    });
    expect(fetchPolicy).not.toHaveBeenCalled();
  });

  it("completes rollback and restarts previous service even when locked Windows cleanup throws EBUSY", async () => {
    const root = await makeTempDir("mc-upg-rb-ebusy-");
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(root, "install");
    await mkdir(home, { recursive: true, mode: 0o700 });

    const plan = {
      schema_version: 1 as const,
      source: path.join(root, "dist"),
      install_root: installRoot,
      version_directory: path.join(
        installRoot,
        "versions",
        "0.21.0-b72-linux-x64",
      ),
      current_link: path.join(installRoot, "current"),
      version: "0.21.0",
      build_number: 72,
      allow_downgrade: false,
      same_build_replace: false,
      require_protocol_compatibility: true,
      platform: "linux" as const,
      arch: "x64",
      files: 5,
    };
    runtimeMocks.planLocalInstall.mockResolvedValueOnce(plan);
    runtimeMocks.applyLocalInstall.mockResolvedValueOnce({
      ...plan,
      previous_current_target: "versions/0.20.2-b71-linux-x64",
      created_version: true,
    });
    runtimeMocks.planCliLink.mockResolvedValueOnce({
      schema_version: 1,
      platform: "linux",
      home,
      install_root: installRoot,
      bin_directory: path.join(home, ".local", "bin"),
      status: "present",
      blocked_reason: null,
      link_path: path.join(home, ".local", "bin", "memcloud"),
      target_path: path.join(installRoot, "current", "bin", "memcloud"),
    });
    const ebusy = Object.assign(new Error("EBUSY: resource busy"), {
      code: "EBUSY",
    });
    runtimeMocks.rollbackLocalInstall.mockRejectedValueOnce(ebusy);
    const stopSpy = vi.fn(async () => "stopped" as const);

    let ebusyReadyChecks = 0;
    const streams = captureStreams();
    let code: number;
    try {
      code = await run(
        [
          "upgrade",
          "--source",
          plan.source,
          "--home",
          home,
          "--install-root",
          installRoot,
          "--data-dir",
          dataDir,
          "--yes",
        ],
        { HOME: home, ONE_MEMORY_TEST_ISOLATED: "1" },
        {
          waitForRuntimeReady: async () => {
            ebusyReadyChecks += 1;
            return ebusyReadyChecks > 1;
          },
          stopRuntime: stopSpy as never,
        },
      );
    } finally {
      streams.restore();
    }

    expect(code!).toBe(1);
    expect(ebusyReadyChecks).toBe(2);
    expect(stopSpy).toHaveBeenCalled();
    expect(runtimeMocks.restartUserService).toHaveBeenCalledTimes(2);
    expect(JSON.parse(streams.stderr())).toMatchObject({
      command: "upgrade",
      code: "upgrade_health_check_failed",
      rolled_back: true,
    });
  });

  it("succeeds on upgrade --yes when cliLink.status === 'create' (install.sh layout) and consults path-links.json", async () => {
    const root = await makeTempDir("mc-upg-cli-create-");
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(home, ".memcloud");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await setupVersionsFixture(
      installRoot,
      [{ dirName: "0.21.0-b72-linux-x64", version: "0.21.0", buildNumber: 72 }],
      "0.21.0-b72-linux-x64",
    );
    const homebrewBin = path.join(root, "homebrew", "bin");
    await mkdir(homebrewBin, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(installRoot, "path-links.json"),
      JSON.stringify({
        schema_version: 1,
        install_root: installRoot,
        links: [
          {
            path: path.join(homebrewBin, "memcloud"),
            target: path.join(installRoot, "current", "bin", "memcloud"),
          },
        ],
      }),
      { mode: 0o600 },
    );

    const plan = {
      schema_version: 1 as const,
      source: path.join(root, "dist"),
      install_root: installRoot,
      version_directory: path.join(
        installRoot,
        "versions",
        "0.21.0-b72-linux-x64",
      ),
      current_link: path.join(installRoot, "current"),
      version: "0.21.0",
      build_number: 72,
      allow_downgrade: false,
      same_build_replace: false,
      require_protocol_compatibility: true,
      platform: "linux" as const,
      arch: "x64",
      files: 5,
    };
    runtimeMocks.planLocalInstall.mockResolvedValueOnce(plan);
    runtimeMocks.applyLocalInstall.mockResolvedValueOnce({
      ...plan,
      previous_current_target: "versions/0.20.2-b71-linux-x64",
      created_version: true,
    });
    runtimeMocks.planCliLink.mockResolvedValueOnce({
      schema_version: 1,
      platform: "linux",
      home,
      install_root: installRoot,
      bin_directory: homebrewBin,
      status: "create",
      blocked_reason: null,
      link_path: path.join(homebrewBin, "memcloud"),
      target_path: path.join(installRoot, "current", "bin", "memcloud"),
    });

    const streams = captureStreams();
    let code: number;
    try {
      code = await run(
        [
          "upgrade",
          "--source",
          plan.source,
          "--home",
          home,
          "--install-root",
          installRoot,
          "--data-dir",
          dataDir,
          "--yes",
        ],
        { HOME: home, ONE_MEMORY_TEST_ISOLATED: "1" },
        { waitForRuntimeReady: async () => true },
      );
    } finally {
      streams.restore();
    }

    expect(code!).toBe(0);
    expect(runtimeMocks.planCliLink).toHaveBeenCalledWith(
      expect.objectContaining({ binDirectory: homebrewBin }),
    );
    expect(runtimeMocks.applyLocalInstall).toHaveBeenCalledOnce();
  });

  it("writes structured JSON error to stderr before exiting 4 when upgrade --yes plan is blocked", async () => {
    const root = await makeTempDir("mc-upg-blocked-json-");
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(home, ".memcloud");
    await mkdir(home, { recursive: true, mode: 0o700 });

    const plan = {
      schema_version: 1 as const,
      source: path.join(root, "dist"),
      install_root: installRoot,
      version_directory: path.join(
        installRoot,
        "versions",
        "0.21.0-b72-linux-x64",
      ),
      current_link: path.join(installRoot, "current"),
      version: "0.21.0",
      build_number: 72,
      allow_downgrade: false,
      same_build_replace: false,
      require_protocol_compatibility: true,
      platform: "linux" as const,
      arch: "x64",
      files: 5,
    };
    runtimeMocks.planLocalInstall.mockResolvedValueOnce(plan);
    runtimeMocks.planCliLink.mockResolvedValueOnce({
      schema_version: 1,
      platform: "linux",
      home,
      install_root: installRoot,
      bin_directory: path.join(home, ".local", "bin"),
      status: "blocked",
      blocked_reason: "cli_link_unmanaged",
      link_path: path.join(home, ".local", "bin", "memcloud"),
      target_path: path.join(installRoot, "current", "bin", "memcloud"),
    });

    const streams = captureStreams();
    let code: number;
    try {
      code = await run(
        [
          "upgrade",
          "--source",
          plan.source,
          "--home",
          home,
          "--install-root",
          installRoot,
          "--data-dir",
          dataDir,
          "--yes",
        ],
        { HOME: home, ONE_MEMORY_TEST_ISOLATED: "1" },
        { waitForRuntimeReady: async () => true },
      );
    } finally {
      streams.restore();
    }

    expect(code!).toBe(4);
    expect(JSON.parse(streams.stderr())).toMatchObject({
      command: "upgrade",
      status: "error",
      code: "cli_link_unmanaged",
      exit_code: 4,
      cli_status: "blocked",
    });
    expect(runtimeMocks.applyLocalInstall).not.toHaveBeenCalled();
  });
});
