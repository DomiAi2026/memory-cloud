import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir as resolveDefaultDataDir } from "./cloud-config.js";
import {
  isWindowsPathLike,
  pathPlatformFor,
  renameWithRetry,
  resolveHomeDir,
} from "./private-fs.js";

export const SYNC_EXCLUDES_FILENAME = "sync-excludes.json";
export const MEMCLOUDIGNORE_FILENAME = ".memcloudignore";
const MAX_EXCLUDES_FILE_BYTES = 1_048_576;
const MAX_MEMCLOUDIGNORE_LEVELS = 32;

export interface PathExclusionOptions {
  dataDir?: string;
  home?: string;
  environment?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  cwd?: string;
}

interface NormalizedPathInfo {
  logical: string;
  realpath: string | null;
  isWindows: boolean;
}

interface ExcludedEntry {
  raw: string;
  logicalKey: string;
  realpathKey: string | null;
  isWindows: boolean;
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  entries: ExcludedEntry[];
}

const excludesCache = new Map<string, CacheEntry>();

export function clearExclusionsCache(): void {
  excludesCache.clear();
}

export function resolveSyncExcludesPath(
  options: Pick<PathExclusionOptions, "dataDir" | "home" | "environment"> = {},
): string {
  const env = options.environment ?? process.env;
  if (options.dataDir?.trim()) {
    return path.join(options.dataDir.trim(), SYNC_EXCLUDES_FILENAME);
  }
  const base = resolveDefaultDataDir(env, options.home);
  return path.join(base, SYNC_EXCLUDES_FILENAME);
}

function unwrapFileUri(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\0\r\n\x7f]/.test(trimmed)) return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.protocol !== "file:" ||
        (parsed.hostname !== "" &&
          parsed.hostname.toLowerCase() !== "localhost") ||
        parsed.search !== "" ||
        parsed.hash !== ""
      ) {
        return null;
      }
      return fileURLToPath(parsed);
    } catch {
      return null;
    }
  }
  return trimmed;
}

function normalizeSinglePath(
  raw: string,
  platform: NodeJS.Platform,
  cwd?: string,
): { normalized: string; isWindows: boolean } | null {
  if (!raw || /[\0\r\n\x7f]/.test(raw)) return null;
  let candidate = raw.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  const isWin =
    pathPlatformFor(platform, candidate) === "win32" ||
    isWindowsPathLike(candidate);
  if (isWin) {
    const slashFixed = candidate.replaceAll("/", "\\");
    if (
      !isWindowsPathLike(slashFixed) &&
      cwd &&
      isWindowsPathLike(cwd)
    ) {
      candidate = path.win32.resolve(cwd, slashFixed);
    } else {
      candidate = slashFixed;
    }
    if (!isWindowsPathLike(candidate)) return null;
    const parts = candidate.split(/[\\/]+/);
    if (parts.includes("..")) return null;
    let normalized = path.win32.normalize(candidate);
    if (
      normalized.length >= 2 &&
      normalized[1] === ":" &&
      /[a-z]/.test(normalized[0])
    ) {
      normalized = `${normalized[0].toUpperCase()}${normalized.slice(1)}`;
    }
    if (/^[A-Za-z]:\\$/.test(normalized)) {
      return { normalized, isWindows: true };
    }
    return {
      normalized: normalized.replace(/[\\/]+$/, "") || normalized,
      isWindows: true,
    };
  }
  if (!candidate.startsWith("/")) {
    if (!cwd || !cwd.startsWith("/")) return null;
    candidate = path.posix.resolve(cwd, candidate);
  }
  if (candidate.startsWith("//")) return null;
  if (candidate.split("/").includes("..")) return null;
  const normalized = path.posix.normalize(candidate);
  return {
    normalized:
      normalized.length > 1 ? normalized.replace(/\/+$/, "") || "/" : normalized,
    isWindows: false,
  };
}

function safeRealpath(
  logical: string,
  isWindows: boolean,
  platform: NodeJS.Platform,
): string | null {
  const pathMod = isWindows ? path.win32 : path.posix;
  let probe = logical;
  const suffix: string[] = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      const resolved = realpathSync(probe);
      const rejoined =
        suffix.length > 0
          ? pathMod.join(resolved, ...suffix.reverse())
          : resolved;
      const norm = normalizeSinglePath(rejoined, platform);
      if (!norm) return null;
      if (norm.isWindows !== isWindows && platform !== "win32") return null;
      return norm.normalized;
    } catch {
      const parent = pathMod.dirname(probe);
      if (!parent || parent === probe) return null;
      suffix.push(pathMod.basename(probe));
      probe = parent;
    }
  }
  return null;
}

function normalizePathVariants(
  rawPath: string,
  platform: NodeJS.Platform,
  cwd?: string,
): NormalizedPathInfo | null {
  const unwrapped = unwrapFileUri(rawPath);
  if (!unwrapped) return null;
  const norm = normalizeSinglePath(unwrapped, platform, cwd);
  if (!norm) return null;
  return {
    logical: norm.normalized,
    realpath: safeRealpath(norm.normalized, norm.isWindows, platform),
    isWindows: norm.isWindows,
  };
}

