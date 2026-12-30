/** Install incremental sync-notify hooks and automatic recall; provider integrations live elsewhere. */

import path from "node:path";
import { planAntigravityHooks } from "./antigravity-hooks.js";
import {
  autoRecallCommand,
  injectHookConfigPath,
  namesAutoRecall,
  namesSyncNotify,
  quoteShellArg,
  recallEvents,
  renderInjectHookConfig,
  renderSyncNotifyHookConfig,
  syncNotifyCommand,
  syncNotifyHookConfigPath,
} from "./auto-recall-hooks.js";
import { openCodePlugin, piExtension } from "./capture-extensions.js";
import { namesCapture } from "./capture-hook-inspect.js";
import { planDshRecallFiles } from "./dsh-auto-install.js";
import { planNcodeAutoRecall } from "./ncode-auto-recall.js";
import {
  isWindowsPathLike,
  pathPlatformFor,
  wrapWindowsHookCommand,
} from "./private-fs.js";
import type { RecallHostLayout, RecallRuntime } from "./recall-installer.js";
import { sameShellCommand } from "./shell-words.js";

export {
  captureLeftovers,
  inspectCapture,
  namesCapture,
  stripCaptureCommand,
  strippedCaptureIsEmpty,
  UNPARSEABLE_HOOKS,
  UNREADABLE,
} from "./capture-hook-inspect.js";

export function isSyncNotifyHost(hostId: string): boolean {
  return hostId in SYNC_NOTIFY_EVENTS;
}

export interface RemovalFinding {
  path: string;
  where: string;
}

export interface CaptureFile {
  path: string;
  before: string | null;
  after: string;
  command: string;
  commands?: string[];
  kind: "merge" | "owned" | "ncode-registry";
}

const SYNC_NOTIFY_EVENTS: Record<string, readonly string[]> = {
  cursor: ["afterAgentResponse"],
  "claude-code": ["Stop", "SubagentStop"],
  codex: ["Stop"],
  "qwen-code": [],
};

const LEGACY_CAPTURE_EVENTS: Record<string, readonly string[]> = {
  cursor: ["beforeSubmitPrompt", "afterAgentResponse"],
  "claude-code": ["UserPromptSubmit", "Stop", "SubagentStop"],
  codex: ["UserPromptSubmit", "Stop"],
};

export function resolveCaptureCommand(
  runtime: RecallRuntime,
  platform: NodeJS.Platform = process.platform,
): string {
  if (runtime.captureCommand !== undefined && runtime.captureCommand !== "") {
    return runtime.captureCommand;
  }
  const effective = pathPlatformFor(
    platform,
    runtime.mcpEntryPath,
    runtime.runtimeCommand,
  );
  const paths = effective === "win32" ? path.win32 : path;
  const installRoot = paths.resolve(paths.dirname(runtime.mcpEntryPath), "..");
  const executable =
    effective === "win32" ? "memcloud-core.exe" : "memcloud-core";
  return paths.join(installRoot, "core", executable);
}

export function captureHookConfigPath(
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
    `${layout.hostId}-capture.json`,
  );
}

