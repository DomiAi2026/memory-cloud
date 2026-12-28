import { randomUUID } from "node:crypto";
import {
  isMemoryAddRequestId,
  isMemoryAddText,
  MEMORY_ADD_TEXT_MAX,
} from "./broker-client.js";
import { cloudPolicyMessage } from "./cloud-policy.js";
import { CLOUD_BASE_URL_KEY, normalizeCloudBaseUrl } from "./cloud-target.js";
import {
  type CloudTokenSource,
  cloudTokenSource,
} from "./cloud-token-source.js";
import {
  MEMORY_USAGE_INSTRUCTIONS,
  recallToolDefinition,
  writeToolDefinition,
} from "./mcp-cloud-tools.js";
import { MCP_SERVER_VERSION } from "./mcp-version.js";
import { isAnyPathExcluded } from "./path-exclusions.js";
import { sanitizeCurrentProject } from "./recall-query.js";

class CloudCallError extends Error {}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const DEFAULT_CLOUD_TIMEOUT_MS = 30_000;

// Uses Node 24's built-in fetch() with zero extra proxy dependencies (no undici
// dep in package.json). HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY are honored
// when NODE_USE_ENV_PROXY=1 is active (set by default in bin/memcloud and
// bin/memcloud.cmd).

function resolveCloudTimeoutMs(env?: NodeJS.ProcessEnv): number {
  const raw = env?.MEMCLOUD_TIMEOUT_MS || env?.MEMCLOUD_CLIENT_TIMEOUT_MS;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_CLOUD_TIMEOUT_MS;
}

interface CloudRecallHit {
  source?: string;
  created_at?: string;
  category?: string;
  updated_at?: string;
  id: string;
  content: string;
  score: number | null;
  host: string;
}

export interface CloudMcpSessionOptions {
  baseUrl: string;
  tokenSource?: CloudTokenSource;
  environment?: NodeJS.ProcessEnv;
  workspacePath?: string;
}

export class CloudMcpSession {
  readonly #baseUrl: string;
  readonly #tokenSource: CloudTokenSource;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #workspacePath: string | undefined;

