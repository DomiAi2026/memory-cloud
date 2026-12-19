import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
  ncodeExtension,
  openCodePlugin,
  piExtension,
} from "./capture-extensions.js";
import type { RecallRuntime } from "./recall-installer.js";

const runtime: RecallRuntime = {
  runtimeCommand: "/runtime/node",
  mcpEntryPath: "/runtime/bridge/mcp.cjs",
  recallCliPath: "/runtime/bridge/recall-cli.cjs",
  captureCommand: "/runtime/core/one-memory",
  discoveryPath: "/private/broker.json",
  credentialFile: "/private/credential.json",
  dataDir: "/private/data",
};
const memory =
  "<memhub_memory_context>Use pnpm for this project.</memhub_memory_context>";
const result = (content: unknown = memory) => ({
  status: 0,
  stdout: JSON.stringify({
    hookSpecificOutput: { additionalContext: content },
  }),
});

type SpawnOptions = {
  input: string;
  env: Record<string, string>;
  timeout: number;
  stdio?: string[];
  detached?: boolean;
};
type Spawn = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => unknown;
type Callback = (...args: any[]) => any;

const MOCK_REGISTRY_KEY = "__memcloudCaptureExtMocks";
let loaderDir: string | undefined;
let loaderSeq = 0;

function getMockRegistry(): Map<string, Record<string, unknown>> {
  const scope = globalThis as Record<string, unknown>;
  if (!(scope[MOCK_REGISTRY_KEY] instanceof Map)) {
    scope[MOCK_REGISTRY_KEY] = new Map<string, Record<string, unknown>>();
  }
  return scope[MOCK_REGISTRY_KEY] as Map<string, Record<string, unknown>>;
}

afterAll(async () => {
  if (loaderDir) {
    await rm(loaderDir, { recursive: true, force: true });
    loaderDir = undefined;
  }
  delete (globalThis as Record<string, unknown>)[MOCK_REGISTRY_KEY];
});

async function load(
  source: string,
  mockRun: Spawn,
  extra: { onUnref?: () => void } = {},
): Promise<Callback> {
  const execFile = (
    command: string,
    args: string[],
    options: Omit<SpawnOptions, "input">,
    cb: (error: Error | null, stdout: string) => void,
  ) => {
    let input = "";
    const child = {
      stdin: {
        on: () => child.stdin,
        end: (data = "") => {
          input += String(data);
          queueMicrotask(() => {
            try {
              const res = mockRun(command, args, { ...options, input }) as {
                status?: number | null;
                stdout?: string;
                error?: Error;
              };
              if (res?.error) cb(res.error, res.stdout ?? "");
              else if (res?.status && res.status !== 0)
                cb(new Error(`exit:${res.status}`), res.stdout ?? "");
              else cb(null, res?.stdout ?? "");
            } catch (err) {
              cb(err instanceof Error ? err : new Error(String(err)), "");
            }
          });
        },
      },
      kill: () => {},
    };
    return child;
  };
  const spawn = (
    command: string,
    args: string[],
    options: Omit<SpawnOptions, "input">,
  ) => {
    let input = "";
    const child = {
      on: () => child,
      stdin: {
        on: () => child.stdin,
        end: (data = "") => {
          input += String(data);
          mockRun(command, args, { ...options, input });
        },
      },
      unref: () => {
        extra.onUnref?.();
      },
    };
    return child;
  };
  if (!loaderDir) {
    loaderDir = await mkdtemp(path.join(os.tmpdir(), "om-capture-ext-"));
  }
  const id = `ext-${++loaderSeq}`;
  getMockRegistry().set(id, { execFile, spawn, spawnSync: mockRun });
  const bridgePath = path.join(loaderDir, `${id}-bridge.mjs`);
  const extPath = path.join(loaderDir, `${id}.mjs`);
  await writeFile(
    bridgePath,
    `const active = globalThis[${JSON.stringify(MOCK_REGISTRY_KEY)}].get(${JSON.stringify(id)});\n` +
      `export const execFile = (...args) => active.execFile(...args);\n` +
      `export const spawn = (...args) => active.spawn(...args);\n` +
      `export const spawnSync = (...args) => active.spawnSync(...args);\n`,
  );
  const patchedSource = source.replace(
    'import { execFile, spawn, spawnSync } from "node:child_process";',
    `import { execFile, spawn, spawnSync } from ${JSON.stringify(pathToFileURL(bridgePath).href)};`,
  );
  if (patchedSource === source) {
    throw new Error("Expected node:child_process import in extension source");
  }
  await writeFile(extPath, patchedSource);
  const mod = (await import(/* @vite-ignore */ pathToFileURL(extPath).href)) as {
    default: Callback;
  };
  return mod.default;
}

