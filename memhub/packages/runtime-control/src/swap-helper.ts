import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createCloudTokenSource } from "@one-memory/host-bridge";
import {
  clampNextCheckAt,
  isValidBuildNumber,
  isValidVersionDirName,
  isValidVersionString,
  readAutoUpdateState,
  sanitizeErrorCode,
  updateAutoUpdateState,
  writePreviousHealthy,
} from "./auto-update-state.js";
import {
  type ConnectorStatusReport,
  type ConnectorUpdateState,
  reportConnectorStatusOnce,
} from "./auto-updater.js";
import {
  assertPrivateNode,
  ensurePrivateDirectory,
  ensurePrivateFile,
  isPathWithinRoot,
  POSIX_READ_FLAGS,
  renameWithRetry,
  sameFilePath,
} from "./fs-security.js";
import { flipCurrentLinkAtomic } from "./local-install.js";
import { waitForRuntimeProcess } from "./runtime-launcher.js";
import {
  runSdkMigration,
  type SdkMigrationOptions,
  type SdkMigrationResult,
} from "./sdk-migration.js";
import {
  clearSwapRecoveryIntent,
  startUserService,
  stopUserService,
  writeSwapRecoveryIntent,
} from "./service-install.js";
import { runtimeServiceEnabled } from "./service-ownership.js";
import {
  type RuntimeInstallLayout,
  type RuntimePlatform,
  runtimeInstallLayout,
} from "./service-plan.js";
import {
  UpgradeLockBusyError,
  type UpgradeLockOptions,
  withUpgradeLock,
} from "./upgrade-lock.js";
import { gcOldVersions, type VersionGcResult } from "./version-gc.js";

export const PENDING_SWAP_FILE = "pending-swap.json";
const BASE_BACKOFF_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;

export interface PendingSwapJob {
  schema_version: 1;
  install_root: string;
  data_dir: string;
  home: string;
  platform: RuntimePlatform;
  arch: string;
  target_dir_name: string;
  target_version: string;
  target_build_number: number;
  previous_dir_name: string | null;
  previous_version: string | null;
  previous_build_number: number | null;
  cloud_base_url: string | null;
  created_at: string;
  core_port_override?: number;
  broker_port_override?: number;
  local_app_data?: string;
  xdg_config_home?: string;
  uid?: number;
  hourly_instance_id?: string;
  hourly_package_id?: string;
}

export function pendingSwapJobPath(dataDir: string): string {
  return path.join(dataDir, PENDING_SWAP_FILE);
}

function isValidAbsolutePath(value: unknown, platform: RuntimePlatform): value is string {
  if (typeof value !== "string" || value.length === 0 || /[\0\r\n]/.test(value)) {
    return false;
  }
  const paths = platform === "win32" ? path.win32 : path.posix;
  return paths.isAbsolute(value);
}

function isValidCloudBaseUrl(value: unknown, allowLoopbackHttp = false): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    const host = parsed.hostname.toLowerCase();
    const isLoopback =
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]";
    return allowLoopbackHttp && isLoopback;
  }
  return false;
}

function isValidPortNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1024 &&
    value <= 65_535
  );
}

