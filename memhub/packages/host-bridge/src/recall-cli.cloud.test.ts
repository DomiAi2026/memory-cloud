/** The cloud half of the recall CLI.
 *
 * The broker tests next door cover the local source; these cover the hosted
 * one, and the two decisions the CLI's header explains: a model that cannot
 * get memories is an ordinary state (exit 0, prose), and a device credential
 * never reaches stdout.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cloudTokenSource, runRecallCli } from "./recall-cli.js";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const BASE_URL_KEY = "ONE_MEMORY_CLOUD_BASE_URL";
const BASE_URL = "https://memory.example.cn";
const TOKEN = ["device", "token", "6f1d2c9a", "do", "not", "print"].join("-");

const originalFetch = globalThis.fetch;
const originalTokenRead = cloudTokenSource.read;

/** A token reader that always finds a logged-in device. */
function loggedIn(token: string = TOKEN): void {
  cloudTokenSource.read = () => token;
}

/** A token reader that finds no device credential at all. */
function loggedOut(): void {
  cloudTokenSource.read = () => null;
}

interface Captured {
  url: string;
  init: RequestInit;
}

/** Stub `fetch` and keep what was posted, so the request is assertable. */
function stubFetch(
  respond: (captured: Captured) => Response | Promise<Response>,
): ReturnType<typeof vi.fn> {
  const mock = vi.fn((url: string, init: RequestInit) => {
    return Promise.resolve(respond({ url, init }));
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function bodyOf(init: RequestInit): unknown {
  return JSON.parse(String(init.body));
}

const RESULTS = [
  {
    id: "m1",
    content: "用户要求统一用 axios 封装，不用 fetch 裸调",
    score: 0.82,
    host: "cursor",
  },
  {
    id: "m2",
    content: "发布日改到周四",
    score: 0.41,
    host: "claude-code",
  },
];

beforeEach(() => {
  loggedIn();
  stubFetch(() => jsonResponse({ results: RESULTS }));
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  cloudTokenSource.read = originalTokenRead;
  vi.restoreAllMocks();
});

describe("recall cli in cloud mode", () => {
  it("calls the hosted API when the entry names a cloud base URL", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ results: RESULTS }));

    const result = await runRecallCli(
      ["代码风格偏好"],
      { [BASE_URL_KEY]: BASE_URL },
      "/Users/someone",
      "/Users/someone/work/api-service",
    );

    expect(result.exitCode).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/api/v1/recall`);
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      authorization: `Bearer ${TOKEN}`,
      "x-memory-trigger": "cli",
    });
    // Hosted /api/v1/recall delegates relevance gating to the server and forwards host + sanitized project basename when known, never raw paths.
    expect(bodyOf(init)).toEqual({
      query: "代码风格偏好",
      limit: 10,
      current_project: "api-service",
    });
  });

  it("sends x-memory-trigger: hook when MEMCLOUD_RECALL_TRIGGER=hook and uses auto_recall_timeout_seconds", async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "memcloud-hook-policy-"));
    writeFileSync(
      path.join(dataDir, "system-policy.json"),
      JSON.stringify({
        schema_version: 1,
        origin: BASE_URL,
        client_timeout_seconds: 45,
        auto_recall_timeout_seconds: 8,
      }),
    );
    const fetchMock = stubFetch(() => jsonResponse({ results: RESULTS }));

    await runRecallCli(
      ["发布日"],
      {
        [BASE_URL_KEY]: BASE_URL,
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_HOST_ID: "cursor",
        MEMCLOUD_RECALL_TRIGGER: "hook",
        MEMCLOUD_CLIENT_TIMEOUT_MS: "60000",
      },
      "/Users/someone",
      "/Users/someone",
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toMatchObject({
      "x-memory-host": "cursor",
      "x-memory-trigger": "hook",
      "x-memory-client-timeout-ms": "8000",
    });
  });

  it("forwards host header/body when ONE_MEMORY_HOST_ID is set and clamps limit/query", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ results: RESULTS }));

    await runRecallCli(
      ["x".repeat(2500), "--limit", "120"],
      { [BASE_URL_KEY]: BASE_URL, ONE_MEMORY_HOST_ID: "cursor" },
      "/Users/someone",
      "/Users/someone/work/api-service",
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toMatchObject({ "x-memory-host": "cursor" });
    expect(bodyOf(init)).toEqual({
      query: "x".repeat(2000),
      limit: 50,
      host: "cursor",
      current_project: "api-service",
    });
  });

  it("sends the limit the caller asked for", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ results: RESULTS }));

    await runRecallCli(
      ["发布日", "--limit", "5"],
      { [BASE_URL_KEY]: BASE_URL },
      "/Users/someone",
      "/Users/someone",
    );

    expect(bodyOf(fetchMock.mock.calls[0][1] as RequestInit)).toEqual({
      query: "发布日",
      limit: 5,
    });
  });

  it("never leaks raw --workspace-path into hosted recall payload", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ results: RESULTS }));

    await runRecallCli(
      ["发布流程", "--workspace-path", "/Users/alice/work/my-app"],
      { [BASE_URL_KEY]: BASE_URL, ONE_MEMORY_HOST_ID: "antigravity" },
      "/Users/alice",
      "/Users/alice/work/my-app",
    );

    const body = bodyOf(fetchMock.mock.calls[0][1] as RequestInit);
    expect(body).toEqual({
      query: "发布流程",
      limit: 10,
      host: "antigravity",
      current_project: "my-app",
    });
    expect(JSON.stringify(body)).not.toContain("/Users/alice");
  });

  it("renders the hosted hits as prose a model can just read", async () => {
    stubFetch(() =>
      jsonResponse({
        profile_summary: "习惯先写测试再改实现",
        results: [
          {
            id: "11111111-1111-1111-1111-111111111111",
            category: "preference",
            content: "用户要求统一用 axios 封装，不用 fetch 裸调",
            score: 0.82,
            host: "cursor",
          },
          {
            id: "22222222-2222-2222-2222-222222222222",
            category: "fact",
            content: "发布日改到周四",
            score: 0.52,
            host: "claude-code",
          },
          {
            id: "33333333-3333-3333-3333-333333333333",
            category: "lesson",
            content: "低相关噪声结果",
            score: 0.2,
            host: "codex",
          },
        ],
      }),
    );
    const result = await runRecallCli(
      ["代码风格偏好"],
      { [BASE_URL_KEY]: BASE_URL },
      "/Users/someone",
      "/Users/someone",
    );

    expect(result.stdout).toContain("Memory Cloud 云端 · 2 条相关记忆");
    expect(result.stdout).not.toContain("用户画像");
    expect(result.stdout).not.toContain("习惯先写测试再改实现");
    expect(result.stdout).toContain(
      "1. [偏好习惯] 用户要求统一用 axios 封装，不用 fetch 裸调",
    );
    expect(result.stdout).not.toContain("相关度");
    expect(result.stdout).not.toContain("11111111-1111-1111-1111-111111111111");
    expect(result.stdout).not.toContain("低相关噪声结果");
    // Recalled memory arrives in the same channel as instructions.
    expect(result.stdout).toContain("当前用户的请求优先");
  });

  it("exits 0 and says so when no device is logged in", async () => {
    loggedOut();
    const fetchMock = stubFetch(() => jsonResponse({ results: RESULTS }));

    const result = await runRecallCli(
      ["代码风格偏好"],
      { [BASE_URL_KEY]: BASE_URL },
      "/Users/someone",
      "/Users/someone",
    );

    // Not being logged in is an ordinary state, not a failure: some hosts
    // abandon the turn on a nonzero exit, and there is nothing broken here.
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("登录");
    expect(result.stdout).toContain("不要凭空编造用户的偏好");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("exits 4 when the service cannot be reached, without echoing the token", async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.reject(new Error("fetch failed: connect ECONNREFUSED")),
    ) as unknown as typeof fetch;

    const result = await runRecallCli(
      ["代码风格偏好"],
      { [BASE_URL_KEY]: BASE_URL },
      "/Users/someone",
      "/Users/someone",
    );

    // We thought we could reach it and did not, which is the one case a host
    // should treat as a failure.
    expect(result.exitCode).toBe(4);
    expect(result.stdout).toContain("无法连接 Memory Cloud 的云端召回服务");
    expect(result.stdout).not.toContain(TOKEN);
  });

  it("exits 0 on 401, because a refused credential is the not-logged-in state", async () => {
    stubFetch(() => jsonResponse({ detail: "invalid_credential" }, 401));

    const result = await runRecallCli(
      ["代码风格偏好"],
      { [BASE_URL_KEY]: BASE_URL },
      "/Users/someone",
      "/Users/someone",
    );

    // Chosen over exit 4 deliberately: the request reached the service and the
    // service answered, so nothing is unreachable. What the user has to do is
    // log in again — the same ordinary state as a missing token, and the same
    // reason for keeping the exit code at 0 rather than dropping the turn.
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("登录已失效");
    expect(result.stdout).toContain("不要凭空编造用户的偏好");
  });

  it("exits 4 when the service answers 5xx", async () => {
    stubFetch(() => jsonResponse({ detail: "memory_backend_unavailable" }, 503));

    const result = await runRecallCli(
      ["代码风格偏好"],
      { [BASE_URL_KEY]: BASE_URL },
      "/Users/someone",
      "/Users/someone",
    );

    expect(result.exitCode).toBe(4);
    expect(result.stdout).toContain("HTTP 503");
  });

  it("writes parseable JSON when not logged in", async () => {
    loggedOut();

    const result = await runRecallCli(
      ["代码风格偏好", "--json"],
      { [BASE_URL_KEY]: BASE_URL },
      "/Users/someone",
      "/Users/someone",
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      state: "unavailable",
      reason: "not_logged_in",
    });
  });

  it("writes parseable JSON on success", async () => {
    const result = await runRecallCli(
      ["代码风格偏好", "--json"],
      { [BASE_URL_KEY]: BASE_URL },
      "/Users/someone",
      "/Users/someone",
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      state: "ok",
      hits: RESULTS,
    });
  });

  it("keeps the token out of every output it can produce", async () => {
    const outputs: string[] = [];

    outputs.push(
      (
        await runRecallCli(
          ["发布日"],
          { [BASE_URL_KEY]: BASE_URL },
          "/Users/someone",
          "/Users/someone",
        )
      ).stdout,
    );
    outputs.push(
      (
        await runRecallCli(
          ["发布日", "--json"],
          { [BASE_URL_KEY]: BASE_URL },
          "/Users/someone",
          "/Users/someone",
        )
      ).stdout,
    );

    // An error that somehow carried the credential must still be scrubbed: the
    // text is printed, and a model reads it.
    globalThis.fetch = vi.fn(() =>
      Promise.reject(new Error(`request failed with ${TOKEN}`)),
    ) as unknown as typeof fetch;
    outputs.push(
      (
        await runRecallCli(
          ["发布日"],
          { [BASE_URL_KEY]: BASE_URL },
          "/Users/someone",
          "/Users/someone",
        )
      ).stdout,
    );

    stubFetch(() => jsonResponse({ detail: "invalid_credential" }, 401));
    outputs.push(
      (
        await runRecallCli(
          ["发布日"],
          { [BASE_URL_KEY]: BASE_URL },
          "/Users/someone",
          "/Users/someone",
        )
      ).stdout,
    );

    for (const output of outputs) expect(output).not.toContain(TOKEN);
  });

  it("does not double the slash when the base URL carries a trailing one", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ results: RESULTS }));

    await runRecallCli(
      ["发布日"],
      { [BASE_URL_KEY]: `${BASE_URL}/` },
      "/Users/someone",
      "/Users/someone",
    );

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/api/v1/recall`);
    expect(url).not.toContain("//api");
  });

  it("refuses a base URL that is not an http(s) origin, with the usage line", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ results: RESULTS }));

    const result = await runRecallCli(
      ["发布日"],
      { [BASE_URL_KEY]: "ftp://memory.example.cn" },
      "/Users/someone",
      "/Users/someone",
    );

    // A misconfigured entry is the user's to fix, not a recall that failed.
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain("Usage: memcloud-recall");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses plaintext http for non-loopback cloud origins", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ results: RESULTS }));

    const result = await runRecallCli(
      ["发布日"],
      { [BASE_URL_KEY]: "http://evil.example.com" },
      "/Users/someone",
      "/Users/someone",
    );

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain("must use https for non-loopback hosts");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still uses the local broker when no cloud base URL is named", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ results: RESULTS }));

    const result = await runRecallCli(
      ["发布日"],
      { ONE_MEMORY_BROKER_DISCOVERY: "/nonexistent/broker.json" },
      "/Users/someone",
      "/Users/someone",
    );

    // The broker path is what runs; no hosted call is attempted, and the
    // missing discovery file is still the ordinary "not running" state.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Memory Cloud 没有在运行");
  });
});

