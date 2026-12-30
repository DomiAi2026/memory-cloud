/**
 * Cloud MCP session unit tests.
 *
 * Pattern follows recall-cli.cloud.test.ts: stub globalThis.fetch and inject
 * a token source. No real network calls, no real credential reads.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudMcpSession } from "./mcp-cloud-session.js";
import { MCP_SERVER_VERSION } from "./mcp-version.js";
import { cloudTokenSource, type CloudTokenSource } from "./recall-cli.js";

const BASE_URL = "https://memory.example.cn";
const OTHER_ORIGIN = "https://other-cloud.example.cn";
const TOKEN = ["test", "token", "do", "not", "print"].join("-");

const originalFetch = globalThis.fetch;

function makeSession(overrides?: {
  baseUrl?: string;
  token?: string | null;
  tokenSource?: CloudTokenSource;
  environment?: NodeJS.ProcessEnv;
}): CloudMcpSession {
  return new CloudMcpSession({
    baseUrl: overrides?.baseUrl ?? BASE_URL,
    tokenSource: overrides?.tokenSource ?? {
      read: () => (overrides?.token === undefined ? TOKEN : overrides.token),
    },
    environment: overrides?.environment ?? {},
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubFetch(
  respond: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const mock = vi.fn((url: string, init: RequestInit) =>
    Promise.resolve(respond(url, init)),
  );
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

beforeEach(() => {
  stubFetch(() => jsonResponse({ results: [] }));
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

// ─── initialize ──────────────────────────────────────────────────────────────

describe("initialize", () => {
  it("returns serverInfo and capabilities", async () => {
    const session = makeSession();
    const response = await session.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    expect(response?.result).toMatchObject({
      serverInfo: { name: "memory-cloud", version: MCP_SERVER_VERSION },
      capabilities: { tools: {} },
    });
    expect(MCP_SERVER_VERSION).not.toBe("0.0.0");
  });

  it("rejects non-https external baseUrl", () => {
    expect(
      () => new CloudMcpSession({ baseUrl: "http://evil.example.com" }),
    ).toThrow(/must use https/);
  });

  it("echoes back the protocol version", async () => {
    const session = makeSession();
    const response = await session.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    expect((response?.result as { protocolVersion: string }).protocolVersion).toBe(
      "2024-11-05",
    );
  });
});

// ─── tools/list ──────────────────────────────────────────────────────────────

describe("tools/list", () => {
  it("lists recall and write tools but NOT the diagnostic trace tool", async () => {
    const session = makeSession();
    const response = await session.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    const names = (
      (response?.result as { tools: Array<{ name: string }> }).tools
    ).map((t) => t.name);
    expect(names).toContain("MemoryCloud_recall");
    expect(names).toContain("MemoryCloud_write");
    expect(names).not.toContain("MemoryCloud_diagnostic_trace");
  });

  it("lists exactly two tools", async () => {
    const session = makeSession();
    const response = await session.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    expect(
      (response?.result as { tools: unknown[] }).tools,
    ).toHaveLength(2);
  });
});

// ─── tools/call recall ───────────────────────────────────────────────────────

describe("tools/call MemoryCloud_recall", () => {
  it.each([403, 409])("explains business policy errors without discarding login on %s", async (status) => {
    stubFetch(() => jsonResponse({ detail: "service_expired" }, status));
    const response = await makeSession().handle({ jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "MemoryCloud_recall", arguments: { query: "fixture" } } });
    const result = response?.result as { isError: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("服务已到期");
    expect(result.content[0]?.text).not.toContain("memcloud login");
  });

  it("never echoes an untrusted policy message into a client transcript", async () => {
    stubFetch(() => jsonResponse({ detail: "fixture-upstream-secret" }, 403));
    const response = await makeSession().handle({ jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "MemoryCloud_recall", arguments: { query: "fixture" } } });
    expect(JSON.stringify(response)).not.toContain("fixture-upstream-secret");
  });
  it("calls POST /api/v1/recall with query and default limit", async () => {
    const fetchMock = stubFetch(() =>
      jsonResponse({
        results: [{ id: "m1", content: "test memory", score: 0.9, host: "cursor" }],
      }),
    );
    const session = makeSession();

    await session.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "MemoryCloud_recall", arguments: { query: "代码风格" } },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/api/v1/recall`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      query: "代码风格",
      limit: 10,
    });
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers["x-memory-trigger"]).toBe("mcp");
    expect(headers["x-memory-host"]).toBeUndefined();
    // A redirect would re-send the bearer token to whatever origin the server
    // names; the request must refuse it rather than follow.
    expect(init.redirect).toBe("error");
  });

  it("forwards host header and body when ONE_MEMORY_HOST_ID is set", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ results: [] }));
    const session = makeSession({
      environment: { ONE_MEMORY_HOST_ID: "cursor" },
    });

    await session.handle({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "MemoryCloud_recall", arguments: { query: "test" } },
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["x-memory-trigger"]).toBe("mcp");
    expect(headers["x-memory-host"]).toBe("cursor");
    expect(JSON.parse(String(init.body))).toEqual({
      query: "test",
      limit: 10,
      host: "cursor",
    });
  });

  it("sends the limit when provided", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ results: [] }));
    const session = makeSession();

    await session.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "MemoryCloud_recall",
        arguments: { query: "test", limit: 5 },
      },
    });

    const body = JSON.parse(
      String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body),
    );
    expect(body.limit).toBe(5);
  });

  it("returns an error result on 401 without throwing", async () => {
    stubFetch(() => jsonResponse({ detail: "unauthorized" }, 401));
    const session = makeSession();

    const response = await session.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "MemoryCloud_recall", arguments: { query: "test" } },
    });

    expect((response?.result as { isError: boolean }).isError).toBe(true);
    const text = (
      response?.result as { content: Array<{ text: string }> }
    ).content[0].text;
    expect(text).toContain("session expired");
  });

  it("returns an error result on 5xx without throwing", async () => {
    stubFetch(() => jsonResponse({ detail: "server error" }, 503));
    const session = makeSession();

    const response = await session.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "MemoryCloud_recall", arguments: { query: "test" } },
    });

    expect((response?.result as { isError: boolean }).isError).toBe(true);
  });

  it("returns an error result when not logged in", async () => {
    const session = makeSession({ token: null });

    const response = await session.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "MemoryCloud_recall", arguments: { query: "test" } },
    });

    expect((response?.result as { isError: boolean }).isError).toBe(true);
    const text = (
      response?.result as { content: Array<{ text: string }> }
    ).content[0].text;
    expect(text).toContain("not logged in");
  });

  it("returns -32602 for missing query argument", async () => {
    const session = makeSession();

    const response = await session.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "MemoryCloud_recall", arguments: {} },
    });

    expect(response?.error?.code).toBe(-32602);
  });
});

// ─── tools/call write ────────────────────────────────────────────────────────

describe("tools/call MemoryCloud_write", () => {
  it("calls POST /api/v1/capture with correct shape", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ success: true }));
    const session = makeSession();

    await session.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "MemoryCloud_write",
        arguments: { text: "用户喜欢简洁的代码" },
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/api/v1/capture`);
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body)) as {
      host: string;
      session_id: string;
      mode?: string;
      messages: Array<{ role: string; content: string }>;
    };
    // The literal "mcp" is not a registered host id; the default is the real
    // installer host id, and ONE_MEMORY_HOST_ID overrides it.
    expect(body.host).toBe("claude-code");
    expect(body.session_id).toMatch(/^mcp-direct:[0-9a-f-]+$/);
    expect(body.mode).toBe("direct_memory");
    expect(body.messages).toEqual([
      { role: "user", content: "用户喜欢简洁的代码" },
    ]);
    const headers = (fetchMock.mock.calls[0] as [string, RequestInit])[1]
      .headers as Record<string, string>;
    expect(headers.prefer).toBe("wait");
    expect(headers["x-memory-priority"]).toBe("live");
  });

  it("accepts 202 async response with accepted: true", async () => {
    stubFetch(() =>
      jsonResponse({ receipt_id: "rec-123", state: "queued", accepted: true }, 202),
    );
    const session = makeSession();
    const response = await session.handle({
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: {
        name: "MemoryCloud_write",
        arguments: { text: "异步写入测试" },
      },
    });
    expect(response?.error).toBeUndefined();
    const payload = JSON.parse(
      (response?.result as { content: Array<{ text: string }> }).content[0].text,
    );
    expect(payload.accepted).toBe(true);
    expect(payload.receipt_id).toBe("rec-123");
  });

  it("returns isError: true when 202 async response has state: 'failed'", async () => {
    stubFetch(() =>
      jsonResponse({ receipt_id: "rec-err", state: "failed", accepted: true }, 202),
    );
    const session = makeSession();
    const response = await session.handle({
      jsonrpc: "2.0",
      id: 43,
      method: "tools/call",
      params: {
        name: "MemoryCloud_write",
        arguments: { text: "失败写入测试" },
      },
    });
    expect(response?.error).toBeUndefined();
    expect((response?.result as { isError?: boolean }).isError).toBe(true);
  });

  it("sends the idempotency-key header matching the request_id", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ success: true }));
    const session = makeSession();
    const requestId = "11111111-1111-1111-1111-111111111111";

    await session.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "MemoryCloud_write",
        arguments: { text: "test memory", request_id: requestId },
      },
    });

    const headers = (fetchMock.mock.calls[0] as [string, RequestInit])[1]
      .headers as Record<string, string>;
    expect(headers["idempotency-key"]).toBe(requestId);
  });

  it("includes request_id in result even when caller omits it", async () => {
    stubFetch(() => jsonResponse({ success: true }));
    const session = makeSession();

    const response = await session.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "MemoryCloud_write",
        arguments: { text: "test memory" },
      },
    });

    const content = JSON.parse(
      (response?.result as { content: Array<{ text: string }> }).content[0].text,
    ) as { request_id: string };
    expect(typeof content.request_id).toBe("string");
    expect(content.request_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  it("returns -32602 for blank text", async () => {
    const session = makeSession();

    const response = await session.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "MemoryCloud_write", arguments: { text: "   " } },
    });

    expect(response?.error?.code).toBe(-32602);
  });

  it("returns an error result on 401", async () => {
    stubFetch(() => jsonResponse({ detail: "unauthorized" }, 401));
    const session = makeSession();

    const response = await session.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "MemoryCloud_write",
        arguments: { text: "test memory" },
      },
    });

    expect((response?.result as { isError: boolean }).isError).toBe(true);
  });

  it("records the host id from ONE_MEMORY_HOST_ID", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ success: true }));
    const session = makeSession({
      environment: { ONE_MEMORY_HOST_ID: "cursor" },
    });

    await session.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "MemoryCloud_write", arguments: { text: "test memory" } },
    });

    const body = JSON.parse(
      String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body),
    ) as { host: string };
    expect(body.host).toBe("cursor");
  });

  it("treats a 204 with no receipt as a failure, not a write", async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    const session = makeSession();

    const response = await session.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "MemoryCloud_write", arguments: { text: "test memory" } },
    });

    expect((response?.result as { isError: boolean }).isError).toBe(true);
  });

  it("treats a 200 without success:true as a failure, not a write", async () => {
    stubFetch(() => jsonResponse({ state: "accepted" }));
    const session = makeSession();

    const response = await session.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "MemoryCloud_write", arguments: { text: "test memory" } },
    });

    expect((response?.result as { isError: boolean }).isError).toBe(true);
  });

  it("refuses to follow a redirect instead of re-sending the token", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ success: true }));
    const session = makeSession();

    await session.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "MemoryCloud_write", arguments: { text: "test memory" } },
    });

    const init = (fetchMock.mock.calls[0] as [string, RequestInit])[1];
    expect(init.redirect).toBe("error");
  });

  it("returns one fixed line on a network error and never echoes the token", async () => {
    stubFetch(() => {
      // A platform fetch error may embed the request URL; none of it may reach
      // the host transcript.
      throw new TypeError(
        `fetch failed for ${BASE_URL}/api/v1/capture?token=${TOKEN}`,
      );
    });
    const session = makeSession();

    const response = await session.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "MemoryCloud_write", arguments: { text: "test memory" } },
    });

    const result = response?.result as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(BASE_URL);
  });
});

// ─── unknown tool / method ───────────────────────────────────────────────────

describe("unknown tool or method", () => {
  it("returns -32601 for an unknown method", async () => {
    const session = makeSession();

    const response = await session.handle({
      jsonrpc: "2.0",
      id: 5,
      method: "unknown/method",
    });

    expect(response?.error?.code).toBe(-32601);
  });

  it("returns -32602 for an unknown tool name", async () => {
    const session = makeSession();

    const response = await session.handle({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "MemoryCloud_diagnostic_trace", arguments: { request_id: "abc" } },
    });

    expect(response?.error?.code).toBe(-32602);
  });

  it("returns null for notifications", async () => {
    const session = makeSession();

    const response = await session.handle({
      jsonrpc: "2.0",
      id: null,
      method: "notifications/initialized",
    });

    expect(response).toBeNull();
  });

  it("strips trailing slash from base URL before making requests", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ results: [] }));
    const session = makeSession({ baseUrl: `${BASE_URL}/` });

    await session.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "MemoryCloud_recall", arguments: { query: "test" } },
    });

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/api/v1/recall`);
    expect(url).not.toContain("//api");
  });
});

// ─── ping ────────────────────────────────────────────────────────────────────

describe("ping", () => {
  it("responds with empty result", async () => {
    const session = makeSession();
    const response = await session.handle({ jsonrpc: "2.0", id: 99, method: "ping" });
    expect(response?.result).toEqual({});
  });
});

// ─── origin-bound credentials ────────────────────────────────────────────────

describe("origin-bound credentials", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), "memcloud-cred-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  function writeCredentialFile(boundBaseUrl: string): void {
    writeFileSync(
      path.join(dataDir, "cloud-credential.json"),
      JSON.stringify({ device_token: TOKEN, base_url: boundBaseUrl }),
      { encoding: "utf8", mode: 0o600 },
    );
  }

  function recallCall() {
    return {
      jsonrpc: "2.0" as const,
      id: 8,
      method: "tools/call",
      params: { name: "MemoryCloud_recall", arguments: { query: "test" } },
    };
  }

  it("does not fetch when the stored credential is bound to another origin", async () => {
    writeCredentialFile(BASE_URL);
    const fetchMock = stubFetch(() => jsonResponse({ results: [] }));
    const session = makeSession({
      baseUrl: OTHER_ORIGIN,
      tokenSource: cloudTokenSource,
      environment: { ONE_MEMORY_DATA_DIR: dataDir },
    });

    const response = await session.handle(recallCall());

    expect(fetchMock).not.toHaveBeenCalled();
    expect((response?.result as { isError: boolean }).isError).toBe(true);
  });

  it("uses the credential at the origin it was written for", async () => {
    writeCredentialFile(BASE_URL);
    const fetchMock = stubFetch(() => jsonResponse({ results: [] }));
    const session = makeSession({
      baseUrl: BASE_URL,
      tokenSource: cloudTokenSource,
      environment: { ONE_MEMORY_DATA_DIR: dataDir },
    });

    await session.handle(recallCall());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = (fetchMock.mock.calls[0] as [string, RequestInit])[1]
      .headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("reads client_timeout_seconds from local system-policy.json for active MCP calls", async () => {
    writeCredentialFile(BASE_URL);
    writeFileSync(
      path.join(dataDir, "system-policy.json"),
      JSON.stringify({
        schema_version: 1,
        origin: BASE_URL,
        client_timeout_seconds: 45,
        auto_recall_timeout_seconds: 8,
      }),
      { encoding: "utf8", mode: 0o600 },
    );
    const fetchMock = stubFetch(() => jsonResponse({ results: [] }));
    const session = makeSession({
      baseUrl: BASE_URL,
      tokenSource: cloudTokenSource,
      environment: { ONE_MEMORY_DATA_DIR: dataDir },
    });

    await session.handle(recallCall());

    const headers = (fetchMock.mock.calls[0] as [string, RequestInit])[1]
      .headers as Record<string, string>;
    expect(headers["x-memory-client-timeout-ms"]).toBe("45000");
  });
});
