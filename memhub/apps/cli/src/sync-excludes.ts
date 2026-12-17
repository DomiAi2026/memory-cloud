import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCT } from "./version.js";

const SYNC_EXCLUDES_FILENAME = "sync-excludes.json";
const MAX_EXCLUDES_FILE_BYTES = 1_048_576;

const EXCLUDE_NOTES = [
  "该目录及其全部子目录已禁用后台扫描、实时同步与自动召回。",
  "此前已同步到云端的历史记忆不会自动删除。",
  "在保密目录内对话时，请勿手动要求 AI 主动调用云端写入或查询工具。",
];

const ERROR_MESSAGES: Record<string, string> = {
  excluded_directory_cannot_be_home: "不能排除用户主目录，请选择具体的项目或工作目录。",
  excluded_directory_cannot_be_root: "不能排除系统根目录，请选择具体的项目或工作目录。",
  excluded_directory_invalid: "目录路径无效，请提供有效的本地目录路径。",
};

export interface SyncExcludeOptions {
  dataDir?: string;
  home?: string;
  environment?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  cwd?: string;
}

function isWindowsPathLike(value: string): boolean {
  return /^[A-Za-z]:[/\\]/.test(value) || value.startsWith("\\\\");
}

function resolveHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome: string = os.homedir(),
): string {
  const configured = env.HOME?.trim() || env.USERPROFILE?.trim();
  return configured || fallbackHome;
}

