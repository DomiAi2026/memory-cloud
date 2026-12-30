import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { antigravityHooksDrift } from "./antigravity-hooks.js";
import {
  autoRecallCommand,
  namesAutoRecall,
  namesSyncNotify,
  recallEvents,
  syncNotifyCommand,
} from "./auto-recall-hooks.js";
import {
  type CaptureFile,
  captureFilePath,
  namesCapture,
  planCaptureFiles,
} from "./capture-hooks.js";
import { nativeProviderContents } from "./native-provider-files.js";
import { sameNormalizedPath } from "./private-fs.js";
import type { RecallHostLayout, RecallRuntime } from "./recall-installer.js";
import { sameShellCommand } from "./shell-words.js";

/** Detect duplicated or legacy command hooks left by earlier installs. */
export async function captureHooksDrift(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
): Promise<"in_sync" | "stale" | "modified" | null> {
  const raw = await readOptional(layout.journalPath);
  let journal: {
    capture_hooks?: Array<{
      path?: unknown;
      command?: string;
      commands?: string[];
      hash?: string;
    }>;
    native_provider_files?: Array<{ path: string; hash: string }>;
  } = {};
  if (raw !== null) {
    try {
      journal = JSON.parse(raw) as typeof journal;
    } catch {
      journal = {};
    }
  }
  let generatedStale = false;
  if (layout.nativeProviderRoot) {
    for (const [relative, expected] of await nativeProviderContents(runtime)) {
      const target = path.join(layout.nativeProviderRoot, relative);
      const content = await readOptional(target);
      if (content === expected) continue;
      const recorded = journal.native_provider_files?.find((file) =>
        sameNormalizedPath(file.path, target),
      );
      if (content !== null && (!recorded || hash(content) !== recorded.hash)) {
        return "modified";
      }
      generatedStale = true;
    }
  }
  if (layout.hostId === "antigravity") {
    return antigravityHooksDrift(layout, runtime, journal, readOptional);
  }
  let generated: CaptureFile[];
  try {
    generated = await planCaptureFiles(layout, runtime, readOptional);
  } catch {
    return "modified";
  }
  for (const file of generated) {
    if (file.kind === "ncode-registry") {
      if (file.before !== file.after) generatedStale = true;
      continue;
    }
    if (file.kind !== "owned" || file.before === file.after) continue;
    const installed = journal.capture_hooks?.find(
      (entry) =>
        typeof entry.path === "string" &&
        sameNormalizedPath(entry.path, file.path),
    );
    if (
      file.before !== null &&
      (!installed?.hash || hash(file.before) !== installed.hash)
    ) {
      return "modified";
    }
    generatedStale = true;
  }
  const paths = new Set(
    (journal.capture_hooks ?? [])
      .map((entry) => entry.path)
      .filter((value): value is string => typeof value === "string"),
  );
  const standard = captureFilePath(layout);
  if (standard !== null) paths.add(standard);
  const recall = autoRecallCommand(layout, runtime);
  const notify = ["cursor", "claude-code", "codex"].includes(layout.hostId)
    ? syncNotifyCommand(layout, runtime)
    : null;
  if ((recall !== null || notify !== null) && standard !== null) {
    const content = await readOptional(standard);
    if (content === null) return "stale";
    let hooks: Record<string, unknown>;
    try {
      const parsed = JSON.parse(content);
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        (parsed.hooks !== undefined &&
          (!parsed.hooks ||
            typeof parsed.hooks !== "object" ||
            Array.isArray(parsed.hooks)))
      ) {
        return "modified";
      }
      hooks = parsed.hooks ?? {};
    } catch {
      return "modified";
    }
    const known = (journal.capture_hooks ?? [])
      .filter(
        (entry) =>
          typeof entry.path === "string" &&
          sameNormalizedPath(entry.path, standard),
      )
      .flatMap((entry) => entry.commands ?? [entry.command])
      .filter((value): value is string => typeof value === "string");
    let stale = false;
    if (recall !== null) {
      for (const event of recallEvents(layout.hostId)) {
        const entries = hooks[event];
        if (entries !== undefined && !Array.isArray(entries)) return "modified";
        for (const entry of Array.isArray(entries) ? entries : []) {
          if (
            !commandValues(entry).some((command) =>
              namesAutoRecall(command, layout.hostId),
            )
          ) {
            continue;
          }
          const group = entry as Record<string, unknown>;
          if (layout.hostId === "cursor") {
            if (
              Object.keys(group).some(
                (key) => key !== "command" && key !== "timeout",
              ) ||
              (group.timeout !== undefined &&
                group.timeout !== 10 &&
                group.timeout !== 25)
            ) {
              return "modified";
            }
            if (group.timeout !== 25) stale = true;
            continue;
          }
          if (
            group.matcher !== "" ||
            !Array.isArray(group.hooks) ||
            Object.keys(group).some((key) => !["matcher", "hooks"].includes(key))
          ) {
            return "modified";
          }
          for (const value of group.hooks) {
            if (!value || typeof value !== "object") continue;
            const hook = value as Record<string, unknown>;
            if (
              typeof hook.command !== "string" ||
              !namesAutoRecall(hook.command, layout.hostId)
            ) {
              continue;
            }
            if (
              hook.type !== "command" ||
              (hook.timeout !== 25 && hook.timeout !== 10) ||
              (layout.hostId === "codex"
                ? hook.additionalContextLimit !== 0
                : hook.additionalContextLimit !== undefined) ||
              Object.keys(hook).some(
                (key) =>
                  ![
                    "type",
                    "command",
                    "timeout",
                    "additionalContextLimit",
                  ].includes(key),
              )
            ) {
              return "modified";
            }
            if (hook.timeout !== 25) stale = true;
          }
        }
        const commands = commandValues(hooks[event]).filter((command) =>
          namesAutoRecall(command, layout.hostId),
        );
        if (
          commands.some(
            (command) =>
              !sameShellCommand(command, recall) &&
              !known.some((previous) => sameShellCommand(command, previous)),
          )
        ) {
          return "modified";
        }
        if (commands.length !== 1 || !sameShellCommand(commands[0] ?? "", recall)) {
          stale = true;
        }
      }
    }
    if (notify !== null) {
      const notifyEvents =
        layout.hostId === "cursor"
          ? ["afterAgentResponse"]
          : layout.hostId === "claude-code"
            ? ["Stop", "SubagentStop"]
            : ["Stop"];
      for (const event of notifyEvents) {
        const entries = hooks[event];
        if (entries !== undefined && !Array.isArray(entries)) return "modified";
        for (const entry of Array.isArray(entries) ? entries : []) {
          if (
            !commandValues(entry).some((command) =>
              namesSyncNotify(command, layout.hostId),
            )
          ) {
            continue;
          }
          const group = entry as Record<string, unknown>;
          if (layout.hostId === "cursor") {
            if (
              Object.keys(group).some(
                (key) => key !== "command" && key !== "timeout",
              ) ||
              (group.timeout !== undefined && group.timeout !== 10)
            ) {
              return "modified";
            }
            if (group.timeout !== 10) stale = true;
            continue;
          }
          if (
            group.matcher !== "" ||
            !Array.isArray(group.hooks) ||
            Object.keys(group).some((key) => !["matcher", "hooks"].includes(key))
          ) {
            return "modified";
          }
          for (const value of group.hooks) {
            if (!value || typeof value !== "object") continue;
            const hook = value as Record<string, unknown>;
            if (
              typeof hook.command !== "string" ||
              !namesSyncNotify(hook.command, layout.hostId)
            ) {
              continue;
            }
            if (
              hook.type !== "command" ||
              hook.timeout !== 10 ||
              hook.additionalContextLimit !== undefined ||
              Object.keys(hook).some(
                (key) => !["type", "command", "timeout"].includes(key),
              )
            ) {
              return "modified";
            }
          }
        }
        const commands = commandValues(hooks[event]).filter((command) =>
          namesSyncNotify(command, layout.hostId),
        );
        if (
          commands.some(
            (command) =>
              !sameShellCommand(command, notify) &&
              !known.some((previous) => sameShellCommand(command, previous)),
          )
        ) {
          return "modified";
        }
        if (commands.length !== 1 || !sameShellCommand(commands[0] ?? "", notify)) {
          stale = true;
        }
      }
    }
    if (stale) return "stale";
  }
  for (const filePath of paths) {
    const content = await readOptional(filePath);
    if (content === null) continue;
    let document: unknown;
    try {
      document = JSON.parse(content);
    } catch {
      continue;
    }
    const hooks = (document as { hooks?: unknown }).hooks;
    if (hooks && typeof hooks === "object" && !Array.isArray(hooks)) {
      const expectedRecallEvents = new Set(recallEvents(layout.hostId));
      const expectedNotifyEvents = new Set(
        layout.hostId === "cursor"
          ? ["afterAgentResponse"]
          : layout.hostId === "claude-code"
            ? ["Stop", "SubagentStop"]
            : ["Stop"],
      );
      for (const [eventName, entries] of Object.entries(
        hooks as Record<string, unknown>,
      )) {
        const commands = commandValues(entries);
        if (commands.some((value) => namesCapture(value, layout.hostId))) {
          return "stale";
        }
        if (
          !expectedRecallEvents.has(eventName) &&
          commands.some((value) => namesAutoRecall(value, layout.hostId))
        ) {
          return "stale";
        }
        if (
          !expectedNotifyEvents.has(eventName) &&
          commands.some((value) => namesSyncNotify(value, layout.hostId))
        ) {
          return "stale";
        }
        if (
          commands.filter((value) => namesSyncNotify(value, layout.hostId))
            .length > 1
        ) {
          return "stale";
        }
      }
    }
  }
  return generatedStale ? "stale" : "in_sync";
}

function commandValues(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) commandValues(item, found);
  } else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.command === "string") found.push(record.command);
    for (const item of Object.values(record)) commandValues(item, found);
  }
  return found;
}

async function readOptional(target: string): Promise<string | null> {
  try {
    return await readFile(target, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