function compareKey(
  normalized: string,
  isWindows: boolean,
  platform: NodeJS.Platform,
): string {
  if (isWindows || platform === "darwin" || platform === "win32") {
    return normalized.toLowerCase();
  }
  return normalized;
}

function isFilesystemRoot(normalized: string, isWindows: boolean): boolean {
  if (isWindows) {
    return (
      /^[A-Za-z]:\\?$/.test(normalized) ||
      (/^\\\\[^\\]+\\[^\\]+\\?$/.test(normalized))
    );
  }
  return normalized === "/";
}

function isSameOrDescendant(
  candidateKey: string,
  excludedKey: string,
  isWindows: boolean,
): boolean {
  const sep = isWindows ? "\\" : "/";
  if (isFilesystemRoot(excludedKey, isWindows)) return false;
  if (candidateKey === excludedKey) return true;
  return candidateKey.startsWith(`${excludedKey}${sep}`);
}

function collectHomeKeys(options: PathExclusionOptions): Set<string> {
  const env = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const rawHome = options.home ?? resolveHomeDir(env, platform) ?? os.homedir();
  const keys = new Set<string>();
  const norm = normalizePathVariants(rawHome, platform);
  if (norm) {
    keys.add(compareKey(norm.logical, norm.isWindows, platform));
    if (norm.realpath) {
      keys.add(compareKey(norm.realpath, norm.isWindows, platform));
    }
  }
  return keys;
}

function buildExcludedEntry(
  rawDir: string,
  platform: NodeJS.Platform,
): ExcludedEntry | null {
  const norm = normalizePathVariants(rawDir, platform);
  if (!norm) return null;
  if (isFilesystemRoot(norm.logical, norm.isWindows)) return null;
  const logicalKey = compareKey(norm.logical, norm.isWindows, platform);
  const realpathKey =
    norm.realpath && !isFilesystemRoot(norm.realpath, norm.isWindows)
      ? compareKey(norm.realpath, norm.isWindows, platform)
      : null;
  return {
    raw: norm.logical,
    logicalKey,
    realpathKey,
    isWindows: norm.isWindows,
  };
}

function loadConfiguredExclusions(
  configPath: string,
  platform: NodeJS.Platform,
): ExcludedEntry[] {
  let st;
  try {
    const lst = lstatSync(configPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return [];
    st = statSync(configPath);
  } catch {
    excludesCache.delete(configPath);
    return [];
  }
  if (st.size > MAX_EXCLUDES_FILE_BYTES) return [];
  const cacheKey = `${platform}\0${configPath}`;
  const cached = excludesCache.get(cacheKey);
  if (
    cached &&
    cached.mtimeMs === st.mtimeMs &&
    cached.size === st.size
  ) {
    return cached.entries;
  }

  let entries: ExcludedEntry[] = [];
  try {
    const raw = readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as { version?: unknown }).version === 1 &&
      Array.isArray((parsed as { directories?: unknown }).directories)
    ) {
      for (const item of (parsed as { directories: unknown[] }).directories) {
        if (typeof item !== "string") continue;
        const entry = buildExcludedEntry(item, platform);
        if (entry) entries.push(entry);
      }
    }
  } catch {
    entries = [];
  }

  excludesCache.set(cacheKey, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    entries,
  });
  return entries;
}

