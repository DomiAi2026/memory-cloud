import { readFileSync } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type AutoUpdateResult,
  type AutoUpdateState,
  type ConnectorStatusReport,
  type ConnectorUpdateState,
  defaultAutoUpdateState,
  defaultManagedInstallRoot,
  gcOldVersions,
  isPathWithinRoot,
  isValidBuildNumber,
  isValidVersionDirName,
  isValidVersionString,
  normalizeReadlinkTarget,
  POSIX_READ_FLAGS,
  readAutoUpdateState,
  recoverInterruptedSwapIfNeeded,
  reportConnectorStatusOnce,
  resolveDefaultDataDir,
  resolveHomeDirectory,
  resolveInstallRootFromRuntime,
  resolveLocalBuildInfo,
  resolveRuntimeCliConfig,
  type RuntimePlatform,
  type SimpleHttpRequest,
  type SkippedBadVersion,
  sameFilePath,
  updateAutoUpdateState,
  writePreviousHealthy,
} from "@one-memory/runtime-control";
import {
  createFetchHttpRequest,
  isLoopbackUrl,
  normalizeBaseUrl,
} from "./cloud-client.js";
import { resolveCredentialForRead } from "./cloud-credential.js";
import { EXIT_FAILED, EXIT_OK } from "./exit-codes.js";
import { CLI_BUILD_NUMBER, CLI_VERSION, PRODUCT } from "./version.js";

export type AutoUpdateAction = "on" | "off" | "status" | "record-install";

export interface ParsedAutoUpdateArgs {
  action: AutoUpdateAction;
  json: boolean;
  dataDir?: string;
  installRoot?: string;
  previousDir?: string;
}

export interface LocalConnectorBuildInfo {
  version: string;
  buildNumber: number | null;
  installRoot: string | null;
  currentDirName: string | null;
}

export interface ConnectorUpdateStatusView {
  connector_version: string | null;
  connector_build_number: number | null;
  auto_update_enabled: boolean;
  last_checked_at: string | null;
  available_version: string | null;
  available_build_number: number | null;
  last_result: AutoUpdateResult | null;
  last_error_code: string | null;
  skipped_bad_version: SkippedBadVersion | null;
}

export interface AutoUpdateCommandOptions {
  args: ParsedAutoUpdateArgs;
  environment?: NodeJS.ProcessEnv;
  executable?: string;
  platform?: NodeJS.Platform;
  fetchImpl?: typeof fetch;
  httpRequest?: SimpleHttpRequest;
  reportConnectorStatus?: typeof reportConnectorStatusOnce;
  out?: (text: string) => void;
  err?: (text: string) => void;
}

const RESULT_LABELS: Readonly<Record<AutoUpdateResult, string>> = {
  updated: "已更新",
  up_to_date: "已是最新",
  update_available: "有可用新版本",
  skipped_paused: "已跳过（服务端暂停自动更新）",
  skipped_policy_unreachable: "已跳过（暂无法获取云端更新策略）",
  skipped_disabled: "已关闭自动更新",
  skipped_busy: "已跳过（连接器忙碌）",
  skipped_bad_version: "已跳过故障版本",
  skipped_unauthorized: "已跳过（设备登录已失效）",
  skipped_unmanaged_layout: "已跳过（非受管安装目录）",
  skipped_unknown_local_build: "已跳过（无法识别当前构建号）",
  skipped_app_managed: "由桌面端托管",
  failed: "更新失败",
  rolled_back: "已自动回滚至上一版本",
};

export function formatAutoUpdateResultLabel(
  result: AutoUpdateResult | null,
): string {
  if (result === null) return "未记录";
  return RESULT_LABELS[result] ?? result;
}

function runtimePlatformFromNode(
  platform: NodeJS.Platform = process.platform,
): RuntimePlatform {
  return platform === "win32"
    ? "win32"
    : platform === "darwin"
      ? "darwin"
      : "linux";
}

const MAX_LOCAL_MANIFEST_BYTES = 256 * 1024;

export function isLoopbackHttpOptIn(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    environment.ONE_MEMORY_TEST_ISOLATED === "1" ||
    environment.MEMCLOUD_ALLOW_INSECURE_FETCH === "1" ||
    environment.MEMHUB_ALLOW_INSECURE_FETCH === "1"
  );
}

