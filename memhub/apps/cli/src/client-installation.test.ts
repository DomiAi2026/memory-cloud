import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { recallHosts } from "@one-memory/runtime-control";
import { afterEach, expect, it } from "vitest";
import { isClientInstalled } from "./client-installation.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

it.each(["noomy", "n-code", "ncode"])(
  "recognizes the %s command without launching it",
  async (command) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "noomy-install-"));
    roots.push(root);
    const bin = path.join(root, "bin");
    await mkdir(bin);
    const host = (await recallHosts(root, {})).find(
      (row) => row.hostId === "n-code",
    )!;
    const environment = { PATH: bin };
    expect(await isClientInstalled(host, root, environment)).toBe(false);
    const entry = path.join(
      bin,
      command + (process.platform === "win32" ? ".EXE" : ""),
    );
    await writeFile(entry, "do not execute this fixture");
    await chmod(entry, 0o755);
    expect(await isClientInstalled(host, root, environment)).toBe(true);
  },
);

it.skipIf(process.platform !== "darwin")(
  "recognizes Noomy.app only with an installed executable",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "noomy-bundle-"));
    roots.push(root);
    const host = (await recallHosts(root, {})).find(
      (row) => row.hostId === "n-code",
    )!;
    const bin = path.join(root, "Applications/Noomy.app/Contents/MacOS");
    await mkdir(bin, { recursive: true });
    expect(await isClientInstalled(host, root, { PATH: "" })).toBe(false);
    const entry = path.join(bin, "Noomy");
    await writeFile(entry, "do not execute this fixture");
    await chmod(entry, 0o755);
    expect(await isClientInstalled(host, root, { PATH: "" })).toBe(true);
  },
);

it("recognizes the agy command for Antigravity without launching it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "antigravity-install-"));
  roots.push(root);
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const host = (await recallHosts(root, {})).find(
    (row) => row.hostId === "antigravity",
  );
  expect(host).toBeDefined();
  if (!host) throw new Error("expected antigravity host");
  const environment = { PATH: bin };
  expect(await isClientInstalled(host, root, environment)).toBe(false);
  const entry = path.join(
    bin,
    "agy" + (process.platform === "win32" ? ".EXE" : ""),
  );
  await writeFile(entry, "do not execute this fixture");
  await chmod(entry, 0o755);
  expect(await isClientInstalled(host, root, environment)).toBe(true);
});

it.skipIf(process.platform === "win32")(
  "detects ~/.local/bin/agy for Antigravity even when ~/.local/bin is not on PATH",
  async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "antigravity-local-bin-"),
    );
    roots.push(root);
    const localBin = path.join(root, ".local", "bin");
    await mkdir(localBin, { recursive: true });
    const host = (await recallHosts(root, {})).find(
      (row) => row.hostId === "antigravity",
    );
    expect(host).toBeDefined();
    if (!host) throw new Error("expected antigravity host");
    expect(await isClientInstalled(host, root, { PATH: "" })).toBe(false);
    const agy = path.join(localBin, "agy");
    await writeFile(agy, "#!/bin/sh\nexit 99\n");
    await chmod(agy, 0o755);
    expect(await isClientInstalled(host, root, { PATH: "" })).toBe(true);
  },
);

it.skipIf(process.platform !== "darwin")(
  "recognizes Antigravity.app and Antigravity IDE.app, never Antigravity Tools.app",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "antigravity-bundle-"));
    roots.push(root);
    const host = (await recallHosts(root, {})).find(
      (row) => row.hostId === "antigravity",
    );
    expect(host).toBeDefined();
    if (!host) throw new Error("expected antigravity host");

    const thirdPartyBin = path.join(
      root,
      "Applications/Antigravity Tools.app/Contents/MacOS",
    );
    await mkdir(thirdPartyBin, { recursive: true });
    await writeFile(
      path.join(thirdPartyBin, "Antigravity Tools"),
      "do not execute",
    );
    await chmod(path.join(thirdPartyBin, "Antigravity Tools"), 0o755);
    expect(await isClientInstalled(host, root, { PATH: "" })).toBe(false);

    const ideBin = path.join(
      root,
      "Applications/Antigravity IDE.app/Contents/MacOS",
    );
    await mkdir(ideBin, { recursive: true });
    await writeFile(path.join(ideBin, "Antigravity IDE"), "do not execute");
    await chmod(path.join(ideBin, "Antigravity IDE"), 0o755);
    expect(await isClientInstalled(host, root, { PATH: "" })).toBe(true);
  },
);
