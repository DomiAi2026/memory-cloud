import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runAutoRecall } from "./auto-recall.js";
import {
  EMPTY_DEDUPE_TTL_MS,
  hasRecentAutoRecall,
  recordAutoRecallDedupe,
} from "./auto-recall-dedupe.js";
import { runSyncNotify } from "./sync-notify.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "om-ag-turn-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const receipt = (
  hits: unknown[] = [
    { id: "m1", category: "fact", content: "构建用 pnpm", score: 0.9 },
  ],
) => ({
  exitCode: 0,
  stdout: JSON.stringify({ state: "ok", hits }),
});

const preInvocation = (invocationNum: number, prompt = "继续排查构建失败") =>
  JSON.stringify({
    hookEventName: "PreInvocation",
    conversationId: "conv-turns",
    invocationNum,
    workspacePaths: ["/work/app"],
    lastUserInput: prompt,
  });

/** A Core that accepts `/notify` for the given sources and records them. */
async function fakeCore(dataDir: string, accepted: readonly string[]) {
  const notified: string[] = [];
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/api/v1/health") {
      response.end(
        JSON.stringify({ status: "ok", service: "one-memory-core", instance_id: "core-1" }),
      );
      return;
    }
    const match = request.url?.match(/^\/api\/v1\/sources\/([^/]+)\/notify$/);
    if (match?.[1] && request.headers.authorization === "Bearer core-token") {
      notified.push(match[1]);
      const ok = accepted.includes(match[1]);
      response.statusCode = ok ? 200 : 409;
      response.end(JSON.stringify(ok ? { accepted: true, source_id: match[1] } : {}));
      return;
    }
    response.statusCode = 404;
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  const port = (server.address() as AddressInfo).port;
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    path.join(dataDir, "runtime.json"),
    JSON.stringify({ host: "127.0.0.1", port, instance_id: "core-1" }),
  );
  await writeFile(path.join(dataDir, "runtime-token"), "core-token\n");
  return notified;
}

describe("Antigravity multi-turn recall dedupe", () => {
  it("dedupes tool loops within a turn but re-queries the exact same prompt after the turn ends", async () => {
    const dataDir = await tempDir();
    const env = { ONE_MEMORY_DATA_DIR: dataDir };
    const lookup = vi.fn(async () => receipt());

    expect((await runAutoRecall(preInvocation(0), lookup, env, "antigravity")).outcome).toBe(
      "injected",
    );
    for (const step of [1, 2, 3]) {
      const loop = await runAutoRecall(preInvocation(step), lookup, env, "antigravity");
      expect(loop).toMatchObject({ outcome: "skipped", stdout: "{}\n" });
    }
    expect(lookup).toHaveBeenCalledTimes(1);

    // Turn 1 ends (fully idle Stop). No credential file and no Core: the notify
    // itself is unavailable, but the turn's dedupe key is still released.
    const stop = await runSyncNotify(
      JSON.stringify({ conversationId: "conv-turns", fullyIdle: true, executionNum: 1 }),
      env,
      "antigravity",
      { timeoutMs: 300 },
    );
    expect(stop.stdout).toBe("{}\n");
    expect(await hasRecentAutoRecall(dataDir, "conv-turns", "继续排查构建失败")).toBe(false);

    // Turn 2 repeats the EXACT same prompt and must re-query memory, while
    // suppressing re-injection of the already-seen hit and injecting updates next turn.
    expect((await runAutoRecall(preInvocation(0), lookup, env, "antigravity")).outcome).toBe(
      "empty",
    );
    expect(lookup).toHaveBeenCalledTimes(2);
    await runSyncNotify(
      JSON.stringify({ conversationId: "conv-turns", fullyIdle: true, executionNum: 2 }),
      env,
      "antigravity",
      { timeoutMs: 300 },
    );
    lookup.mockResolvedValueOnce(
      receipt([
        { id: "m2", content: "修复：已改为只通知不阻塞", host: "antigravity" },
      ]),
    );
    expect((await runAutoRecall(preInvocation(0), lookup, env, "antigravity")).outcome).toBe(
      "injected",
    );
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("does not release the key on a Stop that is not fully idle", async () => {
    const dataDir = await tempDir();
    await recordAutoRecallDedupe(dataDir, "conv-busy", "继续排查构建失败");
    await runSyncNotify(
      JSON.stringify({ conversationId: "conv-busy", fullyIdle: false }),
      { ONE_MEMORY_DATA_DIR: dataDir },
      "antigravity",
    );
    expect(await hasRecentAutoRecall(dataDir, "conv-busy", "继续排查构建失败")).toBe(true);
  });

  it("dedupes an empty recall only briefly, never for a week", async () => {
    const dataDir = await tempDir();
    const empty = vi.fn(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ state: "empty", hits: [] }),
    }));
    const env = { ONE_MEMORY_DATA_DIR: dataDir };
    expect((await runAutoRecall(preInvocation(0), empty, env, "antigravity")).outcome).toBe(
      "empty",
    );
    const now = Date.now();
    expect(await hasRecentAutoRecall(dataDir, "conv-turns", "继续排查构建失败", now)).toBe(true);
    expect(
      await hasRecentAutoRecall(
        dataDir,
        "conv-turns",
        "继续排查构建失败",
        now + EMPTY_DEDUPE_TTL_MS + 60_000,
      ),
    ).toBe(false);
  });
});