/**
 * Strictly validate and normalize an install root candidate:
 * rejects control characters, raw `..` segments, relative paths,
 * Windows UNC/drive-relative paths, and filesystem roots (e.g. `/` or `C:\`),
 * stripping a single trailing `current` segment.
 */
export function normalizeSafeInstallRoot(
  rawPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!rawPath) return null;
  const trimmed = rawPath.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return null;
  const rawSegments = trimmed.split(/[\\/]+/);
  if (rawSegments.includes("..")) return null;
  const paths = platform === "win32" ? path.win32 : path.posix;
  if (platform === "win32") {
    if (!/^[A-Za-z]:[\\/]/.test(trimmed)) return null;
  } else if (!paths.isAbsolute(trimmed)) {
    return null;
  }
  const resolved = paths.resolve(trimmed);
  const base = paths.basename(resolved);
  const isCurrent =
    platform === "win32" ? base.toLowerCase() === "current" : base === "current";
  const stripped = isCurrent ? paths.dirname(resolved) : resolved;
  const parsedRoot = paths.parse(stripped).root;
  if (!stripped || stripped === parsedRoot) return null;
  return stripped;
}

function isValidAbsPath(value: string, platform: NodeJS.Platform): boolean {
  const paths = platform === "win32" ? path.win32 : path.posix;
  return paths.isAbsolute(value) && !/[\0\r\n]/.test(value);
}

export function parseAutoUpdateArgs(
  arguments_: readonly string[],
  platform: NodeJS.Platform = process.platform,
): ParsedAutoUpdateArgs | null {
  let action: AutoUpdateAction | undefined;
  let json = false;
  let dataDir: string | undefined;
  let installRoot: string | undefined;
  let previousDir: string | undefined;

  for (let index = 0; index < arguments_.length; index += 1) {
    const item = arguments_[index];
    if (item === "--json") {
      if (json) return null;
      json = true;
      continue;
    }
    if (item === "--data-dir") {
      const value = arguments_[index + 1];
      if (
        dataDir !== undefined ||
        !value ||
        value.startsWith("--") ||
        !isValidAbsPath(value, platform)
      ) {
        return null;
      }
      dataDir = value;
      index += 1;
      continue;
    }
    if (item === "--install-root") {
      const value = arguments_[index + 1];
      if (
        installRoot !== undefined ||
        !value ||
        value.startsWith("--") ||
        normalizeSafeInstallRoot(value, platform) === null
      ) {
        return null;
      }
      installRoot = value;
      index += 1;
      continue;
    }
    if (item === "--previous-dir") {
      const value = arguments_[index + 1];
      if (previousDir !== undefined || !value || value.startsWith("--")) {
        return null;
      }
      previousDir = value;
      index += 1;
      continue;
    }
    if (item.startsWith("-")) return null;
    if (action !== undefined) return null;
    if (
      item === "on" ||
      item === "off" ||
      item === "status" ||
      item === "record-install"
    ) {
      action = item;
      continue;
    }
    return null;
  }

  if (action === undefined) return null;
  if (previousDir !== undefined && action !== "record-install") return null;

  return {
    action,
    json,
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(installRoot !== undefined ? { installRoot } : {}),
    ...(previousDir !== undefined ? { previousDir } : {}),
  };
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveConnectorCloudBaseUrl(
  dataDir: string,
  environment: NodeJS.ProcessEnv = process.env,
): string | null {
  let persisted: string | undefined;
  try {
    const raw = readFileSync(path.join(dataDir, "cloud-config.json"), "utf8");
    const parsed = JSON.parse(raw) as { base_url?: unknown };
    if (typeof parsed.base_url === "string") {
      persisted = nonEmpty(parsed.base_url);
    }
  } catch {
    persisted = undefined;
  }

  const candidate =
    nonEmpty(environment.MEMCLOUD_CLOUD_URL) ??
    nonEmpty(environment.MEMHUB_CLOUD_URL) ??
    nonEmpty(environment.ONE_MEMORY_CLOUD_BASE_URL) ??
    persisted;
  if (!candidate) return null;
  try {
    return new URL(normalizeBaseUrl(candidate)).origin;
  } catch {
    return null;
  }
}

export function resolveConnectorCloudAuth(options: {
  dataDir: string;
  environment?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  baseUrl?: string;
}): { baseUrl: string; token: string } | null {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  let baseUrl: string | null;
  if (options.baseUrl !== undefined) {
    // Fail closed when an explicit baseUrl is invalid rather than falling back to another origin.
    try {
      baseUrl = new URL(normalizeBaseUrl(options.baseUrl)).origin;
    } catch {
      return null;
    }
  } else {
    baseUrl = resolveConnectorCloudBaseUrl(options.dataDir, environment);
  }
  if (!baseUrl) return null;
  try {
    const scopedEnv: NodeJS.ProcessEnv = {
      ...environment,
      ONE_MEMORY_DATA_DIR: options.dataDir,
    };
    const { token } = resolveCredentialForRead(platform, scopedEnv, baseUrl);
    if (!token) return null;
    return { baseUrl, token };
  } catch {
    return null;
  }
}

async function readManifestVersionAndBuild(manifestFile: string): Promise<{
  found: boolean;
  version: string | null;
  buildNumber: number | null;
}> {
  const info = await lstat(manifestFile).catch(() => null);
  if (
    !info ||
    info.isSymbolicLink() ||
    !info.isFile() ||
    info.size > MAX_LOCAL_MANIFEST_BYTES
  ) {
    return { found: false, version: null, buildNumber: null };
  }
  let raw: string;
  try {
    const handle = await open(manifestFile, POSIX_READ_FLAGS);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_LOCAL_MANIFEST_BYTES) {
        return { found: false, version: null, buildNumber: null };
      }
      raw = await handle.readFile({ encoding: "utf8" });
    } finally {
      await handle.close();
    }
  } catch {
    return { found: false, version: null, buildNumber: null };
  }
  try {
    const parsed = JSON.parse(raw) as {
      version?: unknown;
      build_number?: unknown;
    };
    const version = isValidVersionString(parsed.version)
      ? parsed.version
      : null;
    const buildNumber = isValidBuildNumber(parsed.build_number)
      ? parsed.build_number
      : null;
    return { found: true, version, buildNumber };
  } catch {
    return { found: false, version: null, buildNumber: null };
  }
}

