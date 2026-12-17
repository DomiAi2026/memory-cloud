import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  applyRecallInstall,
  applyRecallUninstall,
  hermesLayout,
  planRecallInstall,
  planRecallUninstall,
  previewRecallInstall,
  previewRecallUninstall,
} from "./recall-installer.js";
import { checkSkillDrift, planSkillSync } from "./skill-drift.js";
import { readYamlMemoryProvider } from "./yaml-mcp.js";

const roots: string[] = [];

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "memhub-hermes-provider-"));
  roots.push(root);
  const hermes = path.join(root, ".hermes");
  const source = path.join(root, "assets", "hy_memory");
  await mkdir(source, { recursive: true });
  await Promise.all([
    writeFile(path.join(source, "__init__.py"), "provider = 'fixture'\n"),
    writeFile(path.join(source, "provider.py"), "class Provider: pass\n"),
    writeFile(path.join(source, "plugin.yaml"), "name: hy_memory\n"),
  ]);
  await mkdir(hermes, { recursive: true });
  await writeFile(
    path.join(hermes, "config.yaml"),
    "# keep\nmemory:\n  provider: existing_provider\n  compact: true\nmodels:\n  default: test\n",
  );
  const runtime = {
    runtimeCommand: "/synthetic/node",
    mcpEntryPath: "/synthetic/mcp.cjs",
    discoveryPath: path.join(root, "broker.json"),
    credentialFile: path.join(root, "credential"),
    hermesProviderSource: source,
  };
  return { root, hermes, source, runtime, layout: hermesLayout(hermes) };
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("Hermes native provider install", () => {
  it("replaces the selected provider and restores it on managed uninstall", async () => {
    const value = await fixture();
    const plan = await planRecallInstall(value.layout, value.runtime, {
      takeover: true,
    });
    const preview = await previewRecallInstall(plan);
    expect(preview.files.map((file) => file.path)).toEqual(
      expect.arrayContaining([
        path.join(value.hermes, "config.yaml"),
        path.join(value.hermes, "plugins/hy_memory/provider.py"),
        path.join(value.hermes, "plugins/hy_memory/connection.json"),
      ]),
    );
    await applyRecallInstall(plan, preview.fingerprint);

    const config = await readFile(
      path.join(value.hermes, "config.yaml"),
      "utf8",
    );
    expect(readYamlMemoryProvider(config)).toEqual({
      existed: true,
      value: "hy_memory",
    });
    expect(config).toContain("compact: true");
    expect(config).toContain("models:");
    const connection = JSON.parse(
      await readFile(
        path.join(value.hermes, "plugins/hy_memory/connection.json"),
        "utf8",
      ),
    );
    expect(connection).toEqual({
      schema_version: 1,
      transport: "memhub-broker",
      discovery_path: value.runtime.discoveryPath,
      credential_file: value.runtime.credentialFile,
    });

    const removal = await planRecallUninstall(value.layout);
    const removalPreview = previewRecallUninstall(removal);
    await applyRecallUninstall(removal, removalPreview.fingerprint);
    const restored = await readFile(
      path.join(value.hermes, "config.yaml"),
      "utf8",
    );
    expect(readYamlMemoryProvider(restored)).toEqual({
      existed: true,
      value: "existing_provider",
    });
    await expect(
      readFile(path.join(value.hermes, "plugins/hy_memory/provider.py")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the original provider lineage across reinstall", async () => {
    const value = await fixture();
    let plan = await planRecallInstall(value.layout, value.runtime, {
      takeover: true,
    });
    await applyRecallInstall(plan);
    await writeFile(
      path.join(value.source, "provider.py"),
      "class ProviderV2: pass\n",
    );
    plan = await planRecallInstall(value.layout, value.runtime, {
      takeover: true,
    });
    await applyRecallInstall(plan);

    const removal = await planRecallUninstall(value.layout);
    await applyRecallUninstall(removal);
    const restored = await readFile(
      path.join(value.hermes, "config.yaml"),
      "utf8",
    );
    expect(readYamlMemoryProvider(restored).value).toBe("existing_provider");
    await expect(
      readFile(path.join(value.hermes, "plugins/hy_memory/provider.py")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to remove modified provider files", async () => {
    const value = await fixture();
    const plan = await planRecallInstall(value.layout, value.runtime, {
      takeover: true,
    });
    await applyRecallInstall(plan);
    await writeFile(
      path.join(value.hermes, "plugins/hy_memory/provider.py"),
      "user modification\n",
    );
    await expect(planRecallUninstall(value.layout)).rejects.toThrow(
      /provider files changed/,
    );
  });
  it("does not hide a user's provider change behind a stale earlier asset", async () => {
    const value = await fixture();
    await applyRecallInstall(
      await planRecallInstall(value.layout, value.runtime, { takeover: true }),
    );
    await writeFile(path.join(value.source, "__init__.py"), "new asset");
    await writeFile(
      path.join(value.hermes, "plugins/hy_memory/provider.py"),
      "user modification",
    );
    expect(await checkSkillDrift(value.layout, value.runtime)).toMatchObject({
      state: "modified",
    });
    expect(await planSkillSync(value.layout, value.runtime)).toMatchObject({
      requiresConfirmation: true,
    });
  });

  it("refuses recursive removal when the user added a file to the provider tree", async () => {
    const value = await fixture();
    await applyRecallInstall(
      await planRecallInstall(value.layout, value.runtime, { takeover: true }),
    );
    const extra = path.join(value.hermes, "plugins/hy_memory/user.txt");
    await writeFile(extra, "keep me");
    await expect(planRecallUninstall(value.layout)).rejects.toThrow(
      /unrecorded files/,
    );
    expect(await readFile(extra, "utf8")).toBe("keep me");
  });

  it("upgrades a local provider to the current cloud login without embedding a token", async () => {
    const value = await fixture();
    await applyRecallInstall(
      await planRecallInstall(value.layout, value.runtime, { takeover: true }),
    );
    const runtime = {
      ...value.runtime,
      cloud: { baseUrl: "https://memory.example" },
      dataDir: path.join(value.root, "data"),
    };
    const sync = await planSkillSync(value.layout, runtime);
    expect(sync?.requiresConfirmation).toBe(false);
    if (!sync) throw new Error("missing cloud upgrade");
    await applyRecallInstall(sync.plan);
    expect(
      JSON.parse(
        await readFile(
          path.join(value.hermes, "plugins/hy_memory/connection.json"),
          "utf8",
        ),
      ),
    ).toEqual({
      schema_version: 1,
      transport: "memory-cloud",
      base_url: "https://memory.example",
      data_dir: runtime.dataDir,
    });
    expect(await planSkillSync(value.layout, runtime)).toBeNull();
  });
  it("safely discards only its own generated Python bytecode on upgrade and removal", async () => {
    const value = await fixture();
    await applyRecallInstall(
      await planRecallInstall(value.layout, value.runtime, { takeover: true }),
    );
    const cache = path.join(value.hermes, "plugins/hy_memory/__pycache__");
    await mkdir(cache, { recursive: true });
    await writeFile(
      path.join(cache, "provider.cpython-311.pyc"),
      Buffer.from([0xff, 0, 0xfe]),
    );
    await applyRecallInstall(
      await planRecallInstall(value.layout, value.runtime),
    );
    await mkdir(cache, { recursive: true });
    await writeFile(
      path.join(cache, "__init__.cpython-311.pyc"),
      Buffer.from([0xff, 0, 0xfe]),
    );
    await applyRecallUninstall(await planRecallUninstall(value.layout));
    await expect(
      readFile(path.join(cache, "__init__.cpython-311.pyc")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});
