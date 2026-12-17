import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveHomeDirectory } from "@one-memory/runtime-control";
import { describe, expect, it } from "vitest";
import { cliCompanionLinkNames } from "./cli.js";
import { isClientInstalled } from "./client-installation.js";
import { browserOpenInvocation } from "./cloud-login-command.js";
import { resolveInstalledDataDir } from "./install-receipt.js";
import {
  installManagedCliLink,
  planManagedCliLink,
  removeManagedCliLink,
} from "./managed-cli-link.js";
import { openBrowser } from "./ui-session.js";

describe("win32 CLI integration & helpers", () => {
  it("plans, installs, verifies, and removes Windows .cmd CLI shims", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "om-win-cli-link-"));
    try {
      const installRoot = path.join(tmp, "OneMemory");
      const binDir = path.join(installRoot, "bin");
      const targetPath = path.join(
        installRoot,
        "current",
        "bin",
        "one-memory.cmd",
      );
      const linkPath = path.join(binDir, "memcloud.cmd");
      await mkdir(path.dirname(targetPath), { recursive: true });
      await writeFile(targetPath, "@echo off\r\n");

      const basePlan = {
        schema_version: 1 as const,
        platform: "win32" as const,
        home: tmp,
        install_root: installRoot,
        bin_directory: binDir,
        status: "create" as const,
        blocked_reason: null,
        link_path: linkPath,
        target_path: targetPath,
      };

      const plan = await planManagedCliLink(basePlan, "memcloud");
      expect(plan.status).toBe("create");

      await installManagedCliLink(plan);
      const shimText = await readFile(linkPath, "utf8");
      expect(shimText).toContain("@echo off");
      expect(shimText).toContain("ONE_MEMORY_INSTALL_ROOT");
      expect(shimText).toContain("node.exe");
      expect(shimText).toContain("memcloud.cjs");
      expect(shimText).not.toContain("call ");
      expect(shimText).toContain("%*");

      const present = await planManagedCliLink(basePlan, "memcloud");
      expect(present.status).toBe("present");

      const removed = await removeManagedCliLink(present);
      expect(removed).toBe("removed");
      await expect(readFile(linkPath, "utf8")).rejects.toThrow();

      await mkdir(binDir, { recursive: true });
      await writeFile(linkPath, "@echo foreign\r\n");
      const unmanaged = await planManagedCliLink(basePlan, "memcloud");
      expect(unmanaged.status).toBe("blocked");
      expect(unmanaged.blocked_reason).toBe("cli_alias_unmanaged");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("extracts Windows companion link names stripping .cmd", () => {
    expect(
      cliCompanionLinkNames({
        link_path: "C:\\Users\\Alice Smith\\.memcloud\\bin\\one-memory.cmd",
        platform: "win32",
      }),
    ).toEqual(["memcloud"]);
    expect(
      cliCompanionLinkNames({
        link_path: "C:\\Users\\Alice Smith\\.memcloud\\bin\\memcloud.cmd",
        platform: "win32",
      }),
    ).toEqual([]);
  });

  it("uses PowerShell Start-Process via env var on win32 and rejects non-http(s) URLs", async () => {
    expect(
      browserOpenInvocation("https://example.com/auth?a=1&b=2", "win32"),
    ).toEqual({
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Start-Process -FilePath $env:MEMCLOUD_OPEN_URL",
      ],
      env: { MEMCLOUD_OPEN_URL: "https://example.com/auth?a=1&b=2" },
    });
    expect(() => browserOpenInvocation("javascript:alert(1)", "win32")).toThrow(
      "browser_url_invalid",
    );
    expect(() =>
      browserOpenInvocation("https://example.com/a\ncalc", "win32"),
    ).toThrow("browser_url_invalid");

    const calls: Array<{ command: string; url: string }> = [];
    const opened = await openBrowser("https://example.com/login?x=1&y=2", {
      platform: "win32",
      run: async (command: string, url: string) => {
        calls.push({ command, url });
        return true;
      },
    });
    expect(opened).toBe(true);
    expect(calls).toEqual([
      {
        command: "powershell.exe",
        url: "https://example.com/login?x=1&y=2",
      },
    ]);
    await expect(
      openBrowser("file:///C:/Windows/System32/calc.exe", {
        platform: "win32",
      }),
    ).resolves.toBe(false);
  });

  it("resolves installed dataDir from USERPROFILE or HOMEDRIVE+HOMEPATH", async () => {
    const tmpUserProfile = await mkdtemp(
      path.join(os.tmpdir(), "om-win-receipt-"),
    );
    try {
      const receiptDir = path.join(tmpUserProfile, ".memcloud-data");
      const dataDir = path.join(tmpUserProfile, "CustomData");
      await mkdir(receiptDir, { recursive: true });
      await writeFile(
        path.join(receiptDir, "cli-install.json"),
        JSON.stringify({
          schema_version: 1,
          data_dir: dataDir,
          install_root: tmpUserProfile,
          home: tmpUserProfile,
          created_at: "2026-12-09T00:00:00Z",
        }),
      );
      expect(
        await resolveInstalledDataDir({ USERPROFILE: tmpUserProfile }),
      ).toBe(dataDir);
      expect(
        resolveHomeDirectory({ HOMEDRIVE: "D:", HOMEPATH: "\\Users\\Alice" }),
      ).toBe("D:\\Users\\Alice");
    } finally {
      await rm(tmpUserProfile, { recursive: true, force: true });
    }
  });

  it("detects installed Windows clients via case-insensitive Path and LOCALAPPDATA Programs", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "om-win-clients-detect-"));
    try {
      const binDir = path.join(tmp, "bin");
      await mkdir(binDir, { recursive: true });
      await writeFile(path.join(binDir, "codex.CMD"), "@echo off\r\n");

      const localAppData = path.join(tmp, "LocalAppData");
      const cursorExe = path.join(
        localAppData,
        "Programs",
        "cursor",
        "Cursor.exe",
      );
      await mkdir(path.dirname(cursorExe), { recursive: true });
      await writeFile(cursorExe, "");

      const codexHost = {
        hostId: "codex",
        label: "Codex",
        layout: {} as never,
        presencePath: path.join(tmp, ".codex-missing"),
      };
      const cursorHost = {
        hostId: "cursor",
        label: "Cursor",
        layout: {} as never,
        presencePath: path.join(tmp, ".cursor-missing"),
      };

      expect(
        await isClientInstalled(
          codexHost,
          tmp,
          { Path: binDir, PATHEXT: ".COM;.EXE;.CMD;.PS1" },
          "win32",
        ),
      ).toBe(true);

      expect(
        await isClientInstalled(
          cursorHost,
          tmp,
          { localappdata: localAppData, path: "" },
          "win32",
        ),
      ).toBe(true);

      const programFilesDir = path.join(tmp, "ProgFiles");
      const noomyExe = path.join(programFilesDir, "Noomy", "Noomy.exe");
      await mkdir(path.dirname(noomyExe), { recursive: true });
      await writeFile(noomyExe, "");
      const noomyHost = {
        hostId: "n-code",
        label: "Noomy",
        layout: {} as never,
        presencePath: path.join(tmp, ".noomy-missing"),
      };
      expect(
        await isClientInstalled(
          noomyHost,
          tmp,
          { LOCALAPPDATA: localAppData, PROGRAMFILES: programFilesDir },
          "win32",
        ),
      ).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("escapes % in non-default Windows .cmd shims and enforces bounded-file Windows ACL policy", async () => {
    const { windowsCliShimContent } = await import("./managed-cli-link.js");
    const shim = windowsCliShimContent(
      "C:\\Users\\A%TEMP%B\\Memory Cloud",
      "C:\\Tools\\bin",
      "C:\\Users\\A%TEMP%B\\Memory Cloud\\current\\bin\\memcloud.cmd",
    );
    expect(shim).toContain(
      "ONE_MEMORY_INSTALL_ROOT=C:\\Users\\A%%TEMP%%B\\Memory Cloud",
    );
    expect(shim).toContain("%%TEMP%%");
    expect(shim).toContain("node.exe");
    expect(shim).toContain("memcloud.cjs");
    expect(shim).not.toContain("call ");

    const { assertUserOwnedSddlNoForeignExposure, readBoundedFile } =
      await import("./bounded-file.js");
    const userSid = "S-1-5-21-1000-2000-3000-1001";
    expect(() =>
      assertUserOwnedSddlNoForeignExposure(
        `O:${userSid}D:(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${userSid})`,
        { userSid },
      ),
    ).not.toThrow();
    expect(() =>
      assertUserOwnedSddlNoForeignExposure(
        `O:${userSid}D:(A;ID;FA;;;SY)(A;ID;0x1200a9;;;BU)(A;ID;FA;;;${userSid})`,
        { userSid },
      ),
    ).toThrow("fs_security_permissions_unsafe");

    const tmp = await mkdtemp(path.join(os.tmpdir(), "om-bounded-win-"));
    try {
      const secretFile = path.join(tmp, "api-key.txt");
      await writeFile(secretFile, "sk-test-123\n", { mode: 0o600 });
      const content = await readBoundedFile(secretFile, 1024, {
        platform: "win32",
        ownerOnly: true,
        verifyWindowsAcl: async () => undefined,
      });
      expect(content?.toString("utf8")).toBe("sk-test-123\n");

      const rejected = await readBoundedFile(secretFile, 1024, {
        platform: "win32",
        ownerOnly: true,
        verifyWindowsAcl: async () => {
          throw new Error("fs_security_permissions_unsafe");
        },
      });
      expect(rejected).toBeNull();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