async function readCurrentDirName(
  installRoot: string,
  platform: RuntimePlatform,
): Promise<string | null> {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const currentLink = paths.join(installRoot, "current");
  const versionsDir = paths.join(installRoot, "versions");
  const rawTarget = await readlink(currentLink).catch(() => null);
  if (rawTarget === null) return null;
  const resolvedTarget = paths.resolve(
    installRoot,
    normalizeReadlinkTarget(rawTarget, platform),
  );
  if (
    isPathWithinRoot(versionsDir, resolvedTarget, platform) &&
    sameFilePath(paths.dirname(resolvedTarget), versionsDir, platform)
  ) {
    return paths.basename(resolvedTarget);
  }
  return null;
}

async function candidateInstallRoots(options: {
  explicitInstallRoot?: string;
  environment: NodeJS.ProcessEnv;
  executable?: string;
  platform: RuntimePlatform;
}): Promise<string[]> {
  const paths = options.platform === "win32" ? path.win32 : path.posix;
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | null | undefined) => {
    const normalized = normalizeSafeInstallRoot(raw ?? undefined, options.platform);
    if (normalized === null) return;
    const key =
      options.platform === "win32" ? normalized.toLowerCase() : normalized;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(normalized);
    }
  };

  if (options.explicitInstallRoot) {
    add(options.explicitInstallRoot);
    return candidates;
  }

  const config = resolveRuntimeCliConfig(options.environment, options.executable);
  const managed = await resolveInstallRootFromRuntime(
    config,
    options.environment,
    options.platform,
  ).catch(() => null);
  add(managed);
  add(options.environment.ONE_MEMORY_INSTALL_ROOT);

  if (options.executable) {
    const resolvedExec = paths.resolve(options.executable);
    const binDir = paths.dirname(resolvedExec);
    const binBase = paths.basename(binDir);
    const isBin =
      options.platform === "win32"
        ? binBase.toLowerCase() === "bin"
        : binBase === "bin";
    if (isBin) {
      const parent = paths.dirname(binDir);
      const grandParent = paths.dirname(parent);
      const parentBase = paths.basename(parent);
      const grandBase = paths.basename(grandParent);
      if (
        (options.platform === "win32"
          ? grandBase.toLowerCase() === "versions"
          : grandBase === "versions")
      ) {
        add(paths.dirname(grandParent));
      } else if (
        (options.platform === "win32"
          ? parentBase.toLowerCase() === "current"
          : parentBase === "current")
      ) {
        add(grandParent);
      } else {
        add(parent);
      }
    }
  }

  const home = resolveHomeDirectory(options.environment) ?? os.homedir();
  if (home) {
    add(paths.join(home, ".memcloud"));
    add(
      defaultManagedInstallRoot(
        options.platform,
        home,
        options.environment.LOCALAPPDATA,
      ),
    );
  }
  return candidates;
}

