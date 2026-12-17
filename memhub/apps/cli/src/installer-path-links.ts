import { createHash } from "node:crypto";
import { lstat, readFile, readlink, unlink } from "node:fs/promises";
import path from "node:path";
import { assertPrivateNode, sameFilePath } from "@one-memory/runtime-control";
import {
  legacyWindowsCliShimContent,
  windowsCliShimContent,
} from "./managed-cli-link.js";

function isWindowsPathLike(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function pathPlatformFor(
  platform: NodeJS.Platform,
  ...samples: Array<string | undefined>
): NodeJS.Platform {
  if (platform === "win32") return "win32";
  return samples.some(
    (sample) => sample !== undefined && isWindowsPathLike(sample),
  )
    ? "win32"
    : platform;
}

export interface InstallerPathRemoval {
  receipt: string;
  digest: string;
  installRoot: string;
  links: Array<{ path: string; target: string }>;
}

function absolute(value: unknown): value is string {
  if (typeof value !== "string" || /[\0\r\n\t]/.test(value)) return false;
  const paths = isWindowsPathLike(value) ? path.win32 : path;
  return paths.isAbsolute(value) && paths.normalize(value) === value;
}
function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
async function readPrivateReceipt(file: string): Promise<string | null> {
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (info === null) return null;
  if (info.size > 16384) {
    throw new Error("installer_path_receipt_unsafe");
  }
  try {
    await assertPrivateNode(file, {
      expectedType: "file",
      forbiddenModeMask: 0o077,
    });
  } catch {
    throw new Error("installer_path_receipt_unsafe");
  }
  return readFile(file, "utf8");
}

/** Receipt written by install.sh / install.ps1; absence preserves pre-receipt installs. */
export async function planInstallerPathRemoval(
  installRoot: string,
): Promise<InstallerPathRemoval | null> {
  const effective = pathPlatformFor(process.platform, installRoot);
  const paths = effective === "win32" ? path.win32 : path;
  const root = paths.resolve(installRoot);
  const receipt = paths.join(root, "path-links.json");
  const raw = await readPrivateReceipt(receipt);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("installer_path_receipt_invalid");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("installer_path_receipt_invalid");
  }
  const value = parsed as Record<string, unknown>;
  if (
    value.schema_version !== 1 ||
    typeof value.install_root !== "string" ||
    !sameFilePath(value.install_root, root, effective) ||
    !Array.isArray(value.links) ||
    value.links.length !== 1 ||
    Object.keys(value).some(
      (key) => !["schema_version", "install_root", "links"].includes(key),
    )
  ) {
    throw new Error("installer_path_receipt_invalid");
  }
  const expectedLinkNames =
    effective === "win32"
      ? new Set(["memcloud.cmd", "memcloud"])
      : new Set(["memcloud"]);
  const expectedTargets =
    effective === "win32"
      ? [
          paths.join(root, "current", "bin", "memcloud.cmd"),
          paths.join(root, "current", "bin", "memcloud.exe"),
          paths.join(root, "current", "bin", "memcloud"),
          paths.join(root, "current", "bin", "one-memory.cmd"),
          paths.join(root, "current", "bin", "one-memory.exe"),
          paths.join(root, "current", "bin", "one-memory"),
        ]
      : [
          paths.join(root, "current", "bin", "memcloud"),
          paths.join(root, "current", "bin", "one-memory"),
        ];
  const links: InstallerPathRemoval["links"] = [];
  for (const entry of value.links) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw new Error("installer_path_receipt_invalid");
    const link = entry as Record<string, unknown>;
    if (
      !absolute(link.path) ||
      !expectedLinkNames.has(paths.basename(link.path).toLowerCase()) ||
      typeof link.target !== "string" ||
      !expectedTargets.some((candidate) =>
        sameFilePath(link.target as string, candidate, effective),
      ) ||
      Object.keys(link).some((key) => !["path", "target"].includes(key))
    ) {
      throw new Error("installer_path_receipt_invalid");
    }
    links.push({ path: link.path, target: link.target });
  }
  return { receipt, installRoot: root, digest: digest(raw), links };
}

/** Never remove a replaced file or a link that now targets a different tool. */
export async function applyInstallerPathRemoval(
  plan: InstallerPathRemoval,
): Promise<string[]> {
  const effective = pathPlatformFor(process.platform, plan.installRoot);
  const paths = effective === "win32" ? path.win32 : path;
  const raw = await readPrivateReceipt(plan.receipt);
  if (raw === null || digest(raw) !== plan.digest)
    throw new Error("installer_path_receipt_changed");
  const live = await planInstallerPathRemoval(plan.installRoot);
  if (
    !live ||
    live.receipt !== plan.receipt ||
    JSON.stringify(live.links) !== JSON.stringify(plan.links)
  ) {
    throw new Error("installer_path_receipt_changed");
  }
  const defaultBin =
    effective === "win32"
      ? {
          path: paths.join(plan.installRoot, "bin", "memcloud.cmd"),
          target: paths.join(
            plan.installRoot,
            "current",
            "bin",
            "memcloud.cmd",
          ),
        }
      : {
          path: paths.join(plan.installRoot, "bin", "memcloud"),
          target: paths.join(plan.installRoot, "current", "bin", "memcloud"),
        };
  const removed: string[] = [];
  for (const link of [...live.links, defaultBin]) {
    try {
      await assertPrivateNode(paths.dirname(link.path), {
        platform: effective,
        expectedType: "directory",
        forbiddenModeMask: 0o022,
        verifyWindowsAcl: process.platform === "win32",
      });
    } catch {
      continue;
    }
    const info = await lstat(link.path).catch(() => null);
    if (!info) continue;
    if (effective === "win32" && info.isFile() && !info.isSymbolicLink()) {
      const expectedShim = windowsCliShimContent(
        plan.installRoot,
        paths.dirname(link.path),
        link.target,
      );
      const legacyShim = legacyWindowsCliShimContent(
        plan.installRoot,
        paths.dirname(link.path),
        link.target,
      );
      const actualShim = await readFile(link.path, "utf8").catch(() => null);
      if (actualShim !== expectedShim && actualShim !== legacyShim) continue;
      await unlink(link.path);
      removed.push(link.path);
      continue;
    }
    if (!info.isSymbolicLink()) continue;
    const actual = paths.resolve(
      paths.dirname(link.path),
      await readlink(link.path),
    );
    if (!sameFilePath(actual, link.target, effective)) continue;
    await unlink(link.path);
    removed.push(link.path);
  }
  await unlink(plan.receipt);
  return removed;
}
