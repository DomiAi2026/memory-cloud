import { spawn } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runAutoRecall } from "./auto-recall.js";
import {
  DEDUPE_MAX_ENTRIES,
  DEDUPE_TTL_MS,
  dedupeDirPath,
  dedupeFilePath,
  hasRecentAutoRecall,
  readSessionRecallState,
  recordAutoRecallDedupe,
  sha256Hex,
  TURN_DEDUPE_TTL_MS,
} from "./auto-recall-dedupe.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function makeDataDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "om-ag-recall-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const receipt = (
  hits: unknown[] = [
    {
      id: "mem-1",
      content: "前端使用 pnpm 与 TypeScript",
      host: "antigravity",
    },
  ],
) => ({
  exitCode: 0,
  stdout: JSON.stringify({ state: "ok", hits }),
});

describe("Antigravity auto-recall protocol and dedupe", () => {
  it("parses camelCase fields, traverses workspacePaths, normalizes file:// & trailing /, rejects $HOME cwd, and prefers lastUserInput", async () => {
    const dataDir = await makeDataDir();
    const fakeHome = path.join(dataDir, "home");
    const lookup = vi.fn(
      async (_query: string, _env: NodeJS.ProcessEnv, _workspace?: string) =>
        receipt(),
    );

    const result = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-uuid-1234",
        invocationNum: 0,
        initialNumSteps: 1,
        cwd: fakeHome,
        workspacePaths: [
          "relative/bad",
          "file://evil.example/share",
          "file:///work/memory-cloud///",
        ],
        prompt: "",
        lastUserInput: "继续修复测试",
      }),
      lookup,
      { ONE_MEMORY_DATA_DIR: dataDir, HOME: fakeHome },
      "antigravity",
    );

    expect(result.outcome).toBe("injected");
    expect(result.hits).toBe(1);
    expect(lookup).toHaveBeenCalledOnce();
    expect(lookup.mock.calls[0]?.[0]).toBe("继续修复测试");
    expect(lookup.mock.calls[0]?.[2]).toBe("/work/memory-cloud");

    const output = JSON.parse(result.stdout) as {
      injectSteps: Array<Record<string, unknown>>;
    };
    expect(output.injectSteps).toHaveLength(1);
    expect(output.injectSteps[0]).not.toHaveProperty("userMessage");
    const sys = (
      output.injectSteps[0].systemMessage as { systemMessage: string }
    ).systemMessage;
    expect(sys.startsWith("<memhub_memory_context>\n")).toBe(true);
    expect(sys.endsWith("\n</memhub_memory_context>")).toBe(true);

    // When workspacePaths is empty and cwd is $HOME, refuse $HOME as project name.
    const homeOnly = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-home-only",
        invocationNum: 0,
        initialNumSteps: 1,
        cwd: `${fakeHome}/`,
        workspacePaths: [],
        lastUserInput: "通用问题",
      }),
      lookup,
      { ONE_MEMORY_DATA_DIR: dataDir, HOME: fakeHome },
      "antigravity",
    );
    expect(homeOnly.outcome).toBe("injected");
    expect(lookup.mock.calls[1]?.[0]).toBe("通用问题");
    expect(lookup.mock.calls[1]?.[2]).toBeUndefined();
  });

  it("suppresses empty SessionStart double-injection, deduplicates within a turn (0-indexed), and re-queries on a new prompt", async () => {
    const dataDir = await makeDataDir();
    const lookup = vi.fn(
      async (_query: string, _env: NodeJS.ProcessEnv, _workspace?: string) =>
        receipt(),
    );
    const env = { ONE_MEMORY_DATA_DIR: dataDir };

    // Case 1: Empty SessionStart skips silently so turn 1 PreInvocation injects once.
    const startEmpty = await runAutoRecall(
      JSON.stringify({
        hookEventName: "SessionStart",
        conversationId: "conv-b",
        workspacePaths: ["/work/app"],
        lastUserInput: "",
      }),
      lookup,
      env,
      "antigravity",
    );
    expect(startEmpty).toMatchObject({
      outcome: "skipped",
      stdout: "{}\n",
      hits: 0,
    });
    expect(lookup).toHaveBeenCalledTimes(0);

    // Trivial acknowledgement <= 6 chars without memory intent is skipped cleanly.
    const trivialAck = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-b",
        invocationNum: 0,
        initialNumSteps: 1,
        workspacePaths: ["/work/app"],
        lastUserInput: "继续",
      }),
      lookup,
      env,
      "antigravity",
    );
    expect(trivialAck).toMatchObject({ outcome: "skipped", stdout: "{}\n" });
    expect(lookup).toHaveBeenCalledTimes(0);

    // Turn 1, invocationNum=0, initialNumSteps=1 -> injects
    const turn1Step0 = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-b",
        invocationNum: 0,
        initialNumSteps: 1,
        workspacePaths: ["/work/app"],
        lastUserInput: "继续修复刚才的报错",
      }),
      lookup,
      env,
      "antigravity",
    );
    expect(turn1Step0.outcome).toBe("injected");
    expect(lookup).toHaveBeenCalledTimes(1);

    // Same turn tool loop (invocationNum=1,2, even when initialNumSteps increases!) -> skipped
    for (const [invocationNum, initialNumSteps] of [
      [1, 1],
      [2, 5],
      [0, 8],
    ] as const) {
      const loopStep = await runAutoRecall(
        JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: "conv-b",
          invocationNum,
          initialNumSteps,
          workspacePaths: ["/work/app"],
          lastUserInput: "  继续修复刚才的报错  ",
        }),
        lookup,
        env,
        "antigravity",
      );
      expect(loopStep).toMatchObject({ outcome: "skipped", stdout: "{}\n" });
    }
    expect(lookup).toHaveBeenCalledTimes(1);

    // Different user prompt with new memory -> MUST inject!
    lookup.mockResolvedValueOnce(
      receipt([{ id: "mem-2", content: "检查 deploy.sh 与锁文件", host: "antigravity" }]),
    );
    const nextPrompt = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-b",
        invocationNum: 0,
        initialNumSteps: 9,
        workspacePaths: ["/work/app"],
        lastUserInput: "检查部署脚本是否需要同步更新",
      }),
      lookup,
      env,
      "antigravity",
    );
    expect(nextPrompt.outcome).toBe("injected");
    expect(lookup).toHaveBeenCalledTimes(2);

    // Turn 2 step 1 -> skipped
    const turn2Step1 = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-b",
        invocationNum: 1,
        initialNumSteps: 10,
        workspacePaths: ["/work/app"],
        lastUserInput: "检查部署脚本是否需要同步更新",
      }),
      lookup,
      env,
      "antigravity",
    );
    expect(turn2Step1).toMatchObject({ outcome: "skipped", stdout: "{}\n" });
    expect(lookup).toHaveBeenCalledTimes(2);

    // Case 2: SessionStart WITH non-empty lastUserInput injects once and dedupes turn 1 PreInvocation.
    const startWithPrompt = await runAutoRecall(
      JSON.stringify({
        hookEventName: "SessionStart",
        conversationId: "conv-a",
        workspacePaths: ["/work/app"],
        lastUserInput: "优化构建速度",
      }),
      lookup,
      env,
      "antigravity",
    );
    expect(startWithPrompt.outcome).toBe("injected");
    expect(lookup).toHaveBeenCalledTimes(3);

    const preSamePrompt = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-a",
        invocationNum: 0,
        initialNumSteps: 1,
        workspacePaths: ["/work/app"],
        lastUserInput: "优化构建速度",
      }),
      lookup,
      env,
      "antigravity",
    );
    expect(preSamePrompt).toMatchObject({ outcome: "skipped", stdout: "{}\n" });
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("enforces 0-indexed invocationNum > 0 fallback when conversationId or dataDir is absent, and falls back to MEMCLOUD_DATA_DIR / HOME", async () => {
    const lookup = vi.fn(async () => receipt());

    // Missing ONE_MEMORY_DATA_DIR / MEMCLOUD_DATA_DIR / HOME -> dedupePath is null, invocationNum > 0 skips step 1!
    const step0 = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-no-dir",
        invocationNum: 0,
        lastUserInput: "查询上次部署端口",
      }),
      lookup,
      {},
      "antigravity",
    );
    expect(step0.outcome).toBe("injected");
    expect(lookup).toHaveBeenCalledTimes(1);

    const step1 = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-no-dir",
        invocationNum: 1,
        lastUserInput: "查询上次部署端口",
      }),
      lookup,
      {},
      "antigravity",
    );
    expect(step1).toMatchObject({ outcome: "skipped", stdout: "{}\n" });
    expect(lookup).toHaveBeenCalledTimes(1);

    // Absent conversationId with valid dataDir also uses 0-indexed invocationNum > 0.
    const dataDir = await makeDataDir();
    const noConv0 = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        invocationNum: 0,
        lastUserInput: "查询上次部署端口",
      }),
      lookup,
      { MEMCLOUD_DATA_DIR: dataDir },
      "antigravity",
    );
    expect(noConv0.outcome).toBe("injected");
    const noConv1 = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        invocationNum: 1,
        lastUserInput: "查询上次部署端口",
      }),
      lookup,
      { MEMCLOUD_DATA_DIR: dataDir },
      "antigravity",
    );
    expect(noConv1).toMatchObject({ outcome: "skipped", stdout: "{}\n" });

    // MEMCLOUD_DATA_DIR and HOME fallbacks persist shards cleanly.
    const homeFallback = await makeDataDir();
    const viaHome1 = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-home-fallback",
        invocationNum: 0,
        initialNumSteps: 0,
        lastUserInput: "home check",
      }),
      lookup,
      { HOME: homeFallback },
      "antigravity",
    );
    expect(viaHome1.outcome).toBe("injected");
    const viaHome2 = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-home-fallback",
        invocationNum: 1,
        initialNumSteps: 0,
        lastUserInput: "home check",
      }),
      lookup,
      { HOME: homeFallback },
      "antigravity",
    );
    expect(viaHome2).toMatchObject({ outcome: "skipped", stdout: "{}\n" });
  });

  it("caches empty results silently and does not cache timeout or unavailable failures", async () => {
    const dataDir = await makeDataDir();
    const env = { ONE_MEMORY_DATA_DIR: dataDir };

    const emptyLookup = vi.fn(async () => receipt([]));
    const emptyFirst = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-empty",
        invocationNum: 0,
        lastUserInput: "无历史话题",
      }),
      emptyLookup,
      env,
      "antigravity",
    );
    expect(emptyFirst).toMatchObject({ outcome: "empty", stdout: "{}\n" });
    const emptySecond = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-empty",
        invocationNum: 1,
        lastUserInput: "无历史话题",
      }),
      emptyLookup,
      env,
      "antigravity",
    );
    expect(emptySecond).toMatchObject({ outcome: "skipped", stdout: "{}\n" });
    expect(emptyLookup).toHaveBeenCalledTimes(1);

    const failThenOk = vi
      .fn<() => Promise<{ stdout: string; exitCode: number }>>()
      .mockResolvedValueOnce({ exitCode: 4, stdout: "broker offline" })
      .mockResolvedValueOnce(receipt());
    const failed = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-recover",
        invocationNum: 0,
        lastUserInput: "恢复查询",
      }),
      failThenOk,
      env,
      "antigravity",
    );
    expect(failed).toMatchObject({ outcome: "unavailable", stdout: "{}\n" });
    expect(failed.stdout).not.toContain("没有读取到记忆");

    const recovered = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-recover",
        invocationNum: 0,
        lastUserInput: "恢复查询",
      }),
      failThenOk,
      env,
      "antigravity",
    );
    expect(recovered.outcome).toBe("injected");
    expect(failThenOk).toHaveBeenCalledTimes(2);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let notifyStarted: (() => void) | undefined;
    const waitLookup = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const pending = runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-timeout",
        invocationNum: 0,
        lastUserInput: "超时测试",
      }),
      () => {
        notifyStarted?.();
        return new Promise(() => {});
      },
      env,
      "antigravity",
    );
    await waitLookup;
    await vi.advanceTimersByTimeAsync(3300);
    const timedOut = await pending;
    expect(timedOut).toMatchObject({ outcome: "timeout", stdout: "{}\n" });
    vi.useRealTimers();
    expect(await hasRecentAutoRecall(dataDir, "conv-timeout", "超时测试")).toBe(
      false,
    );

    // SessionStart timeout/unavailable must NOT lock out the immediate PreInvocation turn
    const startFailThenOk = vi
      .fn<() => Promise<{ stdout: string; exitCode: number }>>()
      .mockResolvedValueOnce({
        exitCode: 4,
        stdout: JSON.stringify({ state: "timeout", reason: "timeout" }),
      })
      .mockResolvedValueOnce(receipt());
    const startFail = await runAutoRecall(
      JSON.stringify({
        hookEventName: "SessionStart",
        conversationId: "conv-start-recover",
        workspacePaths: ["/work/app"],
        lastUserInput: "继续修复测试",
      }),
      startFailThenOk,
      env,
      "antigravity",
    );
    expect(startFail).toMatchObject({ outcome: "timeout", stdout: "{}\n" });
    const immediatePre = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-start-recover",
        invocationNum: 0,
        workspacePaths: ["/work/app"],
        lastUserInput: "继续修复测试",
      }),
      startFailThenOk,
      env,
      "antigravity",
    );
    expect(immediatePre.outcome).toBe("injected");
    expect(startFailThenOk).toHaveBeenCalledTimes(2);
  });

  it("uses per-conversation SHA-256 shards with 0700/0600 modes, self-heals corrupt JSON, resists symlinks, avoids concurrent lost-update, and enforces 512 LRU", async () => {
    const dataDir = await makeDataDir();
    const secretConv = "conv-secret-id-9999";
    const secretPrompt = "my private secret prompt content";
    const baseTime = 1_700_000_000_000;

    await recordAutoRecallDedupe(dataDir, secretConv, secretPrompt, baseTime);
    const shardDir = dedupeDirPath(dataDir);
    const file = dedupeFilePath(dataDir, secretConv);
    expect(shardDir).not.toBeNull();
    expect(file).not.toBeNull();
    if (!shardDir || !file) throw new Error("expected shard paths");

    expect(path.basename(file)).toBe(`${sha256Hex(secretConv)}.json`);
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain(secretConv);
    expect(raw).not.toContain(secretPrompt);
    expect(raw).toContain(sha256Hex(secretPrompt));

    if (process.platform !== "win32") {
      expect((await lstat(shardDir)).mode & 0o777).toBe(0o700);
      expect((await lstat(file)).mode & 0o777).toBe(0o600);
    }

    // Turn TTL expiration after TURN_DEDUPE_TTL_MS (10m), while session seenMemoryIds last 7d
    expect(
      await hasRecentAutoRecall(
        dataDir,
        secretConv,
        secretPrompt,
        baseTime + TURN_DEDUPE_TTL_MS,
      ),
    ).toBe(true);
    expect(
      await hasRecentAutoRecall(
        dataDir,
        secretConv,
        secretPrompt,
        baseTime + TURN_DEDUPE_TTL_MS + 1,
      ),
    ).toBe(false);
    expect(
      await readSessionRecallState(
        dataDir,
        secretConv,
        baseTime + DEDUPE_TTL_MS,
      ),
    ).toMatchObject({ turnValid: false });

    // Corrupt JSON fails open AND self-heals on next write!
    await writeFile(file, "{corrupt json", { mode: 0o600 });
    expect(
      await hasRecentAutoRecall(dataDir, secretConv, secretPrompt, baseTime),
    ).toBe(false);
    await recordAutoRecallDedupe(dataDir, secretConv, "healed-token", baseTime);
    expect(
      await hasRecentAutoRecall(dataDir, secretConv, "healed-token", baseTime),
    ).toBe(true);

    // Symlink shard fails open and is never overwritten
    const symlinkConv = "conv-symlink";
    const symlinkTarget = path.join(dataDir, "outside.txt");
    await writeFile(symlinkTarget, "do-not-touch");
    const symlinkShard = dedupeFilePath(dataDir, symlinkConv);
    if (!symlinkShard) throw new Error("expected symlink shard path");
    await symlink(symlinkTarget, symlinkShard);
    expect(
      await hasRecentAutoRecall(dataDir, symlinkConv, "tok", baseTime),
    ).toBe(false);
    await recordAutoRecallDedupe(dataDir, symlinkConv, "tok", baseTime);
    expect(await readFile(symlinkTarget, "utf8")).toBe("do-not-touch");
    await rm(symlinkShard);

    // Concurrent multi-session Swarm writes have zero lost-updates
    const concurrentIds = Array.from(
      { length: 24 },
      (_, idx) => `swarm-${idx}`,
    );
    await Promise.all(
      concurrentIds.map((id) =>
        recordAutoRecallDedupe(dataDir, id, `prompt-${id}`, baseTime + 50),
      ),
    );
    for (const id of concurrentIds) {
      expect(
        await hasRecentAutoRecall(dataDir, id, `prompt-${id}`, baseTime + 50),
      ).toBe(true);
    }

    // 512-file mtime LRU bound
    const lruDir = await makeDataDir();
    const lruShardDir = dedupeDirPath(lruDir);
    if (!lruShardDir) throw new Error("expected lru shard dir");
    await mkdir(lruShardDir, { recursive: true, mode: 0o700 });
    for (let index = 0; index < DEDUPE_MAX_ENTRIES + 10; index += 1) {
      await recordAutoRecallDedupe(
        lruDir,
        `conv-${index}`,
        `prompt-${index}`,
        baseTime + index * 1000,
      );
    }
    const files = (await readdir(lruShardDir)).filter((name) =>
      name.endsWith(".json"),
    );
    expect(files.length).toBeLessThanOrEqual(DEDUPE_MAX_ENTRIES);
    expect(
      await hasRecentAutoRecall(
        lruDir,
        "conv-0",
        "prompt-0",
        baseTime + (DEDUPE_MAX_ENTRIES + 10) * 1000,
      ),
    ).toBe(false);
    expect(
      await hasRecentAutoRecall(
        lruDir,
        `conv-${DEDUPE_MAX_ENTRIES + 9}`,
        `prompt-${DEDUPE_MAX_ENTRIES + 9}`,
        baseTime + (DEDUPE_MAX_ENTRIES + 10) * 1000,
      ),
    ).toBe(true);
  }, 15_000);

  it("runs recall-cli.cjs --inject antigravity end-to-end with 0-indexed invocationNum", async () => {
    const dataDir = await makeDataDir();
    const service = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          results: [{ id: "cloud-1", content: "默认使用简体中文" }],
        }),
      );
    });
    await new Promise<void>((resolve) =>
      service.listen(0, "127.0.0.1", resolve),
    );
    cleanups.push(async () => {
      service.closeAllConnections();
      await new Promise<void>((resolve) => service.close(() => resolve()));
    });
    const origin = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(dataDir, "cloud-credential.json"),
      JSON.stringify({ base_url: origin, device_token: ["fixture", "token"].join("-") }),
      { mode: 0o600 },
    );

    const recallCli = path.join(import.meta.dirname, "../dist/recall-cli.cjs");
    const runHook = (stdinPayload: string) =>
      new Promise<{ code: number | null; stdout: string }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            [recallCli, "--inject", "antigravity"],
            {
              stdio: ["pipe", "pipe", "pipe"],
              env: {
                ...process.env,
                ONE_MEMORY_CLOUD_BASE_URL: origin,
                ONE_MEMORY_DATA_DIR: dataDir,
                MEMCLOUD_DEVICE_TOKEN: "",
              },
            },
          );
          let stdout = "";
          child.stdout.on("data", (chunk) => {
            stdout += chunk.toString();
          });
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, stdout }));
          child.stdin.end(stdinPayload);
        },
      );

    const first = await runHook(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "e2e-conv",
        invocationNum: 0,
        initialNumSteps: 1,
        workspacePaths: ["/work/demo"],
        lastUserInput: "检查偏好",
      }),
    );
    expect(first.code).toBe(0);
    const parsedFirst = JSON.parse(first.stdout) as {
      injectSteps: Array<{ systemMessage: { systemMessage: string } }>;
    };
    expect(parsedFirst.injectSteps[0].systemMessage.systemMessage).toContain(
      "默认使用简体中文",
    );

    // Same turn step 1 deduplicates silently to {}\n
    const second = await runHook(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "e2e-conv",
        invocationNum: 1,
        initialNumSteps: 1,
        workspacePaths: ["/work/demo"],
        lastUserInput: "检查偏好",
      }),
    );
    expect(second).toEqual({ code: 0, stdout: "{}\n" });

    // Oversized input returns {}\n exit 0
    const oversized = await runHook("x".repeat(65 * 1024));
    expect(oversized).toEqual({ code: 0, stdout: "{}\n" });
  });

  it("unconditionally skips invocationNum > 0 even after invocation 0 failed or timed out", async () => {
    const dataDir = await makeDataDir();
    const lookup = vi.fn(async () => ({ exitCode: 4, stdout: "" }));
    const step0 = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-retry-storm",
        invocationNum: 0,
        workspacePaths: ["/work/app"],
        lastUserInput: "继续修复刚才的报错",
      }),
      lookup,
      { ONE_MEMORY_DATA_DIR: dataDir },
      "antigravity",
    );
    expect(step0).toMatchObject({ outcome: "unavailable", stdout: "{}\n" });
    const step1 = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-retry-storm",
        invocationNum: 1,
        workspacePaths: ["/work/app"],
        lastUserInput: "继续修复刚才的报错",
      }),
      lookup,
      { ONE_MEMORY_DATA_DIR: dataDir },
      "antigravity",
    );
    expect(step1).toMatchObject({ outcome: "skipped", stdout: "{}\n" });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("skips generic follow-ups such as '接下来如何验证'", async () => {
    const dataDir = await makeDataDir();
    const lookup = vi.fn(async () => receipt());
    for (const phrase of ["接下来如何验证", "怎么验证", "what's next?"]) {
      const res = await runAutoRecall(
        JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: "conv-followup",
          invocationNum: 0,
          workspacePaths: ["/work/app"],
          lastUserInput: phrase,
        }),
        lookup,
        { ONE_MEMORY_DATA_DIR: dataDir },
        "antigravity",
      );
      expect(res).toMatchObject({ outcome: "skipped", stdout: "{}\n" });
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("suppresses identical memories and repeated profile summaries across turns in the same session, while injecting updates", async () => {
    const dataDir = await makeDataDir();
    const env = { ONE_MEMORY_DATA_DIR: dataDir };
    let currentHits = [
      {
        id: "mem-1",
        category: "preference",
        content: "前端使用 pnpm 与 TypeScript",
        score: 0.85,
      },
    ];
    const lookup = vi.fn(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        state: "ok",
        profile_summary: "独立开发者",
        hits: currentHits,
      }),
    }));

    const turn1 = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-session-dedupe",
        invocationNum: 0,
        workspacePaths: ["/work/app"],
        lastUserInput: "继续修复前端测试",
      }),
      lookup,
      env,
      "antigravity",
    );
    expect(turn1.outcome).toBe("injected");
    expect(turn1.stdout).not.toContain("用户画像");
    expect(turn1.stdout).not.toContain("独立开发者");
    expect(turn1.stdout).toContain("前端使用 pnpm 与 TypeScript");

    // Turn 2 (new prompt, same session): identical hit is suppressed
    const turn2Same = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-session-dedupe",
        invocationNum: 0,
        workspacePaths: ["/work/app"],
        lastUserInput: "检查一下打包配置",
      }),
      lookup,
      env,
      "antigravity",
    );
    expect(turn2Same).toMatchObject({ outcome: "empty", stdout: "{}\n" });

    // Turn 3: content of mem-1 updated -> injects updated memory without profile
    currentHits = [
      {
        id: "mem-1",
        category: "preference",
        content: "前端改用 bun 与 TypeScript",
        score: 0.88,
      },
    ];
    const turn3Updated = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-session-dedupe",
        invocationNum: 0,
        workspacePaths: ["/work/app"],
        lastUserInput: "现在脚本怎么跑",
      }),
      lookup,
      env,
      "antigravity",
    );
    expect(turn3Updated.outcome).toBe("injected");
    expect(turn3Updated.stdout).toContain("前端改用 bun 与 TypeScript");
    expect(turn3Updated.stdout).not.toContain("独立开发者");
  });

  it("skips same-session interruption/resume nudges while keeping explicit cross-session resume tasks", async () => {
    const dataDir = await makeDataDir();
    const lookup = vi.fn(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        state: "ok",
        hits: [
          {
            id: "mem-login",
            category: "plan",
            content: "登录模块统一迁移到 PKCE 流程",
            score: 0.86,
          },
        ],
      }),
    }));

    for (const nudge of [
      "任务中断了，继续",
      "任务中断了继续",
      "中断了，继续",
      "interrupted, continue",
    ]) {
      const skipped = await runAutoRecall(
        JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: "conv-resume-skip",
          invocationNum: 0,
          workspacePaths: ["/work/app"],
          lastUserInput: nudge,
        }),
        lookup,
        { ONE_MEMORY_DATA_DIR: dataDir },
        "antigravity",
      );
      expect(skipped).toMatchObject({ outcome: "skipped", stdout: "{}\n" });
    }
    expect(lookup).not.toHaveBeenCalled();

    const explicit = await runAutoRecall(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-resume-skip",
        invocationNum: 0,
        workspacePaths: ["/work/app"],
        lastUserInput: "继续上次未完成的登录重构",
      }),
      lookup,
      { ONE_MEMORY_DATA_DIR: dataDir },
      "antigravity",
    );
    expect(explicit.outcome).toBe("injected");
    expect(explicit.stdout).toContain("登录模块统一迁移到 PKCE 流程");
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});