export async function resolveLocalConnectorBuildInfo(options: {
  environment?: NodeJS.ProcessEnv;
  executable?: string;
  installRoot?: string;
  platform?: NodeJS.Platform;
}): Promise<LocalConnectorBuildInfo> {
  const environment = options.environment ?? process.env;
  const platform = runtimePlatformFromNode(options.platform ?? process.platform);
  const paths = platform === "win32" ? path.win32 : path.posix;
  const config = resolveRuntimeCliConfig(environment, options.executable);
  const roots = await candidateInstallRoots({
    explicitInstallRoot: options.installRoot,
    environment,
    executable: options.executable,
    platform,
  });

  let detectedInstallRoot: string | null = options.installRoot
    ? normalizeSafeInstallRoot(options.installRoot, platform)
    : null;
  let manifestFound = false;
  let version: string | null = null;
  let buildNumber: number | null = null;
  let currentDirName: string | null = null;

  for (const root of roots) {
    const manifestPath = paths.join(root, "current", "manifest.json");
    const fromManifest = await readManifestVersionAndBuild(manifestPath);
    const dirName = await readCurrentDirName(root, platform);
    if (
      fromManifest.found ||
      fromManifest.version !== null ||
      fromManifest.buildNumber !== null ||
      dirName !== null
    ) {
      detectedInstallRoot = root;
      manifestFound = fromManifest.found;
      version = fromManifest.version;
      buildNumber = fromManifest.buildNumber;
      currentDirName = dirName;
      break;
    }
  }

  // Never mix a target Runtime manifest's version (or an explicit installRoot
  // without a manifest) with this CLI binary's own buildIdentity / CLI_BUILD_NUMBER.
  const mayFallbackToCliBuild = !manifestFound && !options.installRoot;

  if (mayFallbackToCliBuild && (version === null || buildNumber === null)) {
    const fallback = await resolveLocalBuildInfo(
      config,
      detectedInstallRoot,
      platform,
    ).catch(() => ({
      version: null,
      buildNumber: null,
      currentDirName: null,
    }));
    if (version === null && fallback.version !== null) {
      version = fallback.version;
    }
    if (buildNumber === null && fallback.buildNumber !== null) {
      buildNumber = fallback.buildNumber;
    }
    if (currentDirName === null && fallback.currentDirName !== null) {
      currentDirName = fallback.currentDirName;
    }
  }

  if (version === null) {
    version = isValidVersionString(CLI_VERSION) ? CLI_VERSION : "0.0.0";
  }
  if (
    mayFallbackToCliBuild &&
    buildNumber === null &&
    isValidBuildNumber(CLI_BUILD_NUMBER)
  ) {
    buildNumber = CLI_BUILD_NUMBER;
  }

  return {
    version,
    buildNumber,
    installRoot: detectedInstallRoot,
    currentDirName,
  };
}

export async function readConnectorUpdateStatus(options: {
  dataDir: string;
  environment?: NodeJS.ProcessEnv;
  executable?: string;
  installRoot?: string;
  platform?: NodeJS.Platform;
}): Promise<ConnectorUpdateStatusView> {
  const [local, state] = await Promise.all([
    resolveLocalConnectorBuildInfo({
      environment: options.environment,
      executable: options.executable,
      installRoot: options.installRoot,
      platform: options.platform,
    }),
    readAutoUpdateState(options.dataDir).catch(() => defaultAutoUpdateState()),
  ]);

  return {
    connector_version: local.version,
    connector_build_number: local.buildNumber,
    auto_update_enabled: state.enabled,
    last_checked_at: state.last_checked_at,
    available_version: state.available_version,
    available_build_number: state.available_build_number,
    last_result: state.last_result,
    last_error_code: state.last_error_code,
    skipped_bad_version: state.skipped_bad_version,
  };
}

