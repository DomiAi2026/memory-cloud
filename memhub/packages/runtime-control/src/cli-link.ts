import {
  access,
  lstat,
  mkdir,
  readFile,
  readlink,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  assertPrivateNode,
  ensurePrivateDirectory,
  ensurePrivateFile,
  escapeCmdPercent,
  normalizeReadlinkTarget,
  rmWithRetry,
  sameFilePath,
} from "./fs-security.js";

export interface CliLinkPlan {
  schema_version: 1;
  platform: NodeJS.Platform;
  home: string;
  install_root: string;
  bin_directory: string;
  status: "create" | "present" | "blocked";
  blocked_reason: string | null;
  link_path: string;
  target_path: string;
  compat_link_path?: string;
  compat_target_path?: string;
}

export interface CliLinkReceipt extends CliLinkPlan {
  created: boolean;
  compat_created?: boolean;
}

function cliPathsFor(platform: NodeJS.Platform, samplePath: string) {
  if (platform !== "win32") return path.posix;
  if (
    process.platform === "win32" ||
    /^[A-Za-z]:/.test(samplePath) ||
    samplePath.includes("\\")
  ) {
    return path.win32;
  }
  return path.posix;
}

function assertSafeBatchValue(value: string): string {
  if (/["\0\r\n]/.test(value)) {
    throw new Error("cli_link_path_invalid");
  }
  return escapeCmdPercent(value);
}

function sameOptionalFilePath(
  left: string | undefined,
  right: string | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (left === undefined && right === undefined) return true;
  if (left === undefined || right === undefined) return false;
  return sameFilePath(left, right, platform);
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
  const safeInstallRoot = assertSafeBatchValue(installRoot);
  const safeTargetPath = assertSafeBatchValue(targetPath);
  const paths = cliPathsFor("win32", installRoot);
  const defaultBin = paths.join(installRoot, "bin");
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
  const targetBinDir = paths.dirname(targetPath);
  const nodeExe = assertSafeBatchValue(paths.join(targetBinDir, "node.exe"));
  const cliEntry = assertSafeBatchValue(paths.join(targetBinDir, "memcloud.cjs"));
  const relativeBin = paths.relative(binDirectory, targetBinDir);
  const useRelative =
    relativeBin &&
    !paths.isAbsolute(relativeBin) &&
    !relativeBin.startsWith(`..${paths.sep}..${paths.sep}..`);
  const relPrefix = useRelative
    ? assertSafeBatchValue(relativeBin.split("/").join("\\"))
    : "";
  const nodeExpr = useRelative
    ? `"%~dp0${relPrefix}\\node.exe"`
    : `"${nodeExe}"`;
  const entryExpr = useRelative
    ? `"%~dp0${relPrefix}\\memcloud.cjs"`
    : `"${cliEntry}"`;
  // Touch safeTargetPath validation even when invoking node.exe + memcloud.cjs directly.
  void safeTargetPath;
  return [
    "@echo off",
    "setlocal",
    ...codePageLine,
    `set "ONE_MEMORY_INSTALL_ROOT=${safeInstallRoot}"`,
    `${nodeExpr} ${entryExpr} %*`,
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

export async function planCliLink(options: {
  home: string;
  installRoot: string;
  binDirectory?: string;
  platform?: NodeJS.Platform;
  includeCompatibilityAlias?: boolean;
}): Promise<CliLinkPlan> {
  const platform = options.platform ?? process.platform;
  const paths = cliPathsFor(platform, options.installRoot);
  const home = paths.resolve(options.home);
  const installRoot = paths.resolve(options.installRoot);
  const defaultBinDirectory =
    platform === "win32"
      ? paths.join(installRoot, "bin")
      : paths.join(home, ".local", "bin");
  const binDirectory = paths.resolve(
    options.binDirectory ?? defaultBinDirectory,
  );
  const executableName = platform === "win32" ? "memcloud.cmd" : "memcloud";
  const legacyExecutableName =
    platform === "win32" ? "one-memory.cmd" : "one-memory";
  const linkPath = paths.join(binDirectory, executableName);
  const targetPath = paths.join(installRoot, "current", "bin", executableName);
  const compatLinkPath =
    options.includeCompatibilityAlias === true
      ? paths.join(binDirectory, legacyExecutableName)
      : undefined;
  const compatTargetPath =
    compatLinkPath === undefined ? undefined : targetPath;
  const expectedShim =
    platform === "win32"
      ? windowsCliShimContent(installRoot, binDirectory, targetPath)
      : undefined;
  const primary = await inspect(linkPath, targetPath, platform, expectedShim);
  const compat =
    compatLinkPath === undefined || compatTargetPath === undefined
      ? "present"
      : await inspect(compatLinkPath, compatTargetPath, platform, expectedShim);
  if (primary === "unmanaged" || compat === "unmanaged") {
    return blocked(
      platform,
      home,
      installRoot,
      binDirectory,
      linkPath,
      targetPath,
      compatLinkPath,
      compatTargetPath,
      "cli_link_unmanaged",
    );
  }
  if (primary === "present" && compat === "present") {
    return ready(
      "present",
      platform,
      home,
      installRoot,
      binDirectory,
      linkPath,
      targetPath,
      compatLinkPath,
      compatTargetPath,
    );
  }
  return ready(
    "create",
    platform,
    home,
    installRoot,
    binDirectory,
    linkPath,
    targetPath,
    compatLinkPath,
    compatTargetPath,
  );
}

export async function installCliLink(
  plan: CliLinkPlan,
): Promise<CliLinkReceipt> {
  return installCliLinkInternal(plan);
}

/** Internal safety harness for the future managed release implementation. */
export async function installCliLinkInternal(
  plan: CliLinkPlan,
): Promise<CliLinkReceipt> {
  if (plan.status === "blocked") {
    throw new Error(plan.blocked_reason ?? "cli_link_blocked");
  }
  const refreshed = await planCliLink({
    home: plan.home,
    installRoot: plan.install_root,
    binDirectory: plan.bin_directory,
    platform: plan.platform,
    includeCompatibilityAlias: plan.compat_link_path !== undefined,
  });
  if (
    !sameFilePath(refreshed.link_path, plan.link_path, plan.platform) ||
    !sameFilePath(refreshed.target_path, plan.target_path, plan.platform) ||
    !sameOptionalFilePath(
      refreshed.compat_link_path,
      plan.compat_link_path,
      plan.platform,
    ) ||
    !sameOptionalFilePath(
      refreshed.compat_target_path,
      plan.compat_target_path,
      plan.platform,
    ) ||
    refreshed.status !== plan.status
  ) {
    throw new Error("cli_link_plan_stale");
  }
  if (plan.status === "present") {
    return { ...plan, created: false, compat_created: false };
  }
  await access(plan.target_path).catch(() => {
    throw new Error("cli_link_target_missing");
  });
  const existed = await lstat(plan.bin_directory).catch(() => null);
  if (plan.platform === "win32") {
    if (existed && (existed.isSymbolicLink() || !existed.isDirectory())) {
      throw new Error("cli_link_directory_unsafe");
    }
    try {
      if (existed && process.platform === "win32") {
        await assertPrivateNode(plan.bin_directory, {
          platform: plan.platform,
          expectedType: "directory",
          forbiddenModeMask: 0o022,
          windowsAclMode: "executable-dir",
          verifyOwner: true,
          verifyWindowsAcl: true,
        }).catch(async () => {
          await ensurePrivateDirectory(plan.bin_directory, {
            verifyWindowsAcl: true,
            verifyOwner: true,
          });
        });
      } else {
        await ensurePrivateDirectory(plan.bin_directory, {
          verifyWindowsAcl: process.platform === "win32",
          verifyOwner: process.platform === "win32",
        });
      }
      await assertPrivateNode(plan.bin_directory, {
        platform: plan.platform,
        expectedType: "directory",
        forbiddenModeMask: 0o022,
        windowsAclMode: "executable-dir",
        verifyOwner: process.platform === "win32",
        verifyWindowsAcl: process.platform === "win32",
      });
    } catch {
      throw new Error("cli_link_directory_unsafe");
    }
  } else {
    await mkdir(plan.bin_directory, { recursive: true, mode: 0o700 });
    if (!existed)
      await (await import("node:fs/promises")).chmod(plan.bin_directory, 0o700);
    const directory = await lstat(plan.bin_directory);
    if (
      !directory.isDirectory() ||
      directory.isSymbolicLink() ||
      (directory.mode & 0o022) !== 0 ||
      (typeof process.getuid === "function" &&
        directory.uid !== process.getuid())
    ) {
      throw new Error("cli_link_directory_unsafe");
    }
  }
  let created = false;
  let compatCreated = false;
  const shimContent =
    plan.platform === "win32"
      ? windowsCliShimContent(
          plan.install_root,
          plan.bin_directory,
          plan.target_path,
        )
      : undefined;
  try {
    const primary = await inspect(
      plan.link_path,
      plan.target_path,
      plan.platform,
      shimContent,
    );
    if (primary === "missing") {
      if (plan.platform === "win32" && shimContent !== undefined) {
        await writeFile(plan.link_path, shimContent, {
          encoding: "utf8",
          mode: 0o700,
          flag: "wx",
        });
        if (process.platform === "win32") {
          await ensurePrivateFile(plan.link_path);
        }
      } else {
        await symlink(plan.target_path, plan.link_path, "file");
      }
      created = true;
    }
    if (plan.compat_link_path && plan.compat_target_path) {
      const compat = await inspect(
        plan.compat_link_path,
        plan.compat_target_path,
        plan.platform,
        shimContent,
      );
      if (compat === "missing") {
        if (plan.platform === "win32" && shimContent !== undefined) {
          await writeFile(plan.compat_link_path, shimContent, {
            encoding: "utf8",
            mode: 0o700,
            flag: "wx",
          });
          if (process.platform === "win32") {
            await ensurePrivateFile(plan.compat_link_path);
          }
        } else {
          await symlink(plan.compat_target_path, plan.compat_link_path, "file");
        }
        compatCreated = true;
      }
    }
  } catch (error) {
    if (created) await rmWithRetry(plan.link_path, { force: true });
    if (compatCreated && plan.compat_link_path) {
      await rmWithRetry(plan.compat_link_path, { force: true });
    }
    throw error;
  }
  return { ...plan, created, compat_created: compatCreated };
}

export async function rollbackCliLink(receipt: CliLinkReceipt): Promise<void> {
  const shimContent =
    receipt.platform === "win32"
      ? windowsCliShimContent(
          receipt.install_root,
          receipt.bin_directory,
          receipt.target_path,
        )
      : undefined;
  if (receipt.created) {
    await removeOwnedLink(
      receipt.link_path,
      receipt.target_path,
      receipt.platform,
      shimContent,
    );
  }
  if (
    receipt.compat_created &&
    receipt.compat_link_path &&
    receipt.compat_target_path
  ) {
    await removeOwnedLink(
      receipt.compat_link_path,
      receipt.compat_target_path,
      receipt.platform,
      shimContent,
    );
  }
}

async function inspect(
  linkPath: string,
  targetPath: string,
  platform: NodeJS.Platform,
  expectedShim?: string,
): Promise<"missing" | "present" | "unmanaged"> {
  const current = await lstat(linkPath).catch(() => null);
  if (!current) return "missing";
  if (platform === "win32") {
    const paths = cliPathsFor("win32", linkPath);
    if (current.isSymbolicLink()) {
      const actual = paths.resolve(
        paths.dirname(linkPath),
        normalizeReadlinkTarget(await readlink(linkPath), "win32"),
      );
      return sameFilePath(actual, targetPath, "win32")
        ? "present"
        : "unmanaged";
    }
    if (!current.isFile() || expectedShim === undefined) return "unmanaged";
    const actual = await readFile(linkPath, "utf8").catch(() => null);
    return actual === expectedShim ? "present" : "unmanaged";
  }
  if (!current.isSymbolicLink()) return "unmanaged";
  const actual = path.resolve(path.dirname(linkPath), await readlink(linkPath));
  return actual === targetPath ? "present" : "unmanaged";
}

async function removeOwnedLink(
  linkPath: string,
  targetPath: string,
  platform: NodeJS.Platform,
  expectedShim?: string,
): Promise<void> {
  const info = await lstat(linkPath).catch(() => null);
  if (!info) return;
  if (platform === "win32" && info.isFile() && !info.isSymbolicLink()) {
    const actual = await readFile(linkPath, "utf8").catch(() => null);
    if (expectedShim !== undefined && actual === expectedShim) {
      await rmWithRetry(linkPath, { force: true });
    }
    return;
  }
  if (!info.isSymbolicLink()) return;
  const paths = cliPathsFor(platform, linkPath);
  const target = paths.resolve(
    paths.dirname(linkPath),
    normalizeReadlinkTarget(await readlink(linkPath), platform),
  );
  if (sameFilePath(target, targetPath, platform)) {
    await rmWithRetry(linkPath, { force: true });
  }
}

function ready(
  status: "create" | "present",
  platform: NodeJS.Platform,
  home: string,
  installRoot: string,
  binDirectory: string,
  linkPath: string,
  targetPath: string,
  compatLinkPath?: string,
  compatTargetPath?: string,
): CliLinkPlan {
  return {
    schema_version: 1,
    platform,
    home,
    install_root: installRoot,
    bin_directory: binDirectory,
    status,
    blocked_reason: null,
    link_path: linkPath,
    target_path: targetPath,
    compat_link_path: compatLinkPath,
    compat_target_path: compatTargetPath,
  };
}

function blocked(
  platform: NodeJS.Platform,
  home: string,
  installRoot: string,
  binDirectory: string,
  linkPath: string,
  targetPath: string,
  compatLinkPath: string | undefined,
  compatTargetPath: string | undefined,
  reason: string,
): CliLinkPlan {
  return {
    schema_version: 1,
    platform,
    home,
    install_root: installRoot,
    bin_directory: binDirectory,
    status: "blocked",
    blocked_reason: reason,
    link_path: linkPath,
    target_path: targetPath,
    compat_link_path: compatLinkPath,
    compat_target_path: compatTargetPath,
  };
}
