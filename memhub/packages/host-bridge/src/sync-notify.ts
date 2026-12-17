import { createHash, randomUUID } from "node:crypto";
import { statSync, writeSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import axios from "axios";
import {
  clearAutoRecallDedupe,
  resolveDedupeDataDir,
} from "./auto-recall-dedupe.js";
import { readHostCredentialFile } from "./broker-client.js";
import { dataDir as resolveDefaultDataDir } from "./cloud-config.js";
import { readDiscovery } from "./discovery.js";
import { isAnyPathExcluded } from "./path-exclusions.js";
import type { SourceChangeNotification } from "./source-notifications.js";

export type SyncNotifyOutcome =
  | "notified"
  | "skipped"
  | "unavailable"
  | "timeout";

export interface SyncNotifyResult {
  stdout: string;
  outcome: SyncNotifyOutcome;
}

const MAX_INPUT_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 1_500;
const PROCESS_BUDGET_MS = 2_000;
const EMPTY_RESPONSE = "{}\n";
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CREDENTIAL_PATTERN = /^omhg_v1_[A-Za-z0-9_-]{43}$/;
const SYNC_NOTIFY_HOSTS = new Set([
  "antigravity",
  "claude-code",
  "cursor",
  "codex",
  "n-code",
  "opencode",
  "pi",
  "workbuddy",
]);
/** Host -> Core source ids whose incremental scan a Stop should schedule. */
const CORE_SOURCES: Readonly<Record<string, readonly string[]>> = {
  antigravity: ["antigravity", "antigravity-cli"],
  "n-code": ["n-code"],
};
type HttpClient = ReturnType<typeof axios.create>;

function probeTranscriptStat(
  transcriptPath: string,
): { resolvedPath: string; size: string; mtimeMs: string } | null {
  const trimmed = transcriptPath.trim();
  if (!trimmed || !path.isAbsolute(trimmed) || /[\0\r\n]/.test(trimmed)) {
    return null;
  }
  const normalized = path.normalize(trimmed);
  const candidates: string[] = [];
  if (path.basename(normalized) === "transcript.jsonl") {
    candidates.push(
      path.join(path.dirname(normalized), "transcript_full.jsonl"),
    );
  }
  candidates.push(normalized);
  for (const candidate of candidates) {
    try {
      const info = statSync(candidate, { bigint: true });
      if (info.isFile()) {
        return {
          resolvedPath: candidate,
          size: info.size.toString(),
          mtimeMs: info.mtimeNs.toString(),
        };
      }
    } catch {
      // Try next candidate or fall back below.
    }
  }
  return null;
}

export function buildAntigravityStopEventId(
  conversationId: string,
  executionNum: number,
  transcriptPath: string,
  lastUserInput?: string,
): string {
  const snapshot = probeTranscriptStat(transcriptPath);
  const fingerprint = snapshot
    ? ["stat", snapshot.resolvedPath, snapshot.size, snapshot.mtimeMs]
    : typeof lastUserInput === "string" && lastUserInput.trim() !== ""
      ? [
          "input",
          createHash("sha256").update(lastUserInput.trim()).digest("hex"),
        ]
      : ["nonce", randomUUID()];
  return createHash("sha256")
    .update(
      JSON.stringify([
        "antigravity-stop",
        conversationId,
        executionNum,
        transcriptPath,
        ...fingerprint,
      ]),
    )
    .digest("hex");
}

function buildGenericStopEventId(
  source: string,
  sessionId: string,
  transcriptPath: string,
  turnHint?: string,
): string {
  const snapshot = probeTranscriptStat(transcriptPath);
  const fingerprint = snapshot
    ? ["stat", snapshot.resolvedPath, snapshot.size, snapshot.mtimeMs]
    : turnHint
      ? ["turn", turnHint]
      : ["nonce", randomUUID()];
  return createHash("sha256")
    .update(
      JSON.stringify([`${source}-stop`, sessionId, transcriptPath, ...fingerprint]),
    )
    .digest("hex");
}

function normalizeSessionId(rawId: string, prefix = "ag"): string {
  const trimmed = rawId.trim();
  if (SESSION_ID_PATTERN.test(trimmed)) return trimmed;
  return `${prefix}-${createHash("sha256").update(trimmed).digest("hex").slice(0, 32)}`;
}
const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);
function parseJsonResponse(contentType: unknown, data: unknown): unknown {
  if (typeof contentType !== "string" || !/^application\/json(?:\s*;|$)/i.test(contentType) || typeof data !== "string") {
    return null;
  }
  try { return JSON.parse(data); } catch { return null; }
}
function firstString(...values: readonly unknown[]): string {
  for (const v of values) if (typeof v === "string" && v.trim() !== "") return v.trim();
  return "";
}

