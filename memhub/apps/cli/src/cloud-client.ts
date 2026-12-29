/**
 * 云端 API 的最小 HTTP 客户端。
 *
 * 只用 Node 24 内置 fetch，不引入 axios 或 undici —— CLI 是 Bootstrap 包，依赖越少越好
 * （见 docs/INSTALLATION.md：npm install 只装 Bootstrap CLI）。
 * 代理支持依赖 Node 24 内置 `NODE_USE_ENV_PROXY=1`（打包后的 `bin/memcloud` 与
 * `bin/memcloud.cmd` 已默认开启），自动识别 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`。
 */
import { mapTokenResponse, type CloudClient, type DeviceCode } from "./cloud-login.js";

export class CloudHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CloudHttpError";
  }
}

export interface CloudClientOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export const DEFAULT_MAX_FETCH_RESPONSE_BYTES = 1 * 1024 * 1024;

function assertSafeFetchRequestUrl(
  rawUrl: string,
  allowLoopbackHttp: boolean,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("cloud_url_invalid");
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
    throw new Error("cloud_url_invalid");
  }
  if (parsed.protocol === "https:") return parsed;
  if (
    parsed.protocol === "http:" &&
    allowLoopbackHttp &&
    isLoopbackHostname(parsed.hostname)
  ) {
    return parsed;
  }
  throw new Error("cloud_url_insecure");
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const rawLength = response.headers.get("content-length")?.trim();
  if (rawLength && /^\d+$/.test(rawLength)) {
    const declared = Number(rawLength);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("response_too_large");
    }
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error("response_too_large");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, totalBytes).toString("utf8");
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new Error("response_too_large");
  }
  return new TextDecoder("utf-8").decode(buffer);
}

export function createFetchHttpRequest(
  fetchImpl: typeof fetch = fetch,
  options: {
    allowLoopbackHttp?: boolean;
    maxResponseBytes?: number;
  } = {},
): (request: {
  method: "GET" | "PUT";
  url: string;
  headers: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
}) => Promise<{
  status: number;
  headers: Record<string, string | undefined>;
  data: unknown;
}> {
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  const maxResponseBytes =
    options.maxResponseBytes ?? DEFAULT_MAX_FETCH_RESPONSE_BYTES;
  return async (request) => {
    const safeUrl = assertSafeFetchRequestUrl(request.url, allowLoopbackHttp);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeoutMs);
    try {
      const response = await fetchImpl(safeUrl.href, {
        method: request.method,
        headers: request.headers,
        ...(request.body === undefined
          ? {}
          : { body: JSON.stringify(request.body) }),
        redirect: "error",
        signal: controller.signal,
      });
      const headers: Record<string, string | undefined> = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      let data: unknown = null;
      if (response.status !== 204) {
        const text = await readBoundedResponseText(response, maxResponseBytes);
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = text;
          }
        }
      }
      return { status: response.status, headers, data };
    } finally {
      clearTimeout(timer);
    }
  };
}

