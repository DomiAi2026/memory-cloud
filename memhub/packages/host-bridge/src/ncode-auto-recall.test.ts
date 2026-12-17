import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  NCODE_RECALL_PLUGIN_ID,
  ncodeAutoRecallDrift,
  ncodeAutoRecallTargets,
  planNcodeAutoRecall,
  stripNcodeAutoRecallRegistry,
} from "./ncode-auto-recall.js";
import { ncodeLayout, type RecallRuntime } from "./recall-installer.js";

const layout = {
  ...ncodeLayout("/test/home/.agents"),
  ncodeDataRoot: "/test/home/.n-code",
};
const runtime: RecallRuntime = {
  runtimeCommand: "/runtime/node",
  mcpEntryPath: "/runtime/bridge/mcp.cjs",
  recallCliPath: "/runtime/bridge/recall-cli.cjs",
  discoveryPath: "/private/broker.json",
  dataDir: "/private/memory-data",
};
const targets = ncodeAutoRecallTargets(layout)!;
const read = (files: Map<string, string>) => async (file: string) =>
  files.get(file) ?? null;
const foreign = {
  id: "other-plugin",
  name: "Other plugin",
  version: "1.0.0",
  enabled: false,
  source: "dev",
  status: "disabled",
  permissions: ["ui.panel"],
  path: "/other/plugin",
};
const encode = (value: unknown) => JSON.stringify(value);

async function installed() {
  const files = new Map<string, string>();
  for (const file of await planNcodeAutoRecall(layout, runtime, read(files)))
    files.set(file.path, file.after);
  return files;
}

describe("NCode native auto recall installation", () => {
  it("targets only the owned plugin tree and explicitly named NCode registry", () => {
    expect(targets.pluginRoot).toBe(
      "/test/home/.agents/.one-memory/n-code-auto-recall",
    );
    expect(targets.registryPath).toBe(
      "/test/home/.n-code/plugins/registry.json",
    );
    expect(targets.files).toEqual([
      path.join(targets.pluginRoot, "manifest.json"),
      path.join(targets.pluginRoot, "main.cjs"),
      path.join(targets.pluginRoot, "src/recall.js"),
      targets.registryPath,
    ]);
    expect(() =>
      ncodeAutoRecallTargets({ ...layout, ncodeDataRoot: "relative" }),
    ).toThrow("absolute");
  });

  it("does not infer another host root or invent a runnable CLI", async () => {
    expect(
      await planNcodeAutoRecall(
        ncodeLayout("/test/.agents"),
        runtime,
        async () => null,
      ),
    ).toEqual([]);
    expect(
      await planNcodeAutoRecall(
        { ...layout, hostId: "pi" },
        runtime,
        async () => null,
      ),
    ).toEqual([]);
    expect(
      await planNcodeAutoRecall(
        layout,
        { ...runtime, recallCliPath: undefined },
        async () => null,
      ),
    ).toEqual([]);
  });

  it("writes the native plugin contract and a separately owned registration", async () => {
    const plans = await planNcodeAutoRecall(layout, runtime, async () => null);
    const manifest = JSON.parse(plans[0].after);
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      id: NCODE_RECALL_PLUGIN_ID,
      main: "main.cjs",
      permissions: ["agent.extension"],
      contributes: { agentExtensions: ["src/recall.js"] },
    });
    expect(plans[1].after).toContain("module.exports = {};");
    expect(plans[2].after).toContain('pi.on("before_agent_start"');
    expect(plans[2].after).toContain('"--inject", "n-code"');
    expect(plans.map((file) => file.kind)).toEqual([
      "owned",
      "owned",
      "owned",
      "ncode-registry",
    ]);
    expect(JSON.parse(plans[3].after)).toEqual([
      {
        id: NCODE_RECALL_PLUGIN_ID,
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        enabled: true,
        scope: { mode: "global", projects: [] },
        source: "dev",
        bundled: false,
        status: "ready",
        permissions: ["agent.extension"],
        path: targets.pluginRoot,
        capabilities: ["agentExtension"],
        autoUpdate: false,
      },
    ]);
    expect(plans.every((file) => file.before === null)).toBe(true);
  });

  it("merges only this plugin and leaves unrelated registration and permissions intact", async () => {
    const original = encode([foreign]);
    const plans = await planNcodeAutoRecall(layout, runtime, async (file) =>
      file === targets.registryPath ? original : null,
    );
    const rows = JSON.parse(plans[3].after);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(foreign);
    expect(plans[3].before).toBe(original);
  });

  it("is idempotent and keeps disabled, project scope, and revoked permission across updates", async () => {
    const files = await installed();
    const [row] = JSON.parse(files.get(targets.registryPath)!);
    const changed = {
      ...row,
      enabled: false,
      status: "disabled",
      scope: { mode: "projects", projects: ["/chosen/project"] },
      permissions: [],
      autoUpdate: true,
      customField: "keep",
    };
    files.set(targets.registryPath, encode([foreign, changed]));
    expect(await ncodeAutoRecallDrift(layout, runtime, read(files))).toBe(
      false,
    );
    const updated = await planNcodeAutoRecall(
      layout,
      { ...runtime, runtimeCommand: "/new/node" },
      read(files),
    );
    expect(updated[2].after).toContain('"/new/node"');
    expect(JSON.parse(updated[3].after)).toEqual([foreign, changed]);
    expect(updated[3].after).toBe(files.get(targets.registryPath));
  });

  it("detects missing old-install assets and stale runtime paths without changing authorization", async () => {
    expect(await ncodeAutoRecallDrift(layout, runtime, async () => null)).toBe(
      true,
    );
    const files = await installed();
    expect(await ncodeAutoRecallDrift(layout, runtime, read(files))).toBe(
      false,
    );
    files.delete(targets.files[2]);
    expect(await ncodeAutoRecallDrift(layout, runtime, read(files))).toBe(true);
  });

  it.each([
    { path: "/foreign/location" },
    { source: "marketplace" },
    { bundled: true },
  ])("refuses a foreign row with the same id: %j", async (change) => {
    const files = await installed();
    const [row] = JSON.parse(files.get(targets.registryPath)!);
    files.set(targets.registryPath, encode([{ ...row, ...change }]));
    await expect(
      planNcodeAutoRecall(layout, runtime, read(files)),
    ).rejects.toThrow("belongs to another installation");
  });

  it.each(["invalid JSON", "{}", "[null]"])(
    "refuses malformed registry %s without replacing it",
    async (value) => {
      await expect(
        planNcodeAutoRecall(layout, runtime, async (file) =>
          file === targets.registryPath ? value : null,
        ),
      ).rejects.toThrow("Noomy plugin registry");
    },
  );

  it("refuses a foreign manifest and duplicate registered ids", async () => {
    const files = await installed();
    const original = files.get(targets.files[0])!;
    files.set(targets.files[0], encode({ id: "foreign-plugin" }));
    await expect(
      planNcodeAutoRecall(layout, runtime, read(files)),
    ).rejects.toThrow("unowned manifest");
    files.set(targets.files[0], original);
    const [row] = JSON.parse(files.get(targets.registryPath)!);
    files.set(targets.registryPath, encode([row, row]));
    await expect(
      planNcodeAutoRecall(layout, runtime, read(files)),
    ).rejects.toThrow("duplicate");
  });
});