export function resolveSyncExcludesFile(
  options: Pick<SyncExcludeOptions, "dataDir" | "home" | "environment"> = {},
): string {
  const env = options.environment ?? process.env;
  if (options.dataDir?.trim()) {
    return path.join(options.dataDir.trim(), SYNC_EXCLUDES_FILENAME);
  }
  const explicit =
    env.ONE_MEMORY_DATA_DIR?.trim() || env.MEMCLOUD_DATA_DIR?.trim();
  if (explicit) {
    return path.join(explicit, SYNC_EXCLUDES_FILENAME);
  }
  const home = resolveHomeDir(env, options.home);
  const preferred = path.join(home, ".memcloud-data");
  const legacy = path.join(home, ".one-memory");
  const baseDir =
    existsSync(preferred) || !existsSync(legacy) ? preferred : legacy;
  return path.join(baseDir, SYNC_EXCLUDES_FILENAME);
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
  const unwrapped = unwrapFileUri(raw);
  if (!unwrapped) return null;
  const isWin =
    isWindowsPathLike(unwrapped) ||
    (platform === "win32" && /^[A-Za-z]:/.test(unwrapped));
  if (isWin) {
    let cleaned = unwrapped.replace(/^\\\\\?\\/, "").replace(/\//g, "\\");
    let target = isWindowsPathLike(cleaned)
      ? path.win32.normalize(cleaned)
      : path.win32.resolve(cwd ?? "C:\\", cleaned);
    if (
      target.length >= 2 &&
      target[1] === ":" &&
      /[a-z]/.test(target[0])
    ) {
      target = `${target[0].toUpperCase()}${target.slice(1)}`;
    }
    if (/^[A-Za-z]:\\?$/.test(target)) {
      return { normalized: `${target[0].toUpperCase()}:\\`, isWindows: true };
    }
    return { normalized: target.replace(/[\\/]+$/, ""), isWindows: true };
  }
  if (!path.posix.isAbsolute(unwrapped) && !cwd) return null;
  const abs = path.posix.isAbsolute(unwrapped)
    ? unwrapped
    : path.posix.resolve(cwd ?? "/", unwrapped);
  const norm = path.posix.normalize(abs);
  return {
    normalized: norm.length > 1 ? norm.replace(/\/+$/, "") || "/" : norm,
    isWindows: false,
  };
}

function safeRealpath(
  target: string,
  isWindows: boolean,
  platform: NodeJS.Platform,
): string | null {
  try {
    const resolved = realpathSync(target);
    const norm = normalizeSinglePath(resolved, platform);
    if (!norm || norm.isWindows !== isWindows) return null;
    return norm.normalized;
  } catch {
    return null;
  }
}

function compareKey(
  normalized: string,
  isWindows: boolean,
  platform: NodeJS.Platform,
): string {
  return isWindows || platform === "darwin" || platform === "win32"
    ? normalized.toLowerCase()
    : normalized;
}

function isFilesystemRoot(normalized: string, isWindows: boolean): boolean {
  if (isWindows) {
    return (
      /^[A-Za-z]:\\?$/.test(normalized) ||
      /^\\\\[^\\]+\\[^\\]+\\?$/.test(normalized)
    );
  }
  return normalized === "/";
}

function collectHomeKeys(options: SyncExcludeOptions): Set<string> {
  const platform = options.platform ?? process.platform;
  const env = options.environment ?? process.env;
  const keys = new Set<string>();
  const rawHomes = [
    options.home,
    env.HOME,
    env.USERPROFILE,
    os.homedir(),
  ].filter((v): v is string => typeof v === "string" && v.trim() !== "");
  for (const h of rawHomes) {
    const norm = normalizeSinglePath(h, platform);
    if (!norm) continue;
    keys.add(compareKey(norm.normalized, norm.isWindows, platform));
    const rp = safeRealpath(norm.normalized, norm.isWindows, platform);
    if (rp) {
      keys.add(compareKey(rp, norm.isWindows, platform));
    }
  }
  return keys;
}

interface StoredEntry {
  raw: string;
  logicalKey: string;
  realpathKey: string | null;
}

function readStoredDirectories(
  configPath: string,
  platform: NodeJS.Platform,
): StoredEntry[] {
  try {
    const lst = lstatSync(configPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return [];
    const st = statSync(configPath);
    if (st.size > MAX_EXCLUDES_FILE_BYTES) return [];
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      (parsed as { version?: unknown }).version !== 1 ||
      !Array.isArray((parsed as { directories?: unknown }).directories)
    ) {
      return [];
    }
    const result: StoredEntry[] = [];
    for (const item of (parsed as { directories: unknown[] }).directories) {
      if (typeof item !== "string") continue;
      const norm = normalizeSinglePath(item, platform);
      if (!norm || isFilesystemRoot(norm.normalized, norm.isWindows)) continue;
      const logicalKey = compareKey(norm.normalized, norm.isWindows, platform);
      const rp = safeRealpath(norm.normalized, norm.isWindows, platform);
      const realpathKey =
        rp && !isFilesystemRoot(rp, norm.isWindows)
          ? compareKey(rp, norm.isWindows, platform)
          : null;
      result.push({ raw: norm.normalized, logicalKey, realpathKey });
    }
    return result;
  } catch {
    return [];
  }
}

function writeExcludesAtomically(
  configPath: string,
  directories: string[],
): void {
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
  renameSync(tempPath, configPath);
}

export function listConfiguredExcludes(
  options: SyncExcludeOptions = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const configPath = resolveSyncExcludesFile(options);
  return readStoredDirectories(configPath, platform).map((e) => e.raw);
}

export function addConfiguredExclude(
  dirPath: string,
  options: SyncExcludeOptions = {},
): { added: boolean; path: string; directories: string[] } {
  const platform = options.platform ?? process.platform;
  const norm = normalizeSinglePath(
    dirPath,
    platform,
    options.cwd ?? process.cwd(),
  );
  if (!norm) throw new Error("excluded_directory_invalid");
  if (isFilesystemRoot(norm.normalized, norm.isWindows)) {
    throw new Error("excluded_directory_cannot_be_root");
  }
  const homeKeys = collectHomeKeys(options);
  const logicalKey = compareKey(norm.normalized, norm.isWindows, platform);
  const rp = safeRealpath(norm.normalized, norm.isWindows, platform);
  const realKey = rp ? compareKey(rp, norm.isWindows, platform) : null;
  if (
    homeKeys.has(logicalKey) ||
    (realKey !== null && homeKeys.has(realKey))
  ) {
    throw new Error("excluded_directory_cannot_be_home");
  }

  const configPath = resolveSyncExcludesFile(options);
  const existing = readStoredDirectories(configPath, platform);
  const exists = existing.some(
    (entry) =>
      entry.logicalKey === logicalKey ||
      (realKey !== null && entry.logicalKey === realKey) ||
      (entry.realpathKey !== null &&
        (entry.realpathKey === logicalKey ||
          (realKey !== null && entry.realpathKey === realKey))),
  );
  if (exists) {
    return {
      added: false,
      path: norm.normalized,
      directories: existing.map((e) => e.raw),
    };
  }
  const next = [...existing.map((e) => e.raw), norm.normalized];
  writeExcludesAtomically(configPath, next);
  return { added: true, path: norm.normalized, directories: next };
}

export function removeConfiguredExclude(
  dirPath: string,
  options: SyncExcludeOptions = {},
): { removed: boolean; path: string; directories: string[] } {
  const platform = options.platform ?? process.platform;
  const norm = normalizeSinglePath(
    dirPath,
    platform,
    options.cwd ?? process.cwd(),
  );
  if (!norm) throw new Error("excluded_directory_invalid");
  const logicalKey = compareKey(norm.normalized, norm.isWindows, platform);
  const rp = safeRealpath(norm.normalized, norm.isWindows, platform);
  const realKey = rp ? compareKey(rp, norm.isWindows, platform) : null;

  const configPath = resolveSyncExcludesFile(options);
  const existing = readStoredDirectories(configPath, platform);
  const remaining = existing.filter((entry) => {
    const matchLogical =
      entry.logicalKey === logicalKey ||
      (entry.realpathKey !== null && entry.realpathKey === logicalKey);
    const matchReal =
      realKey !== null &&
      (entry.logicalKey === realKey ||
        (entry.realpathKey !== null && entry.realpathKey === realKey));
    return !matchLogical && !matchReal;
  });
  const removed = remaining.length !== existing.length;
  const next = remaining.map((e) => e.raw);
  if (removed) {
    writeExcludesAtomically(configPath, next);
  }
  return { removed, path: norm.normalized, directories: next };
}

function exclusionOptions(
  environment: NodeJS.ProcessEnv,
  dataDir?: string,
): SyncExcludeOptions {
  return {
    environment,
    ...(dataDir ? { dataDir } : {}),
    cwd: process.cwd(),
    home: os.homedir(),
  };
}

function emitError(
  asJson: boolean,
  action: "exclude" | "unexclude",
  error: unknown,
): number {
  const code =
    error instanceof Error && error.message in ERROR_MESSAGES
      ? error.message
      : "excluded_directory_invalid";
  const message = ERROR_MESSAGES[code] ?? "操作失败：无效的目录路径。";
  if (asJson) {
    process.stdout.write(
      `${JSON.stringify({
        schema_version: 1,
        product: PRODUCT,
        command: `sync ${action}`,
        state: "rejected",
        code,
        message,
      })}\n`,
    );
  } else {
    process.stderr.write(`${message}\n`);
  }
  return 1;
}

export async function runSyncExcludeCommand(
  directory: string,
  options: { asJson: boolean; environment: NodeJS.ProcessEnv; dataDir?: string },
): Promise<number> {
  const exclusionOpts = exclusionOptions(options.environment, options.dataDir);
  try {
    const result = addConfiguredExclude(directory, exclusionOpts);
    const configPath = resolveSyncExcludesFile(exclusionOpts);
    if (options.asJson) {
      process.stdout.write(
        `${JSON.stringify({
          schema_version: 1,
          product: PRODUCT,
          state: "ok",
          action: "exclude",
          added: result.added,
          path: result.path,
          directories: result.directories,
          config_path: configPath,
          notes: EXCLUDE_NOTES,
        })}\n`,
      );
      return 0;
    }
    const headline = result.added
      ? `已添加保密排除目录：${result.path}`
      : `目录已在保密排除清单中：${result.path}`;
    process.stdout.write(
      [
        headline,
        `配置文件：${configPath}`,
        "说明：",
        `  • ${EXCLUDE_NOTES[0]}`,
        `  • ${EXCLUDE_NOTES[1]}`,
        `  • ${EXCLUDE_NOTES[2]}`,
        "  • 也可直接在项目根目录放置空文件 .memcloudignore（无需重启即可生效）。",
        "",
      ].join("\n"),
    );
    return 0;
  } catch (error) {
    return emitError(options.asJson, "exclude", error);
  }
}

export async function runSyncExcludesListCommand(options: {
  asJson: boolean;
  environment: NodeJS.ProcessEnv;
  dataDir?: string;
}): Promise<number> {
  const exclusionOpts = exclusionOptions(options.environment, options.dataDir);
  const directories = listConfiguredExcludes(exclusionOpts);
  const configPath = resolveSyncExcludesFile(exclusionOpts);
  if (options.asJson) {
    process.stdout.write(
      `${JSON.stringify({
        schema_version: 1,
        product: PRODUCT,
        state: "ok",
        action: "excludes",
        directories,
        config_path: configPath,
        memcloudignore_filename: ".memcloudignore",
      })}\n`,
    );
    return 0;
  }
  if (directories.length === 0) {
    process.stdout.write(
      [
        "当前未配置全局保密排除目录。",
        `配置文件：${configPath}`,
        "提示：也可在任意项目根目录放置空文件 .memcloudignore 排除该目录及其子目录。",
        "",
      ].join("\n"),
    );
    return 0;
  }
  process.stdout.write(
    [
      `已排除目录清单（共 ${directories.length} 个）：`,
      ...directories.map((dir) => `  • ${dir}`),
      `配置文件：${configPath}`,
      "提示：此外，包含 .memcloudignore 空文件的项目目录及子目录也会被自动排除。",
      "",
    ].join("\n"),
  );
  return 0;
}

export async function runSyncUnexcludeCommand(
  directory: string,
  options: { asJson: boolean; environment: NodeJS.ProcessEnv; dataDir?: string },
): Promise<number> {
  const exclusionOpts = exclusionOptions(options.environment, options.dataDir);
  try {
    const result = removeConfiguredExclude(directory, exclusionOpts);
    const configPath = resolveSyncExcludesFile(exclusionOpts);
    if (options.asJson) {
      process.stdout.write(
        `${JSON.stringify({
          schema_version: 1,
          product: PRODUCT,
          state: "ok",
          action: "unexclude",
          removed: result.removed,
          path: result.path,
          directories: result.directories,
          config_path: configPath,
        })}\n`,
      );
      return 0;
    }
    const headline = result.removed
      ? `已取消排除目录：${result.path}`
      : `该目录不在排除清单中：${result.path}`;
    process.stdout.write(
      [
        headline,
        `配置文件：${configPath}`,
        "提示：若目录或上级目录中仍存在 .memcloudignore 文件，则该目录仍会被继续排除。",
        "",
      ].join("\n"),
    );
    return 0;
  } catch (error) {
    return emitError(options.asJson, "unexclude", error);
  }
}
