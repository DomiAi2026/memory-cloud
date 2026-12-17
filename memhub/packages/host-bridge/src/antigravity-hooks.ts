import path from "node:path";
import {
  autoRecallCommand,
  injectHookConfigPath,
  namesAutoRecall,
  namesSyncNotify,
  renderInjectHookConfig,
  renderSyncNotifyHookConfig,
  syncNotifyCommand,
  syncNotifyHookConfigPath,
} from "./auto-recall-hooks.js";
import { isWindowsPathLike, pathPlatformFor } from "./private-fs.js";
import type { RecallHostLayout, RecallRuntime } from "./recall-installer.js";
import { sameShellCommand } from "./shell-words.js";

export { antigravityHooksDrift } from "./antigravity-hook-drift.js";
export {
  namesSyncNotify,
  renderSyncNotifyHookConfig,
  syncNotifyCommand,
  syncNotifyHookConfigPath,
};

export const ANTIGRAVITY_HOOK_GROUP = "memory-cloud";
export const RECALL_TIMEOUT_SECONDS = 10;
export const STOP_TIMEOUT_SECONDS = 5;
export const MANAGED_EVENTS = new Set(["SessionStart", "PreInvocation", "Stop"]);
export const HANDLER_KEYS = new Set(["type", "command", "timeout"]);

export interface AntigravityCaptureFile {
  path: string;
  before: string | null;
  after: string;
  command: string;
  commands?: string[];
  kind: "merge" | "owned";
}

export interface AntigravityRemovalFinding {
  path: string;
  where: string;
}

export interface AntigravityHookJournal {
  capture_hooks?: Array<{
    path?: unknown;
    command?: string;
    commands?: string[];
    hash?: string;
  }>;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function antigravityExpectedCommands(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
): string[] {
  const commands: string[] = [];
  const recall = autoRecallCommand(layout, runtime);
  if (recall !== null) commands.push(recall);
  const stop = syncNotifyCommand(layout, runtime);
  if (stop !== null) commands.push(stop);
  return commands;
}

export async function planAntigravityHooks(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
  readFile: (target: string) => Promise<string | null>,
  platform: NodeJS.Platform = process.platform,
): Promise<AntigravityCaptureFile[]> {
  const effective = pathPlatformFor(
    platform,
    layout.containmentRoot,
    runtime.runtimeCommand,
    runtime.recallCliPath,
  );
  const recall = autoRecallCommand(layout, runtime, effective);
  const stop = syncNotifyCommand(layout, runtime, effective);
  const commands = [
    ...(recall === null ? [] : [recall]),
    ...(stop === null ? [] : [stop]),
  ];
  const primaryCommand = commands[0];
  if (primaryCommand === undefined) return [];
  const useWin32Root =
    isWindowsPathLike(layout.containmentRoot) ||
    (effective === "win32" && !layout.containmentRoot.startsWith("/"));
  const paths = useWin32Root ? path.win32 : path.posix;
  const filePath = paths.join(layout.containmentRoot, "hooks.json");
  const before = await readFile(filePath);
  const after = mergeAntigravityHooks(before, recall, stop);
  const files: AntigravityCaptureFile[] = [
    {
      path: filePath,
      before,
      after,
      command: primaryCommand,
      commands,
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
    if (stop !== null) {
      const stopPath = syncNotifyHookConfigPath(layout, "win32");
      files.push({
        path: stopPath,
        before: await readFile(stopPath),
        after: renderSyncNotifyHookConfig(layout, runtime),
        command: stop,
        kind: "owned",
      });
    }
  }
  return files;
}

export function mergeAntigravityHooks(
  raw: string | null,
  recall: string | null,
  stop: string | null,
): string {
  let document: Record<string, unknown> = {};
  if (raw !== null && raw.trim() !== "") {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new Error(
        "antigravity hook configuration is not a JSON object; no files were changed",
      );
    }
    document = { ...parsed };
  }
  const existingGroup = document[ANTIGRAVITY_HOOK_GROUP];
  if (existingGroup !== undefined && !isPlainObject(existingGroup)) {
    throw new Error(
      "antigravity memory-cloud hook group is not a JSON object; no files were changed",
    );
  }
  const group: Record<string, unknown> = existingGroup
    ? { ...existingGroup }
    : {};
  delete group.enabled;

  const mergeEvent = (
    eventName: string,
    command: string | null,
    timeout: number,
    owns: (value: string) => boolean,
  ): void => {
    const existing = group[eventName];
    if (existing !== undefined && !Array.isArray(existing)) {
      throw new Error(
        `antigravity memory-cloud hook event ${eventName} is not an array; no files were changed`,
      );
    }
    const entries = Array.isArray(existing) ? [...existing] : [];
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (
        isPlainObject(entry) &&
        typeof entry.command === "string" &&
        owns(entry.command)
      ) {
        entries.splice(index, 1);
      }
    }
    if (command !== null) {
      entries.push({ type: "command", command, timeout });
    }
    if (entries.length === 0) {
      delete group[eventName];
    } else {
      group[eventName] = entries;
    }
  };

