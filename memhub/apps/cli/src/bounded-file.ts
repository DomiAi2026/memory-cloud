import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { type FileHandle, lstat, open, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SYSTEM_SID = "S-1-5-18";
const ADMINISTRATORS_SID = "S-1-5-32-544";
const HIGH_INTEGRITY_SID = "S-1-16-12288";
const SYSTEM_INTEGRITY_SID = "S-1-16-16384";
const WINDOWS_REPARSE_ATTRIBUTE_ERRNO = new Set(["ELOOP", "ENOTDIR"]);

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

export interface ReadBoundedFileOptions {
  ownerOnly?: boolean;
  platform?: NodeJS.Platform;
  verifyWindowsAcl?: (filePath: string) => Promise<void>;
  runWindowsCommand?: WindowsCommandRunner;
}

function decodeWindowsBuffer(bytes: Buffer): string {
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

function normalizeSddlSid(raw: string): string {
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return "";
  return SDDL_SID_ALIASES[trimmed] ?? trimmed;
}

function extractSddlDaclSection(sddlText: string): string | null {
  for (const rawLine of sddlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Skip Windows drive-letter path headers (e.g. `D:\a\_temp\...` from `icacls /save`).
    if (/^[A-Za-z]:[\\/]/.test(line)) continue;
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
        cursor += sidMatch ? sidMatch[1].length : 0;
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
      if (key === "D") {
        const candidate = line.slice(start, cursor).trim();
        if (/^(?:NO_ACCESS_CONTROL|[PAIAR]*(?:\(|$))/i.test(candidate)) {
          return candidate;
        }
      }
    }
  }
  return null;
}

/**
 * Validate SDDL DACL for a user-provided private file (`--api-key-file`):
 * allows standard user-owned inherited `Administrators` + `SYSTEM` ACLs,
 * while rejecting any Deny ACE or any read/write exposure to foreign principals
 * (`Users`, `Everyone`, `Authenticated Users`, or other accounts).
 */
export function assertUserOwnedSddlNoForeignExposure(
  sddlText: string,
  identity: { userSid: string; isElevated?: boolean },
): void {
  const daclSection = extractSddlDaclSection(sddlText);
  if (daclSection === null || /^NO_ACCESS_CONTROL$/i.test(daclSection)) {
    throw new Error("fs_security_permissions_unsafe");
  }
  const firstParen = daclSection.indexOf("(");
  if (firstParen === -1) {
    throw new Error("fs_security_permissions_unsafe");
  }
  const userSid = identity.userSid.toUpperCase();
  const allowedSids = new Set([userSid, SYSTEM_SID, ADMINISTRATORS_SID]);
  let index = firstParen;
  let sawUserOrElevatedAdmin = false;
  let aceCount = 0;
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
    if (end === -1) throw new Error("fs_security_permissions_unsafe");
    const parts = daclSection.slice(start, end).split(";");
    if (parts.length < 6) throw new Error("fs_security_permissions_unsafe");
    const aceType = (parts[0] ?? "").trim().toUpperCase();
    const sid = normalizeSddlSid(parts[5] ?? "");
    if (aceType !== "A" || !allowedSids.has(sid)) {
      throw new Error("fs_security_permissions_unsafe");
    }
    if (
      sid === userSid ||
      (identity.isElevated && sid === ADMINISTRATORS_SID)
    ) {
      sawUserOrElevatedAdmin = true;
    }
    aceCount += 1;
  }
  if (aceCount === 0 || !sawUserOrElevatedAdmin) {
    throw new Error("fs_security_permissions_unsafe");
  }
}

async function runDefaultWindowsCommand(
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

async function verifyWindowsOwnerOnlyFile(
  filePath: string,
  runner: WindowsCommandRunner = runDefaultWindowsCommand,
): Promise<void> {
  const whoamiUser = await runner("whoami", ["/user", "/fo", "csv", "/nh"]);
  if (whoamiUser.code !== 0) {
    throw new Error("fs_security_windows_identity_unavailable");
  }
  const userLine = whoamiUser.stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find(Boolean);
  const userMatch = userLine?.match(/^"([^"]*)","(S-1-[0-9-]+)"$/i);
  if (!userMatch) {
    throw new Error("fs_security_windows_identity_unavailable");
  }
  const userSid = userMatch[2].toUpperCase();

  const whoamiGroups = await runner("whoami", ["/groups", "/fo", "csv", "/nh"]);
  let isElevated = false;
  if (whoamiGroups.code === 0) {
    for (const rawLine of whoamiGroups.stdout.split(/\r?\n/)) {
      const matches = rawLine.trim().match(/,"(S-1-[0-9-]+)"/gi);
      if (!matches) continue;
      for (const entry of matches) {
        const sid = entry.slice(2, -1).toUpperCase();
        if (sid === HIGH_INTEGRITY_SID || sid === SYSTEM_INTEGRITY_SID) {
          isElevated = true;
        }
      }
    }
  }

  const tmpSddlFile = path.join(
    os.tmpdir(),
    `om-bounded-sddl-${process.pid}-${randomUUID()}.sddl`,
  );
  let sddlContent: string;
  try {
    const result = await runner("icacls", [
      path.win32.resolve(filePath),
      "/save",
      tmpSddlFile,
      "/L",
    ]);
    if (result.code !== 0) {
      throw new Error("fs_security_windows_acl_inspect_failed");
    }
    sddlContent = decodeWindowsBuffer(await readFile(tmpSddlFile));
  } finally {
    await rm(tmpSddlFile, { force: true }).catch(() => undefined);
  }
  assertUserOwnedSddlNoForeignExposure(sddlContent, { userSid, isElevated });

  const ownerScript = [
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "$ErrorActionPreference = 'Stop'",
    "$acl = [System.IO.FileInfo]::new($env:MEMCLOUD_ACL_TARGET).GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner)",
    "$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
  ].join("\n");
  const ownerResult = await runner(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      Buffer.from(ownerScript, "utf16le").toString("base64"),
    ],
    { MEMCLOUD_ACL_TARGET: filePath },
  );
  if (ownerResult.code !== 0) {
    throw new Error("fs_security_windows_acl_inspect_failed");
  }
  const ownerMatch = ownerResult.stdout.trim().match(/^(S-1-[0-9-]+)$/i);
  const ownerSid = ownerMatch ? ownerMatch[1].toUpperCase() : null;
  const allowedOwners = new Set([
    userSid,
    ...(isElevated ? [ADMINISTRATORS_SID] : []),
  ]);
  if (!ownerSid || !allowedOwners.has(ownerSid)) {
    throw new Error("fs_security_permissions_unsafe");
  }
}

