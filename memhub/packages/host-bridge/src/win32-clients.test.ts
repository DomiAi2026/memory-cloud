import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  antigravityExpectedCommands,
  antigravityHooksDrift,
  planAntigravityHooks,
  renderSyncNotifyHookConfig,
  syncNotifyCommand,
} from "./antigravity-hooks.js";
import { runAutoRecall } from "./auto-recall.js";
import { resolveDedupeDataDir } from "./auto-recall-dedupe.js";
import {
  autoRecallCommand,
  injectHookConfigPath,
  namesAutoRecall,
  namesSyncNotify,
  renderInjectHookConfig,
} from "./auto-recall-hooks.js";
import {
  captureCommandFor,
  failOpenHookCommand,
  namesCapture,
  planCaptureFiles,
} from "./capture-hooks.js";
import { dataDir as cloudDataDir } from "./cloud-config.js";
import {
  type CodebuddyPluginTarget,
  injectionHookCommand,
  isPluginCacheBookkeeping,
  pluginHooksFile,
} from "./codebuddy-plugin.js";
import { putDshServer, readDshServer, removeDshServer } from "./dsh-patch.js";
import { resolveHostWorkspacePath } from "./host-workspace.js";
import { hookCommand as claudeCodeHookCommand } from "./memmy-adapter/claude-code/hook-template.js";
import {
  applyWindowsPrivateAcl,
  assertPrivateNode,
  assertSddlPrivateDacl,
  buildWindowsPrivateIcaclsArgs,
  clearWindowsAclVerificationCache,
  DEFAULT_WINDOWS_FOREIGN_REMOVE_SIDS,
  extractForeignExplicitSidsFromSddl,
  isInsideRoot,
  normalizeCommandBasename,
  normalizeReadlinkTarget,
  parseSddlAcl,
  quoteWindowsArg,
  resolveHomeDir,
  rmWithRetry,
  sameNormalizedPath,
  verifyWindowsPrivateAcl,
  wrapWindowsHookCommand,
} from "./private-fs.js";
import { readHookConfigFile } from "./recall-cli.js";
import {
  applyRecallInstall,
  codexLayout,
  planRecallInstall,
  type RecallHostLayout,
  type RecallRuntime,
  renderSkillContent,
  workbuddyLayout,
} from "./recall-installer.js";
import { sameShellCommand, shellWords } from "./shell-words.js";
import { checkSkillDrift } from "./skill-drift.js";
import { parseTomlDocument, serializeTomlDocument } from "./toml-mcp.js";
import { putYamlServer, readYamlServer, removeYamlServer } from "./yaml-mcp.js";

function winRuntime(): RecallRuntime {
  return {
    runtimeCommand:
      "C:\\Program Files\\Memory Cloud\\resources\\node\\node.exe",
    mcpEntryPath:
      "C:\\Program Files\\Memory Cloud\\resources\\host-bridge\\mcp.cjs",
    recallCliPath:
      "C:\\Program Files\\Memory Cloud\\resources\\host-bridge\\recall-cli.cjs",
    discoveryPath:
      "C:\\Users\\Alice Smith\\.one-memory\\integrations\\cursor-broker.json",
    credentialFile:
      "C:\\Users\\Alice Smith\\.one-memory\\integrations\\cursor-cred",
    captureCommand:
      "C:\\Users\\Alice Smith\\AppData\\Local\\Memory Cloud\\current\\one-memory.exe",
    dataDir: "C:\\Users\\Alice Smith\\.one-memory\\data",
  };
}

