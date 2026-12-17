import path from "node:path";
import { cloudEnv } from "./cloud-target.js";
import {
  isWindowsPathLike,
  pathPlatformFor,
  wrapWindowsHookCommand,
} from "./private-fs.js";
import type { RecallHostLayout, RecallRuntime } from "./recall-installer.js";
import { shellWords } from "./shell-words.js";

export function recallEvents(source: string): readonly string[] {
  if (source === "cursor") return ["sessionStart"];
  if (source === "antigravity") return ["SessionStart", "PreInvocation"];
  return ["codex", "claude-code", "qwen-code"].includes(source)
    ? ["UserPromptSubmit"]
    : [];
}

const SYNC_NOTIFY_HOSTS = new Set([
  "antigravity",
  "claude-code",
  "cursor",
  "codex",
  "opencode",
  "pi",
  "workbuddy",
]);
const OWNER = "MEMCLOUD_MANAGED_BY=memory-cloud";

export function quoteShellArg(command: string): string {
  return `'${command.replaceAll("'", `'\\''`)}'`;
}

export function injectHookConfigPath(
  layout: Pick<RecallHostLayout, "containmentRoot" | "hostId">,
  platform: NodeJS.Platform = process.platform,
): string {
  const useWin32 =
    isWindowsPathLike(layout.containmentRoot) ||
    (platform === "win32" && !layout.containmentRoot.startsWith("/"));
  const paths = useWin32 ? path.win32 : path.posix;
  return paths.join(
    layout.containmentRoot,
    ".one-memory",
    "hooks",
    `${layout.hostId}-inject.json`,
  );
}

export function syncNotifyHookConfigPath(
  layout: Pick<RecallHostLayout, "containmentRoot" | "hostId">,
  platform: NodeJS.Platform = process.platform,
): string {
  const useWin32 =
    isWindowsPathLike(layout.containmentRoot) ||
    (platform === "win32" && !layout.containmentRoot.startsWith("/"));
  const paths = useWin32 ? path.win32 : path.posix;
  return paths.join(
    layout.containmentRoot,
    ".one-memory",
    "hooks",
    `${layout.hostId}-sync-notify.json`,
  );
}

export function autoRecallEnv(
  runtime: Pick<
    RecallRuntime,
    "cloud" | "discoveryPath" | "credentialFile" | "dataDir"
  >,
  hostId?: string,
): Record<string, string> {
  return {
    ELECTRON_RUN_AS_NODE: "1",
    MEMCLOUD_MANAGED_BY: "memory-cloud",
    ...(hostId ? { ONE_MEMORY_HOST_ID: hostId } : {}),
    ...(runtime.cloud
      ? cloudEnv(runtime.cloud)
      : {
          ONE_MEMORY_CLOUD_BASE_URL: "",
          ONE_MEMORY_BROKER_DISCOVERY: runtime.discoveryPath,
          ...(runtime.credentialFile
            ? { ONE_MEMORY_HOST_CREDENTIAL_FILE: runtime.credentialFile }
            : {}),
        }),
    ...(runtime.dataDir ? { ONE_MEMORY_DATA_DIR: runtime.dataDir } : {}),
  };
}

export function syncNotifyEnv(
  runtime: Pick<RecallRuntime, "discoveryPath" | "credentialFile" | "dataDir">,
): Record<string, string> {
  return {
    ELECTRON_RUN_AS_NODE: "1",
    MEMCLOUD_MANAGED_BY: "memory-cloud",
    ONE_MEMORY_BROKER_DISCOVERY: runtime.discoveryPath,
    ...(runtime.credentialFile
      ? { ONE_MEMORY_HOST_CREDENTIAL_FILE: runtime.credentialFile }
      : {}),
    ...(runtime.dataDir ? { ONE_MEMORY_DATA_DIR: runtime.dataDir } : {}),
  };
}

export function renderInjectHookConfig(
  layout: Pick<RecallHostLayout, "hostId">,
  runtime: RecallRuntime,
): string {
  const doc = {
    schemaVersion: 1,
    mode: "inject",
    host: layout.hostId,
    env: autoRecallEnv(runtime, layout.hostId),
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function renderSyncNotifyHookConfig(
  layout: Pick<RecallHostLayout, "hostId">,
  runtime: RecallRuntime,
): string {
  const doc = {
    schemaVersion: 1,
    mode: "sync-notify",
    host: layout.hostId,
    env: syncNotifyEnv(runtime),
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function autoRecallCommand(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!recallEvents(layout.hostId).length || !runtime.recallCliPath) {
    return null;
  }
  const effective = pathPlatformFor(
    platform,
    layout.containmentRoot,
    runtime.runtimeCommand,
    runtime.recallCliPath,
  );
  if (effective === "win32") {
    const configPath = injectHookConfigPath(layout, "win32");
    return wrapWindowsHookCommand(runtime.runtimeCommand, [
      runtime.recallCliPath,
      "--inject-config",
      configPath,
    ]);
  }
  const environment = autoRecallEnv(runtime, layout.hostId);
  const assignments = Object.entries(environment)
    .map(([key, value]) => `${key}=${quoteShellArg(value)}`)
    .join(" ");
  const invocation = `${assignments} ${quoteShellArg(runtime.runtimeCommand)} ${quoteShellArg(runtime.recallCliPath)} --inject ${layout.hostId}`;
  if (layout.hostId === "antigravity") {
    return `out=$( ${invocation} 2>/dev/null ); case "$out" in \\{*) printf '%s\\n' "$out" ;; *) printf '{}\\n' ;; esac; exit 0`;
  }
  return `sh -c ${quoteShellArg(`${invocation} 2>/dev/null; exit 0`)}`;
}

/** Build the lightweight Stop/afterAgentResponse notification hook command.
 *
 * Antigravity no longer requires a host credential file: without one the
 * notifier falls back to the authenticated Core `/notify` path. */
export function syncNotifyCommand(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!SYNC_NOTIFY_HOSTS.has(layout.hostId) || !runtime.recallCliPath) {
    return null;
  }
  const effective = pathPlatformFor(
    platform,
    layout.containmentRoot,
    runtime.runtimeCommand,
    runtime.recallCliPath,
  );
  return syncNotifyHookCommand(
    { ...runtime, recallCliPath: runtime.recallCliPath },
    layout.hostId,
    effective,
    effective === "win32" ? syncNotifyHookConfigPath(layout, "win32") : undefined,
  );
}

/** The `--sync-notify <host>` hook command, shared by layout and plugin hosts. */
export function syncNotifyHookCommand(
  runtime: Pick<
    RecallRuntime,
    "runtimeCommand" | "discoveryPath" | "credentialFile" | "dataDir"
  > & { recallCliPath: string },
  hostId: string,
  platform: NodeJS.Platform,
  win32ConfigPath?: string,
): string {
  if (platform === "win32" && win32ConfigPath) {
    return wrapWindowsHookCommand(runtime.runtimeCommand, [
      runtime.recallCliPath,
      "--sync-notify-config",
      win32ConfigPath,
    ]);
  }
  const environment = syncNotifyEnv(runtime);
  const assignments = Object.entries(environment)
    .map(([key, value]) => `${key}=${quoteShellArg(value)}`)
    .join(" ");
  const invocation = `${assignments} ${quoteShellArg(runtime.runtimeCommand)} ${quoteShellArg(runtime.recallCliPath)} --sync-notify ${hostId}`;
  if (hostId === "antigravity") {
    return `out=$( ${invocation} 2>/dev/null ); case "$out" in \\{*) printf '%s\\n' "$out" ;; *) printf '{}\\n' ;; esac; exit 0`;
  }
  return `sh -c ${quoteShellArg(`${invocation} >/dev/null 2>&1; exit 0`)}`;
}

/** The ownership marker prevents taking over a foreign --inject command. */
export function namesAutoRecall(command: string, source = "codex"): boolean {
  const words = shellWords(command);
  if (!words) return false;
  if (
    words.includes(OWNER) &&
    words.some(
      (word, index) => word === "--inject" && words[index + 1] === source,
    )
  ) {
    return true;
  }
  const expectedFile = `${source}-inject.json`.toLowerCase();
  return words.some((word, index) => {
    if (word !== "--inject-config") return false;
    const target = words[index + 1];
    if (!target) return false;
    const base = target.split(/[/\\]/).pop()?.toLowerCase();
    return base === expectedFile;
  });
}

/** The ownership marker prevents taking over a foreign --sync-notify command. */
export function namesSyncNotify(
  command: string,
  source = "antigravity",
): boolean {
  const words = shellWords(command);
  if (!words) return false;
  if (
    words.includes(OWNER) &&
    words.some(
      (word, index) => word === "--sync-notify" && words[index + 1] === source,
    )
  ) {
    return true;
  }
  const expectedFile = `${source}-sync-notify.json`.toLowerCase();
  return words.some((word, index) => {
    if (word !== "--sync-notify-config") return false;
    const target = words[index + 1];
    if (!target) return false;
    const base = target.split(/[/\\]/).pop()?.toLowerCase();
    return base === expectedFile;
  });
}
