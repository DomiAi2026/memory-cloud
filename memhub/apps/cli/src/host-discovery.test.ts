import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { listHosts } from "./host-flow.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "host-discovery-"));
  roots.push(home);
  const bin = path.join(home, "bin");
  await mkdir(bin);
  return { home, bin, env: { PATH: bin, ONE_MEMORY_HOST_HOME: home } };
}

it("does not mistake leftover client directories and connector files for installed clients", async () => {
  const { home, env } = await fixture();
  for (const dir of [".qwen", ".hermes", ".pi/agent", ".n-code", ".cursor", ".codex"]) {
    await mkdir(path.join(home, dir, "skills/memcloud-recall"), { recursive: true });
    await writeFile(path.join(home, dir, "skills/memcloud-recall/SKILL.md"), "connector-owned skill");
  }
  await writeFile(path.join(home, ".qwen/settings.json"), '{"mcpServers":{"one-memory":{}}}');
  await writeFile(path.join(home, ".hermes/config.yaml"), "mcp_servers: {}\n");
  const document = await listHosts(home, env);
  expect(document.hosts.filter((host) => host.present).map((host) => host.host_id)).toEqual([]);
});

it("detects a real client executable without launching it or requiring a pre-existing config directory", async () => {
  const { home, bin, env } = await fixture();
  await writeFile(path.join(bin, "qwen"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  const document = await listHosts(home, env);
  expect(document.hosts.filter((host) => host.present).map((host) => host.host_id)).toEqual(["qwen-code"]);
});

it("does not treat non-executable PATH files as installed clients", async () => {
  const { home, bin, env } = await fixture();
  await mkdir(path.join(home, ".hermes"));
  await writeFile(path.join(bin, "hermes"), "not an executable");
  await chmod(path.join(bin, "hermes"), 0o600);
  expect((await listHosts(home, env)).hosts.find((host) => host.host_id === "hermes")?.present).toBe(false);
});

it("ignores backup and invalid DeepSeek Harness profile directories", async () => {
  const { home, env } = await fixture();
  for (const profile of ["web", "desktop.bak-20260930162940", "node_modules", "desktop-bak-20260930"]) {
    const directory = path.join(home, ".dsh/profiles", profile);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "cordis.yml"), "plugins: []\n");
  }
  const document = await listHosts(home, env);
  expect(document.hosts.filter((host) => host.host_id.startsWith("deepseek-harness:")).map((host) => host.host_id))
    .toEqual(["deepseek-harness:web"]);
});

it.skipIf(process.platform !== "darwin")("recognizes desktop apps without a CLI command, but not empty app bundles", async () => {
  const { home, env } = await fixture();
  const app = path.join(home, "Applications/N Code.app/Contents/MacOS");
  await mkdir(app, { recursive: true });
  expect((await listHosts(home, env)).hosts.find((host) => host.host_id === "n-code")?.present).toBe(false);
  await writeFile(path.join(app, "N Code"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  expect((await listHosts(home, env)).hosts.filter((host) => host.present).map((host) => host.host_id))
    .toEqual(["n-code"]);
});

it("does not treat an executable directory on PATH as a client program", async () => {
  const { home, bin, env } = await fixture();
  await mkdir(path.join(bin, "pi"));
  expect((await listHosts(home, env)).hosts.find((host) => host.host_id === "pi")?.present).toBe(false);
});

it("detects Antigravity via agy CLI and ignores leftover ~/.gemini/config files", async () => {
  const { home, bin, env } = await fixture();
  await mkdir(path.join(home, ".gemini/config/skills/memcloud-recall"), { recursive: true });
  await writeFile(path.join(home, ".gemini/config/mcp_config.json"), '{"mcpServers":{"memory-cloud":{}}}');
  expect((await listHosts(home, env)).hosts.find((host) => host.host_id === "antigravity")?.present).toBe(false);

  await writeFile(path.join(bin, "agy"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  expect((await listHosts(home, env)).hosts.filter((host) => host.present).map((host) => host.host_id)).toEqual([
    "antigravity",
  ]);
});
