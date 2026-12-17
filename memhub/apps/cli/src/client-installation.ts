import { constants } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type RecallHostDescriptor,
  sameFilePath,
} from "@one-memory/runtime-control";

function pathPlatformFor(
  platform: NodeJS.Platform,
  ...samples: Array<string | undefined>
): NodeJS.Platform {
  if (platform === "win32") return "win32";
  return samples.some(
    (sample) =>
      sample !== undefined &&
      (/^[A-Za-z]:[\\/]/.test(sample) || sample.startsWith("\\\\")),
  )
    ? "win32"
    : platform;
}

const COMMANDS: Record<string, string[]> = {
  cursor: ["cursor"],
  "claude-code": ["claude"],
  codex: ["codex"],
  antigravity: ["agy"],
  workbuddy: ["workbuddy"],
  opencode: ["opencode"],
  "qwen-code": ["qwen"],
  hermes: ["hermes"],
  "n-code": ["noomy", "n-code", "ncode"],
  pi: ["pi"],
  openclaw: ["openclaw"],
};
const MAC_APPS: Record<string, string[]> = {
  cursor: ["Cursor.app"],
  antigravity: ["Antigravity.app", "Antigravity IDE.app"],
  workbuddy: ["WorkBuddy.app", "WorkBuddy AI.app"],
  opencode: ["OpenCode.app"],
  "qwen-code": ["Qwen Code.app"],
  "n-code": ["Noomy.app", "N Code.app", "NCode.app"],
};
const WIN_APPS: Record<string, string[][]> = {
  cursor: [["Programs", "cursor", "Cursor.exe"]],
  antigravity: [
    ["Programs", "Antigravity", "Antigravity.exe"],
    ["Programs", "Antigravity IDE", "Antigravity.exe"],
  ],
  workbuddy: [
    ["Programs", "WorkBuddy", "WorkBuddy.exe"],
    ["Programs", "WorkBuddy AI", "WorkBuddy.exe"],
  ],
  opencode: [["Programs", "OpenCode", "OpenCode.exe"]],
  "qwen-code": [["Programs", "Qwen Code", "Qwen Code.exe"]],
  "n-code": [
    ["Programs", "Noomy", "Noomy.exe"],
    ["Programs", "NCode", "NCode.exe"],
  ],
};

function envValue(
  environment: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const target = name.toUpperCase();
  for (const [key, value] of Object.entries(environment)) {
    if (key.toUpperCase() === target && typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

function envPathValue(environment: NodeJS.ProcessEnv): string {
  return envValue(environment, "PATH") ?? "";
}

async function executable(
  file: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  try {
    await access(file, platform === "win32" ? constants.F_OK : constants.X_OK);
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/** Automatic connect needs a program, not a config directory which our own
 * installer (or a previous installation) could have created. Never launch it. */
export async function isClientInstalled(
  host: RecallHostDescriptor,
  home: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const effective = pathPlatformFor(platform, home);
  const paths = effective === "win32" ? path.win32 : path;
  if (host.hostId.startsWith("deepseek-harness:")) {
    // A profile is the install unit, and cordis.yml belongs to Harness, not us.
    try {
      return (await stat(host.presencePath)).isFile();
    } catch {
      return false;
    }
  }
  const delimiter = effective === "win32" ? ";" : path.delimiter;
  const directories = envPathValue(environment)
    .split(delimiter)
    .filter(
      (directory) => paths.isAbsolute(directory) && !/[\0\r\n]/.test(directory),
    );
  const suffixes =
    effective === "win32"
      ? (envValue(environment, "PATHEXT") ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .map((ext) => ext.trim())
          .filter((ext) => /^\.[a-z0-9]+$/i.test(ext))
      : [""];
  for (const command of COMMANDS[host.hostId] ?? []) {
    for (const directory of directories) {
      for (const suffix of suffixes) {
        if (await executable(path.join(directory, command + suffix), effective))
          return true;
      }
    }
  }
  if (host.hostId === "antigravity") {
    const localAgy =
      effective === "win32"
        ? ["agy.exe", "agy.cmd", "agy"].map((name) =>
            path.join(home, ".local", "bin", name),
          )
        : [path.join(home, ".local", "bin", "agy")];
    for (const candidate of localAgy) {
      if (await executable(candidate, effective)) return true;
    }
  }
  if (host.hostId === "claude-code" && effective === "win32") {
    for (const name of ["claude.exe", "claude.cmd", "claude"]) {
      if (await executable(path.join(home, ".local", "bin", name), effective))
        return true;
    }
  }
  if (effective === "win32") {
    const appRoots: string[] = [];
    const envLocalAppData = envValue(environment, "LOCALAPPDATA")?.trim();
    const localAppData = envLocalAppData || path.join(home, "AppData", "Local");
    if (localAppData) appRoots.push(localAppData);
    const isRealAccountHome =
      sameFilePath(home, os.homedir(), "win32") || Boolean(envLocalAppData);
    if (isRealAccountHome) {
      const programFiles = envValue(environment, "ProgramFiles")?.trim();
      const programFilesX86 = envValue(
        environment,
        "ProgramFiles(x86)",
      )?.trim();
      if (programFiles) appRoots.push(programFiles);
      if (programFilesX86) appRoots.push(programFilesX86);
    }
    for (const root of appRoots) {
      for (const segments of WIN_APPS[host.hostId] ?? []) {
        if (await executable(path.join(root, ...segments), effective)) {
          return true;
        }
        // ProgramFiles layout drops the "Programs" prefix used under %LOCALAPPDATA%.
        if (segments[0] === "Programs") {
          if (
            await executable(path.join(root, ...segments.slice(1)), effective)
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }
  if (effective !== "darwin") return false;
  // Do not let an isolated/custom host home inherit apps from the real machine.
  const appRoots = [path.join(home, "Applications")];
  if (path.resolve(home) === path.resolve(os.homedir()))
    appRoots.push("/Applications");
  for (const root of appRoots) {
    for (const app of MAC_APPS[host.hostId] ?? []) {
      const bin = path.join(root, app, "Contents", "MacOS");
      try {
        for (const entry of await readdir(bin)) {
          if (await executable(path.join(bin, entry), effective)) return true;
        }
      } catch {
        /* Missing or incomplete app bundle is not installation evidence. */
      }
    }
  }
  return false;
}
