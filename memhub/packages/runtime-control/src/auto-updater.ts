import { lstat, readFile, readlink, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type CloudTokenSourceOptions,
  createCloudTokenSource,
} from "@one-memory/host-bridge";
import axios from "axios";
import { HttpsProxyAgent } from "https-proxy-agent";
// @ts-expect-error upstream package has no declaration file
import { getProxyForUrl } from "proxy-from-env";
import {
  type AutoUpdateResult,
  type AutoUpdateState,
  clampNextCheckAt,
  isValidBuildNumber,
  isValidVersionString,
  readAutoUpdateState,
  sanitizeErrorCode,
  updateAutoUpdateState,
} from "./auto-update-state.js";
import {
  assertPrivateNode,
  isPathWithinRoot,
  normalizeReadlinkTarget,
  sameFilePath,
} from "./fs-security.js";
import { stageLocalVersion } from "./local-install.js";
import {
  type AcquiredRuntimeDistribution,
  acquireLatestRuntimeDistribution,
  type ReleaseChannel,
  type ResolvedRuntimeRelease,
  resolveLatestRuntimeRelease,
  resolveWindowsSystemProxy,
  validateManifestUrl,
} from "./release-download.js";
import { resolveCloudBaseUrl, type RuntimeCliConfig } from "./runtime-cli.js";
import {
  readSdkMigrationBlock,
  SDK_MIGRATION_CAPTURE_FENCE,
} from "./sdk-migration-log.js";
import { readRuntimeServiceOwner } from "./service-ownership.js";
import {
  hourlyIsolationFromEnvironment,
  type RuntimePlatform,
} from "./service-plan.js";
import {
  spawnDetachedSwapHelper,
  writePendingSwapJob,
} from "./swap-helper.js";
import {
  UpgradeLockBusyError,
  type UpgradeLockOptions,
  withUpgradeLock,
} from "./upgrade-lock.js";

export const DEFAULT_INITIAL_JITTER_MIN_MS = 2 * 60 * 1000;
export const DEFAULT_INITIAL_JITTER_SPAN_MS = 3 * 60 * 1000;
export const DEFAULT_CHECK_INTERVAL_MIN_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_CHECK_INTERVAL_MAX_MS = 12 * 60 * 60 * 1000;
const BASE_BACKOFF_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;

export type ConnectorUpdateState =
  | "up_to_date"
  | "update_available"
  | "updating"
  | "disabled"
  | "failed";

export interface ConnectorUpdatePolicy {
  auto_update_enabled: boolean;
  pause_note: string;
  channel: ReleaseChannel;
  manifest_url: string;
  fallback_manifest_urls: string[];
  check_interval_min_seconds: number;
  check_interval_max_seconds: number;
  checked_at: string;
}

export interface ConnectorStatusReport {
  connector_version: string;
  connector_build_number: number | null;
  auto_update_enabled: boolean;
  update_state: ConnectorUpdateState;
  update_target_version?: string | null;
  update_target_build_number?: number | null;
  update_error_code?: string | null;
}

export interface SimpleHttpResponse {
  status: number;
  headers: Record<string, string | undefined>;
  data: unknown;
}

export type SimpleHttpRequest = (request: {
  method: "GET" | "PUT";
  url: string;
  headers: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
}) => Promise<SimpleHttpResponse>;

export type PolicyFetchResult =
  | { kind: "ok"; policy: ConnectorUpdatePolicy }
  | { kind: "unauthorized"; status: 401 }
  | { kind: "rate_limited"; status: 429; retryAfterMs: number | null }
  | { kind: "unreachable"; errorCode: string; status?: number };

export type StatusReportResult =
  | { ok: true }
  | {
      ok: false;
      status?: number;
      unauthorized?: boolean;
      retryAfterMs?: number | null;
      errorCode: string;
    };

export interface LocalBuildInfo {
  version: string | null;
  buildNumber: number | null;
  currentDirName: string | null;
}

export interface CoreIdleResult {
  idle: boolean;
  reason: string | null;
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

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]"
  );
}

function normalizeCloudOrigin(
  raw: string,
  allowLoopbackHttp = false,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
    return null;
  }
  if (parsed.protocol === "https:") return parsed.origin;
  if (
    parsed.protocol === "http:" &&
    allowLoopbackHttp &&
    isLoopbackHost(parsed.hostname)
  ) {
    return parsed.origin;
  }
  return null;
}

function parseRetryAfterMs(
  headers: Record<string, string | undefined>,
  nowMs = Date.now(),
): number | null {
  const raw = headers["retry-after"];
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_BACKOFF_MS, seconds * 1000);
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(MAX_BACKOFF_MS, Math.max(0, dateMs - nowMs));
  }
  return null;
}

async function defaultHttpRequest(request: {
  method: "GET" | "PUT";
  url: string;
  headers: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<SimpleHttpResponse> {
  const proxyUrl =
    getProxyForUrl(request.url) ||
    (await resolveWindowsSystemProxy(request.url));
  let httpsAgent: HttpsProxyAgent<string> | undefined;
  if (proxyUrl) {
    const proxy = new URL(proxyUrl);
    if (
      (proxy.protocol !== "http:" && proxy.protocol !== "https:") ||
      proxy.hash !== "" ||
      (proxy.pathname !== "" && proxy.pathname !== "/") ||
      proxy.search !== ""
    ) {
      throw new Error("proxy_invalid");
    }
    httpsAgent = new HttpsProxyAgent(proxy);
  }
  const response = await axios.request({
    method: request.method,
    url: request.url,
    headers: request.headers,
    ...(request.body === undefined ? {} : { data: request.body }),
    ...(request.signal === undefined ? {} : { signal: request.signal }),
    timeout: request.timeoutMs,
    maxRedirects: 0,
    maxContentLength: 1 * 1024 * 1024,
    maxBodyLength: 1 * 1024 * 1024,
    proxy: false,
    ...(httpsAgent ? { httpsAgent } : {}),
    validateStatus: () => true,
  });
  const headers: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(response.headers)) {
    headers[key.toLowerCase()] = Array.isArray(value)
      ? value.join(", ")
      : value === undefined
        ? undefined
        : String(value);
  }
  return {
    status: response.status,
    headers,
    data: response.data,
  };
}

function parsePolicyPayload(
  raw: unknown,
  allowLoopbackHttp: boolean,
): ConnectorUpdatePolicy | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.auto_update_enabled !== "boolean") return null;
  const channel = record.channel;
  if (channel !== "stable" && channel !== "prerelease") return null;
  if (typeof record.manifest_url !== "string" || !record.manifest_url.trim()) {
    return null;
  }
  let manifestUrl: string;
  try {
    manifestUrl = validateManifestUrl(record.manifest_url.trim(), {
      allowLoopbackHttp,
    }).href;
  } catch {
    return null;
  }
  const fallbackUrls: string[] = [];
  if (Array.isArray(record.fallback_manifest_urls)) {
    for (const candidate of record.fallback_manifest_urls) {
      if (typeof candidate !== "string" || !candidate.trim()) continue;
      try {
        fallbackUrls.push(
          validateManifestUrl(candidate.trim(), { allowLoopbackHttp }).href,
        );
      } catch {
        // Ignore untrusted fallback entries rather than failing or using them.
      }
    }
  }
  const minSeconds =
    typeof record.check_interval_min_seconds === "number" &&
    Number.isFinite(record.check_interval_min_seconds) &&
    record.check_interval_min_seconds >= 60
      ? Math.min(86_400, Math.floor(record.check_interval_min_seconds))
      : DEFAULT_CHECK_INTERVAL_MIN_MS / 1000;
  const maxSeconds =
    typeof record.check_interval_max_seconds === "number" &&
    Number.isFinite(record.check_interval_max_seconds) &&
    record.check_interval_max_seconds >= minSeconds
      ? Math.min(86_400, Math.floor(record.check_interval_max_seconds))
      : Math.max(minSeconds, DEFAULT_CHECK_INTERVAL_MAX_MS / 1000);
  const pauseNote =
    typeof record.pause_note === "string"
      ? record.pause_note.slice(0, 120)
      : "";
  const checkedAt =
    typeof record.checked_at === "string" &&
    Number.isFinite(Date.parse(record.checked_at))
      ? new Date(Date.parse(record.checked_at)).toISOString()
      : new Date().toISOString();
  return {
    auto_update_enabled: record.auto_update_enabled,
    pause_note: pauseNote,
    channel,
    manifest_url: manifestUrl,
    fallback_manifest_urls: fallbackUrls,
    check_interval_min_seconds: minSeconds,
    check_interval_max_seconds: maxSeconds,
    checked_at: checkedAt,
  };
}

