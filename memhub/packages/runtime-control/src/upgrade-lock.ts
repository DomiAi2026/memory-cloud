import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { processIsAlive } from "./core-supervisor.js";
import {
  assertPrivateNode,
  ensurePrivateDirectory,
  ensurePrivateFile,
  renameWithRetry,
} from "./fs-security.js";

export const UPGRADE_LOCK_DIR_NAME = "auto-update.lock";
export const DEFAULT_UPGRADE_LOCK_STALE_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_MISSING_OWNER_GRACE_MS = 30 * 1000;

export class UpgradeLockBusyError extends Error {
  readonly code = "upgrade_lock_busy";

  constructor(message = "upgrade_lock_busy") {
    super(message);
    this.name = "UpgradeLockBusyError";
  }
}

export interface UpgradeLockHandle {
  readonly lockDir: string;
  readonly dev: bigint;
  readonly ino: bigint;
  released: boolean;
}

export interface UpgradeLockOptions {
  pid?: number;
  nowMs?: number;
  staleTtlMs?: number;
  missingOwnerGraceMs?: number;
  processIsAlive?: (pid: number) => boolean;
}

export function upgradeLockPath(dataDir: string): string {
  return path.join(dataDir, UPGRADE_LOCK_DIR_NAME);
}

export async function acquireUpgradeLock(
  dataDir: string,
  options: UpgradeLockOptions = {},
): Promise<UpgradeLockHandle> {
  await ensurePrivateDirectory(dataDir);
  const lockDir = upgradeLockPath(dataDir);
  const pid = options.pid ?? process.pid;
  const nowMs = options.nowMs ?? Date.now();
  const staleTtlMs = options.staleTtlMs ?? DEFAULT_UPGRADE_LOCK_STALE_TTL_MS;
  const missingOwnerGraceMs =
    options.missingOwnerGraceMs ?? DEFAULT_MISSING_OWNER_GRACE_MS;
  const isAlive = options.processIsAlive ?? processIsAlive;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await mkdir(lockDir, { mode: 0o700 });
      if (process.platform === "win32") {
        await ensurePrivateDirectory(lockDir);
      }
      const stat = await lstat(lockDir, { bigint: true });
      const ownerPath = path.join(lockDir, "owner.json");
      try {
        await writeFile(
          ownerPath,
          `${JSON.stringify({
            pid,
            created_at: new Date(nowMs).toISOString(),
          })}\n`,
          { encoding: "utf8", mode: 0o600, flag: "wx" },
        );
        await ensurePrivateFile(ownerPath);
      } catch (error) {
        await rm(ownerPath, { force: true }).catch(() => undefined);
        await rmdir(lockDir).catch(() => undefined);
        throw error;
      }
      return {
        lockDir,
        dev: stat.dev,
        ino: stat.ino,
        released: false,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      if (attempt > 0) {
        throw new UpgradeLockBusyError();
      }
      const recovered = await recoverIfStale(lockDir, {
        nowMs,
        staleTtlMs,
        missingOwnerGraceMs,
        isAlive,
      });
      if (!recovered) {
        throw new UpgradeLockBusyError();
      }
    }
  }
  throw new UpgradeLockBusyError();
}

export async function releaseUpgradeLock(
  handle: UpgradeLockHandle,
): Promise<void> {
  if (handle.released) return;
  handle.released = true;
  const current = await lstat(handle.lockDir, { bigint: true }).catch(
    () => null,
  );
  if (!current || current.dev !== handle.dev || current.ino !== handle.ino) {
    return;
  }
  await rm(path.join(handle.lockDir, "owner.json"), { force: true }).catch(
    () => undefined,
  );
  await rmdir(handle.lockDir).catch(() => undefined);
}

export async function withUpgradeLock<T>(
  dataDir: string,
  fn: () => Promise<T>,
  options: UpgradeLockOptions = {},
): Promise<T> {
  const handle = await acquireUpgradeLock(dataDir, options);
  try {
    return await fn();
  } finally {
    await releaseUpgradeLock(handle);
  }
}

export async function isUpgradeLockHeld(
  dataDir: string,
  options: UpgradeLockOptions = {},
): Promise<boolean> {
  const lockDir = upgradeLockPath(dataDir);
  const inspection = await inspectLockStaleness(lockDir, {
    nowMs: options.nowMs ?? Date.now(),
    staleTtlMs: options.staleTtlMs ?? DEFAULT_UPGRADE_LOCK_STALE_TTL_MS,
    missingOwnerGraceMs:
      options.missingOwnerGraceMs ?? DEFAULT_MISSING_OWNER_GRACE_MS,
    isAlive: options.processIsAlive ?? processIsAlive,
  });
  return inspection.kind === "live";
}

async function recoverIfStale(
  lockDir: string,
  context: {
    nowMs: number;
    staleTtlMs: number;
    missingOwnerGraceMs: number;
    isAlive: (pid: number) => boolean;
  },
): Promise<boolean> {
  const inspection = await inspectLockStaleness(lockDir, context);
  if (inspection.kind === "missing") return true;
  if (inspection.kind === "live") return false;
  return reclaimLockDir(lockDir, inspection.identity, context);
}

