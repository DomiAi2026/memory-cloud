import {
  antigravityHookLeftovers,
  inspectAntigravityHooks,
  stripAntigravityHookCommand,
  strippedAntigravityHooksIsEmpty,
} from "./antigravity-hooks.js";
import { namesAutoRecall, namesSyncNotify } from "./auto-recall-hooks.js";
import {
  captureFilePath,
  isSyncNotifyHost,
  type RemovalFinding,
} from "./capture-hooks.js";
import type { RecallHostLayout } from "./recall-installer.js";
import { sameShellCommand, shellWords } from "./shell-words.js";

export const UNPARSEABLE_HOOKS = "不是合法的 JSON，无法确认其中的采集命令";
export const UNREADABLE = "无法读取";

export async function inspectCapture(
  layout: RecallHostLayout,
  expected: string,
  readFile: (target: string) => Promise<string | null>,
  expectedCommands?: readonly string[],
): Promise<{ ours: boolean; findings: RemovalFinding[] }> {
  const filePath = captureFilePath(layout);
  if (filePath === null) return { ours: false, findings: [] };
  let raw: string | null;
  try {
    raw = await readFile(filePath);
  } catch {
    return { ours: false, findings: [{ path: filePath, where: UNREADABLE }] };
  }
  if (raw === null) return { ours: false, findings: [] };
  if (layout.hostId === "antigravity") {
    return inspectAntigravityHooks(
      filePath,
      raw,
      expectedCommands ?? [expected],
      UNPARSEABLE_HOOKS,
    );
  }
  if (!isSyncNotifyHost(layout.hostId)) return { ours: true, findings: [] };
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    return {
      ours: false,
      findings: [{ path: filePath, where: UNPARSEABLE_HOOKS }],
    };
  }
  let ours = false;
  const findings: RemovalFinding[] = [];
  for (const { where, command } of hookCommands(document)) {
    if (sameShellCommand(command, expected)) ours = true;
    else if (
      expectedCommands?.some((value) => sameShellCommand(command, value))
    )
      ours = true;
    else if (
      namesCapture(command, layout.hostId) ||
      namesSyncNotify(command, layout.hostId) ||
      namesAutoRecall(command, layout.hostId)
    ) {
      findings.push({ path: filePath, where });
    }
  }
  return { ours, findings };
}

export function captureLeftovers(
  raw: string,
  hostId: string,
  filePath: string,
): RemovalFinding[] {
  if (hostId === "antigravity") {
    return antigravityHookLeftovers(raw, filePath);
  }
  return hookCommands(JSON.parse(raw) as unknown)
    .filter(
      ({ command }) =>
        namesCapture(command, hostId) ||
        namesSyncNotify(command, hostId) ||
        namesAutoRecall(command, hostId),
    )
    .map(({ where }) => ({ path: filePath, where }));
}

export function namesCapture(command: string, hostId: string): boolean {
  const words = shellWords(command);
  if (words === null) {
    return command.includes("capture") && command.includes(hostId);
  }
  for (let index = 0; index < words.length; index += 1) {
    if (words[index] !== "capture") continue;
    let cursor = index + 1;
    while (cursor < words.length) {
      const token = words[cursor];
      if (token === "--fail-open") {
        cursor += 1;
        continue;
      }
      if (token === "--data-dir") {
        cursor += 2;
        continue;
      }
      if (token === hostId) return true;
      break;
    }
  }
  const expectedFile = `${hostId}-capture.json`.toLowerCase();
  return words.some((word, index) => {
    if (word !== "--capture-config") return false;
    const target = words[index + 1];
    if (!target) return false;
    const base = target.split(/[/\\]/).pop()?.toLowerCase();
    return base === expectedFile;
  });
}

export function hookCommands(
  document: unknown,
): Array<{ where: string; command: string }> {
  if (!document || typeof document !== "object") return [];
  const hooks = (document as { hooks?: unknown }).hooks;
  if (!hooks || typeof hooks !== "object") return [];
  const commands: Array<{ where: string; command: string }> = [];
  const visit = (entry: unknown, where: string): void => {
    if (!entry || typeof entry !== "object") return;
    const record = entry as Record<string, unknown>;
    if (typeof record.command === "string") {
      commands.push({ where: `${where}.command`, command: record.command });
    }
    if (Array.isArray(record.hooks)) {
      for (const [index, hook] of record.hooks.entries()) {
        visit(hook, `${where}.hooks[${index}]`);
      }
    }
  };
  for (const [event, entries] of Object.entries(hooks)) {
    if (Array.isArray(entries)) {
      for (const [index, entry] of entries.entries()) {
        visit(entry, `hooks.${event}[${index}]`);
      }
    }
  }
  return commands;
}

export function strippedCaptureIsEmpty(raw: string, hostId?: string): boolean {
  if (hostId === "antigravity") {
    return strippedAntigravityHooksIsEmpty(raw);
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  const hooks = (parsed as { hooks?: unknown }).hooks;
  if (hooks === undefined) return true;
  return (
    typeof hooks === "object" &&
    hooks !== null &&
    !Array.isArray(hooks) &&
    Object.keys(hooks).length === 0
  );
}

export function stripCaptureCommand(
  raw: string,
  command: string,
  hostId?: string,
): string {
  if (hostId === "antigravity") {
    return stripAntigravityHookCommand(raw, command);
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return raw;
  }
  const document = parsed as Record<string, unknown>;
  const hooks = document.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return raw;
  for (const [event, entries] of Object.entries(
    hooks as Record<string, unknown>,
  )) {
    if (!Array.isArray(entries)) continue;
    const kept = entries.flatMap((entry) => stripEntry(entry, command));
    if (kept.length === 0) delete (hooks as Record<string, unknown>)[event];
    else (hooks as Record<string, unknown>)[event] = kept;
  }
  if (Object.keys(hooks as object).length === 0) delete document.hooks;
  return `${JSON.stringify(document, null, 2)}\n`;
}

function stripEntry(entry: unknown, command: string): unknown[] {
  if (!entry || typeof entry !== "object") return [entry];
  const record = entry as Record<string, unknown>;
  if (
    typeof record.command === "string" &&
    sameShellCommand(record.command, command)
  ) {
    return [];
  }
  if (!Array.isArray(record.hooks)) return [entry];
  const hooks = record.hooks.filter(
    (hook) =>
      !hook ||
      typeof hook !== "object" ||
      !isCommand((hook as { command?: unknown }).command, command),
  );
  if (hooks.length === 0) return [];
  return [{ ...record, hooks }];
}

function isCommand(value: unknown, command: string): boolean {
  return typeof value === "string" && sameShellCommand(value, command);
}