describe("NCode registry removal", () => {
  it("removes only its row and preserves later plugins and edits", async () => {
    const files = await installed();
    const [row] = JSON.parse(files.get(targets.registryPath)!);
    const later = {
      ...foreign,
      id: "installed-later",
      permissions: ["fs.read"],
    };
    const edited = { ...foreign, name: "Renamed by user", enabled: true };
    const current = encode([edited, row, later]);
    const stripped = stripNcodeAutoRecallRegistry(
      current,
      encode([foreign]),
      layout,
    );
    expect(JSON.parse(stripped!)).toEqual([edited, later]);
  });

  it("deletes an originally absent empty registry but restores an existing empty registry", async () => {
    const files = await installed();
    const current = files.get(targets.registryPath)!;
    expect(stripNcodeAutoRecallRegistry(current, null, layout)).toBeNull();
    expect(
      JSON.parse(stripNcodeAutoRecallRegistry(current, "[]", layout)!),
    ).toEqual([]);
  });

  it("restores a pre-existing owned row without reverting later foreign rows", async () => {
    const files = await installed();
    const [row] = JSON.parse(files.get(targets.registryPath)!);
    const previous = {
      ...row,
      enabled: false,
      permissions: [],
      version: "0.9.0",
    };
    const current = encode([row, foreign]);
    expect(
      JSON.parse(
        stripNcodeAutoRecallRegistry(current, encode([previous]), layout)!,
      ),
    ).toEqual([previous, foreign]);
  });

  it("does not resurrect an already removed plugin or remove a foreign replacement", async () => {
    const files = await installed();
    const current = encode([foreign]);
    expect(
      stripNcodeAutoRecallRegistry(
        current,
        files.get(targets.registryPath)!,
        layout,
      ),
    ).toBe(current);
    const [row] = JSON.parse(files.get(targets.registryPath)!);
    expect(() =>
      stripNcodeAutoRecallRegistry(
        encode([{ ...row, path: "/replaced" }]),
        null,
        layout,
      ),
    ).toThrow("another installation");
    expect(stripNcodeAutoRecallRegistry(null, null, layout)).toBeNull();
  });
});
