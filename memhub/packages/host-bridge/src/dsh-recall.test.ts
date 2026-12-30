import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  type DshRecallPluginOptions,
  renderDshRecallPlugin,
} from "./dsh-recall.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

type Message = {
  id: string;
  role: string;
  content: Array<{ type: string; text?: string }>;
  source: { kind: string };
};
type Decision = {
  kind: string;
  messages: Message[];
  startsRequestSeries?: boolean;
};
type Payload = {
  messages: Message[];
  signal: AbortSignal;
  agent: { session: { id: string } };
};
type Listener = (
  input: Payload,
  next: () => Promise<Decision>,
) => Promise<Decision>;

async function fixture(
  body?: string,
  extra: Partial<DshRecallPluginOptions> = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "memory-cloud-dsh-"));
  roots.push(root);
  const logPath = path.join(root, "requests.jsonl");
  const cliPath = path.join(root, "recall cli 'quoted'.mjs");
  await writeFile(
    cliPath,
    `
import { appendFileSync } from "node:fs";
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const input = JSON.parse(raw);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({input, args: process.argv.slice(2),
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    key.startsWith("ONE_MEMORY_") || key === "MEMCLOUD_CLOUD_URL"))}) + "\\n");
${
  body ??
  `console.log(JSON.stringify({hookSpecificOutput: {
  hookEventName: "UserPromptSubmit", additionalContext: "记忆：页面使用深绿色。"}}));`
}
`,
  );
  const source = renderDshRecallPlugin({
    runtimeCommand: process.execPath,
    recallCliPath: cliPath,
    discoveryPath: path.join(root, "broker.json"),
    credentialFile: path.join(root, "host-credential.json"),
    dataDir: path.join(root, "data"),
    ...extra,
  });
  const pluginPath = path.join(root, "memory-cloud-recall.mjs");
  await writeFile(pluginPath, source);
  const plugin = await import(
    /* @vite-ignore */ pathToFileURL(pluginPath).href
  );
  let listener: Listener | undefined;
  plugin.apply({
    on(event: string, callback: Listener) {
      expect(event).toBe("agent/pre-step");
      listener = callback;
    },
    workingDirectory: { get: () => root },
  });
  const user: Message = {
    id: "user-1",
    role: "user",
    source: { kind: "user" },
    content: [{ type: "text", text: "帮我设计这个页面。" }],
  };
  const payload: Payload = {
    messages: [user],
    signal: new AbortController().signal,
    agent: { session: { id: "dsh-fixture-session" } },
  };
  const decision = {
    kind: "enter",
    messages: [user],
    startsRequestSeries: true,
  };
  async function run(input = payload, output = decision) {
    return listener!(input, async () => output);
  }
  async function calls() {
    try {
      return (await readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  }
  return { root, plugin, source, user, payload, decision, run, calls };
}

describe("DeepSeek native pre-step recall plugin", () => {
  it("recalls ordinary submitted text in a fresh CLI process before returning model context", async () => {
    const f = await fixture();
    expect(f.plugin.inject).toEqual(["workingDirectory"]);
    const result = await f.run();
    expect(result.startsRequestSeries).toBe(true);
    expect(result.messages[0]).toBe(f.user);
    expect(f.decision.messages).toEqual([f.user]);
    expect(result.messages[1]).toMatchObject({
      role: "user",
      source: { kind: "memory-cloud-auto-recall", form: "recall" },
      content: [{ type: "text", text: "记忆：页面使用深绿色。" }],
    });
    expect(result.messages[1].id).not.toBe(f.user.id);
    expect(Object.isFrozen(result.messages[1].content)).toBe(true);
    expect(await f.calls()).toEqual([
      expect.objectContaining({
        input: {
          hook_event_name: "UserPromptSubmit",
          prompt: "帮我设计这个页面。",
          cwd: f.root,
          session_id: "dsh-fixture-session",
        },
        args: ["--inject", "deepseek-harness"],
        env: expect.objectContaining({
          ONE_MEMORY_HOST_ID: "deepseek-harness",
          ONE_MEMORY_CLOUD_BASE_URL: "",
          ONE_MEMORY_BROKER_DISCOVERY: path.join(f.root, "broker.json"),
          ONE_MEMORY_HOST_CREDENTIAL_FILE: path.join(
            f.root,
            "host-credential.json",
          ),
        }),
      }),
    ]);
  });

  it("uses the last actual user input without recursively querying injected memory", async () => {
    const f = await fixture();
    const latest = {
      ...f.user,
      id: "user-2",
      content: [{ type: "text", text: "继续完成" }],
    };
    const context = {
      ...f.user,
      id: "memory-1",
      source: { kind: "runtime-context" },
    };
    const messages = [f.user, latest, context];
    const result = await f.run(
      { ...f.payload, messages },
      { ...f.decision, messages },
    );
    expect((await f.calls())[0].input.prompt).toBe("继续完成");
    const continuation = { ...f.decision, messages: [result.messages.at(-1)!] };
    expect(
      await f.run(
        { ...f.payload, messages: continuation.messages },
        continuation,
      ),
    ).toBe(continuation);
    expect((await f.calls()).length).toBe(1);
  });

  it("preserves rejected, withdrawn, cancelled and image-only input without spawning recall", async () => {
    const f = await fixture();
    const rejected = { ...f.decision, kind: "reject" };
    expect(await f.run(f.payload, rejected)).toBe(rejected);
    const withdrawn = { ...f.decision, messages: [] };
    expect(await f.run(f.payload, withdrawn)).toBe(withdrawn);
    const cancelled = { ...f.payload, signal: AbortSignal.abort() };
    expect(await f.run(cancelled)).toBe(f.decision);
    const image = { ...f.user, content: [{ type: "image" }] };
    const images = { ...f.decision, messages: [image] };
    expect(await f.run({ ...f.payload, messages: [image] }, images)).toBe(
      images,
    );
    expect(await f.calls()).toEqual([]);
  });

  it.each([
    "process.exit(1);",
    "console.log('not JSON');",
    "console.log('{}');",
    "console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'Stop',additionalContext:'wrong event'}}));",
  ])("fails open on invalid or failed recall: %s", async (body) => {
    const f = await fixture(body);
    expect(await f.run()).toBe(f.decision);
  });

  it("cancels the subprocess and preserves the host decision", async () => {
    const f = await fixture("setInterval(() => {}, 1000);");
    const controller = new AbortController();
    const pending = f.run({ ...f.payload, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    expect(await pending).toBe(f.decision);
  });

  it("configures a 19500ms shell safety timeout without killing valid 15s recalls", async () => {
    const pluginSource = renderDshRecallPlugin({
      runtimeCommand: process.execPath,
      recallCliPath: path.join(process.cwd(), "dist", "recall-cli.cjs"),
    });
    expect(pluginSource).toContain("timeout: 19500");
  });

  it("passes origin and data location to the credential reader without embedding a token", async () => {
    const f = await fixture(undefined, {
      cloud: { baseUrl: "https://memory.example.test" },
    });
    await f.run();
    const [{ env }] = await f.calls();
    expect(env.ONE_MEMORY_CLOUD_BASE_URL).toBe("https://memory.example.test");
    expect(env.ONE_MEMORY_CLOUD_CREDENTIAL_BACKEND).toBe("system");
    expect(env.ONE_MEMORY_DATA_DIR).toBe(path.join(f.root, "data"));
    expect(f.source).not.toContain("MEMCLOUD_DEVICE_TOKEN");
  });
});
