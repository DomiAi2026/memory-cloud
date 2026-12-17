import { lstat, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { normalizeReadlinkTarget, sameFilePath } from "../../fs-security.js";
import {
  applyLocalUninstall,
  isManagedWindowsShimForInstallRoot,
  type LocalUninstallPlan,
  type LocalUninstallReceipt,
  planLocalUninstall,
} from "../../local-install.js";

export type WindowsUninstallPlan = LocalUninstallPlan;
export type WindowsUninstallReceipt = LocalUninstallReceipt;

/**
 * Plan removing the managed Windows installation while preserving the data
 * directory, Credential Manager entries, and SID/DACL-secured user data.
 */
export async function planWindowsUninstall(options: {
  installRoot: string;
  home: string;
  dataDir: string | null;
  cliLinkPath: string | null;
  stopsService: boolean;
}): Promise<WindowsUninstallPlan> {
  const basePlan = await planLocalUninstall(options);
  if (basePlan.cli_link) {
    await assertManagedWindowsCliLink(basePlan.cli_link, basePlan.install_root);
  }
  return basePlan;
}

export async function applyWindowsUninstall(
  plan: WindowsUninstallPlan,
): Promise<WindowsUninstallReceipt> {
  if (plan.cli_link) {
    await assertManagedWindowsCliLink(plan.cli_link, plan.install_root);
  }
  return applyLocalUninstall(plan);
}

async function assertManagedWindowsCliLink(
  cliLinkPath: string,
  installRoot: string,
): Promise<void> {
  const info = await lstat(cliLinkPath).catch(() => null);
  if (info === null) return;
  if (info.isSymbolicLink()) {
    const target = normalizeReadlinkTarget(
      await readlink(cliLinkPath),
      "win32",
    );
    const resolved = path.win32.resolve(
      path.win32.dirname(cliLinkPath),
      target,
    );
    const expectedOneMemory = path.win32.join(
      installRoot,
      "current",
      "bin",
      "one-memory.cmd",
    );
    const expectedMemcloud = path.win32.join(
      installRoot,
      "current",
      "bin",
      "memcloud.cmd",
    );
    if (
      !sameFilePath(resolved, expectedOneMemory, "win32") &&
      !sameFilePath(resolved, expectedMemcloud, "win32")
    ) {
      throw new Error("windows_cli_link_unmanaged");
    }
    return;
  }
  if (!info.isFile()) throw new Error("windows_cli_link_unmanaged");
  const actual = await readFile(cliLinkPath, "utf8");
  if (!isManagedWindowsShimForInstallRoot(actual, cliLinkPath, installRoot)) {
    throw new Error("windows_cli_link_unmanaged");
  }
}
