import { appendFile, chmod, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";

export const TAG = "memhub_memory_context";
/** No longer emitted, but older turns may still carry it; stripped from a
 * prompt like our own block, and by Core's `derived_echo` at capture. */
export const NOTICE_TAG = "memhub_session_notice";
export const INJECTED_TAGS = [TAG, NOTICE_TAG] as const;
export const RESERVED_TAGS = [
  ...INJECTED_TAGS,
  "system-reminder",
  "system_reminder",
] as const;
export const REMINDER_BLOCK =
  /<(system[-_]reminder)(?:\s[^<>]*)?>[\s\S]*?<\/\1\s*>/g;

const LOG_ROTATE_BYTES = 1024 * 1024;

/** Spaces as both runtimes agree on them, after NFKC has turned the wide and
 * ideographic ones into " ". JavaScript's and Python's `\s` differ. */
const SPACE = "[\\t\\n\\v\\f\\r ]";

interface TagSpan {
  start: number;
  /** Where the tag's last character begins. */
  last: number;
  end: number;
  name: string;
  closing: boolean;
}

function tagSpans(text: string, names: readonly string[]): TagSpan[] {
  const whole = text.normalize("NFKC").toLowerCase();
  if (!names.some((name) => whole.includes(name))) return [];
  let view = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let at = 0;
  for (const character of text) {
    const normal = character.normalize("NFKC").toLowerCase();
    for (let unit = 0; unit < normal.length; unit += 1) {
      starts.push(at);
      ends.push(at + character.length);
    }
    view += normal;
    at += character.length;
  }
  const pattern = new RegExp(
    `<${SPACE}*(/)?${SPACE}*(${names.join("|")})(?:${SPACE}[^<>]*)?>`,
    "g",
  );
  return [...view.matchAll(pattern)].map((match) => {
    const final = match.index + match[0].length - 1;
    return {
      start: starts[match.index],
      last: starts[final],
      end: ends[final],
      name: match[2],
      closing: match[1] !== undefined,
    };
  });
}

export function reservedTags(text: string): Array<[number, number]> {
  return tagSpans(text, RESERVED_TAGS).map((span) => [span.start, span.end]);
}

function codePointLength(text: string, index: number): number {
  const point = text.codePointAt(index);
  return point !== undefined && point > 0xffff ? 2 : 1;
}

/** Disarms a reserved tag by its two brackets; the rest of the text stays. */
export function neutralizeReservedTags(text: string): string {
  let result = "";
  let at = 0;
  for (const span of tagSpans(text, RESERVED_TAGS)) {
    result += `${text.slice(at, span.start)}‹${text.slice(
      span.start + codePointLength(text, span.start),
      span.last,
    )}›`;
    at = span.end;
  }
  return result + text.slice(at);
}

/** Our own blocks, in any spelling `tagSpans` reads, taken out of a prompt. */
export function stripInjectedBlocks(text: string): string {
  const spans = tagSpans(text, INJECTED_TAGS);
  const nextClose: number[] = new Array(spans.length).fill(-1);
  const ahead = new Map<string, number>();
  for (let index = spans.length - 1; index >= 0; index -= 1) {
    nextClose[index] = ahead.get(spans[index].name) ?? -1;
    if (spans[index].closing) ahead.set(spans[index].name, index);
  }
  let result = "";
  let at = 0;
  for (let index = 0; index < spans.length; index += 1) {
    const open = spans[index];
    if (open.closing || open.start < at) continue;
    const close = nextClose[index];
    if (close < 0) continue;
    result += text.slice(at, open.start);
    at = spans[close].end;
    index = close;
  }
  return result + text.slice(at);
}

/** One line, and no markup that could end the block or open a host reminder. */
export function inline(text: string): string {
  return neutralizeReservedTags(text.replace(/\s+/g, " ").trim());
}

export function clip(text: string, limit: number): string {
  const characters = [...text];
  if (characters.length <= limit) return text;
  return `${characters.slice(0, Math.max(0, limit - 1)).join("")}…`;
}

export function cpLength(text: string): number {
  return [...text].length;
}

export async function writeDiagnostic(
  dataDir: string | undefined,
  record: Record<string, unknown>,
): Promise<void> {
  if (!dataDir || !path.isAbsolute(dataDir)) return;
  try {
    const { statSync } = await import("node:fs");
    const root = statSync(dataDir);
    if (!root.isDirectory()) return;
    const directory = path.join(dataDir, "logs");
    const target = path.join(directory, "recall-inject.jsonl");
    await mkdir(directory, { recursive: true });
    const size = await stat(target).then(
      (info) => info.size,
      () => 0,
    );
    if (size > LOG_ROTATE_BYTES) await rename(target, `${target}.1`);
    await appendFile(target, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    await chmod(target, 0o600);
  } catch {
    // A diagnostic that cannot be written must not become the host's error.
  }
}

export async function writeDiagnosticBestEffort(
  writer: typeof writeDiagnostic,
  dataDir: string | undefined,
  record: Record<string, unknown>,
  processDeadline: number,
  budgetMs = 25,
): Promise<void> {
  let writing: Promise<void>;
  try {
    writing = writer(dataDir, record).catch(() => {});
  } catch {
    return;
  }
  const waitMs = Math.min(budgetMs, Math.max(0, processDeadline - Date.now()));
  if (waitMs === 0) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    writing,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
    }),
  ]);
  clearTimeout(timer);
}

export function signalUntil(until: number): AbortSignal {
  const remaining = Math.floor(until - Date.now());
  return remaining <= 0 ? AbortSignal.abort() : AbortSignal.timeout(remaining);
}

export async function readStdin(until: number, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  const timer = setTimeout(
    () => process.stdin.destroy(),
    Math.max(0, until - Date.now()),
  );
  try {
    for await (const chunk of process.stdin) {
      const buffer = Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) {
        overflow = true;
        break;
      }
      chunks.push(buffer);
    }
  } finally {
    clearTimeout(timer);
  }
  // Never hand a silently truncated prefix to a JSON parser as if whole.
  if (overflow) throw new Error("stdin_too_large");
  return Buffer.concat(chunks).toString("utf8");
}

export function parsePayloadObject(input: string): Record<string, unknown> {
  const value: unknown = JSON.parse(input);
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