export async function fetchConnectorUpdatePolicy(options: {
  cloudBaseUrl: string;
  token: string;
  timeoutMs?: number;
  allowLoopbackHttp?: boolean;
  httpRequest?: SimpleHttpRequest;
  nowMs?: number;
}): Promise<PolicyFetchResult> {
  const origin = normalizeCloudOrigin(
    options.cloudBaseUrl,
    options.allowLoopbackHttp === true,
  );
  if (origin === null) {
    return { kind: "unreachable", errorCode: "cloud_url_invalid" };
  }
  const requestFn = options.httpRequest ?? defaultHttpRequest;
  let response: SimpleHttpResponse;
  try {
    response = await requestFn({
      method: "GET",
      url: `${origin}/api/v1/connector/update-policy`,
      headers: {
        Authorization: `Bearer ${options.token}`,
        Accept: "application/json",
      },
      timeoutMs: options.timeoutMs ?? 10_000,
    });
  } catch (error) {
    return {
      kind: "unreachable",
      errorCode: sanitizeErrorCode(error, "policy_network_error"),
    };
  }
  if (response.status === 401) {
    return { kind: "unauthorized", status: 401 };
  }
  if (response.status === 429) {
    return {
      kind: "rate_limited",
      status: 429,
      retryAfterMs: parseRetryAfterMs(response.headers, options.nowMs),
    };
  }
  if (response.status !== 200) {
    return {
      kind: "unreachable",
      status: response.status,
      errorCode: `policy_http_${response.status}`.slice(0, 64),
    };
  }
  const policy = parsePolicyPayload(
    response.data,
    options.allowLoopbackHttp === true,
  );
  if (policy === null) {
    return { kind: "unreachable", errorCode: "policy_payload_invalid" };
  }
  return { kind: "ok", policy };
}

function sanitizeStatusPayload(
  status: ConnectorStatusReport,
): ConnectorStatusReport {
  const version = isValidVersionString(status.connector_version)
    ? status.connector_version
    : "0.0.0";
  const buildNumber =
    status.connector_build_number !== null &&
    isValidBuildNumber(status.connector_build_number)
      ? status.connector_build_number
      : null;
  const targetVersion =
    status.update_target_version !== undefined &&
    status.update_target_version !== null &&
    isValidVersionString(status.update_target_version)
      ? status.update_target_version
      : null;
  const targetBuildNumber =
    status.update_target_build_number !== undefined &&
    status.update_target_build_number !== null &&
    isValidBuildNumber(status.update_target_build_number)
      ? status.update_target_build_number
      : null;
  const errorCode =
    status.update_error_code !== undefined && status.update_error_code !== null
      ? sanitizeErrorCode(status.update_error_code)
      : null;
  return {
    connector_version: version,
    connector_build_number: buildNumber,
    auto_update_enabled: status.auto_update_enabled === true,
    update_state: status.update_state,
    update_target_version: targetVersion,
    update_target_build_number: targetBuildNumber,
    update_error_code: errorCode,
  };
}

