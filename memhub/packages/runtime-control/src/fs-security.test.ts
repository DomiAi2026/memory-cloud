import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertPrivateNode,
  clearWindowsAclVerificationCache,
  ensurePrivateDirectory,
  ensurePrivateFile,
  isPathWithinRoot,
  normalizePathForCompare,
  normalizeReadlinkTarget,
  parseIcaclsOutput,
  parsePeArchitecture,
  readPeBinaryArchitecture,
  renameWithRetry,
  resolveHomeDirectory,
  rmWithRetry,
  sameFilePath,
  syncDirectorySafe,
  verifyPeBinaryArchitecture,
} from "./fs-security.js";

const roots: string[] = [];

afterEach(async () => {
  clearWindowsAclVerificationCache();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

function buildPeBinary(machine: number, peOffset = 0x80): Buffer {
  const buf = Buffer.alloc(peOffset + 16);
  buf.writeUInt16LE(0x5a4d, 0); // "MZ"
  buf.writeUInt32LE(peOffset, 0x3c); // e_lfanew
  buf.writeUInt32LE(0x00004550, peOffset); // "PE\0\0"
  buf.writeUInt16LE(machine, peOffset + 4);
  return buf;
}

describe("fs-security", () => {
  it("resolves home directory across POSIX and Windows (including Git Bash/MSYS2)", () => {
    expect(
      resolveHomeDirectory(
        {
          HOME: "/home/alice",
        },
        "linux",
      ),
    ).toBe("/home/alice");
    expect(
      resolveHomeDirectory(
        {
          HOME: "/c/Users/Alice",
          USERPROFILE: "C:\\Users\\Alice",
        },
        "win32",
      ),
    ).toBe("C:\\Users\\Alice");
    expect(
      resolveHomeDirectory({
        HOME: "   ",
        USERPROFILE: "C:\\Users\\Alice",
        HOMEDRIVE: "D:",
        HOMEPATH: "\\Users\\Other",
      }),
    ).toBe("C:\\Users\\Alice");
    expect(
      resolveHomeDirectory({
        HOMEDRIVE: "C:",
        HOMEPATH: "\\Users\\Bob",
      }),
    ).toBe("C:\\Users\\Bob");
    expect(resolveHomeDirectory({})).toBeUndefined();
  });

  it("normalizes and compares paths case-insensitively on win32 and case-sensitively on POSIX", () => {
    expect(
      normalizePathForCompare("C:\\Users\\Alice\\One Memory\\", "win32"),
    ).toBe("c:\\users\\alice\\one memory");
    expect(
      sameFilePath(
        "C:\\Users\\Alice\\One Memory",
        "c:\\users\\alice\\one memory\\",
        "win32",
      ),
    ).toBe(true);
    expect(sameFilePath("/Users/Alice", "/users/alice", "darwin")).toBe(false);

    expect(
      isPathWithinRoot(
        "C:\\Users\\Alice",
        "c:\\users\\alice\\AppData\\Local",
        "win32",
      ),
    ).toBe(true);
    expect(
      isPathWithinRoot("C:\\Users\\Alice", "C:\\Users\\Alice2\\data", "win32"),
    ).toBe(false);
    expect(
      isPathWithinRoot("C:\\Users\\Alice", "D:\\Users\\Alice\\data", "win32"),
    ).toBe(false);

    expect(
      normalizeReadlinkTarget("\\\\?\\C:\\Users\\Alice\\current", "win32"),
    ).toBe("C:\\Users\\Alice\\current");
    expect(
      normalizeReadlinkTarget("\\\\?\\UNC\\server\\share\\current", "win32"),
    ).toBe("\\\\server\\share\\current");
  });

  it("enforces POSIX private directories and files and rejects symlinks", async () => {
    if (process.platform === "win32") return;
    const root = await mkdtemp(path.join(os.tmpdir(), "om-fs-sec-"));
    roots.push(root);

    const dir = path.join(root, "private-dir");
    await ensurePrivateDirectory(dir);
    await expect(
      assertPrivateNode(dir, { expectedType: "directory" }),
    ).resolves.toBeDefined();

    await chmod(dir, 0o755);
    await expect(
      assertPrivateNode(dir, { expectedType: "directory" }),
    ).rejects.toThrow("fs_security_permissions_unsafe");
    await ensurePrivateDirectory(dir);

    const file = path.join(dir, "secret.json");
    await writeFile(file, "{}", { mode: 0o644 });
    await expect(
      assertPrivateNode(file, { expectedType: "file" }),
    ).rejects.toThrow("fs_security_permissions_unsafe");
    await ensurePrivateFile(file);
    await expect(
      assertPrivateNode(file, { expectedType: "file" }),
    ).resolves.toBeDefined();

    const link = path.join(dir, "link");
    await symlink(file, link);
    await expect(
      assertPrivateNode(link, { expectedType: "file" }),
    ).rejects.toThrow("fs_security_reparse_point");
  });

  it("applies and verifies Windows exclusive current-user + SYSTEM NTFS DACL via SDDL", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "om-fs-sec-win-"));
    roots.push(root);
    const dir = path.join(root, "secure-dir");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "token");
    await writeFile(file, "secret");

    const userSid = "S-1-5-21-100-200-300-1001";
    let currentSddl = `${dir}\r\nD:P(A;OICI;FA;;;${userSid})(A;OICI;FA;;;SY)\r\n`;
    const commands: Array<{ command: string; args: readonly string[] }> = [];
    const runner = vi.fn(async (command: string, args: readonly string[]) => {
      commands.push({ command, args });
      if (command === "whoami" && args[0] === "/user") {
        return {
          code: 0,
          stdout: `"HOST\\Alice","${userSid}"\r\n`,
          stderr: "",
        };
      }
      if (command === "whoami" && args[0] === "/groups") {
        return {
          code: 0,
          stdout: '"Label","Mandatory","S-1-16-8192","..."\r\n',
          stderr: "",
        };
      }
      if (command === "icacls" && args[1] === "/inheritance:r") {
        expect(args[0]).toBe(path.win32.resolve(dir));
        expect(args).toContain("/remove:d");
        expect(args).toContain(`*${userSid}`);
        expect(args).toContain("*S-1-5-18");
        expect(args).toContain("/grant:r");
        expect(args).toContain(`*${userSid}:(OI)(CI)F`);
        expect(args).toContain("*S-1-5-18:(OI)(CI)F");
        expect(args.at(-1)).toBe("/L");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (command === "icacls" && args[1] === "/setowner") {
        expect(args[3]).toBe("/L");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (command === "icacls" && args[1] === "/save") {
        expect(args[3]).toBe("/L");
        await writeFile(
          args[2],
          Buffer.from(`\uFEFF${currentSddl}`, "utf16le"),
        );
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    });

    await ensurePrivateDirectory(dir, {
      platform: "win32",
      runWindowsCommand: runner,
    });
    expect(commands.some((c) => c.command === "powershell.exe")).toBe(false);
    expect(
      commands.some(
        (c) => c.command === "icacls" && c.args[1] === "/restore",
      ),
    ).toBe(false);
    expect(
      commands.some(
        (c) => c.command === "icacls" && c.args[1] === "/inheritance:r",
      ),
    ).toBe(true);
    expect(
      commands.some((c) => c.command === "icacls" && c.args[1] === "/save"),
    ).toBe(true);
    expect(
      commands.some((c) => c.command === "icacls" && c.args[1] === "/setowner"),
    ).toBe(true);

    // Reject inherited ACE by default, allow when allowInheritedFromPrivateParent is set
    currentSddl = `${file}\r\nD:AI(A;ID;FA;;;${userSid})(A;ID;FA;;;SY)\r\n`;
    clearWindowsAclVerificationCache();
    await expect(
      assertPrivateNode(file, {
        platform: "win32",
        expectedType: "file",
        runWindowsCommand: runner,
      }),
    ).rejects.toThrow("fs_security_permissions_unsafe");

    await expect(
      assertPrivateNode(file, {
        platform: "win32",
        expectedType: "file",
        allowInheritedFromPrivateParent: true,
        runWindowsCommand: runner,
      }),
    ).resolves.toBeDefined();

    // Support executable-dir mode (allows Users RX, rejects foreign Write)
    currentSddl = `${dir}\r\nD:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${userSid})(A;OICIID;0x1200a9;;;BU)\r\n`;
    clearWindowsAclVerificationCache();
    await expect(
      assertPrivateNode(dir, {
        platform: "win32",
        expectedType: "directory",
        windowsAclMode: "executable-dir",
        runWindowsCommand: runner,
      }),
    ).resolves.toBeDefined();

    // Reject foreign user ACE
    currentSddl = `${file}\r\nD:P(A;;FA;;;${userSid})(A;;0x1200a9;;;BU)\r\n`;
    clearWindowsAclVerificationCache();
    await expect(
      assertPrivateNode(file, {
        platform: "win32",
        expectedType: "file",
        runWindowsCommand: runner,
      }),
    ).rejects.toThrow("fs_security_permissions_unsafe");

    expect(
      parseIcaclsOutput(
        "C:\\Users\\Alice\\token",
        "C:\\Users\\Alice\\token HOST\\Alice:(F)\r\n  NT AUTHORITY\\SYSTEM:(F)\r\n",
      ),
    ).toEqual([
      {
        principal: "HOST\\Alice",
        inherited: false,
        deny: false,
        rights: "(F)",
      },
      {
        principal: "NT AUTHORITY\\SYSTEM",
        inherited: false,
        deny: false,
        rights: "(F)",
      },
    ]);
  });

  it("syncDirectorySafe flushes on POSIX and no-ops on Windows", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "om-fs-sync-"));
    roots.push(root);
    await expect(
      syncDirectorySafe(root, { platform: "win32" }),
    ).resolves.toBeUndefined();
    if (process.platform !== "win32") {
      await expect(syncDirectorySafe(root)).resolves.toBeUndefined();
    }
  });

  it("renameWithRetry and rmWithRetry operate cleanly", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "om-fs-rename-"));
    roots.push(root);
    const src = path.join(root, "a.tmp");
    const dst = path.join(root, "a.json");
    await writeFile(src, "ok");
    await renameWithRetry(src, dst, { platform: "win32", maxAttempts: 3 });
    expect(await readFile(dst, "utf8")).toBe("ok");
    await rmWithRetry(dst, { platform: "win32", force: true });
  });

  it("validates Windows PE binary architectures (x64, arm64) and rejects bad headers", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "om-pe-arch-"));
    roots.push(root);

    const x64Exe = path.join(root, "app-x64.exe");
    const arm64Exe = path.join(root, "app-arm64.exe");
    const notPe = path.join(root, "script.cmd");
    await writeFile(x64Exe, buildPeBinary(0x8664));
    await writeFile(arm64Exe, buildPeBinary(0xaa64, 0x100));
    await writeFile(notPe, "@echo off\r\n");

    expect(parsePeArchitecture(buildPeBinary(0x8664))).toBe("x64");
    expect(parsePeArchitecture(buildPeBinary(0xaa64))).toBe("arm64");
    expect(parsePeArchitecture(buildPeBinary(0x014c))).toBe("ia32");
    expect(await readPeBinaryArchitecture(notPe)).toBeNull();

    await expect(
      verifyPeBinaryArchitecture(x64Exe, "x64"),
    ).resolves.toBeUndefined();
    await expect(
      verifyPeBinaryArchitecture(arm64Exe, "arm64"),
    ).resolves.toBeUndefined();
    await expect(verifyPeBinaryArchitecture(x64Exe, "arm64")).rejects.toThrow(
      "distribution_arch_mismatch",
    );
    await expect(verifyPeBinaryArchitecture(notPe, "x64")).rejects.toThrow(
      "distribution_arch_mismatch",
    );
  });
});
