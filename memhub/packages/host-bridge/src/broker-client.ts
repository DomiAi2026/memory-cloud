import type { BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import type {
  ContextSearchRequest,
  MemoryAddReceipt,
  RecallReceipt,
  RecallRequest,
  SdkContextSearchResponse,
} from "@one-memory/contracts";
import axios from "axios";
import {
  HOST_CONTEXT_TIMEOUT_MS,
  isContextResponseForRequest,
  isContextSearchRequest,
} from "./context-protocol.js";
import { readDiscovery } from "./discovery.js";
import {
  assertPrivateNode,
  assertPrivateNodeBigInt,
  isPrivatePosixStat,
  POSIX_READ_FLAGS,
} from "./private-fs.js";

export type HostCredentialProvider = () => string | Promise<string>;

export interface BrokerClientOptions {
  /** Trusted transport integration only; never populated from tool arguments. */
  credentialProvider?: HostCredentialProvider;
  signal?: AbortSignal;
}

export interface CallEventDeliveryRequest {
  request_id: string;
  delivery: "delivered" | "not_delivered";
  host_session_id: string;
  injection_elapsed_ms: number;
}

export interface CallEventDeliveryResponse {
  delivery: "delivered" | "not_delivered";
  adoption: "unknown";
}

export interface DiagnosticTraceResponse {
  schema_version: 1;
  state: "disabled" | "not_found" | "ok";
  events: Array<Record<string, unknown>>;
}

export async function diagnosticTraceThroughBroker(
  discoveryPath: string,
  request: { request_id?: string; trace_id?: string },
  options?: BrokerClientOptions,
): Promise<DiagnosticTraceResponse> {
  return postThroughBroker(
    discoveryPath,
    "diagnostics/trace",
    request,
    5_000,
    options,
  );
}

export type BrokerClientErrorCode =
  | "host_credential_unavailable"
  | "host_authorization_required"
  | "host_tool_not_granted"
  | "host_scope_denied"
  | "context_upgrade_required"
  | "context_invalid_request"
  | "context_invalid_response"
  | "context_unavailable"
  | "context_cancelled"
  | "context_timeout"
  | "memory_add_conflict"
  | "memory_add_invalid"
  | "broker_request_failed"
  | "broker_unavailable";

const CLIENT_MESSAGES: Record<BrokerClientErrorCode, string> = {
  context_cancelled:
    "Memory Cloud context request was cancelled; no late context was released.",
  context_timeout:
    "Memory Cloud context request timed out; coverage is unknown.",
  context_upgrade_required:
    "Memory Cloud context API requires an updated runtime. Do not retry through legacy tools.",
  context_invalid_request: "Memory Cloud context request is invalid.",
  context_invalid_response:
    "Memory Cloud context response is invalid or incompatible.",
  context_unavailable:
    "Memory Cloud is running, but context search is temporarily unavailable.",
  memory_add_conflict:
    "Memory Cloud already holds a different memory under this request_id. Use a new request_id for new content.",
  memory_add_invalid: "Memory Cloud rejected this memory as invalid.",
  host_credential_unavailable:
    "Memory Cloud host credential is unavailable. Re-link this installation in Memory Cloud.",
  host_authorization_required:
    "Memory Cloud host authorization is required or has changed. Review this installation in Memory Cloud.",
  host_tool_not_granted:
    "Memory Cloud: this tool is not included in the current installation. The connection itself is up.",
  host_scope_denied:
    "Memory Cloud: this recall scope is not available to external tools. Use an explicitly approved scope.",
  // Two different failures used to share one message, and the shared one was
  // the alarming one: a request the broker answered was reported as Memory Cloud not
  // running, which sends someone to restart something that is already up.
  // `broker_unavailable` now means only what it says: nothing answered.
  broker_request_failed:
    "Memory Cloud is running, but this request failed. Check Memory Cloud for the reason.",
  broker_unavailable:
    "Memory Cloud is not running or its broker is unavailable",
};

export class BrokerClientError extends Error {
  readonly code: BrokerClientErrorCode;

  constructor(code: BrokerClientErrorCode) {
    super(CLIENT_MESSAGES[code]);
    this.name = "BrokerClientError";
    this.code = code;
  }
}

/** Installer-owned private file: raw omhg_v1_ token with an optional final LF/CRLF.
 * Dedicated immediate parent must be owner-only (POSIX 0700/0600 or Windows ACL);
 * no JSON, no automatic repair, no credential caching. Same OS-account adversaries
 * are outside this boundary. */
export async function readHostCredentialFile(
  targetPath: string,
): Promise<string> {
  try {
    if (
      typeof targetPath !== "string" ||
      !path.isAbsolute(targetPath) ||
      targetPath.includes("\0")
    ) {
      throw new BrokerClientError("host_credential_unavailable");
    }
    await assertPrivateNode(path.dirname(targetPath), {
      expectedType: "directory",
    });
    const pathInfo = await assertPrivateNodeBigInt(targetPath, {
      expectedType: "file",
    });
    const handle = await open(targetPath, POSIX_READ_FLAGS);
    try {
      const info = await handle.stat({ bigint: true });
      if (process.platform === "win32") {
        if (
          !info.isFile() ||
          info.nlink !== 1n ||
          info.dev !== pathInfo.dev ||
          info.ino !== pathInfo.ino
        ) {
          throw new BrokerClientError("host_credential_unavailable");
        }
      } else {
        checkPrivateCredentialNode(info, false);
      }
      if (info.size < 51n || info.size > 53n)
        throw new BrokerClientError("host_credential_unavailable");
      // Bounded even if a faulty writer grows the file after stat.
      const buffer = Buffer.alloc(54);
      let bytes = 0;
      while (bytes < buffer.length) {
        const result = await handle.read(
          buffer,
          bytes,
          buffer.length - bytes,
          bytes,
        );
        if (result.bytesRead === 0) break;
        bytes += result.bytesRead;
      }
      const raw = buffer.subarray(0, bytes).toString("utf8");
      const secret = raw.replace(/\r?\n$/, "");
      if (
        !isHostSecret(secret) ||
        (raw.length !== 51 && raw !== `${secret}\n` && raw !== `${secret}\r\n`)
      ) {
        throw new BrokerClientError("host_credential_unavailable");
      }
      return secret;
    } finally {
      await handle.close();
    }
  } catch {
    // Filesystem/parser/provider errors can contain paths and secret bytes.
    throw new BrokerClientError("host_credential_unavailable");
  }
}

function checkPrivateCredentialNode(
  info: BigIntStats,
  directory: boolean,
): void {
  if (
    !isPrivatePosixStat(info, {
      expectedType: directory ? "directory" : "file",
    })
  ) {
    throw new BrokerClientError("host_credential_unavailable");
  }
}

function isHostSecret(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 51 &&
    /^omhg_v1_[A-Za-z0-9_-]{43}$/.test(value)
  );
}

