import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { namesSyncNotify, syncNotifyCommand } from "./antigravity-hooks.js";
import { autoRecallCommand, namesAutoRecall } from "./auto-recall-hooks.js";
import { captureHooksDrift } from "./automatic-install-drift.js";
import {
  antigravityLayout,
  applyRecallInstall,
  applyRecallUninstall,
  inspectRemnants,
  planRecallInstall,
  planRecallRepoint,
  planRecallUninstall,
  previewRecallInstall,
  type RecallRuntime,
  repairInstalledRecallCommands,
  verifyRecallInstall,
} from "./recall-installer.js";
import { checkSkillDrift, planSkillSync } from "./skill-drift.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function makeRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "om-antigravity-install-"));
  roots.push(dir);
  return dir;
}

function makeRuntime(
  root: string,
  overrides: Partial<RecallRuntime> = {},
): RecallRuntime {
  return {
    runtimeCommand: "/opt/memhub/bin/node",
    mcpEntryPath: "/opt/memhub/host-bridge/mcp.cjs",
    discoveryPath: path.join(root, "data", "cursor-broker.json"),
    recallCliPath: "/opt/memhub/host-bridge/recall-cli.cjs",
    credentialFile: path.join(
      root,
      "data",
      "hosts",
      "antigravity",
      "credential",
    ),
    dataDir: path.join(root, "data"),
    ...overrides,
  };
}

