import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  assertPrivateNode,
  type CliLinkPlan,
  type CliLinkReceipt,
  ensurePrivateDirectory,
  ensurePrivateFile,
  sameFilePath,
} from "@one-memory/runtime-control";

function escapeCmdPercent(value: string): string {
  return value.replaceAll("%", "%%");
}

function assertSafeCmdValue(value: string): string {
  if (/[\0\r\n"]/.test(value)) {
    throw new Error("cli_alias_target_invalid");
  }
  return value;
}

function containsNonAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 127) return true;
  }
  return false;
}

export function windowsCliShimContent(
  installRoot: string,
  binDirectory: string,
  targetPath: string,
): string {
  const safeInstallRoot = assertSafeCmdValue(installRoot);
  const safeTargetPath = assertSafeCmdValue(targetPath);
  const paths = pathsFor("win32", safeInstallRoot);
  const defaultBin = paths.join(safeInstallRoot, "bin");
  const hasNonAscii =
    containsNonAscii(installRoot) ||
    containsNonAscii(binDirectory) ||
    containsNonAscii(targetPath);
  const codePageLine = hasNonAscii ? ["chcp 65001 >nul"] : [];
  if (sameFilePath(binDirectory, defaultBin, "win32")) {
    return [
      "@echo off",
      "setlocal",
      ...codePageLine,
      'for %%I in ("%~dp0..") do set "ONE_MEMORY_INSTALL_ROOT=%%~fI"',
      '"%~dp0..\\current\\bin\\node.exe" "%~dp0..\\current\\bin\\memcloud.cjs" %*',
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n");
  }
  const targetDir = paths.dirname(safeTargetPath);
  const nodeTarget = paths.join(targetDir, "node.exe");
  const entryTarget = safeTargetPath.toLowerCase().endsWith(".cmd")
    ? paths.join(targetDir, "memcloud.cjs")
    : safeTargetPath;
  const formatExpr = (candidate: string): string => {
    const rel = paths.relative(binDirectory, candidate);
    return rel &&
      !paths.isAbsolute(rel) &&
      !rel.startsWith(`..${paths.sep}..${paths.sep}..`)
      ? `"%~dp0${escapeCmdPercent(rel.split("/").join("\\"))}"`
      : `"${escapeCmdPercent(candidate)}"`;
  };
  return [
    "@echo off",
    "setlocal",
    ...codePageLine,
    `set "ONE_MEMORY_INSTALL_ROOT=${escapeCmdPercent(safeInstallRoot)}"`,
    `${formatExpr(nodeTarget)} ${formatExpr(entryTarget)} %*`,
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

export function legacyWindowsCliShimContent(
  installRoot: string,
  binDirectory: string,
  targetPath: string,
): string {
  const safeInstallRoot = assertSafeCmdValue(installRoot);
  const safeTargetPath = assertSafeCmdValue(targetPath);
  const paths = pathsFor("win32", safeInstallRoot);
  const defaultBin = paths.join(safeInstallRoot, "bin");
  if (sameFilePath(binDirectory, defaultBin, "win32")) {
    return [
      "@echo off",
      "setlocal",
      'for %%I in ("%~dp0..") do set "ONE_MEMORY_INSTALL_ROOT=%%~fI"',
      'call "%~dp0..\\current\\bin\\one-memory.cmd" %*',
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n");
  }
  const relativeTarget = paths.relative(binDirectory, safeTargetPath);
  const invokeExpr =
    relativeTarget &&
    !paths.isAbsolute(relativeTarget) &&
    !relativeTarget.startsWith(`..${paths.sep}..${paths.sep}..`)
      ? `"%~dp0${escapeCmdPercent(relativeTarget.split("/").join("\\"))}"`
      : `"${escapeCmdPercent(safeTargetPath)}"`;
  return [
    "@echo off",
    "setlocal",
    `set "ONE_MEMORY_INSTALL_ROOT=${escapeCmdPercent(safeInstallRoot)}"`,
    `call ${invokeExpr} %*`,
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

function pathsFor(platform: NodeJS.Platform, sample?: string) {
  if (sample && (/^[A-Za-z]:/.test(sample) || sample.includes("\\"))) {
    return path.win32;
  }
  if (sample?.startsWith("/")) {
    return path.posix;
  }
  return platform === "win32" ? path.win32 : path.posix;
}

function linkBasename(linkPath: string, platform: NodeJS.Platform): string {
  return pathsFor(platform, linkPath)
    .basename(linkPath)
    .replace(/\.cmd$/i, "");
}

export async function planManagedCliAlias(
  compatibility: CliLinkPlan,
): Promise<CliLinkPlan> {
  return planManagedCliLink(compatibility, "memcloud");
}

/** Plan a managed link with an explicit name.
 *
 * `runtime-control/cli-link.ts` owns the managed link names. Since its
 * `01eedd8` it creates `<bin>/memcloud` (primary) plus `<bin>/one-memory`
 * (compat) itself; before that it created only `<bin>/one-memory`. This
 * primitive lets the CLI stay correct on either shape without editing that
 * package: create `memcloud` when the package does not, and remove the
 * `one-memory` compat the package's uninstall leaves behind when it does.
 */
export async function planManagedCliLink(
  compatibility: CliLinkPlan,
  name: string,
): Promise<CliLinkPlan> {
  const paths = pathsFor(compatibility.platform, compatibility.bin_directory);
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) {
    return {
      ...compatibility,
      status: "blocked",
      blocked_reason: "cli_alias_name_invalid",
      link_path: paths.join(compatibility.bin_directory, name),
    };
  }
  const linkPath = paths.join(
    compatibility.bin_directory,
    compatibility.platform === "win32" ? `${name}.cmd` : name,
  );
  const current = await lstat(linkPath).catch(() => null);
  if (!current) {
    return {
      ...compatibility,
      status: "create",
      blocked_reason: null,
      link_path: linkPath,
    };
  }
  if (compatibility.platform === "win32") {
    if (current.isSymbolicLink()) {
      const actual = paths.resolve(
        paths.dirname(linkPath),
        await readlink(linkPath),
      );
      if (!sameFilePath(actual, compatibility.target_path, "win32")) {
        return {
          ...compatibility,
          status: "blocked",
          blocked_reason: "cli_alias_unmanaged",
          link_path: linkPath,
        };
      }
      return {
        ...compatibility,
        status: "present",
        blocked_reason: null,
        link_path: linkPath,
      };
    }
    if (!current.isFile()) {
      return {
        ...compatibility,
        status: "blocked",
        blocked_reason: "cli_alias_unmanaged",
        link_path: linkPath,
      };
    }
    const expectedShim = windowsCliShimContent(
      compatibility.install_root,
      compatibility.bin_directory,
      compatibility.target_path,
    );
    const actualShim = await readFile(linkPath, "utf8").catch(() => null);
    if (actualShim !== expectedShim) {
      return {
        ...compatibility,
        status: "blocked",
        blocked_reason: "cli_alias_unmanaged",
        link_path: linkPath,
      };
    }
    return {
      ...compatibility,
      status: "present",
      blocked_reason: null,
      link_path: linkPath,
    };
  }
  if (!current.isSymbolicLink()) {
    return {
      ...compatibility,
      status: "blocked",
      blocked_reason: "cli_alias_unmanaged",
      link_path: linkPath,
    };
  }
  const actual = paths.resolve(
    paths.dirname(linkPath),
    await readlink(linkPath),
  );
  if (actual !== compatibility.target_path) {
    return {
      ...compatibility,
      status: "blocked",
      blocked_reason: "cli_alias_unmanaged",
      link_path: linkPath,
    };
  }
  // The link names our managed target. It may be dangling (the install tree was
  // already torn down), which is exactly the state during uninstall, so report
  // `present`: attribution is by link *target*, not by whether that target still
  // exists. Callers that only need the link to work can check existence.
  return {
    ...compatibility,
    status: "present",
    blocked_reason: null,
    link_path: linkPath,
  };
}

export async function installManagedCliAlias(
  plan: CliLinkPlan,
): Promise<CliLinkReceipt> {
  return installManagedCliLink(plan);
}

export async function installManagedCliLink(
  plan: CliLinkPlan,
): Promise<CliLinkReceipt> {
  if (plan.status === "blocked") {
    throw new Error(plan.blocked_reason ?? "cli_alias_blocked");
  }
  const linkName = linkBasename(plan.link_path, plan.platform);
  const refreshed = await planManagedCliLink(plan, linkName);
  if (
    !sameFilePath(refreshed.link_path, plan.link_path, plan.platform) ||
    !sameFilePath(refreshed.target_path, plan.target_path, plan.platform) ||
    refreshed.status !== plan.status
  ) {
    throw new Error("cli_alias_plan_stale");
  }
  if (plan.status === "present") return { ...plan, created: false };
  await access(plan.target_path).catch(() => {
    throw new Error("cli_alias_target_missing");
  });
  const existed = await lstat(plan.bin_directory).catch(() => null);
  if (plan.platform === "win32") {
    const winPaths = pathsFor("win32", plan.install_root);
    const defaultBin = winPaths.join(plan.install_root, "bin");
    if (!existed) {
      await ensurePrivateDirectory(plan.bin_directory, {
        verifyWindowsAcl: process.platform === "win32",
      });
    } else {
      await assertSafeDirectory(plan.bin_directory, plan.platform);
      if (
        existed.isDirectory() &&
        !existed.isSymbolicLink() &&
        sameFilePath(plan.bin_directory, defaultBin, "win32")
      ) {
        await ensurePrivateDirectory(plan.bin_directory, {
          verifyWindowsAcl: process.platform === "win32",
        });
      }
    }
    await assertSafeDirectory(plan.bin_directory, plan.platform);
    const shimContent = windowsCliShimContent(
      plan.install_root,
      plan.bin_directory,
      plan.target_path,
    );
    await writeFile(plan.link_path, shimContent, {
      encoding: "utf8",
      mode: 0o700,
      flag: "wx",
    });
    if (process.platform === "win32") {
      await ensurePrivateFile(plan.link_path);
    }
    return { ...plan, created: true };
  }
  await mkdir(plan.bin_directory, { recursive: true, mode: 0o700 });
  if (!existed) await chmod(plan.bin_directory, 0o700);
  await assertSafeDirectory(plan.bin_directory, plan.platform);
  await symlink(plan.target_path, plan.link_path, "file").catch(() => {
    throw new Error("cli_alias_plan_stale");
  });
  return { ...plan, created: true };
}

export async function rollbackManagedCliAlias(
  receipt: CliLinkReceipt,
): Promise<void> {
  return rollbackManagedCliLink(receipt);
}

export async function rollbackManagedCliLink(
  receipt: CliLinkReceipt,
): Promise<void> {
  if (!receipt.created) return;
  await removeExactAlias(receipt, false);
}

export async function removeManagedCliAlias(
  plan: CliLinkPlan,
): Promise<"removed" | "not-installed"> {
  return removeManagedCliLink(plan);
}

export async function removeManagedCliLink(
  plan: CliLinkPlan,
): Promise<"removed" | "not-installed"> {
  const linkName = linkBasename(plan.link_path, plan.platform);
  const refreshed = await planManagedCliLink(plan, linkName);
  if (refreshed.status === "create") return "not-installed";
  // A dangling symlink is reported as `blocked` because the plan resolves the
  // link target. That is exactly the state after `applyLocalUninstall` removes
  // `current/` but not the compat link, so a link that still *names* our
  // managed target must be removed. A link pointing anywhere else stays a
  // refusal — the CLI never deletes an entry it cannot attribute to us.
  await removeExactAlias({ ...refreshed, created: true }, true);
  return "removed";
}

async function removeExactAlias(
  receipt: CliLinkReceipt,
  strict: boolean,
): Promise<void> {
  const info = await lstat(receipt.link_path).catch(() => null);
  if (!info) return;
  if (receipt.platform === "win32" && info.isFile() && !info.isSymbolicLink()) {
    const expectedShim = windowsCliShimContent(
      receipt.install_root,
      receipt.bin_directory,
      receipt.target_path,
    );
    const actualShim = await readFile(receipt.link_path, "utf8").catch(
      () => null,
    );
    if (actualShim !== expectedShim) {
      if (strict) throw new Error("cli_alias_unmanaged");
      return;
    }
    await assertSafeDirectory(receipt.bin_directory, receipt.platform);
    await rm(receipt.link_path);
    return;
  }
  if (!info.isSymbolicLink()) {
    if (strict) throw new Error("cli_alias_unmanaged");
    return;
  }
  const paths = pathsFor(receipt.platform, receipt.link_path);
  const target = paths.resolve(
    paths.dirname(receipt.link_path),
    await readlink(receipt.link_path),
  );
  if (!sameFilePath(target, receipt.target_path, receipt.platform)) {
    if (strict) throw new Error("cli_alias_unmanaged");
    return;
  }
  await assertSafeDirectory(receipt.bin_directory, receipt.platform);
  await rm(receipt.link_path);
}

async function assertSafeDirectory(
  directory: string,
  platform: NodeJS.Platform,
): Promise<void> {
  try {
    await assertPrivateNode(directory, {
      platform,
      expectedType: "directory",
      forbiddenModeMask: 0o022,
      verifyWindowsAcl: process.platform === "win32",
    });
  } catch {
    throw new Error("cli_alias_directory_unsafe");
  }
}