export function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`云端地址必须是 http(s) URL：${baseUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`云端地址必须是 http(s) URL：${baseUrl}`);
  }
  if (parsed.protocol === "http:" && !isLoopbackHostname(parsed.hostname)) {
    throw new Error(`云端地址在非回环主机上必须使用 https：${baseUrl}`);
  }
  return trimmed;
}

export type DeviceProbeResult =
  | { status: "valid"; deviceId?: string; userId?: string }
  | { status: "unauthorized" }
  | { status: "unavailable"; httpStatus?: number };

export async function probeDeviceMe(options: {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<DeviceProbeResult> {
  const base = normalizeBaseUrl(options.baseUrl);
  const doFetch = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5_000);
  try {
    const response = await doFetch(`${base}/api/v1/device/me`, {
      method: "GET",
      headers: { authorization: `Bearer ${options.token}` },
      redirect: "error",
      signal: controller.signal,
    });
    if (response.status === 401) {
      return { status: "unauthorized" };
    }
    if (response.ok) {
      const body = (await response.json().catch(() => null)) as {
        device_id?: unknown;
        user_id?: unknown;
        revoked?: unknown;
      } | null;
      if (body?.revoked === true) {
        return { status: "unauthorized" };
      }
      return {
        status: "valid",
        deviceId: typeof body?.device_id === "string" ? body.device_id : undefined,
        userId: typeof body?.user_id === "string" ? body.user_id : undefined,
      };
    }
    return { status: "unavailable", httpStatus: response.status };
  } catch {
    return { status: "unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

export async function revokeDeviceToken(options: {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<boolean> {
  const base = normalizeBaseUrl(options.baseUrl);
  const doFetch = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5_000);
  try {
    const response = await doFetch(`${base}/api/v1/device/logout`, {
      method: "POST",
      headers: { authorization: `Bearer ${options.token}` },
      redirect: "error",
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function probeCloudProcessing(options: {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ blocked?: string | null } | null> {
  const base = normalizeBaseUrl(options.baseUrl);
  const doFetch = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5_000);
  try {
    const response = await doFetch(`${base}/api/v1/processing`, {
      method: "GET",
      headers: { authorization: `Bearer ${options.token}` },
      redirect: "error",
      signal: controller.signal,
    });
    if (response.ok) {
      const body = (await response.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (body && typeof body === "object" && "blocked" in body) {
        return {
          blocked: typeof body.blocked === "string" ? body.blocked : null,
        };
      }
      return null;
    }
    if (response.status === 403) {
      const body = (await response.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (body?.detail === "model_not_configured") {
        return { blocked: "model_not_configured" };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface DeviceEntitlements {
  plan: {
    id: string | null;
    name: string;
    name_en: string;
    is_default_free: boolean;
  };
  client_limit: number | null;
  active_clients: string[];
  other_device_clients: string[];
  device_hosts: string[];
  detected_hosts: string[];
  daily_quota: number | null;
  daily_writes_used: number;
  monthly_quota: number | null;
  monthly_writes_used: number;
  history_quota: number | null;
  history_writes_used: number;
  memory_limit: number | null;
  hosted_token_usage: {
    limit: number | null;
    used: number;
    remaining: number | null;
  } | null;
  service_blocked: string | null;
}

export async function fetchDeviceEntitlements(options: {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<DeviceEntitlements | null> {
  const base = normalizeBaseUrl(options.baseUrl);
  const doFetch = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5_000);
  try {
    const response = await doFetch(`${base}/api/v1/device/entitlements`, {
      method: "GET",
      headers: { authorization: `Bearer ${options.token}` },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok || response.status === 204) {
      return null;
    }
    const body = (await response.json().catch(() => null)) as Partial<DeviceEntitlements> | null;
    if (!body || typeof body !== "object" || !Array.isArray(body.active_clients)) {
      return null;
    }
    return {
      plan: {
        id: typeof body.plan?.id === "string" ? body.plan.id : null,
        name: typeof body.plan?.name === "string" ? body.plan.name : "",
        name_en: typeof body.plan?.name_en === "string" ? body.plan.name_en : "",
        is_default_free: Boolean(body.plan?.is_default_free),
      },
      client_limit: typeof body.client_limit === "number" ? body.client_limit : null,
      active_clients: body.active_clients.filter((item): item is string => typeof item === "string"),
      other_device_clients: Array.isArray(body.other_device_clients)
        ? body.other_device_clients.filter((item): item is string => typeof item === "string")
        : [],
      device_hosts: Array.isArray(body.device_hosts)
        ? body.device_hosts.filter((item): item is string => typeof item === "string")
        : [],
      detected_hosts: Array.isArray(body.detected_hosts)
        ? body.detected_hosts.filter((item): item is string => typeof item === "string")
        : [],
      daily_quota: typeof body.daily_quota === "number" ? body.daily_quota : null,
      daily_writes_used: typeof body.daily_writes_used === "number" ? body.daily_writes_used : 0,
      monthly_quota: typeof body.monthly_quota === "number" ? body.monthly_quota : null,
      monthly_writes_used: typeof body.monthly_writes_used === "number" ? body.monthly_writes_used : 0,
      history_quota: typeof body.history_quota === "number" ? body.history_quota : null,
      history_writes_used: typeof body.history_writes_used === "number" ? body.history_writes_used : 0,
      memory_limit: typeof body.memory_limit === "number" ? body.memory_limit : null,
      hosted_token_usage:
        body.hosted_token_usage && typeof body.hosted_token_usage === "object"
          ? {
              limit:
                typeof body.hosted_token_usage.limit === "number"
                  ? body.hosted_token_usage.limit
                  : null,
              used:
                typeof body.hosted_token_usage.used === "number"
                  ? body.hosted_token_usage.used
                  : 0,
              remaining:
                typeof body.hosted_token_usage.remaining === "number"
                  ? body.hosted_token_usage.remaining
                  : null,
            }
          : null,
      service_blocked: typeof body.service_blocked === "string" ? body.service_blocked : null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function createCloudClient(options: CloudClientOptions): CloudClient {
  const base = normalizeBaseUrl(options.baseUrl);
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  async function call(path: string, body: unknown): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await doFetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async requestDeviceCode(input): Promise<DeviceCode> {
      const response = await call("/api/v1/device/code", input);
      if (!response.ok) {
        throw new CloudHttpError(
          response.status,
          `申请设备码失败（HTTP ${response.status}）`,
        );
      }
      const body = (await response.json()) as Partial<DeviceCode>;
      for (const field of ["device_code", "user_code", "verification_uri"] as const) {
        if (typeof body[field] !== "string" || body[field] === "") {
          throw new CloudHttpError(response.status, `服务端缺少字段 ${field}`);
        }
      }
      return {
        device_code: body.device_code as string,
        user_code: body.user_code as string,
        verification_uri: body.verification_uri as string,
        expires_in: typeof body.expires_in === "number" ? body.expires_in : 600,
        interval: typeof body.interval === "number" ? body.interval : 3,
      };
    },

    async pollDeviceToken(deviceCode) {
      const response = await call("/api/v1/device/token", { device_code: deviceCode });
      // 428/403/410 都是"还没成功"，不是错误，交给 mapTokenResponse 判定
      const body = response.ok || response.status === 428 || response.status === 403
        || response.status === 410
        ? await response.json().catch(() => ({}))
        : {};
      return mapTokenResponse(response.status, body);
    },
  };
}