async function extension(
  source: string,
  mockRun: Spawn,
  extra: { onUnref?: () => void } = {},
) {
  const handlers: Record<string, Callback> = {};
  (await load(source, mockRun, extra))({
    on: (event: string, callback: Callback) => {
      handlers[event] = callback;
    },
  });
  return handlers;
}

const ctx = {
  cwd: "/project",
  sessionManager: {
    getSessionFile: () => "/sessions/pi.jsonl",
    getSessionId: () => "session-1",
  },
};

describe("native before-agent extensions", () => {
  it("Pi recalls an ordinary task before returning a hidden native message and notifies sync on turn_end non-blockingly", async () => {
    const spawn = vi.fn<Spawn>(() => result());
    const unref = vi.fn();
    const hooks = await extension(piExtension(runtime), spawn, { onUnref: unref });
    expect(hooks.before_agent_start({ prompt: "继续完成登录页" }, ctx)).toEqual(
      {
        message: {
          customType: "memory-cloud",
          content: memory,
          display: false,
        },
      },
    );
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0].slice(0, 2)).toEqual([
      runtime.runtimeCommand,
      [runtime.recallCliPath, "--inject", "pi"],
    ]);
    expect(JSON.parse(spawn.mock.calls[0][2].input)).toEqual({
      hook_event_name: "UserPromptSubmit",
      prompt: "继续完成登录页",
      cwd: "/project",
      session_id: "/sessions/pi.jsonl",
    });
    hooks.turn_end({ message: { role: "assistant", content: "Done" } }, ctx);
    expect(spawn.mock.calls[1].slice(0, 2)).toEqual([
      runtime.runtimeCommand,
      [runtime.recallCliPath, "--sync-notify", "pi"],
    ]);
    expect(spawn.mock.calls[1][2].detached).toBe(true);
    expect(unref).toHaveBeenCalledTimes(1);
    expect(JSON.parse(spawn.mock.calls[1][2].input)).toEqual({
      hook_event_name: "turn_end",
      session_id: "/sessions/pi.jsonl",
      cwd: "/project",
    });
  });

  it("NCode returns systemPrompt asynchronously and notifies sync on turn_end", async () => {
    const spawn = vi.fn<Spawn>(() => result());
    const unref = vi.fn();
    const hooks = await extension(ncodeExtension(runtime), spawn, { onUnref: unref });
    const nativeCtx = {
      ...ctx,
      sessionManager: { getSessionId: () => "ncode-1" },
    };
    expect(
      await hooks.before_agent_start(
        { prompt: "Fix login", systemPrompt: "Native rules" },
        nativeCtx,
      ),
    ).toEqual({ systemPrompt: `Native rules\n\n${memory}` });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0][1]).toEqual([
      runtime.recallCliPath,
      "--inject",
      "n-code",
    ]);
    expect(JSON.parse(spawn.mock.calls[0][2].input).session_id).toBe("ncode-1");
    hooks.turn_end({ message: { role: "assistant", content: "Done" } }, nativeCtx);
    expect(spawn.mock.calls[1].slice(0, 2)).toEqual([
      runtime.runtimeCommand,
      [runtime.recallCliPath, "--sync-notify", "n-code"],
    ]);
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it.each([piExtension, ncodeExtension])(
    "does not reuse old recall results across tasks",
    async (generate) => {
      const queries: string[] = [];
      const hooks = await extension(generate(runtime), (_command, args, options) => {
        if (args[0] === "capture") return { status: 0 };
        queries.push(JSON.parse(options.input).prompt);
        return queries.length === 1 ? result() : { status: 0, stdout: "" };
      });
      expect(
        await hooks.before_agent_start(
          { prompt: "First task", systemPrompt: "Base" },
          ctx,
        ),
      ).toBeDefined();
      expect(
        await hooks.before_agent_start(
          { prompt: "Different task", systemPrompt: "Base" },
          ctx,
        ),
      ).toBeUndefined();
      expect(queries).toEqual(["First task", "Different task"]);
    },
  );

  it.each([
    { status: 0, stdout: "" },
    { status: 0, stdout: "not JSON" },
    { status: 1, stdout: JSON.stringify(result()) },
    { status: null, error: new Error("timeout") },
    result({ unexpected: "object" }),
    result("x".repeat(48001)),
  ])("fails open on missing or invalid recall: %j", async (response) => {
    const hooks = await extension(piExtension(runtime), () => response);
    expect(
      hooks.before_agent_start({ prompt: "Build this" }, ctx),
    ).toBeUndefined();
  });

  it("capture failure still allows recall; blank prompts do not query", async () => {
    const spawn = vi.fn<Spawn>((_command, args) => {
      if (args[0] === "capture") throw new Error("capture offline");
      return result();
    });
    const hooks = await extension(piExtension(runtime), spawn);
    expect(
      hooks.before_agent_start({ prompt: "Build this" }, ctx),
    ).toBeDefined();
    hooks.before_agent_start({ prompt: "   " }, ctx);
    expect(
      spawn.mock.calls.filter(([, args]) => args[1] === "--inject"),
    ).toHaveLength(1);
  });
});