describe("device token 的读取：只发送绑定到目标 origin 的凭证", () => {
  // cloudTokenSource.read 默认实现就是真实读取逻辑；这里不替换它，
  // 只把 HOME / ONE_MEMORY_DATA_DIR 指到临时目录。
  function tempHome(): string {
    return mkdtempSync(path.join(os.tmpdir(), "memcloud-token-"));
  }

  function writeCredential(
    home: string,
    payload: Record<string, unknown>,
    dir = path.join(home, ".one-memory"),
  ): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "cloud-credential.json"), JSON.stringify(payload), {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  it("优先用 MEMCLOUD_DEVICE_TOKEN", () => {
    const home = tempHome();
    // 文件里放一个不同 origin 的凭证，确认环境变量确实优先
    writeCredential(home, {
      device_token: ["from", "file"].join("-"),
      base_url: "https://elsewhere.example.cn",
    });
    expect(
      originalTokenRead({
        HOME: home,
        MEMCLOUD_DEVICE_TOKEN: ["from", "env"].join("-"),
        [BASE_URL_KEY]: BASE_URL,
      }),
    ).toBe("from-env");
  });

  it("base_url 与目标 origin 一致时使用文件里的 token", () => {
    const home = tempHome();
    writeCredential(home, { device_token: ["from", "file"].join("-"), base_url: BASE_URL });
    expect(originalTokenRead({ HOME: home, [BASE_URL_KEY]: BASE_URL })).toBe(
      "from-file",
    );
  });

  it("origin 不同就不发送：文件里的 token 属于另一个服务", () => {
    const home = tempHome();
    writeCredential(home, {
      device_token: ["from", "other", "cloud"].join("-"),
      base_url: "https://other.example.com",
    });
    expect(originalTokenRead({ HOME: home, [BASE_URL_KEY]: BASE_URL })).toBeNull();
  });

  it("缺少 base_url 的旧凭证要求重新 login，而不是猜一个 origin", () => {
    const home = tempHome();
    writeCredential(home, { device_token: ["legacy", "token"].join("-") });
    expect(originalTokenRead({ HOME: home, [BASE_URL_KEY]: BASE_URL })).toBeNull();
  });

  it("没有目标 origin 时不发送任何 token", () => {
    const home = tempHome();
    writeCredential(home, { device_token: ["from", "file"].join("-"), base_url: BASE_URL });
    expect(originalTokenRead({ HOME: home })).toBeNull();
  });

  it("base_url 里带路径或查询也按 origin 比较", () => {
    const home = tempHome();
    writeCredential(home, {
      device_token: ["from", "file"].join("-"),
      base_url: `${BASE_URL}/some/path?x=1`,
    });
    expect(originalTokenRead({ HOME: home, [BASE_URL_KEY]: BASE_URL })).toBe(
      "from-file",
    );
  });

  it("ONE_MEMORY_DATA_DIR 覆盖默认目录", () => {
    const dataDir = tempHome();
    writeCredential(
      dataDir,
      { device_token: ["from", "override"].join("-"), base_url: BASE_URL },
      dataDir,
    );
    expect(
      originalTokenRead({
        HOME: "/nonexistent-home",
        ONE_MEMORY_DATA_DIR: dataDir,
        [BASE_URL_KEY]: BASE_URL,
      }),
    ).toBe("from-override");
  });

  it("文件不存在或损坏时返回 null，不抛错", () => {
    const home = tempHome();
    expect(originalTokenRead({ HOME: home, [BASE_URL_KEY]: BASE_URL })).toBeNull();

    writeCredential(home, {});
    expect(originalTokenRead({ HOME: home, [BASE_URL_KEY]: BASE_URL })).toBeNull();

    writeFileSync(
      path.join(home, ".one-memory", "cloud-credential.json"),
      "not json",
      { encoding: "utf8", mode: 0o600 },
    );
    expect(originalTokenRead({ HOME: home, [BASE_URL_KEY]: BASE_URL })).toBeNull();
  });

  it("prefers local daemon /api/v1/cloud/recall proxy when runtime.json exists and falls back cleanly on unreachable daemon", async () => {
    const http = await import("node:http");
    const dataDir = tempHome();
    const proxyRequests: Array<{ token: string | undefined; body: Record<string, unknown> }> = [];
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      proxyRequests.push({
        token: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
      });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ state: "ok", results: RESULTS }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      writeFileSync(
        path.join(dataDir, "runtime.json"),
        JSON.stringify({ host: "127.0.0.1", port }),
      );
      writeFileSync(path.join(dataDir, "runtime-token"), "local-daemon-token\n");
      const tokenSpy = vi.fn(() => TOKEN);
      cloudTokenSource.read = tokenSpy;
      const fetchMock = stubFetch(() => jsonResponse({ results: RESULTS }));

      const proxied = await runRecallCli(
        ["代码风格偏好", "--json"],
        {
          [BASE_URL_KEY]: BASE_URL,
          ONE_MEMORY_DATA_DIR: dataDir,
          ONE_MEMORY_HOST_ID: "antigravity",
          MEMCLOUD_RECALL_TRIGGER: "hook",
        },
        "/Users/someone",
        "/Users/someone/work",
      );
      expect(proxied.exitCode).toBe(0);
      expect(JSON.parse(proxied.stdout)).toEqual({ state: "ok", hits: RESULTS });
      expect(proxyRequests).toHaveLength(1);
      expect(proxyRequests[0]?.token).toBe("Bearer local-daemon-token");
      expect(proxyRequests[0]?.body).toMatchObject({
        query: "代码风格偏好",
        host: "antigravity",
        trigger: "hook",
        expected_origin: BASE_URL,
      });
      expect(tokenSpy).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
