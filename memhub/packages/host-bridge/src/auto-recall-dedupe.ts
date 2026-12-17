import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import {
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  isWindowsPathLike,
  renameWithRetry,
  resolveHomeDir,
} from "./private-fs.js";

export const DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Active-turn prompt dedupe expires in 10 minutes if Stop never fires. */
export const TURN_DEDUPE_TTL_MS = 10 * 60 * 1000;
/** Empty recalls are only deduped within a short window, never for a week. */
export const EMPTY_DEDUPE_TTL_MS = 10 * 60 * 1000;
export const DEDUPE_MAX_ENTRIES = 512;
export const DEDUPE_MAX_BYTES = 128 * 1024;
export const SESSION_SEEN_IDS_CAP = 128;
export const DEDUPE_DIRNAME = "antigravity-auto-recall-dedupe";

const SHA256_HEX = /^[a-f0-9]{64}$/;
const SHARD_FILE = /^[a-f0-9]{64}\.json$/;

interface LegacyDedupeShardDocument {
  version: 1;
  hash: string;
  at: number;
  ttl?: number;
}

interface SessionRecallShardDocument {
  version: 2;
  turnHash?: string;
  turnAt?: number;
  turnTtl?: number;
  profileHash?: string;
  seenMemoryIds: string[];
  updatedAt: number;
}

export interface SessionRecallState {
  seenMemoryIds: Set<string>;
  profileHash: string | null;
  turnHash: string | null;
  turnValid: boolean;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function validAbsoluteDir(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    return null;
  }
  if (isWindowsPathLike(trimmed)) {
    return path.win32.normalize(trimmed);
  }
  if (!path.isAbsolute(trimmed)) {
    return null;
  }
  return path.normalize(trimmed);
}

/** Resolve the data directory for Antigravity auto-recall dedupe shards.
 *
 * Explicit `dataDir` takes precedence (and invalid non-empty values return
 * `null` rather than silently redirecting to `$HOME`). When omitted, checks
 * `ONE_MEMORY_DATA_DIR`, then `MEMCLOUD_DATA_DIR`, then `<home>/.one-memory`.
 * When a caller supplies an isolated `environment` without `HOME`, returns
 * `null` instead of touching the host's real `~/.one-memory`.
 */
export function resolveDedupeDataDir(
  dataDir: string | undefined,
  environment: NodeJS.ProcessEnv = process.env,
): string | null {
  if (dataDir !== undefined && dataDir !== "") {
    return validAbsoluteDir(dataDir);
  }
  const fromOneMemory = environment.ONE_MEMORY_DATA_DIR;
  if (fromOneMemory !== undefined && fromOneMemory.trim() !== "") {
    return validAbsoluteDir(fromOneMemory);
  }
  const fromMemcloud = environment.MEMCLOUD_DATA_DIR;
  if (fromMemcloud !== undefined && fromMemcloud.trim() !== "") {
    return validAbsoluteDir(fromMemcloud);
  }
  const envHome = validAbsoluteDir(resolveHomeDir(environment));
  if (envHome !== null) {
    const joiner = isWindowsPathLike(envHome) ? path.win32 : path;
    const preferred = joiner.join(envHome, ".memcloud-data");
    const legacy = joiner.join(envHome, ".one-memory");
    if (existsSync(preferred)) return preferred;
    if (existsSync(legacy)) return legacy;
    return preferred;
  }
  if (environment === process.env) {
    const hostHome = validAbsoluteDir(os.homedir());
    if (hostHome !== null) {
      const preferred = path.join(hostHome, ".memcloud-data");
      const legacy = path.join(hostHome, ".one-memory");
      if (existsSync(preferred)) return preferred;
      if (existsSync(legacy)) return legacy;
      return preferred;
    }
  }
  return null;
}

export function dedupeDirPath(
  dataDir: string | undefined,
  environment?: NodeJS.ProcessEnv,
): string | null {
  const resolved = resolveDedupeDataDir(dataDir, environment);
  if (resolved === null) return null;
  return path.join(resolved, "cache", DEDUPE_DIRNAME);
}

export function dedupeFilePath(
  dataDir: string | undefined,
  conversationId?: string,
  environment?: NodeJS.ProcessEnv,
): string | null {
  const dir = dedupeDirPath(dataDir, environment);
  if (dir === null) return null;
  if (!conversationId) return dir;
  return path.join(dir, `${sha256Hex(conversationId)}.json`);
}

/** Check whether `(conversationId, promptToken)` was already processed within TTL.
 *
 * Uses per-conversation SHA-256 shard files under
 * `<dataDir>/cache/antigravity-auto-recall-dedupe/<convHash>.json` so
 * concurrent Swarm/multi-window writes never overwrite unrelated conversations.
 * Fails open (returns `false`) on any missing, corrupt, symlinked, or
 * unreadable shard.
 */
