/**
 * Local read-only cache consumer for `<data_dir>/system-policy.json`.
 *
 * Written atomically by Core's background CloudPolicySync worker from
 * GET /api/v1/system/policy. Per-turn auto-recall hooks read this tiny local
 * file synchronously with zero extra network round-trips and always fall back
 * to safe defaults when absent, corrupt, oversized, symlinked, or stale for a
 * different cloud origin.
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import path from "node:path";
import { dataDir, readCloudConfig } from "./cloud-config.js";
import { normalizeCloudBaseUrl } from "./cloud-token-source.js";

export const SYSTEM_POLICY_FILENAME = "system-policy.json";
const MAX_POLICY_BYTES = 64 * 1024;

export const DEFAULT_CLIENT_TIMEOUT_SECONDS = 30;
export const MIN_CLIENT_TIMEOUT_SECONDS = 5;
export const MAX_CLIENT_TIMEOUT_SECONDS = 300;

export const DEFAULT_AUTO_RECALL_TIMEOUT_SECONDS = 6;
export const MIN_AUTO_RECALL_TIMEOUT_SECONDS = 2;
export const MAX_AUTO_RECALL_TIMEOUT_SECONDS = 15;

export const DEFAULT_CLIENT_TIMEOUT_MS = DEFAULT_CLIENT_TIMEOUT_SECONDS * 1000;
export const MIN_CLOUD_TIMEOUT_MS = 500;
export const MAX_CLIENT_TIMEOUT_MS = MAX_CLIENT_TIMEOUT_SECONDS * 1000;

export const DEFAULT_AUTO_RECALL_TIMEOUT_MS =
  DEFAULT_AUTO_RECALL_TIMEOUT_SECONDS * 1000;
export const MAX_AUTO_RECALL_TIMEOUT_MS = MAX_AUTO_RECALL_TIMEOUT_SECONDS * 1000;
export const MAX_AUTO_RECALL_PROCESS_BUDGET_MS = 19_000;
export const LOCAL_AUTO_RECALL_LOOKUP_MS = 3_000;
export const LOCAL_AUTO_RECALL_RACE_MS = 3_200;
export const LOCAL_AUTO_RECALL_PROCESS_BUDGET_MS = 3_500;

export interface LocalSystemPolicy {
  schema_version: 1;
  origin?: string;
  capture_mode: "sync" | "async";
  client_timeout_seconds: number;
  auto_recall_timeout_seconds: number;
}

export interface AutoRecallBudgets {
  lookupTimeoutMs: number;
  raceTimeoutMs: number;
  processBudgetMs: number;
}

const DEFAULT_POLICY: LocalSystemPolicy = {
  schema_version: 1,
  capture_mode: "sync",
  client_timeout_seconds: DEFAULT_CLIENT_TIMEOUT_SECONDS,
  auto_recall_timeout_seconds: DEFAULT_AUTO_RECALL_TIMEOUT_SECONDS,
};

function clampNumber(
  value: unknown,
  fallback: number,
  minValue: number,
  maxValue: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(minValue, Math.min(maxValue, Math.trunc(value)));
}

function defaultPolicy(): LocalSystemPolicy {
  return { ...DEFAULT_POLICY };
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;
  return parsed;
}

/** Resolve the effective cloud origin for policy matching, honoring explicit local-mode overrides. */
export function resolveTargetCloudOrigin(
  environment: NodeJS.ProcessEnv = process.env,
): string | null {
  if (environment.ONE_MEMORY_CLOUD_BASE_URL !== undefined) {
    const raw = environment.ONE_MEMORY_CLOUD_BASE_URL.trim();
    if (!raw) return null;
    return normalizeCloudBaseUrl(raw);
  }
  if (environment.MEMCLOUD_CLOUD_URL !== undefined) {
    const raw = environment.MEMCLOUD_CLOUD_URL.trim();
    if (!raw) return null;
    return normalizeCloudBaseUrl(raw);
  }
  const cfg = readCloudConfig(environment);
  return cfg ? normalizeCloudBaseUrl(cfg.base_url) : null;
}

let memoCache: {
  filePath: string;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  expectedOrigin: string;
  policy: LocalSystemPolicy;
} | null = null;

function readBoundedRegularFile(filePath: string): string | null {
  let fd: number | null = null;
  try {
    const flags =
      constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_POLICY_BYTES) {
      return null;
    }
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(4096);
    let total = 0;
    while (total <= MAX_POLICY_BYTES) {
      const read = readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      total += read;
      if (total > MAX_POLICY_BYTES) return null;
      chunks.push(Buffer.from(buf.subarray(0, read)));
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors on read-only fallback.
      }
    }
  }
}