function validateJobShape(
  raw: unknown,
  allowLoopbackHttp = false,
): PendingSwapJob {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("pending_swap_invalid");
  }
  const record = raw as Record<string, unknown>;
  if (record.schema_version !== 1) {
    throw new Error("pending_swap_invalid");
  }
  const platform = record.platform;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    throw new Error("pending_swap_invalid");
  }
  if (
    !isValidAbsolutePath(record.install_root, platform) ||
    !isValidAbsolutePath(record.data_dir, platform) ||
    !isValidAbsolutePath(record.home, platform)
  ) {
    throw new Error("pending_swap_invalid");
  }
  if (typeof record.arch !== "string" || (record.arch !== "x64" && record.arch !== "arm64")) {
    throw new Error("pending_swap_invalid");
  }
  if (
    !isValidVersionDirName(record.target_dir_name) ||
    !isValidVersionString(record.target_version) ||
    !isValidBuildNumber(record.target_build_number)
  ) {
    throw new Error("pending_swap_invalid");
  }
  const previousDirName =
    record.previous_dir_name === null || record.previous_dir_name === undefined
      ? null
      : record.previous_dir_name;
  if (previousDirName !== null && !isValidVersionDirName(previousDirName)) {
    throw new Error("pending_swap_invalid");
  }
  const previousVersion =
    record.previous_version === null || record.previous_version === undefined
      ? null
      : record.previous_version;
  if (previousVersion !== null && !isValidVersionString(previousVersion)) {
    throw new Error("pending_swap_invalid");
  }
  const previousBuildNumber =
    record.previous_build_number === null ||
    record.previous_build_number === undefined
      ? null
      : record.previous_build_number;
  if (
    previousBuildNumber !== null &&
    !isValidBuildNumber(previousBuildNumber)
  ) {
    throw new Error("pending_swap_invalid");
  }
  const cloudBaseUrl =
    record.cloud_base_url === null || record.cloud_base_url === undefined
      ? null
      : record.cloud_base_url;
  if (
    cloudBaseUrl !== null &&
    !isValidCloudBaseUrl(cloudBaseUrl, allowLoopbackHttp)
  ) {
    throw new Error("pending_swap_invalid");
  }
  if (
    typeof record.created_at !== "string" ||
    !Number.isFinite(Date.parse(record.created_at))
  ) {
    throw new Error("pending_swap_invalid");
  }

  const corePortOverride =
    record.core_port_override === undefined || record.core_port_override === null
      ? undefined
      : record.core_port_override;
  if (corePortOverride !== undefined && !isValidPortNumber(corePortOverride)) {
    throw new Error("pending_swap_invalid");
  }
  const brokerPortOverride =
    record.broker_port_override === undefined ||
    record.broker_port_override === null
      ? undefined
      : record.broker_port_override;
  if (
    brokerPortOverride !== undefined &&
    !isValidPortNumber(brokerPortOverride)
  ) {
    throw new Error("pending_swap_invalid");
  }
  if (
    corePortOverride !== undefined &&
    brokerPortOverride !== undefined &&
    corePortOverride === brokerPortOverride
  ) {
    throw new Error("pending_swap_invalid");
  }
  const localAppData =
    record.local_app_data === undefined || record.local_app_data === null
      ? undefined
      : record.local_app_data;
  if (
    localAppData !== undefined &&
    !isValidAbsolutePath(localAppData, platform)
  ) {
    throw new Error("pending_swap_invalid");
  }
  const xdgConfigHome =
    record.xdg_config_home === undefined || record.xdg_config_home === null
      ? undefined
      : record.xdg_config_home;
  if (
    xdgConfigHome !== undefined &&
    !isValidAbsolutePath(xdgConfigHome, platform)
  ) {
    throw new Error("pending_swap_invalid");
  }
  const uid =
    record.uid === undefined || record.uid === null ? undefined : record.uid;
  if (
    uid !== undefined &&
    (typeof uid !== "number" || !Number.isSafeInteger(uid) || uid < 0)
  ) {
    throw new Error("pending_swap_invalid");
  }

  return {
    schema_version: 1,
    install_root: record.install_root,
    data_dir: record.data_dir,
    home: record.home,
    platform,
    arch: record.arch,
    target_dir_name: record.target_dir_name,
    target_version: record.target_version,
    target_build_number: record.target_build_number,
    previous_dir_name: previousDirName,
    previous_version: previousVersion,
    previous_build_number: previousBuildNumber,
    cloud_base_url: cloudBaseUrl,
    created_at: new Date(Date.parse(record.created_at)).toISOString(),
    ...(corePortOverride !== undefined
      ? { core_port_override: corePortOverride }
      : {}),
    ...(brokerPortOverride !== undefined
      ? { broker_port_override: brokerPortOverride }
      : {}),
    ...(localAppData !== undefined ? { local_app_data: localAppData } : {}),
    ...(xdgConfigHome !== undefined ? { xdg_config_home: xdgConfigHome } : {}),
    ...(uid !== undefined ? { uid } : {}),
    ...(typeof record.hourly_instance_id === "string" &&
    record.hourly_instance_id
      ? { hourly_instance_id: record.hourly_instance_id }
      : {}),
    ...(typeof record.hourly_package_id === "string" && record.hourly_package_id
      ? { hourly_package_id: record.hourly_package_id }
      : {}),
  };
}

