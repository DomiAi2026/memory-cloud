import { randomUUID } from "node:crypto";
import { lstat, open, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assertPrivateNode,
  ensurePrivateDirectory,
  ensurePrivateFile,
  POSIX_READ_FLAGS,
  renameWithRetry,
} from "./fs-security.js";

export const AUTO_UPDATE_STATE_FILE = "auto-update-state.json";
export const PREVIOUS_HEALTHY_FILE = "previous-healthy.json";
export const MAX_NEXT_CHECK_AHEAD_MS = 24 * 60 * 60 * 1000;

export const SAFE_ERROR_CODE_RE = /^[a-z0-9_]{1,64}$/;
export const SAFE_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
export const SAFE_VERSION_DIR_NAME_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/;

export const AUTO_UPDATE_RESULTS = [
  "updated",
  "up_to_date",
  "update_available",
  "skipped_paused",
  "skipped_policy_unreachable",
  "skipped_disabled",
  "skipped_busy",
  "skipped_bad_version",
  "skipped_unauthorized",
  "skipped_unmanaged_layout",
  "skipped_unknown_local_build",
  "skipped_app_managed",
  "failed",
  "rolled_back",
] as const;

export type AutoUpdateResult = (typeof AUTO_UPDATE_RESULTS)[number];

const RESULT_SET: ReadonlySet<string> = new Set(AUTO_UPDATE_RESULTS);

export interface SkippedBadVersion {
  version: string;
  build_number: number;
  error_code: string;
  recorded_at: string;
}

export interface AutoUpdateState {
  schema_version: 1;
  enabled: boolean;
  last_checked_at: string | null;
  last_result: AutoUpdateResult | null;
  available_version: string | null;
  available_build_number: number | null;
  last_error_code: string | null;
  skipped_bad_version: SkippedBadVersion | null;
  failure_streak: number;
  next_check_at: string | null;
}

export interface PreviousHealthyRecord {
  schema_version: 1;
  version_dir_name: string;
  version: string;
  build_number: number;
  recorded_at: string;
}

export function autoUpdateStatePath(dataDir: string): string {
  return path.join(dataDir, AUTO_UPDATE_STATE_FILE);
}

export function previousHealthyPath(installRoot: string): string {
  return path.join(installRoot, PREVIOUS_HEALTHY_FILE);
}

export function defaultAutoUpdateState(): AutoUpdateState {
  return {
    schema_version: 1,
    enabled: true,
    last_checked_at: null,
    last_result: null,
    available_version: null,
    available_build_number: null,
    last_error_code: null,
    skipped_bad_version: null,
    failure_streak: 0,
    next_check_at: null,
  };
}

/**
 * Strictly validate/normalize an error code matching `^[a-z0-9_]{1,64}$`.
 * Arbitrary messages, paths, stack traces, or tokens are discarded and replaced
 * with `fallback`.
 */
export function sanitizeErrorCode(
  raw: unknown,
  fallback = "unknown_error",
): string {
  const safeFallback = SAFE_ERROR_CODE_RE.test(fallback)
    ? fallback
    : "unknown_error";
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (SAFE_ERROR_CODE_RE.test(trimmed)) return trimmed;
    return safeFallback;
  }
  if (raw instanceof Error) {
    const msg = raw.message.trim();
    if (SAFE_ERROR_CODE_RE.test(msg)) return msg;
    const errno = (raw as NodeJS.ErrnoException).code;
    if (typeof errno === "string") {
      const lowered = errno.trim().toLowerCase();
      if (SAFE_ERROR_CODE_RE.test(lowered)) return lowered;
    }
  }
  return safeFallback;
}

export function isValidBuildNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 1_000_000_000
  );
}

export function isValidVersionString(value: unknown): value is string {
  return typeof value === "string" && SAFE_VERSION_RE.test(value);
}

export function isValidVersionDirName(value: unknown): value is string {
  return typeof value === "string" && SAFE_VERSION_DIR_NAME_RE.test(value);
}

function validIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

export function clampNextCheckAt(
  value: string | null,
  nowMs = Date.now(),
): string | null {
  if (value === null) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  const ceiling = nowMs + MAX_NEXT_CHECK_AHEAD_MS;
  return new Date(parsed > ceiling ? ceiling : parsed).toISOString();
}

function normalizeSkippedBadVersion(value: unknown): SkippedBadVersion | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    !isValidVersionString(record.version) ||
    !isValidBuildNumber(record.build_number)
  ) {
    return null;
  }
  const recordedAt = validIsoTimestamp(record.recorded_at);
  if (recordedAt === null) return null;
  return {
    version: record.version,
    build_number: record.build_number,
    error_code: sanitizeErrorCode(record.error_code, "update_failed"),
    recorded_at: recordedAt,
  };
}