export function readLocalSystemPolicy(
  environment: NodeJS.ProcessEnv = process.env,
  expectedOriginOverride?: string | null,
): LocalSystemPolicy {
  if (environment.ONE_MEMORY_TEST_ISOLATED === "1") {
    return defaultPolicy();
  }
  const hasExplicitDir = Boolean(
    environment.ONE_MEMORY_DATA_DIR?.trim() ||
      environment.MEMCLOUD_DATA_DIR?.trim(),
  );
  if (
    !hasExplicitDir &&
    (process.env.VITEST || process.env.ONE_MEMORY_TEST_ISOLATED === "1")
  ) {
    return defaultPolicy();
  }
  try {
    let expectedOrigin: string | null;
    if (expectedOriginOverride !== undefined) {
      expectedOrigin = expectedOriginOverride
        ? normalizeCloudBaseUrl(expectedOriginOverride)
        : null;
    } else {
      expectedOrigin = resolveTargetCloudOrigin(environment);
    }
    if (expectedOrigin === null) {
      return defaultPolicy();
    }
    const dir = dataDir(environment);
    if (!path.isAbsolute(dir)) {
      return defaultPolicy();
    }
    const filePath = path.resolve(dir, SYSTEM_POLICY_FILENAME);
    const info = lstatSync(filePath);
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_POLICY_BYTES) {
      return defaultPolicy();
    }
    if (
      memoCache !== null &&
      memoCache.filePath === filePath &&
      memoCache.ino === info.ino &&
      memoCache.mtimeMs === info.mtimeMs &&
      memoCache.ctimeMs === info.ctimeMs &&
      memoCache.size === info.size &&
      memoCache.expectedOrigin === expectedOrigin
    ) {
      return { ...memoCache.policy };
    }
    const raw = readBoundedRegularFile(filePath);
    if (raw === null) return defaultPolicy();
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return defaultPolicy();
    }
    const record = parsed as Record<string, unknown>;
    if (record.schema_version !== 1) return defaultPolicy();
    if (typeof record.origin !== "string" || !record.origin.trim()) {
      return defaultPolicy();
    }
    const normalized = normalizeCloudBaseUrl(record.origin);
    if (normalized === null || normalized !== expectedOrigin) {
      return defaultPolicy();
    }

    const captureMode =
      record.capture_mode === "async" || record.capture_mode === "sync"
        ? record.capture_mode
        : "sync";
    const policy: LocalSystemPolicy = {
      schema_version: 1,
      origin: normalized,
      capture_mode: captureMode,
      client_timeout_seconds: clampNumber(
        record.client_timeout_seconds,
        DEFAULT_CLIENT_TIMEOUT_SECONDS,
        MIN_CLIENT_TIMEOUT_SECONDS,
        MAX_CLIENT_TIMEOUT_SECONDS,
      ),
      auto_recall_timeout_seconds: clampNumber(
        record.auto_recall_timeout_seconds,
        DEFAULT_AUTO_RECALL_TIMEOUT_SECONDS,
        MIN_AUTO_RECALL_TIMEOUT_SECONDS,
        MAX_AUTO_RECALL_TIMEOUT_SECONDS,
      ),
    };
    memoCache = {
      filePath,
      ino: info.ino,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      size: info.size,
      expectedOrigin,
      policy,
    };
    return { ...policy };
  } catch {
    return defaultPolicy();
  }
}

/** Resolve bounded per-turn auto-recall timeouts from env override or local policy cache. */
export function resolveAutoRecallBudgets(
  environment: NodeJS.ProcessEnv = process.env,
  isCloudTarget = true,
): AutoRecallBudgets {
  const envOverride = parsePositiveInt(environment.MEMCLOUD_TIMEOUT_MS);
  if (!isCloudTarget) {
    const lookupTimeoutMs =
      envOverride !== undefined
        ? Math.max(
            MIN_CLOUD_TIMEOUT_MS,
            Math.min(envOverride, LOCAL_AUTO_RECALL_LOOKUP_MS),
          )
        : LOCAL_AUTO_RECALL_LOOKUP_MS;
    return {
      lookupTimeoutMs,
      raceTimeoutMs: LOCAL_AUTO_RECALL_RACE_MS,
      processBudgetMs: LOCAL_AUTO_RECALL_PROCESS_BUDGET_MS,
    };
  }
  const policyMs =
    readLocalSystemPolicy(environment).auto_recall_timeout_seconds * 1000;
  const rawLookupMs = envOverride ?? policyMs;
  const lookupTimeoutMs = Math.max(
    MIN_CLOUD_TIMEOUT_MS,
    Math.min(rawLookupMs, MAX_AUTO_RECALL_TIMEOUT_MS),
  );
  return {
    lookupTimeoutMs,
    raceTimeoutMs: lookupTimeoutMs + 500,
    processBudgetMs: Math.min(
      MAX_AUTO_RECALL_PROCESS_BUDGET_MS,
      lookupTimeoutMs + 2_500,
    ),
  };
}

/** Resolve bounded active cloud MCP/CLI request timeout (manual recall / write / sync). */
export function resolveCloudClientTimeoutMs(
  environment: NodeJS.ProcessEnv = process.env,
  expectedOriginOverride?: string | null,
): number {
  const envOverride =
    parsePositiveInt(environment.MEMCLOUD_TIMEOUT_MS) ??
    parsePositiveInt(environment.MEMCLOUD_CLIENT_TIMEOUT_MS);
  if (envOverride !== undefined) {
    return Math.max(
      MIN_CLOUD_TIMEOUT_MS,
      Math.min(envOverride, MAX_CLIENT_TIMEOUT_MS),
    );
  }
  return (
    readLocalSystemPolicy(environment, expectedOriginOverride)
      .client_timeout_seconds * 1000
  );
}

/** Resolve bounded cloud recall timeout for CLI calls (hook vs active CLI). */
export function resolveCloudRecallTimeoutMs(
  environment: NodeJS.ProcessEnv = process.env,
  trigger: string,
  expectedOriginOverride?: string | null,
): number {
  if (trigger === "hook") {
    const envOverride = parsePositiveInt(environment.MEMCLOUD_TIMEOUT_MS);
    const raw =
      envOverride ??
      readLocalSystemPolicy(environment, expectedOriginOverride)
        .auto_recall_timeout_seconds *
        1000;
    return Math.max(
      MIN_CLOUD_TIMEOUT_MS,
      Math.min(raw, MAX_AUTO_RECALL_TIMEOUT_MS),
    );
  }
  return resolveCloudClientTimeoutMs(environment, expectedOriginOverride);
}
