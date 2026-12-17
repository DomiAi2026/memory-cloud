import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, describe, expect, it } from "vitest";
import { namesAutoRecall } from "./auto-recall-hooks.js";
import {
  applyRecallInstall,
  applyRecallUninstall,
  codexLayout,
  planRecallInstall,
  planRecallUninstall,
  type RecallRuntime,
} from "./recall-installer.js";
import { checkSkillDrift, planSkillSync } from "./skill-drift.js";

const roots: string[] = [];
interface CommandHook {
  type: string;
  command: string;
  timeout?: number;
  additionalContextLimit?: number;
}
interface HookDocument {
  hooks: Record<string, Array<{ matcher?: string; hooks: CommandHook[] }>>;
}
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-auto-install-"));
  roots.push(root);
  const host = path.join(root, ".codex");
  await mkdir(host);
  const layout = codexLayout(host);
  const skillPath = layout.skillPath;
  assert(skillPath);
  const runtime: RecallRuntime = {
    runtimeCommand: "/runtime with spaces/bin/node",
    mcpEntryPath: "/runtime with spaces/host-bridge/mcp.cjs",
    recallCliPath: "/runtime with spaces/host-bridge/recall-cli.cjs",
    discoveryPath: path.join(root, "broker.json"),
    credentialFile: path.join(root, "credential"),
    dataDir: path.join(root, "data"),
    cloud: { baseUrl: "https://memory.example.test" },
  };
  const hooksPath = path.join(host, "hooks.json");
  const hooks = async (): Promise<HookDocument> =>
    JSON.parse(await readFile(hooksPath, "utf8"));
  const journal = async () =>
    JSON.parse(await readFile(layout.journalPath, "utf8"));
  const install = async (next = runtime) =>
    applyRecallInstall(await planRecallInstall(layout, next));
  return {
    root,
    layout,
    skillPath,
    runtime,
    hooksPath,
    hooks,
    journal,
    install,
  };
}

function entries(document: HookDocument, event: string): CommandHook[] {
  return (document.hooks?.[event] ?? []).flatMap((group) => group.hooks);
}

