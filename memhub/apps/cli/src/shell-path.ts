/** Keep the managed bin directory on the user's PATH.
 *
 * The product requirement is "装完即短指令可用": after `memcloud install` the
 * user must be able to type `memcloud ...` without exporting anything. The
 * installer already creates the `memcloud`/`one-memory` links in `binDir`; this
 * module makes `binDir` reachable from a NEW shell.
 *
 * Design rules, deliberately conservative:
 *   - POSIX: only a marked, single block is ever written to ~/.zprofile or ~/.profile.
 *   - Windows: updates HKCU\Environment\Path via .NET Microsoft.Win32.Registry
 *     (DoNotExpandEnvironmentNames + RegistryValueKind.ExpandString + WM_SETTINGCHANGE)
 *     idempotently and removes only our bin entry.
 *   - Reject path escapes: binDir must be absolute and newline-free.
 */

import { spawn } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { renameWithRetry, sameFilePath } from "@one-memory/runtime-control";

const BEGIN = "# >>> memcloud PATH >>>";
const END = "# <<< memcloud PATH <<<";
export const WINDOWS_USER_PATH_KEY = "HKCU\\Environment\\Path";

export interface ShellPathPlan {
  schema_version: 1;
  status: "present" | "create" | "blocked";
  blocked_reason: string | null;
  bin_directory: string;
  profile_path: string;
  /** The exact block this tool owns (or Windows PATH segment), or null when nothing to write. */
  block: string | null;
  /** True when the caller explicitly opted out of profile edits. */
  disabled?: boolean;
  platform?: NodeJS.Platform;
}

export interface ShellPathReceipt extends ShellPathPlan {
  created: boolean;
}

export interface WindowsUserPathAccess {
  readUserPath?: () => Promise<string>;
  writeUserPath?: (nextPath: string) => Promise<void>;
}

/** The profile a login shell on this platform will read for `PATH`. */
function defaultProfilePath(
  platform: NodeJS.Platform,
  home: string,
): string | null {
  if (platform === "darwin") return path.join(home, ".zprofile");
  if (platform === "linux") return path.join(home, ".profile");
  if (platform === "win32") return WINDOWS_USER_PATH_KEY;
  return null;
}

function blockFor(binDirectory: string): string {
  return [
    BEGIN,
    `# Added by memcloud install. Remove with: memcloud uninstall --yes`,
    `case ":$PATH:" in`,
    `  *":${binDirectory}:"*) ;;`,
    `  *) PATH="${binDirectory}:$PATH" ;;`,
    `esac`,
    `export PATH`,
    END,
    "",
  ].join("\n");
}

/** The block plus the separator that positions it, so removing it restores the
 * original file byte-for-byte regardless of the original's trailing newline. */
function ownedBlock(existing: string | null, binDirectory: string): string {
  const separator =
    existing === null || existing === "" || existing.endsWith("\n") ? "" : "\n";
  return `${separator}${blockFor(binDirectory)}`;
}

function splitWindowsPathEntries(raw: string): string[] {
  return raw
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function containsWindowsPathEntry(
  entries: readonly string[],
  binDirectory: string,
): boolean {
  return entries.some((entry) => sameFilePath(entry, binDirectory, "win32"));
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

export function windowsReadUserPathPowerShellScript(): string {
  return [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$ErrorActionPreference = 'Stop'",
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false)",
    "try {",
    "  if ($null -ne $key) {",
    "    $v = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
    "    if ($null -ne $v) { [Console]::Out.Write([string]$v) }",
    "  }",
    "} finally {",
    "  if ($null -ne $key) { $key.Dispose() }",
    "}",
  ].join("\n");
}

export function windowsWriteUserPathPowerShellScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)",
    "if ($null -eq $key) {",
    "  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
    "}",
    "try {",
    "  $next = $env:MEMCLOUD_WIN_NEXT_PATH",
    "  if ($null -eq $next) { $next = '' }",
    "  $key.SetValue('Path', $next, [Microsoft.Win32.RegistryValueKind]::ExpandString)",
    "} finally {",
    "  if ($null -ne $key) { $key.Dispose() }",
    "}",
    "try {",
    "  $sig = '[DllImport(\"user32.dll\", SetLastError = true, CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'",
    "  if (-not ('Win32.MemcloudEnvNotify' -as [type])) {",
    "    Add-Type -MemberDefinition $sig -Name 'MemcloudEnvNotify' -Namespace 'Win32' -ErrorAction Stop | Out-Null",
    "  }",
    "  $res = [UIntPtr]::Zero",
    "  [void][Win32.MemcloudEnvNotify]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$res)",
    "} catch {}",
  ].join("\n");
}

