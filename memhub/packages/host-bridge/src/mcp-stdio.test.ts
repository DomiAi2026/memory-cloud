import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MCP_SERVER_VERSION } from "./mcp-version.js";

describe("built MCP stdio server", () => {
  it("defaults to pure-cloud mode with real version and only cloud tools when no env or broker is set", async () => {
    const cleanHome = await mkdtemp(path.join(os.tmpdir(), "mcp-stdio-clean-"));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: cleanHome };
      delete env.ONE_MEMORY_CLOUD_BASE_URL;
      delete env.MEMCLOUD_CLOUD_URL;
      delete env.ONE_MEMORY_BROKER_DISCOVERY;
      delete env.ONE_MEMORY_DATA_DIR;
      delete env.MEMCLOUD_DATA_DIR;

      const child = spawn(
        process.execPath,
        [path.join(process.cwd(), "dist", "mcp.cjs")],
        {
          env,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const output = collectLines(child, 2);
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26" },
        })}\n`,
      );
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
        })}\n`,
      );

      const lines = await output;
      child.kill();
      const responses = lines.map((line) => JSON.parse(line));
      const serverInfo = responses.find((item) => item.id === 1).result
        .serverInfo;
      expect(serverInfo.name).toBe("memory-cloud");
      expect(serverInfo.version).toBe(MCP_SERVER_VERSION);
      expect(serverInfo.version).not.toBe("0.0.0");
      expect(
        responses
          .find((item) => item.id === 2)
          .result.tools.map((tool: { name: string }) => tool.name),
      ).toEqual(["MemoryCloud_recall", "MemoryCloud_write"]);
    } finally {
      await rm(cleanHome, { recursive: true, force: true });
    }
  }, 30_000);

  it("speaks newline-delimited JSON-RPC over stdio in explicit local broker mode", async () => {
    const child = spawn(
      process.execPath,
      [path.join(process.cwd(), "dist", "mcp.cjs")],
      {
        env: { ...process.env, ONE_MEMORY_CLOUD_BASE_URL: "" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const output = collectLines(child, 2);
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      })}\n`,
    );
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      })}\n`,
    );

    const lines = await output;
    child.kill();
    const responses = lines.map((line) => JSON.parse(line));
    expect(responses.find((item) => item.id === 1).result.serverInfo).toEqual({
      name: "memory-cloud",
      version: MCP_SERVER_VERSION,
    });
    expect(
      responses
        .find((item) => item.id === 2)
        .result.tools.map((tool: { name: string }) => tool.name),
    ).toEqual([
      "MemoryCloud_recall",
      "MemoryCloud_write",
      "MemoryCloud_diagnostic_trace",
    ]);
    // Spawning Node and loading the bundle competes with whatever else the
    // machine is doing, so the budget has to cover a busy machine; the
    // collector's own timeout below is what reports a server that never
    // answers.
  }, 30_000);
});

function collectLines(
  child: ReturnType<typeof spawn>,
  count: number,
): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const lines: string[] = [];
    let buffered = "";
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error("Timed out waiting for MCP stdio output"));
    }, 20_000);
    child.once("error", reject);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffered += chunk;
      const parts = buffered.split("\n");
      buffered = parts.pop() ?? "";
      lines.push(...parts.filter(Boolean));
      if (lines.length >= count) {
        clearTimeout(timeout);
        resolve(lines.slice(0, count));
      }
    });
  });
}
