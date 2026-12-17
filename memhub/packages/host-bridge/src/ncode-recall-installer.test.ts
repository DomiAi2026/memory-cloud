import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { ncodeAutoRecallTargets } from "./ncode-auto-recall.js";
import {
  applyRecallInstall,
  applyRecallUninstall,
  ncodeLayout,
  planRecallInstall,
  planRecallUninstall,
} from "./recall-installer.js";
import { checkSkillDrift, planSkillSync } from "./skill-drift.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ncode-install-recall-"));
  roots.push(root);
  const layout = ncodeLayout(
    path.join(root, "agents"),
    path.join(root, "native"),
  );
  const targets = ncodeAutoRecallTargets(layout)!;
  const runtime = {
    runtimeCommand: process.execPath,
    mcpEntryPath: path.join(import.meta.dirname, "../dist/mcp.cjs"),
    recallCliPath: path.join(import.meta.dirname, "../dist/recall-cli.cjs"),
    discoveryPath: path.join(root, "missing-broker.json"),
    credentialFile: path.join(root, "missing-credential.json"),
    captureCommand: "/bin/true",
  };
  return { root, layout, targets, runtime };
}
const foreign = { id: "another", path: "/another/plugin", enabled: true };

it("upgrades a legacy NCode install, preserves user plugin state, and removes only its registration", async () => {
  const { layout, targets, runtime } = await fixture();
  await mkdir(path.dirname(targets.registryPath), { recursive: true });
  await writeFile(targets.registryPath, JSON.stringify([foreign]));
  const { recallCliPath: _recall, ...legacy } = runtime;
  await applyRecallInstall(await planRecallInstall(layout, legacy));
  const sync = await planSkillSync(layout, runtime);
  expect(sync?.requiresConfirmation).toBe(false);
  if (!sync) throw new Error("legacy install missing native upgrade");
  await applyRecallInstall(sync.plan);
  const registered = JSON.parse(await readFile(targets.registryPath, "utf8"));
  expect(registered[0]).toEqual(foreign);
  expect(registered[1]).toMatchObject({
    id: "memory-cloud-auto-recall",
    path: targets.pluginRoot,
    enabled: true,
  });
  expect(await readFile(targets.files[2], "utf8")).toContain(
    '"--inject", "n-code"',
  );
  registered[1] = {
    ...registered[1],
    enabled: false,
    permissions: [],
    scope: { mode: "projects", projects: ["/one"] },
  };
  registered.push({ id: "later", enabled: false });
  await writeFile(targets.registryPath, JSON.stringify(registered));
  expect(await planSkillSync(layout, runtime)).toBeNull();
  await applyRecallInstall(await planRecallInstall(layout, runtime));
  expect(JSON.parse(await readFile(targets.registryPath, "utf8"))).toEqual(
    registered,
  );
  await applyRecallUninstall(await planRecallUninstall(layout));
  expect(JSON.parse(await readFile(targets.registryPath, "utf8"))).toEqual([
    foreign,
    { id: "later", enabled: false },
  ]);
  await expect(readFile(targets.files[0])).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("classifies edited native extension code as modified", async () => {
  const { layout, targets, runtime } = await fixture();
  await applyRecallInstall(await planRecallInstall(layout, runtime));
  await writeFile(targets.files[2], "user code");
  expect(await checkSkillDrift(layout, runtime)).toMatchObject({
    state: "modified",
  });
  const removal = await planRecallUninstall(layout);
  expect(removal.review?.length).toBeGreaterThan(0);
});

it("rejects a linked native plugin directory before writing shared agent files", async () => {
  const { root, layout, runtime } = await fixture();
  const outside = path.join(root, "outside");
  await mkdir(outside);
  await mkdir(layout.ncodeDataRoot!);
  await symlink(outside, path.join(layout.ncodeDataRoot!, "plugins"));
  await expect(planRecallInstall(layout, runtime)).rejects.toThrow(
    /symbolic link/,
  );
  await expect(readFile(layout.configPath!)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("refuses a native root replaced after preview with zero shared writes", async () => {
  const { layout, runtime } = await fixture();
  await mkdir(layout.ncodeDataRoot!);
  const plan = await planRecallInstall(layout, runtime);
  await rename(layout.ncodeDataRoot!, `${layout.ncodeDataRoot}-old`);
  await mkdir(layout.ncodeDataRoot!);
  await expect(applyRecallInstall(plan)).rejects.toThrow(
    /root identity changed/,
  );
  await expect(readFile(layout.configPath!)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("reports an unparseable native registry as modified while installation still refuses it", async () => {
  const { layout, targets, runtime } = await fixture();
  await applyRecallInstall(await planRecallInstall(layout, runtime));
  await writeFile(targets.registryPath, "invalid");
  expect(await checkSkillDrift(layout, runtime)).toMatchObject({
    state: "modified",
  });
  await expect(
    planRecallInstall(layout, runtime).then((plan) => applyRecallInstall(plan)),
  ).rejects.toThrow(/not valid JSON/);
});