export async function writePendingSwapJob(
  dataDir: string,
  job: PendingSwapJob,
  options: { allowLoopbackHttp?: boolean } = {},
): Promise<string> {
  const validated = validateJobShape(job, options.allowLoopbackHttp === true);
  await ensurePrivateDirectory(dataDir);
  const target = pendingSwapJobPath(dataDir);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    await ensurePrivateFile(temporary);
    await renameWithRetry(temporary, target);
    await ensurePrivateFile(target);
    return target;
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function readAndValidatePendingSwapJob(
  jobPath: string,
  options: { allowLoopbackHttp?: boolean } = {},
): Promise<PendingSwapJob> {
  const info = await lstat(jobPath).catch(() => null);
  if (info === null || !info.isFile() || info.isSymbolicLink()) {
    throw new Error("pending_swap_unsafe");
  }
  try {
    await assertPrivateNode(jobPath, {
      expectedType: "file",
      expectedMode: 0o600,
      verifyWindowsAcl: process.platform === "win32",
    });
  } catch (error) {
    throw new Error("pending_swap_unsafe", { cause: error });
  }
  const handle = await open(jobPath, POSIX_READ_FLAGS);
  let raw: string;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > 64 * 1024) {
      throw new Error("pending_swap_unsafe");
    }
    raw = await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("pending_swap_invalid");
  }
  const job = validateJobShape(parsed, options.allowLoopbackHttp === true);

  // Confirm install_root, versions/, and target/previous directories are real
  // non-symlink direct children under <install_root>/versions/.
  const installRoot = path.resolve(job.install_root);
  const versionsDir = path.join(installRoot, "versions");
  const rootInfo = await lstat(installRoot).catch(() => null);
  const versionsInfo = await lstat(versionsDir).catch(() => null);
  if (
    !rootInfo?.isDirectory() ||
    rootInfo.isSymbolicLink() ||
    !versionsInfo?.isDirectory() ||
    versionsInfo.isSymbolicLink()
  ) {
    throw new Error("pending_swap_target_unsafe");
  }
  await assertDirectVersionDir(versionsDir, job.target_dir_name, job.platform);
  if (job.previous_dir_name !== null) {
    await assertDirectVersionDir(
      versionsDir,
      job.previous_dir_name,
      job.platform,
    );
  }
  return job;
}

async function assertDirectVersionDir(
  versionsDir: string,
  dirName: string,
  platform: RuntimePlatform,
): Promise<string> {
  if (!isValidVersionDirName(dirName)) {
    throw new Error("pending_swap_target_unsafe");
  }
  const candidate = path.resolve(versionsDir, dirName);
  if (
    !isPathWithinRoot(versionsDir, candidate, platform) ||
    !sameFilePath(path.dirname(candidate), versionsDir, platform)
  ) {
    throw new Error("pending_swap_target_unsafe");
  }
  const info = await lstat(candidate).catch(() => null);
  if (!info?.isDirectory() || info.isSymbolicLink()) {
    throw new Error("pending_swap_target_unsafe");
  }
  return candidate;
}

function backoffNextCheckAt(failureStreak: number, nowMs: number): string {
  const exponent = Math.max(0, Math.min(failureStreak - 1, 10));
  const waitMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** exponent);
  return (
    clampNextCheckAt(new Date(nowMs + waitMs).toISOString(), nowMs) ??
    new Date(nowMs + MAX_BACKOFF_MS).toISOString()
  );
}

export type SwapHelperOutcome =
  | "updated"
  | "rolled_back"
  | "failed"
  | "skipped_busy";

export interface SwapHelperResult {
  ok: boolean;
  outcome: SwapHelperOutcome;
  errorCode: string | null;
}

export interface SwapHelperDependencies {
  stopService?: (
    layout: RuntimeInstallLayout,
    options: {
      disableMarker: boolean;
      recordRecoveryIntent: boolean;
      targetDirName: string;
      previousDirName: string | null;
      uid?: number;
      xdgConfigHome?: string;
      localAppData?: string;
      platform: RuntimePlatform;
      environment: NodeJS.ProcessEnv;
    },
  ) => Promise<{ wasEnabled: boolean }>;
  startService?: (
    layout: RuntimeInstallLayout,
    options: {
      enableMarker: boolean;
      clearRecoveryIntent?: boolean;
      uid?: number;
      xdgConfigHome?: string;
      localAppData?: string;
      platform: RuntimePlatform;
      environment: NodeJS.ProcessEnv;
    },
  ) => Promise<unknown>;
  flipCurrent?: (options: {
    installRoot: string;
    targetDirName: string;
    platform: RuntimePlatform;
  }) => Promise<unknown>;
  runMigration?: (options: SdkMigrationOptions) => Promise<SdkMigrationResult>;
  waitForReady?: (options: {
    dataDir: string;
    platform: RuntimePlatform;
    previousInstanceId?: string;
  }) => Promise<void>;
  gcVersions?: (options: {
    installRoot: string;
    keepNames: readonly string[];
    platform: RuntimePlatform;
  }) => Promise<VersionGcResult>;
  reportStatus?: (params: {
    cloudBaseUrl: string;
    token: string;
    status: ConnectorStatusReport;
  }) => Promise<unknown>;
  readToken?: (environment: NodeJS.ProcessEnv) => string | null;
  serviceEnabled?: (dataDir: string) => Promise<boolean>;
  lockOptions?: UpgradeLockOptions;
  lockRetryTimeoutMs?: number;
  lockRetryDelayMs?: number;
  environment?: NodeJS.ProcessEnv;
  now?: () => number;
  allowLoopbackHttp?: boolean;
}