describe("OpenCode native hooks", () => {
  const user = (text: string) => ({
    message: { role: "user" },
    parts: [{ type: "text", text }],
  });

  it("injects the current user task before the model, preserves other system context and capture", async () => {
    const spawn = vi.fn<Spawn>(() => result());
    const hooks = await (await load(
      openCodePlugin(runtime),
      spawn,
    ))({ directory: "/opencode-project" });
    await hooks["chat.message"](
      { sessionID: "oc-1" },
      {
        ...user("Implement login"),
        parts: [
          ...user("Implement login").parts,
          { type: "tool", text: "tool secret" },
          { type: "text", text: "synthetic", synthetic: true },
        ],
      },
    );
    const output = { system: ["Original rules", "Other plugin context"] };
    await hooks["experimental.chat.system.transform"](
      { sessionID: "oc-1" },
      output,
    );
    expect(output.system).toEqual([
      "Original rules",
      "Other plugin context",
      memory,
    ]);
    expect(JSON.parse(spawn.mock.calls[0][2].input)).toEqual({
      hook_event_name: "UserPromptSubmit",
      prompt: "Implement login",
      cwd: "/opencode-project",
      session_id: "oc-1",
    });
    await hooks.event({
      event: {
        type: "message.part.updated",
        properties: {
          part: { sessionID: "oc-1", type: "text", text: "Assistant response" },
        },
      },
    });
    await hooks.event({
      event: {
        type: "session.status",
        properties: { sessionID: "oc-1", status: { type: "idle" } },
      },
    });
    expect(spawn.mock.calls[1].slice(0, 2)).toEqual([
      runtime.runtimeCommand,
      [runtime.recallCliPath, "--sync-notify", "opencode"],
    ]);
    expect(JSON.parse(spawn.mock.calls[1][2].input)).toEqual({
      hook_event_name: "session.status",
      status: "idle",
      session_id: "oc-1",
      directory: "/opencode-project",
    });
  });

  it("replaces the last task, including empty user input, without keeping old injected memory", async () => {
    const spawn = vi.fn<Spawn>(() => result());
    const hooks = await (await load(openCodePlugin(runtime), spawn))({});
    const output = { system: ["Base"] };
    await hooks["chat.message"]({ sessionID: "s" }, user("first"));
    await hooks["experimental.chat.system.transform"](
      { sessionID: "s" },
      output,
    );
    await hooks["chat.message"]({ sessionID: "s" }, user("second"));
    spawn.mockImplementationOnce(() => result("second memory"));
    await hooks["experimental.chat.system.transform"](
      { sessionID: "s" },
      output,
    );
    expect(output.system).toEqual(["Base", "second memory"]);
    await hooks["chat.message"]({ sessionID: "s" }, user(""));
    await hooks["experimental.chat.system.transform"](
      { sessionID: "s" },
      output,
    );
    expect(output.system).toEqual(["Base"]);
    expect(
      spawn.mock.calls.map(([, , options]) => JSON.parse(options.input).prompt),
    ).toEqual(["first", "second"]);
  });

  it("recovers only the latest user text for a resumed session and isolates sessions", async () => {
    const spawn = vi.fn<Spawn>(() => result());
    const messages = vi.fn(async (_options: unknown) => ({
      data: [
        { info: { role: "user" }, parts: user("old user").parts },
        { info: { role: "user" }, parts: user("current user").parts },
        {
          info: { role: "assistant" },
          parts: user("tool result must not query").parts,
        },
      ],
    }));
    const hooks = await (await load(
      openCodePlugin(runtime),
      spawn,
    ))({ client: { session: { messages } } });
    await hooks["chat.message"](
      { sessionID: "other" },
      user("unrelated session"),
    );
    await hooks["experimental.chat.system.transform"](
      { sessionID: "resumed" },
      { system: [] },
    );
    expect(JSON.parse(spawn.mock.calls[0][2].input).prompt).toBe(
      "current user",
    );
    expect(messages.mock.calls[0][0]).toMatchObject({
      path: { id: "resumed" },
      query: { limit: 50 },
    });
  });

  it("forgets event prompts at idle and reads the resumed task afresh", async () => {
    const spawn = vi.fn<Spawn>(() => result());
    const messages = vi.fn(async () => ({
      data: [{ info: { role: "user" }, parts: user("after resume").parts }],
    }));
    const hooks = await (await load(
      openCodePlugin(runtime),
      spawn,
    ))({ client: { session: { messages } } });
    await hooks["chat.message"]({ sessionID: "s" }, user("before idle"));
    await hooks.event({
      event: { type: "session.idle", properties: { sessionID: "s" } },
    });
    await hooks["experimental.chat.system.transform"](
      { sessionID: "s" },
      { system: [] },
    );
    const injectCall = spawn.mock.calls.find(
      (call) => Array.isArray(call[1]) && call[1].includes("--inject"),
    );
    expect(injectCall).toBeDefined();
    expect(JSON.parse(injectCall![2].input).prompt).toBe("after resume");
  });

  it("bounds a stalled session lookup and keeps existing system instructions on errors", async () => {
    vi.useFakeTimers();
    try {
      const spawn = vi.fn<Spawn>(() => {
        throw new Error("offline");
      });
      const hooks = await (await load(
        openCodePlugin(runtime),
        spawn,
      ))({ client: { session: { messages: () => new Promise(() => {}) } } });
      const output = { system: ["Base"] };
      const transform = hooks["experimental.chat.system.transform"](
        { sessionID: "s" },
        output,
      );
      await vi.advanceTimersByTimeAsync(500);
      await transform;
      expect(spawn).not.toHaveBeenCalled();
      await hooks["chat.message"]({ sessionID: "s" }, user("task"));
      await hooks["experimental.chat.system.transform"](
        { sessionID: "s" },
        output,
      );
      expect(output.system).toEqual(["Base"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("extension runtime transport", () => {
  it.each([piExtension, ncodeExtension, openCodePlugin])(
    "serializes transport locations and bounded execution, never credentials",
    async (generate) => {
      for (const cloud of [undefined, { baseUrl: "https://memory.example" }]) {
        const spawn = vi.fn<Spawn>(() => result());
        const source = generate({ ...runtime, cloud });
        if (generate === openCodePlugin) {
          const hooks = await (await load(source, spawn))({});
          await hooks["chat.message"](
            { sessionID: "s" },
            {
              message: { role: "user" },
              parts: [{ type: "text", text: "task" }],
            },
          );
          await hooks["experimental.chat.system.transform"](
            { sessionID: "s" },
            { system: [] },
          );
        } else {
          await (await extension(source, spawn)).before_agent_start(
            { prompt: "task", systemPrompt: "Base" },
            ctx,
          );
        }
        const options = spawn.mock.calls.find(
          ([, args]) => args[1] === "--inject",
        )![2];
        expect(options.timeout).toBeLessThanOrEqual(6000);
        if (options.stdio) {
          expect(options.stdio).toEqual(["pipe", "pipe", "ignore"]);
        }
        expect(options.env.ONE_MEMORY_DATA_DIR).toBe(runtime.dataDir);
        expect(options.env.ELECTRON_RUN_AS_NODE).toBe("1");
        expect(options.env.ONE_MEMORY_CLOUD_BASE_URL).toBe(
          cloud?.baseUrl ?? "",
        );
        if (cloud)
          expect(options.env.ONE_MEMORY_CLOUD_CREDENTIAL_BACKEND).toBe(
            "system",
          );
        else {
          expect(options.env.ONE_MEMORY_BROKER_DISCOVERY).toBe(
            runtime.discoveryPath,
          );
          expect(options.env.ONE_MEMORY_HOST_CREDENTIAL_FILE).toBe(
            runtime.credentialFile,
          );
        }
        expect(source).not.toContain("MEMCLOUD_DEVICE_TOKEN");
      }
    },
  );

  it("executes the generated module with a real child process using stdin and native result shape", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "memory-extension-"));
    try {
      const cli = path.join(dir, "recall.cjs");
      const plugin = path.join(dir, "extension.mjs");
      const receipt = path.join(dir, "receipt.json");
      await writeFile(
        cli,
        `const fs = require('node:fs');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ payload, args: process.argv.slice(2), dataDir: process.env.ONE_MEMORY_DATA_DIR }));
process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: 'native child memory' } }));`,
      );
      await writeFile(
        plugin,
        ncodeExtension({
          ...runtime,
          runtimeCommand: process.execPath,
          recallCliPath: cli,
          dataDir: dir,
        }),
      );
      const script = `import extension from ${JSON.stringify(pathToFileURL(plugin).href)};
let handler;
extension({ on: (name, callback) => { if (name === 'before_agent_start') handler = callback; } });
process.stdout.write(JSON.stringify(await handler({ prompt: 'ordinary task', systemPrompt: 'Native rules' }, { cwd: ${JSON.stringify(dir)}, sessionManager: { getSessionId: () => 'native-session' } })));`;
      const response = JSON.parse(
        execFileSync(process.execPath, ["--input-type=module", "-e", script], {
          encoding: "utf8",
        }),
      );
      expect(response).toEqual({
        systemPrompt: "Native rules\n\nnative child memory",
      });
      expect(JSON.parse(await readFile(receipt, "utf8"))).toEqual({
        payload: {
          hook_event_name: "UserPromptSubmit",
          prompt: "ordinary task",
          cwd: dir,
          session_id: "native-session",
        },
        args: ["--inject", "n-code"],
        dataDir: dir,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("caches OpenCode turn recall across repeated system.transform calls for the same prompt", async () => {
    const mockRun = vi.fn<Spawn>(() => result());
    const hooks = await (await load(openCodePlugin(runtime), mockRun))({
      directory: "/opencode-project",
    });
    await hooks["chat.message"](
      { sessionID: "oc-cache" },
      { message: { role: "user" }, parts: [{ type: "text", text: "同一轮查询" }] },
    );
    const out1 = { system: ["Base"] };
    const out2 = { system: ["Base"] };
    await hooks["experimental.chat.system.transform"](
      { sessionID: "oc-cache" },
      out1,
    );
    await hooks["experimental.chat.system.transform"](
      { sessionID: "oc-cache" },
      out2,
    );
    expect(
      mockRun.mock.calls.filter(([, args]) => args[1] === "--inject"),
    ).toHaveLength(1);
    expect(out1.system).toEqual(["Base", memory]);
    expect(out2.system).toEqual(["Base", memory]);
  });
});