export async function readSessionRecallState(
  dataDir: string | undefined,
  sessionKey: string,
  now: number = Date.now(),
  environment?: NodeJS.ProcessEnv,
): Promise<SessionRecallState> {
  const empty: SessionRecallState = {
    seenMemoryIds: new Set<string>(),
    profileHash: null,
    turnHash: null,
    turnValid: false,
  };
  if (!sessionKey) return empty;
  const filePath = dedupeFilePath(dataDir, sessionKey, environment);
  if (filePath === null) return empty;
  const shard = await readSessionShard(filePath, now);
  if (shard === null) return empty;
  const turnValid =
    typeof shard.turnHash === "string" &&
    SHA256_HEX.test(shard.turnHash) &&
    typeof shard.turnAt === "number" &&
    Number.isFinite(shard.turnAt) &&
    now - shard.turnAt <= (shard.turnTtl ?? TURN_DEDUPE_TTL_MS);
  return {
    seenMemoryIds: new Set(shard.seenMemoryIds),
    profileHash:
      typeof shard.profileHash === "string" && SHA256_HEX.test(shard.profileHash)
        ? shard.profileHash
        : null,
    turnHash:
      typeof shard.turnHash === "string" && SHA256_HEX.test(shard.turnHash)
        ? shard.turnHash
        : null,
    turnValid,
  };
}

export async function recordSessionRecallInjection(
  dataDir: string | undefined,
  sessionKey: string,
  update: {
    turnToken?: string;
    turnTtlMs?: number;
    injectedMemoryIds?: readonly string[];
    profileHash?: string | null;
  },
  now: number = Date.now(),
  environment?: NodeJS.ProcessEnv,
): Promise<void> {
  if (!sessionKey) return;
  const filePath = dedupeFilePath(dataDir, sessionKey, environment);
  if (filePath === null) return;
  const existing = await readSessionShard(filePath, now);
  const mergedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of existing?.seenMemoryIds ?? []) {
    if (typeof id === "string" && id && !seen.has(id)) {
      seen.add(id);
      mergedIds.push(id);
    }
  }
  for (const id of update.injectedMemoryIds ?? []) {
    if (typeof id === "string" && id && !seen.has(id)) {
      seen.add(id);
      mergedIds.push(id);
    }
  }
  const boundedIds = mergedIds.slice(-SESSION_SEEN_IDS_CAP);
  const nextTurnHash =
    update.turnToken !== undefined
      ? sha256Hex(update.turnToken)
      : existing?.turnHash;
  const nextTurnAt = update.turnToken !== undefined ? now : existing?.turnAt;
  const nextTurnTtl =
    update.turnToken !== undefined
      ? Math.min(
          Math.max(1, update.turnTtlMs ?? TURN_DEDUPE_TTL_MS),
          DEDUPE_TTL_MS,
        )
      : existing?.turnTtl;
  const nextProfileHash =
    update.profileHash !== undefined
      ? update.profileHash ?? undefined
      : existing?.profileHash;

  const doc: SessionRecallShardDocument = {
    version: 2,
    ...(nextTurnHash ? { turnHash: nextTurnHash } : {}),
    ...(nextTurnAt !== undefined ? { turnAt: nextTurnAt } : {}),
    ...(nextTurnTtl !== undefined ? { turnTtl: nextTurnTtl } : {}),
    ...(nextProfileHash ? { profileHash: nextProfileHash } : {}),
    seenMemoryIds: boundedIds,
    updatedAt: now,
  };
  await writeSessionShard(filePath, sessionKey, doc, now);
}

export async function hasRecentAutoRecall(
  dataDir: string | undefined,
  conversationId: string,
  promptToken: string,
  now: number = Date.now(),
  environment?: NodeJS.ProcessEnv,
): Promise<boolean> {
  const state = await readSessionRecallState(
    dataDir,
    conversationId,
    now,
    environment,
  );
  return state.turnValid && state.turnHash === sha256Hex(promptToken);
}

/** Forget the active turn lock when the turn ends while keeping session-level
 *  seen memory IDs and profile hash intact across turns. */
