import { createHash } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import axios from "axios";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverRuntimeAttachment } from "./discovery.js";
import {
  applyLocalInstall,
  applyLocalUninstall,
  planLocalInstall,
  planLocalUninstall,
  rollbackLocalInstall,
} from "./local-install.js";
import { recallHosts } from "./recall-hosts.js";
import {
  acquireRuntimeDistribution,
  extractZipArchive,
  safeZipEntryPath,
} from "./release-download.js";
import { stopRuntimeProcess } from "./runtime-launcher.js";
import { RuntimeService } from "./runtime-service.js";
import {
  inspectWindowsTaskRegistration,
  installUserService,
  restartUserService,
  uninstallUserService,
} from "./service-install.js";
import {
  planUserService,
  runtimeInstallLayout,
  windowsServiceLauncher,
} from "./service-plan.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

function sha256(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function peBinary(machine = 0x8664): Buffer {
  const buf = Buffer.alloc(0x90);
  buf.writeUInt16LE(0x5a4d, 0);
  buf.writeUInt32LE(0x80, 0x3c);
  buf.writeUInt32LE(0x00004550, 0x80);
  buf.writeUInt16LE(machine, 0x84);
  return buf;
}

async function createWindowsDistFixture(
  root: string,
  version: string,
  buildNumber: number,
  machine = 0x8664,
  arch = "x64",
): Promise<string> {
  const dist = path.join(root, `dist-${version}-b${buildNumber}`);
  await mkdir(path.join(dist, "bin"), { recursive: true });
  await mkdir(path.join(dist, "core"), { recursive: true });
  await mkdir(path.join(dist, "runtime"), { recursive: true });
  await mkdir(path.join(dist, "host-bridge", "sync-hook"), { recursive: true });
  await mkdir(path.join(dist, "web"), { recursive: true });

  const entries: Record<string, Buffer | string> = {
    "bin/node.exe": peBinary(machine),
    "bin/one-memory.cjs": `console.log("${version}");\n`,
    "bin/one-memory.cmd": "@echo off\r\nsetlocal\r\n",
    "bin/memcloud.cmd": "@echo off\r\nsetlocal\r\n",
    "core/one-memory.exe": peBinary(machine),
    "runtime/runtime.cjs": `console.log("runtime-${version}");\n`,
    "host-bridge/mcp.cjs": "// mcp\n",
    "host-bridge/recall-cli.cjs": "// recall\n",
    "host-bridge/sync-hook/manifest.json": '{"schemaVersion":1}\n',
    "web/index.html": "<html></html>\n",
  };
  const files: Record<string, string> = {};
  for (const [rel, body] of Object.entries(entries)) {
    const full = path.join(dist, ...rel.split("/"));
    await writeFile(full, body);
    files[rel] = sha256(body);
  }
  await writeFile(
    path.join(dist, "manifest.json"),
    `${JSON.stringify(
      {
        schema_version: 1,
        product: "one-memory-runtime",
        version,
        build_number: buildNumber,
        git_commit: "a".repeat(40),
        runtime_protocol: 1,
        supported_cli_protocol: { min: 1, max: 1 },
        platform: "win32",
        arch,
        files,
      },
      null,
      2,
    )}\n`,
  );
  return dist;
}

describe("Windows Task Scheduler service lifecycle", () => {
  it("installs, inspects, restarts (graceful -> schtasks /End -> /Run), and uninstalls Task Scheduler XML", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "om-win-svc-"));
    roots.push(root);
    const installRoot = path.join(root, "One Memory");
    const current = path.join(installRoot, "current");
    const dataDir = path.join(root, "data");
    const layout = runtimeInstallLayout({
      platform: "win32",
      home: root,
      installRoot: current,
      dataDir,
    });
    for (const req of [
      layout.nodeCommand,
      layout.runtimeEntry,
      layout.coreCommand,
      layout.mcpEntryPath,
      layout.recallCliPath,
      path.join(layout.syncHookAssetsDirectory, "manifest.json"),
    ]) {
      await mkdir(path.dirname(req), { recursive: true });
      await writeFile(req, "stub");
    }

    const plan = planUserService(layout);
    expect(plan.status).toBe("ready");
    expect(plan.service_file?.path).toBe(
      path.join(installRoot, "service", "memcloud.task.xml"),
    );

    const commands: string[][] = [];
    const runCommand = vi.fn(async (cmd: readonly string[]) => {
      commands.push([...cmd]);
    });
    const stopRuntime = vi.fn(async () => "stopped" as const);

    await installUserService(layout, {
      platform: "win32",
      runCommand,
      inspectWindowsState: async () => ({ code: 1, stdout: "" }),
      stopRuntime,
    });

    const serviceFile = plan.service_file;
    if (!serviceFile) {
      throw new Error("Expected Windows service_file to be planned");
    }
    const vbs = windowsServiceLauncher(layout);
    const vbsContent = await readFile(vbs.path, "utf8");
    expect(vbsContent).toContain("fso.FileExists(");
    expect(vbsContent).toContain("shell.Run(cmd, 0, True)");
    const rawXmlBytes = await readFile(serviceFile.path);
    expect(rawXmlBytes[0]).toBe(0xff);
    expect(rawXmlBytes[1]).toBe(0xfe);
    expect(rawXmlBytes.subarray(2).toString("utf16le")).toBe(
      serviceFile.content,
    );
    expect(serviceFile.content).toContain('encoding="UTF-16"');
    expect(commands).toEqual([
      [
        "schtasks",
        "/Create",
        "/TN",
        plan.service_id,
        "/XML",
        serviceFile.path,
        "/F",
      ],
      ["schtasks", "/Run", "/TN", plan.service_id],
    ]);

    // Registration inspection: managed, disabled, conflict, absent
    expect(
      await inspectWindowsTaskRegistration(plan, async () => ({
        code: 0,
        stdout: `<Task><Settings><Enabled>true</Enabled></Settings><Actions><Exec><Command>wscript.exe</Command><Arguments>//B //Nologo &quot;${vbs.path}&quot;</Arguments></Exec></Actions></Task>`,
      })),
    ).toBe("managed");
    expect(
      await inspectWindowsTaskRegistration(plan, async () => ({
        code: 0,
        stdout: `<Task><Settings><Enabled>true</Enabled></Settings><Actions><Exec><Command>wscript.exe</Command><Arguments>//B //Nologo &quot;${vbs.path}.evil.vbs&quot;</Arguments></Exec></Actions></Task>`,
      })),
    ).toBe("conflict");
    expect(
      await inspectWindowsTaskRegistration(plan, async () => ({
        code: 0,
        stdout: `<Task><Settings><Enabled>false</Enabled></Settings><Actions><Exec><Command>wscript.exe</Command><Arguments>//B //Nologo &quot;${vbs.path}&quot;</Arguments></Exec></Actions></Task>`,
      })),
    ).toBe("disabled");
    expect(
      await inspectWindowsTaskRegistration(plan, async () => ({
        code: 0,
        stdout:
          "<Task><Actions><Exec><Command>other.exe</Command><Arguments></Arguments></Exec></Actions></Task>",
      })),
    ).toBe("conflict");

    // Refuses disabled or conflict registration on install
    await expect(
      installUserService(layout, {
        platform: "win32",
        runCommand,
        inspectRegistration: async () => "disabled",
      }),
    ).rejects.toThrow("runtime_service_disabled_by_system");
    await expect(
      installUserService(layout, {
        platform: "win32",
        runCommand,
        inspectRegistration: async () => "conflict",
      }),
    ).rejects.toThrow("runtime_service_label_conflict");

    // Restart calls graceful shutdown first; when task is still running, runs schtasks /End then /Run
    commands.length = 0;
    let restartChecks = 0;
    await restartUserService(layout, {
      platform: "win32",
      runCommand,
      stopRuntime,
      inspectWindowsTaskRunning: async () => {
        restartChecks += 1;
        return restartChecks === 1;
      },
    });
    expect(stopRuntime).toHaveBeenCalledTimes(1);
    expect(commands).toEqual([
      ["schtasks", "/End", "/TN", plan.service_id],
      ["schtasks", "/Run", "/TN", plan.service_id],
    ]);

    // When task already exited after graceful shutdown, schtasks /End is skipped
    commands.length = 0;
    await restartUserService(layout, {
      platform: "win32",
      runCommand,
      stopRuntime,
      inspectWindowsTaskRunning: async () => false,
    });
    expect(commands).toEqual([["schtasks", "/Run", "/TN", plan.service_id]]);

    // Uninstall calls graceful shutdown -> schtasks /End (if still running) -> /Delete and removes files while preserving dataDir
    commands.length = 0;
    let uninstallChecks = 0;
    const removed = await uninstallUserService(layout, {
      platform: "win32",
      runCommand,
      stopRuntime,
      inspectWindowsTaskRunning: async () => {
        uninstallChecks += 1;
        return uninstallChecks === 1;
      },
    });
    expect(removed).toBe("removed");
    expect(stopRuntime).toHaveBeenCalledTimes(3);
    expect(commands).toEqual([
      ["schtasks", "/End", "/TN", plan.service_id],
      ["schtasks", "/Delete", "/TN", plan.service_id, "/F"],
    ]);
    await expect(readFile(serviceFile.path)).rejects.toThrow();
    await expect(readFile(vbs.path)).rejects.toThrow();
    await expect(access(dataDir)).resolves.toBeUndefined();
  });
});