describe("Codex automatic recall installation", () => {
  it("adds speaking hooks independently of capture, preserves foreign hooks and removes both owned commands", async () => {
    const f = await fixture();
    const foreign = {
      type: "command",
      command: "foreign-recall --inject codex",
    };
    const original = {
      hooks: { UserPromptSubmit: [{ matcher: "", hooks: [foreign] }] },
    };
    await writeFile(f.hooksPath, JSON.stringify(original));
    await f.install();
    const installed = await f.hooks();
    expect(entries(installed, "SessionStart")).toHaveLength(0);
    for (const event of ["UserPromptSubmit"]) {
      const recall = entries(installed, event).filter((hook) =>
        namesAutoRecall(hook.command),
      );
      expect(recall).toHaveLength(1);
      expect(recall[0].additionalContextLimit).toBe(0);
      expect(recall[0].command).toContain("ONE_MEMORY_CLOUD_BASE_URL");
      expect(recall[0].command).toContain("https://memory.example.test");
      expect(recall[0].command).toContain("ONE_MEMORY_DATA_DIR");
      expect(recall[0].command).not.toContain("ONE_MEMORY_BROKER_DISCOVERY");
      expect(recall[0].command).not.toContain("HOST_CREDENTIAL_FILE");
      expect(recall[0].command).not.toContain("DEVICE_TOKEN");
    }
    expect(entries(installed, "UserPromptSubmit")).toContainEqual(foreign);
    expect(
      entries(installed, "UserPromptSubmit").filter((hook) =>
        hook.command.includes("capture codex"),
      ),
    ).toHaveLength(0);
    expect(entries(installed, "Stop")).toHaveLength(1);
    expect(entries(installed, "Stop")[0].command).toContain(
      "--sync-notify codex",
    );
    expect((await f.journal()).capture_hooks[0].commands).toHaveLength(2);
    const first = await readFile(f.hooksPath, "utf8");
    await f.install();
    expect(await readFile(f.hooksPath, "utf8")).toBe(first);
    expect((await f.journal()).capture_hooks[0].previous).toBe(
      JSON.stringify(original),
    );
    installed.hooks.Stop.push({
      hooks: [{ type: "command", command: "added-later" }],
    });
    await writeFile(f.hooksPath, JSON.stringify(installed));
    await applyRecallUninstall(await planRecallUninstall(f.layout));
    const removed = await f.hooks();
    expect(entries(removed, "UserPromptSubmit")).toEqual([foreign]);
    expect(entries(removed, "SessionStart")).toEqual([]);
    expect(entries(removed, "Stop")).toEqual([
      { type: "command", command: "added-later" },
    ]);
  });

  it("retains the original absent-file snapshot across reinstall and removes the created file", async () => {
    const f = await fixture();
    await f.install();
    await f.install();
    expect((await f.journal()).capture_hooks[0]).toMatchObject({
      created: true,
      previous: null,
    });
    await applyRecallUninstall(await planRecallUninstall(f.layout));
    await expect(readFile(f.hooksPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("uses the authorized local broker without cloud credentials for local installs", async () => {
    const f = await fixture();
    const { cloud: _cloud, ...local } = f.runtime;
    await f.install(local);
    const recall = entries(await f.hooks(), "UserPromptSubmit")[0].command;
    expect(recall).toContain("ONE_MEMORY_BROKER_DISCOVERY");
    expect(recall).toContain("ONE_MEMORY_HOST_CREDENTIAL_FILE");
    expect(recall).toContain(local.credentialFile);
    expect(recall).not.toContain("https://memory.example.test");
  });

  it("keeps legacy runtimes without a recall executable compatible", async () => {
    const f = await fixture();
    const { recallCliPath: _recall, ...legacy } = f.runtime;
    await f.install(legacy);
    await expect(readFile(f.hooksPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await f.journal()).capture_hooks).toBeUndefined();
    expect(await checkSkillDrift(f.layout, legacy)).toMatchObject({
      state: "in_sync",
    });
  });

  it("upgrades capture-only installs when the skill is unchanged and keeps uninstall lineage", async () => {
    const f = await fixture();
    const { recallCliPath: _recall, ...legacy } = f.runtime;
    await f.install(legacy);
    const skill = await readFile(f.skillPath, "utf8");
    expect(await checkSkillDrift(f.layout, f.runtime)).toMatchObject({
      state: "stale",
    });
    const sync = await planSkillSync(f.layout, f.runtime);
    expect(sync?.requiresConfirmation).toBe(false);
    assert(sync);
    await applyRecallInstall(sync.plan);
    expect(await readFile(f.skillPath, "utf8")).toBe(skill);
    expect(entries(await f.hooks(), "UserPromptSubmit")).toHaveLength(1);
    expect(entries(await f.hooks(), "SessionStart")).toHaveLength(0);
    expect((await f.journal()).capture_hooks[0]).toMatchObject({
      created: true,
      previous: null,
    });
    expect(await planSkillSync(f.layout, f.runtime)).toBeNull();
    await applyRecallUninstall(await planRecallUninstall(f.layout));
    await expect(readFile(f.hooksPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("does not automatically overwrite a modified owned recall command", async () => {
    const f = await fixture();
    await f.install();
    const document = await f.hooks();
    const recall = entries(document, "UserPromptSubmit").find((hook) =>
      namesAutoRecall(hook.command),
    );
    assert(recall);
    recall.command = recall.command.replace(
      "https://memory.example.test",
      "https://changed.example.test",
    );
    await writeFile(f.hooksPath, JSON.stringify(document));
    expect(await checkSkillDrift(f.layout, f.runtime)).toMatchObject({
      state: "modified",
    });
    expect(
      (await planSkillSync(f.layout, f.runtime))?.requiresConfirmation,
    ).toBe(true);
  });

  it.each(["matcher", "timeout", "additionalContextLimit"] as const)(
    "preserves user-edited recall %s during a runtime upgrade",
    async (field) => {
      const f = await fixture();
      await f.install();
      const document = await f.hooks();
      const group = document.hooks.UserPromptSubmit.find((entry) =>
        entry.hooks.some((hook) => namesAutoRecall(hook.command)),
      );
      assert(group);
      if (field === "matcher") group.matcher = "custom";
      else group.hooks[0][field] = 1;
      const customized = JSON.stringify(document);
      await writeFile(f.hooksPath, customized);
      const upgraded = { ...f.runtime, runtimeCommand: "/upgraded/bin/node" };
      expect(await checkSkillDrift(f.layout, upgraded)).toMatchObject({
        state: "modified",
      });
      expect(
        (await planSkillSync(f.layout, upgraded))?.requiresConfirmation,
      ).toBe(true);
      expect(await readFile(f.hooksPath, "utf8")).toBe(customized);
    },
  );
});