const DEFAULT_LOCK_RETRY_TIMEOUT_MS = 15_000;
const DEFAULT_LOCK_RETRY_DELAY_MS = 200;

async function withUpgradeLockRetry<T>(
  dataDir: string,
  fn: () => Promise<T>,
  options: {
    lockOptions?: UpgradeLockOptions;
    retryTimeoutMs?: number;
    retryDelayMs?: number;
    now?: () => number;
  },
): Promise<T> {
  const now = options.now ?? Date.now;
  const timeoutMs = Math.max(
    0,
    options.retryTimeoutMs ?? DEFAULT_LOCK_RETRY_TIMEOUT_MS,
  );
  const delayMs = Math.max(
    1,
    options.retryDelayMs ?? DEFAULT_LOCK_RETRY_DELAY_MS,
  );
  const deadline = now() + timeoutMs;
  for (;;) {
    try {
      return await withUpgradeLock(dataDir, fn, options.lockOptions);
    } catch (error) {
      if (!(error instanceof UpgradeLockBusyError) || now() >= deadline) {
        throw error;
      }
      const remaining = Math.max(1, Math.min(delayMs, deadline - now()));
      await new Promise((resolve) => setTimeout(resolve, remaining));
    }
  }
}

async function readCurrentRuntimeInstanceId(
  dataDir: string,
): Promise<string | undefined> {
  const raw = await readFile(
    path.join(dataDir, "runtime-service.json"),
    "utf8",
  ).catch(() => null);
  if (raw === null) return undefined;
  try {
    const parsed = JSON.parse(raw) as { instance_id?: unknown };
    return typeof parsed.instance_id === "string" &&
      parsed.instance_id.length > 0
      ? parsed.instance_id
      : undefined;
  } catch {
    return undefined;
  }
}

async function readCurrentInstalledBuild(
  installRoot: string,
): Promise<{ version: string | null; buildNumber: number | null }> {
  const raw = await readFile(
    path.join(installRoot, "current", "manifest.json"),
    "utf8",
  ).catch(() => null);
  if (raw === null) return { version: null, buildNumber: null };
  try {
    const parsed = JSON.parse(raw) as {
      version?: unknown;
      build_number?: unknown;
    };
    return {
      version: isValidVersionString(parsed.version) ? parsed.version : null,
      buildNumber: isValidBuildNumber(parsed.build_number)
        ? parsed.build_number
        : null,
    };
  } catch {
    return { version: null, buildNumber: null };
  }
}