function deriveConnectorUpdateState(
  state: AutoUpdateState,
  localBuildNumber: number | null,
  overrideState?: ConnectorUpdateState,
): {
  update_state: ConnectorUpdateState;
  update_target_version: string | null;
  update_target_build_number: number | null;
  update_error_code: string | null;
} {
  if (overrideState !== undefined) {
    return {
      update_state: overrideState,
      update_target_version: null,
      update_target_build_number: null,
      update_error_code: null,
    };
  }
  if (!state.enabled) {
    return {
      update_state: "disabled",
      update_target_version: null,
      update_target_build_number: null,
      update_error_code: null,
    };
  }
  if (state.skipped_bad_version !== null) {
    return {
      update_state: "failed",
      update_target_version: state.skipped_bad_version.version,
      update_target_build_number: state.skipped_bad_version.build_number,
      update_error_code: state.skipped_bad_version.error_code,
    };
  }
  if (
    (state.last_result === "failed" || state.last_result === "rolled_back") &&
    state.last_error_code !== null
  ) {
    return {
      update_state: "failed",
      update_target_version: state.available_version,
      update_target_build_number: state.available_build_number,
      update_error_code: state.last_error_code,
    };
  }
  if (
    state.available_version !== null &&
    state.available_build_number !== null &&
    (localBuildNumber === null ||
      state.available_build_number > localBuildNumber)
  ) {
    return {
      update_state: "update_available",
      update_target_version: state.available_version,
      update_target_build_number: state.available_build_number,
      update_error_code: null,
    };
  }
  return {
    update_state: "up_to_date",
    update_target_version: null,
    update_target_build_number: null,
    update_error_code: null,
  };
}

export async function reportCurrentConnectorStatusBestEffort(options: {
  dataDir: string;
  environment?: NodeJS.ProcessEnv;
  executable?: string;
  installRoot?: string;
  platform?: NodeJS.Platform;
  cloudBaseUrl?: string;
  token?: string;
  versionOverride?: string;
  buildNumberOverride?: number | null;
  stateOverride?: AutoUpdateState;
  updateStateOverride?: ConnectorUpdateState;
  fetchImpl?: typeof fetch;
  httpRequest?: SimpleHttpRequest;
  reportConnectorStatus?: typeof reportConnectorStatusOnce;
  timeoutMs?: number;
}): Promise<boolean> {
  try {
    const environment = options.environment ?? process.env;
    const platform = options.platform ?? process.platform;
    let baseUrl: string | null = options.cloudBaseUrl ?? null;
    let token: string | null = options.token ?? null;
    if (!baseUrl || !token) {
      const auth = resolveConnectorCloudAuth({
        dataDir: options.dataDir,
        environment,
        platform,
        baseUrl: baseUrl ?? undefined,
      });
      if (!auth) return false;
      baseUrl = auth.baseUrl;
      token = auth.token;
    }

    const local =
      options.versionOverride !== undefined
        ? {
            version: options.versionOverride,
            buildNumber:
              options.buildNumberOverride !== undefined
                ? options.buildNumberOverride
                : null,
          }
        : await resolveLocalConnectorBuildInfo({
            environment,
            executable: options.executable,
            installRoot: options.installRoot,
            platform,
          });
    const state =
      options.stateOverride ??
      (await readAutoUpdateState(options.dataDir).catch(() =>
        defaultAutoUpdateState(),
      ));
    const derived = deriveConnectorUpdateState(
      state,
      local.buildNumber,
      options.updateStateOverride,
    );

    const status: ConnectorStatusReport = {
      connector_version: local.version,
      connector_build_number: local.buildNumber,
      auto_update_enabled: state.enabled,
      update_state: derived.update_state,
      update_target_version: derived.update_target_version,
      update_target_build_number: derived.update_target_build_number,
      update_error_code: derived.update_error_code,
    };
    const allowLoopback = isLoopbackUrl(baseUrl);
    const httpRequest =
      options.httpRequest ??
      (options.fetchImpl
        ? createFetchHttpRequest(options.fetchImpl, {
            allowLoopbackHttp: allowLoopback,
          })
        : undefined);
    const reportFn =
      options.reportConnectorStatus ?? reportConnectorStatusOnce;
    const result = await reportFn({
      cloudBaseUrl: baseUrl,
      token,
      status,
      timeoutMs: options.timeoutMs ?? 3_000,
      allowLoopbackHttp: allowLoopback,
      ...(httpRequest ? { httpRequest } : {}),
    });
    return result.ok;
  } catch {
    return false;
  }
}

