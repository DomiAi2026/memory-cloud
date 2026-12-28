import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { type BigIntStats, constants, type Stats } from "node:fs";
import {
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const POSIX_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

export const POSIX_CREATE_FLAGS =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  (constants.O_NOFOLLOW ?? 0);

export const SYSTEM_SID = "S-1-5-18";
export const ADMINISTRATORS_SID = "S-1-5-32-544";

export type WindowsAclMode = "private" | "executable-dir";

export interface WindowsIdentity {
  accountName: string;
  sid: string;
  tokenOwnerSid?: string;
  isElevated?: boolean;
}

export interface WindowsCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type WindowsCommandRunner = (
  command: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
) => Promise<WindowsCommandResult>;

export interface PrivateNodeOptions {
  platform?: NodeJS.Platform;
  expectedType?: "directory" | "file";
  currentUid?: number;
  /** On POSIX, exact mode required (e.g. 0o700 or 0o600). Ignored if `forbiddenModeMask` is set. */
  expectedMode?: number;
  /** On POSIX, reject if `(mode & forbiddenModeMask) !== 0` (e.g. 0o077 or 0o022). */
  forbiddenModeMask?: number;
  /** Skip Windows DACL command verification (useful in cross-platform unit tests). */
  verifyWindowsAcl?: boolean;
  /** Windows ACL verification mode (`"private"` default, or `"executable-dir"`). */
  windowsAclMode?: WindowsAclMode;
  /** Allow inherited ACEs on Windows when every ACE belongs to `{userSid, S-1-5-18}`. */
  allowInheritedFromPrivateParent?: boolean;
  /** Also validate `.NET GetAccessControl().Owner` SID (setup/lifecycle checks). */
  verifyOwner?: boolean;
  /** Override Windows command runner for tests. */
  runWindowsCommand?: WindowsCommandRunner;
  /** Override resolved Windows identity for tests. */
  windowsIdentity?: WindowsIdentity;
}

export interface VerifyWindowsAclOptions {
  mode?: WindowsAclMode;
  allowInheritedFromPrivateParent?: boolean;
  verifyOwner?: boolean;
  runWindowsCommand?: WindowsCommandRunner;
  windowsIdentity?: WindowsIdentity;
}

export interface ParsedSddlAce {
  type: string;
  flags: readonly string[];
  inherited: boolean;
  deny: boolean;
  rights: string;
  sid: string;
  hasWriteRights: boolean;
}

export interface ParsedSddlAcl {
  daclPresent: boolean;
  daclProtected: boolean;
  noAccessControl: boolean;
  ownerSid: string | null;
  aces: ParsedSddlAce[];
}

export interface RenameWithRetryOptions {
  platform?: NodeJS.Platform;
  maxAttempts?: number;
  baseDelayMs?: number;
}

export interface RmWithRetryOptions {
  platform?: NodeJS.Platform;
  recursive?: boolean;
  force?: boolean;
  maxAttempts?: number;
  baseDelayMs?: number;
}

const WINDOWS_REPARSE_ATTRIBUTE_ERRNO = new Set(["ELOOP", "ENOTDIR"]);
const WINDOWS_RETRYABLE_ERRNO = new Set(["EPERM", "EBUSY"]);
const HIGH_INTEGRITY_SID = "S-1-16-12288";
const SYSTEM_INTEGRITY_SID = "S-1-16-16384";
const WRITE_MODIFY_ACCESS_MASK = 0x530d0156n;
const WRITE_SDDL_RIGHT_TOKENS = new Set([
  "GA",
  "GW",
  "FA",
  "FW",
  "SD",
  "WD",
  "WO",
  "CC",
  "DC",
  "WP",
  "SW",
  "DT",
  "CR",
]);
const SDDL_SID_ALIASES: Readonly<Record<string, string>> = {
  SY: SYSTEM_SID,
  BA: ADMINISTRATORS_SID,
  WD: "S-1-1-0",
  AU: "S-1-5-11",
  BU: "S-1-5-32-545",
  BG: "S-1-5-32-546",
  PU: "S-1-5-32-547",
  AO: "S-1-5-32-548",
  SO: "S-1-5-32-549",
  PO: "S-1-5-32-550",
  BO: "S-1-5-32-551",
  RE: "S-1-5-32-552",
  RU: "S-1-5-32-554",
  RD: "S-1-5-32-555",
  NO: "S-1-5-32-556",
  MU: "S-1-5-32-558",
  LU: "S-1-5-32-559",
  IS: "S-1-5-32-568",
  CY: "S-1-5-32-569",
  ER: "S-1-5-32-573",
  CD: "S-1-5-32-574",
  RA: "S-1-5-32-575",
  ES: "S-1-5-32-576",
  MS: "S-1-5-32-577",
  HA: "S-1-5-32-578",
  AA: "S-1-5-32-579",
  RM: "S-1-5-32-580",
  ED: "S-1-5-9",
  IU: "S-1-5-4",
  NU: "S-1-5-2",
  SU: "S-1-5-6",
  AN: "S-1-5-7",
  PS: "S-1-5-10",
  RC: "S-1-5-12",
  LS: "S-1-5-19",
  NS: "S-1-5-20",
  WR: "S-1-5-33",
  CO: "S-1-3-0",
  CG: "S-1-3-1",
  OW: "S-1-3-4",
  AC: "S-1-15-2-1",
};
const MAX_ACL_CACHE_ENTRIES = 4096;

let cachedWindowsUserIdentity: Promise<WindowsIdentity> | null = null;
let cachedWindowsElevation: Promise<boolean> | null = null;
let aclCacheByRunner = new WeakMap<
  WindowsCommandRunner,
  Map<string, Promise<void>>
>();

/** Clear in-process Windows identity and ACL verification memoization caches (for tests). */
export function clearWindowsAclVerificationCache(): void {
  cachedWindowsUserIdentity = null;
  cachedWindowsElevation = null;
  aclCacheByRunner = new WeakMap();
}

/** Resolve the user's home directory across POSIX and Windows environments. */
export function resolveHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const home = env.HOME?.trim();
  const userProfile = env.USERPROFILE?.trim();
  const homeDrive = env.HOMEDRIVE?.trim();
  const homePath = env.HOMEPATH?.trim();
  const effectiveWin32 =
    platform === "win32" ||
    (userProfile !== undefined && isWindowsPathLike(userProfile)) ||
    (home !== undefined && isWindowsPathLike(home));
  if (effectiveWin32) {
    // Prefer USERPROFILE over POSIX-style `/c/Users/...` HOME (Git Bash / MSYS2).
    if (home && isWindowsPathLike(home)) return home;
    if (userProfile) return userProfile;
    if (homeDrive && homePath) return `${homeDrive}${homePath}`;
    if (home) return home;
    return undefined;
  }
  if (home) return home;
  if (userProfile) return userProfile;
  if (homeDrive && homePath) return `${homeDrive}${homePath}`;
  return undefined;
}