async function defaultReadWindowsUserPath(): Promise<string> {
  if (process.platform !== "win32") {
    throw new Error("shell_path_windows_registry_unavailable");
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encodePowerShellCommand(windowsReadUserPathPowerShellScript()),
      ],
      { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    const stdout: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.once("error", () =>
      reject(new Error("shell_path_windows_registry_unavailable")),
    );
    child.once("close", (code) => {
      if (code === 0) resolve(Buffer.concat(stdout).toString("utf8"));
      else reject(new Error("shell_path_windows_registry_unavailable"));
    });
  });
}

async function defaultWriteWindowsUserPath(nextPath: string): Promise<void> {
  if (process.platform !== "win32") {
    throw new Error("shell_path_windows_registry_unavailable");
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encodePowerShellCommand(windowsWriteUserPathPowerShellScript()),
      ],
      {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
        env: { ...process.env, MEMCLOUD_WIN_NEXT_PATH: nextPath },
      },
    );
    child.once("error", () =>
      reject(new Error("shell_path_windows_registry_failed")),
    );
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error("shell_path_windows_registry_failed"));
    });
  });
}

export async function planShellPath(
  options: {
    binDirectory: string;
    home: string;
    platform?: NodeJS.Platform;
    profilePath?: string;
    /** Opt out of profile edits entirely (isolated installs, CI, scripted installs). */
    disabled?: boolean;
  } & WindowsUserPathAccess,
): Promise<ShellPathPlan> {
  const platform = options.platform ?? process.platform;
  const paths = platform === "win32" ? path.win32 : path.posix;
  const binDirectory = options.binDirectory;
  const profilePath =
    options.profilePath ?? defaultProfilePath(platform, options.home);
  if (options.disabled === true) {
    return {
      schema_version: 1,
      status: "present",
      blocked_reason: null,
      bin_directory: binDirectory,
      profile_path: profilePath ?? "",
      block: null,
      disabled: true,
      platform,
    };
  }
  const blocked = (reason: string, target: string): ShellPathPlan => ({
    schema_version: 1,
    status: "blocked",
    blocked_reason: reason,
    bin_directory: target,
    profile_path: profilePath ?? "",
    block: null,
    platform,
  });
  if (
    !paths.isAbsolute(binDirectory) ||
    binDirectory.includes("\0") ||
    /[\r\n]/.test(binDirectory) ||
    (platform === "win32" && binDirectory.includes(";"))
  ) {
    return blocked("bin_directory_unusable", binDirectory);
  }
  if (profilePath === null) {
    return blocked("shell_path_not_verified", binDirectory);
  }
  if (platform === "win32" && profilePath === WINDOWS_USER_PATH_KEY) {
    const readUserPath = options.readUserPath ?? defaultReadWindowsUserPath;
    let currentPath: string;
    try {
      currentPath = await readUserPath();
    } catch {
      return blocked("shell_path_windows_registry_unavailable", binDirectory);
    }
    const entries = splitWindowsPathEntries(currentPath);
    if (containsWindowsPathEntry(entries, binDirectory)) {
      return {
        schema_version: 1,
        status: "present",
        blocked_reason: null,
        bin_directory: binDirectory,
        profile_path: WINDOWS_USER_PATH_KEY,
        block: null,
        platform,
      };
    }
    return {
      schema_version: 1,
      status: "create",
      blocked_reason: null,
      bin_directory: binDirectory,
      profile_path: WINDOWS_USER_PATH_KEY,
      block: binDirectory,
      platform,
    };
  }
  const home = paths.resolve(options.home);
  const resolvedProfile = paths.resolve(profilePath);
  // Never write outside the user's own profile directory.
  if (!sameFilePath(paths.dirname(resolvedProfile), home, platform)) {
    return blocked("profile_outside_home", binDirectory);
  }
  const existing = await readProfile(resolvedProfile);
  const block = ownedBlock(existing, binDirectory);
  if (existing === null) {
    return {
      schema_version: 1,
      status: "create",
      blocked_reason: null,
      bin_directory: binDirectory,
      profile_path: resolvedProfile,
      block,
      platform,
    };
  }
  if (existing.includes(block)) {
    return {
      schema_version: 1,
      status: "present",
      blocked_reason: null,
      bin_directory: binDirectory,
      profile_path: resolvedProfile,
      block,
      platform,
    };
  }
  // A different-but-equivalent membership already exists (user manages PATH).
  if (profileExportsDirectory(existing, binDirectory)) {
    return {
      schema_version: 1,
      status: "present",
      blocked_reason: null,
      bin_directory: binDirectory,
      profile_path: resolvedProfile,
      block: null,
      platform,
    };
  }
  return {
    schema_version: 1,
    status: "create",
    blocked_reason: null,
    bin_directory: binDirectory,
    profile_path: resolvedProfile,
    block,
    platform,
  };
}