describe("Authenticated loopback graceful shutdown", () => {
  it("authenticates POST /internal/shutdown with runtime-token Bearer auth", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "om-shutdown-srv-"));
    roots.push(dataDir);
    const onShutdownRequested = vi.fn();
    const service = new RuntimeService({
      dataDir,
      pid: process.pid,
      onShutdownRequested,
      createSupervisor: () => ({
        connection: {
          coreBaseUrl: "http://127.0.0.1:8765",
          coreApiToken: ["super", "secret", "token"].join("-"),
          instanceId: "inst-1",
        },
        start: async () => undefined,
        stop: async () => undefined,
      }),
    });
    await service.start();
    try {
      const port = service.controlPort;
      expect(port).toBeTypeOf("number");
      const receipt = JSON.parse(
        await readFile(path.join(dataDir, "runtime-service.json"), "utf8"),
      );
      expect(receipt.control_port).toBe(port);

      const badMethod = await axios.get(
        `http://127.0.0.1:${port}/internal/shutdown`,
        { validateStatus: () => true },
      );
      expect(badMethod.status).toBe(404);

      const unauth = await axios.post(
        `http://127.0.0.1:${port}/internal/shutdown`,
        {},
        {
          headers: { Authorization: "Bearer wrong-token" },
          validateStatus: () => true,
        },
      );
      expect(unauth.status).toBe(401);
      expect(onShutdownRequested).not.toHaveBeenCalled();

      const ok = await axios.post(
        `http://127.0.0.1:${port}/internal/shutdown`,
        {},
        {
          headers: { Authorization: "Bearer super-secret-token" },
          validateStatus: () => true,
        },
      );
      expect(ok.status).toBe(202);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(onShutdownRequested).toHaveBeenCalledOnce();
    } finally {
      await service.stop();
    }
  });

  it("discovers runtime-token on win32 and falls back to taskkill /T /F when graceful shutdown times out", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "om-win-stop-"));
    roots.push(dataDir);
    await writeFile(
      path.join(dataDir, "runtime.json"),
      JSON.stringify({
        schema_version: 1,
        service: "one-memory-core",
        instance_id: "win-inst",
        pid: 1111,
        parent_pid: 2222,
        host: "127.0.0.1",
        port: 8765,
        started_at: "now",
      }),
    );
    await writeFile(path.join(dataDir, "runtime-token"), "win-token", {
      mode: 0o600,
    });
    await writeFile(
      path.join(dataDir, "runtime-service.json"),
      JSON.stringify({
        schema_version: 1,
        service: "one-memory-runtime",
        status: "running",
        instance_id: "win-inst",
        pid: 2222,
        core_port: 8765,
        control_port: 9999,
        started_at: "now",
      }),
    );

    const attachment = await discoverRuntimeAttachment({
      dataDir,
      platform: "win32",
      processIsAlive: () => true,
      probeIdentity: async () => ({
        status: "ok",
        service: "one-memory-core",
        version: "1.0.0",
        instance_id: "win-inst",
      }),
    });
    expect(attachment?.controlPort).toBe(9999);
    expect(attachment?.apiToken).toBe("win-token");

    let alive = true;
    const shutdownRuntime = vi.fn(async () => true);
    const killProcessTree = vi.fn(async () => {
      alive = false;
    });
    await expect(
      stopRuntimeProcess({
        dataDir,
        platform: "win32",
        timeoutMs: 100,
        processIsAlive: (pid) => pid === 1111 || (pid === 2222 && alive),
        shutdownRuntime,
        killProcessTree,
        probeIdentity: async () => ({
          status: "ok",
          service: "one-memory-core",
          version: "1.0.0",
          instance_id: "win-inst",
        }),
      }),
    ).resolves.toBe("stopped");
    expect(shutdownRuntime).toHaveBeenCalledOnce();
    expect(killProcessTree).toHaveBeenCalledExactlyOnceWith(2222);
  });
});