export function renderCaptureHookConfig(
  layout: Pick<RecallHostLayout, "hostId">,
  runtime: RecallRuntime,
  platform: NodeJS.Platform = process.platform,
): string {
  const doc = {
    schemaVersion: 1,
    mode: "capture",
    host: layout.hostId,
    captureCommand: resolveCaptureCommand(runtime, platform),
    env: runtime.dataDir ? { ONE_MEMORY_DATA_DIR: runtime.dataDir } : {},
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function quoteCaptureCommand(command: string): string {
  return quoteShellArg(command);
}

/** Keep failed hooks from blocking a turn; capture stays silent. */
export function failOpenHookCommand(
  binary: string,
  args: string,
  mode: "silent" | "context",
  dataDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const effective = pathPlatformFor(platform, binary, dataDir);
  if (effective === "win32") {
    const tokens = args.trim().split(/\s+/).filter(Boolean);
    const winArgs =
      tokens[0] === "capture"
        ? [
            "capture",
            "--fail-open",
            ...(dataDir ? ["--data-dir", dataDir] : []),
            ...tokens.slice(1),
          ]
        : tokens;
    return wrapWindowsHookCommand(binary, winArgs, {
      electronRunAsNode: false,
    });
  }
  const quoted = quoteCaptureCommand(binary);
  const prefix =
    dataDir !== undefined && dataDir !== ""
      ? `ONE_MEMORY_DATA_DIR=${quoteCaptureCommand(dataDir)} `
      : "";
  const invocation = `${prefix}${quoted} ${args}`;
  const script =
    mode === "silent"
      ? `${invocation} >/dev/null 2>&1; exit 0`
      : `out=$(${invocation} 2>/dev/null); status=$?; if [ "$status" -eq 0 ] && [ -n "$out" ]; then printf '%s\\n' "$out"; fi; exit 0`;
  return `sh -c ${quoteCaptureCommand(script)}`;
}

export async function planCaptureFiles(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
  readFile: (target: string) => Promise<string | null>,
  platform: NodeJS.Platform = process.platform,
): Promise<CaptureFile[]> {
  const effective = pathPlatformFor(
    platform,
    layout.containmentRoot,
    runtime.runtimeCommand,
    runtime.mcpEntryPath,
  );
  const sourceId = layout.hostId;
  if (layout.hostId === "antigravity") {
    return planAntigravityHooks(layout, runtime, readFile, effective);
  }
  if (layout.hostId === "n-code") {
    return planNcodeAutoRecall(layout, runtime, readFile);
  }
  if (layout.format === "dsh") {
    return planDshRecallFiles(layout, runtime, readFile);
  }
  const filePath = captureFilePath(layout, effective);
  if (filePath !== null && sourceId in SYNC_NOTIFY_EVENTS) {
    const before = await readFile(filePath);
    const recall = autoRecallCommand(layout, runtime, effective);
    const notifyEvents = SYNC_NOTIFY_EVENTS[sourceId];
    const notify = notifyEvents.length
      ? syncNotifyCommand(layout, runtime, effective)
      : null;
    if (notify === null && recall === null) return [];
    let after = before ?? "";
    const legacyEvents = LEGACY_CAPTURE_EVENTS[sourceId] ?? [];
    if (legacyEvents.length > 0 && (before !== null || notify !== null)) {
      after = mergeCommandHooks(
        after || null,
        sourceId,
        null,
        legacyEvents,
        (value) => namesCapture(value, sourceId),
      );
    }
    if (notify !== null) {
      after = mergeCommandHooks(
        after || null,
        sourceId,
        notify,
        notifyEvents,
        (value) => namesSyncNotify(value, sourceId) || namesCapture(value, sourceId),
      );
    }
    if (recall !== null) {
      const obsoleteRecallEvents =
        sourceId === "cursor"
          ? ["beforeSubmitPrompt"]
          : ["codex", "claude-code", "qwen-code"].includes(sourceId)
            ? ["SessionStart"]
            : [];
      if (obsoleteRecallEvents.length > 0) {
        after = mergeCommandHooks(
          after || null,
          sourceId,
          null,
          obsoleteRecallEvents,
          (value) => namesAutoRecall(value, sourceId),
        );
      }
      after = mergeCommandHooks(
        after || null,
        sourceId,
        recall,
        recallEvents(sourceId),
        (value) => namesAutoRecall(value, sourceId),
      );
    }
    const commands = [
      ...(notify === null ? [] : [notify]),
      ...(recall === null ? [] : [recall]),
    ];
    const primary = commands[0];
    if (primary === undefined) return [];
    const files: CaptureFile[] = [
      {
        path: filePath,
        before,
        after,
        command: primary,
        ...(commands.length > 1 ? { commands } : {}),
        kind: "merge",
      },
    ];
    if (effective === "win32") {
      if (recall !== null) {
        const injectPath = injectHookConfigPath(layout, "win32");
        files.push({
          path: injectPath,
          before: await readFile(injectPath),
          after: renderInjectHookConfig(layout, runtime),
          command: recall,
          kind: "owned",
        });
      }
      if (notify !== null) {
        const notifyPath = syncNotifyHookConfigPath(layout, "win32");
        files.push({
          path: notifyPath,
          before: await readFile(notifyPath),
          after: renderSyncNotifyHookConfig(layout, runtime),
          command: notify,
          kind: "owned",
        });
      }
    }
    return files;
  }
  if (filePath !== null && sourceId === "pi") {
    const command =
      syncNotifyCommand(layout, runtime, effective) ??
      runtime.recallCliPath ??
      runtime.runtimeCommand;
    return [
      {
        path: filePath,
        before: await readFile(filePath),
        after: piExtension(runtime),
        command,
        kind: "owned",
      },
    ];
  }
  if (filePath !== null && sourceId === "opencode") {
    const command =
      syncNotifyCommand(layout, runtime, effective) ??
      runtime.recallCliPath ??
      runtime.runtimeCommand;
    return [
      {
        path: filePath,
        before: await readFile(filePath),
        after: openCodePlugin(runtime),
        command,
        kind: "owned",
      },
    ];
  }
  return [];
}

export function captureFilePath(
  layout: RecallHostLayout,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const root = layout.containmentRoot;
  const useWin32 =
    isWindowsPathLike(root) || (platform === "win32" && !root.startsWith("/"));
  const paths = useWin32 ? path.win32 : path.posix;
  if (layout.hostId === "antigravity") return paths.join(root, "hooks.json");
  if (layout.hostId === "claude-code") return paths.join(root, "settings.json");
  if (layout.hostId === "qwen-code") return paths.join(root, "settings.json");
  if (layout.hostId in SYNC_NOTIFY_EVENTS) return paths.join(root, "hooks.json");
  if (layout.hostId === "pi") {
    return paths.join(root, "extensions", "one-memory-capture.js");
  }
  if (layout.hostId === "opencode") {
    return paths.join(root, "plugin", "one-memory-capture.js");
  }
  return null;
}

/** Every hook command an install from this runtime writes into the host's
 * standard hook file (sync-notify, automatic recall, primary command). */
export function expectedHookCommands(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const effective = pathPlatformFor(
    platform,
    layout.containmentRoot,
    runtime.runtimeCommand,
    runtime.mcpEntryPath,
  );
  const commands = [
    syncNotifyCommand(layout, runtime, effective),
    autoRecallCommand(layout, runtime, effective),
    captureCommandFor(layout, runtime, platform),
  ].filter((value): value is string => value !== null);
  return [...new Set(commands)];
}

/** The hook command an install from this runtime writes for this host.
 *
 * Mirrors `planCaptureFiles`' primary command: the sync-notify hook first,
 * then the automatic recall hook, then the generated extension's launcher.
 * Only a runtime with no recall executable falls back to the legacy capture
 * spelling, which is what such an older install would have written. */
export function captureCommandFor(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
  platform: NodeJS.Platform = process.platform,
): string {
  const effective = pathPlatformFor(
    platform,
    layout.containmentRoot,
    runtime.runtimeCommand,
    runtime.mcpEntryPath,
  );
  const syncCmd = syncNotifyCommand(layout, runtime, effective);
  if (syncCmd !== null) return syncCmd;
  if (isSyncNotifyHost(layout.hostId)) {
    const recall = autoRecallCommand(layout, runtime, effective);
    if (recall !== null) return recall;
  }
  if (
    (layout.hostId === "pi" || layout.hostId === "opencode") &&
    runtime.recallCliPath
  ) {
    return runtime.recallCliPath;
  }
  if (effective === "win32" && runtime.dataDir && runtime.recallCliPath) {
    const configPath = captureHookConfigPath(layout, "win32");
    return wrapWindowsHookCommand(runtime.runtimeCommand, [
      runtime.recallCliPath,
      "--capture-config",
      configPath,
    ]);
  }
  return failOpenHookCommand(
    resolveCaptureCommand(runtime, effective),
    `capture ${layout.hostId}`,
    "silent",
    runtime.dataDir,
    effective,
  );
}

function isCommand(value: unknown, command: string): boolean {
  return typeof value === "string" && sameShellCommand(value, command);
}

function mergeCommandHooks(
  raw: string | null,
  sourceId: string,
  command: string | null,
  events: readonly string[],
  ownsCommand: (value: string) => boolean,
): string {
  let document: Record<string, unknown> = {};
  if (raw !== null && raw.trim() !== "") {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(
        `${sourceId} hook configuration is not a JSON object; no files were changed`,
      );
    }
    document = parsed as Record<string, unknown>;
  }
  const hooks =
    document.hooks &&
    typeof document.hooks === "object" &&
    !Array.isArray(document.hooks)
      ? (document.hooks as Record<string, unknown>)
      : {};
  for (const event of events) {
    const entries = Array.isArray(hooks[event]) ? [...hooks[event]] : [];
    if (sourceId === "cursor") {
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (
          entry &&
          typeof entry === "object" &&
          typeof (entry as { command?: unknown }).command === "string" &&
          ownsCommand((entry as { command: string }).command)
        ) {
          entries.splice(index, 1);
        }
      }
      if (
        command !== null &&
        !entries.some(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            isCommand((entry as { command?: unknown }).command, command),
        )
      ) {
        const timeout = namesAutoRecall(command, sourceId) ? 25 : 10;
        entries.push({ command, timeout });
      }
    } else {
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (!entry || typeof entry !== "object") continue;
        const group = entry as { hooks?: unknown };
        if (!Array.isArray(group.hooks)) continue;
        const kept = group.hooks.filter((hook) => {
          if (!hook || typeof hook !== "object") return true;
          const value = (hook as { command?: unknown }).command;
          return !(typeof value === "string" && ownsCommand(value));
        });
        if (kept.length === 0) entries.splice(index, 1);
        else if (kept.length !== group.hooks.length) {
          entries[index] = {
            ...(entry as Record<string, unknown>),
            hooks: kept,
          };
        }
      }
      if (
        command !== null &&
        !entries.some(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            Array.isArray((entry as { hooks?: unknown }).hooks) &&
            (entry as { hooks: Array<{ command?: unknown }> }).hooks.some(
              (hook) => isCommand(hook.command, command),
            ),
        )
      ) {
        const timeout = namesAutoRecall(command, sourceId) ? 25 : 10;
        entries.push({
          matcher: "",
          hooks: [
            {
              type: "command",
              command,
              timeout,
              ...(sourceId === "codex" && namesAutoRecall(command)
                ? { additionalContextLimit: 0 }
                : {}),
            },
          ],
        });
      }
    }
    if (entries.length === 0) delete hooks[event];
    else hooks[event] = entries;
  }
  if (Object.keys(hooks).length === 0) delete document.hooks;
  else document.hooks = hooks;
  if (sourceId === "cursor" && document.version === undefined) {
    document.version = 1;
  }
  return `${JSON.stringify(document, null, 2)}\n`;
}