export async function runSwapHelper(
  jobPath: string,
  deps: SwapHelperDependencies = {},
): Promise<SwapHelperResult> {
  const now = deps.now ?? Date.now;
  const environment = deps.environment ?? process.env;
  const job = await readAndValidatePendingSwapJob(jobPath, {
    allowLoopbackHttp: deps.allowLoopbackHttp === true,
  });

  const bestEffortReport = async (status: ConnectorStatusReport) => {
    if (!job.cloud_base_url) return;
    try {
      const tokenReader =
        deps.readToken ?? ((env) => createCloudTokenSource().read(env));
      const token = tokenReader({
        ...environment,
        ONE_MEMORY_DATA_DIR: job.data_dir,
        ONE_MEMORY_CLOUD_BASE_URL: job.cloud_base_url,
      });
      if (!token) return;
      const reportFn =
        deps.reportStatus ??
        ((params) =>
          reportConnectorStatusOnce({
            ...params,
            allowLoopbackHttp: deps.allowLoopbackHttp === true,
          }));
      await reportFn({
        cloudBaseUrl: job.cloud_base_url,
        token,
        status,
      });
    } catch {
      // Best-effort telemetry must never break upgrade/rollback outcome.
    }
  };

  try {
    return await withUpgradeLockRetry(
      job.data_dir,
      async () => {
        const layout = runtimeInstallLayout({
          platform: job.platform,
          home: job.home,
          installRoot: job.install_root,
          dataDir: job.data_dir,
          localAppData: job.local_app_data,
          corePort: job.core_port_override,
          brokerPort: job.broker_port_override,
          hourlyInstanceId: job.hourly_instance_id,
          hourlyPackageId: job.hourly_package_id,
        });
        const serviceOptionsBase = {
          uid: job.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined),
          xdgConfigHome: job.xdg_config_home,
          localAppData: job.local_app_data,
          platform: job.platform,
          environment,
        };
        const stopFn =
          deps.stopService ??
          (async (svcLayout, opts) => stopUserService(svcLayout, opts));
        const startFn =
          deps.startService ??
          (async (svcLayout, opts) => startUserService(svcLayout, opts));
        const flipFn = deps.flipCurrent ?? flipCurrentLinkAtomic;
        const migrateFn = deps.runMigration ?? runSdkMigration;
        const waitFn =
          deps.waitForReady ??
          (async (opts) =>
            waitForRuntimeProcess({
              dataDir: opts.dataDir,
              platform: opts.platform,
              ...(opts.previousInstanceId === undefined
                ? {}
                : { previousInstanceId: opts.previousInstanceId }),
            }));
        const gcFn = deps.gcVersions ?? gcOldVersions;
        const isServiceEnabled =
          deps.serviceEnabled ?? runtimeServiceEnabled;

        // Fail closed if enable-marker state cannot be read (ENOENT already returns false).
        let wasEnabled: boolean;
        try {
          wasEnabled = await isServiceEnabled(job.data_dir);
        } catch (error) {
          const errorCode = sanitizeErrorCode(
            error,
            "service_enable_state_unreadable",
          );
          const nowMs = now();
          await updateAutoUpdateState(
            job.data_dir,
            (cur) => {
              const streak = cur.failure_streak + 1;
              return {
                ...cur,
                last_checked_at: new Date(nowMs).toISOString(),
                last_result: "failed",
                last_error_code: errorCode,
                failure_streak: streak,
                next_check_at: backoffNextCheckAt(streak, nowMs),
              };
            },
            nowMs,
          ).catch(() => undefined);
          await rm(jobPath, { force: true }).catch(() => undefined);
          await bestEffortReport({
            connector_version: job.previous_version ?? job.target_version,
            connector_build_number: job.previous_build_number,
            auto_update_enabled: true,
            update_state: "failed",
            update_target_version: job.target_version,
            update_target_build_number: job.target_build_number,
            update_error_code: errorCode,
          });
          return { ok: false, outcome: "failed", errorCode };
        }
        // Write crash-recovery intent BEFORE stopping or removing the enable
        // marker so a crash mid-swap never leaves the service permanently off.
        if (wasEnabled) {
          await writeSwapRecoveryIntent(job.data_dir, {
            schema_version: 1,
            created_at: new Date(now()).toISOString(),
            service_was_enabled: true,
            target_dir_name: job.target_dir_name,
            previous_dir_name: job.previous_dir_name,
          });
        }

        // Capture the old Runtime instance_id BEFORE stopping so post-start
        // readiness verification never falsely attaches to a still-running old
        // daemon.
        const previousInstanceId = await readCurrentRuntimeInstanceId(
          job.data_dir,
        );

        try {
          await stopFn(layout, {
            ...serviceOptionsBase,
            disableMarker: wasEnabled,
            recordRecoveryIntent: wasEnabled,
            targetDirName: job.target_dir_name,
            previousDirName: job.previous_dir_name,
          });
        } catch (error) {
          // If stop failed before disabling the enable marker, clear the
          // recovery intent so it does not linger as a false crash marker.
          if (wasEnabled) {
            const stillEnabled = await isServiceEnabled(job.data_dir).catch(
              () => false,
            );
            if (stillEnabled) {
              await clearSwapRecoveryIntent(job.data_dir);
            }
          }
          const errorCode = sanitizeErrorCode(error, "service_stop_failed");
          const nowMs = now();
          await updateAutoUpdateState(
            job.data_dir,
            (cur) => {
              const streak = cur.failure_streak + 1;
              return {
                ...cur,
                last_checked_at: new Date(nowMs).toISOString(),
                last_result: "failed",
                last_error_code: errorCode,
                failure_streak: streak,
                next_check_at: backoffNextCheckAt(streak, nowMs),
              };
            },
            nowMs,
          ).catch(() => undefined);
          await rm(jobPath, { force: true }).catch(() => undefined);
          await bestEffortReport({
            connector_version: job.previous_version ?? job.target_version,
            connector_build_number: job.previous_build_number,
            auto_update_enabled: true,
            update_state: "failed",
            update_target_version: job.target_version,
            update_target_build_number: job.target_build_number,
            update_error_code: errorCode,
          });
          return { ok: false, outcome: "failed", errorCode };
        }

        // Flip `current` atomically to the staged target version.
        try {
          await flipFn({
            installRoot: job.install_root,
            targetDirName: job.target_dir_name,
            platform: job.platform,
          });
        } catch (error) {
          const errorCode = sanitizeErrorCode(error, "current_flip_failed");
          if (wasEnabled) {
            await startFn(layout, {
              ...serviceOptionsBase,
              enableMarker: true,
            })
              .then(() =>
                waitFn({
                  dataDir: job.data_dir,
                  platform: job.platform,
                  ...(previousInstanceId === undefined
                    ? {}
                    : { previousInstanceId }),
                }),
              )
              .then(() => clearSwapRecoveryIntent(job.data_dir))
              .catch(() => undefined);
          }
          const nowMs = now();
          await updateAutoUpdateState(
            job.data_dir,
            (cur) => {
              const streak = cur.failure_streak + 1;
              return {
                ...cur,
                last_checked_at: new Date(nowMs).toISOString(),
                last_result: "failed",
                last_error_code: errorCode,
                failure_streak: streak,
                next_check_at: backoffNextCheckAt(streak, nowMs),
              };
            },
            nowMs,
          ).catch(() => undefined);
          await rm(jobPath, { force: true }).catch(() => undefined);
          await bestEffortReport({
            connector_version: job.previous_version ?? job.target_version,
            connector_build_number: job.previous_build_number,
            auto_update_enabled: true,
            update_state: "failed",
            update_target_version: job.target_version,
            update_target_build_number: job.target_build_number,
            update_error_code: errorCode,
          });
          return { ok: false, outcome: "failed", errorCode };
        }

        // Run SDK migration before starting the new service.
        let migrationState:
          | "not_required"
          | "cutover"
          | "complete"
          | "deferred"
          | "failed" = "failed";
        let migrationErrorCode = "sdk_migration_failed";
        try {
          const migration = await migrateFn({
            dataDir: job.data_dir,
            core: { command: layout.coreCommand },
            runtimeBuild: String(job.target_build_number),
            caller: "runtime-service",
            fence: async (_dataDir, action) => action(),
            sourceRuntime:
              job.previous_version !== null || job.previous_build_number !== null
                ? {
                    version: job.previous_version,
                    build_number: job.previous_build_number,
                  }
                : null,
          });
          migrationState = migration.state;
          if (migration.state === "deferred") {
            migrationErrorCode = sanitizeErrorCode(
              migration.code,
              "sdk_migration_deferred",
            );
          }
        } catch (error) {
          migrationState = "failed";
          migrationErrorCode = sanitizeErrorCode(
            error,
            "sdk_migration_failed",
          );
        }

        if (migrationState === "deferred" || migrationState === "failed") {
          // Obey the no-rollback contract once migration may have touched data:
          // keep `current` on the target version and leave service stopped/fenced.
          const nowMs = now();
          await updateAutoUpdateState(
            job.data_dir,
            (cur) => {
              const streak = cur.failure_streak + 1;
              return {
                ...cur,
                last_checked_at: new Date(nowMs).toISOString(),
                last_result: "failed",
                last_error_code: migrationErrorCode,
                failure_streak: streak,
                next_check_at: backoffNextCheckAt(streak, nowMs),
              };
            },
            nowMs,
          ).catch(() => undefined);
          await rm(jobPath, { force: true }).catch(() => undefined);
          await bestEffortReport({
            connector_version: job.target_version,
            connector_build_number: job.target_build_number,
            auto_update_enabled: true,
            update_state: "failed",
            update_target_version: job.target_version,
            update_target_build_number: job.target_build_number,
            update_error_code: migrationErrorCode,
          });
          return {
            ok: false,
            outcome: "failed",
            errorCode: migrationErrorCode,
          };
        }

        // Start the new service and verify readiness.
        try {
          await startFn(layout, {
            ...serviceOptionsBase,
            enableMarker: wasEnabled,
          });
          await waitFn({
            dataDir: job.data_dir,
            platform: job.platform,
            ...(previousInstanceId === undefined
              ? {}
              : { previousInstanceId }),
          });
        } catch (error) {
          const errorCode = sanitizeErrorCode(error, "new_version_start_failed");
          const canRollback =
            migrationState === "not_required" &&
            job.previous_dir_name !== null &&
            job.previous_dir_name !== job.target_dir_name;

          if (canRollback && job.previous_dir_name !== null) {
            let rolledBackFlipSucceeded = false;
            let rollbackHealthy = false;
            const rollbackPreviousInstanceId =
              (await readCurrentRuntimeInstanceId(job.data_dir)) ??
              previousInstanceId;
            try {
              await stopFn(layout, {
                ...serviceOptionsBase,
                disableMarker: wasEnabled,
                recordRecoveryIntent: wasEnabled,
                targetDirName: job.previous_dir_name,
                previousDirName: job.target_dir_name,
              }).catch(() => undefined);
              await flipFn({
                installRoot: job.install_root,
                targetDirName: job.previous_dir_name,
                platform: job.platform,
              });
              rolledBackFlipSucceeded = true;
              // Do NOT delete `job.target_dir_name` inside the helper process:
              // on Windows this helper executes from `<target_dir_name>/bin/node.exe`.
              await startFn(layout, {
                ...serviceOptionsBase,
                enableMarker: wasEnabled,
              });
              await waitFn({
                dataDir: job.data_dir,
                platform: job.platform,
                ...(rollbackPreviousInstanceId === undefined
                  ? {}
                  : { previousInstanceId: rollbackPreviousInstanceId }),
              });
              rollbackHealthy = true;
            } catch {
              rollbackHealthy = false;
            }

            if (rollbackHealthy) {
              await clearSwapRecoveryIntent(job.data_dir);
            }
            const outcome: SwapHelperOutcome = rollbackHealthy
              ? "rolled_back"
              : "failed";
            const nowMs = now();
            const nowIso = new Date(nowMs).toISOString();
            await updateAutoUpdateState(
              job.data_dir,
              (cur) => {
                const streak = cur.failure_streak + 1;
                return {
                  ...cur,
                  last_checked_at: nowIso,
                  last_result: outcome,
                  last_error_code: errorCode,
                  available_version: job.target_version,
                  available_build_number: job.target_build_number,
                  skipped_bad_version: {
                    version: job.target_version,
                    build_number: job.target_build_number,
                    error_code: errorCode,
                    recorded_at: nowIso,
                  },
                  failure_streak: streak,
                  next_check_at: backoffNextCheckAt(streak, nowMs),
                };
              },
              nowMs,
            ).catch(() => undefined);
            await rm(jobPath, { force: true }).catch(() => undefined);
            await bestEffortReport({
              connector_version: rolledBackFlipSucceeded
                ? (job.previous_version ?? job.target_version)
                : job.target_version,
              connector_build_number: rolledBackFlipSucceeded
                ? job.previous_build_number
                : job.target_build_number,
              auto_update_enabled: true,
              update_state: "failed",
              update_target_version: job.target_version,
              update_target_build_number: job.target_build_number,
              update_error_code: errorCode,
            });
            return { ok: false, outcome, errorCode };
          }

          // Post-migration failure or no previous version: obey no-rollback contract.
          const nowMs = now();
          await updateAutoUpdateState(
            job.data_dir,
            (cur) => {
              const streak = cur.failure_streak + 1;
              return {
                ...cur,
                last_checked_at: new Date(nowMs).toISOString(),
                last_result: "failed",
                last_error_code: errorCode,
                failure_streak: streak,
                next_check_at: backoffNextCheckAt(streak, nowMs),
              };
            },
            nowMs,
          ).catch(() => undefined);
          await rm(jobPath, { force: true }).catch(() => undefined);
          await bestEffortReport({
            connector_version: job.target_version,
            connector_build_number: job.target_build_number,
            auto_update_enabled: true,
            update_state: "failed",
            update_target_version: job.target_version,
            update_target_build_number: job.target_build_number,
            update_error_code: errorCode,
          });
          return { ok: false, outcome: "failed", errorCode };
        }

        // Success path: record previous healthy, clear recovery intent & job,
        // GC obsolete versions best-effort, and report up_to_date.
        const nowMs = now();
        const nowIso = new Date(nowMs).toISOString();
        if (
          job.previous_dir_name !== null &&
          job.previous_dir_name !== job.target_dir_name &&
          job.previous_version !== null &&
          job.previous_build_number !== null
        ) {
          await writePreviousHealthy(job.install_root, {
            schema_version: 1,
            version_dir_name: job.previous_dir_name,
            version: job.previous_version,
            build_number: job.previous_build_number,
            recorded_at: nowIso,
          }).catch(() => undefined);
        }
        await updateAutoUpdateState(
          job.data_dir,
          (cur) => ({
            ...cur,
            last_checked_at: nowIso,
            last_result: "updated",
            available_version: null,
            available_build_number: null,
            last_error_code: null,
            skipped_bad_version: null,
            failure_streak: 0,
            next_check_at: null,
          }),
          nowMs,
        ).catch(() => undefined);
        await clearSwapRecoveryIntent(job.data_dir);
        await rm(jobPath, { force: true }).catch(() => undefined);

        const keepNames = [
          job.target_dir_name,
          ...(job.previous_dir_name ? [job.previous_dir_name] : []),
        ];
        await gcFn({
          installRoot: job.install_root,
          keepNames,
          platform: job.platform,
        }).catch(() => undefined);

        await bestEffortReport({
          connector_version: job.target_version,
          connector_build_number: job.target_build_number,
          auto_update_enabled: true,
          update_state: "up_to_date",
          update_target_version: null,
          update_target_build_number: null,
          update_error_code: null,
        });

        return { ok: true, outcome: "updated", errorCode: null };
      },
      {
        lockOptions: deps.lockOptions,
        retryTimeoutMs: deps.lockRetryTimeoutMs,
        retryDelayMs: deps.lockRetryDelayMs,
        now,
      },
    );
  } catch (error) {
    if (error instanceof UpgradeLockBusyError) {
      // Remove stale pending job and report current local state so cloud does
      // not remain stuck on "updating" for 6-12h.
      await rm(jobPath, { force: true }).catch(() => undefined);
      const localState = await readAutoUpdateState(job.data_dir, now()).catch(
        () => null,
      );
      const currentBuild = await readCurrentInstalledBuild(job.install_root);
      const enabled = localState?.enabled ?? true;
      const effectiveVersion =
        currentBuild.version ?? job.previous_version ?? job.target_version;
      const effectiveBuild =
        currentBuild.buildNumber ?? job.previous_build_number;
      const alreadyAtTarget =
        effectiveBuild !== null && effectiveBuild >= job.target_build_number;
      const updateState: ConnectorUpdateState = !enabled
        ? "disabled"
        : alreadyAtTarget
          ? "up_to_date"
          : "update_available";
      await bestEffortReport({
        connector_version: effectiveVersion,
        connector_build_number: effectiveBuild,
        auto_update_enabled: enabled,
        update_state: updateState,
        update_target_version:
          updateState === "update_available" ? job.target_version : null,
        update_target_build_number:
          updateState === "update_available" ? job.target_build_number : null,
        update_error_code: null,
      });
      return {
        ok: false,
        outcome: "skipped_busy",
        errorCode: "upgrade_lock_busy",
      };
    }
    throw error;
  }
}