describe("cross-host and fallback guards", () => {
  it("never answers a Cursor payload from a Claude Code hook", async () => {
    const lookup = vi.fn(async () => receipt());
    const payload = JSON.stringify({
      hook_event_name: "UserPromptSubmit",
      prompt: "帮我检查部署脚本",
      cursor_version: "1.7.0",
    });
    expect((await runAutoRecall(payload, lookup, {}, "claude-code")).outcome).toBe("skipped");
    expect(lookup).not.toHaveBeenCalled();
    expect((await runAutoRecall(payload, lookup, {}, "cursor")).outcome).not.toBe("skipped");
    const stop = await runSyncNotify(
      JSON.stringify({ session_id: "s1", cursor_version: "1.7.0" }),
      {},
      "claude-code",
    );
    expect(stop.outcome).toBe("skipped");
  });

  it("falls back to Core /notify when the broker credential is unreadable", async () => {
    const dataDir = await tempDir();
    const notified = await fakeCore(dataDir, ["claude-code"]);
    const result = await runSyncNotify(
      JSON.stringify({ session_id: "s1", transcript_path: "/nope/t.jsonl" }),
      {
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_HOST_CREDENTIAL_FILE: path.join(dataDir, "missing-credential"),
        ONE_MEMORY_BROKER_DISCOVERY: path.join(dataDir, "missing-broker.json"),
      },
      "claude-code",
    );
    expect(result.outcome).toBe("notified");
    expect(notified).toEqual(["claude-code"]);
  });

  it("notifies Antigravity through Core without any host credential", async () => {
    const dataDir = await tempDir();
    const notified = await fakeCore(dataDir, ["antigravity-cli"]);
    const result = await runSyncNotify(
      JSON.stringify({ conversationId: "conv-core", fullyIdle: true }),
      { ONE_MEMORY_DATA_DIR: dataDir },
      "antigravity",
    );
    expect(result.outcome).toBe("notified");
    expect([...notified].sort()).toEqual(["antigravity", "antigravity-cli"]);
  });

  it("accepts WorkBuddy as a sync-notify host", async () => {
    const dataDir = await tempDir();
    const notified = await fakeCore(dataDir, ["workbuddy"]);
    const result = await runSyncNotify(
      JSON.stringify({ session_id: "wb-1" }),
      { ONE_MEMORY_DATA_DIR: dataDir },
      "workbuddy",
    );
    expect(result.outcome).toBe("notified");
    expect(notified).toEqual(["workbuddy"]);
  });
});