function walkUpwardForIgnore(
  start: string,
  isWindows: boolean,
  platform: NodeJS.Platform,
  homeKeys: Set<string>,
): boolean {
  const pathMod = isWindows ? path.win32 : path.posix;
  let current = start;
  for (let level = 0; level < MAX_MEMCLOUDIGNORE_LEVELS; level += 1) {
    if (isFilesystemRoot(current, isWindows)) break;
    if (homeKeys.has(compareKey(current, isWindows, platform))) break;
    const marker = pathMod.join(current, MEMCLOUDIGNORE_FILENAME);
    try {
      // Existence check ONLY; never open or read .memcloudignore contents.
      if (existsSync(marker)) return true;
    } catch {
      // Ignore permission/stat errors during upward walk.
    }
    const parent = pathMod.dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return false;
}

export function isPathExcluded(
  candidate: string | undefined | null,
  options: PathExclusionOptions = {},
): boolean {
  if (typeof candidate !== "string" || !candidate.trim()) return false;
  const platform = options.platform ?? process.platform;
  const norm = normalizePathVariants(candidate, platform, options.cwd);
  if (!norm) return false;

  const homeKeys = collectHomeKeys(options);
  const configPath = resolveSyncExcludesPath(options);
  const entries = loadConfiguredExclusions(configPath, platform);
  if (entries.length > 0) {
    const candidateKeys = [compareKey(norm.logical, norm.isWindows, platform)];
    if (norm.realpath) {
      const realKey = compareKey(norm.realpath, norm.isWindows, platform);
      if (!candidateKeys.includes(realKey)) candidateKeys.push(realKey);
    }
    for (const entry of entries) {
      if (
        homeKeys.has(entry.logicalKey) ||
        (entry.realpathKey !== null && homeKeys.has(entry.realpathKey))
      ) {
        continue;
      }
      const exclKeys = [entry.logicalKey];
      if (entry.realpathKey && entry.realpathKey !== entry.logicalKey) {
        exclKeys.push(entry.realpathKey);
      }
      for (const cKey of candidateKeys) {
        for (const eKey of exclKeys) {
          if (isSameOrDescendant(cKey, eKey, norm.isWindows || entry.isWindows)) {
            return true;
          }
        }
      }
    }
  }

  if (walkUpwardForIgnore(norm.logical, norm.isWindows, platform, homeKeys)) {
    return true;
  }
  if (
    norm.realpath &&
    norm.realpath !== norm.logical &&
    walkUpwardForIgnore(norm.realpath, norm.isWindows, platform, homeKeys)
  ) {
    return true;
  }
  return false;
}

export function isAnyPathExcluded(
  paths: Iterable<unknown>,
  options: PathExclusionOptions = {},
): boolean {
  for (const item of paths) {
    if (typeof item === "string" && isPathExcluded(item, options)) {
      return true;
    }
  }
  return false;
}

function readRawDirectoryList(
  configPath: string,
  platform: NodeJS.Platform,
): string[] {
  return loadConfiguredExclusions(configPath, platform).map((e) => e.raw);
}

async function writeExcludesAtomically(
  configPath: string,
  directories: string[],
  platform: NodeJS.Platform,
): Promise<void> {
  const dir = path.dirname(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    dir,
    `.${SYNC_EXCLUDES_FILENAME}.${randomUUID()}.tmp`,
  );
  const payload = `${JSON.stringify({ version: 1, directories }, null, 2)}\n`;
  writeFileSync(tempPath, payload, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  await renameWithRetry(tempPath, configPath, { platform });
  clearExclusionsCache();
}

export function listExcludedDirectories(
  options: PathExclusionOptions = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const configPath = resolveSyncExcludesPath(options);
  return readRawDirectoryList(configPath, platform);
}

export async function addExcludedDirectory(
  dirPath: string,
  options: PathExclusionOptions = {},
): Promise<{ added: boolean; path: string; directories: string[] }> {
  const platform = options.platform ?? process.platform;
  const norm = normalizePathVariants(
    dirPath,
    platform,
    options.cwd ?? process.cwd(),
  );
  if (!norm) {
    throw new Error("excluded_directory_invalid");
  }
  if (isFilesystemRoot(norm.logical, norm.isWindows)) {
    throw new Error("excluded_directory_cannot_be_root");
  }
  const homeKeys = collectHomeKeys(options);
  const logicalKey = compareKey(norm.logical, norm.isWindows, platform);
  const realKey = norm.realpath
    ? compareKey(norm.realpath, norm.isWindows, platform)
    : null;
  if (homeKeys.has(logicalKey) || (realKey !== null && homeKeys.has(realKey))) {
    throw new Error("excluded_directory_cannot_be_home");
  }

  const configPath = resolveSyncExcludesPath(options);
  const existing = loadConfiguredExclusions(configPath, platform);
  const alreadyExists = existing.some(
    (entry) =>
      entry.logicalKey === logicalKey ||
      (realKey !== null && entry.logicalKey === realKey) ||
      (entry.realpathKey !== null &&
        (entry.realpathKey === logicalKey ||
          (realKey !== null && entry.realpathKey === realKey))),
  );
  if (alreadyExists) {
    return {
      added: false,
      path: norm.logical,
      directories: existing.map((e) => e.raw),
    };
  }
  const next = [...existing.map((e) => e.raw), norm.logical];
  await writeExcludesAtomically(configPath, next, platform);
  return { added: true, path: norm.logical, directories: next };
}

export async function removeExcludedDirectory(
  dirPath: string,
  options: PathExclusionOptions = {},
): Promise<{ removed: boolean; path: string; directories: string[] }> {
  const platform = options.platform ?? process.platform;
  const norm = normalizePathVariants(
    dirPath,
    platform,
    options.cwd ?? process.cwd(),
  );
  if (!norm) {
    throw new Error("excluded_directory_invalid");
  }
  const logicalKey = compareKey(norm.logical, norm.isWindows, platform);
  const realKey = norm.realpath
    ? compareKey(norm.realpath, norm.isWindows, platform)
    : null;

  const configPath = resolveSyncExcludesPath(options);
  const existing = loadConfiguredExclusions(configPath, platform);
  const remaining = existing.filter((entry) => {
    const matchesLogical =
      entry.logicalKey === logicalKey ||
      (entry.realpathKey !== null && entry.realpathKey === logicalKey);
    const matchesReal =
      realKey !== null &&
      (entry.logicalKey === realKey ||
        (entry.realpathKey !== null && entry.realpathKey === realKey));
    return !matchesLogical && !matchesReal;
  });
  const removed = remaining.length !== existing.length;
  const next = remaining.map((e) => e.raw);
  if (removed) {
    await writeExcludesAtomically(configPath, next, platform);
  }
  return { removed, path: norm.logical, directories: next };
}
