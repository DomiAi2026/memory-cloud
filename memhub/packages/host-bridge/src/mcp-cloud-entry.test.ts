import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { MCP_SERVER_VERSION } from "./mcp-version.js";

// Exercise the built entry, not a replica of its routing decision. Importing
// recall-cli into the bundle used to print help and set the MCP exit code to 2.
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(
  mode:
    | "environment"
    | "persisted"
    | "local"
    | "explicit-empty" = "environment",
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-entry-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  await mkdir(dataDir, { mode: 0o700 });
  const requests: Array<{
    url: string;
    body: unknown;
    key: string | undefined;
  }> = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    if (request.headers.authorization !== "Bearer synthetic-device-token") {
      response.writeHead(401).end();
      return;
    }
    requests.push({
      url: request.url!,
      body: JSON.parse(raw),
      key: request.headers["idempotency-key"] as string | undefined,
    });
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify(
        request.url === "/api/v1/recall"
          ? {
              results: [
                {
                  id: "memory-1",
                  content: "Use TypeScript",
                  score: 0.9,
                  host: "n-code",
                },
              ],
            }
          : { success: true, state: "pending", memory_ids: [] },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("missing test address");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  await writeFile(
    path.join(dataDir, "cloud-credential.json"),
    JSON.stringify({
      device_token: ["synthetic", "device", "token"].join("-"),
      base_url: baseUrl,
    }),
    { mode: 0o600 },
  );
  if (mode === "persisted" || mode === "explicit-empty") {
    await writeFile(
      path.join(dataDir, "cloud-config.json"),
      JSON.stringify({ schema_version: 1, base_url: baseUrl }),
      { mode: 0o600 },
    );
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    ONE_MEMORY_DATA_DIR: dataDir,
    ONE_MEMORY_HOST_ID: "n-code",
    ONE_MEMORY_BROKER_DISCOVERY: path.join(root, "absent-broker.json"),
  };
  delete env.ONE_MEMORY_CLOUD_BASE_URL;
  delete env.MEMCLOUD_DEVICE_TOKEN;
  if (mode === "environment") env.ONE_MEMORY_CLOUD_BASE_URL = baseUrl;
  if (mode === "explicit-empty") env.ONE_MEMORY_CLOUD_BASE_URL = "";
  const child = spawn(process.execPath, [path.resolve("dist/mcp.cjs")], {
    env,
    stdio: "pipe",
  });
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    await new Promise<void>((resolve) =>
      child.exitCode !== null || child.signalCode !== null
        ? resolve()
        : child.once("exit", () => resolve()),
    );
  });
  const client = rpcClient(child);
  return { root, dataDir, baseUrl, requests, child, client };
}