async function readRegularStatBigInt(
  filePath: string,
): Promise<BigIntStats | null> {
  try {
    const info = await lstat(filePath, { bigint: true });
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1n) {
      return null;
    }
    return info;
  } catch (error) {
    if (
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      WINDOWS_REPARSE_ATTRIBUTE_ERRNO.has(
        String((error as NodeJS.ErrnoException).code),
      )
    ) {
      return null;
    }
    return null;
  }
}

/** Read one regular, non-symlinked file without ever buffering past maxBytes. */
export async function readBoundedFile(
  filePath: string,
  maxBytes: number,
  options: ReadBoundedFileOptions = {},
): Promise<Buffer | null> {
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > 1024 * 1024
  ) {
    return null;
  }
  const platform = options.platform ?? process.platform;
  let preOpenStat: BigIntStats | null = null;
  if (platform === "win32") {
    preOpenStat = await readRegularStatBigInt(filePath);
    if (!preOpenStat || preOpenStat.size > BigInt(maxBytes)) {
      return null;
    }
    if (options.ownerOnly) {
      try {
        await (
          options.verifyWindowsAcl ??
          ((target) =>
            verifyWindowsOwnerOnlyFile(target, options.runWindowsCommand))
        )(filePath);
      } catch {
        return null;
      }
    }
  }

  let handle: FileHandle;
  try {
    handle = await open(
      filePath,
      constants.O_RDONLY |
        (constants.O_NONBLOCK ?? 0) |
        (constants.O_NOFOLLOW ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const stats = await handle.stat({ bigint: true });
    if (
      !stats.isFile() ||
      stats.nlink !== 1n ||
      stats.size > BigInt(maxBytes)
    ) {
      return null;
    }
    if (platform === "win32") {
      if (
        preOpenStat === null ||
        stats.dev !== preOpenStat.dev ||
        stats.ino !== preOpenStat.ino
      ) {
        return null;
      }
      const postStat = await readRegularStatBigInt(filePath);
      if (
        postStat === null ||
        postStat.dev !== stats.dev ||
        postStat.ino !== stats.ino
      ) {
        return null;
      }
    } else if (
      options.ownerOnly &&
      ((Number(stats.mode) & 0o077) !== 0 ||
        (process.getuid !== undefined &&
          Number(stats.uid) !== process.getuid()))
    ) {
      return null;
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead > maxBytes || BigInt(bytesRead) !== stats.size) return null;
    return buffer.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readBoundedJson(
  filePath: string,
  maxBytes = 64 * 1024,
): Promise<unknown | null> {
  const bytes = await readBoundedFile(filePath, maxBytes);
  if (!bytes) return null;
  const text = bytes.toString("utf8");
  if (text.includes("\uFFFD")) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