  mergeEvent("SessionStart", recall, RECALL_TIMEOUT_SECONDS, (value) =>
    namesAutoRecall(value, "antigravity"),
  );
  mergeEvent("PreInvocation", recall, RECALL_TIMEOUT_SECONDS, (value) =>
    namesAutoRecall(value, "antigravity"),
  );
  mergeEvent("Stop", stop, STOP_TIMEOUT_SECONDS, (value) =>
    namesSyncNotify(value, "antigravity"),
  );

  if (Object.keys(group).length === 0) {
    delete document[ANTIGRAVITY_HOOK_GROUP];
  } else {
    document[ANTIGRAVITY_HOOK_GROUP] = group;
  }
  return `${JSON.stringify(document, null, 2)}\n`;
}

export function stripAntigravityHookCommand(
  raw: string,
  command: string,
): string {
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) return raw;
  const group = parsed[ANTIGRAVITY_HOOK_GROUP];
  if (!isPlainObject(group)) return raw;
  for (const [event, entries] of Object.entries(group)) {
    if (!Array.isArray(entries)) continue;
    const kept = entries.flatMap((entry) => stripFlatOrGrouped(entry, command));
    if (kept.length === 0) delete group[event];
    else group[event] = kept;
  }
  const remainingKeys = Object.keys(group);
  if (
    remainingKeys.length === 0 ||
    (remainingKeys.length === 1 && remainingKeys[0] === "enabled")
  ) {
    delete parsed[ANTIGRAVITY_HOOK_GROUP];
  }
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

function stripFlatOrGrouped(entry: unknown, command: string): unknown[] {
  if (!isPlainObject(entry)) return [entry];
  if (
    typeof entry.command === "string" &&
    sameShellCommand(entry.command, command)
  ) {
    return [];
  }
  if (!Array.isArray(entry.hooks)) return [entry];
  const hooks = entry.hooks.filter(
    (hook) =>
      !isPlainObject(hook) ||
      typeof hook.command !== "string" ||
      !sameShellCommand(hook.command, command),
  );
  if (hooks.length === 0) return [];
  return [{ ...entry, hooks }];
}

export function strippedAntigravityHooksIsEmpty(raw: string): boolean {
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) return false;
  return Object.keys(parsed).length === 0;
}

export function antigravityHookCommands(
  document: unknown,
): Array<{ where: string; command: string }> {
  if (!isPlainObject(document)) return [];
  const commands: Array<{ where: string; command: string }> = [];
  const visit = (entry: unknown, where: string): void => {
    if (!isPlainObject(entry)) return;
    if (typeof entry.command === "string") {
      commands.push({ where: `${where}.command`, command: entry.command });
    }
    if (Array.isArray(entry.hooks)) {
      for (const [index, hook] of entry.hooks.entries()) {
        visit(hook, `${where}.hooks[${index}]`);
      }
    }
  };
  for (const [groupName, groupValue] of Object.entries(document)) {
    if (!isPlainObject(groupValue)) continue;
    for (const [event, entries] of Object.entries(groupValue)) {
      if (!Array.isArray(entries)) continue;
      for (const [index, entry] of entries.entries()) {
        visit(entry, `${groupName}.${event}[${index}]`);
      }
    }
  }
  return commands;
}

export function antigravityHookLeftovers(
  raw: string,
  filePath: string,
): AntigravityRemovalFinding[] {
  return antigravityHookCommands(JSON.parse(raw) as unknown)
    .filter(
      ({ command }) =>
        namesAutoRecall(command, "antigravity") ||
        namesSyncNotify(command, "antigravity"),
    )
    .map(({ where }) => ({ path: filePath, where }));
}

export function inspectAntigravityHooks(
  filePath: string,
  raw: string,
  expectedCommands: readonly string[],
  unparseableMessage: string,
): { ours: boolean; findings: AntigravityRemovalFinding[] } {
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    return {
      ours: false,
      findings: [{ path: filePath, where: unparseableMessage }],
    };
  }
  let ours = false;
  const findings: AntigravityRemovalFinding[] = [];
  for (const { where, command } of antigravityHookCommands(document)) {
    if (
      expectedCommands.some((expected) => sameShellCommand(command, expected))
    ) {
      ours = true;
    } else if (
      namesAutoRecall(command, "antigravity") ||
      namesSyncNotify(command, "antigravity")
    ) {
      findings.push({ path: filePath, where });
    }
  }
  return { ours, findings };
}
