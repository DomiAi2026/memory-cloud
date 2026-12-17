import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyRecallInstall, applyRecallUninstall, ncodeLayout, planRecallInstall, planRecallUninstall, verifyRecallInstall, type RecallRuntime } from "./recall-installer.js";

let root: string;
let agents: string;
let runtime: RecallRuntime;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "ncode-installer-"));
  agents = path.join(root, ".agents");
  await mkdir(agents);
  runtime = {
    runtimeCommand: process.execPath, mcpEntryPath: path.join(root, "runtime", "mcp.cjs"),
    discoveryPath: path.join(root, "data", "broker.json"),
    dataDir: path.join(root, "data"), cloud: { baseUrl: "http://127.0.0.1:8020" },
  };
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const absent = async (file: string) => expect(access(file)).rejects.toThrow();

describe("NCode native capability installer", () => {
  it("installs one native stdio server and a skill, then removes only its own files", async () => {
    await mkdir(path.join(agents, "servers"));
    const other = path.join(agents, "servers", "other.json");
    const original = '{"id":"other","label":"Other","transport":"stdio","command":"other"}\n';
    await writeFile(other, original);
    const layout = ncodeLayout(agents);
    const plan = await planRecallInstall(layout, runtime);
    await absent(layout.configPath!);
    await applyRecallInstall(plan);
    await verifyRecallInstall(layout);
    const config = JSON.parse(await readFile(layout.configPath!, "utf8"));
    expect(config).toMatchObject({
      id: "memory-cloud", label: "Memory Cloud", transport: "stdio", command: process.execPath,
      args: [runtime.mcpEntryPath],
      env: { ONE_MEMORY_CLOUD_BASE_URL: "http://127.0.0.1:8020", ONE_MEMORY_DATA_DIR: runtime.dataDir, ONE_MEMORY_HOST_ID: "n-code" },
    });
    expect(config).not.toHaveProperty("mcpServers");
    expect(config.env).not.toHaveProperty("MEMCLOUD_DEVICE_TOKEN");
    expect(layout.configPath).toBe(path.join(agents, "servers", "memory-cloud.json"));
    expect(layout.skillPath).toBe(path.join(agents, "skills", "memcloud-recall", "SKILL.md"));
    expect(await readFile(layout.skillPath!, "utf8")).toContain("MemoryCloud_recall");
    await applyRecallInstall(await planRecallInstall(layout, runtime));
    await applyRecallUninstall(await planRecallUninstall(layout));
    await absent(layout.configPath!);
    await absent(layout.skillPath!);
    expect(await readFile(other, "utf8")).toBe(original);
    await absent(path.join(root, ".pi"));
  });

  it("refuses a foreign server document rather than overwriting it", async () => {
    const layout = ncodeLayout(agents);
    await mkdir(path.dirname(layout.configPath!), { recursive: true });
    const foreign = '{"id":"memory-cloud","label":"User tool","transport":"stdio","command":"foreign"}\n';
    await writeFile(layout.configPath!, foreign);
    await expect(planRecallInstall(layout, runtime)).rejects.toThrow("unmanaged MCP server");
    expect(await readFile(layout.configPath!, "utf8")).toBe(foreign);
  });

  it("preserves user edits when uninstalling an altered server document", async () => {
    const layout = ncodeLayout(agents);
    await applyRecallInstall(await planRecallInstall(layout, runtime));
    const edited = JSON.parse(await readFile(layout.configPath!, "utf8"));
    edited.command = "/user/changed";
    await writeFile(layout.configPath!, JSON.stringify(edited));
    await expect(planRecallUninstall(layout)).rejects.toThrow("rollback refused");
    expect(JSON.parse(await readFile(layout.configPath!, "utf8")).command).toBe("/user/changed");
  });

  it("does not claim ownership of a shared unmanaged recall skill", async () => {
    const layout = ncodeLayout(agents);
    await mkdir(path.dirname(layout.skillPath!), { recursive: true });
    await writeFile(layout.skillPath!, "user-authored recall skill");
    await expect(planRecallInstall(layout, runtime)).rejects.toThrow("unmanaged memcloud-recall Skill");
    await absent(layout.configPath!);
  });

  it("refuses a symlink escape from the native servers directory", async () => {
    const outside = path.join(root, "outside");
    await mkdir(outside);
    await symlink(outside, path.join(agents, "servers"));
    await expect(planRecallInstall(ncodeLayout(agents), runtime)).rejects.toThrow("containment_refused");
    await absent(path.join(outside, "memory-cloud.json"));
  });
  it("upgrades legacy one-memory.json to memory-cloud.json and removes the old file", async () => {
    await mkdir(path.join(agents, "servers"));
    const legacyPath = path.join(agents, "servers", "one-memory.json");
    await writeFile(legacyPath, JSON.stringify({
      command: process.execPath,
      args: [runtime.mcpEntryPath],
      env: {
        ONE_MEMORY_MANAGED_BY: "one-memory",
        ONE_MEMORY_DATA_DIR: runtime.dataDir,
        ONE_MEMORY_HOST_ID: "n-code",
      },
      id: "one-memory",
      label: "Memory Cloud",
      transport: "stdio",
    }));
    const layout = ncodeLayout(agents);
    const plan = await planRecallInstall(layout, runtime);
    await applyRecallInstall(plan);
    await verifyRecallInstall(layout);
    await absent(legacyPath);
    const config = JSON.parse(await readFile(layout.configPath!, "utf8"));
    expect(config.id).toBe("memory-cloud");
  });
});

it("accepts n-code through the built installer entry", async () => {
  const result = spawnSync(process.execPath, [path.resolve("dist/installer-cli.cjs"), "apply",
    "--host", "n-code", "--host-dir", agents,
    "--runtime-command", process.execPath, "--mcp-entry", path.resolve("dist/mcp.cjs"),
    "--discovery", runtime.discoveryPath, "--cloud-url", "http://127.0.0.1:8020",
    "--data-dir", runtime.dataDir!], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(await readFile(path.join(agents, "servers", "memory-cloud.json"), "utf8")))
    .toMatchObject({ id: "memory-cloud", transport: "stdio", env: { ONE_MEMORY_HOST_ID: "n-code" } });
});