type LockIdentity = { dev: bigint; ino: bigint };

type LockInspection =
  | { kind: "missing" }
  | { kind: "live" }
  | { kind: "stale"; identity: LockIdentity };

async function inspectLockStaleness(
  lockDir: string,
  context: {
    nowMs: number;
    staleTtlMs: number;
    missingOwnerGraceMs: number;
    isAlive: (pid: number) => boolean;
  },
): Promise<LockInspection> {
  const dirStat = await lstat(lockDir, { bigint: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
  if (dirStat === null) return { kind: "missing" };
  try {
    await assertPrivateNode(lockDir, {
      expectedType: "directory",
      forbiddenModeMask: 0o077,
      allowInheritedFromPrivateParent: true,
    });
  } catch {
    throw new Error("upgrade_lock_unsafe");
  }

  const identity: LockIdentity = { dev: dirStat.dev, ino: dirStat.ino };
  const dirAgeMs = context.nowMs - Number(dirStat.mtimeMs);
  const ownerPath = path.join(lockDir, "owner.json");
  let rawOwner: string;
  try {
    await assertPrivateNode(ownerPath, {
      expectedType: "file",
      expectedMode: 0o600,
      verifyWindowsAcl: process.platform === "win32",
    });
    rawOwner = await readFile(ownerPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      // Another writer may be between `mkdir` and `writeFile(owner.json)`.
      if (dirAgeMs < context.missingOwnerGraceMs) return { kind: "live" };
      return { kind: "stale", identity };
    }
    // Corrupted/unsafe owner file older than grace window can be recovered safely
    // only if it is not a symlink attack.
    if (dirAgeMs < context.missingOwnerGraceMs) return { kind: "live" };
    const ownerInfo = await lstat(ownerPath).catch(() => null);
    if (ownerInfo?.isSymbolicLink()) {
      throw new Error("upgrade_lock_unsafe");
    }
    return { kind: "stale", identity };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawOwner);
  } catch {
    if (dirAgeMs < context.missingOwnerGraceMs) return { kind: "live" };
    return { kind: "stale", identity };
  }
  const owner =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { pid?: unknown; created_at?: unknown })
      : null;
  const pid = owner?.pid;
  const createdAtRaw = owner?.created_at;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) {
    if (dirAgeMs < context.missingOwnerGraceMs) return { kind: "live" };
    return { kind: "stale", identity };
  }
  const createdAtMs =
    typeof createdAtRaw === "string" ? Date.parse(createdAtRaw) : Number.NaN;
  const ageMs = Number.isFinite(createdAtMs)
    ? context.nowMs - createdAtMs
    : dirAgeMs;

  const alive = context.isAlive(pid);
  if (!alive) {
    return { kind: "stale", identity };
  }
  // Guard PID reuse: if lock is strictly older than TTL even while PID appears alive,
  // treat it as stale.
  if (ageMs > context.staleTtlMs) {
    return { kind: "stale", identity };
  }
  return { kind: "live" };
}

async function reclaimLockDir(
  lockDir: string,
  expectedIdentity: LockIdentity,
  context: {
    nowMs: number;
    staleTtlMs: number;
    missingOwnerGraceMs: number;
    isAlive: (pid: number) => boolean;
  },
): Promise<boolean> {
  // Serialize stale-lock reclamation so two contenders cannot rename away a
  // newly acquired lock created by the first contender.
  const reclaimGuard = `${lockDir}.reclaim.lock`;
  let guardAcquired = false;
  try {
    await mkdir(reclaimGuard, { mode: 0o700 });
    guardAcquired = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const guardStat = await lstat(reclaimGuard).catch(() => null);
      if (guardStat && context.nowMs - guardStat.mtimeMs > 30_000) {
        await rmdir(reclaimGuard).catch(() => undefined);
      }
      return false;
    }
    return false;
  }

  try {
    const currentStat = await lstat(lockDir, { bigint: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      },
    );
    if (currentStat === null) return true;
    // Abort immediately if the lock directory was replaced since inspection.
    if (
      currentStat.dev !== expectedIdentity.dev ||
      currentStat.ino !== expectedIdentity.ino
    ) {
      return false;
    }
    // Re-check staleness inside the reclaim guard before renaming.
    const recheck = await inspectLockStaleness(lockDir, context);
    if (recheck.kind === "missing") return true;
    if (recheck.kind === "live") return false;
    if (
      recheck.identity.dev !== expectedIdentity.dev ||
      recheck.identity.ino !== expectedIdentity.ino
    ) {
      return false;
    }

    const stale = `${lockDir}.stale.${randomUUID()}`;
    try {
      await renameWithRetry(lockDir, stale);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      return false;
    }
    await rm(stale, { recursive: true, force: true }).catch(() => undefined);
    return true;
  } finally {
    if (guardAcquired) {
      await rmdir(reclaimGuard).catch(() => undefined);
    }
  }
}