/** Return true when `target` looks like a Windows drive or UNC path. */
export function isWindowsPathLike(target: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(target) || target.startsWith("\\\\");
}

/** Pick `win32` or `posix` path semantics from platform or sample paths. */
export function pathPlatformFor(
  platform: NodeJS.Platform = process.platform,
  ...samples: Array<string | undefined>
): NodeJS.Platform {
  if (platform === "win32") return "win32";
  return samples.some(
    (sample) => sample !== undefined && isWindowsPathLike(sample),
  )
    ? "win32"
    : platform;
}

/** Normalize a path for equality/containment comparisons (case-insensitive on win32). */
export function normalizePathForCompare(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const effective = pathPlatformFor(platform, target);
  const paths = effective === "win32" ? path.win32 : path.posix;
  const resolved = paths.resolve(target);
  return effective === "win32" ? resolved.toLowerCase() : resolved;
}

/** Return true when two paths refer to the same lexical location. */
export function sameNormalizedPath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const effective = pathPlatformFor(platform, left, right);
  return (
    normalizePathForCompare(left, effective) ===
    normalizePathForCompare(right, effective)
  );
}

/** Return true when `target` is `root` or strictly nested beneath `root`. */
export function isInsideRoot(
  root: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const effective = pathPlatformFor(platform, root, target);
  const paths = effective === "win32" ? path.win32 : path.posix;
  const normalizedRoot = normalizePathForCompare(root, effective);
  const normalizedTarget = normalizePathForCompare(target, effective);
  const relative = paths.relative(normalizedRoot, normalizedTarget);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${paths.sep}`) &&
      !paths.isAbsolute(relative))
  );
}

/** Strip trailing `.exe`/`.cmd`/`.bat`/`.com` on Windows command names. */
export function normalizeCommandBasename(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const effective = pathPlatformFor(platform, target);
  const paths = effective === "win32" ? path.win32 : path.posix;
  const base = paths.basename(target);
  return effective === "win32"
    ? base.replace(/\.(?:cmd|exe|bat|com)$/i, "").toLowerCase()
    : base;
}

/** Strip Windows `\\?\` / `\\?\UNC\` device namespace prefix from `readlink()` targets. */
export function normalizeReadlinkTarget(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const effective =
    platform === "win32" || target.startsWith("\\\\?\\") ? "win32" : platform;
  if (effective !== "win32") return target;
  if (/^\\\\\?\\UNC\\/i.test(target)) {
    return `\\\\${target.slice(8)}`;
  }
  if (target.startsWith("\\\\?\\")) {
    return target.slice(4);
  }
  return target;
}

/** Return true when `executable` names a standalone `node`/`node.exe` binary. */
export function isWindowsNodeExecutable(executable: string): boolean {
  return normalizeCommandBasename(executable, "win32") === "node";
}

/** Escape `%` -> `%%` for command lines evaluated inside `cmd.exe /d /s /c "..."`. */
export function escapeCmdPercent(value: string): string {
  return value.replaceAll("%", "%%");
}

/**
 * Format a Windows hook or CLI command safely for `cmd /c`-backed hosts and
 * Electron executables (`ELECTRON_RUN_AS_NODE=1`).
 */
export function wrapWindowsHookCommand(
  executable: string,
  args: readonly string[],
  options: { electronRunAsNode?: boolean } = {},
): string {
  const inner = [
    quoteWindowsArg(executable),
    ...args.map(quoteWindowsArg),
  ].join(" ");
  const needsElectron =
    options.electronRunAsNode ?? !isWindowsNodeExecutable(executable);
  if (needsElectron) {
    return `cmd /d /s /c "set ELECTRON_RUN_AS_NODE=1&& ${escapeCmdPercent(inner)}"`;
  }
  const hasSpacesOrMeta = [executable, ...args].some((part) =>
    /[\s"&|<>^()%!]/.test(part),
  );
  if (hasSpacesOrMeta) {
    return `cmd /d /s /c "${escapeCmdPercent(inner)}"`;
  }
  return inner;
}

/** Quote a single argument for Windows `CreateProcess` / `CommandLineToArgvW` without cmd metacharacters. */
export function quoteWindowsArg(value: string): string {
  if (value === "") return '""';
  if (!/[\s"&|<>^()%!\\]/.test(value)) return value;
  let result = '"';
  let backslashes = 0;
  for (const char of value) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    if (char === '"') {
      result += "\\".repeat(backslashes * 2 + 1);
      result += '"';
      backslashes = 0;
      continue;
    }
    if (backslashes > 0) {
      result += "\\".repeat(backslashes);
      backslashes = 0;
    }
    result += char;
  }
  if (backslashes > 0) {
    result += "\\".repeat(backslashes * 2);
  }
  result += '"';
  return result;
}

/** Check whether `info` is an owned, non-symlink private POSIX node. */
export function isPrivatePosixStat(
  info: Stats | BigIntStats,
  options: Pick<
    PrivateNodeOptions,
    "expectedType" | "currentUid" | "expectedMode" | "forbiddenModeMask"
  > = {},
): boolean {
  const expectedType = options.expectedType ?? "file";
  if (info.isSymbolicLink()) return false;
  if (expectedType === "directory") {
    if (!info.isDirectory()) return false;
  } else {
    if (!info.isFile() || Number(info.nlink) !== 1) return false;
  }
  const currentUid =
    options.currentUid ??
    (typeof process.getuid === "function" ? process.getuid() : undefined);
  if (currentUid !== undefined && Number(info.uid) !== currentUid) return false;
  const mode = Number(info.mode);
  if (options.forbiddenModeMask !== undefined) {
    return (mode & options.forbiddenModeMask) === 0;
  }
  const expectedMode =
    options.expectedMode ?? (expectedType === "directory" ? 0o700 : 0o600);
  return (mode & 0o7777) === expectedMode;
}

/**
 * Assert that `targetPath` exists, is not a symlink/reparse point, matches the
 * expected type, and is exclusively accessible by the current user (+ SYSTEM on win32).
 */
export async function assertPrivateNode(
  targetPath: string,
  options: PrivateNodeOptions = {},
): Promise<Stats> {
  const platform = options.platform ?? process.platform;
  const expectedType = options.expectedType ?? "file";
  let info: Stats;
  try {
    info = await lstat(targetPath);
  } catch (error) {
    if (hasErrnoCode(error, WINDOWS_REPARSE_ATTRIBUTE_ERRNO)) {
      throw new Error("fs_security_reparse_point");
    }
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw new Error("fs_security_reparse_point");
  }
  if (expectedType === "directory" && !info.isDirectory()) {
    throw new Error("fs_security_not_directory");
  }
  if (expectedType === "file" && (!info.isFile() || info.nlink !== 1)) {
    throw new Error("fs_security_not_regular_file");
  }
  if (platform === "win32") {
    if (options.verifyWindowsAcl !== false) {
      const mode: WindowsAclMode =
        options.windowsAclMode ??
        (options.forbiddenModeMask === 0o022 ? "executable-dir" : "private");
      await verifyWindowsPrivateAcl(
        targetPath,
        expectedType === "directory" ? "dir" : "file",
        {
          mode,
          allowInheritedFromPrivateParent:
            options.allowInheritedFromPrivateParent,
          verifyOwner: options.verifyOwner,
          runWindowsCommand: options.runWindowsCommand,
          windowsIdentity: options.windowsIdentity,
        },
      );
    }
    return info;
  }
  if (!isPrivatePosixStat(info, options)) {
    throw new Error("fs_security_permissions_unsafe");
  }
  return info;
}

/**
 * Bigint-identity variant of `assertPrivateNode` for 64-bit NTFS FileIDs (`dev`, `ino`).
 */
export async function assertPrivateNodeBigInt(
  targetPath: string,
  options: PrivateNodeOptions = {},
): Promise<BigIntStats> {
  const platform = options.platform ?? process.platform;
  const expectedType = options.expectedType ?? "file";
  let info: BigIntStats;
  try {
    info = await lstat(targetPath, { bigint: true });
  } catch (error) {
    if (hasErrnoCode(error, WINDOWS_REPARSE_ATTRIBUTE_ERRNO)) {
      throw new Error("fs_security_reparse_point");
    }
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw new Error("fs_security_reparse_point");
  }
  if (expectedType === "directory" && !info.isDirectory()) {
    throw new Error("fs_security_not_directory");
  }
  if (expectedType === "file" && (!info.isFile() || info.nlink !== 1n)) {
    throw new Error("fs_security_not_regular_file");
  }
  if (platform === "win32") {
    if (options.verifyWindowsAcl !== false) {
      const mode: WindowsAclMode =
        options.windowsAclMode ??
        (options.forbiddenModeMask === 0o022 ? "executable-dir" : "private");
      await verifyWindowsPrivateAcl(
        targetPath,
        expectedType === "directory" ? "dir" : "file",
        {
          mode,
          allowInheritedFromPrivateParent:
            options.allowInheritedFromPrivateParent,
          verifyOwner: options.verifyOwner,
          runWindowsCommand: options.runWindowsCommand,
          windowsIdentity: options.windowsIdentity,
        },
      );
    }
    return info;
  }
  if (!isPrivatePosixStat(info, options)) {
    throw new Error("fs_security_permissions_unsafe");
  }
  return info;
}

/** Create (if missing) and secure a private directory for the current user. */
export async function ensurePrivateDirectory(
  dirPath: string,
  options: Omit<PrivateNodeOptions, "expectedType"> = {},
): Promise<Stats> {
  const platform = options.platform ?? process.platform;
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  const info = await lstat(dirPath);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("fs_security_reparse_point");
  }
  if (platform === "win32") {
    await applyWindowsPrivateAcl(dirPath, "dir", options);
    return assertPrivateNode(dirPath, {
      ...options,
      expectedType: "directory",
    });
  }
  await chmod(dirPath, options.expectedMode ?? 0o700);
  return assertPrivateNode(dirPath, {
    ...options,
    expectedType: "directory",
  });
}

/** Secure an existing regular file for the current user (+ SYSTEM on win32). */
export async function ensurePrivateFile(
  filePath: string,
  options: Omit<PrivateNodeOptions, "expectedType"> = {},
): Promise<Stats> {
  const platform = options.platform ?? process.platform;
  const info = await lstat(filePath);
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
    throw new Error("fs_security_not_regular_file");
  }
  if (platform === "win32") {
    await applyWindowsPrivateAcl(filePath, "file", options);
    return assertPrivateNode(filePath, {
      ...options,
      expectedType: "file",
    });
  }
  await chmod(filePath, options.expectedMode ?? 0o600);
  return assertPrivateNode(filePath, {
    ...options,
    expectedType: "file",
  });
}

/** Flush directory metadata on POSIX; no-op on Windows where directory FDs cannot be fsynced. */
export async function syncDirectorySafe(
  dirPath: string,
  options: {
    platform?: NodeJS.Platform;
    expected?: Pick<Stats, "dev" | "ino"> | Pick<BigIntStats, "dev" | "ino">;
  } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return;
  const dirFlags =
    constants.O_RDONLY |
    (constants.O_DIRECTORY ?? 0) |
    (constants.O_NOFOLLOW ?? 0);
  const handle = await open(dirPath, dirFlags);
  try {
    if (options.expected !== undefined) {
      const current =
        typeof options.expected.dev === "bigint"
          ? await handle.stat({ bigint: true })
          : await handle.stat();
      if (
        current.dev !== options.expected.dev ||
        current.ino !== options.expected.ino
      ) {
        throw new Error("fs_security_directory_changed");
      }
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Rename a file or directory, retrying briefly on Windows EPERM/EBUSY lock contention. */
export async function renameWithRetry(
  source: string,
  target: string,
  options: RenameWithRetryOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const maxAttempts = platform === "win32" ? (options.maxAttempts ?? 6) : 1;
  const baseDelayMs = options.baseDelayMs ?? 25;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const code =
        error !== null && typeof error === "object" && "code" in error
          ? String((error as NodeJS.ErrnoException).code)
          : "";
      if (
        platform !== "win32" ||
        !WINDOWS_RETRYABLE_ERRNO.has(code) ||
        attempt + 1 >= maxAttempts
      ) {
        throw error;
      }
      await delay(baseDelayMs * (attempt + 1));
    }
  }
}

async function clearWindowsReadOnlyAttributes(
  targetPath: string,
  recursive: boolean,
): Promise<void> {
  const info = await lstat(targetPath).catch(() => null);
  if (!info || info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    if (recursive) {
      const entries = await readdir(targetPath, { withFileTypes: true }).catch(
        () => [],
      );
      for (const entry of entries) {
        await clearWindowsReadOnlyAttributes(
          path.join(targetPath, entry.name),
          true,
        );
      }
    }
    await chmod(targetPath, 0o700).catch(() => undefined);
    return;
  }
  await chmod(targetPath, 0o600).catch(() => undefined);
}

/** Remove a file or directory, clearing Windows read-only attributes and retrying `EPERM`/`EBUSY`. */
export async function rmWithRetry(
  targetPath: string,
  options: RmWithRetryOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const maxAttempts = platform === "win32" ? (options.maxAttempts ?? 6) : 1;
  const baseDelayMs = options.baseDelayMs ?? 25;
  const rmOptions = {
    recursive: options.recursive ?? false,
    force: options.force ?? false,
  };
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await rm(targetPath, rmOptions);
      return;
    } catch (error) {
      const code =
        error !== null && typeof error === "object" && "code" in error
          ? String((error as NodeJS.ErrnoException).code)
          : "";
      if (
        platform !== "win32" ||
        !WINDOWS_RETRYABLE_ERRNO.has(code) ||
        attempt + 1 >= maxAttempts
      ) {
        throw error;
      }
      await clearWindowsReadOnlyAttributes(targetPath, rmOptions.recursive);
      await delay(baseDelayMs * (attempt + 1));
    }
  }
}

export interface LeafIdentity {
  dev: bigint;
  ino: bigint;
}

/** Read lstat identity with bigint precision (critical for 64-bit NTFS FileIDs). */
export async function readLeafIdentity(
  targetPath: string,
): Promise<LeafIdentity | null> {
  try {
    const info = await lstat(targetPath, { bigint: true });
    if (info.isSymbolicLink()) {
      throw new Error("fs_security_reparse_point");
    }
    return { dev: info.dev, ino: info.ino };
  } catch (error) {
    if (hasErrnoCode(error, new Set(["ENOENT"]))) return null;
    if (hasErrnoCode(error, WINDOWS_REPARSE_ATTRIBUTE_ERRNO)) {
      throw new Error("fs_security_reparse_point");
    }
    throw error;
  }
}

/**
 * Open a regular file leaf safely across POSIX (O_NOFOLLOW) and Windows
 * (pre-open lstat reparse guard + post-open handle bigint dev/ino verification).
 */
export async function openLeafSafely(
  targetPath: string,
  options: {
    create: boolean;
    mode: number;
    plannedLeaf: LeafIdentity | null;
  },
): Promise<FileHandle> {
  if (constants.O_NOFOLLOW !== undefined) {
    const flags = options.create
      ? constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW
      : constants.O_WRONLY | constants.O_NOFOLLOW;
    return open(targetPath, flags, options.mode);
  }
  // Windows has no O_NOFOLLOW: re-verify non-reparse before opening, open exclusively
  // when creating, then bind the opened handle's bigint dev/ino and realpath.
  const currentLeaf = await readLeafIdentity(targetPath);
  if (options.create && currentLeaf !== null) {
    const existsError = new Error("EEXIST") as NodeJS.ErrnoException;
    existsError.code = "EEXIST";
    throw existsError;
  }
  if (!options.create && currentLeaf === null) {
    const notFoundError = new Error("ENOENT") as NodeJS.ErrnoException;
    notFoundError.code = "ENOENT";
    throw notFoundError;
  }
  if (
    !options.create &&
    options.plannedLeaf !== null &&
    currentLeaf !== null &&
    (currentLeaf.dev !== options.plannedLeaf.dev ||
      currentLeaf.ino !== options.plannedLeaf.ino)
  ) {
    throw new Error("fs_security_identity_changed");
  }
  const flags = options.create
    ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
    : constants.O_WRONLY;
  const handle = await open(targetPath, flags, options.mode);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) {
      throw new Error("fs_security_not_regular_file");
    }
    const postCheck = await readLeafIdentity(targetPath);
    if (
      postCheck === null ||
      opened.dev !== postCheck.dev ||
      opened.ino !== postCheck.ino
    ) {
      throw new Error("fs_security_reparse_point");
    }
    if (
      options.plannedLeaf !== null &&
      (opened.dev !== options.plannedLeaf.dev ||
        opened.ino !== options.plannedLeaf.ino)
    ) {
      throw new Error("fs_security_identity_changed");
    }
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** Assert `filePath` exists and is accessible (executable check on POSIX, existence on win32). */
export async function checkExecutableStat(
  target: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ exists: boolean; file: boolean }> {
  try {
    const info = await stat(target);
    if (!info.isFile()) return { exists: true, file: false };
    if (platform === "win32") return { exists: true, file: true };
    return { exists: true, file: true };
  } catch {
    return { exists: false, file: false };
  }
}

function normalizeSddlSid(raw: string): string {
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return "";
  return SDDL_SID_ALIASES[trimmed] ?? trimmed;
}

function sddlRightsIncludeWrite(rights: string): boolean {
  const trimmed = rights.trim();
  if (!trimmed) return false;
  if (/^0x[0-9a-f]+$/i.test(trimmed) || /^\d+$/.test(trimmed)) {
    try {
      const mask = BigInt(trimmed);
      if (mask < 0n || mask > 0xffffffffn) return true;
      return (mask & WRITE_MODIFY_ACCESS_MASK) !== 0n;
    } catch {
      return true;
    }
  }
  if (trimmed.length % 2 !== 0) return true;
  const tokens = trimmed.toUpperCase().match(/.{2}/g);
  if (!tokens) return true;
  return tokens.some((token) => WRITE_SDDL_RIGHT_TOKENS.has(token));
}

function parseSddlSections(sddlText: string): {
  ownerSection: string | null;
  daclSection: string | null;
} {
  for (const rawLine of sddlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Skip Windows drive-letter path headers (e.g. `D:\a\_temp\...` from `icacls /save`).
    if (/^[A-Za-z]:[\\/]/.test(line)) continue;
    let ownerSection: string | null = null;
    let daclSection: string | null = null;
    let cursor = 0;
    while (cursor + 1 < line.length) {
      if (line[cursor + 1] !== ":" || !/[OGDS]/i.test(line[cursor] ?? "")) {
        break;
      }
      const key = (line[cursor] ?? "").toUpperCase();
      cursor += 2;
      if (key === "O" || key === "G") {
        const rest = line.slice(cursor);
        const sidMatch = rest.match(/^(S-1-[0-9-]+|[A-Za-z]{2})/i);
        const value = sidMatch ? sidMatch[1] : "";
        if (key === "O" && value) ownerSection = value;
        cursor += value.length;
        continue;
      }
      const start = cursor;
      let depth = 0;
      while (cursor < line.length) {
        const ch = line[cursor];
        if (ch === "(") {
          depth += 1;
          cursor += 1;
          continue;
        }
        if (ch === ")") {
          depth = Math.max(0, depth - 1);
          cursor += 1;
          continue;
        }
        if (
          depth === 0 &&
          cursor + 1 < line.length &&
          line[cursor + 1] === ":" &&
          /[OGDS]/i.test(ch ?? "")
        ) {
          break;
        }
        cursor += 1;
      }
      const value = line.slice(start, cursor).trim();
      if (key === "D") daclSection = value;
    }
    if (
      daclSection !== null &&
      !/^(?:NO_ACCESS_CONTROL|[PAIAR]*(?:\(|$))/i.test(daclSection)
    ) {
      daclSection = null;
    }
    if (ownerSection !== null || daclSection !== null) {
      return { ownerSection, daclSection };
    }
  }
  return { ownerSection: null, daclSection: null };
}

/**
 * Parse a Windows SDDL DACL string (as emitted by `icacls /save` or `.NET GetSecurityDescriptorSddlForm`)
 * into locale-independent ACE records and protection flags.
 */
export function parseSddlAcl(sddlText: string): ParsedSddlAcl {
  const { ownerSection, daclSection } = parseSddlSections(sddlText);
  const ownerSid = ownerSection ? normalizeSddlSid(ownerSection) || null : null;
  if (daclSection === null) {
    return {
      daclPresent: false,
      daclProtected: false,
      noAccessControl: false,
      ownerSid,
      aces: [],
    };
  }
  if (/^NO_ACCESS_CONTROL$/i.test(daclSection)) {
    return {
      daclPresent: true,
      daclProtected: false,
      noAccessControl: true,
      ownerSid,
      aces: [],
    };
  }
  const firstParen = daclSection.indexOf("(");
  const flagsPart = (
    firstParen === -1 ? daclSection : daclSection.slice(0, firstParen)
  )
    .trim()
    .toUpperCase();
  const daclProtected = flagsPart.includes("P");
  const aces: ParsedSddlAce[] = [];
  if (firstParen !== -1) {
    let index = firstParen;
    while (index < daclSection.length) {
      while (index < daclSection.length && daclSection[index] !== "(") {
        index += 1;
      }
      if (index >= daclSection.length) break;
      let depth = 0;
      const start = index + 1;
      let end = -1;
      while (index < daclSection.length) {
        if (daclSection[index] === "(") depth += 1;
        else if (daclSection[index] === ")") {
          depth -= 1;
          if (depth === 0) {
            end = index;
            index += 1;
            break;
          }
        }
        index += 1;
      }
      if (end === -1) {
        throw new Error("fs_security_permissions_unsafe");
      }
      const parts = daclSection.slice(start, end).split(";");
      if (parts.length < 6) {
        throw new Error("fs_security_permissions_unsafe");
      }
      const type = (parts[0] ?? "").trim().toUpperCase();
      const rawFlags = (parts[1] ?? "").trim().toUpperCase();
      const flags: string[] =
        rawFlags.length > 0 ? (rawFlags.match(/.{1,2}/g) ?? []) : [];
      const rights = (parts[2] ?? "").trim();
      const sid = normalizeSddlSid(parts[5] ?? "");
      aces.push({
        type,
        flags,
        inherited: flags.includes("ID"),
        deny: type === "D" || type === "OD" || type === "XD",
        rights,
        sid,
        hasWriteRights: sddlRightsIncludeWrite(rights),
      });
    }
  }
  return {
    daclPresent: true,
    daclProtected,
    noAccessControl: false,
    ownerSid,
    aces,
  };
}

export function decodeWindowsBuffer(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return bytes.subarray(2).toString("utf16le");
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.from(bytes.subarray(2));
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    return bytes.subarray(3).toString("utf8");
  }
  let oddZeros = 0;
  const sampleLen = Math.min(bytes.length, 64);
  for (let index = 1; index < sampleLen; index += 2) {
    if (bytes[index] === 0) oddZeros += 1;
  }
  if (sampleLen >= 4 && oddZeros >= Math.floor(sampleLen / 4)) {
    return bytes.toString("utf16le");
  }
  return bytes.toString("utf8");
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function invalidateCacheMapForPath(
  cache: Map<string, Promise<void>> | undefined,
  normalized: string,
): void {
  if (!cache) return;
  const prefix = `${normalized}|`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) {
      cache.delete(key);
    }
  }
}

export function invalidateWindowsAclCacheForPath(
  targetPath: string,
  runner: WindowsCommandRunner = runWindowsCommand,
): void {
  const normalized = normalizePathForCompare(targetPath, "win32");
  invalidateCacheMapForPath(aclCacheByRunner.get(runner), normalized);
  if (runner !== runWindowsCommand) {
    invalidateCacheMapForPath(aclCacheByRunner.get(runWindowsCommand), normalized);
  }
}

export const DEFAULT_WINDOWS_FOREIGN_REMOVE_SIDS = Object.freeze([
  "S-1-5-32-544",
  "S-1-1-0",
  "S-1-5-32-545",
  "S-1-5-11",
] as const);

const NUMERIC_WINDOWS_SID_PATTERN = /^S-\d+(?:-\d+)+$/i;

/**
 * Extract explicit (non-inherited) foreign numeric SIDs from `icacls /save` SDDL.
 * Falls back to `DEFAULT_WINDOWS_FOREIGN_REMOVE_SIDS` when the SDDL cannot be parsed.
 */
export function extractForeignExplicitSidsFromSddl(
  sddlText: string,
  allowedSids: readonly string[],
): string[] {
  let parsed: ParsedSddlAcl;
  try {
    parsed = parseSddlAcl(sddlText);
  } catch {
    return [...DEFAULT_WINDOWS_FOREIGN_REMOVE_SIDS];
  }
  if (!parsed.daclPresent) {
    return [...DEFAULT_WINDOWS_FOREIGN_REMOVE_SIDS];
  }
  const allowed = new Set(allowedSids.map((sid) => sid.trim().toUpperCase()));
  const foreign = new Set<string>();
  for (const ace of parsed.aces) {
    if (ace.inherited) continue;
    const sid = ace.sid.trim().toUpperCase();
    if (!NUMERIC_WINDOWS_SID_PATTERN.test(sid)) continue;
    if (allowed.has(sid)) continue;
    foreign.add(sid);
  }
  return [...foreign];
}

/**
 * Build single-call `icacls` args that strip inheritance, clear any Deny ACEs on
 * user/SYSTEM, grant FullControl only to user/SYSTEM, and remove explicit foreign SIDs.
 * Unlike `icacls /restore`, this works without `SeRestorePrivilege` (LeastPrivilege).
 */
export function buildWindowsPrivateIcaclsArgs(
  resolvedTarget: string,
  kind: "file" | "dir",
  userSid: string,
  foreignSids: readonly string[],
): string[] {
  const perm = kind === "dir" ? "(OI)(CI)F" : "F";
  const normalizedUserSid = userSid.trim().toUpperCase();
  const args = [
    resolvedTarget,
    "/inheritance:r",
    "/remove:d",
    `*${normalizedUserSid}`,
    "/remove:d",
    `*${SYSTEM_SID}`,
    "/grant:r",
    `*${normalizedUserSid}:${perm}`,
    "/grant:r",
    `*${SYSTEM_SID}:${perm}`,
  ];
  for (const sid of foreignSids) {
    const normalized = sid.trim().toUpperCase();
    if (
      normalized === normalizedUserSid ||
      normalized === SYSTEM_SID ||
      !NUMERIC_WINDOWS_SID_PATTERN.test(normalized)
    ) {
      continue;
    }
    args.push("/remove", `*${normalized}`);
  }
  args.push("/L");
  return args;
}

/**
 * Verify that SDDL text represents a protected allow-only DACL restricted to
 * `allowedSids` (requiring at least one ACE for `allowedSids[0]`, the current user).
 * Rejects unprotected DACLs, inherited ACEs, Deny ACEs, unmapped aliases, and foreign SIDs.
 */
export function assertSddlPrivateDacl(
  sddlText: string,
  allowedSids: readonly string[],
): void {
  let parsed: ParsedSddlAcl;
  try {
    parsed = parseSddlAcl(sddlText);
  } catch (error) {
    throw new Error("fs_security_windows_acl_apply_failed", { cause: error });
  }
  if (
    !parsed.daclPresent ||
    parsed.noAccessControl ||
    !parsed.daclProtected ||
    parsed.aces.length === 0
  ) {
    throw new Error("fs_security_windows_acl_apply_failed");
  }
  const normalizedAllowed = allowedSids.map((sid) => sid.trim().toUpperCase());
  const allowedSet = new Set(normalizedAllowed);
  const userSid = normalizedAllowed[0];
  let sawUser = false;
  for (const ace of parsed.aces) {
    if (ace.type !== "A" || ace.deny || ace.inherited) {
      throw new Error("fs_security_windows_acl_apply_failed");
    }
    const sid = ace.sid.trim().toUpperCase();
    if (!allowedSet.has(sid)) {
      throw new Error("fs_security_windows_acl_apply_failed");
    }
    if (sid === userSid) sawUser = true;
  }
  if (!sawUser) {
    throw new Error("fs_security_windows_acl_apply_failed");
  }
}

/**
 * Apply a protected private DACL (`{userSid, S-1-5-18}` FullControl) without
 * requiring `SeRestorePrivilege`: probe explicit foreign SIDs via `icacls /save /L`,
 * harden atomically in a single `icacls /inheritance:r /remove:d /grant:r /remove /L`
 * invocation, then run best-effort `/setowner` to `userSid`.
 */
export async function applyWindowsPrivateAcl(
  targetPath: string,
  kind: "file" | "dir" | "directory",
  options: Pick<
    PrivateNodeOptions,
    "runWindowsCommand" | "windowsIdentity"
  > = {},
): Promise<void> {
  const targetInfo = await lstat(targetPath);
  if (targetInfo.isSymbolicLink()) {
    throw new Error("fs_security_reparse_point");
  }
  const runner = options.runWindowsCommand ?? runWindowsCommand;
  const identity =
    options.windowsIdentity ??
    (await resolveWindowsIdentity(runner, { includeElevation: false }));
  const normalizedKind = kind === "directory" ? "dir" : kind;
  const userSid = identity.sid.toUpperCase();
  const resolvedTarget = path.win32.resolve(targetPath);
  if (/[\0\r\n]/.test(resolvedTarget)) {
    throw new Error("fs_security_windows_acl_apply_failed");
  }

  let foreignSids: string[] = [...DEFAULT_WINDOWS_FOREIGN_REMOVE_SIDS];
  const tmpAclFile = path.join(
    os.tmpdir(),
    `om-acl-probe-${process.pid}-${randomUUID()}.acl`,
  );
  try {
    const saveResult = await runner("icacls", [
      resolvedTarget,
      "/save",
      tmpAclFile,
      "/L",
    ]);
    if (saveResult.code === 0) {
      const savedBytes = await readFile(tmpAclFile).catch(() => null);
      if (savedBytes !== null) {
        foreignSids = extractForeignExplicitSidsFromSddl(
          decodeWindowsBuffer(savedBytes),
          [userSid, SYSTEM_SID],
        );
      }
    }
  } catch {
    foreignSids = [...DEFAULT_WINDOWS_FOREIGN_REMOVE_SIDS];
  } finally {
    await rm(tmpAclFile, { force: true }).catch(() => undefined);
  }

  const applyArgs = buildWindowsPrivateIcaclsArgs(
    resolvedTarget,
    normalizedKind,
    userSid,
    foreignSids,
  );
  let applyResult: WindowsCommandResult;
  try {
    applyResult = await runner("icacls", applyArgs);
  } catch (error) {
    throw new Error("fs_security_windows_acl_apply_failed", { cause: error });
  }
  if (applyResult.code !== 0) {
    throw new Error("fs_security_windows_acl_apply_failed");
  }

  // Best-effort owner alignment: elevated tokens without SeRestorePrivilege
  // reject changing owner from BUILTIN\Administrators to userSid.
  await runner("icacls", [
    resolvedTarget,
    "/setowner",
    `*${userSid}`,
    "/L",
  ]).catch(() => undefined);

  invalidateWindowsAclCacheForPath(targetPath, runner);
}

/**
 * Verify a Windows file or directory's DACL (via fast locale-independent `icacls /save` SDDL)
 * and optionally its Owner SID (via `.NET GetAccessControl().Owner`), with in-process memoization.
 */
export async function verifyWindowsPrivateAcl(
  targetPath: string,
  kind: "file" | "dir" | "directory" = "file",
  options: VerifyWindowsAclOptions = {},
): Promise<void> {
  const normalizedKind = kind === "directory" ? "dir" : kind;
  const mode: WindowsAclMode = options.mode ?? "private";
  const allowInheritedFromPrivateParent = Boolean(
    options.allowInheritedFromPrivateParent,
  );
  const verifyOwner = Boolean(options.verifyOwner);
  let info: BigIntStats;
  try {
    info = await lstat(targetPath, { bigint: true });
  } catch (error) {
    if (hasErrnoCode(error, WINDOWS_REPARSE_ATTRIBUTE_ERRNO)) {
      throw new Error("fs_security_reparse_point");
    }
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw new Error("fs_security_reparse_point");
  }
  const runner = options.runWindowsCommand ?? runWindowsCommand;
  const needElevationInfo = verifyOwner || mode === "executable-dir";
  const identity =
    options.windowsIdentity ??
    (await resolveWindowsIdentity(runner, {
      includeElevation: needElevationInfo,
    }));
  const tokenOwnerSid =
    identity.tokenOwnerSid ??
    (identity.isElevated ? ADMINISTRATORS_SID : identity.sid);
  const cacheKey = [
    normalizePathForCompare(targetPath, "win32"),
    info.dev.toString(),
    info.ino.toString(),
    info.ctimeNs.toString(),
    info.mtimeNs.toString(),
    mode,
    allowInheritedFromPrivateParent ? "1" : "0",
    verifyOwner ? "1" : "0",
    identity.sid.toUpperCase(),
    tokenOwnerSid.toUpperCase(),
    identity.isElevated ? "1" : "0",
  ].join("|");

  let runnerCache = aclCacheByRunner.get(runner);
  if (!runnerCache) {
    runnerCache = new Map();
    aclCacheByRunner.set(runner, runnerCache);
  }
  const cached = runnerCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const checkPromise = (async () => {
    const tmpSddlFile = path.join(
      os.tmpdir(),
      `om-sddl-${process.pid}-${randomUUID()}.sddl`,
    );
    let sddlContent: string;
    try {
      const inspectTarget = path.win32.resolve(targetPath);
      const result = await runner("icacls", [
        inspectTarget,
        "/save",
        tmpSddlFile,
        "/L",
      ]);
      if (result.code !== 0) {
        throw new Error("fs_security_windows_acl_inspect_failed");
      }
      const rawBytes = await readFile(tmpSddlFile);
      sddlContent = decodeWindowsBuffer(rawBytes);
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === "fs_security_windows_acl_inspect_failed" ||
          error.message === "fs_security_permissions_unsafe")
      ) {
        throw error;
      }
      throw new Error("fs_security_windows_acl_inspect_failed", {
        cause: error,
      });
    } finally {
      await rm(tmpSddlFile, { force: true }).catch(() => undefined);
    }

    const parsed = parseSddlAcl(sddlContent);
    validateParsedSddl(parsed, {
      userSid: identity.sid,
      mode,
      allowInheritedFromPrivateParent,
    });

    if (verifyOwner) {
      const ownerSid = await inspectWindowsOwnerSid(
        targetPath,
        normalizedKind,
        runner,
      );
      const allowedOwners = new Set(
        [
          identity.sid,
          tokenOwnerSid,
          ...(identity.isElevated ? [ADMINISTRATORS_SID] : []),
        ].map((sid) => sid.toUpperCase()),
      );
      if (!ownerSid || !allowedOwners.has(ownerSid.toUpperCase())) {
        throw new Error("fs_security_permissions_unsafe");
      }
    }
  })().catch((error) => {
    runnerCache.delete(cacheKey);
    throw error;
  });

  if (runnerCache.size >= MAX_ACL_CACHE_ENTRIES) {
    const oldest = runnerCache.keys().next().value;
    if (oldest !== undefined) runnerCache.delete(oldest);
  }
  runnerCache.set(cacheKey, checkPromise);
  return checkPromise;
}

function validateParsedSddl(
  parsed: ParsedSddlAcl,
  options: {
    userSid: string;
    mode: WindowsAclMode;
    allowInheritedFromPrivateParent: boolean;
  },
): void {
  if (
    !parsed.daclPresent ||
    parsed.noAccessControl ||
    parsed.aces.length === 0
  ) {
    throw new Error("fs_security_permissions_unsafe");
  }
  const userSid = options.userSid.toUpperCase();
  if (options.mode === "private") {
    if (!options.allowInheritedFromPrivateParent && !parsed.daclProtected) {
      throw new Error("fs_security_permissions_unsafe");
    }
    const allowedPrivateSids = new Set([userSid, SYSTEM_SID]);
    let sawUser = false;
    for (const ace of parsed.aces) {
      if (ace.type !== "A") {
        throw new Error("fs_security_permissions_unsafe");
      }
      if (!options.allowInheritedFromPrivateParent && ace.inherited) {
        throw new Error("fs_security_permissions_unsafe");
      }
      if (!allowedPrivateSids.has(ace.sid)) {
        throw new Error("fs_security_permissions_unsafe");
      }
      if (ace.sid === userSid) sawUser = true;
    }
    if (!sawUser) {
      throw new Error("fs_security_permissions_unsafe");
    }
    return;
  }

  // `executable-dir`: allow inherited / read-only entries (e.g. Users RX, Administrators F),
  // but forbid any Deny ACE and forbid any write/modify/full ACE outside {userSid, SY, BA}.
  const allowedWriteSids = new Set([userSid, SYSTEM_SID, ADMINISTRATORS_SID]);
  let sawAuthorizedPrincipal = false;
  for (const ace of parsed.aces) {
    if (ace.type !== "A") {
      throw new Error("fs_security_permissions_unsafe");
    }
    if (allowedWriteSids.has(ace.sid)) {
      sawAuthorizedPrincipal = true;
      continue;
    }
    if (ace.hasWriteRights) {
      throw new Error("fs_security_permissions_unsafe");
    }
  }
  if (!sawAuthorizedPrincipal) {
    throw new Error("fs_security_permissions_unsafe");
  }
}

async function inspectWindowsOwnerSid(
  targetPath: string,
  kind: "file" | "dir",
  runner: WindowsCommandRunner,
): Promise<string | null> {
  const script = [
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "$ErrorActionPreference = 'Stop'",
    "$target = $env:MEMCLOUD_ACL_TARGET",
    "$kind = $env:MEMCLOUD_ACL_KIND",
    "if ($kind -eq 'dir') {",
    "  $acl = [System.IO.DirectoryInfo]::new($target).GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner)",
    "} else {",
    "  $acl = [System.IO.FileInfo]::new($target).GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner)",
    "}",
    "$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
  ].join("\n");
  const result = await runner(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encodePowerShellCommand(script),
    ],
    {
      MEMCLOUD_ACL_TARGET: targetPath,
      MEMCLOUD_ACL_KIND: kind,
    },
  );
  if (result.code !== 0) {
    throw new Error("fs_security_windows_acl_inspect_failed");
  }
  const match = result.stdout.trim().match(/^(S-1-[0-9-]+)$/i);
  return match ? match[1].toUpperCase() : null;
}

async function resolveWindowsIdentity(
  runner: WindowsCommandRunner,
  options: { includeElevation: boolean },
): Promise<WindowsIdentity> {
  let base: WindowsIdentity;
  if (runner !== runWindowsCommand) {
    base = await fetchWindowsUserIdentity(runner);
  } else {
    cachedWindowsUserIdentity ??= fetchWindowsUserIdentity(runner).catch(
      (error) => {
        cachedWindowsUserIdentity = null;
        throw error;
      },
    );
    base = await cachedWindowsUserIdentity;
  }
  if (!options.includeElevation) {
    return base;
  }
  let isElevated: boolean;
  if (runner !== runWindowsCommand) {
    isElevated = await fetchWindowsElevation(runner);
  } else {
    cachedWindowsElevation ??= fetchWindowsElevation(runner).catch((error) => {
      cachedWindowsElevation = null;
      throw error;
    });
    isElevated = await cachedWindowsElevation;
  }
  return {
    ...base,
    isElevated,
    tokenOwnerSid: isElevated ? ADMINISTRATORS_SID : base.sid,
  };
}

async function fetchWindowsUserIdentity(
  runner: WindowsCommandRunner,
): Promise<WindowsIdentity> {
  const result = await runner("whoami", ["/user", "/fo", "csv", "/nh"]);
  if (result.code !== 0) {
    throw new Error("fs_security_windows_identity_unavailable");
  }
  const line = result.stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find(Boolean);
  const match = line?.match(/^"([^"]*)","(S-1-[0-9-]+)"$/i);
  if (!match) {
    throw new Error("fs_security_windows_identity_unavailable");
  }
  return { accountName: match[1], sid: match[2].toUpperCase() };
}

async function fetchWindowsElevation(
  runner: WindowsCommandRunner,
): Promise<boolean> {
  const result = await runner("whoami", ["/groups", "/fo", "csv", "/nh"]);
  if (result.code !== 0) {
    throw new Error("fs_security_windows_identity_unavailable");
  }
  const sids = new Set<string>();
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const match = rawLine.trim().match(/,"(S-1-[0-9-]+)"/gi);
    if (!match) continue;
    for (const entry of match) {
      const sid = entry.slice(2, -1).toUpperCase();
      sids.add(sid);
    }
  }
  return sids.has(HIGH_INTEGRITY_SID) || sids.has(SYSTEM_INTEGRITY_SID);
}

async function runWindowsCommand(
  command: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<WindowsCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

function hasErrnoCode(error: unknown, codes: ReadonlySet<string>): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    codes.has(String((error as NodeJS.ErrnoException).code))
  );
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function resolveRealPathSafe(targetPath: string): Promise<string> {
  return realpath(targetPath);
}