function parseVersionAndBuildFromDirName(dirName: string): {
  version: string;
  buildNumber: number;
} {
  const buildMatch = dirName.match(/^(.+?)-b(\d+)-(?:darwin|linux|win32)-/);
  if (buildMatch) {
    const version = isValidVersionString(buildMatch[1])
      ? buildMatch[1]
      : "0.0.0";
    const parsedBuild = Number(buildMatch[2]);
    return {
      version,
      buildNumber: isValidBuildNumber(parsedBuild) ? parsedBuild : 0,
    };
  }
  const plainMatch = dirName.match(/^(.+?)-(?:darwin|linux|win32)-/);
  if (plainMatch && isValidVersionString(plainMatch[1])) {
    return { version: plainMatch[1], buildNumber: 0 };
  }
  return { version: "0.0.0", buildNumber: 0 };
}

export async function recordPreviousHealthyFromDirName(options: {
  installRoot: string;
  previousDirName: string;
  currentDirName?: string | null;
  platform?: NodeJS.Platform;
}): Promise<boolean> {
  try {
    const platform = runtimePlatformFromNode(
      options.platform ?? process.platform,
    );
    const paths = platform === "win32" ? path.win32 : path.posix;
    const dirName = options.previousDirName.trim();
    if (!isValidVersionDirName(dirName)) return false;
    if (
      options.currentDirName &&
      (platform === "win32"
        ? options.currentDirName.toLowerCase() === dirName.toLowerCase()
        : options.currentDirName === dirName)
    ) {
      return false;
    }

    const installRoot = normalizeSafeInstallRoot(options.installRoot, platform);
    if (installRoot === null) return false;
    const rootInfo = await lstat(installRoot).catch(() => null);
    if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) return false;

    const versionsDir = paths.join(installRoot, "versions");
    const versionsInfo = await lstat(versionsDir).catch(() => null);
    if (!versionsInfo?.isDirectory() || versionsInfo.isSymbolicLink()) {
      return false;
    }
    const candidate = paths.resolve(versionsDir, dirName);
    if (
      !isPathWithinRoot(versionsDir, candidate, platform) ||
      !sameFilePath(paths.dirname(candidate), versionsDir, platform)
    ) {
      return false;
    }
    const info = await lstat(candidate).catch(() => null);
    if (!info?.isDirectory() || info.isSymbolicLink()) return false;

    const fromManifest = await readManifestVersionAndBuild(
      paths.join(candidate, "manifest.json"),
    );
    const fallback = parseVersionAndBuildFromDirName(dirName);
    const version = fromManifest.version ?? fallback.version;
    const buildNumber = fromManifest.buildNumber ?? fallback.buildNumber;

    await writePreviousHealthy(installRoot, {
      schema_version: 1,
      version_dir_name: dirName,
      version,
      build_number: buildNumber,
      recorded_at: new Date().toISOString(),
    });
    return true;
  } catch {
    return false;
  }
}