  constructor(options: CloudMcpSessionOptions) {
    this.#baseUrl = normalizeCloudBaseUrl(options.baseUrl);
    this.#tokenSource = options.tokenSource ?? cloudTokenSource;
    this.#environment = {
      ...(options.environment ?? process.env),
      [CLOUD_BASE_URL_KEY]: this.#baseUrl,
    };
    this.#workspacePath = options.workspacePath;
  }

  async handle(request: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (request.method.startsWith("notifications/")) return null;
    const id = request.id ?? null;

    if (request.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: protocolVersion(request.params),
          capabilities: { tools: {} },
          serverInfo: { name: "memory-cloud", version: MCP_SERVER_VERSION },
          instructions: MEMORY_USAGE_INSTRUCTIONS,
        },
      };
    }
    if (request.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (request.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: [recallToolDefinition(), writeToolDefinition()] },
      };
    }
    if (request.method === "tools/call") {
      return this.callTool(id, request.params);
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${request.method}` },
    };
  }

  private async callTool(
    id: string | number | null,
    params: unknown,
  ): Promise<JsonRpcResponse> {
    const parsed = parseToolCall(params);
    if (!parsed.ok) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: parsed.message },
      };
    }

    const token = this.#tokenSource.read(this.#environment);
    if (token === null) {
      return toolError(
        id,
        "Memory Cloud: not logged in — run memcloud login or set MEMCLOUD_DEVICE_TOKEN",
      );
    }

    try {
      if (parsed.tool === "om_recall") {
        return toolSuccess(id, await this.recall(parsed.request, token));
      }
      if (parsed.tool === "om_write") {
        const requestId = parsed.request.request_id ?? randomUUID();
        const receipt = await this.write(
          { request_id: requestId, text: parsed.request.text },
          token,
        );
        return toolSuccess(id, { request_id: requestId, ...receipt });
      }
      return toolError(id, "Unknown tool");
    } catch (error) {
      return toolError(
        id,
        error instanceof CloudCallError
          ? error.message
          : "Memory Cloud: request failed (network error or blocked redirect)",
      );
    }
  }

  private async recall(
    request: { query: string; limit?: number },
    token: string,
  ): Promise<{ hits: CloudRecallHit[] }> {
    const host = this.#environment.ONE_MEMORY_HOST_ID?.trim() || "";
    const timeoutMs = resolveCloudTimeoutMs(this.#environment);
    const currentProject =
      this.#workspacePath &&
      !isAnyPathExcluded([this.#workspacePath], { environment: this.#environment })
        ? sanitizeCurrentProject(this.#workspacePath)
        : null;
    const response = await fetch(`${this.#baseUrl}/api/v1/recall`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "x-memory-trigger": "mcp",
        "x-memory-client-timeout-ms": String(timeoutMs),
        ...(host ? { "x-memory-host": host } : {}),
      },
      body: JSON.stringify({
        query: request.query,
        limit: request.limit ?? 10,
        ...(host ? { host } : {}),
        ...(currentProject ? { current_project: currentProject } : {}),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status === 401) {
      throw new CloudCallError(
        "Memory Cloud: session expired — run memcloud login to refresh",
      );
    }
    if (response.status === 403 || response.status === 409) {
      throw new CloudCallError(await cloudPolicyMessage(response));
    }
    if (!response.ok) {
      throw new CloudCallError(
        `Memory Cloud recall failed: HTTP ${response.status}`,
      );
    }

    const body = (await response.json()) as unknown;
    const parsed = readCloudResponse(body);
    if (parsed === null) {
      throw new CloudCallError(
        "Memory Cloud recall: unexpected response shape from server",
      );
    }
    return { hits: parsed.hits };
  }

  private async write(
    request: { request_id: string; text: string },
    token: string,
  ): Promise<Record<string, unknown>> {
    const host = this.#environment.ONE_MEMORY_HOST_ID?.trim() || "claude-code";
    const response = await fetch(`${this.#baseUrl}/api/v1/capture`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "idempotency-key": request.request_id,
        prefer: "wait",
        "x-memory-priority": "live",
      },
      body: JSON.stringify({
        host,
        session_id: `mcp-direct:${request.request_id}`,
        mode: "direct_memory",
        messages: [{ role: "user", content: request.text }],
      }),
      redirect: "error",
      signal: AbortSignal.timeout(resolveCloudTimeoutMs(this.#environment)),
    });

    if (response.status === 401) {
      throw new CloudCallError(
        "Memory Cloud: session expired — run memcloud login to refresh",
      );
    }
    if (response.status === 403 || response.status === 409) {
      throw new CloudCallError(await cloudPolicyMessage(response));
    }
    if (!response.ok) {
      throw new CloudCallError(
        `Memory Cloud write failed: HTTP ${response.status}`,
      );
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new CloudCallError(
        "Memory Cloud write failed: server returned no JSON receipt",
      );
    }
    const state =
      body && typeof body === "object"
        ? (body as { state?: unknown }).state
        : undefined;
    const confirmed =
      Boolean(body) &&
      typeof body === "object" &&
      state !== "failed" &&
      ((body as { success?: unknown }).success === true ||
        (body as { accepted?: unknown }).accepted === true);
    if (!confirmed) {
      throw new CloudCallError(
        state === "failed"
          ? "Memory Cloud write failed on server"
          : "Memory Cloud write failed: server did not confirm success",
      );
    }
    return body as Record<string, unknown>;
  }
}

function toolSuccess(
  id: string | number | null,
  payload: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
    },
  };
}

function toolError(
  id: string | number | null,
  message: string,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      isError: true,
      content: [{ type: "text", text: message }],
    },
  };
}

function readCloudResponse(value: unknown): { hits: CloudRecallHit[] } | null {
  if (!value || typeof value !== "object") return null;
  const record = value as { results?: unknown };
  if (!Array.isArray(record.results)) return null;
  const hits: CloudRecallHit[] = [];
  for (const item of record.results) {
    if (!item || typeof item !== "object") return null;
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.content !== "string") return null;
    hits.push({
      id: typeof candidate.id === "string" ? candidate.id : "",
      content: candidate.content,
      score: typeof candidate.score === "number" ? candidate.score : null,
      host: typeof candidate.host === "string" ? candidate.host : "",
      ...(typeof candidate.category === "string" &&
      candidate.category.trim() !== ""
        ? { category: candidate.category.trim() }
        : {}),
      ...(typeof candidate.updated_at === "string"
        ? { updated_at: candidate.updated_at }
        : {}),
      ...(typeof candidate.source === "string"
        ? { source: candidate.source }
        : {}),
      ...(typeof candidate.created_at === "string"
        ? { created_at: candidate.created_at }
        : {}),
    });
  }
  return { hits };
}