describe("Antigravity installer, hooks, drift and uninstall", () => {
  it("installs MCP server without deprecated eager flags, skill, and flat named hooks while preserving sibling configs", async () => {
    const root = await makeRoot();
    const configDir = path.join(root, ".gemini", "config");
    await mkdir(configDir, { recursive: true });
    const mcpPath = path.join(configDir, "mcp_config.json");
    const hooksPath = path.join(configDir, "hooks.json");

    const siblingMcp = { command: "kaneo-mcp", args: ["--stdio"] };
    const siblingHooks = {
      PreInvocation: [{ type: "command", command: "orca-status pre" }],
      Stop: [{ type: "command", command: "orca-status stop", timeout: 5 }],
    };
    await writeFile(
      mcpPath,
      JSON.stringify({ mcpServers: { kaneo: siblingMcp } }),
    );
    await writeFile(hooksPath, JSON.stringify({ "orca-status": siblingHooks }));

    const layout = antigravityLayout(configDir);
    const runtime = makeRuntime(root);
    const plan = await planRecallInstall(layout, runtime);
    const preview = await previewRecallInstall(plan);
    expect(
      preview.files.map((file) => path.basename(file.path)).sort(),
    ).toEqual(["SKILL.md", "hooks.json", "mcp_config.json"]);

    await applyRecallInstall(plan, preview.fingerprint);
    await verifyRecallInstall(layout);

    const mcp = JSON.parse(await readFile(mcpPath, "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(mcp.mcpServers.kaneo).toEqual(siblingMcp);
    expect(mcp.mcpServers["memory-cloud"]).toMatchObject({
      command: runtime.runtimeCommand,
      args: [runtime.mcpEntryPath],
    });
    expect(mcp.mcpServers["memory-cloud"].tools).toBeUndefined();

    const skill = await readFile(
      path.join(configDir, "skills", "memcloud-recall", "SKILL.md"),
      "utf8",
    );
    expect(skill).toContain("name: memcloud-recall");
    expect(skill).toContain("one-memory-managed");

    const hooks = JSON.parse(await readFile(hooksPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(hooks.hooks).toBeUndefined();
    expect(hooks["orca-status"]).toEqual(siblingHooks);
    const group = hooks["memory-cloud"] as Record<
      string,
      Array<{ type: string; command: string; timeout: number }>
    >;
    expect(Object.keys(group).sort()).toEqual([
      "PreInvocation",
      "SessionStart",
      "Stop",
    ]);
    expect(group.SessionStart).toEqual([
      {
        type: "command",
        command: autoRecallCommand(layout, runtime),
        timeout: 25,
      },
    ]);
    expect(group.PreInvocation).toEqual([
      {
        type: "command",
        command: autoRecallCommand(layout, runtime),
        timeout: 25,
      },
    ]);
    expect(group.Stop).toEqual([
      {
        type: "command",
        command: syncNotifyCommand(layout, runtime),
        timeout: 5,
      },
    ]);
    expect(namesAutoRecall(group.PreInvocation[0].command, "antigravity")).toBe(
      true,
    );
    expect(namesSyncNotify(group.Stop[0].command, "antigravity")).toBe(true);
    expect(await captureHooksDrift(layout, runtime)).toBe("in_sync");
    expect(await planSkillSync(layout, runtime)).toBeNull();

    // Uninstall removes only our server, skill and memory-cloud hook group.
    await applyRecallUninstall(await planRecallUninstall(layout));
    expect(JSON.parse(await readFile(mcpPath, "utf8"))).toEqual({
      mcpServers: { kaneo: siblingMcp },
    });
    expect(JSON.parse(await readFile(hooksPath, "utf8"))).toEqual({
      "orca-status": siblingHooks,
    });
    expect(await inspectRemnants(layout, runtime)).toEqual({ state: "clean" });
  });

  it("never deletes hooks.json on uninstall if a sibling group was added after we created the file", async () => {
    const root = await makeRoot();
    const configDir = path.join(root, ".gemini", "config");
    await mkdir(configDir, { recursive: true });
    const hooksPath = path.join(configDir, "hooks.json");

    const layout = antigravityLayout(configDir);
    const runtime = makeRuntime(root);
    await applyRecallInstall(await planRecallInstall(layout, runtime));

    const afterInstall = JSON.parse(
      await readFile(hooksPath, "utf8"),
    ) as Record<string, unknown>;
    const orcaGroup = {
      Stop: [{ type: "command", command: "orca-status stop" }],
    };
    await writeFile(
      hooksPath,
      `${JSON.stringify({ ...afterInstall, "orca-status": orcaGroup }, null, 2)}\n`,
    );

    await applyRecallUninstall(await planRecallUninstall(layout));
    const remaining = JSON.parse(await readFile(hooksPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(remaining).toEqual({ "orca-status": orcaGroup });
    expect(await inspectRemnants(layout, runtime)).toEqual({ state: "clean" });
  });

  it("deletes hooks.json cleanly on uninstall when we created it and no sibling groups remain", async () => {
    const root = await makeRoot();
    const configDir = path.join(root, ".gemini", "config");
    await mkdir(configDir, { recursive: true });
    const hooksPath = path.join(configDir, "hooks.json");

    const layout = antigravityLayout(configDir);
    const runtime = makeRuntime(root);
    await applyRecallInstall(await planRecallInstall(layout, runtime));
    await applyRecallUninstall(await planRecallUninstall(layout));

    await expect(readFile(hooksPath, "utf8")).rejects.toThrow();
    expect(await inspectRemnants(layout, runtime)).toEqual({ state: "clean" });
  });

  it("emits Stop hook even without credentialFile and uses local broker env for Stop even in cloud mode", async () => {
    const root = await makeRoot();
    const configDir = path.join(root, ".gemini", "config");
    await mkdir(configDir, { recursive: true });
    const hooksPath = path.join(configDir, "hooks.json");
    const layout = antigravityLayout(configDir);

    const noCredRuntime = makeRuntime(root, { credentialFile: undefined });
    await applyRecallInstall(await planRecallInstall(layout, noCredRuntime));
    const hooksNoCred = JSON.parse(await readFile(hooksPath, "utf8")) as {
      "memory-cloud": Record<string, Array<{ command: string }>>;
    };
    expect(Object.keys(hooksNoCred["memory-cloud"]).sort()).toEqual([
      "PreInvocation",
      "SessionStart",
      "Stop",
    ]);
    expect(hooksNoCred["memory-cloud"].Stop[0].command).toContain(
      "--sync-notify antigravity",
    );
    expect(hooksNoCred["memory-cloud"].Stop[0].command).not.toContain(
      "ONE_MEMORY_HOST_CREDENTIAL_FILE=",
    );

    const cloudRuntime = makeRuntime(root, {
      cloud: { baseUrl: "https://memory.example.cn" },
    });
    expect(await captureHooksDrift(layout, cloudRuntime)).toBe("stale");
    const sync = await planSkillSync(layout, cloudRuntime);
    expect(sync?.requiresConfirmation).toBe(false);
    if (!sync) throw new Error("expected stale hook sync plan");
    await applyRecallInstall(sync.plan);

    const hooksCloud = JSON.parse(await readFile(hooksPath, "utf8")) as {
      "memory-cloud": Record<
        string,
        Array<{ command: string; timeout: number }>
      >;
    };
    expect(hooksCloud["memory-cloud"].PreInvocation[0].command).toContain(
      "ONE_MEMORY_CLOUD_BASE_URL=",
    );
    expect(hooksCloud["memory-cloud"].Stop[0].command).toContain(
      "--sync-notify antigravity",
    );
    expect(hooksCloud["memory-cloud"].Stop[0].command).toContain(
      "ONE_MEMORY_BROKER_DISCOVERY=",
    );
    expect(hooksCloud["memory-cloud"].Stop[0].command).toContain(
      "ONE_MEMORY_HOST_CREDENTIAL_FILE=",
    );
    expect(hooksCloud["memory-cloud"].Stop[0].command).not.toContain(
      "ONE_MEMORY_CLOUD_BASE_URL",
    );
    expect(hooksCloud["memory-cloud"].Stop[0].timeout).toBe(5);
  });

  it("classifies path drift as stale and user edits or enabled:false as modified", async () => {
    const root = await makeRoot();
    const configDir = path.join(root, ".gemini", "config");
    await mkdir(configDir, { recursive: true });
    const hooksPath = path.join(configDir, "hooks.json");
    const layout = antigravityLayout(configDir);

    const runtimeV1 = makeRuntime(root, {
      runtimeCommand: "/opt/memhub/v1/node",
      recallCliPath: "/opt/memhub/v1/recall-cli.cjs",
    });
    await applyRecallInstall(await planRecallInstall(layout, runtimeV1));

    // Runtime relocation -> stale (auto-repairable)
    const runtimeV2 = makeRuntime(root, {
      runtimeCommand: "/opt/memhub/v2/node",
      recallCliPath: "/opt/memhub/v2/recall-cli.cjs",
    });
    expect(await captureHooksDrift(layout, runtimeV2)).toBe("stale");
    const repair = await planSkillSync(layout, runtimeV2);
    expect(repair?.requiresConfirmation).toBe(false);
    if (!repair) throw new Error("expected stale hook repair plan");
    await applyRecallInstall(repair.plan);
    expect(await captureHooksDrift(layout, runtimeV2)).toBe("in_sync");

    // User sets enabled: false -> modified (must NOT auto-overwrite)
    const disabledDoc = JSON.parse(await readFile(hooksPath, "utf8")) as {
      "memory-cloud": Record<string, unknown>;
    };
    disabledDoc["memory-cloud"].enabled = false;
    await writeFile(hooksPath, `${JSON.stringify(disabledDoc, null, 2)}\n`);
    expect(await captureHooksDrift(layout, runtimeV2)).toBe("modified");
    expect((await checkSkillDrift(layout, runtimeV2))?.state).toBe("modified");
    expect((await planSkillSync(layout, runtimeV2))?.requiresConfirmation).toBe(
      true,
    );

    // User modifies timeout -> modified
    delete disabledDoc["memory-cloud"].enabled;
    (
      disabledDoc["memory-cloud"].PreInvocation as Array<{ timeout: number }>
    )[0].timeout = 30;
    await writeFile(hooksPath, `${JSON.stringify(disabledDoc, null, 2)}\n`);
    expect(await captureHooksDrift(layout, runtimeV2)).toBe("modified");

    // User edits managed command -> uninstall refuses and reports review finding
    (
      disabledDoc["memory-cloud"].PreInvocation as Array<{
        timeout: number;
        command: string;
      }>
    )[0].command =
      "sh -c 'MEMCLOUD_MANAGED_BY=memory-cloud /custom/node /custom/recall-cli.cjs --inject antigravity; exit 0'";
    await writeFile(hooksPath, `${JSON.stringify(disabledDoc, null, 2)}\n`);
    const uninstall = await planRecallUninstall(layout);
    expect(uninstall.files).toEqual([]);
    expect(uninstall.review).toContainEqual({
      path: hooksPath,
      where: "memory-cloud.PreInvocation[0].command",
    });
  });

  it("supports preview, apply and verify through installer-cli --host antigravity", async () => {
    const root = await makeRoot();
    const configDir = path.join(root, ".gemini", "config");
    await mkdir(configDir, { recursive: true });
    const cliPath = path.join(import.meta.dirname, "../dist/installer-cli.cjs");
    const commonArgs = [
      cliPath,
      "--host",
      "antigravity",
      "--host-dir",
      configDir,
      "--runtime-command",
      process.execPath,
      "--mcp-entry",
      path.join(import.meta.dirname, "../dist/mcp.cjs"),
      "--discovery",
      path.join(root, "broker.json"),
      "--recall-cli",
      path.join(import.meta.dirname, "../dist/recall-cli.cjs"),
      "--credential-file",
      path.join(root, "cred"),
      "--data-dir",
      path.join(root, "data"),
    ];

    const preview = await execFileAsync(process.execPath, [
      commonArgs[0],
      "preview",
      ...commonArgs.slice(1),
    ]);
    expect(JSON.parse(preview.stdout)).toMatchObject({
      ok: true,
      command: "preview",
      hostId: "antigravity",
    });

    const apply = await execFileAsync(process.execPath, [
      commonArgs[0],
      "apply",
      ...commonArgs.slice(1),
    ]);
    expect(JSON.parse(apply.stdout)).toMatchObject({
      ok: true,
      command: "apply",
      host: "antigravity",
    });

    const verify = await execFileAsync(process.execPath, [
      cliPath,
      "verify",
      "--host",
      "antigravity",
      "--host-dir",
      configDir,
    ]);
    expect(JSON.parse(verify.stdout)).toMatchObject({
      ok: true,
      command: "verify",
      host: "antigravity",
    });

    // repoint forwards --cloud-url cleanly
    const repoint = await execFileAsync(process.execPath, [
      commonArgs[0],
      "repoint",
      ...commonArgs.slice(1),
      "--cloud-url",
      "https://memory.example.cn",
    ]);
    expect(JSON.parse(repoint.stdout)).toMatchObject({
      ok: true,
      command: "repoint",
      host: "antigravity",
      to: "https://memory.example.cn",
    });
    const mcpAfter = JSON.parse(
      await readFile(path.join(configDir, "mcp_config.json"), "utf8"),
    ) as { mcpServers: { "memory-cloud": { env: Record<string, string> } } };
    expect(
      mcpAfter.mcpServers["memory-cloud"].env.ONE_MEMORY_CLOUD_BASE_URL,
    ).toBe("https://memory.example.cn");
  });

  it.skipIf(process.platform === "win32")(
    "emits valid {}\n and exit 0 when generated hooks.json command binary is missing or fails",
    async () => {
      const root = await makeRoot();
      const configDir = path.join(root, ".gemini", "config");
      await mkdir(configDir, { recursive: true });
      const layout = antigravityLayout(configDir);
      const missingRuntime = makeRuntime(root, {
        runtimeCommand: path.join(root, "does-not-exist", "node"),
        recallCliPath: path.join(root, "does-not-exist", "recall-cli.cjs"),
      });
      await applyRecallInstall(await planRecallInstall(layout, missingRuntime));
      const hooks = JSON.parse(
        await readFile(path.join(configDir, "hooks.json"), "utf8"),
      ) as {
        "memory-cloud": {
          PreInvocation: Array<{ command: string }>;
          Stop: Array<{ command: string }>;
        };
      };

      const preCmd = hooks["memory-cloud"].PreInvocation[0]?.command;
      const stopCmd = hooks["memory-cloud"].Stop[0]?.command;
      expect(preCmd).toBeDefined();
      expect(stopCmd).toBeDefined();
      for (const command of [preCmd ?? "", stopCmd ?? ""]) {
        const result = await execFileAsync("/bin/sh", ["-c", command]);
        expect(result.stdout).toBe("{}\n");
      }
    },
  );

  it("protects user enabled:false and custom timeout during repairInstalledRecallCommands, and removes enabled-only ghost group on uninstall", async () => {
    const root = await makeRoot();
    const configDir = path.join(root, ".gemini", "config");
    await mkdir(configDir, { recursive: true });
    const hooksPath = path.join(configDir, "hooks.json");
    const layout = antigravityLayout(configDir);

    const runtimeV1 = makeRuntime(root, {
      runtimeCommand: "/opt/memhub/v1/node",
      recallCliPath: "/opt/memhub/v1/recall-cli.cjs",
    });
    const runtimeV2 = makeRuntime(root, {
      runtimeCommand: "/opt/memhub/v2/node",
      recallCliPath: "/opt/memhub/v2/recall-cli.cjs",
    });
    await applyRecallInstall(await planRecallInstall(layout, runtimeV1));

    // User disables hooks with enabled: false
    const doc = JSON.parse(await readFile(hooksPath, "utf8")) as {
      "memory-cloud": Record<string, unknown>;
    };
    doc["memory-cloud"].enabled = false;
    await writeFile(hooksPath, `${JSON.stringify(doc, null, 2)}\n`);

    // Auto-repair MUST NOT overwrite enabled: false
    const repaired = await repairInstalledRecallCommands(
      [layout],
      () => runtimeV2,
    );
    expect(repaired).toEqual([]);
    const afterRepair = JSON.parse(await readFile(hooksPath, "utf8")) as {
      "memory-cloud": Record<string, unknown>;
    };
    expect(afterRepair["memory-cloud"].enabled).toBe(false);

    // Uninstalling while enabled: false removes the ghost group and deletes self-created hooks.json
    await applyRecallUninstall(await planRecallUninstall(layout));
    await expect(readFile(hooksPath, "utf8")).rejects.toThrow();
    expect(await inspectRemnants(layout, runtimeV2)).toEqual({
      state: "clean",
    });
  });

  it("preserves user non-managed mcp_config fields, strips residual eager flags on upgrade/repoint, and treats legacy timeout 10 as stale", async () => {
    const root = await makeRoot();
    const configDir = path.join(root, ".gemini", "config");
    await mkdir(configDir, { recursive: true });
    const mcpPath = path.join(configDir, "mcp_config.json");
    const hooksPath = path.join(configDir, "hooks.json");
    const layout = antigravityLayout(configDir);
    const runtime = makeRuntime(root);

    await applyRecallInstall(await planRecallInstall(layout, runtime));

    // User adds timeoutSeconds, disabledTools, disabled, custom non-eager tool props, and reorders keys
    const installed = JSON.parse(await readFile(mcpPath, "utf8")) as {
      mcpServers: { "memory-cloud": Record<string, unknown> };
    };
    const orig = installed.mcpServers["memory-cloud"];
    installed.mcpServers["memory-cloud"] = {
      disabled: false,
      timeoutSeconds: 45,
      disabledTools: ["MemoryCloud_write"],
      tools: {
        MemoryCloud_recall: { eager: true, customFlag: true },
        MemoryCloud_write: { eager: true },
      },
      env: Object.fromEntries(
        Object.entries(orig.env as Record<string, string>).reverse(),
      ),
      args: orig.args,
      command: orig.command,
    };
    await writeFile(mcpPath, `${JSON.stringify(installed, null, 2)}\n`);

    // Residual eager triggers stale drift & repoint detection (never refused as foreign!)
    expect((await checkSkillDrift(layout, runtime))?.state).toBe("stale");
    const repoint = await planRecallRepoint(layout, runtime);
    expect(repoint).not.toBeNull();
    expect(repoint?.from).toBe("tools.*.eager");

    // Re-install / upgrade preserves timeoutSeconds, disabledTools, disabled, and customFlag while stripping eager
    const runtimeV2 = makeRuntime(root, {
      runtimeCommand: "/opt/memhub/v2/node",
      recallCliPath: "/opt/memhub/v2/recall-cli.cjs",
    });
    await applyRecallInstall(
      await planRecallInstall(layout, runtimeV2, { takeover: true }),
    );
    const upgraded = JSON.parse(await readFile(mcpPath, "utf8")) as {
      mcpServers: {
        "memory-cloud": {
          timeoutSeconds: number;
          disabledTools: string[];
          disabled: boolean;
          tools?: Record<string, Record<string, unknown>>;
        };
      };
    };
    expect(upgraded.mcpServers["memory-cloud"].timeoutSeconds).toBe(45);
    expect(upgraded.mcpServers["memory-cloud"].disabledTools).toEqual([
      "MemoryCloud_write",
    ]);
    expect(upgraded.mcpServers["memory-cloud"].disabled).toBe(false);
    expect(upgraded.mcpServers["memory-cloud"].tools).toEqual({
      MemoryCloud_recall: { customFlag: true },
    });

    // Clean config verifies and uninstalls cleanly
    await verifyRecallInstall(layout);
    const uninstallPreview = await planRecallUninstall(layout);
    expect(uninstallPreview.review ?? []).toEqual([]);

    // Legacy hooks timeout: 10 reports stale (upgradable), NOT modified!
    const hooksDoc = JSON.parse(await readFile(hooksPath, "utf8")) as {
      "memory-cloud": {
        SessionStart: Array<{ timeout: number }>;
        PreInvocation: Array<{ timeout: number }>;
        Stop: Array<{ timeout: number }>;
      };
    };
    hooksDoc["memory-cloud"].SessionStart[0].timeout = 10;
    hooksDoc["memory-cloud"].PreInvocation[0].timeout = 10;
    await writeFile(hooksPath, `${JSON.stringify(hooksDoc, null, 2)}\n`);
    expect(await captureHooksDrift(layout, runtimeV2)).toBe("stale");
    await applyRecallInstall(
      await planRecallInstall(layout, runtimeV2, { takeover: true }),
    );
    const refreshedHooks = JSON.parse(await readFile(hooksPath, "utf8")) as {
      "memory-cloud": {
        SessionStart: Array<{ timeout: number }>;
        PreInvocation: Array<{ timeout: number }>;
        Stop: Array<{ timeout: number }>;
      };
    };
    expect(refreshedHooks["memory-cloud"].SessionStart[0].timeout).toBe(25);
    expect(refreshedHooks["memory-cloud"].PreInvocation[0].timeout).toBe(25);
    expect(refreshedHooks["memory-cloud"].Stop[0].timeout).toBe(5);
    expect(await captureHooksDrift(layout, runtimeV2)).toBe("in_sync");
  });

  it("inspectRemnants whitelists journaled v1 commands so upgrade/cloud-switch uninstall is never deadlocked and ignores sibling capture commands", async () => {
    const root = await makeRoot();
    const configDir = path.join(root, ".gemini", "config");
    await mkdir(configDir, { recursive: true });
    const hooksPath = path.join(configDir, "hooks.json");
    await writeFile(
      hooksPath,
      JSON.stringify({
        "user-tool": {
          Stop: [{ type: "command", command: "mytool capture antigravity" }],
        },
      }),
    );

    const layout = antigravityLayout(configDir);
    const runtimeV1 = makeRuntime(root, {
      runtimeCommand: "/opt/memhub/v1/node",
      recallCliPath: "/opt/memhub/v1/recall-cli.cjs",
    });
    const runtimeV2Cloud = makeRuntime(root, {
      runtimeCommand: "/opt/memhub/v2/node",
      recallCliPath: "/opt/memhub/v2/recall-cli.cjs",
      cloud: { baseUrl: "https://memory.example.cn" },
    });

    await applyRecallInstall(await planRecallInstall(layout, runtimeV1));

    // Before syncing to v2/cloud, inspectRemnants MUST see state:"present", NOT "review"!
    expect(await inspectRemnants(layout, runtimeV2Cloud)).toEqual({
      state: "present",
    });

    // Uninstall strips our commands cleanly and preserves sibling group with "capture antigravity"
    await applyRecallUninstall(await planRecallUninstall(layout));
    expect(await inspectRemnants(layout, runtimeV2Cloud)).toEqual({
      state: "clean",
    });
    expect(JSON.parse(await readFile(hooksPath, "utf8"))).toEqual({
      "user-tool": {
        Stop: [{ type: "command", command: "mytool capture antigravity" }],
      },
    });
  });
});