export async function recordPostInstallStateBestEffort(options: {
  dataDir: string;
  installRoot?: string | null;
  previousDirName?: string | null;
  environment?: NodeJS.ProcessEnv;
  executable?: string;
  platform?: NodeJS.Platform;
  versionOverride?: string;
  buildNumberOverride?: number | null;
  fetchImpl?: typeof fetch;
  httpRequest?: SimpleHttpRequest;
  reportConnectorStatus?: typeof reportConnectorStatusOnce;
}): Promise<{
  state: AutoUpdateState;
  previousHealthyRecorded: boolean;
  gcRemoved: string[];
  reported: boolean;
  local: LocalConnectorBuildInfo;
}> {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const local = await resolveLocalConnectorBuildInfo({
    environment,
    executable: options.executable,
    installRoot: options.installRoot ?? undefined,
    platform,
  });
  const effectiveVersion = options.versionOverride ?? local.version;
  const effectiveBuild =
    options.buildNumberOverride !== undefined
      ? options.buildNumberOverride
      : local.buildNumber;
  const effectiveInstallRoot = options.installRoot ?? local.installRoot;

  let state: AutoUpdateState;
  try {
    state = await updateAutoUpdateState(options.dataDir, (current) => {
      const clearAvailable =
        current.available_build_number === null ||
        effectiveBuild === null ||
        current.available_build_number <= effectiveBuild;
      const nextResult: AutoUpdateResult | null = current.enabled
        ? clearAvailable
          ? "up_to_date"
          : "update_available"
        : current.last_result === "failed" ||
            current.last_result === "rolled_back" ||
            current.last_result === "skipped_bad_version"
          ? "skipped_disabled"
          : current.last_result;
      return {
        ...current,
        skipped_bad_version: null,
        last_error_code: null,
        failure_streak: 0,
        ...(clearAvailable
          ? { available_version: null, available_build_number: null }
          : {}),
        last_result: nextResult,
      };
    });
  } catch {
    state = defaultAutoUpdateState();
  }

  let previousHealthyRecorded = false;
  if (effectiveInstallRoot && options.previousDirName) {
    previousHealthyRecorded = await recordPreviousHealthyFromDirName({
      installRoot: effectiveInstallRoot,
      previousDirName: options.previousDirName,
      currentDirName: local.currentDirName,
      platform,
    });
  }

  let gcRemoved: string[] = [];
  const normalizedGcRoot = effectiveInstallRoot
    ? (normalizeSafeInstallRoot(effectiveInstallRoot, platform) ??
      effectiveInstallRoot)
    : null;
  if (normalizedGcRoot) {
    try {
      const gc = await gcOldVersions({
        installRoot: normalizedGcRoot,
        keepNames: options.previousDirName ? [options.previousDirName] : [],
        platform,
      });
      gcRemoved = gc.removed;
    } catch {
      gcRemoved = [];
    }
  }

  const reported = await reportCurrentConnectorStatusBestEffort({
    dataDir: options.dataDir,
    environment,
    executable: options.executable,
    installRoot: effectiveInstallRoot ?? undefined,
    platform,
    versionOverride: effectiveVersion,
    buildNumberOverride: effectiveBuild,
    stateOverride: state,
    fetchImpl: options.fetchImpl,
    httpRequest: options.httpRequest,
    reportConnectorStatus: options.reportConnectorStatus,
  });

  return {
    state,
    previousHealthyRecorded,
    gcRemoved,
    reported,
    local: {
      ...local,
      version: effectiveVersion,
      buildNumber: effectiveBuild,
      installRoot: effectiveInstallRoot,
    },
  };
}

export function renderConnectorUpdateLines(
  view: ConnectorUpdateStatusView,
): string[] {
  const versionText = view.connector_version
    ? view.connector_build_number !== null
      ? `v${view.connector_version}（build ${view.connector_build_number}）`
      : `v${view.connector_version}`
    : "未知";
  const lines: string[] = [
    `连接器版本：${versionText}`,
    `自动更新：${view.auto_update_enabled ? "开启" : "关闭"}`,
  ];
  if (view.last_checked_at !== null) {
    lines.push(`最近检查：${view.last_checked_at}`);
  }
  if (view.available_version !== null) {
    const availText =
      view.available_build_number !== null
        ? `v${view.available_version}（build ${view.available_build_number}）`
        : `v${view.available_version}`;
    lines.push(`可用新版本：${availText}`);
  }
  if (view.last_result !== null) {
    lines.push(`最近更新结果：${formatAutoUpdateResultLabel(view.last_result)}`);
  }
  if (view.last_error_code !== null) {
    lines.push(`最近错误码：${view.last_error_code}`);
  }
  if (view.skipped_bad_version !== null) {
    lines.push(
      `已跳过故障版本：v${view.skipped_bad_version.version}（build ${view.skipped_bad_version.build_number}，${view.skipped_bad_version.error_code}）`,
    );
  }
  return lines;
}

export function renderAutoUpdateStatusText(
  view: ConnectorUpdateStatusView,
): string {
  return `${renderConnectorUpdateLines(view).join("\n")}\n`;
}