function protocolVersion(params: unknown): string {
  if (params && typeof params === "object" && "protocolVersion" in params) {
    const version = (params as { protocolVersion?: unknown }).protocolVersion;
    if (typeof version === "string") return version;
  }
  return "2025-03-26";
}

const LISTED_TOOL_ALIASES: Record<string, string> = {
  MemoryCloud_recall: "om_recall",
  memhub_recall: "om_recall",
  om_recall: "om_recall",
  MemoryCloud_write: "om_write",
  memhub_write: "om_write",
  om_write: "om_write",
};

function canonicalListedTool(name: unknown): string | undefined {
  return typeof name === "string" ? LISTED_TOOL_ALIASES[name] : undefined;
}

function parseToolCall(params: unknown):
  | {
      ok: true;
      tool: "om_recall";
      request: { query: string; limit?: number };
    }
  | {
      ok: true;
      tool: "om_write";
      request: { text: string; request_id?: string };
    }
  | { ok: false; message: string } {
  if (!params || typeof params !== "object") {
    return { ok: false, message: "tools/call params must be an object" };
  }
  const call = params as { name?: unknown; arguments?: unknown };
  const toolName = canonicalListedTool(call.name);
  if (toolName === "om_write") return parseWriteArgs(call.arguments);
  if (toolName === "om_recall") return parseRecallArgs(call.arguments);
  return { ok: false, message: `Unknown tool: ${String(call.name)}` };
}

function parseWriteArgs(args: unknown):
  | {
      ok: true;
      tool: "om_write";
      request: { text: string; request_id?: string };
    }
  | { ok: false; message: string } {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return {
      ok: false,
      message: "MemoryCloud_write arguments must be an object",
    };
  }
  const input = args as Record<string, unknown>;
  if (
    Object.keys(input).some((key) => key !== "text" && key !== "request_id")
  ) {
    return {
      ok: false,
      message: "MemoryCloud_write accepts only text and request_id",
    };
  }
  if (!isMemoryAddText(input.text)) {
    return {
      ok: false,
      message: `text must contain 1 to ${MEMORY_ADD_TEXT_MAX} characters and not be blank`,
    };
  }
  if (
    input.request_id !== undefined &&
    !isMemoryAddRequestId(input.request_id)
  ) {
    return { ok: false, message: "request_id must be a UUID" };
  }
  return {
    ok: true,
    tool: "om_write",
    request:
      input.request_id === undefined
        ? { text: input.text as string }
        : {
            text: input.text as string,
            request_id: input.request_id as string,
          },
  };
}

function parseRecallArgs(args: unknown):
  | {
      ok: true;
      tool: "om_recall";
      request: { query: string; limit?: number };
    }
  | { ok: false; message: string } {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, message: "om_recall arguments must be an object" };
  }
  const input = args as Record<string, unknown>;
  const allowed = new Set([
    "query",
    "scope",
    "limit",
    "character_budget",
    "timeout_ms",
  ]);
  if (Object.keys(input).some((key) => !allowed.has(key))) {
    return { ok: false, message: "om_recall contains unknown arguments" };
  }
  if (
    typeof input.query !== "string" ||
    input.query.length < 1 ||
    input.query.length > 2_000
  ) {
    return { ok: false, message: "query must contain 1 to 2000 characters" };
  }
  if (
    input.limit !== undefined &&
    (!Number.isInteger(input.limit) ||
      (input.limit as number) < 1 ||
      (input.limit as number) > 20)
  ) {
    return { ok: false, message: "limit must be an integer from 1 to 20" };
  }
  return {
    ok: true,
    tool: "om_recall",
    request: {
      query: input.query,
      ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
    },
  };
}