export async function reportConnectorStatusOnce(options: {
  cloudBaseUrl: string;
  token: string;
  status: ConnectorStatusReport;
  timeoutMs?: number;
  allowLoopbackHttp?: boolean;
  httpRequest?: SimpleHttpRequest;
  signal?: AbortSignal;
  nowMs?: number;
}): Promise<StatusReportResult> {
  const origin = normalizeCloudOrigin(
    options.cloudBaseUrl,
    options.allowLoopbackHttp === true,
  );
  if (origin === null) {
    return { ok: false, errorCode: "cloud_url_invalid" };
  }
  const requestFn = options.httpRequest ?? defaultHttpRequest;
  try {
    const response = await requestFn({
      method: "PUT",
      url: `${origin}/api/v1/devices/self/connector-status`,
      headers: {
        Authorization: `Bearer ${options.token}`,
        "Content-Type": "application/json",
      },
      body: sanitizeStatusPayload(options.status),
      timeoutMs: options.timeoutMs ?? 10_000,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (response.status === 204 || (response.status >= 200 && response.status < 300)) {
      return { ok: true };
    }
    if (response.status === 401) {
      return {
        ok: false,
        status: 401,
        unauthorized: true,
        errorCode: "status_unauthorized",
      };
    }
    if (response.status === 429) {
      return {
        ok: false,
        status: 429,
        retryAfterMs: parseRetryAfterMs(response.headers, options.nowMs),
        errorCode: "status_rate_limited",
      };
    }
    return {
      ok: false,
      status: response.status,
      errorCode: `status_http_${response.status}`.slice(0, 64),
    };
  } catch (error) {
    return {
      ok: false,
      errorCode: sanitizeErrorCode(error, "status_network_error"),
    };
  }
}

/**
 * Determine whether this runtime is managed by the Desktop app.
 * Desktop-managed instances MUST NEVER run silent background auto-updates.
 */
export async function isAppManagedRuntime(
  config: Pick<RuntimeCliConfig, "hostRuntime" | "hostRuntimeError" | "dataDir">,
): Promise<boolean> {
  if (config.hostRuntime !== undefined || config.hostRuntimeError !== undefined) {
    return true;
  }
  try {
    const owner = await readRuntimeServiceOwner(config.dataDir);
    return owner?.owner === "app";
  } catch {
    // Fail closed on corrupt/unreadable ownership metadata (ENOENT already returns null).
    return true;
  }
}

/**
 * Derive `<installRoot>` from `ONE_MEMORY_INSTALL_ROOT` or `config.runtimeEntry`
 * WITHOUT calling `realpath` before stripping `versions/<id>`.
 * Fails closed (returns `null`) when the directory is not a managed
 * `versions/` + `current` symlink layout.
 */
export async function resolveInstallRootFromRuntime(
  config: Pick<RuntimeCliConfig, "runtimeEntry">,
  environment: NodeJS.ProcessEnv = process.env,
  platform: RuntimePlatform = runtimePlatformFromNode(),
): Promise<string | null> {
  const paths = platform === "win32" ? path.win32 : path.posix;
  let candidateRoot: string | null = null;

  const declared = environment.ONE_MEMORY_INSTALL_ROOT?.trim();
  if (declared) {
    const resolved = paths.resolve(declared);
    const base = paths.basename(resolved);
    const isCurrent =
      platform === "win32" ? base.toLowerCase() === "current" : base === "current";
    candidateRoot = isCurrent ? paths.dirname(resolved) : resolved;
  } else {
    const entry = paths.resolve(config.runtimeEntry);
    const runtimeDir = paths.dirname(entry); // .../runtime
    const runtimeDirBase = paths.basename(runtimeDir);
    const isRuntimeDir =
      platform === "win32"
        ? runtimeDirBase.toLowerCase() === "runtime"
        : runtimeDirBase === "runtime";
    if (!isRuntimeDir) return null;
    const versionOrCurrent = paths.dirname(runtimeDir); // .../versions/<id> or .../current
    const parent = paths.dirname(versionOrCurrent); // .../versions or <installRoot>
    const segment = paths.basename(versionOrCurrent);
    const parentBase = paths.basename(parent);
    const isVersionsParent =
      platform === "win32"
        ? parentBase.toLowerCase() === "versions"
        : parentBase === "versions";
    const isCurrentSegment =
      platform === "win32"
        ? segment.toLowerCase() === "current"
        : segment === "current";
    if (isVersionsParent) {
      candidateRoot = paths.dirname(parent);
    } else if (isCurrentSegment) {
      candidateRoot = parent;
    } else {
      return null;
    }
  }

  if (!candidateRoot) return null;
  const rootInfo = await lstat(candidateRoot).catch(() => null);
  const versionsDir = paths.join(candidateRoot, "versions");
  const versionsInfo = await lstat(versionsDir).catch(() => null);
  const currentLink = paths.join(candidateRoot, "current");
  const currentInfo = await lstat(currentLink).catch(() => null);

  if (
    !rootInfo?.isDirectory() ||
    rootInfo.isSymbolicLink() ||
    !versionsInfo?.isDirectory() ||
    versionsInfo.isSymbolicLink() ||
    !currentInfo?.isSymbolicLink()
  ) {
    return null;
  }
  const rawTarget = await readlink(currentLink).catch(() => null);
  if (rawTarget === null) return null;
  const resolvedTarget = paths.resolve(
    candidateRoot,
    normalizeReadlinkTarget(rawTarget, platform),
  );
  if (
    !isPathWithinRoot(versionsDir, resolvedTarget, platform) ||
    !sameFilePath(paths.dirname(resolvedTarget), versionsDir, platform)
  ) {
    return null;
  }
  return candidateRoot;
}

/**
 * Resolve local version/build info preferring `<installRoot>/current/manifest.json`
 * and falling back to `config.buildIdentity`. Handles `build_number === 0` safely.
 */
export async function resolveLocalBuildInfo(
  config: Pick<RuntimeCliConfig, "buildIdentity">,
  installRoot: string | null,
  platform: RuntimePlatform = runtimePlatformFromNode(),
): Promise<LocalBuildInfo> {
  const paths = platform === "win32" ? path.win32 : path.posix;
  let version: string | null = null;
  let buildNumber: number | null = null;
  let currentDirName: string | null = null;

  if (installRoot !== null) {
    const currentLink = paths.join(installRoot, "current");
    const rawTarget = await readlink(currentLink).catch(() => null);
    if (rawTarget !== null) {
      const resolvedTarget = paths.resolve(
        installRoot,
        normalizeReadlinkTarget(rawTarget, platform),
      );
      const versionsDir = paths.join(installRoot, "versions");
      if (
        isPathWithinRoot(versionsDir, resolvedTarget, platform) &&
        sameFilePath(paths.dirname(resolvedTarget), versionsDir, platform)
      ) {
        currentDirName = paths.basename(resolvedTarget);
      }
    }
    const manifestRaw = await readFile(
      paths.join(currentLink, "manifest.json"),
      "utf8",
    ).catch(() => null);
    if (manifestRaw !== null) {
      try {
        const parsed = JSON.parse(manifestRaw) as {
          version?: unknown;
          build_number?: unknown;
        };
        if (isValidVersionString(parsed.version)) {
          version = parsed.version;
        }
        if (isValidBuildNumber(parsed.build_number)) {
          buildNumber = parsed.build_number;
        }
      } catch {
        // Fall through to buildIdentity fallback below.
      }
    }
  }

  if (version === null && isValidVersionString(config.buildIdentity?.version)) {
    version = config.buildIdentity.version;
  }
  if (buildNumber === null && typeof config.buildIdentity?.buildNumber === "string") {
    const rawBuild = config.buildIdentity.buildNumber.trim();
    if (/^\d+$/.test(rawBuild)) {
      const parsed = Number(rawBuild);
      if (isValidBuildNumber(parsed)) {
        buildNumber = parsed;
      }
    }
  }
  return { version, buildNumber, currentDirName };
}

function isNonNegativeInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
  );
}

/**
 * Probe Core exclusively on `127.0.0.1` using `runtime-service.json` `core_port`
 * and private `runtime-token` (no proxy, no redirects, strict schema checks).
 */
export async function checkCoreIdle(options: {
  dataDir: string;
  timeoutMs?: number;
  platform?: RuntimePlatform;
  httpGetLocal?: (
    url: string,
    token: string,
    timeoutMs: number,
  ) => Promise<{ status: number; data: unknown }>;
}): Promise<CoreIdleResult> {
  const platform = options.platform ?? runtimePlatformFromNode();

  const block = await readSdkMigrationBlock(options.dataDir).catch(() => null);
  if (block !== null) {
    return { idle: false, reason: "migration_blocked" };
  }
  const fencePath = path.join(options.dataDir, SDK_MIGRATION_CAPTURE_FENCE);
  const fenceExists = await lstat(fencePath)
    .then(() => true)
    .catch((error: NodeJS.ErrnoException) =>
      error.code === "ENOENT" ? false : true,
    );
  if (fenceExists) {
    return { idle: false, reason: "migration_fence_active" };
  }

  const receiptRaw = await readFile(
    path.join(options.dataDir, "runtime-service.json"),
    "utf8",
  ).catch(() => null);
  if (receiptRaw === null) {
    return { idle: false, reason: "core_unreachable" };
  }
  let corePort: number;
  try {
    const parsed = JSON.parse(receiptRaw) as {
      status?: unknown;
      core_port?: unknown;
    };
    if (
      parsed.status !== "running" ||
      typeof parsed.core_port !== "number" ||
      !Number.isInteger(parsed.core_port) ||
      parsed.core_port < 1024 ||
      parsed.core_port > 65_535
    ) {
      return { idle: false, reason: "core_unreachable" };
    }
    corePort = parsed.core_port;
  } catch {
    return { idle: false, reason: "core_unreachable" };
  }

  const tokenPath = path.join(options.dataDir, "runtime-token");
  try {
    if (platform === "win32") {
      await assertPrivateNode(tokenPath, {
        platform,
        expectedType: "file",
        verifyWindowsAcl: process.platform === "win32",
      });
    } else {
      const info = await lstat(tokenPath);
      if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) {
        return { idle: false, reason: "core_token_unsafe" };
      }
      if (
        typeof process.getuid === "function" &&
        info.uid !== process.getuid()
      ) {
        return { idle: false, reason: "core_token_unsafe" };
      }
    }
  } catch {
    return { idle: false, reason: "core_token_unavailable" };
  }
  const token = (await readFile(tokenPath, "utf8").catch(() => "")).trim();
  if (!token || token.length > 4096) {
    return { idle: false, reason: "core_token_unavailable" };
  }

  const timeoutMs = options.timeoutMs ?? 3_000;
  const getLocal =
    options.httpGetLocal ??
    (async (url, bearer, tMs) => {
      const res = await axios.get(url, {
        headers: { Authorization: `Bearer ${bearer}` },
        timeout: tMs,
        proxy: false,
        maxRedirects: 0,
        maxContentLength: 4 * 1024 * 1024,
        maxBodyLength: 4 * 1024 * 1024,
        validateStatus: () => true,
      });
      return { status: res.status, data: res.data };
    });

  let processingRes: { status: number; data: unknown };
  let jobsRes: { status: number; data: unknown };
  try {
    [processingRes, jobsRes] = await Promise.all([
      getLocal(
        `http://127.0.0.1:${corePort}/api/v1/memory-processing`,
        token,
        timeoutMs,
      ),
      getLocal(
        `http://127.0.0.1:${corePort}/api/v1/import-jobs`,
        token,
        timeoutMs,
      ),
    ]);
  } catch {
    return { idle: false, reason: "core_unreachable" };
  }

  if (processingRes.status !== 200 || jobsRes.status !== 200) {
    return { idle: false, reason: "core_unreachable" };
  }

  if (
    !processingRes.data ||
    typeof processingRes.data !== "object" ||
    Array.isArray(processingRes.data)
  ) {
    return { idle: false, reason: "core_response_invalid" };
  }
  const mp = processingRes.data as Record<string, unknown>;
  if (
    !isNonNegativeInt(mp.running) ||
    !isNonNegativeInt(mp.in_flight_count) ||
    !isNonNegativeInt(mp.fresh_pending) ||
    (mp.assembling !== undefined && !isNonNegativeInt(mp.assembling))
  ) {
    return { idle: false, reason: "core_response_invalid" };
  }
  const assembling = typeof mp.assembling === "number" ? mp.assembling : 0;
  // Intentionally do NOT block on `waiting_for_model`, `outside_window_pending`,
  // `backlog_pending`, `waiting_for_permission`, or total `pending`.
  if (
    mp.running > 0 ||
    mp.in_flight_count > 0 ||
    assembling > 0 ||
    mp.fresh_pending > 0
  ) {
    return { idle: false, reason: "memory_processing_busy" };
  }

  if (!Array.isArray(jobsRes.data)) {
    return { idle: false, reason: "core_response_invalid" };
  }
  for (const job of jobsRes.data) {
    if (!job || typeof job !== "object" || Array.isArray(job)) {
      return { idle: false, reason: "core_response_invalid" };
    }
    const status = (job as Record<string, unknown>).status;
    if (typeof status !== "string") {
      return { idle: false, reason: "core_response_invalid" };
    }
    if (status === "pending" || status === "running") {
      return { idle: false, reason: "import_job_busy" };
    }
  }

  return { idle: true, reason: null };
}