async function notifyCoreDirect(
  client: HttpClient,
  source: string,
  dataDir: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  let receiptRaw: string;
  let tokenRaw: string;
  try {
    [receiptRaw, tokenRaw] = await Promise.all([
      readFile(path.join(dataDir, "runtime.json"), "utf8"),
      readFile(path.join(dataDir, "runtime-token"), "utf8"),
    ]);
  } catch {
    return false;
  }
  const token = tokenRaw.trim();
  if (!token) return false;
  let receipt: unknown;
  try {
    receipt = JSON.parse(receiptRaw);
  } catch {
    return false;
  }
  if (
    !isRecord(receipt) ||
    receipt.host !== "127.0.0.1" ||
    typeof receipt.port !== "number" ||
    !Number.isInteger(receipt.port) ||
    receipt.port <= 0 ||
    receipt.port > 65_535 ||
    typeof receipt.instance_id !== "string" ||
    !receipt.instance_id
  ) {
    return false;
  }
  const base = `http://${receipt.host}:${receipt.port}`;
  const health = await client.get(`${base}/api/v1/health`, {
    timeout: timeoutMs,
    signal,
  });
  if (health.status !== 200) return false;
  const identity = parseJsonResponse(
    health.headers["content-type"],
    health.data,
  );
  if (
    !isRecord(identity) ||
    identity.status !== "ok" ||
    identity.service !== "one-memory-core" ||
    identity.instance_id !== receipt.instance_id
  ) {
    return false;
  }
  const outcomes = await Promise.allSettled(
    (CORE_SOURCES[source] ?? [source]).map(async (sourceId) => {
      const notify = await client.post(
        `${base}/api/v1/sources/${encodeURIComponent(sourceId)}/notify`,
        undefined,
        { timeout: timeoutMs, signal, headers: { Authorization: `Bearer ${token}` } },
      );
      if (notify.status !== 200) return false;
      const body = parseJsonResponse(notify.headers["content-type"], notify.data);
      return isRecord(body) && body.accepted === true;
    }),
  );
  return outcomes.some((item) => item.status === "fulfilled" && item.value);
}