async function runQuickProbe(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    await new Promise<void>((resolve, reject) => {
      const probe = spawn(command, args, {
        shell: false,
        stdio: "ignore",
        env,
      });
      const timer = setTimeout(() => {
        probe.kill();
        reject(new Error("timeout"));
      }, 1_500);
      probe.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      probe.once("exit", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`exit_${code ?? "null"}`));
      });
    });
    return true;
  } catch {
    return false;
  }
}

async function defaultCanUseUserSystemd(
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (process.platform !== "linux") return false;
  return (
    (await runQuickProbe("systemctl", ["--user", "show-environment"], env)) &&
    (await runQuickProbe("systemd-run", ["--version"], env))
  );
}

async function spawnDetachedAndAwait(
  spawnFn: typeof spawn,
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ pid?: number }> {
  const child = spawnFn(command, args, {
    shell: false,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...env },
  });
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      child.off?.("spawn", onSpawn);
      reject(error);
    };
    const onSpawn = () => {
      if (settled) return;
      settled = true;
      child.off?.("error", onError);
      // Keep a no-op error listener so late async spawn errors never crash the daemon.
      child.on?.("error", () => undefined);
      resolve();
    };
    child.once("error", onError);
    child.once("spawn", onSpawn);
  });
  child.unref();
  return { pid: child.pid };
}

