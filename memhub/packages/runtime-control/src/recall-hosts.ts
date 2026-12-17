import type { Dirent } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import path from "node:path";
import {
  antigravityLayout,
  claudeCodeLayout,
  codexLayout,
  cursorLayout,
  deepseekHarnessLayout,
  hermesLayout,
  ncodeLayout,
  openclawLayout,
  opencodeLayout,
  piLayout,
  qwenCodeLayout,
  type RecallHostLayout,
  workbuddyLayout,
} from "@one-memory/host-bridge/installer";

export interface RecallHostDescriptor {
  hostId: string;
  label: string;
  layout: RecallHostLayout;
  /** Directory whose presence means this host is actually installed here. */
  presencePath: string;
  /** Optional multi-candidate presence paths checked dynamically at inspect time. */
  presencePaths?: string[];
}

/** Hosts One Memory can install recall into, in the order the UI lists them.
 *
 * A host is only offered when its own directory exists, so the list reflects
 * the machine rather than an aspirational roadmap.
 *
 * Async because one host cannot be named without reading the disk: DeepSeek
 * Harness is configured per profile, and which profiles exist is only knowable
 * by looking. Every other host is a fixed path.
 */
export async function recallHosts(
  home: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<RecallHostDescriptor[]> {
  if (environment.ONE_MEMORY_HOST_HOME !== undefined) {
    const selected = environment.ONE_MEMORY_HOST_HOME;
    if (!path.isAbsolute(selected) || /[\0\r\n]/.test(selected)) {
      throw Error("runtime_service_host_home_invalid");
    }
    home = path.normalize(selected);
  }
  const cursorDir = path.join(home, ".cursor");
  const claudeDir = resolveOverrideDir(
    environment.CLAUDE_CONFIG_DIR,
    path.join(home, ".claude"),
    "claude_config_directory_invalid",
  );
  const codexDir = resolveOverrideDir(
    environment.CODEX_HOME,
    path.join(home, ".codex"),
    "codex_home_directory_invalid",
  );
  const workbuddyDir = path.join(home, ".workbuddy");
  // OpenCode splits config from data: on POSIX it lives under XDG_CONFIG_HOME
  // (~/.config/opencode); on Windows check ~/.config/opencode and %APPDATA%\opencode.
  const xdgConfigHome = resolveOverrideDir(
    environment.XDG_CONFIG_HOME,
    path.join(home, ".config"),
    "xdg_config_directory_invalid",
  );
  const xdgOpencodeDir = path.join(xdgConfigHome, "opencode");
  const winAppDataDir = environment.APPDATA?.trim();
  const winOpencodeDir =
    winAppDataDir && path.isAbsolute(winAppDataDir)
      ? path.join(winAppDataDir, "opencode")
      : path.join(home, "AppData", "Roaming", "opencode");
  const opencodeDir =
    environment.XDG_CONFIG_HOME?.trim() ||
    process.platform !== "win32" ||
    (await directoryExists(xdgOpencodeDir)) ||
    !(await directoryExists(winOpencodeDir))
      ? xdgOpencodeDir
      : winOpencodeDir;
  const qwenDir = resolveOverrideDir(
    environment.QWEN_HOME,
    path.join(home, ".qwen"),
    "qwen_home_directory_invalid",
  );
  const openclawDir = path.join(home, ".openclaw");
  const hermesDir = resolveOverrideDir(
    environment.HERMES_HOME,
    path.join(home, ".hermes"),
    "hermes_home_directory_invalid",
  );
  // Pi keeps everything a level down, under `agent`, and that is also where
  // its skills live — so it is the directory that says the agent is set up,
  // not `~/.pi` itself.
  const piDir = path.join(home, ".pi", "agent");
  const noomyDir = path.join(home, ".noomy");
  const legacyNcodeDir = path.join(home, ".n-code");
  const defaultNcodeDir =
    (await directoryExists(noomyDir)) ||
    !(await directoryExists(legacyNcodeDir))
      ? noomyDir
      : legacyNcodeDir;
  const ncodeDir =
    environment.NOOMY_DATA_DIR?.trim() ||
    environment.N_CODE_DATA_DIR?.trim() ||
    defaultNcodeDir;
  if (!path.isAbsolute(ncodeDir) || /[\0\r\n]/.test(ncodeDir)) {
    throw new Error("ncode_data_directory_invalid");
  }
  const ncodeAgentsDir =
    environment.NOOMY_AGENTS_DIR?.trim() ||
    environment.N_CODE_AGENTS_DIR?.trim() ||
    path.join(home, ".agents");
  if (!path.isAbsolute(ncodeAgentsDir) || /[\0\r\n]/.test(ncodeAgentsDir)) {
    throw new Error("ncode_agents_directory_invalid");
  }
  const dshHome = environment.DSH_HOME?.trim()
    ? path.resolve(environment.DSH_HOME.trim())
    : path.join(home, ".dsh");
  const antigravityConfigDir =
    environment.ANTIGRAVITY_CONFIG_DIR?.trim() ||
    path.join(home, ".gemini", "config");
  if (
    !path.isAbsolute(antigravityConfigDir) ||
    /[\0\r\n]/.test(antigravityConfigDir)
  ) {
    throw new Error("antigravity_config_directory_invalid");
  }
  const antigravityAppOverride =
    environment.ANTIGRAVITY_DATA_DIR?.trim() ||
    environment.ANTIGRAVITY_HOME?.trim();
  if (
    antigravityAppOverride &&
    (!path.isAbsolute(antigravityAppOverride) ||
      /[\0\r\n]/.test(antigravityAppOverride))
  ) {
    throw new Error("antigravity_data_directory_invalid");
  }
  const antigravityCliOverride = environment.ANTIGRAVITY_CLI_DATA_DIR?.trim();
  if (
    antigravityCliOverride &&
    (!path.isAbsolute(antigravityCliOverride) ||
      /[\0\r\n]/.test(antigravityCliOverride))
  ) {
    throw new Error("antigravity_cli_data_directory_invalid");
  }
  const antigravityPrimaryApp = antigravityAppOverride
    ? path.normalize(antigravityAppOverride)
    : path.join(home, ".gemini", "antigravity");
  const antigravityLegacyIde = antigravityAppOverride
    ? []
    : [path.join(home, ".gemini", "antigravity-ide")];
  const antigravityCliCandidate = antigravityCliOverride
    ? path.normalize(antigravityCliOverride)
    : path.join(home, ".gemini", "antigravity-cli");
  const antigravityPresenceCandidates = [
    ...new Set([
      antigravityPrimaryApp,
      antigravityCliCandidate,
      ...antigravityLegacyIde,
    ]),
  ];
  let antigravityPresencePath = antigravityPrimaryApp;
  for (const candidate of antigravityPresenceCandidates) {
    if (await directoryExists(candidate)) {
      antigravityPresencePath = candidate;
      break;
    }
  }
  return [
    {
      hostId: "cursor",
      label: "Cursor",
      layout: cursorLayout(cursorDir),
      presencePath: cursorDir,
    },
    {
      hostId: "claude-code",
      label: "Claude Code",
      layout: claudeCodeLayout({
        claudeDir,
        configPath: path.join(home, ".claude.json"),
      }),
      presencePath: claudeDir,
    },
    {
      hostId: "codex",
      label: "Codex",
      layout: codexLayout(codexDir),
      presencePath: codexDir,
    },
    {
      hostId: "antigravity",
      label: "Antigravity",
      layout: antigravityLayout(path.normalize(antigravityConfigDir)),
      presencePath: antigravityPresencePath,
      presencePaths: antigravityPresenceCandidates,
    },
    {
      hostId: "workbuddy",
      // The only host that installs as a plugin rather than as an entry in a
      // config file. Its directory is still what says it is set up here: the
      // `plugins` tree underneath is partly ours, so keying presence off that
      // would report the host as present because we installed into it.
      label: "WorkBuddy",
      layout: workbuddyLayout(workbuddyDir),
      presencePath: workbuddyDir,
    },
    {
      hostId: "opencode",
      label: "OpenCode",
      layout: opencodeLayout(opencodeDir),
      presencePath: opencodeDir,
    },
    {
      hostId: "qwen-code",
      label: "Qwen Code",
      layout: qwenCodeLayout(qwenDir),
      presencePath: qwenDir,
    },
    {
      hostId: "openclaw",
      label: "OpenClaw",
      layout: openclawLayout(openclawDir),
      presencePath: openclawDir,
    },
    {
      hostId: "hermes",
      label: "Hermes",
      layout: hermesLayout(hermesDir),
      presencePath: hermesDir,
    },
    {
      hostId: "n-code",
      label: "Noomy",
      layout: ncodeLayout(ncodeAgentsDir, path.normalize(ncodeDir)),
      presencePath: ncodeDir,
    },
    {
      hostId: "pi",
      label: "Pi",
      layout: piLayout(piDir),
      presencePath: piDir,
    },
    ...(await deepseekHarnessProfiles(dshHome)),
  ];
}

/** One row per Harness profile, because that is the unit it configures.
 *
 * Harness has no host-wide config: each `$DSH_HOME/profiles/<name>` carries
 * its own `cordis.patch.yml`, and this machine has two (`web`, `headless`).
 * Listing the profiles rather than the host keeps the install honest — a
 * single "DeepSeek Harness" button would either reach one profile without
 * saying which, or silently write to all of them.
 */
async function deepseekHarnessProfiles(
  dshHome: string,
): Promise<RecallHostDescriptor[]> {
  const profilesDir = path.join(dshHome, "profiles");
  let entries: Dirent[];
  try {
    entries = await readdir(profilesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const profiles: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (
      !/^[a-z0-9][a-z0-9-]{0,31}$/.test(entry.name) ||
      /(?:^|-)(?:bak|backup)(?:-|$)/.test(entry.name)
    )
      continue;
    // `cordis.yml` is Harness's own file, which is what separates a profile
    // from the `node_modules` directory sitting among them. Keying off our own
    // `cordis.patch.yml` instead would make an uninstalled profile invisible.
    try {
      await access(path.join(profilesDir, entry.name, "cordis.yml"));
    } catch {
      continue;
    }
    profiles.push(entry.name);
  }
  return profiles.sort().map((profile) => {
    const hostId = `deepseek-harness:${profile}`;
    const label = `DeepSeek Harness · ${profile}`;
    return {
      hostId,
      label,
      layout: {
        ...deepseekHarnessLayout({ dshHome, profile }),
        hostId,
        hostLabel: label,
      },
      presencePath: path.join(profilesDir, profile, "cordis.yml"),
    };
  });
}

export async function isHostPresent(
  descriptor: RecallHostDescriptor,
): Promise<boolean> {
  const candidates = descriptor.presencePaths?.length
    ? descriptor.presencePaths
    : [descriptor.presencePath];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return true;
    } catch {
      // Try next presence candidate.
    }
  }
  return false;
}

async function directoryExists(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory();
  } catch {
    return false;
  }
}

function resolveOverrideDir(
  raw: string | undefined,
  fallback: string,
  errorCode: string,
): string {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  if (!path.isAbsolute(trimmed) || /[\0\r\n]/.test(trimmed)) {
    throw new Error(errorCode);
  }
  return path.normalize(trimmed);
}