/** Which read tools this installation's grant allows.
 *
 * Null means the grant could not be read, and is not a denial: the grant is
 * enforced on every call, so an unreadable grant must leave the caller's list
 * as it was rather than empty it. Every failure returns null for that reason,
 * including a broker that is not there at all. */
export async function grantedToolsThroughBroker(
  discoveryPath: string,
  options: BrokerClientOptions = {},
): Promise<readonly string[] | null> {
  try {
    const headers = await abortable(credentialHeaders(options), options.signal);
    options.signal?.throwIfAborted();
    const { baseUrl, instanceId } = await abortable(
      brokerBase(discoveryPath),
      options.signal,
    );
    options.signal?.throwIfAborted();
    await assertBrokerIdentity(baseUrl, instanceId, options.signal);
    const response = await axios.get<{ allowed_tools?: unknown }>(
      `${baseUrl}/granted-tools`,
      {
        headers,
        timeout: 5_000,
        proxy: false,
        maxRedirects: 0,
        signal: options.signal,
      },
    );
    const allowed = response.data?.allowed_tools;
    if (!Array.isArray(allowed)) return null;
    return allowed.filter((tool): tool is string => typeof tool === "string");
  } catch {
    return null;
  }
}

/** Core caps a hand-added memory at 12,000 characters. */
export const MEMORY_ADD_TEXT_MAX = 12_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a host sends to write one hand-added memory. Scope is not a field:
 * the broker always files the memory as cross-app, as the app's 添加记忆 does. */
