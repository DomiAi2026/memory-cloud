import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { applyInstallerPathRemoval, planInstallerPathRemoval } from "./installer-path-links.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "installer-path-removal-"));
  roots.push(root);
  const install = path.join(root, ".memcloud");
  const bin = path.join(root, "bin");
  await mkdir(install, { mode: 0o700 });
  await mkdir(bin, { mode: 0o755 });
  const link = path.join(bin, "memcloud");
  const target = path.join(install, "current", "bin", "one-memory");
  await symlink(target, link);
  const receipt = path.join(install, "path-links.json");
  await writeFile(receipt, JSON.stringify({ schema_version: 1, install_root: install, links: [{ path: link, target }] }), { mode: 0o600 });
  return { root, install, bin, link, target, receipt };
}

it("plans without side effects and removes only a recorded link still pointing to this install", async () => {
  const value = await fixture();
  const plan = await planInstallerPathRemoval(value.install);
  expect(await readlink(value.link)).toBe(value.target);
  expect(plan?.links).toEqual([{ path: value.link, target: value.target }]);
  expect(await applyInstallerPathRemoval(plan!)).toEqual([value.link]);
  await expect(lstat(value.link)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(value.receipt)).rejects.toMatchObject({ code: "ENOENT" });
});

it("preserves a link the user replaced after uninstall preview", async () => {
  const value = await fixture();
  const plan = await planInstallerPathRemoval(value.install);
  await rm(value.link);
  await symlink("/other/tool", value.link);
  expect(await applyInstallerPathRemoval(plan!)).toEqual([]);
  expect(await readlink(value.link)).toBe("/other/tool");
});

it("refuses changed or untrusted receipts before deleting links", async () => {
  const value = await fixture();
  const plan = await planInstallerPathRemoval(value.install);
  await writeFile(value.receipt, "{}");
  await expect(applyInstallerPathRemoval(plan!)).rejects.toThrow("installer_path_receipt_changed");
  expect(await readlink(value.link)).toBe(value.target);
  await expect(planInstallerPathRemoval(value.install)).rejects.toThrow("installer_path_receipt_invalid");
});

it("refuses traversal, wrong target, non-command paths and public receipt permissions", async () => {
  const value = await fixture();
  for (const link of [
    { path: path.join(value.bin, "../bin/memcloud"), target: value.target },
    { path: value.link, target: "/another/install/bin/tool" },
    { path: path.join(value.bin, "other"), target: value.target },
  ]) {
    // Keep the traversal spelling instead of path.join's normalization.
    if (link.path === value.link && link.target === value.target) link.path = `${value.bin}/../bin/memcloud`;
    await writeFile(value.receipt, JSON.stringify({ schema_version: 1, install_root: value.install, links: [link] }));
    await expect(planInstallerPathRemoval(value.install)).rejects.toThrow("installer_path_receipt_invalid");
  }
  await writeFile(value.receipt, JSON.stringify({ schema_version: 1, install_root: value.install, links: [{ path: value.link, target: value.target }] }));
  await chmod(value.receipt, 0o666);
  await expect(planInstallerPathRemoval(value.install)).rejects.toThrow("installer_path_receipt_unsafe");
  expect(await readlink(value.link)).toBe(value.target);
});

it("leaves installations predating PATH link receipts untouched", async () => {
  const value = await fixture();
  await rm(value.receipt);
  expect(await planInstallerPathRemoval(value.install)).toBeNull();
  expect(await readlink(value.link)).toBe(value.target);
});