export async function spawnDetachedSwapHelper(options: {
  newVersionDir: string;
  jobPath: string;
  platform?: RuntimePlatform;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: typeof spawn;
  canUseUserSystemd?: (env: NodeJS.ProcessEnv) => Promise<boolean>;
}): Promise<{ pid?: number }> {
  const platform =
    options.platform ??
    (process.platform === "win32"
      ? "win32"
      : process.platform === "darwin"
        ? "darwin"
        : "linux");
  const nodeName = platform === "win32" ? "node.exe" : "node";
  const nodeExe = path.join(options.newVersionDir, "bin", nodeName);
  const runtimeCjs = path.join(options.newVersionDir, "runtime", "runtime.cjs");

  for (const required of [nodeExe, runtimeCjs]) {
    const info = await lstat(required).catch(() => null);
    if (!info?.isFile() || info.isSymbolicLink()) {
      throw new Error("swap_helper_binary_missing");
    }
  }
  const spawnFn = options.spawnImpl ?? spawn;
  const spawnEnv = { ...(options.env ?? process.env) };

  if (platform === "linux") {
    const checkSystemd =
      options.canUseUserSystemd ??
      (process.platform === "linux"
        ? defaultCanUseUserSystemd
        : async () => false);
    const useSystemdScope = await checkSystemd(spawnEnv).catch(() => false);
    if (useSystemdScope) {
      try {
        return await spawnDetachedAndAwait(
          spawnFn,
          "systemd-run",
          [
            "--user",
            "--scope",
            "--quiet",
            "--",
            nodeExe,
            runtimeCjs,
            "swap-helper",
            "--job",
            options.jobPath,
          ],
          spawnEnv,
        );
      } catch {
        // Fall back smoothly to direct detached node spawn if systemd-run fails.
      }
    }
  }

  return spawnDetachedAndAwait(
    spawnFn,
    nodeExe,
    [runtimeCjs, "swap-helper", "--job", options.jobPath],
    spawnEnv,
  );
}