export interface MemoryAddBrokerRequest {
  request_id: string;
  text: string;
}

export function isMemoryAddRequestId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function isMemoryAddText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= MEMORY_ADD_TEXT_MAX &&
    value.trim() !== ""
  );
}

/** Exactly `{request_id, text}`; anything else is refused, not dropped. */
export function isMemoryAddBrokerRequest(
  value: unknown,
): value is MemoryAddBrokerRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  const keys = Object.keys(body);
  return (
    keys.length === 2 &&
    keys.includes("request_id") &&
    keys.includes("text") &&
    isMemoryAddRequestId(body.request_id) &&
    isMemoryAddText(body.text)
  );
}

/** Write one hand-added memory through the broker to Core's `POST /api/v2/memories`.
 *
 * The same entry the app's 添加记忆 uses. Reusing a request_id returns the
 * original addition rather than saving a second one. */
export async function memoryAddThroughBroker(
  discoveryPath: string,
  request: MemoryAddBrokerRequest,
  options?: BrokerClientOptions,
): Promise<MemoryAddReceipt> {
  return postThroughBroker(discoveryPath, "memories", request, 15_000, options);
}

async function brokerBase(
  discoveryPath: string,
): Promise<{ baseUrl: string; instanceId: string }> {
  const discovery = await readDiscovery(discoveryPath);
  if (discovery.status !== "running" || discovery.port === null) {
    throw new Error("Memory Cloud is not running");
  }
  return {
    baseUrl: `http://${discovery.host}:${discovery.port}`,
    instanceId: discovery.instance_id,
  };
}

async function assertBrokerIdentity(
  baseUrl: string,
  instanceId: string,
  signal?: AbortSignal,
): Promise<void> {
  const health = await axios.get<{
    status: string;
    service: string;
    instance_id: string;
  }>(`${baseUrl}/health`, {
    timeout: 1_000,
    proxy: false,
    maxRedirects: 0,
    signal,
  });
  if (
    health.data.status !== "ok" ||
    health.data.service !== "one-memory-recall-broker" ||
    health.data.instance_id !== instanceId
  ) {
    throw new Error("broker identity mismatch");
  }
}

export async function recallThroughBroker(
  discoveryPath: string,
  request: RecallRequest,
  options?: BrokerClientOptions,
): Promise<RecallReceipt> {
  return postThroughBroker(
    discoveryPath,
    "recall",
    { ...request, timeout_ms: request.timeout_ms ?? HOST_CONTEXT_TIMEOUT_MS },
    20_000,
    options,
  );
}

export async function contextThroughBroker(
  discoveryPath: string,
  asked: ContextSearchRequest,
  options?: BrokerClientOptions,
): Promise<SdkContextSearchResponse> {
  if (!isContextSearchRequest(asked))
    throw new BrokerClientError("context_invalid_request");
  const request = {
    ...asked,
    timeout_ms: asked.timeout_ms ?? HOST_CONTEXT_TIMEOUT_MS,
  };
  const deadline = AbortSignal.timeout(request.timeout_ms + 2000);
  const signal = options?.signal
    ? AbortSignal.any([options.signal, deadline])
    : deadline;
  try {
    signal.throwIfAborted();
    const response = await postThroughBroker<unknown>(
      discoveryPath,
      "context",
      request,
      request.timeout_ms + 2000,
      { ...options, signal },
    );
    signal.throwIfAborted();
    if (!isContextResponseForRequest(response, request))
      throw new BrokerClientError("context_invalid_response");
    return response;
  } catch (error) {
    if (signal.aborted)
      throw new BrokerClientError(
        options?.signal?.aborted ? "context_cancelled" : "context_timeout",
      );
    throw error;
  }
}