function computeBackoffMs(
  failureStreak: number,
  retryAfterMs?: number | null,
): number {
  const exponent = Math.max(0, Math.min(failureStreak - 1, 10));
  const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** exponent);
  if (
    typeof retryAfterMs === "number" &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs > 0
  ) {
    return Math.min(MAX_BACKOFF_MS, Math.max(exp, retryAfterMs));
  }
  return exp;
}

function deriveUpdateStateFromLocal(
  state: AutoUpdateState,
  localBuild: Pick<LocalBuildInfo, "buildNumber">,
): {
  update_state: ConnectorUpdateState;
  update_target_version: string | null;
  update_target_build_number: number | null;
  update_error_code: string | null;
} {
  if (!state.enabled) {
    return {
      update_state: "disabled",
      update_target_version: null,
      update_target_build_number: null,
      update_error_code: null,
    };
  }
  if (
    state.last_result === "failed" ||
    state.last_result === "rolled_back" ||
    state.last_result === "skipped_bad_version" ||
    state.skipped_bad_version !== null
  ) {
    return {
      update_state: "failed",
      update_target_version:
        state.skipped_bad_version?.version ?? state.available_version,
      update_target_build_number:
        state.skipped_bad_version?.build_number ??
        state.available_build_number,
      update_error_code:
        state.skipped_bad_version !== null
          ? (state.skipped_bad_version.error_code ?? state.last_error_code)
          : state.last_error_code,
    };
  }
  if (
    state.available_version !== null &&
    (state.available_build_number === null ||
      localBuild.buildNumber === null ||
      state.available_build_number > localBuild.buildNumber)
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

export interface AutoUpdaterOptions {
  config: RuntimeCliConfig;
  environment?: NodeJS.ProcessEnv;
  platform?: RuntimePlatform;
  arch?: string;
  tokenSourceOptions?: CloudTokenSourceOptions;
  httpRequest?: SimpleHttpRequest;
  resolveLatest?: typeof resolveLatestRuntimeRelease;
  acquireLatest?: typeof acquireLatestRuntimeDistribution;
  stageVersion?: typeof stageLocalVersion;
  isCoreIdle?: () => Promise<CoreIdleResult>;
  spawnSwapHelper?: typeof spawnDetachedSwapHelper;
  lockOptions?: UpgradeLockOptions;
  initialDelayMs?: number;
  random?: () => number;
  now?: () => number;
  getUid?: () => number;
  temporaryParent?: string;
  allowLoopbackHttp?: boolean;
}

export interface AutoUpdateCheckOutcome {
  result: AutoUpdateResult | "updating" | "skipped_not_logged_in";
  errorCode: string | null;
  stopLoop: boolean;
  nextDelayMs: number;
}

export interface AutoUpdaterController {
  readonly enabled: boolean;
  readonly disabledReason: string | null;
  runCheckOnce(): Promise<AutoUpdateCheckOutcome>;
  stop(): void;
}

function pickRandomIntervalMs(
  minMs: number,
  maxMs: number,
  random: () => number,
): number {
  const safeMin = Math.max(60_000, Math.min(MAX_BACKOFF_MS, minMs));
  const safeMax = Math.max(safeMin, Math.min(MAX_BACKOFF_MS, maxMs));
  return Math.floor(safeMin + random() * (safeMax - safeMin));
}

export async function runAutoUpdateCheckOnce(
  options: AutoUpdaterOptions,
): Promise<AutoUpdateCheckOutcome> {
  const env = options.environment ?? process.env;
  const platform = options.platform ?? runtimePlatformFromNode();
  const arch = options.arch ?? process.arch;
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  const defaultNextMs = () =>
    pickRandomIntervalMs(
      DEFAULT_CHECK_INTERVAL_MIN_MS,
      DEFAULT_CHECK_INTERVAL_MAX_MS,
      random,
    );

  // Hard guard: never auto-update Desktop-managed runtimes.
  if (await isAppManagedRuntime(options.config)) {
    return {
      result: "skipped_app_managed",
      errorCode: null,
      stopLoop: true,
      nextDelayMs: defaultNextMs(),
    };
  }

  const cloudBaseUrl = resolveCloudBaseUrl(env, options.config.dataDir);
  const token =
    cloudBaseUrl !== undefined
      ? createCloudTokenSource(options.tokenSourceOptions).read({
          ...env,
          ONE_MEMORY_DATA_DIR: options.config.dataDir,
          ONE_MEMORY_CLOUD_BASE_URL: cloudBaseUrl,
        })
      : null;

  const state = await readAutoUpdateState(options.config.dataDir, now());
  if (!state.enabled) {
    const nowMs = now();
    await updateAutoUpdateState(
      options.config.dataDir,
      (cur) => ({
        ...cur,
        last_checked_at: new Date(nowMs).toISOString(),
        last_result: "skipped_disabled",
        next_check_at: clampNextCheckAt(
          new Date(nowMs + defaultNextMs()).toISOString(),
          nowMs,
        ),
      }),
      nowMs,
    ).catch(() => undefined);
    if (cloudBaseUrl && token) {
      const installRoot = await resolveInstallRootFromRuntime(
        options.config,
        env,
        platform,
      );
      const localBuild = await resolveLocalBuildInfo(
        options.config,
        installRoot,
        platform,
      );
      if (localBuild.version !== null) {
        const reportRes = await reportConnectorStatusOnce({
          cloudBaseUrl,
          token,
          allowLoopbackHttp,
          httpRequest: options.httpRequest,
          nowMs,
          status: {
            connector_version: localBuild.version,
            connector_build_number: localBuild.buildNumber,
            auto_update_enabled: false,
            update_state: "disabled",
            update_target_version: state.available_version,
            update_target_build_number: state.available_build_number,
            update_error_code: null,
          },
        });
        if (!reportRes.ok && reportRes.unauthorized) {
          return {
            result: "skipped_unauthorized",
            errorCode: "unauthorized",
            stopLoop: true,
            nextDelayMs: MAX_BACKOFF_MS,
          };
        }
      }
    }
    return {
      result: "skipped_disabled",
      errorCode: null,
      stopLoop: false,
      nextDelayMs: defaultNextMs(),
    };
  }

  // Quietly skip when not logged in.
  if (!cloudBaseUrl || !token) {
    return {
      result: "skipped_not_logged_in",
      errorCode: null,
      stopLoop: false,
      nextDelayMs: defaultNextMs(),
    };
  }

  const installRoot = await resolveInstallRootFromRuntime(
    options.config,
    env,
    platform,
  );
  if (installRoot === null) {
    const nowMs = now();
    await updateAutoUpdateState(
      options.config.dataDir,
      (cur) => ({
        ...cur,
        last_checked_at: new Date(nowMs).toISOString(),
        last_result: "skipped_unmanaged_layout",
        next_check_at: clampNextCheckAt(
          new Date(nowMs + defaultNextMs()).toISOString(),
          nowMs,
        ),
      }),
      nowMs,
    ).catch(() => undefined);
    return {
      result: "skipped_unmanaged_layout",
      errorCode: null,
      stopLoop: false,
      nextDelayMs: defaultNextMs(),
    };
  }

  const localBuild = await resolveLocalBuildInfo(
    options.config,
    installRoot,
    platform,
  );
  if (localBuild.buildNumber === null) {
    const nowMs = now();
    await updateAutoUpdateState(
      options.config.dataDir,
      (cur) => ({
        ...cur,
        last_checked_at: new Date(nowMs).toISOString(),
        last_result: "skipped_unknown_local_build",
        next_check_at: clampNextCheckAt(
          new Date(nowMs + defaultNextMs()).toISOString(),
          nowMs,
        ),
      }),
      nowMs,
    ).catch(() => undefined);
    // Do NOT report green "up_to_date" or fake "0.0.0" when the local build
    // number is unknown, so the web console never hides manual upgrade controls.
    return {
      result: "skipped_unknown_local_build",
      errorCode: null,
      stopLoop: false,
      nextDelayMs: defaultNextMs(),
    };
  }

  const localVersion = localBuild.version ?? "0.0.0";
  const currentBuildNumber = localBuild.buildNumber;

  // Fail-Closed Policy Check #1 (before manifest fetch / download).
  const policyRes = await fetchConnectorUpdatePolicy({
    cloudBaseUrl,
    token,
    allowLoopbackHttp,
    httpRequest: options.httpRequest,
    nowMs: now(),
  });
  if (policyRes.kind === "unauthorized") {
    const nowMs = now();
    await updateAutoUpdateState(
      options.config.dataDir,
      (cur) => ({
        ...cur,
        last_checked_at: new Date(nowMs).toISOString(),
        last_result: "skipped_unauthorized",
        next_check_at: null,
      }),
      nowMs,
    ).catch(() => undefined);
    return {
      result: "skipped_unauthorized",
      errorCode: "unauthorized",
      stopLoop: true,
      nextDelayMs: MAX_BACKOFF_MS,
    };
  }
  if (policyRes.kind === "rate_limited" || policyRes.kind === "unreachable") {
    const nowMs = now();
    const errorCode =
      policyRes.kind === "rate_limited"
        ? "policy_rate_limited"
        : policyRes.errorCode;
    const retryAfterMs =
      policyRes.kind === "rate_limited" ? policyRes.retryAfterMs : null;
    let nextDelay = MAX_BACKOFF_MS;
    await updateAutoUpdateState(
      options.config.dataDir,
      (cur) => {
        const streak = cur.failure_streak + 1;
        nextDelay = computeBackoffMs(streak, retryAfterMs);
        return {
          ...cur,
          last_checked_at: new Date(nowMs).toISOString(),
          last_result: "skipped_policy_unreachable",
          last_error_code: errorCode,
          failure_streak: streak,
          next_check_at: clampNextCheckAt(
            new Date(nowMs + nextDelay).toISOString(),
            nowMs,
          ),
        };
      },
      nowMs,
    ).catch(() => undefined);
    return {
      result: "skipped_policy_unreachable",
      errorCode,
      stopLoop: false,
      nextDelayMs: nextDelay,
    };
  }

  const policy = policyRes.policy;
  const policyNextMs = () =>
    pickRandomIntervalMs(
      policy.check_interval_min_seconds * 1000,
      policy.check_interval_max_seconds * 1000,
      random,
    );
  if (!policy.auto_update_enabled) {
    const nowMs = now();
    const nextDelay = policyNextMs();
    await updateAutoUpdateState(
      options.config.dataDir,
      (cur) => ({
        ...cur,
        last_checked_at: new Date(nowMs).toISOString(),
        last_result: "skipped_paused",
        next_check_at: clampNextCheckAt(
          new Date(nowMs + nextDelay).toISOString(),
          nowMs,
        ),
      }),
      nowMs,
    ).catch(() => undefined);
    return {
      result: "skipped_paused",
      errorCode: null,
      stopLoop: false,
      nextDelayMs: nextDelay,
    };
  }

  // Always check `stable` channel for silent background auto-updates.
  const resolveFn = options.resolveLatest ?? resolveLatestRuntimeRelease;
  let resolved: ResolvedRuntimeRelease;
  try {
    resolved = await resolveFn({
      manifestUrl: policy.manifest_url,
      fallbackManifestUrls: policy.fallback_manifest_urls,
      channel: "stable",
      platform,
      arch,
      currentBuildNumber,
      allowLoopbackHttp,
    });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : "";
    const nowMs = now();
    if (
      errMsg === "release_not_newer" ||
      errMsg === "release_downgrade_refused"
    ) {
      const nextDelay = policyNextMs();
      await updateAutoUpdateState(
        options.config.dataDir,
        (cur) => ({
          ...cur,
          last_checked_at: new Date(nowMs).toISOString(),
          last_result: "up_to_date",
          available_version: null,
          available_build_number: null,
          last_error_code: null,
          failure_streak: 0,
          next_check_at: clampNextCheckAt(
            new Date(nowMs + nextDelay).toISOString(),
            nowMs,
          ),
        }),
        nowMs,
      ).catch(() => undefined);
      await reportConnectorStatusOnce({
        cloudBaseUrl,
        token,
        allowLoopbackHttp,
        httpRequest: options.httpRequest,
        nowMs,
        status: {
          connector_version: localVersion,
          connector_build_number: currentBuildNumber,
          auto_update_enabled: true,
          update_state: "up_to_date",
          update_target_version: null,
          update_target_build_number: null,
          update_error_code: null,
        },
      });
      return {
        result: "up_to_date",
        errorCode: null,
        stopLoop: false,
        nextDelayMs: nextDelay,
      };
    }

    const errorCode = sanitizeErrorCode(error, "manifest_fetch_failed");
    let nextDelay = MAX_BACKOFF_MS;
    await updateAutoUpdateState(
      options.config.dataDir,
      (cur) => {
        const streak = cur.failure_streak + 1;
        nextDelay = computeBackoffMs(streak);
        return {
          ...cur,
          last_checked_at: new Date(nowMs).toISOString(),
          last_result: "failed",
          last_error_code: errorCode,
          failure_streak: streak,
          next_check_at: clampNextCheckAt(
            new Date(nowMs + nextDelay).toISOString(),
            nowMs,
          ),
        };
      },
      nowMs,
    ).catch(() => undefined);
    await reportConnectorStatusOnce({
      cloudBaseUrl,
      token,
      allowLoopbackHttp,
      httpRequest: options.httpRequest,
      nowMs,
      status: {
        connector_version: localVersion,
        connector_build_number: currentBuildNumber,
        auto_update_enabled: true,
        update_state: "failed",
        update_target_version: null,
        update_target_build_number: null,
        update_error_code: errorCode,
      },
    });
    return {
      result: "failed",
      errorCode,
      stopLoop: false,
      nextDelayMs: nextDelay,
    };
  }

  // Respect persisted bad-version skip list (strict numeric build comparison).
  if (
    state.skipped_bad_version !== null &&
    resolved.release.build_number <= state.skipped_bad_version.build_number
  ) {
    const nowMs = now();
    const nextDelay = policyNextMs();
    await updateAutoUpdateState(
      options.config.dataDir,
      (cur) => ({
        ...cur,
        last_checked_at: new Date(nowMs).toISOString(),
        last_result: "skipped_bad_version",
        available_version: resolved.release.version,
        available_build_number: resolved.release.build_number,
        next_check_at: clampNextCheckAt(
          new Date(nowMs + nextDelay).toISOString(),
          nowMs,
        ),
      }),
      nowMs,
    ).catch(() => undefined);
    return {
      result: "skipped_bad_version",
      errorCode: state.skipped_bad_version.error_code,
      stopLoop: false,
      nextDelayMs: nextDelay,
    };
  }

  // Core idle check before downloading.
  const idleCheck = options.isCoreIdle
    ? await options.isCoreIdle()
    : await checkCoreIdle({ dataDir: options.config.dataDir, platform });
  if (!idleCheck.idle) {
    const nowMs = now();
    const nextDelay = policyNextMs();
    await updateAutoUpdateState(
      options.config.dataDir,
      (cur) => ({
        ...cur,
        last_checked_at: new Date(nowMs).toISOString(),
        last_result: "skipped_busy",
        available_version: resolved.release.version,
        available_build_number: resolved.release.build_number,
        next_check_at: clampNextCheckAt(
          new Date(nowMs + nextDelay).toISOString(),
          nowMs,
        ),
      }),
      nowMs,
    ).catch(() => undefined);
    await reportConnectorStatusOnce({
      cloudBaseUrl,
      token,
      allowLoopbackHttp,
      httpRequest: options.httpRequest,
      nowMs,
      status: {
        connector_version: localVersion,
        connector_build_number: currentBuildNumber,
        auto_update_enabled: true,
        update_state: "update_available",
        update_target_version: resolved.release.version,
        update_target_build_number: resolved.release.build_number,
        update_error_code: null,
      },
    });
    return {
      result: "skipped_busy",
      errorCode: sanitizeErrorCode(idleCheck.reason, "core_busy"),
      stopLoop: false,
      nextDelayMs: nextDelay,
    };
  }

  const acquireFn = options.acquireLatest ?? acquireLatestRuntimeDistribution;
  const stageFn = options.stageVersion ?? stageLocalVersion;
  const spawnHelperFn = options.spawnSwapHelper ?? spawnDetachedSwapHelper;

  type LockStepOutcome =
    | { kind: "done"; outcome: AutoUpdateCheckOutcome }
    | {
        kind: "ready_to_spawn";
        jobPath: string;
        newVersionDir: string;
        targetVersion: string;
        targetBuildNumber: number;
      };

  let lockStep: LockStepOutcome;
  try {
    lockStep = await withUpgradeLock(
      options.config.dataDir,
      async (): Promise<LockStepOutcome> => {
        let acquired: AcquiredRuntimeDistribution | null = null;
        try {
          acquired = await acquireFn({
            manifestUrl: policy.manifest_url,
            fallbackManifestUrls: policy.fallback_manifest_urls,
            channel: "stable",
            platform,
            arch,
            currentBuildNumber,
            temporaryParent: options.temporaryParent ?? os.tmpdir(),
            allowLoopbackHttp,
          });
          // Re-read state inside the lock so skipped_bad_version reflects
          // any concurrent rollback written before lock acquisition.
          const lockedState = await readAutoUpdateState(
            options.config.dataDir,
            now(),
          );
          if (
            lockedState.skipped_bad_version !== null &&
            acquired.release.build_number <=
              lockedState.skipped_bad_version.build_number
          ) {
            const nowMs = now();
            const nextDelay = policyNextMs();
            await updateAutoUpdateState(
              options.config.dataDir,
              (cur) => ({
                ...cur,
                last_checked_at: new Date(nowMs).toISOString(),
                last_result: "skipped_bad_version",
                available_version: acquired!.release.version,
                available_build_number: acquired!.release.build_number,
                next_check_at: clampNextCheckAt(
                  new Date(nowMs + nextDelay).toISOString(),
                  nowMs,
                ),
              }),
              nowMs,
            ).catch(() => undefined);
            return {
              kind: "done",
              outcome: {
                result: "skipped_bad_version" as const,
                errorCode: lockedState.skipped_bad_version.error_code,
                stopLoop: false,
                nextDelayMs: nextDelay,
              },
            };
          }
          const staged = await stageFn({
            source: acquired.distribution,
            installRoot,
            platform,
            arch,
            requireProtocolCompatibility: true,
          });
          // Clean up temporary extraction dir BEFORE releasing lock / spawning helper.
          await acquired.cleanup().catch(() => undefined);
          acquired = null;

          // Re-check local enabled state after download in case user disabled it.
          const latestState = await readAutoUpdateState(
            options.config.dataDir,
            now(),
          );
          if (!latestState.enabled) {
            const nowMs = now();
            const nextDelay = policyNextMs();
            await updateAutoUpdateState(
              options.config.dataDir,
              (cur) => ({
                ...cur,
                last_checked_at: new Date(nowMs).toISOString(),
                last_result: "skipped_disabled",
                next_check_at: clampNextCheckAt(
                  new Date(nowMs + nextDelay).toISOString(),
                  nowMs,
                ),
              }),
              nowMs,
            ).catch(() => undefined);
            return {
              kind: "done",
              outcome: {
                result: "skipped_disabled" as const,
                errorCode: null,
                stopLoop: false,
                nextDelayMs: nextDelay,
              },
            };
          }

          // Fail-Closed Policy Check #2 (right before writing pending swap job).
          const policy2 = await fetchConnectorUpdatePolicy({
            cloudBaseUrl,
            token,
            allowLoopbackHttp,
            httpRequest: options.httpRequest,
            nowMs: now(),
          });
          if (policy2.kind === "unauthorized") {
            const nowMs = now();
            await updateAutoUpdateState(
              options.config.dataDir,
              (cur) => ({
                ...cur,
                last_checked_at: new Date(nowMs).toISOString(),
                last_result: "skipped_unauthorized",
                next_check_at: null,
              }),
              nowMs,
            ).catch(() => undefined);
            return {
              kind: "done",
              outcome: {
                result: "skipped_unauthorized" as const,
                errorCode: "unauthorized",
                stopLoop: true,
                nextDelayMs: MAX_BACKOFF_MS,
              },
            };
          }
          if (policy2.kind === "rate_limited" || policy2.kind === "unreachable") {
            const nowMs = now();
            const errorCode =
              policy2.kind === "rate_limited"
                ? "policy_rate_limited"
                : policy2.errorCode;
            const retryAfterMs =
              policy2.kind === "rate_limited" ? policy2.retryAfterMs : null;
            let nextDelay = MAX_BACKOFF_MS;
            await updateAutoUpdateState(
              options.config.dataDir,
              (cur) => {
                const streak = cur.failure_streak + 1;
                nextDelay = computeBackoffMs(streak, retryAfterMs);
                return {
                  ...cur,
                  last_checked_at: new Date(nowMs).toISOString(),
                  last_result: "skipped_policy_unreachable",
                  last_error_code: errorCode,
                  failure_streak: streak,
                  next_check_at: clampNextCheckAt(
                    new Date(nowMs + nextDelay).toISOString(),
                    nowMs,
                  ),
                };
              },
              nowMs,
            ).catch(() => undefined);
            return {
              kind: "done",
              outcome: {
                result: "skipped_policy_unreachable" as const,
                errorCode,
                stopLoop: false,
                nextDelayMs: nextDelay,
              },
            };
          }
          if (!policy2.policy.auto_update_enabled) {
            const nowMs = now();
            const nextDelay = policyNextMs();
            await updateAutoUpdateState(
              options.config.dataDir,
              (cur) => ({
                ...cur,
                last_checked_at: new Date(nowMs).toISOString(),
                last_result: "skipped_paused",
                next_check_at: clampNextCheckAt(
                  new Date(nowMs + nextDelay).toISOString(),
                  nowMs,
                ),
              }),
              nowMs,
            ).catch(() => undefined);
            return {
              kind: "done",
              outcome: {
                result: "skipped_paused" as const,
                errorCode: null,
                stopLoop: false,
                nextDelayMs: nextDelay,
              },
            };
          }

          // Re-verify Core idle right before swap.
          const idle2 = options.isCoreIdle
            ? await options.isCoreIdle()
            : await checkCoreIdle({ dataDir: options.config.dataDir, platform });
          if (!idle2.idle) {
            const nowMs = now();
            const nextDelay = policyNextMs();
            await updateAutoUpdateState(
              options.config.dataDir,
              (cur) => ({
                ...cur,
                last_checked_at: new Date(nowMs).toISOString(),
                last_result: "skipped_busy",
                available_version: staged.version,
                available_build_number: staged.buildNumber ?? resolved.release.build_number,
                next_check_at: clampNextCheckAt(
                  new Date(nowMs + nextDelay).toISOString(),
                  nowMs,
                ),
              }),
              nowMs,
            ).catch(() => undefined);
            return {
              kind: "done",
              outcome: {
                result: "skipped_busy" as const,
                errorCode: sanitizeErrorCode(idle2.reason, "core_busy"),
                stopLoop: false,
                nextDelayMs: nextDelay,
              },
            };
          }

          const targetBuildNumber =
            staged.buildNumber ?? resolved.release.build_number;
          const nowMs = now();
          const rawCorePort = env.ONE_MEMORY_CORE_PORT?.trim();
          const parsedCorePort =
            rawCorePort && /^\d+$/.test(rawCorePort)
              ? Number(rawCorePort)
              : Number.NaN;
          const corePortOverride =
            Number.isInteger(parsedCorePort) &&
            parsedCorePort >= 1024 &&
            parsedCorePort <= 65_535
              ? parsedCorePort
              : undefined;
          const rawBrokerPort = options.config.brokerPort;
          const brokerPortOverride =
            typeof rawBrokerPort === "number" &&
            Number.isInteger(rawBrokerPort) &&
            rawBrokerPort >= 1024 &&
            rawBrokerPort <= 65_535 &&
            rawBrokerPort !== corePortOverride
              ? rawBrokerPort
              : undefined;
          const hourlyIsolation = hourlyIsolationFromEnvironment(env);
          const localAppDataRaw = env.LOCALAPPDATA?.trim();
          const localAppData =
            platform === "win32" &&
            localAppDataRaw &&
            !/[\0\r\n]/.test(localAppDataRaw) &&
            path.win32.isAbsolute(localAppDataRaw)
              ? localAppDataRaw
              : undefined;
          const xdgConfigHomeRaw = env.XDG_CONFIG_HOME?.trim();
          const xdgConfigHome =
            platform !== "win32" &&
            xdgConfigHomeRaw &&
            !/[\0\r\n]/.test(xdgConfigHomeRaw) &&
            path.posix.isAbsolute(xdgConfigHomeRaw)
              ? xdgConfigHomeRaw
              : undefined;
          const currentUid =
            options.getUid !== undefined
              ? options.getUid()
              : typeof process.getuid === "function"
                ? process.getuid()
                : undefined;
          const jobPath = await writePendingSwapJob(
            options.config.dataDir,
            {
              schema_version: 1,
              install_root: installRoot,
              data_dir: options.config.dataDir,
              home: options.config.hostHome ?? os.homedir(),
              platform,
              arch,
              target_dir_name: staged.versionDirName,
              target_version: staged.version,
              target_build_number: targetBuildNumber,
              previous_dir_name: localBuild.currentDirName,
              previous_version: localBuild.version,
              previous_build_number: currentBuildNumber,
              cloud_base_url: cloudBaseUrl,
              created_at: new Date(nowMs).toISOString(),
              ...(corePortOverride !== undefined
                ? { core_port_override: corePortOverride }
                : {}),
              ...(brokerPortOverride !== undefined
                ? { broker_port_override: brokerPortOverride }
                : {}),
              ...(hourlyIsolation.hourlyInstanceId !== undefined
                ? { hourly_instance_id: hourlyIsolation.hourlyInstanceId }
                : {}),
              ...(hourlyIsolation.hourlyPackageId !== undefined
                ? { hourly_package_id: hourlyIsolation.hourlyPackageId }
                : {}),
              ...(localAppData !== undefined
                ? { local_app_data: localAppData }
                : {}),
              ...(xdgConfigHome !== undefined
                ? { xdg_config_home: xdgConfigHome }
                : {}),
              ...(currentUid !== undefined && currentUid > 0
                ? { uid: currentUid }
                : {}),
            },
            { allowLoopbackHttp },
          );

          return {
            kind: "ready_to_spawn",
            jobPath,
            newVersionDir: staged.versionDirectory,
            targetVersion: staged.version,
            targetBuildNumber,
          };
        } catch (error) {
          const errorCode = sanitizeErrorCode(error, "download_or_stage_failed");
          const nowMs = now();
          let nextDelay = MAX_BACKOFF_MS;
          await updateAutoUpdateState(
            options.config.dataDir,
            (cur) => {
              const streak = cur.failure_streak + 1;
              nextDelay = computeBackoffMs(streak);
              return {
                ...cur,
                last_checked_at: new Date(nowMs).toISOString(),
                last_result: "failed",
                last_error_code: errorCode,
                failure_streak: streak,
                next_check_at: clampNextCheckAt(
                  new Date(nowMs + nextDelay).toISOString(),
                  nowMs,
                ),
              };
            },
            nowMs,
          ).catch(() => undefined);
          await reportConnectorStatusOnce({
            cloudBaseUrl,
            token,
            allowLoopbackHttp,
            httpRequest: options.httpRequest,
            nowMs,
            status: {
              connector_version: localVersion,
              connector_build_number: currentBuildNumber,
              auto_update_enabled: true,
              update_state: "failed",
              update_target_version: resolved.release.version,
              update_target_build_number: resolved.release.build_number,
              update_error_code: errorCode,
            },
          });
          return {
            kind: "done",
            outcome: {
              result: "failed" as const,
              errorCode,
              stopLoop: false,
              nextDelayMs: nextDelay,
            },
          };
        } finally {
          await acquired?.cleanup().catch(() => undefined);
        }
      },
      options.lockOptions,
    );
  } catch (error) {
    if (error instanceof UpgradeLockBusyError) {
      return {
        result: "skipped_busy",
        errorCode: "upgrade_lock_busy",
        stopLoop: false,
        nextDelayMs: policyNextMs(),
      };
    }
    throw error;
  }

  if (lockStep.kind === "done") {
    return lockStep.outcome;
  }

  // Upgrade lock is now released and temporary extraction directory is cleaned up.
  // Spawn the detached swap helper FIRST, then report "updating" so cloud never
  // gets stuck on "updating" if spawning fails.
  try {
    await spawnHelperFn({
      newVersionDir: lockStep.newVersionDir,
      jobPath: lockStep.jobPath,
      platform,
      env,
    });
  } catch (error) {
    await rm(lockStep.jobPath, { force: true }).catch(() => undefined);
    const errorCode = sanitizeErrorCode(error, "swap_helper_spawn_failed");
    const nowMs = now();
    let nextDelay = MAX_BACKOFF_MS;
    await updateAutoUpdateState(
      options.config.dataDir,
      (cur) => {
        const streak = cur.failure_streak + 1;
        nextDelay = computeBackoffMs(streak);
        return {
          ...cur,
          last_checked_at: new Date(nowMs).toISOString(),
          last_result: "failed",
          last_error_code: errorCode,
          failure_streak: streak,
          next_check_at: clampNextCheckAt(
            new Date(nowMs + nextDelay).toISOString(),
            nowMs,
          ),
        };
      },
      nowMs,
    ).catch(() => undefined);
    await reportConnectorStatusOnce({
      cloudBaseUrl,
      token,
      allowLoopbackHttp,
      httpRequest: options.httpRequest,
      nowMs,
      status: {
        connector_version: localVersion,
        connector_build_number: currentBuildNumber,
        auto_update_enabled: true,
        update_state: "failed",
        update_target_version: lockStep.targetVersion,
        update_target_build_number: lockStep.targetBuildNumber,
        update_error_code: errorCode,
      },
    });
    return {
      result: "failed",
      errorCode,
      stopLoop: false,
      nextDelayMs: nextDelay,
    };
  }

  const updatingReport = await reportConnectorStatusOnce({
    cloudBaseUrl,
    token,
    allowLoopbackHttp,
    httpRequest: options.httpRequest,
    nowMs: now(),
    status: {
      connector_version: localVersion,
      connector_build_number: currentBuildNumber,
      auto_update_enabled: true,
      update_state: "updating",
      update_target_version: lockStep.targetVersion,
      update_target_build_number: lockStep.targetBuildNumber,
      update_error_code: null,
    },
  });
  if (!updatingReport.ok && updatingReport.unauthorized) {
    const nowMs = now();
    await updateAutoUpdateState(
      options.config.dataDir,
      (cur) => ({
        ...cur,
        last_checked_at: new Date(nowMs).toISOString(),
        last_result: "skipped_unauthorized",
        next_check_at: null,
      }),
      nowMs,
    ).catch(() => undefined);
    return {
      result: "skipped_unauthorized",
      errorCode: "unauthorized",
      stopLoop: true,
      nextDelayMs: MAX_BACKOFF_MS,
    };
  }

  return {
    result: "updating",
    errorCode: null,
    stopLoop: false,
    nextDelayMs: policyNextMs(),
  };
}

export async function startAutoUpdater(
  options: AutoUpdaterOptions,
): Promise<AutoUpdaterController> {
  if (await isAppManagedRuntime(options.config)) {
    return {
      enabled: false,
      disabledReason: "skipped_app_managed",
      runCheckOnce: async () => ({
        result: "skipped_app_managed",
        errorCode: null,
        stopLoop: true,
        nextDelayMs: MAX_BACKOFF_MS,
      }),
      stop: () => undefined,
    };
  }

  const env = options.environment ?? process.env;
  const platform = options.platform ?? runtimePlatformFromNode();
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<AutoUpdateCheckOutcome> | null = null;
  const startupAbort = new AbortController();

  const stop = () => {
    stopped = true;
    startupAbort.abort();
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  // Immediate best-effort startup report in the background so newly installed
  // devices do not briefly render as legacy on the web console without blocking
  // Runtime startup / shutdown signal listeners.
  const cloudBaseUrl = resolveCloudBaseUrl(env, options.config.dataDir);
  if (cloudBaseUrl !== undefined) {
    const token = createCloudTokenSource(options.tokenSourceOptions).read({
      ...env,
      ONE_MEMORY_DATA_DIR: options.config.dataDir,
      ONE_MEMORY_CLOUD_BASE_URL: cloudBaseUrl,
    });
    if (token) {
      void (async () => {
        if (stopped || startupAbort.signal.aborted) return;
        const startupState = await readAutoUpdateState(
          options.config.dataDir,
          now(),
        ).catch(() => null);
        const installRoot = await resolveInstallRootFromRuntime(
          options.config,
          env,
          platform,
        ).catch(() => null);
        const localBuild = await resolveLocalBuildInfo(
          options.config,
          installRoot,
          platform,
        ).catch(() => ({
          version: null,
          buildNumber: null,
          currentDirName: null,
        }));
        if (stopped || startupAbort.signal.aborted) return;
        if (localBuild.version === null || localBuild.buildNumber === null) {
          return;
        }
        const derived = startupState
          ? deriveUpdateStateFromLocal(startupState, localBuild)
          : {
              update_state: "up_to_date" as const,
              update_target_version: null,
              update_target_build_number: null,
              update_error_code: null,
            };
        const reportRes = await reportConnectorStatusOnce({
          cloudBaseUrl,
          token,
          allowLoopbackHttp: options.allowLoopbackHttp === true,
          httpRequest: options.httpRequest,
          signal: startupAbort.signal,
          nowMs: now(),
          status: {
            connector_version: localBuild.version,
            connector_build_number: localBuild.buildNumber,
            auto_update_enabled: startupState?.enabled ?? true,
            update_state: derived.update_state,
            update_target_version: derived.update_target_version,
            update_target_build_number: derived.update_target_build_number,
            update_error_code: derived.update_error_code,
          },
        }).catch(() => null);
        if (reportRes && !reportRes.ok && reportRes.unauthorized) {
          stop();
        }
      })();
    }
  }

  const runCheckOnce = (): Promise<AutoUpdateCheckOutcome> => {
    if (inFlight !== null) return inFlight;
    const work = runAutoUpdateCheckOnce(options).finally(() => {
      if (inFlight === work) inFlight = null;
    });
    inFlight = work;
    return work;
  };

  const scheduleNext = (delayMs: number) => {
    if (stopped) return;
    if (timer !== null) clearTimeout(timer);
    const clamped = Math.max(0, Math.min(MAX_BACKOFF_MS, delayMs));
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      void runCheckOnce()
        .then((outcome) => {
          if (outcome.stopLoop || stopped) {
            stop();
            return;
          }
          scheduleNext(outcome.nextDelayMs);
        })
        .catch(() => {
          if (!stopped) {
            scheduleNext(
              pickRandomIntervalMs(
                DEFAULT_CHECK_INTERVAL_MIN_MS,
                DEFAULT_CHECK_INTERVAL_MAX_MS,
                random,
              ),
            );
          }
        });
    }, clamped);
    timer.unref?.();
  };

  const state = await readAutoUpdateState(options.config.dataDir, now()).catch(
    () => null,
  );
  const initialJitterMs =
    options.initialDelayMs !== undefined
      ? options.initialDelayMs
      : Math.floor(
          DEFAULT_INITIAL_JITTER_MIN_MS +
            random() * DEFAULT_INITIAL_JITTER_SPAN_MS,
        );
  const persistedNextMs =
    state?.next_check_at !== null && state?.next_check_at !== undefined
      ? Math.max(0, Date.parse(state.next_check_at) - now())
      : 0;
  scheduleNext(Math.max(initialJitterMs, Math.min(MAX_BACKOFF_MS, persistedNextMs)));

  return {
    enabled: true,
    disabledReason: null,
    runCheckOnce,
    stop,
  };
}