interface RpcResponse {
  id: number;
  result: {
    serverInfo: { name: string; version: string };
    tools: Array<{ name: string }>;
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
}

function rpcClient(child: ChildProcessWithoutNullStreams) {
  let nextId = 0;
  const invalid: string[] = [];
  const waiting = new Map<
    number,
    { resolve(value: RpcResponse): void; reject(error: Error): void }
  >();
  const lines = createInterface({ input: child.stdout });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  lines.on("line", (line) => {
    let response: RpcResponse;
    try {
      response = JSON.parse(line);
    } catch {
      invalid.push(line);
      return;
    }
    const pending = waiting.get(response.id);
    if (pending) {
      waiting.delete(response.id);
      pending.resolve(response);
    }
  });
  child.on("exit", (code) => {
    for (const pending of waiting.values())
      pending.reject(new Error(`MCP exited ${code}: ${stderr}`));
    waiting.clear();
  });
  return {
    invalid,
    async call(method: string, params?: unknown): Promise<RpcResponse> {
      const id = ++nextId;
      const response = new Promise<RpcResponse>((resolve, reject) => {
        const timeout = setTimeout(() => {
          waiting.delete(id);
          reject(new Error(`MCP ${method} timed out: ${stderr}`));
        }, 3000);
        waiting.set(id, {
          resolve(value) {
            clearTimeout(timeout);
            resolve(value);
          },
          reject(error) {
            clearTimeout(timeout);
            reject(error);
          },
        });
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
      return response;
    },
  };
}

async function initialize(client: ReturnType<typeof rpcClient>) {
  const response = await client.call("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "NCode", version: "test" },
  });
  expect(response.result.serverInfo.name).toBe("memory-cloud");
  expect(client.invalid).toEqual([]);
}

describe("built MCP stdio entry", () => {
  it.each(["environment", "persisted"] as const)(
    "starts cleanly using the %s cloud route",
    async (mode) => {
      const { client } = await fixture(mode);
      await initialize(client);
      const response = await client.call("tools/list");
      expect(
        response.result.tools.map((tool: { name: string }) => tool.name),
      ).toEqual(["MemoryCloud_recall", "MemoryCloud_write"]);
      expect(client.invalid).toEqual([]);
    },
  );

  it("performs recall and idempotent writes with the NCode identity and bound credential", async () => {
    const { client, requests } = await fixture();
    await initialize(client);
    const recall = await client.call("tools/call", {
      name: "MemoryCloud_recall",
      arguments: { query: "language preference" },
    });
    expect(recall.result.isError).not.toBe(true);
    expect(JSON.parse(recall.result.content[0].text).hits[0]).toMatchObject({
      content: "Use TypeScript",
      host: "n-code",
    });
    const requestId = "11111111-1111-4111-8111-111111111111";
    const write = await client.call("tools/call", {
      name: "MemoryCloud_write",
      arguments: { text: "Prefer strict types", request_id: requestId },
    });
    expect(write.result.isError).not.toBe(true);
    expect(requests).toEqual([
      {
        url: "/api/v1/recall",
        body: { query: "language preference", limit: 10 },
        key: undefined,
      },
      {
        url: "/api/v1/capture",
        body: {
          host: "n-code",
          session_id: requestId,
          messages: [{ role: "user", content: "Prefer strict types" }],
        },
        key: requestId,
      },
    ]);
  });

  it("refuses another origin's credential without sending a cloud request", async () => {
    const { client, dataDir, requests } = await fixture();
    await writeFile(
      path.join(dataDir, "cloud-credential.json"),
      JSON.stringify({
        device_token: ["synthetic", "other", "token"].join("-"),
        base_url: "https://other.example",
      }),
    );
    await chmod(path.join(dataDir, "cloud-credential.json"), 0o600);
    await initialize(client);
    const response = await client.call("tools/call", {
      name: "MemoryCloud_recall",
      arguments: { query: "preferences" },
    });
    expect(response.result.isError).toBe(true);
    expect(requests).toEqual([]);
  });

  it("keeps local broker mode free of CLI output", async () => {
    const { client } = await fixture("local");
    await initialize(client);
    const response = await client.call("tools/list");
    expect(
      response.result.tools.map((tool: { name: string }) => tool.name),
    ).toContain("MemoryCloud_diagnostic_trace");
    expect(client.invalid).toEqual([]);
  });

  it("forces local broker mode when ONE_MEMORY_CLOUD_BASE_URL is explicitly empty even if cloud-config.json exists", async () => {
    const { client, requests } = await fixture("explicit-empty");
    await initialize(client);
    const response = await client.call("tools/list");
    expect(
      response.result.tools.map((tool: { name: string }) => tool.name),
    ).toContain("MemoryCloud_diagnostic_trace");
    expect(requests).toEqual([]);
    expect(client.invalid).toEqual([]);
  });

  it("starts in pure-cloud mode with zero config and reports unauthenticated tools/call cleanly", async () => {
    const cleanRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-zero-"));
    cleanups.push(() => rm(cleanRoot, { recursive: true, force: true }));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: cleanRoot,
      ONE_MEMORY_DATA_DIR: path.join(cleanRoot, "data"),
    };
    delete env.ONE_MEMORY_CLOUD_BASE_URL;
    delete env.MEMCLOUD_CLOUD_URL;
    delete env.ONE_MEMORY_BROKER_DISCOVERY;
    delete env.MEMCLOUD_DEVICE_TOKEN;

    const child = spawn(process.execPath, [path.resolve("dist/mcp.cjs")], {
      env,
      stdio: "pipe",
    });
    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
    });
    const client = rpcClient(child);
    const init = await client.call("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "Glama", version: "1.0" },
    });
    expect(init.result.serverInfo).toEqual({
      name: "memory-cloud",
      version: MCP_SERVER_VERSION,
    });
    expect(init.result.serverInfo.version).not.toBe("0.0.0");

    const listed = await client.call("tools/list");
    expect(listed.result.tools.map((t) => t.name)).toEqual([
      "MemoryCloud_recall",
      "MemoryCloud_write",
    ]);

    const call = await client.call("tools/call", {
      name: "MemoryCloud_recall",
      arguments: { query: "test" },
    });
    expect(call.result.isError).toBe(true);
    expect(call.result.content[0]?.text).toContain("not logged in");
    expect(client.invalid).toEqual([]);
  });

  it("supports MEMCLOUD_CLOUD_URL and MEMCLOUD_DEVICE_TOKEN for standalone cloud MCP", async () => {
    const { baseUrl, dataDir, requests } = await fixture("local");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ONE_MEMORY_DATA_DIR: dataDir,
      ONE_MEMORY_HOST_ID: "n-code",
      MEMCLOUD_CLOUD_URL: baseUrl,
      MEMCLOUD_DEVICE_TOKEN: ["synthetic", "device", "token"].join("-"),
    };
    delete env.ONE_MEMORY_CLOUD_BASE_URL;
    delete env.ONE_MEMORY_BROKER_DISCOVERY;

    const child = spawn(process.execPath, [path.resolve("dist/mcp.cjs")], {
      env,
      stdio: "pipe",
    });
    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
    });
    const client = rpcClient(child);
    await initialize(client);
    const listed = await client.call("tools/list");
    expect(listed.result.tools.map((t) => t.name)).toEqual([
      "MemoryCloud_recall",
      "MemoryCloud_write",
    ]);
    const recall = await client.call("tools/call", {
      name: "MemoryCloud_recall",
      arguments: { query: "standalone" },
    });
    expect(recall.result.isError).not.toBe(true);
    expect(requests[0]?.url).toBe("/api/v1/recall");
  });

  it("forces local broker mode when MEMCLOUD_CLOUD_URL is explicitly empty", async () => {
    const { dataDir, baseUrl } = await fixture("persisted");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ONE_MEMORY_DATA_DIR: dataDir,
      MEMCLOUD_CLOUD_URL: "",
    };
    delete env.ONE_MEMORY_CLOUD_BASE_URL;
    expect(baseUrl).toContain("127.0.0.1");

    const child = spawn(process.execPath, [path.resolve("dist/mcp.cjs")], {
      env,
      stdio: "pipe",
    });
    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
    });
    const client = rpcClient(child);
    await initialize(client);
    const listed = await client.call("tools/list");
    expect(listed.result.tools.map((t) => t.name)).toContain(
      "MemoryCloud_diagnostic_trace",
    );
  });

  it("refuses insecure non-loopback http MEMCLOUD_CLOUD_URL at startup", async () => {
    const cleanRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-insecure-"));
    cleanups.push(() => rm(cleanRoot, { recursive: true, force: true }));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: cleanRoot,
      MEMCLOUD_CLOUD_URL: "http://evil.example.com",
    };
    delete env.ONE_MEMORY_CLOUD_BASE_URL;

    const child = spawn(process.execPath, [path.resolve("dist/mcp.cjs")], {
      env,
      stdio: "pipe",
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const code = await new Promise<number | null>((resolve) => {
      child.once("exit", (exitCode) => resolve(exitCode));
    });
    expect(code).toBe(1);
    expect(stderr).toContain("must use https");
  });
});