export async function clearAutoRecallDedupe(
  dataDir: string | undefined,
  conversationId: string,
  environment?: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (!conversationId) return false;
  const filePath = dedupeFilePath(dataDir, conversationId, environment);
  if (filePath === null) return false;
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) return false;
    const now = Date.now();
    const existing = await readSessionShard(filePath, now);
    if (
      existing &&
      (existing.seenMemoryIds.length > 0 || existing.profileHash)
    ) {
      await writeSessionShard(
        filePath,
        conversationId,
        {
          version: 2,
          ...(existing.profileHash ? { profileHash: existing.profileHash } : {}),
          seenMemoryIds: existing.seenMemoryIds,
          updatedAt: now,
        },
        now,
      );
      return true;
    }
    await unlink(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function recordAutoRecallDedupe(
  dataDir: string | undefined,
  conversationId: string,
  promptToken: string,
  now: number = Date.now(),
  environment?: NodeJS.ProcessEnv,
  ttlMs: number = TURN_DEDUPE_TTL_MS,
): Promise<void> {
  await recordSessionRecallInjection(
    dataDir,
    conversationId,
    { turnToken: promptToken, turnTtlMs: ttlMs },
    now,
    environment,
  );
}

async function writeSessionShard(
  filePath: string,
  sessionKey: string,
  doc: SessionRecallShardDocument,
  now: number,
): Promise<void> {
  const shardDir = path.dirname(filePath);
  let tempPath: string | null = null;
  try {
    await mkdir(shardDir, { recursive: true, mode: 0o700 });
    const dirInfo = await lstat(shardDir);
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return;
    await chmod(shardDir, 0o700).catch(() => {});

    try {
      const targetInfo = await lstat(filePath);
      if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }

    const payload = `${JSON.stringify(doc)}\n`;
    tempPath = path.join(
      shardDir,
      `.${sha256Hex(sessionKey)}.${process.pid}.${randomUUID()}.tmp`,
    );
    await writeFile(tempPath, payload, { mode: 0o600, flag: "wx" });
    await chmod(tempPath, 0o600).catch(() => {});
    if (Number.isFinite(now) && now > 0) {
      const seconds = now / 1000;
      await utimes(tempPath, seconds, seconds).catch(() => {});
    }
    await renameWithRetry(tempPath, filePath);
    tempPath = null;

    await pruneShardDirectory(shardDir, now);
  } catch {
    // Dedupe persistence must never block or fail a hook invocation.
  } finally {
    if (tempPath !== null) {
      await unlink(tempPath).catch(() => {});
    }
  }
}

async function readSessionShard(
  filePath: string,
  now: number,
): Promise<SessionRecallShardDocument | null> {
  let handle: FileHandle | null = null;
  try {
    const flags =
      constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0);
    handle = await open(filePath, flags);
    const info = await handle.stat();
    if (!info.isFile() || info.size > DEDUPE_MAX_BYTES) {
      return null;
    }
    const raw = await handle.readFile("utf8");
    if (Buffer.byteLength(raw, "utf8") > DEDUPE_MAX_BYTES) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const version = (parsed as { version?: unknown }).version;
    if (version === 1) {
      const doc = parsed as Partial<LegacyDedupeShardDocument>;
      const ttl =
        typeof doc.ttl === "number" && Number.isFinite(doc.ttl) && doc.ttl > 0
          ? Math.min(doc.ttl, DEDUPE_TTL_MS)
          : DEDUPE_TTL_MS;
      if (
        typeof doc.hash !== "string" ||
        !SHA256_HEX.test(doc.hash) ||
        typeof doc.at !== "number" ||
        !Number.isFinite(doc.at) ||
        now - doc.at > ttl
      ) {
        return null;
      }
      return {
        version: 2,
        turnHash: doc.hash,
        turnAt: doc.at,
        turnTtl: ttl,
        seenMemoryIds: [],
        updatedAt: doc.at,
      };
    }
    if (version !== 2) return null;
    const doc = parsed as Partial<SessionRecallShardDocument>;
    if (
      typeof doc.updatedAt !== "number" ||
      !Number.isFinite(doc.updatedAt) ||
      now - doc.updatedAt > DEDUPE_TTL_MS
    ) {
      return null;
    }
    const seenMemoryIds = Array.isArray(doc.seenMemoryIds)
      ? doc.seenMemoryIds.filter((id): id is string => typeof id === "string" && id !== "")
      : [];
    return {
      version: 2,
      ...(typeof doc.turnHash === "string" ? { turnHash: doc.turnHash } : {}),
      ...(typeof doc.turnAt === "number" ? { turnAt: doc.turnAt } : {}),
      ...(typeof doc.turnTtl === "number" ? { turnTtl: doc.turnTtl } : {}),
      ...(typeof doc.profileHash === "string" ? { profileHash: doc.profileHash } : {}),
      seenMemoryIds: seenMemoryIds.slice(-SESSION_SEEN_IDS_CAP),
      updatedAt: doc.updatedAt,
    };
  } catch {
    // Missing, symlinked, FIFO, corrupt JSON, or unreadable -> fail open.
    return null;
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => {});
    }
  }
}

async function pruneShardDirectory(
  shardDir: string,
  now: number,
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(shardDir);
  } catch {
    return;
  }
  const shardNames = names.filter((name) => SHARD_FILE.test(name));
  if (shardNames.length <= DEDUPE_MAX_ENTRIES) return;

  const kept: Array<{ filePath: string; mtimeMs: number }> = [];
  for (const name of shardNames) {
    const candidate = path.join(shardDir, name);
    try {
      const info = await lstat(candidate);
      if (info.isSymbolicLink() || !info.isFile()) continue;
      if (now - info.mtimeMs > DEDUPE_TTL_MS) {
        await unlink(candidate).catch(() => {});
        continue;
      }
      kept.push({ filePath: candidate, mtimeMs: info.mtimeMs });
    } catch {
      // Concurrent removal is harmless.
    }
  }
  if (kept.length <= DEDUPE_MAX_ENTRIES) return;
  kept.sort((left, right) => left.mtimeMs - right.mtimeMs);
  const excess = kept.length - DEDUPE_MAX_ENTRIES;
  for (let index = 0; index < excess; index += 1) {
    const entry = kept[index];
    if (entry) {
      await unlink(entry.filePath).catch(() => {});
    }
  }
}