function normalizeState(
  raw: unknown,
  nowMs = Date.now(),
): AutoUpdateState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaultAutoUpdateState();
  }
  const record = raw as Record<string, unknown>;
  if (record.schema_version !== 1) {
    return defaultAutoUpdateState();
  }
  const enabled = typeof record.enabled === "boolean" ? record.enabled : true;
  const lastResult =
    typeof record.last_result === "string" && RESULT_SET.has(record.last_result)
      ? (record.last_result as AutoUpdateResult)
      : null;
  const availableVersion = isValidVersionString(record.available_version)
    ? record.available_version
    : null;
  const availableBuildNumber = isValidBuildNumber(record.available_build_number)
    ? record.available_build_number
    : null;
  const lastErrorCode =
    typeof record.last_error_code === "string" &&
    SAFE_ERROR_CODE_RE.test(record.last_error_code)
      ? record.last_error_code
      : null;
  const failureStreak =
    typeof record.failure_streak === "number" &&
    Number.isSafeInteger(record.failure_streak) &&
    record.failure_streak >= 0
      ? Math.min(record.failure_streak, 1000)
      : 0;
  const rawNextCheck = validIsoTimestamp(record.next_check_at);
  return {
    schema_version: 1,
    enabled,
    last_checked_at: validIsoTimestamp(record.last_checked_at),
    last_result: lastResult,
    available_version: availableVersion,
    available_build_number: availableBuildNumber,
    last_error_code: lastErrorCode,
    skipped_bad_version: normalizeSkippedBadVersion(record.skipped_bad_version),
    failure_streak: failureStreak,
    next_check_at: clampNextCheckAt(rawNextCheck, nowMs),
  };
}

async function readPrivateJson(
  filePath: string,
  errorCode: string,
): Promise<{ exists: false } | { exists: true; content: string }> {
  const info = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (info === null) return { exists: false };
  try {
    await assertPrivateNode(filePath, {
      expectedType: "file",
      expectedMode: 0o600,
      verifyWindowsAcl: process.platform === "win32",
    });
  } catch (error) {
    throw new Error(errorCode, { cause: error });
  }
  const handle = await open(filePath, POSIX_READ_FLAGS);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 64 * 1024) {
      throw new Error(errorCode);
    }
    const content = await handle.readFile({ encoding: "utf8" });
    return { exists: true, content };
  } finally {
    await handle.close();
  }
}

async function writePrivateJsonAtomic(
  parentDir: string,
  targetPath: string,
  payload: unknown,
): Promise<void> {
  await ensurePrivateDirectory(parentDir);
  const temporary = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    await ensurePrivateFile(temporary);
    await renameWithRetry(temporary, targetPath);
    await ensurePrivateFile(targetPath);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function readAutoUpdateState(
  dataDir: string,
  nowMs = Date.now(),
): Promise<AutoUpdateState> {
  const result = await readPrivateJson(
    autoUpdateStatePath(dataDir),
    "auto_update_state_unsafe",
  );
  if (!result.exists) return defaultAutoUpdateState();
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.content);
  } catch {
    return defaultAutoUpdateState();
  }
  return normalizeState(parsed, nowMs);
}

export async function writeAutoUpdateState(
  dataDir: string,
  state: AutoUpdateState,
  nowMs = Date.now(),
): Promise<AutoUpdateState> {
  const normalized = normalizeState(
    {
      ...state,
      schema_version: 1,
      last_error_code:
        state.last_error_code === null
          ? null
          : sanitizeErrorCode(state.last_error_code),
    },
    nowMs,
  );
  await writePrivateJsonAtomic(
    dataDir,
    autoUpdateStatePath(dataDir),
    normalized,
  );
  return normalized;
}

export async function updateAutoUpdateState(
  dataDir: string,
  updater: (current: AutoUpdateState) => AutoUpdateState,
  nowMs = Date.now(),
): Promise<AutoUpdateState> {
  const current = await readAutoUpdateState(dataDir, nowMs);
  const next = updater(current);
  return writeAutoUpdateState(dataDir, next, nowMs);
}

export async function clearSkippedBadVersion(
  dataDir: string,
  nowMs = Date.now(),
): Promise<AutoUpdateState> {
  return updateAutoUpdateState(
    dataDir,
    (current) => ({
      ...current,
      skipped_bad_version: null,
      last_error_code: null,
      failure_streak: 0,
    }),
    nowMs,
  );
}

function normalizePreviousHealthy(raw: unknown): PreviousHealthyRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    record.schema_version !== 1 ||
    !isValidVersionDirName(record.version_dir_name) ||
    !isValidVersionString(record.version) ||
    !isValidBuildNumber(record.build_number)
  ) {
    return null;
  }
  const recordedAt = validIsoTimestamp(record.recorded_at);
  if (recordedAt === null) return null;
  return {
    schema_version: 1,
    version_dir_name: record.version_dir_name,
    version: record.version,
    build_number: record.build_number,
    recorded_at: recordedAt,
  };
}

export async function readPreviousHealthy(
  installRoot: string,
  options: { strict?: boolean } = {},
): Promise<PreviousHealthyRecord | null> {
  const result = await readPrivateJson(
    previousHealthyPath(installRoot),
    "previous_healthy_unsafe",
  );
  if (!result.exists) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.content);
  } catch (error) {
    if (options.strict) {
      throw new Error("previous_healthy_invalid", { cause: error });
    }
    return null;
  }
  const normalized = normalizePreviousHealthy(parsed);
  if (normalized === null && options.strict) {
    throw new Error("previous_healthy_invalid");
  }
  return normalized;
}

export async function writePreviousHealthy(
  installRoot: string,
  record: PreviousHealthyRecord,
): Promise<PreviousHealthyRecord> {
  const normalized = normalizePreviousHealthy({ ...record, schema_version: 1 });
  if (normalized === null) {
    throw new Error("previous_healthy_invalid");
  }
  await writePrivateJsonAtomic(
    installRoot,
    previousHealthyPath(installRoot),
    normalized,
  );
  return normalized;
}