export async function applyShellPath(
  plan: ShellPathPlan,
  access: WindowsUserPathAccess = {},
): Promise<ShellPathReceipt> {
  if (plan.status === "blocked") {
    throw new Error(plan.blocked_reason ?? "shell_path_blocked");
  }
  const platform =
    plan.platform ??
    (plan.profile_path === WINDOWS_USER_PATH_KEY ? "win32" : process.platform);
  const paths = platform === "win32" ? path.win32 : path.posix;
  const refreshed = await planShellPath({
    binDirectory: plan.bin_directory,
    home:
      plan.profile_path === WINDOWS_USER_PATH_KEY
        ? plan.bin_directory
        : paths.dirname(plan.profile_path),
    platform,
    profilePath: plan.profile_path,
    ...(plan.disabled ? { disabled: true } : {}),
    ...access,
  });
  if (refreshed.status !== plan.status || refreshed.block !== plan.block) {
    throw new Error("shell_path_plan_stale");
  }
  if (plan.status === "present") {
    return { ...plan, created: false };
  }
  if (platform === "win32" && plan.profile_path === WINDOWS_USER_PATH_KEY) {
    const readUserPath = access.readUserPath ?? defaultReadWindowsUserPath;
    const writeUserPath = access.writeUserPath ?? defaultWriteWindowsUserPath;
    const current = await readUserPath();
    const entries = splitWindowsPathEntries(current);
    if (!containsWindowsPathEntry(entries, plan.bin_directory)) {
      const next = [...entries, plan.bin_directory].join(";");
      await writeUserPath(next);
    }
    return { ...plan, created: true };
  }
  const existing = (await readProfile(plan.profile_path)) ?? "";
  const block = plan.block ?? ownedBlock(existing, plan.bin_directory);
  await writeProfileAtomically(plan.profile_path, `${existing}${block}`);
  return { ...plan, created: true };
}

export async function removeShellPath(
  plan: ShellPathPlan,
  access: WindowsUserPathAccess = {},
): Promise<"removed" | "not-present"> {
  if (
    plan.platform === "win32" ||
    plan.profile_path === WINDOWS_USER_PATH_KEY
  ) {
    const readUserPath = access.readUserPath ?? defaultReadWindowsUserPath;
    const writeUserPath = access.writeUserPath ?? defaultWriteWindowsUserPath;
    let current: string;
    try {
      current = await readUserPath();
    } catch {
      return "not-present";
    }
    const entries = splitWindowsPathEntries(current);
    if (!containsWindowsPathEntry(entries, plan.bin_directory)) {
      return "not-present";
    }
    const remaining = entries.filter(
      (entry) => !sameFilePath(entry, plan.bin_directory, "win32"),
    );
    await writeUserPath(remaining.join(";"));
    return "removed";
  }
  const existing = await readProfile(plan.profile_path);
  if (existing === null) return "not-present";
  const marker = plan.block ?? ownedBlock(existing, plan.bin_directory);
  const index = existing.indexOf(marker);
  if (index === -1) return "not-present";
  const before = existing.slice(0, index);
  const after = existing.slice(index + marker.length);
  await writeProfileAtomically(plan.profile_path, `${before}${after}`);
  return "removed";
}

async function readProfile(profilePath: string): Promise<string | null> {
  try {
    const info = await stat(profilePath);
    if (!info.isFile()) return null;
    return await readFile(profilePath, "utf8");
  } catch {
    return null;
  }
}

async function writeProfileAtomically(
  profilePath: string,
  content: string,
): Promise<void> {
  await mkdir(path.dirname(profilePath), {
    recursive: true,
    mode: 0o700,
  }).catch(() => {
    throw new Error("shell_path_home_unwritable");
  });
  const temporary = `${profilePath}.memhub.${process.pid}.tmp`;
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o644 });
    await renameWithRetry(temporary, profilePath);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** True when the profile already exports `directory` on PATH in some form. */
function profileExportsDirectory(content: string, directory: string): boolean {
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (!/\bPATH\b/.test(line) && !/\bpath\b/.test(line)) continue;
    const tokens = line.split(/[:\s="']+/);
    if (tokens.includes(directory)) return true;
  }
  return false;
}

export function renderShellPathPlan(plan: ShellPathPlan): string {
  if (plan.status === "blocked") {
    return `PATH 未配置：${plan.blocked_reason}\n`;
  }
  if (plan.status === "present") {
    return `PATH 已包含 ${plan.bin_directory}（${plan.profile_path}）\n`;
  }
  return `将在 ${plan.profile_path} 添加 PATH 条目：${plan.bin_directory}\n`;
}