describe("win32 private-fs & path helpers", () => {
  it("resolves home from HOME, USERPROFILE, or HOMEDRIVE+HOMEPATH", () => {
    expect(resolveHomeDir({ USERPROFILE: "C:\\Users\\Alice Smith" })).toBe(
      "C:\\Users\\Alice Smith",
    );
    expect(resolveHomeDir({ HOMEDRIVE: "D:", HOMEPATH: "\\Users\\Bob" })).toBe(
      "D:\\Users\\Bob",
    );
    expect(
      resolveHomeDir({
        HOME: "C:\\CustomHome",
        USERPROFILE: "C:\\Users\\Alice Smith",
      }),
    ).toBe("C:\\CustomHome");
  });

  it("compares Windows paths case-insensitively and preserves containment checks", () => {
    expect(
      sameNormalizedPath(
        "C:\\Users\\Alice Smith\\.claude\\",
        "c:/users/alice smith/.claude",
      ),
    ).toBe(true);
    expect(
      isInsideRoot(
        "C:\\Users\\Alice Smith\\.claude",
        "c:\\users\\alice smith\\.claude\\skills\\memcloud-recall\\SKILL.md",
      ),
    ).toBe(true);
    expect(
      isInsideRoot(
        "C:\\Users\\Alice Smith\\.claude",
        "C:\\Users\\Alice Smith\\.claude2\\evil",
      ),
    ).toBe(false);
    expect(
      normalizeCommandBasename(
        "C:\\Users\\Alice Smith\\AppData\\Local\\Programs\\memcloud.CMD",
      ),
    ).toBe("memcloud");
  });

  it("prefers USERPROFILE over POSIX-style HOME on win32 (Git Bash / MSYS2)", () => {
    expect(
      resolveHomeDir(
        {
          HOME: "/c/Users/Alice Smith",
          USERPROFILE: "C:\\Users\\Alice Smith",
        },
        "win32",
      ),
    ).toBe("C:\\Users\\Alice Smith");
    expect(
      resolveHomeDir({
        HOME: "/c/Users/Alice Smith",
        USERPROFILE: "C:\\Users\\Alice Smith",
      }),
    ).toBe("C:\\Users\\Alice Smith");
  });

  it("normalizes Windows readlink targets and removes files with rmWithRetry", async () => {
    expect(
      normalizeReadlinkTarget("\\\\?\\C:\\Users\\Alice\\current", "win32"),
    ).toBe("C:\\Users\\Alice\\current");
    expect(
      normalizeReadlinkTarget("\\\\?\\UNC\\fileserver\\share\\dir", "win32"),
    ).toBe("\\\\fileserver\\share\\dir");
    expect(normalizeReadlinkTarget("/Users/alice/current", "darwin")).toBe(
      "/Users/alice/current",
    );

    const tmp = await mkdtemp(path.join(os.tmpdir(), "om-rm-retry-"));
    try {
      const nested = path.join(tmp, "dir", "readonly.txt");
      await mkdir(path.dirname(nested), { recursive: true });
      await writeFile(nested, "data", "utf8");
      await rmWithRetry(path.join(tmp, "dir"), {
        recursive: true,
        force: true,
      });
      await expect(stat(path.join(tmp, "dir"))).rejects.toThrow();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("parses SDDL DACL flags, ACE types, SID aliases, and write rights", () => {
    const privateAcl = parseSddlAcl(
      [
        "grants",
        "D:P(A;OICI;FA;;;S-1-5-21-100-200-300-1001)(A;OICI;FA;;;SY)",
      ].join("\r\n"),
    );
    expect(privateAcl).toEqual({
      daclPresent: true,
      daclProtected: true,
      noAccessControl: false,
      ownerSid: null,
      aces: [
        {
          type: "A",
          flags: ["OI", "CI"],
          inherited: false,
          deny: false,
          rights: "FA",
          sid: "S-1-5-21-100-200-300-1001",
          hasWriteRights: true,
        },
        {
          type: "A",
          flags: ["OI", "CI"],
          inherited: false,
          deny: false,
          rights: "FA",
          sid: "S-1-5-18",
          hasWriteRights: true,
        },
      ],
    });

    // Windows D:\ drive-letter path header (e.g. GitHub Actions D:\a\_temp) must NOT be parsed as SDDL `D:`.
    const dDriveAcl = parseSddlAcl(
      [
        "D:\\a\\_temp\\secret.json",
        `D:P(A;;FA;;;S-1-5-21-100-200-300-1001)(A;;FA;;;SY)(A;;FR;;;PU)(A;;FR;;;LG)`,
      ].join("\r\n"),
    );
    expect(dDriveAcl.daclProtected).toBe(true);
    expect(dDriveAcl.aces.map((ace) => ace.sid)).toEqual([
      "S-1-5-21-100-200-300-1001",
      "S-1-5-18",
      "S-1-5-32-547",
      "LG",
    ]);

    const binDirAcl = parseSddlAcl(
      "O:BAD:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;S-1-5-21-100-200-300-1001)(A;OICIID;0x1200a9;;;BU)(D;;FW;;;WD)",
    );
    expect(binDirAcl.ownerSid).toBe("S-1-5-32-544");
    expect(binDirAcl.daclProtected).toBe(false);
    expect(binDirAcl.aces[2]?.inherited).toBe(true);
    expect(binDirAcl.aces[3]?.sid).toBe("S-1-5-32-545");
    expect(binDirAcl.aces[3]?.hasWriteRights).toBe(false);
    expect(binDirAcl.aces[4]?.deny).toBe(true);
    expect(binDirAcl.aces[4]?.sid).toBe("S-1-1-0");
    expect(binDirAcl.aces[4]?.hasWriteRights).toBe(true);
  });

  it("extracts explicit foreign SIDs and builds unelevated-safe single-call icacls args", () => {
    const userSid = "S-1-5-21-100-200-300-1001";
    const sddl = `secret.json\r\nD:AI(D;;FR;;;BU)(A;;FA;;;WD)(A;;FA;;;BA)(A;;FA;;;S-1-5-21-1-2-3-9999)(A;;FA;;;${userSid})(A;OICIID;FA;;;AU)(A;OICIID;FA;;;SY)\r\n`;
    expect(
      extractForeignExplicitSidsFromSddl(sddl, [userSid, "S-1-5-18"]),
    ).toEqual([
      "S-1-5-32-545",
      "S-1-1-0",
      "S-1-5-32-544",
      "S-1-5-21-1-2-3-9999",
    ]);
    // Falls back cleanly when SDDL is missing or malformed.
    expect(
      extractForeignExplicitSidsFromSddl("garbage", [userSid, "S-1-5-18"]),
    ).toEqual([...DEFAULT_WINDOWS_FOREIGN_REMOVE_SIDS]);
    expect(
      extractForeignExplicitSidsFromSddl("D:P(unclosed", [userSid, "S-1-5-18"]),
    ).toEqual([...DEFAULT_WINDOWS_FOREIGN_REMOVE_SIDS]);

    const fileArgs = buildWindowsPrivateIcaclsArgs(
      "C:\\data\\secret.json",
      "file",
      userSid,
      ["S-1-1-0", "S-1-5-32-545"],
    );
    expect(fileArgs).toEqual([
      "C:\\data\\secret.json",
      "/inheritance:r",
      "/remove:d",
      `*${userSid}`,
      "/remove:d",
      "*S-1-5-18",
      "/grant:r",
      `*${userSid}:F`,
      "/grant:r",
      "*S-1-5-18:F",
      "/remove",
      "*S-1-1-0",
      "/remove",
      "*S-1-5-32-545",
      "/L",
    ]);
    expect(fileArgs).not.toContain("/restore");

    const dirArgs = buildWindowsPrivateIcaclsArgs(
      "C:\\data\\priv-dir",
      "dir",
      userSid,
      ["S-1-5-32-544"],
    );
    expect(dirArgs).toContain(`*${userSid}:(OI)(CI)F`);
    expect(dirArgs).toContain("*S-1-5-18:(OI)(CI)F");
    expect(dirArgs).not.toContain("/restore");

    // Helper refuses to remove userSid or SYSTEM_SID even if passed as foreignSids.
    const guardedArgs = buildWindowsPrivateIcaclsArgs(
      "C:\\data\\secret.json",
      "file",
      userSid,
      [userSid, "S-1-5-18", "S-1-1-0"],
    );
    expect(guardedArgs.slice(guardedArgs.indexOf("/remove"))).toEqual([
      "/remove",
      "*S-1-1-0",
      "/L",
    ]);

    // assertSddlPrivateDacl accepts protected user+SY and rejects unprotected/foreign/alias/deny.
    expect(() =>
      assertSddlPrivateDacl(
        `secret.json\r\nD:PAI(A;;FA;;;${userSid})(A;;FA;;;SY)\r\n`,
        [userSid, "S-1-5-18"],
      ),
    ).not.toThrow();
    for (const badSddl of [
      `secret.json\r\nD:AI(A;;FA;;;${userSid})(A;;FA;;;SY)\r\n`,
      `secret.json\r\nD:P(A;;FA;;;${userSid})(A;;FA;;;SY)(A;;FR;;;LU)\r\n`,
      `secret.json\r\nD:P(A;;FA;;;${userSid})(A;;FA;;;SY)(A;;FR;;;ZZ)\r\n`,
      `secret.json\r\nD:P(D;;FR;;;${userSid})(A;;FA;;;SY)\r\n`,
      `secret.json\r\nD:P(A;;FA;;;SY)\r\n`,
      `secret.json\r\nD:P(A;ID;FA;;;${userSid})(A;;FA;;;SY)\r\n`,
    ]) {
      expect(() =>
        assertSddlPrivateDacl(badSddl, [userSid, "S-1-5-18"]),
      ).toThrow("fs_security_windows_acl_apply_failed");
    }
  });

  it("applies Windows ACLs via unelevated icacls /save + /inheritance:r and verifies via SDDL with memoization & owner checks", async () => {
    clearWindowsAclVerificationCache();
    const tmp = await mkdtemp(path.join(os.tmpdir(), "om-win-acl-"));
    try {
      const target = path.join(tmp, "张三-secret.json");
      await writeFile(target, "{}", "utf8");
      const userSid = "S-1-5-21-100-200-300-1001";
      let currentSddl = `张三-secret.json\r\nD:AI(A;;FA;;;WD)(D;;FR;;;BU)(A;;FA;;;BA)(A;;FA;;;${userSid})(A;;FA;;;SY)\r\n`;
      let currentOwner = userSid;
      let isElevated = false;
      let setOwnerCode = 0;
      let capturedApplyArgs: readonly string[] = [];
      const calls: Array<{
        cmd: string;
        args: readonly string[];
        env?: NodeJS.ProcessEnv;
      }> = [];

      const runner = async (
        cmd: string,
        args: readonly string[],
        env?: NodeJS.ProcessEnv,
      ) => {
        calls.push({ cmd, args, env });
        if (cmd === "whoami" && args[0] === "/user") {
          return { code: 0, stdout: `"PC\\张三","${userSid}"\r\n`, stderr: "" };
        }
        if (cmd === "whoami" && args[0] === "/groups") {
          const level = isElevated ? "S-1-16-12288" : "S-1-16-8192";
          return {
            code: 0,
            stdout: `"BUILTIN\\Administrators","Alias","S-1-5-32-544","..."\r\n"Label","Mandatory","${level}","..."\r\n`,
            stderr: "",
          };
        }
        if (cmd === "icacls" && args[1] === "/inheritance:r") {
          capturedApplyArgs = args;
          const isDir = args.some((a) => a.includes("(OI)(CI)F"));
          const inherit = isDir ? "OICI" : "";
          currentSddl = `${path.win32.basename(args[0])}\r\nD:P(A;${inherit};FA;;;${userSid})(A;${inherit};FA;;;SY)\r\n`;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "icacls" && args[1] === "/setowner") {
          expect(args[2]).toBe(`*${userSid}`);
          expect(args[3]).toBe("/L");
          return { code: setOwnerCode, stdout: "", stderr: "" };
        }
        if (cmd === "icacls" && args[1] === "/save") {
          expect(args[3]).toBe("/L");
          await writeFile(
            args[2],
            Buffer.from(`\uFEFF${currentSddl}`, "utf16le"),
          );
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "powershell.exe") {
          const encodedIdx = args.indexOf("-EncodedCommand");
          const decoded = Buffer.from(args[encodedIdx + 1], "base64").toString(
            "utf16le",
          );
          if (decoded.includes("GetOwner(")) {
            return { code: 0, stdout: `${currentOwner}\n`, stderr: "" };
          }
        }
        return { code: 1, stdout: "", stderr: "unexpected" };
      };

      // applyWindowsPrivateAcl works without SeRestorePrivilege (no /restore,
      // no powershell.exe) and tolerates best-effort /setowner failure.
      setOwnerCode = 5;
      await applyWindowsPrivateAcl(target, "file", {
        runWindowsCommand: runner,
      });
      expect(calls.some((c) => c.cmd === "powershell.exe")).toBe(false);
      expect(
        calls.some((c) => c.cmd === "icacls" && c.args[1] === "/restore"),
      ).toBe(false);
      expect(capturedApplyArgs).toEqual([
        path.win32.resolve(target),
        "/inheritance:r",
        "/remove:d",
        `*${userSid}`,
        "/remove:d",
        "*S-1-5-18",
        "/grant:r",
        `*${userSid}:F`,
        "/grant:r",
        "*S-1-5-18:F",
        "/remove",
        "*S-1-1-0",
        "/remove",
        "*S-1-5-32-545",
        "/remove",
        "*S-1-5-32-544",
        "/L",
      ]);
      await verifyWindowsPrivateAcl(target, "file", {
        runWindowsCommand: runner,
      });
      // Directory apply emits (OI)(CI)F inheritance flags and invalidates custom runner cache.
      const subDir = path.join(tmp, "priv-dir");
      await mkdir(subDir);
      currentSddl = `priv-dir\r\nD:AI(A;OICIID;FA;;;BA)\r\n`;
      await applyWindowsPrivateAcl(subDir, "dir", {
        runWindowsCommand: runner,
      });
      expect(capturedApplyArgs).toEqual([
        path.win32.resolve(subDir),
        "/inheritance:r",
        "/remove:d",
        `*${userSid}`,
        "/remove:d",
        "*S-1-5-18",
        "/grant:r",
        `*${userSid}:(OI)(CI)F`,
        "/grant:r",
        "*S-1-5-18:(OI)(CI)F",
        "/L",
      ]);
      // Symlinks are rejected before invoking icacls.
      const symPath = path.join(tmp, "sym-link");
      await symlink(target, symPath);
      const callsBeforeSym = calls.length;
      await expect(
        applyWindowsPrivateAcl(symPath, "file", { runWindowsCommand: runner }),
      ).rejects.toThrow("fs_security_reparse_point");
      expect(calls.length).toBe(callsBeforeSym);
      // Re-verify file cache hit on identical stat.
      currentSddl = `secret.json\r\nD:P(A;;FA;;;${userSid})(A;;FA;;;SY)\r\n`;
      clearWindowsAclVerificationCache();
      await verifyWindowsPrivateAcl(target, "file", {
        runWindowsCommand: runner,
      });
      const icaclsAfterFirst = calls.filter((c) => c.cmd === "icacls").length;
      // Second call on identical stat hits memoization cache (zero extra icacls spawns).
      await verifyWindowsPrivateAcl(target, "file", {
        runWindowsCommand: runner,
      });
      expect(calls.filter((c) => c.cmd === "icacls").length).toBe(
        icaclsAfterFirst,
      );

      // verifyOwner passes for userSid and rejects BA when unelevated.
      await verifyWindowsPrivateAcl(target, "file", {
        runWindowsCommand: runner,
        verifyOwner: true,
      });
      currentOwner = "S-1-5-32-544";
      clearWindowsAclVerificationCache();
      await expect(
        verifyWindowsPrivateAcl(target, "file", {
          runWindowsCommand: runner,
          verifyOwner: true,
        }),
      ).rejects.toThrow("fs_security_permissions_unsafe");

      // Elevated token accepts S-1-5-32-544 as Owner.
      isElevated = true;
      clearWindowsAclVerificationCache();
      await verifyWindowsPrivateAcl(target, "file", {
        runWindowsCommand: runner,
        verifyOwner: true,
      });

      // Inherited ACLs fail by default, pass when allowInheritedFromPrivateParent is true.
      currentSddl = `secret.json\r\nD:AI(A;ID;FA;;;${userSid})(A;ID;FA;;;SY)\r\n`;
      clearWindowsAclVerificationCache();
      await expect(
        verifyWindowsPrivateAcl(target, "file", { runWindowsCommand: runner }),
      ).rejects.toThrow("fs_security_permissions_unsafe");
      await verifyWindowsPrivateAcl(target, "file", {
        runWindowsCommand: runner,
        allowInheritedFromPrivateParent: true,
      });

      // executable-dir allows BA/SY/userSid + RX for Users, but rejects foreign Write.
      currentSddl = `bin\r\nD:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${userSid})(A;OICIID;0x1200a9;;;BU)\r\n`;
      clearWindowsAclVerificationCache();
      await assertPrivateNode(target, {
        platform: "win32",
        expectedType: "file",
        forbiddenModeMask: 0o022,
        runWindowsCommand: runner,
      });
      currentSddl = `bin\r\nD:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${userSid})(A;OICIID;FW;;;WD)\r\n`;
      clearWindowsAclVerificationCache();
      await expect(
        verifyWindowsPrivateAcl(target, "dir", {
          mode: "executable-dir",
          runWindowsCommand: runner,
        }),
      ).rejects.toThrow("fs_security_permissions_unsafe");
    } finally {
      clearWindowsAclVerificationCache();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("win32 shell-free hooks & shell-words", () => {
  it("tokenizes quoted Windows command lines with spaces and backslashes", () => {
    const cmd = `${quoteWindowsArg("C:\\Program Files\\Memory Cloud\\node.exe")} ${quoteWindowsArg("C:\\Users\\Alice Smith\\recall-cli.cjs")} --inject-config ${quoteWindowsArg("C:\\Users\\Alice Smith\\.one-memory\\hooks\\cursor.json")}`;
    expect(shellWords(cmd)).toEqual([
      "C:\\Program Files\\Memory Cloud\\node.exe",
      "C:\\Users\\Alice Smith\\recall-cli.cjs",
      "--inject-config",
      "C:\\Users\\Alice Smith\\.one-memory\\hooks\\cursor.json",
    ]);
    expect(sameShellCommand(cmd, cmd.replace("C:\\Users", "c:\\users"))).toBe(
      false,
    );

    const wrapped = wrapWindowsHookCommand(
      "C:\\Program Files\\Memory Cloud\\Memory Cloud.exe",
      [
        "C:\\Users\\Alice%20Smith\\recall-cli.cjs",
        "--inject-config",
        "C:\\Users\\Alice Smith\\.one-memory\\hooks\\cursor-inject.json",
      ],
    );
    expect(wrapped).toBe(
      'cmd /d /s /c "set ELECTRON_RUN_AS_NODE=1&& "C:\\Program Files\\Memory Cloud\\Memory Cloud.exe" "C:\\Users\\Alice%%20Smith\\recall-cli.cjs" --inject-config "C:\\Users\\Alice Smith\\.one-memory\\hooks\\cursor-inject.json""',
    );
    expect(shellWords(wrapped)).toEqual([
      "cmd",
      "/d",
      "/s",
      "/c",
      "(",
      "set",
      "ELECTRON_RUN_AS_NODE=1",
      "&&",
      "C:\\Program Files\\Memory Cloud\\Memory Cloud.exe",
      "C:\\Users\\Alice%20Smith\\recall-cli.cjs",
      "--inject-config",
      "C:\\Users\\Alice Smith\\.one-memory\\hooks\\cursor-inject.json",
      ")",
    ]);
    expect(sameShellCommand(wrapped, wrapped)).toBe(true);
  });

  it("wraps non-node.exe Electron executables with ELECTRON_RUN_AS_NODE=1 across all Windows hooks", () => {
    const electronRuntime: RecallRuntime = {
      ...winRuntime(),
      runtimeCommand: "C:\\Program Files\\Memory Cloud\\Memory Cloud.exe",
    };
    const cursorLayout: RecallHostLayout = {
      hostId: "cursor",
      hostLabel: "Cursor",
      channel: "mcp",
      format: "json",
      containmentRoot: "C:\\Users\\Alice Smith\\.cursor",
      configPath: "C:\\Users\\Alice Smith\\.cursor\\mcp.json",
      skillPath: null,
      journalPath:
        "C:\\Users\\Alice Smith\\.cursor\\.one-memory\\recall-install.json",
    };
    const autoCmd = autoRecallCommand(cursorLayout, electronRuntime, "win32");
    expect(autoCmd).toContain("cmd /d /s /c");
    expect(autoCmd).toContain("set ELECTRON_RUN_AS_NODE=1&&");
    expect(namesAutoRecall(autoCmd ?? "", "cursor")).toBe(true);

    const capCmd = captureCommandFor(cursorLayout, electronRuntime, "win32");
    expect(capCmd).toContain("cmd /d /s /c");
    expect(capCmd).toContain("set ELECTRON_RUN_AS_NODE=1&&");
    expect(namesSyncNotify(capCmd, "cursor")).toBe(true);

    const agLayout: RecallHostLayout = {
      ...cursorLayout,
      hostId: "antigravity",
      hostLabel: "Antigravity",
      containmentRoot: "C:\\Users\\Alice Smith\\.gemini\\antigravity",
      configPath:
        "C:\\Users\\Alice Smith\\.gemini\\antigravity\\mcp_config.json",
      journalPath:
        "C:\\Users\\Alice Smith\\.gemini\\antigravity\\.one-memory\\recall-install.json",
    };
    const syncCmd = syncNotifyCommand(agLayout, electronRuntime, "win32");
    expect(syncCmd).toContain("cmd /d /s /c");
    expect(syncCmd).toContain("set ELECTRON_RUN_AS_NODE=1&&");

    const injCmd = injectionHookCommand(
      {
        runtimeCommand: electronRuntime.runtimeCommand,
        recallCliPath: electronRuntime.recallCliPath ?? "",
        discoveryPath: electronRuntime.discoveryPath,
        configPath:
          "C:\\Users\\Alice Smith\\.workbuddy\\hooks\\inject-config.json",
      },
      "win32",
    );
    expect(injCmd).toContain("cmd /d /s /c");
    expect(injCmd).toContain("set ELECTRON_RUN_AS_NODE=1&&");

    const cliSkill = renderSkillContent("cli", electronRuntime);
    expect(cliSkill).toContain("set ELECTRON_RUN_AS_NODE=1&&");
  });

  it("emits direct node --inject-config for auto-recall on win32 (zero sh -c)", () => {
    const runtime = winRuntime();
    const layout: RecallHostLayout = {
      hostId: "cursor",
      hostLabel: "Cursor",
      channel: "mcp",
      format: "json",
      containmentRoot: "C:\\Users\\Alice Smith\\.cursor",
      configPath: "C:\\Users\\Alice Smith\\.cursor\\mcp.json",
      skillPath: null,
      journalPath:
        "C:\\Users\\Alice Smith\\.cursor\\.one-memory\\recall-install.json",
    };
    const cmd = autoRecallCommand(layout, runtime, "win32");
    expect(cmd).not.toBeNull();
    if (cmd === null) throw new Error("expected autoRecallCommand");
    expect(cmd).not.toContain("sh -c");
    expect(cmd).toContain("--inject-config");
    expect(namesAutoRecall(cmd, "cursor")).toBe(true);
  });

  it("emits shell-free capture commands with or without custom dataDir on win32", () => {
    const runtime = winRuntime();
    const layout: RecallHostLayout = {
      hostId: "codex",
      hostLabel: "Codex",
      channel: "mcp",
      format: "toml",
      containmentRoot: "C:\\Users\\Alice Smith\\.codex",
      configPath: "C:\\Users\\Alice Smith\\.codex\\config.toml",
      skillPath: null,
      journalPath:
        "C:\\Users\\Alice Smith\\.codex\\.one-memory\\recall-install.json",
    };
    const withDataDir = captureCommandFor(layout, runtime, "win32");
    expect(withDataDir).not.toContain("sh -c");
    expect(withDataDir).toContain("--sync-notify-config");
    expect(namesSyncNotify(withDataDir, "codex")).toBe(true);

    if (!runtime.captureCommand) throw new Error("expected captureCommand");
    const directNoDataDir = failOpenHookCommand(
      runtime.captureCommand,
      "capture codex",
      "silent",
      undefined,
      "win32",
    );
    expect(directNoDataDir).toBe(
      'cmd /d /s /c ""C:\\Users\\Alice Smith\\AppData\\Local\\Memory Cloud\\current\\one-memory.exe" capture --fail-open codex"',
    );
    expect(namesCapture(directNoDataDir, "codex")).toBe(true);

    const directWithDataDir = failOpenHookCommand(
      runtime.captureCommand,
      "capture codex",
      "silent",
      "D:\\Custom Data\\mem",
      "win32",
    );
    expect(directWithDataDir).toBe(
      'cmd /d /s /c ""C:\\Users\\Alice Smith\\AppData\\Local\\Memory Cloud\\current\\one-memory.exe" capture --fail-open --data-dir "D:\\Custom Data\\mem" codex"',
    );
    expect(namesCapture(directWithDataDir, "codex")).toBe(true);

    const noSpacesNoDataDir = failOpenHookCommand(
      "C:\\OneMemory\\one-memory.exe",
      "capture codex",
      "silent",
      undefined,
      "win32",
    );
    expect(noSpacesNoDataDir).toBe(
      '"C:\\OneMemory\\one-memory.exe" capture --fail-open codex',
    );
    expect(namesCapture(noSpacesNoDataDir, "codex")).toBe(true);
  });

  it("plans Windows Antigravity hooks with owned config files and no sh -c", async () => {
    const runtime = winRuntime();
    const root = "C:\\Users\\Alice Smith\\.gemini\\antigravity";
    const layout: RecallHostLayout = {
      hostId: "antigravity",
      hostLabel: "Antigravity",
      channel: "mcp",
      format: "json",
      containmentRoot: root,
      configPath: `${root}\\mcp_config.json`,
      skillPath: null,
      journalPath: `${root}\\.one-memory\\recall-install.json`,
    };
    const files = await planAntigravityHooks(
      layout,
      runtime,
      async () => null,
      "win32",
    );
    const hooksFile = files.find((f) => f.kind === "merge");
    const ownedConfigs = files.filter((f) => f.kind === "owned");
    expect(hooksFile).toBeDefined();
    if (!hooksFile) throw new Error("expected hooksFile");
    expect(hooksFile.after).not.toContain("sh -c");
    expect(hooksFile.after).toContain("--inject-config");
    expect(hooksFile.after).toContain("--sync-notify-config");
    expect(ownedConfigs.length).toBeGreaterThanOrEqual(2);
    const expected = antigravityExpectedCommands(layout, runtime);
    expect(expected.some((c) => c.includes("--inject-config"))).toBe(true);
    expect(expected.some((c) => c.includes("--sync-notify-config"))).toBe(true);
  });

  it("plans Windows capture hook files with owned --capture-config JSON when dataDir is set", async () => {
    const runtime = winRuntime();
    const root = "C:\\Users\\Alice Smith\\.claude";
    const layout: RecallHostLayout = {
      hostId: "claude-code",
      hostLabel: "Claude Code",
      channel: "mcp",
      format: "json",
      containmentRoot: root,
      configPath: "C:\\Users\\Alice Smith\\.claude.json",
      skillPath: null,
      journalPath: `${root}\\.one-memory\\recall-install.json`,
    };
    const planned = await planCaptureFiles(
      layout,
      runtime,
      async () => null,
      "win32",
    );
    expect(
      planned.some(
        (f) => f.kind === "owned" && f.path.endsWith("sync-notify.json"),
      ),
    ).toBe(true);
    const settingsFile = planned.find((f) => f.kind === "merge");
    expect(settingsFile?.after).not.toContain("sh -c");
    expect(settingsFile?.after).toContain("--sync-notify-config");
  });

  it("emits shell-free WorkBuddy/CodeBuddy hooks and recognizes Windows bookkeeping paths", () => {
    const runtime = winRuntime();
    const root = "C:\\Users\\Alice Smith\\.workbuddy";
    const target: CodebuddyPluginTarget = {
      marketplaceName: "memory-cloud",
      pluginName: "memory-cloud",
      skillName: "memcloud-recall",
      version: "0.7.0",
      marketplaceRoot: `${root}\\plugins\\marketplaces\\memory-cloud`,
      cacheRoot: `${root}\\plugins\\cache\\memory-cloud`,
      installRoot: `${root}\\plugins\\cache\\memory-cloud\\memory-cloud\\0.7.0`,
      knownMarketplacesPath: `${root}\\plugins\\known_marketplaces.json`,
      installedPluginsPath: `${root}\\plugins\\installed_plugins.json`,
      settingsPath: `${root}\\settings.json`,
    };
    const injectConfigPath = `${target.installRoot}\\hooks\\inject-config.json`;
    const syncNotifyConfigPath = `${target.installRoot}\\hooks\\sync-notify-config.json`;
    if (!runtime.recallCliPath) throw new Error("expected recallCliPath");
    const injection = {
      runtimeCommand: runtime.runtimeCommand,
      recallCliPath: runtime.recallCliPath,
      discoveryPath: runtime.discoveryPath,
      dataDir: runtime.dataDir,
      configPath: injectConfigPath,
    };
    const cmd = injectionHookCommand(injection, "win32");
    expect(cmd).not.toContain("sh -c");
    expect(cmd).toContain("--inject-config");

    const hooksJson = JSON.parse(
      pluginHooksFile(
        {
          cliCommand: runtime.captureCommand,
          dataDir: runtime.dataDir,
          injection,
          syncNotifyConfigPath,
        },
        target,
        "win32",
      ),
    ) as { hooks: Record<string, unknown> };
    expect(JSON.stringify(hooksJson)).not.toContain("sh -c");
    expect(JSON.stringify(hooksJson)).toContain("--sync-notify-config");
    expect(JSON.stringify(hooksJson)).not.toContain("--capture-config");
    expect(JSON.stringify(hooksJson)).not.toContain("capture workbuddy");
    expect(
      isPluginCacheBookkeeping(
        target,
        `${target.cacheRoot}\\.in_use\\file.txt`,
      ),
    ).toBe(true);
    expect(
      isPluginCacheBookkeeping(
        target,
        `${target.installRoot}\\hooks\\inject-config.json`,
      ),
    ).toBe(false);
    expect(
      isPluginCacheBookkeeping(
        target,
        `${target.cacheRoot}\\memory-cloud\\0.7.0\\.orphaned_at`,
      ),
    ).toBe(true);
  });

  it("emits direct executable command for memmy-adapter claude-code on win32", () => {
    const cmd = claudeCodeHookCommand(
      "C:\\Program Files\\Memory Cloud\\one-memory.exe",
      "C:\\Users\\Alice Smith\\.memmy\\hooks\\claude-code.cjs",
      "node",
      "win32",
    );
    expect(cmd).not.toContain("/usr/bin/env");
    expect(cmd).toBe(
      '"C:\\Program Files\\Memory Cloud\\one-memory.exe" "C:\\Users\\Alice Smith\\.memmy\\hooks\\claude-code.cjs"',
    );
  });
});

describe("win32 paths, configs, CRLF & CLI wrapper execution", () => {
  it("normalizes Windows drive, UNC, and home directory workspace paths", () => {
    expect(
      resolveHostWorkspacePath({
        env: { USERPROFILE: "C:\\Users\\Alice Smith" },
        cwd: "c:\\users\\alice smith\\",
        home: "C:\\Users\\Alice Smith",
      }),
    ).toBeUndefined();
    expect(
      resolveHostWorkspacePath({
        env: { USERPROFILE: "C:\\Users\\Alice Smith" },
        cwd: "c:\\users\\alice smith\\repo\\",
        home: "C:\\Users\\Alice Smith",
      }),
    ).toBe("C:\\users\\alice smith\\repo");
    expect(
      resolveHostWorkspacePath({
        env: { USERPROFILE: "C:\\Users\\Alice Smith" },
        cwd: "d:\\Work\\Memory Cloud\\",
        home: "C:\\Users\\Alice Smith",
      }),
    ).toBe("D:\\Work\\Memory Cloud");
    expect(
      resolveHostWorkspacePath({
        env: {},
        cwd: "\\\\fileserver\\team\\repo\\",
        home: "C:\\Users\\Alice Smith",
      }),
    ).toBe("\\\\fileserver\\team\\repo");
    expect(
      resolveHostWorkspacePath({
        env: {},
        cwd: "C:\\",
        home: "C:\\Users\\Alice Smith",
      }),
    ).toBe("C:\\");
  });

  it("resolves cloud-config and auto-recall-dedupe dataDir from USERPROFILE", () => {
    expect(cloudDataDir({ USERPROFILE: "C:\\Users\\Alice Smith" })).toBe(
      "C:\\Users\\Alice Smith\\.memcloud-data",
    );
    expect(
      resolveDedupeDataDir(undefined, {
        USERPROFILE: "C:\\Users\\Alice Smith",
      }),
    ).toBe("C:\\Users\\Alice Smith\\.memcloud-data");
    expect(
      resolveDedupeDataDir("D:\\CustomData", {
        USERPROFILE: "C:\\Users\\Alice Smith",
      }),
    ).toBe("D:\\CustomData");
  });

  it("extracts workspace basename and avoids home path on Windows in auto-recall", async () => {
    const queries: string[] = [];
    const output = await runAutoRecall(
      JSON.stringify({
        hook_event_name: "sessionStart",
        cwd: "C:\\Users\\Alice Smith\\Projects\\My App\\",
        prompt: "What did we decide yesterday?",
      }),
      async (query) => {
        queries.push(query);
        return {
          stdout: JSON.stringify({ state: "empty", hits: [] }),
          exitCode: 0,
        };
      },
      { USERPROFILE: "C:\\Users\\Alice Smith" },
      "cursor",
    );
    expect(output.outcome).toBe("empty");
    expect(queries[0]).toBe("What did we decide yesterday?");

    const legacyCursor = await runAutoRecall(
      JSON.stringify({
        hook_event_name: "beforeSubmitPrompt",
        cwd: "C:\\Users\\Alice Smith\\Projects\\My App\\",
        prompt: "What did we decide yesterday?",
      }),
      async () => {
        throw new Error("should not call lookup");
      },
      { USERPROFILE: "C:\\Users\\Alice Smith" },
      "cursor",
    );
    expect(legacyCursor).toMatchObject({
      outcome: "skipped",
      stdout: '{"continue":true}\n',
    });
  });

  it("preserves CRLF line endings in dsh-patch, toml-mcp, and yaml-mcp", () => {
    const dshOriginal = "# Your patch layer\r\n[]\r\n";
    const dshPatched = putDshServer(dshOriginal, {
      command: "C:\\OneMemory\\one-memory.exe",
      args: ["mcp"],
      env: { ONE_MEMORY_HOST: "dsh" },
    });
    expect(dshPatched).toContain("\r\n");
    expect(dshPatched).not.toMatch(/[^\r]\n/);
    expect(readDshServer(dshPatched)?.command).toBe(
      "C:\\OneMemory\\one-memory.exe",
    );
    expect(removeDshServer(dshPatched)).toBe(dshOriginal);

    const tomlOriginal =
      'model = "gpt-5"\r\n\r\n[mcp_servers.existing]\r\ncommand = "echo"\r\n';
    const tomlDoc = parseTomlDocument(tomlOriginal);
    expect(tomlDoc.eol).toBe("\r\n");
    const tomlSerialized = serializeTomlDocument(tomlDoc);
    expect(tomlSerialized).toBe(tomlOriginal);

    const yamlOriginal = "other_key: 1\r\n";
    const yamlPatched = putYamlServer(yamlOriginal, "memory-cloud", {
      command: "C:\\OneMemory\\one-memory.exe",
      args: ["mcp"],
      env: {},
    });
    expect(yamlPatched).toContain("\r\n");
    expect(yamlPatched).not.toMatch(/[^\r]\n/);
    expect(readYamlServer(yamlPatched, "memory-cloud")?.command).toBe(
      "C:\\OneMemory\\one-memory.exe",
    );
    expect(removeYamlServer(yamlPatched, "memory-cloud")).toBe(yamlOriginal);
  });

  it("renders Windows Pi SKILL.md without POSIX sh line continuations", () => {
    const runtime = winRuntime();
    const skill = renderSkillContent("cli", runtime);
    expect(skill).toContain("```cmd");
    expect(skill).toContain(
      '--discovery "C:\\Users\\Alice Smith\\.one-memory\\integrations\\cursor-broker.json"',
    );
    expect(skill).toContain('--workspace-path "."');
    expect(skill).not.toContain('ELECTRON_RUN_AS_NODE="1" \\');
  });

  it("runs recall-cli fail-open wrapper modes (--inject-config, --capture-config)", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "om-win-recall-cli-"));
    try {
      const injectCfg = path.join(tmp, "antigravity-inject.json");
      await writeFile(
        injectCfg,
        JSON.stringify({
          schemaVersion: 1,
          mode: "inject",
          host: "antigravity",
          env: {
            ELECTRON_RUN_AS_NODE: "1",
            ONE_MEMORY_HOST: "antigravity",
          },
        }),
      );
      const recallCliDist = path.resolve(process.cwd(), "dist/recall-cli.cjs");
      // Missing discovery triggers fail-open empty Antigravity JSON `{}\n` and exit 0.
      const res = spawnSync(
        process.execPath,
        [recallCliDist, "--inject-config", injectCfg],
        {
          input: JSON.stringify({ prompt: "hello" }),
          env: { HOME: tmp },
          encoding: "utf8",
        },
      );
      expect(res.status).toBe(0);
      expect(res.stdout).toBe("{}\n");

      const captureCfg = path.join(tmp, "capture.json");
      await writeFile(
        captureCfg,
        JSON.stringify({
          schemaVersion: 1,
          mode: "capture",
          host: "codex",
          captureCommand: "/nonexistent/one-memory-binary-for-test",
          env: { ONE_MEMORY_DATA_DIR: path.join(tmp, "data") },
        }),
      );
      const capRes = spawnSync(
        process.execPath,
        [recallCliDist, "--capture-config", captureCfg],
        {
          input: JSON.stringify({ event: "Stop" }),
          env: { HOME: tmp },
          encoding: "utf8",
        },
      );
      expect(capRes.status).toBe(0);

      for (const host of ["workbuddy", "codex", "cursor", "antigravity"]) {
        const notifyCfg = path.join(tmp, `${host}-notify.json`);
        await writeFile(
          notifyCfg,
          JSON.stringify({
            schemaVersion: 1,
            mode: "sync-notify",
            host,
            env: { ONE_MEMORY_DATA_DIR: path.join(tmp, "data") },
          }),
        );
        const notifyRes = spawnSync(
          process.execPath,
          [recallCliDist, "--sync-notify-config", notifyCfg],
          {
            input: JSON.stringify({ session_id: "s1" }),
            env: { HOME: tmp },
            encoding: "utf8",
          },
        );
        expect(notifyRes.status).toBe(0);
        expect(notifyRes.stdout).toBe(host === "antigravity" ? "{}\n" : "");
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("resolves Antigravity standalone .mjs runtime helper cross-platform", async () => {
    const commonPath = path.resolve(
      process.cwd(),
      "../../..",
      "plugins/antigravity/scripts/memory-cloud-common.mjs",
    );
    const common = (await import(pathToFileURL(commonPath).href)) as {
      resolveHomeDir: (env: Record<string, string | undefined>) => string;
      candidateRuntimeRoots: (options: {
        platform: NodeJS.Platform;
        env: Record<string, string | undefined>;
      }) => string[];
    };
    expect(
      common.resolveHomeDir({ USERPROFILE: "C:\\Users\\Alice Smith" }),
    ).toBe("C:\\Users\\Alice Smith");
    const winRoots = common.candidateRuntimeRoots({
      platform: "win32",
      env: {
        LOCALAPPDATA: "C:\\Users\\Alice Smith\\AppData\\Local",
        USERPROFILE: "C:\\Users\\Alice Smith",
      },
    });
    expect(
      winRoots.some(
        (entry) => entry.includes("Memory Cloud") && entry.includes("current"),
      ),
    ).toBe(true);

    // Smoke-run hook script in fail-open mode with isolated missing runtime.
    const hookScript = path.resolve(
      process.cwd(),
      "../../..",
      "plugins/antigravity/scripts/memory-cloud-hook.mjs",
    );
    const tmp = await mkdtemp(path.join(os.tmpdir(), "om-ag-mjs-"));
    try {
      await mkdir(tmp, { recursive: true });
      const res = spawnSync(process.execPath, [hookScript, "inject"], {
        input: JSON.stringify({ prompt: "hello" }),
        env: { HOME: tmp, PATH: "" },
        encoding: "utf8",
      });
      expect(res.status).toBe(0);
      expect(res.stdout.trim()).toBe("{}");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("classifies user edits to Windows Antigravity hook config files as modified", async () => {
    const runtime = winRuntime();
    const root = "C:\\Users\\Alice Smith\\.gemini\\antigravity";
    const layout: RecallHostLayout = {
      hostId: "antigravity",
      hostLabel: "Antigravity",
      channel: "mcp",
      format: "json",
      containmentRoot: root,
      configPath: `${root}\\mcp_config.json`,
      skillPath: null,
      journalPath: `${root}\\.one-memory\\recall-install.json`,
    };
    const injectPath = injectHookConfigPath(layout, "win32");
    const expectedInject = renderInjectHookConfig(layout, runtime);
    const expectedStop = renderSyncNotifyHookConfig(layout, runtime);
    const files = await planAntigravityHooks(
      layout,
      runtime,
      async () => null,
      "win32",
    );
    const hooksJson = files.find((f) => f.kind === "merge")?.after ?? "{}";
    const stopPath =
      files.find((f) => f.path.endsWith("sync-notify.json"))?.path ?? "";

    const editedInject = expectedInject.replace("antigravity", "custom-host");
    const journal = {
      capture_hooks: [
        {
          path: `${root.toLowerCase()}\\hooks.json`,
          commands: antigravityExpectedCommands(layout, runtime),
          hash: createHash("sha256").update(hooksJson).digest("hex"),
        },
        {
          path: injectPath.toLowerCase(),
          hash: createHash("sha256").update(expectedInject).digest("hex"),
        },
        {
          path: stopPath,
          hash: createHash("sha256").update(expectedStop).digest("hex"),
        },
      ],
    };

    const readMock =
      (injectBody: string) =>
      async (target: string): Promise<string | null> => {
        if (sameNormalizedPath(target, `${root}\\hooks.json`)) return hooksJson;
        if (sameNormalizedPath(target, injectPath)) return injectBody;
        if (sameNormalizedPath(target, stopPath)) return expectedStop;
        return null;
      };

    expect(
      await antigravityHooksDrift(
        layout,
        runtime,
        journal,
        readMock(expectedInject),
      ),
    ).toBe("in_sync");
    // User edited antigravity-inject.json -> must report "modified", never "stale".
    expect(
      await antigravityHooksDrift(
        layout,
        runtime,
        journal,
        readMock(editedInject),
      ),
    ).toBe("modified");
    // Unedited file matching recorded hash with moved runtime -> "stale".
    expect(
      await antigravityHooksDrift(
        layout,
        {
          ...runtime,
          discoveryPath: "C:\\Users\\Alice Smith\\.one-memory\\new-broker.json",
        },
        journal,
        readMock(expectedInject),
      ),
    ).toBe("stale");
  });

  it("verifies WorkBuddy hooks/inject-config.json & capture-config.json in pluginHooksDrift", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "om-wb-drift-"));
    try {
      const wbDir = path.join(tmp, ".workbuddy");
      const binDir = path.join(tmp, "bin");
      await mkdir(wbDir, { recursive: true });
      await mkdir(binDir, { recursive: true });
      const nodeBin = path.join(binDir, "node");
      const mcpEntry = path.join(binDir, "mcp.cjs");
      const recallCli = path.join(binDir, "recall-cli.cjs");
      await writeFile(nodeBin, "#!/bin/sh\n", { mode: 0o700 });
      await writeFile(mcpEntry, "// mcp\n", "utf8");
      await writeFile(recallCli, "// recall\n", "utf8");
      const layout = workbuddyLayout(wbDir);
      const runtime: RecallRuntime = {
        runtimeCommand: nodeBin,
        mcpEntryPath: mcpEntry,
        recallCliPath: recallCli,
        captureCommand: "C:\\Program Files\\Memory Cloud\\core\\one-memory.exe",
        discoveryPath: "C:\\Users\\Alice Smith\\.one-memory\\broker.json",
        dataDir: "C:\\Users\\Alice Smith\\.one-memory\\data",
      };
      const plan = await planRecallInstall(layout, runtime);
      await applyRecallInstall(plan);
      expect((await checkSkillDrift(layout, runtime))?.state).toBe("in_sync");

      // Changing discoveryPath changes hooks/inject-config.json while hooks.json stays static.
      const movedRuntime: RecallRuntime = {
        ...runtime,
        discoveryPath: "C:\\Users\\Alice Smith\\.one-memory\\moved-broker.json",
      };
      expect((await checkSkillDrift(layout, movedRuntime))?.state).toBe(
        "stale",
      );

      // Journal-less Windows hooks.json using --inject-config & capture --fail-open workbuddy
      // is still recognized as stale rather than modified.
      const installRoot = layout.plugin?.installRoot ?? "";
      const hooksJsonPath = path.join(installRoot, "hooks", "hooks.json");
      await writeFile(
        hooksJsonPath,
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: "command",
                    command:
                      'cmd /d /s /c ""C:\\Program Files\\node.exe" "C:\\recall-cli.cjs" --inject-config "C:\\hooks\\inject-config.json""',
                  },
                ],
              },
            ],
            UserPromptSubmit: [
              {
                hooks: [
                  {
                    type: "command",
                    command:
                      'cmd /d /s /c ""C:\\Program Files\\node.exe" "C:\\recall-cli.cjs" --inject-config "C:\\hooks\\inject-config.json""',
                  },
                ],
              },
            ],
            Stop: [
              {
                hooks: [
                  {
                    type: "command",
                    command:
                      'cmd /d /s /c ""C:\\Program Files\\one-memory.exe" capture --fail-open workbuddy"',
                  },
                ],
              },
            ],
          },
        }),
        "utf8",
      );
      await rm(layout.journalPath, { force: true });
      expect((await checkSkillDrift(layout, runtime))?.state).toBe("stale");

      // Re-install cleanly, then edit hooks/inject-config.json by hand -> "modified".
      await applyRecallInstall(
        await planRecallInstall(layout, runtime, { takeover: true }),
      );
      const injectConfig = path.join(
        installRoot,
        "hooks",
        "inject-config.json",
      );
      await writeFile(injectConfig, '{"edited":true}\n', "utf8");
      expect((await checkSkillDrift(layout, runtime))?.state).toBe("modified");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("removes orphaned *-capture.json when upgrading from dataDir set to unset and rejects symlinked hook configs", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "om-orphan-cap-"));
    try {
      const codexDir = path.join(tmp, ".codex");
      await mkdir(codexDir, { recursive: true });
      const layout = codexLayout(codexDir);
      const runtimeWithDataDir: RecallRuntime = {
        runtimeCommand: "C:\\Program Files\\Memory Cloud\\node.exe",
        mcpEntryPath: "C:\\Program Files\\Memory Cloud\\host-bridge\\mcp.cjs",
        recallCliPath:
          "C:\\Program Files\\Memory Cloud\\host-bridge\\recall-cli.cjs",
        captureCommand: "C:\\Program Files\\Memory Cloud\\core\\one-memory.exe",
        discoveryPath: "C:\\Users\\Alice Smith\\.one-memory\\broker.json",
        dataDir: "C:\\Users\\Alice Smith\\.one-memory\\data",
      };
      await applyRecallInstall(
        await planRecallInstall(layout, runtimeWithDataDir),
      );
      const notifyCfgPath = path.join(
        codexDir,
        ".one-memory",
        "hooks",
        "codex-sync-notify.json",
      );
      expect(await readFile(notifyCfgPath, "utf8")).toContain(
        "ONE_MEMORY_DATA_DIR",
      );

      // Simulate an earlier install that journaled codex-capture.json; upgrading removes it cleanly.
      const orphanPath = path.join(
        codexDir,
        ".one-memory",
        "hooks",
        "codex-capture.json",
      );
      const legacyDigest = createHash("sha256")
        .update('{"legacy":true}\n')
        .digest("hex");
      await writeFile(orphanPath, '{"legacy":true}\n', "utf8");
      const journal = JSON.parse(await readFile(layout.journalPath, "utf8")) as {
        capture_hooks: Array<{
          path: string;
          command: string;
          kind?: string;
          created?: boolean;
          previous?: string | null;
          hash: string;
        }>;
      };
      journal.capture_hooks.push({
        path: orphanPath,
        command: "legacy",
        kind: "owned",
        created: true,
        previous: null,
        hash: legacyDigest,
      });
      await writeFile(layout.journalPath, JSON.stringify(journal, null, 2));

      const runtimeNoDataDir: RecallRuntime = {
        ...runtimeWithDataDir,
        dataDir: undefined,
      };
      await applyRecallInstall(
        await planRecallInstall(layout, runtimeNoDataDir),
      );
      await expect(stat(orphanPath)).rejects.toThrow();

      // A user-edited orphaned file must be preserved!
      await writeFile(orphanPath, '{"userEdited":true}\n', "utf8");
      const journalEdited = JSON.parse(
        await readFile(layout.journalPath, "utf8"),
      ) as {
        capture_hooks: Array<{
          path: string;
          command: string;
          kind?: string;
          created?: boolean;
          previous?: string | null;
          hash: string;
        }>;
      };
      journalEdited.capture_hooks.push({
        path: orphanPath,
        command: "legacy",
        kind: "owned",
        created: true,
        previous: null,
        hash: legacyDigest,
      });
      await writeFile(
        layout.journalPath,
        JSON.stringify(journalEdited, null, 2),
      );
      await applyRecallInstall(
        await planRecallInstall(layout, runtimeNoDataDir),
      );
      expect(await readFile(orphanPath, "utf8")).toBe('{"userEdited":true}\n');

      // readHookConfigFile rejects symlinks and world-writable files.
      const realCfg = path.join(tmp, "real-inject.json");
      const linkCfg = path.join(tmp, "link-inject.json");
      await writeFile(
        realCfg,
        JSON.stringify({ schemaVersion: 1, mode: "inject", host: "codex" }),
        { mode: 0o600 },
      );
      expect(await readHookConfigFile(realCfg)).not.toBeNull();
      await symlink(realCfg, linkCfg);
      expect(await readHookConfigFile(linkCfg)).toBeNull();
      if (process.platform !== "win32") {
        await chmod(realCfg, 0o666);
        expect(await readHookConfigFile(realCfg)).toBeNull();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
