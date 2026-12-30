import { createHash } from "node:crypto";
import path from "node:path";
import {
  ANTIGRAVITY_HOOK_GROUP,
  antigravityHookCommands,
  type AntigravityHookJournal,
  HANDLER_KEYS,
  isPlainObject,
  MANAGED_EVENTS,
  RECALL_TIMEOUT_SECONDS,
  STOP_TIMEOUT_SECONDS,
} from "./antigravity-hooks.js";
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
import {
  isWindowsPathLike,
  pathPlatformFor,
  sameNormalizedPath,
} from "./private-fs.js";
import type { RecallHostLayout, RecallRuntime } from "./recall-installer.js";
import { sameShellCommand } from "./shell-words.js";

export async function antigravityHooksDrift(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
  journal: AntigravityHookJournal,
  readOptional: (target: string) => Promise<string | null>,
): Promise<"in_sync" | "stale" | "modified"> {
  const effective = pathPlatformFor(
    process.platform,
    layout.containmentRoot,
    runtime.runtimeCommand,
    runtime.recallCliPath,
  );
  const recall = autoRecallCommand(layout, runtime, effective);
  const stop = syncNotifyCommand(layout, runtime, effective);
  if (recall === null && stop === null) return "in_sync";

  const useWin32Root =
    isWindowsPathLike(layout.containmentRoot) ||
    (effective === "win32" && !layout.containmentRoot.startsWith("/"));
  const paths = useWin32Root ? path.win32 : path.posix;
  const hooksPath = paths.join(layout.containmentRoot, "hooks.json");
  let stale = false;
  if (effective === "win32") {
    const ownedConfigs: Array<{ path: string; expected: string }> = [
      ...(recall !== null
        ? [
            {
              path: injectHookConfigPath(layout, "win32"),
              expected: renderInjectHookConfig(layout, runtime),
            },
          ]
        : []),
      ...(stop !== null
        ? [
            {
              path: syncNotifyHookConfigPath(layout, "win32"),
              expected: renderSyncNotifyHookConfig(layout, runtime),
            },
          ]
        : []),
    ];
    for (const item of ownedConfigs) {
      const current = await readOptional(item.path);
      if (current === item.expected) continue;
      const recorded = journal.capture_hooks?.find(
        (entry) =>
          typeof entry.path === "string" &&
          sameNormalizedPath(entry.path, item.path),
      );
      if (
        current !== null &&
        (!recorded?.hash || sha256(current) !== recorded.hash)
      ) {
        return "modified";
      }
      stale = true;
    }
  }
  const content = await readOptional(hooksPath);
  if (content === null) return "stale";

  let document: unknown;
  try {
    document = JSON.parse(content);
  } catch {
    return "modified";
  }
  if (!isPlainObject(document)) return "modified";

  for (const [groupName, groupValue] of Object.entries(document)) {
    if (groupName === ANTIGRAVITY_HOOK_GROUP) continue;
    for (const { command } of antigravityHookCommands({
      [groupName]: groupValue,
    })) {
      if (
        namesAutoRecall(command, "antigravity") ||
        namesSyncNotify(command, "antigravity")
      ) {
        return "modified";
      }
    }
  }

  const group = document[ANTIGRAVITY_HOOK_GROUP];
  if (group === undefined) return "stale";
  if (!isPlainObject(group)) return "modified";
  if ("enabled" in group) return "modified";
  if (Object.keys(group).some((key) => !MANAGED_EVENTS.has(key))) {
    return "modified";
  }

  const known = (journal.capture_hooks ?? [])
    .filter(
      (entry) =>
        typeof entry.path === "string" &&
        sameNormalizedPath(entry.path, hooksPath),
    )
    .flatMap((entry) => entry.commands ?? [entry.command])
    .filter((value): value is string => typeof value === "string");

  const specs = [
    {
      event: "SessionStart",
      expected: recall,
      timeout: RECALL_TIMEOUT_SECONDS,
      legacyTimeouts: [10],
      owns: (value: string) => namesAutoRecall(value, "antigravity"),
    },
    {
      event: "PreInvocation",
      expected: recall,
      timeout: RECALL_TIMEOUT_SECONDS,
      legacyTimeouts: [10],
      owns: (value: string) => namesAutoRecall(value, "antigravity"),
    },
    {
      event: "Stop",
      expected: stop,
      timeout: STOP_TIMEOUT_SECONDS,
      legacyTimeouts: [] as readonly number[],
      owns: (value: string) => namesSyncNotify(value, "antigravity"),
    },
  ];

  for (const spec of specs) {
    const entries = group[spec.event];
    if (spec.expected === null) {
      if (entries === undefined) continue;
      if (!Array.isArray(entries)) return "modified";
      for (const entry of entries) {
        if (
          !isPlainObject(entry) ||
          typeof entry.command !== "string" ||
          !spec.owns(entry.command) ||
          !known.some((previous) =>
            sameShellCommand(entry.command as string, previous),
          )
        ) {
          return "modified";
        }
      }
      stale = true;
      continue;
    }

    if (entries === undefined) {
      stale = true;
      continue;
    }
    if (!Array.isArray(entries)) return "modified";

    const commands: string[] = [];
    for (const entry of entries) {
      const validTimeout =
        isPlainObject(entry) &&
        (entry.timeout === spec.timeout ||
          (typeof entry.timeout === "number" &&
            spec.legacyTimeouts.includes(entry.timeout)));
      if (
        !isPlainObject(entry) ||
        entry.type !== "command" ||
        !validTimeout ||
        typeof entry.command !== "string" ||
        Object.keys(entry).some((key) => !HANDLER_KEYS.has(key)) ||
        !spec.owns(entry.command)
      ) {
        return "modified";
      }
      if (entry.timeout !== spec.timeout) {
        stale = true;
      }
      commands.push(entry.command);
    }
    if (
      commands.some(
        (command) =>
          !sameShellCommand(command, spec.expected as string) &&
          !known.some((previous) => sameShellCommand(command, previous)),
      )
    ) {
      return "modified";
    }
    if (
      commands.length !== 1 ||
      !sameShellCommand(commands[0] ?? "", spec.expected)
    ) {
      stale = true;
    }
  }

  return stale ? "stale" : "in_sync";
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