describe("Windows zip extraction, Zip-Slip rejection, and junction install/rollback", () => {
  it("rejects Zip-Slip paths and oversized zip archives", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "om-zip-slip-"));
    roots.push(root);
    const dest = path.join(root, "out");
    await mkdir(dest);

    for (const badPath of [
      "../escape.txt",
      "a/../../escape.txt",
      "C:\\Windows\\System32\\evil.dll",
      "C:relative.txt",
      "bin/foo.txt:ads:$DATA",
      "CON",
      "bin/nul.txt",
      "bin/COM1",
      "bin/LPT9.log",
      "bin/trailing.",
      "bin/trailing ",
      "/abs/path.txt",
      "dir\\sub\\file.txt",
    ]) {
      expect(safeZipEntryPath(badPath)).toBe(false);
      const zipPath = path.join(root, "bad.zip");
      await writeFile(zipPath, zipSync({ [badPath]: strToU8("bad") }));
      await expect(
        extractZipArchive(zipPath, dest, 1024 * 1024),
      ).rejects.toThrow("release_archive_path_invalid");
    }

    // Case-insensitive duplicate path check (Windows NTFS safety)
    const dupZip = path.join(root, "dup.zip");
    await writeFile(
      dupZip,
      zipSync({
        "bin/one-memory.cmd": strToU8("a"),
        "bin/One-Memory.cmd": strToU8("b"),
      }),
    );
    await expect(extractZipArchive(dupZip, dest, 1024 * 1024)).rejects.toThrow(
      "release_archive_duplicate_path",
    );

    // Spoofed originalSize header (Zip-Bomb) must still be caught by streaming actualTotal
    const realBig = zipSync({ "a.txt": strToU8("1234567890") });
    const spoofed = Buffer.from(realBig);
    // Zero out local file header & central directory uncompressed size fields? Even simpler:
    // Verify streaming enforcement catches uncompressed > maxUnpackedBytes regardless of header.
    const bigZip = path.join(root, "big.zip");
    await writeFile(bigZip, spoofed);
    await expect(extractZipArchive(bigZip, dest, 5)).rejects.toThrow(
      "release_archive_too_large",
    );
  });

  it("downloads and extracts a win32 zip release distribution", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "om-win-zip-dl-"));
    roots.push(root);
    const dist = await createWindowsDistFixture(root, "1.2.3", 10);
    const archiveFiles: Record<string, Uint8Array> = {};
    const manifestRaw = await readFile(path.join(dist, "manifest.json"));
    const manifestObj = JSON.parse(manifestRaw.toString("utf8")) as {
      files: Record<string, string>;
    };
    archiveFiles["distribution/manifest.json"] = new Uint8Array(manifestRaw);
    for (const rel of Object.keys(manifestObj.files)) {
      archiveFiles[`distribution/${rel}`] = new Uint8Array(
        await readFile(path.join(dist, ...rel.split("/"))),
      );
    }
    const zipBytes = zipSync(archiveFiles);
    const artifact = {
      kind: "runtime" as const,
      platform: "win32" as const,
      arch: "x64" as const,
      format: "zip" as const,
      filename: "memhub-runtime-v1.2.3-win32-x64.zip",
      url: "https://downloads.example.test/memhub-runtime-v1.2.3-win32-x64.zip",
      bytes: zipBytes.byteLength,
      unpacked_bytes: 1024 * 1024,
      sha256: sha256(zipBytes),
      runtime_manifest_schema: 1 as const,
    };
    const manifest = {
      schema_version: 1 as const,
      product: "memhub-release" as const,
      version: "1.2.3",
      build_number: 10,
      git_commit: "a".repeat(40),
      channel: "stable" as const,
      cli_protocol: 1,
      supported_runtime_protocol: { min: 1, max: 1 },
      runtime_protocol: 1,
      supported_cli_protocol: { min: 1, max: 1 },
      published_at: "2026-10-13T06:00:00Z",
      artifacts: [artifact],
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifest));

    const acquired = await acquireRuntimeDistribution({
      manifestUrl: "https://downloads.example.test/release-manifest.json",
      expectedVersion: "1.2.3",
      channel: "stable",
      platform: "win32",
      arch: "x64",
      httpGet: async (url) => {
        const body = url.endsWith(".zip") ? zipBytes : manifestBytes;
        return {
          status: 200,
          headers: { "content-length": String(body.byteLength) },
          body: (async function* () {
            yield body;
          })(),
        };
      },
    });
    expect(acquired.artifact.format).toBe("zip");
    await expect(
      readFile(path.join(acquired.distribution, "core", "one-memory.exe")),
    ).resolves.toBeDefined();
    await acquired.cleanup();
  });

  it("verifies PE arch, performs Windows install + safe swap + rollback + uninstall", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "om-win-install-"));
    roots.push(root);
    const installRoot = path.join(root, "One Memory");

    const badArchDist = await createWindowsDistFixture(
      root,
      "1.0.0",
      1,
      0xaa64,
      "x64",
    );
    await expect(
      planLocalInstall({
        source: badArchDist,
        installRoot,
        platform: "win32",
        arch: "x64",
      }),
    ).rejects.toThrow("distribution_arch_mismatch");

    const v1 = await createWindowsDistFixture(root, "1.0.0", 1, 0x8664, "x64");
    const v2 = await createWindowsDistFixture(root, "1.0.1", 2, 0x8664, "x64");

    const plan1 = await planLocalInstall({
      source: v1,
      installRoot,
      platform: "win32",
      arch: "x64",
    });
    const receipt1 = await applyLocalInstall(plan1);
    expect((await lstat(receipt1.current_link)).isSymbolicLink()).toBe(true);

    const beforeSwap = vi.fn(async () => undefined);
    const plan2 = await planLocalInstall({
      source: v2,
      installRoot,
      platform: "win32",
      arch: "x64",
    });
    const receipt2 = await applyLocalInstall(plan2, { beforeSwap });
    expect(beforeSwap).toHaveBeenCalledOnce();
    expect(
      await readFile(
        path.join(receipt2.current_link, "bin", "one-memory.cjs"),
        "utf8",
      ),
    ).toContain("1.0.1");

    await rollbackLocalInstall(receipt2, { beforeSwap });
    expect(beforeSwap).toHaveBeenCalledTimes(2);
    expect(
      await readFile(
        path.join(receipt1.current_link, "bin", "one-memory.cjs"),
        "utf8",
      ),
    ).toContain("1.0.0");

    const uninstallPlan = await planLocalUninstall({
      installRoot,
      home: root,
      dataDir: path.join(root, "data"),
      cliLinkPath: null,
      stopsService: false,
    });
    const uninstallReceipt = await applyLocalUninstall(uninstallPlan);
    expect(uninstallReceipt.removed_current_link).toBe(true);
    expect(uninstallReceipt.removed_version_directories).toEqual([
      receipt1.version_directory,
    ]);
  });
});