/** Report what the host process actually delivered, without claiming adoption. */
export async function reportCallEventDeliveryThroughBroker(
  discoveryPath: string,
  request: CallEventDeliveryRequest,
  options?: BrokerClientOptions,
): Promise<CallEventDeliveryResponse> {
  return postThroughBroker(
    discoveryPath,
    "call-events/delivery",
    request,
    5_000,
    options,
  );
}

async function credentialHeaders(
  options: BrokerClientOptions,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-One-Memory-Client": "cursor-mcp",
  };
  if (options.credentialProvider === undefined) return headers;
  try {
    const secret = await options.credentialProvider();
    if (!isHostSecret(secret))
      throw new BrokerClientError("host_credential_unavailable");
    headers.Authorization = `Bearer ${secret}`;
    return headers;
  } catch {
    throw new BrokerClientError("host_credential_unavailable");
  }
}

async function postThroughBroker<T>(
  discoveryPath: string,
  endpoint:
    | "recall"
    | "context"
    | "call-events/delivery"
    | "memories"
    | "diagnostics/trace",
  request: unknown,
  timeout: number,
  options: BrokerClientOptions = {},
): Promise<T> {
  const headers = await abortable(credentialHeaders(options), options.signal);
  try {
    options.signal?.throwIfAborted();
    const { baseUrl, instanceId } = await abortable(
      brokerBase(discoveryPath),
      options.signal,
    );
    options.signal?.throwIfAborted();
    await assertBrokerIdentity(baseUrl, instanceId, options.signal);
    options.signal?.throwIfAborted();
    const response = await axios.post<T>(`${baseUrl}/${endpoint}`, request, {
      headers,
      timeout,
      proxy: false,
      maxRedirects: 0,
      signal: options.signal,
      ...(endpoint === "context" ? { maxContentLength: 2 * 1024 * 1024 } : {}),
    });
    return response.data;
  } catch (error) {
    if (axios.isAxiosError(error)) {
      if (
        endpoint === "context" &&
        [404, 405, 501].includes(error.response?.status ?? 0)
      )
        throw new BrokerClientError("context_upgrade_required");
      if (endpoint === "context" && (error.response?.status ?? 0) >= 500)
        throw new BrokerClientError("context_unavailable");
      // A reused request_id with different content is a conflict, not an
      // outage: the caller must pick a new id for new content.
      if (endpoint === "memories" && error.response?.status === 409)
        throw new BrokerClientError("memory_add_conflict");
      if (
        endpoint === "memories" &&
        [400, 422].includes(error.response?.status ?? 0)
      )
        throw new BrokerClientError("memory_add_invalid");
      if (error.response?.status === 401)
        throw new BrokerClientError("host_authorization_required");
      if (error.response?.status === 403) {
        const code: unknown = error.response.data?.error;
        throw new BrokerClientError(
          code === "external_recall_scope_denied" ||
            code === "host_grant_scope_denied"
            ? "host_scope_denied"
            : code === "host_grant_tool_denied"
              ? "host_tool_not_granted"
              : "host_authorization_required",
        );
      }
      // Anything the broker actually answered means it is running, however
      // badly the request went. Only a failure to reach it says otherwise.
      if (error.response) throw new BrokerClientError("broker_request_failed");
    }
    // Axios errors include Authorization in config/request: never retain cause.
    throw new BrokerClientError("broker_unavailable");
  }
}

/** Late credential/discovery completion cannot dispatch after a cancelled wait. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
    if (signal.aborted) {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason);
    }
  });
}
