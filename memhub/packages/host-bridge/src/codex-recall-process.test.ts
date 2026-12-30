import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
const servers: Server[] = [];
const TOKEN = ["isolated", "origin", "bound", "device", "token"].join("-");

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function fixture(
  respond: (response: ServerResponse, request: IncomingMessage) => void,
) {
  const calls: Array<{
    query: string;
    timeout_ms?: number;
    authorization?: string;
  }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    calls.push({
      ...JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"),
      authorization: request.headers.authorization,
    });
    respond(response, request);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), "codex-recall-process-"),
  );
  roots.push(dataDir);
  await writeFile(
    path.join(dataDir, "cloud-credential.json"),
    JSON.stringify({ base_url: origin, device_token: TOKEN }),
    { mode: 0o600 },
  );
  const env = {
    ...process.env,
    ONE_MEMORY_CLOUD_BASE_URL: origin,
    ONE_MEMORY_DATA_DIR: dataDir,
    MEMCLOUD_DEVICE_TOKEN: "",
  };
  return { env, calls, dataDir };
}

function run(env: NodeJS.ProcessEnv, extra: Record<string, unknown> = {}) {
  const startedAt = Date.now();
  return new Promise<{
    stdout: string;
    stderr: string;
    code: number | null;
    elapsed: number;
  }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        path.join(import.meta.dirname, "../dist/recall-cli.cjs"),
        "--inject",
        "codex",
      ],
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({ stdout, stderr, code, elapsed: Date.now() - startedAt }),
    );
    child.stdin.end(
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        cwd: "/work/website",
        prompt: "帮我设计这个页面",
        session_id: "s1",
        turn_id: "t1",
        ...extra,
      }),
    );
  });
}

describe("packaged Codex recall hook", () => {
  it("passes the hook budget and existing host credential to the local broker", async () => {
    const f = await fixture((response, request) => {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify(
          request.url === "/health"
            ? {
                status: "ok",
                service: "one-memory-recall-broker",
                instance_id: "test-broker",
              }
            : {
                state: "grounded",
                mode: "raw",
                hits: [
                  {
                    memory_id: "raw-1",
                    content: "本地项目使用蓝色",
                    source: "codex",
                  },
                ],
              },
        ),
      );
    });
    const credential = `omhg_v1_${"x".repeat(43)}`;
    const credentialPath = path.join(f.dataDir, "host-credential");
    const discoveryPath = path.join(f.dataDir, "broker.json");
    await writeFile(credentialPath, credential, { mode: 0o600 });
    await writeFile(
      discoveryPath,
      JSON.stringify({
        schema_version: 1,
        service: "one-memory-recall-broker",
        status: "running",
        host: "127.0.0.1",
        port: Number(new URL(f.env.ONE_MEMORY_CLOUD_BASE_URL).port),
        instance_id: "test-broker",
        pid: process.pid,
        updated_at: new Date().toISOString(),
      }),
    );
    const result = await run({
      ...f.env,
      ONE_MEMORY_CLOUD_BASE_URL: "",
      ONE_MEMORY_BROKER_DISCOVERY: discoveryPath,
      ONE_MEMORY_HOST_CREDENTIAL_FILE: credentialPath,
    });
    expect(result.code).toBe(0);
    const request = f.calls.find((call) => call.query);
    expect(request).toMatchObject({
      timeout_ms: 3000,
      workspace_path: "/work/website",
      authorization: `Bearer ${credential}`,
    });
    expect(result.stdout).toContain("本地项目使用蓝色");
    expect(result.stdout).toContain("原始对话");
    expect(result.stdout).not.toContain(credential);
  });

  it("automatically reads cloud memory with the existing credential and emits native context", async () => {
    let content = "界面使用深绿色";
    const f = await fixture((response) => {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({ results: [{ id: "m1", content, host: "cursor" }] }),
      );
    });
    const first = await run(f.env);
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].query).toContain("帮我设计这个页面");
    expect(f.calls[0].authorization).toBe(`Bearer ${TOKEN}`);
    expect(
      JSON.parse(first.stdout).hookSpecificOutput.additionalContext,
    ).toContain(content);
    content = "配色已改成蓝色，替代深绿色";
    expect((await run(f.env)).stdout).toContain(content);
    const start = await run(f.env, {
      hook_event_name: "SessionStart",
      source: "compact",
      prompt: undefined,
    });
    expect(start.code).toBe(0);
    expect(start.stdout).toBe("");
    const diagnostic = await readFile(
      path.join(f.dataDir, "logs/recall-inject.jsonl"),
      "utf8",
    );
    expect(diagnostic).toContain('"outcome":"injected"');
    expect(diagnostic).not.toContain(TOKEN);
    expect(diagnostic).not.toContain("帮我设计");
    expect(diagnostic).not.toContain(content);
  });

  it("does not retry or fall back after cloud denial and exposes no service error", async () => {
    const f = await fixture((response) => {
      response.statusCode = 403;
      response.end(`private error ${TOKEN}`);
    });
    const result = await run(f.env);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stdout).not.toContain(TOKEN);
    expect(result.stdout).not.toContain("private error");
    expect(f.calls).toHaveLength(1);
  });

  it("never follows a redirect carrying the device credential", async () => {
    let leaked = false;
    const destination = createServer((_request, response) => {
      leaked = true;
      response.end("{}");
    });
    servers.push(destination);
    await new Promise<void>((resolve) =>
      destination.listen(0, "127.0.0.1", resolve),
    );
    const f = await fixture((response) => {
      response.writeHead(307, {
        location: `http://127.0.0.1:${(destination.address() as AddressInfo).port}/leak`,
      });
      response.end();
    });
    const result = await run(f.env);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(leaked).toBe(false);
    expect(f.calls).toHaveLength(1);
  });

  it("lets the conversation continue within its deadline when cloud recall hangs", async () => {
    const f = await fixture(() => {});
    const result = await run(f.env);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.elapsed).toBeLessThan(9500);
    expect(f.calls).toHaveLength(1);
  }, 15_000);
});