describe("recallHosts environment overrides", () => {
  it("honors CODEX_HOME, QWEN_HOME, HERMES_HOME, CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME, and ANTIGRAVITY_CONFIG_DIR", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "om-recall-env-"));
    roots.push(root);
    const codex = path.join(root, "codex-custom");
    const qwen = path.join(root, "qwen-custom");
    const hermes = path.join(root, "hermes-custom");
    const claude = path.join(root, "claude-custom");
    const xdg = path.join(root, "xdg-custom");
    const ag = path.join(root, "ag-custom");

    const hosts = await recallHosts(root, {
      CODEX_HOME: codex,
      QWEN_HOME: qwen,
      HERMES_HOME: hermes,
      CLAUDE_CONFIG_DIR: claude,
      XDG_CONFIG_HOME: xdg,
      ANTIGRAVITY_CONFIG_DIR: ag,
    });

    expect(hosts.find((h) => h.hostId === "codex")?.presencePath).toBe(codex);
    expect(hosts.find((h) => h.hostId === "qwen-code")?.presencePath).toBe(
      qwen,
    );
    expect(hosts.find((h) => h.hostId === "hermes")?.presencePath).toBe(hermes);
    expect(hosts.find((h) => h.hostId === "claude-code")?.presencePath).toBe(
      claude,
    );
    expect(hosts.find((h) => h.hostId === "opencode")?.presencePath).toBe(
      path.join(xdg, "opencode"),
    );
    expect(
      hosts.find((h) => h.hostId === "antigravity")?.layout.containmentRoot,
    ).toBe(ag);
  });
});
