import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";

export {
  ADMINISTRATORS_SID,
  applyWindowsPrivateAcl,
  assertPrivateNode,
  assertPrivateNodeBigInt,
  assertSddlPrivateDacl,
  buildWindowsPrivateIcaclsArgs,
  checkExecutableStat,
  clearWindowsAclVerificationCache,
  DEFAULT_WINDOWS_FOREIGN_REMOVE_SIDS,
  decodeWindowsBuffer,
  ensurePrivateDirectory,
  ensurePrivateFile,
  escapeCmdPercent,
  extractForeignExplicitSidsFromSddl,
  invalidateWindowsAclCacheForPath,
  isInsideRoot,
  isInsideRoot as isPathWithinRoot,
  isPrivatePosixStat,
  isWindowsNodeExecutable,
  isWindowsPathLike,
  type LeafIdentity,
  normalizeCommandBasename,
  normalizePathForCompare,
  normalizeReadlinkTarget,
  openLeafSafely,
  type ParsedSddlAce,
  type ParsedSddlAcl,
  POSIX_CREATE_FLAGS,
  POSIX_READ_FLAGS,
  type PrivateNodeOptions,
  parseSddlAcl,
  pathPlatformFor,
  quoteWindowsArg,
  type RenameWithRetryOptions,
  type RmWithRetryOptions,
  readLeafIdentity,
  renameWithRetry,
  resolveHomeDir,
  resolveHomeDir as resolveHomeDirectory,
  resolveRealPathSafe,
  rmWithRetry,
  SYSTEM_SID,
  sameNormalizedPath,
  sameNormalizedPath as sameFilePath,
  syncDirectorySafe,
  type VerifyWindowsAclOptions,
  verifyWindowsPrivateAcl,
  type WindowsAclMode,
  type WindowsCommandResult,
  type WindowsCommandRunner,
  type WindowsIdentity,
  wrapWindowsHookCommand,
} from "@one-memory/host-bridge";

const PE_ARCH_BY_MACHINE: Readonly<Record<number, string>> = {
  34404: "x64",
  43620: "arm64",
  332: "ia32",
};

/**
 * Parse the target architecture from a Windows PE binary header buffer.
 * Returns null if the buffer is not a valid PE image.
 */
export function parsePeArchitecture(bytes: Uint8Array): string | null {
  const view = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.length < 64) return null;
  // DOS header magic: "MZ" (0x5a4d little-endian)
  if (view.readUInt16LE(0) !== 0x5a4d) return null;
  const peOffset = view.readUInt32LE(0x3c);
  if (peOffset < 0x40 || peOffset + 6 > view.length) return null;
  // PE signature: "PE\0\0" (0x00004550 little-endian)
  if (view.readUInt32LE(peOffset) !== 0x00004550) return null;
  const machine = view.readUInt16LE(peOffset + 4);
  return PE_ARCH_BY_MACHINE[machine] ?? `unknown(0x${machine.toString(16)})`;
}

/**
 * Read the PE header of `filePath` and return its architecture (`"x64"`, `"arm64"`, etc.),
 * or `null` when the file is not a valid PE executable/DLL.
 */
export async function readPeBinaryArchitecture(
  filePath: string,
): Promise<string | null> {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile() || info.size < 64) return null;
  const handle = await open(filePath, constants.O_RDONLY);
  try {
    const headerSize = Math.min(info.size, 4096);
    const header = Buffer.alloc(headerSize);
    const { bytesRead } = await handle.read(header, 0, headerSize, 0);
    if (bytesRead < 64) return null;
    const initial = parsePeArchitecture(header.subarray(0, bytesRead));
    if (initial !== null) return initial;
    const peOffset = header.readUInt32LE(0x3c);
    if (
      header.readUInt16LE(0) === 0x5a4d &&
      peOffset >= headerSize &&
      peOffset + 6 <= info.size
    ) {
      const peHeader = Buffer.alloc(6);
      const peRead = await handle.read(peHeader, 0, 6, peOffset);
      if (peRead.bytesRead !== 6 || peHeader.readUInt32LE(0) !== 0x00004550) {
        return null;
      }
      const machine = peHeader.readUInt16LE(4);
      return (
        PE_ARCH_BY_MACHINE[machine] ?? `unknown(0x${machine.toString(16)})`
      );
    }
    return null;
  } finally {
    await handle.close();
  }
}

/**
 * Verify that `filePath` is a valid PE binary matching `expectedArch` (`"x64"` or `"arm64"`).
 * Throws `"distribution_arch_mismatch"` when invalid or mismatched.
 */
export async function verifyPeBinaryArchitecture(
  filePath: string,
  expectedArch: string,
): Promise<void> {
  const actual = await readPeBinaryArchitecture(filePath);
  if (actual === null || actual !== expectedArch) {
    throw new Error("distribution_arch_mismatch");
  }
}

export interface ParsedIcaclsAce {
  principal: string;
  inherited: boolean;
  deny: boolean;
  rights: string;
}

/**
 * Legacy `icacls <path>` output parser retained for export compatibility.
 * Production Windows ACL verification uses `verifyWindowsPrivateAcl` via SDDL.
 */
export function parseIcaclsOutput(
  targetPath: string,
  stdout: string,
): ParsedIcaclsAce[] {
  const aces: ParsedIcaclsAce[] = [];
  const normalizedTarget = targetPath.replaceAll("/", "\\").toLowerCase();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^(Successfully processed|已成功处理|0 files|1 files)/i.test(trimmed)) {
      continue;
    }
    let remainder = trimmed;
    if (remainder.toLowerCase().startsWith(normalizedTarget)) {
      remainder = remainder.slice(normalizedTarget.length).trim();
    } else if (rawLine.length > 0 && !/^\s/.test(rawLine)) {
      const colonIdx = remainder.lastIndexOf(":");
      if (colonIdx === -1) continue;
      const beforeColon = remainder.slice(0, colonIdx);
      const lastSpace = beforeColon.lastIndexOf(" ");
      if (lastSpace > 0) {
        const candidate = remainder.slice(lastSpace + 1);
        if (candidate.includes("\\") || candidate.startsWith("*S-")) {
          remainder = candidate;
        }
      }
    }
    const colon = remainder.indexOf(":");
    if (colon <= 0) continue;
    const principal = remainder.slice(0, colon).trim().replace(/^\*/, "");
    const rights = remainder.slice(colon + 1).trim();
    if (!principal || !rights) continue;
    aces.push({
      principal,
      inherited: /\(I\)/i.test(rights),
      deny: /\((?:N|DENY)\)/i.test(rights),
      rights,
    });
  }
  return aces;
}