export async function runAutoUpdateCommand(
  options: AutoUpdateCommandOptions,
): Promise<number> {
  const out = options.out ?? ((text) => process.stdout.write(text));
  const err = options.err ?? ((text) => process.stderr.write(text));
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = resolveHomeDirectory(environment) ?? os.homedir();
  const dataDir =
    options.args.dataDir ??
    resolveDefaultDataDir(home, environment, runtimePlatformFromNode(platform));

  if (options.args.action === "status") {
    await recoverInterruptedSwapIfNeeded(dataDir).catch(() => undefined);
    const view = await readConnectorUpdateStatus({
      dataDir,
      environment,
      executable: options.executable,
      installRoot: options.args.installRoot,
      platform,
    });
    if (options.args.json) {
      out(
        `${JSON.stringify({
          schema_version: 1,
          product: PRODUCT,
          command: "auto-update",
          action: "status",
          data_dir: dataDir,
          ...view,
        })}\n`,
      );
    } else {
      out(renderAutoUpdateStatusText(view));
    }
    return EXIT_OK;
  }

  if (options.args.action === "on" || options.args.action === "off") {
    const enabled = options.args.action === "on";
    let state: AutoUpdateState;
    try {
      state = await updateAutoUpdateState(dataDir, (current) => ({
        ...current,
        enabled,
        ...(enabled && current.last_result === "skipped_disabled"
          ? { last_result: null }
          : {}),
      }));
    } catch (error) {
      const code =
        error instanceof Error && error.message
          ? error.message
          : "auto_update_state_write_failed";
      if (options.args.json) {
        err(
          `${JSON.stringify({
            schema_version: 1,
            product: PRODUCT,
            command: "auto-update",
            action: options.args.action,
            status: "error",
            code,
            exit_code: EXIT_FAILED,
          })}\n`,
        );
      } else {
        err(`${PRODUCT}: 保存自动更新配置失败（${code}）。\n`);
      }
      return EXIT_FAILED;
    }

    const local = await resolveLocalConnectorBuildInfo({
      environment,
      executable: options.executable,
      installRoot: options.args.installRoot,
      platform,
    });
    const reported = await reportCurrentConnectorStatusBestEffort({
      dataDir,
      environment,
      executable: options.executable,
      installRoot: options.args.installRoot,
      platform,
      versionOverride: local.version,
      buildNumberOverride: local.buildNumber,
      stateOverride: state,
      updateStateOverride: enabled ? undefined : "disabled",
      fetchImpl: options.fetchImpl,
      httpRequest: options.httpRequest,
      reportConnectorStatus: options.reportConnectorStatus,
    });

    if (options.args.json) {
      out(
        `${JSON.stringify({
          schema_version: 1,
          product: PRODUCT,
          command: "auto-update",
          action: options.args.action,
          data_dir: dataDir,
          connector_version: local.version,
          connector_build_number: local.buildNumber,
          auto_update_enabled: state.enabled,
          reported,
          last_checked_at: state.last_checked_at,
          available_version: state.available_version,
          available_build_number: state.available_build_number,
          last_result: state.last_result,
          last_error_code: state.last_error_code,
          skipped_bad_version: state.skipped_bad_version,
        })}\n`,
      );
    } else if (enabled) {
      out("已开启连接器自动更新。\n");
    } else {
      out(
        "已关闭连接器自动更新。后台将不再自动下载或切换新版本；你仍可随时手动运行 memcloud upgrade --yes。\n",
      );
    }
    return EXIT_OK;
  }

  // `record-install`: best-effort internal helper invoked by install.sh / install.ps1
  const recorded = await recordPostInstallStateBestEffort({
    dataDir,
    installRoot: options.args.installRoot,
    previousDirName: options.args.previousDir,
    environment,
    executable: options.executable,
    platform,
    fetchImpl: options.fetchImpl,
    httpRequest: options.httpRequest,
    reportConnectorStatus: options.reportConnectorStatus,
  });

  if (options.args.json) {
    out(
      `${JSON.stringify({
        schema_version: 1,
        product: PRODUCT,
        command: "auto-update",
        action: "record-install",
        data_dir: dataDir,
        connector_version: recorded.local.version,
        connector_build_number: recorded.local.buildNumber,
        auto_update_enabled: recorded.state.enabled,
        previous_healthy_recorded: recorded.previousHealthyRecorded,
        gc_removed: recorded.gcRemoved,
        reported: recorded.reported,
      })}\n`,
    );
  }
  return EXIT_OK;
}