/** Notify through the recall broker as this host; `false` means fall back. */
async function notifyBroker(
  client: HttpClient,
  discoveryPath: string,
  credentialFile: string,
  notification: SourceChangeNotification,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const discovery = await readDiscovery(discoveryPath).catch(() => null);
    if (
      signal.aborted ||
      !discovery ||
      discovery.status !== "running" ||
      discovery.port === null ||
      !discovery.instance_id ||
      discovery.instance_id.length > 128
    )
      return false;
    const base = `http://${discovery.host}:${discovery.port}`;
    const health = await client.get(`${base}/health`, { timeout: timeoutMs, signal });
    const identity =
      health.status === 200
        ? parseJsonResponse(health.headers["content-type"], health.data)
        : null;
    if (
      !isRecord(identity) ||
      identity.status !== "ok" ||
      identity.service !== "one-memory-recall-broker" ||
      identity.instance_id !== discovery.instance_id
    )
      return false;
    const credential = await readHostCredentialFile(credentialFile);
    if (!CREDENTIAL_PATTERN.test(credential)) return false;
    const current = await readDiscovery(discoveryPath).catch(() => null);
    if (
      signal.aborted ||
      !current ||
      current.status !== "running" ||
      current.host !== discovery.host ||
      current.port !== discovery.port ||
      current.instance_id !== discovery.instance_id
    )
      return false;
    const response = await client.post(`${base}/source-changed`, notification, {
      timeout: timeoutMs,
      signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${credential}`,
      },
    });
    if (response.status !== 200) return false;
    const body = parseJsonResponse(response.headers["content-type"], response.data);
    return isRecord(body) && body.accepted === true;
  } catch {
    // Any broker/credential failure (unreadable credential, refused socket,
    // revoked grant) falls back to the authenticated Core notify path.
    return false;
  }
}

/** Lightweight Stop/turn-end sync-notify client across supported hosts. */
export async function runSyncNotify(
  input: string,
  environment: NodeJS.ProcessEnv = process.env,
  source = "antigravity",
  options: { home?: string; timeoutMs?: number } = {},
): Promise<SyncNotifyResult> {
  if (!SYNC_NOTIFY_HOSTS.has(source)) {
    return {
      stdout: source === "antigravity" ? EMPTY_RESPONSE : "",
      outcome: "skipped",
    };
  }
  const emptyOut = source === "antigravity" ? EMPTY_RESPONSE : "";
  if (Buffer.byteLength(input) > MAX_INPUT_BYTES) {
    return { stdout: emptyOut, outcome: "skipped" };
  }
  let payload: Record<string, unknown>;
  try {
    const trimmed = input.trim();
    const parsed: unknown = trimmed === "" && source !== "antigravity" ? {} : JSON.parse(input);
    if (!isRecord(parsed)) {
      return { stdout: emptyOut, outcome: "skipped" };
    }
    payload = parsed;
  } catch {
    return { stdout: emptyOut, outcome: "skipped" };
  }
  // Cursor also runs Claude Code hook files (payload carries `cursor_version`).
  if (source !== "cursor" && "cursor_version" in payload) {
    return { stdout: emptyOut, outcome: "skipped" };
  }
  const workspaceRoots = Array.isArray(payload.workspace_roots)
    ? payload.workspace_roots
    : [];
  const workspacePaths = Array.isArray(payload.workspacePaths)
    ? payload.workspacePaths
    : [];
  let processCwd: string | undefined;
  try {
    processCwd = process.cwd();
  } catch {
    processCwd = undefined;
  }
  if (
    isAnyPathExcluded(
      [
        payload.cwd,
        payload.directory,
        payload.workspacePath,
        payload.workspace_path,
        payload.workspace,
        ...workspaceRoots,
        ...workspacePaths,
        processCwd,
      ],
      { environment, home: options.home },
    )
  ) {
    return { stdout: emptyOut, outcome: "skipped" };
  }

  let notification: SourceChangeNotification;
  if (source === "antigravity") {
    if (payload.fullyIdle !== true) {
      return { stdout: EMPTY_RESPONSE, outcome: "skipped" };
    }
    const rawConversationId =
      typeof payload.conversationId === "string"
        ? payload.conversationId.trim()
        : "";
    if (!rawConversationId) {
      return { stdout: EMPTY_RESPONSE, outcome: "skipped" };
    }
    // The turn is over: forget its recall dedupe key so the next turn (even
    // with the exact same prompt) queries memory again; tool loops inside one
    // turn stay deduped because they never reach a fully idle Stop.
    const dedupeDir = resolveDedupeDataDir(undefined, environment);
    if (dedupeDir !== null) {
      await clearAutoRecallDedupe(dedupeDir, rawConversationId);
    }
    const executionNum =
      typeof payload.executionNum === "number" &&
      Number.isFinite(payload.executionNum)
        ? payload.executionNum
        : 0;
    const transcriptPath =
      typeof payload.transcriptPath === "string" ? payload.transcriptPath : "";
    const lastUserInput =
      typeof payload.lastUserInput === "string"
        ? payload.lastUserInput
        : undefined;
    notification = {
      version: 1,
      event_id: buildAntigravityStopEventId(
        rawConversationId,
        executionNum,
        transcriptPath,
        lastUserInput,
      ),
      session_id: normalizeSessionId(rawConversationId, "ag"),
      event_kind: "source-changed",
    };
  } else {
    if (payload.stop_hook_active === true) {
      return { stdout: EMPTY_RESPONSE, outcome: "skipped" };
    }
    const rawSession =
      firstString(
        payload.session_id,
        payload.sessionId,
        payload.conversation_id,
        payload.conversationId,
      ) || source;
    const transcriptPath = firstString(
      payload.transcript_path,
      payload.transcriptPath,
    );
    const turnHint = firstString(
      payload.turn_id,
      payload.prompt_id,
      payload.event_id,
      payload.correlation_id,
    );
    notification = {
      version: 1,
      event_id: buildGenericStopEventId(
        source,
        rawSession,
        transcriptPath,
        turnHint || undefined,
      ),
      session_id: normalizeSessionId(rawSession, source),
      event_kind: "source-changed",
    };
  }

  const home = options.home ?? os.homedir();
  const dataDir = resolveDefaultDataDir(environment, home);
  const credentialFile = environment.ONE_MEMORY_HOST_CREDENTIAL_FILE?.trim();
  const discoveryPath =
    environment.ONE_MEMORY_BROKER_DISCOVERY?.trim() ||
    path.join(dataDir, "integrations", "cursor-broker.json");

  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref();

  const client = axios.create({
    proxy: false, maxRedirects: 0, maxContentLength: 8192, maxBodyLength: 4096,
    responseType: "text", transformResponse: [(value: unknown) => value], validateStatus: () => true,
  });

  try {
    if (
      credentialFile &&
      (await notifyBroker(
        client,
        discoveryPath,
        credentialFile,
        notification,
        timeoutMs,
        controller.signal,
      ))
    ) {
      return { stdout: EMPTY_RESPONSE, outcome: "notified" };
    }
    if (
      !controller.signal.aborted &&
      (await notifyCoreDirect(client, source, dataDir, timeoutMs, controller.signal))
    ) {
      return { stdout: EMPTY_RESPONSE, outcome: "notified" };
    }
    return {
      stdout: EMPTY_RESPONSE,
      outcome: timedOut ? "timeout" : "unavailable",
    };
  } catch {
    return {
      stdout: EMPTY_RESPONSE,
      outcome: timedOut ? "timeout" : "unavailable",
    };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function runSyncNotifyProcess(
  source = "antigravity",
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const isAntigravity = source === "antigravity";
  const startedAt = Date.now() - process.uptime() * 1000;
  let wroteStdout = false;
  const writeEmpty = async (): Promise<void> => {
    if (wroteStdout || !isAntigravity) return;
    wroteStdout = true;
    process.stdout.on("error", () => {});
    await new Promise<void>((resolve) =>
      process.stdout.write(EMPTY_RESPONSE, () => resolve()),
    );
  };
  const forceExit = setTimeout(
    () => {
      if (!wroteStdout && isAntigravity) {
        wroteStdout = true;
        try {
          writeSync(1, EMPTY_RESPONSE);
        } catch {
          // Ignore broken stdout pipes on timeout exit.
        }
      }
      process.exit(0);
    },
    Math.max(0, startedAt + PROCESS_BUDGET_MS - Date.now()),
  );

  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of process.stdin) {
      const buffer = Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_INPUT_BYTES) {
        await writeEmpty();
        return;
      }
      chunks.push(buffer);
    }
    const input = Buffer.concat(chunks).toString("utf8");
    await runSyncNotify(input, environment, source);
    await writeEmpty();
  } catch {
    await writeEmpty().catch(() => {});
  } finally {
    clearTimeout(forceExit);
    process.exit(0);
  }
}
