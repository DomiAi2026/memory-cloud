import { syncNotifyEnv } from "./auto-recall-hooks.js";
import { cloudEnv } from "./cloud-target.js";
import type { RecallRuntime } from "./recall-installer.js";

/** Generated modules run in the host, without a dependency on our package. */
function prelude(runtime: RecallRuntime, host: string): string {
  const recallEnvironment = {
    ELECTRON_RUN_AS_NODE: "1",
    MEMCLOUD_MANAGED_BY: "memory-cloud",
    ...(runtime.cloud
      ? cloudEnv(runtime.cloud)
      : {
          ONE_MEMORY_CLOUD_BASE_URL: "",
          ONE_MEMORY_BROKER_DISCOVERY: runtime.discoveryPath,
          ...(runtime.credentialFile
            ? { ONE_MEMORY_HOST_CREDENTIAL_FILE: runtime.credentialFile }
            : {}),
        }),
    ...(runtime.dataDir ? { ONE_MEMORY_DATA_DIR: runtime.dataDir } : {}),
  };
  const notifyEnvironment = syncNotifyEnv(runtime);
  return `// Memory Cloud: recall before the model runs; notify incremental file scan after turns.
import { execFile, spawn, spawnSync } from "node:child_process";

const recallCommand = ${JSON.stringify(runtime.runtimeCommand)};
const recallPath = ${JSON.stringify(runtime.recallCliPath ?? "")};
const recallEnvironment = ${JSON.stringify(recallEnvironment)};
const notifyEnvironment = ${JSON.stringify(notifyEnvironment)};

function recall(prompt, cwd, sessionId) {
  if (!recallPath || typeof prompt !== "string" || !prompt.trim()) return "";
  try {
    const result = spawnSync(recallCommand, [recallPath, "--inject", ${JSON.stringify(host)}], {
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt, cwd, session_id: sessionId }),
      encoding: "utf8", timeout: 19500, killSignal: "SIGKILL", maxBuffer: 65536,
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
      env: Object.assign({}, process.env, recallEnvironment),
    });
    if (result.error || result.status !== 0 || !result.stdout?.trim()) return "";
    const content = JSON.parse(result.stdout)?.hookSpecificOutput?.additionalContext;
    return typeof content === "string" && content.length <= 48000 ? content : "";
  } catch {
    return "";
  }
}

function recallAsync(prompt, cwd, sessionId) {
  if (!recallPath || typeof prompt !== "string" || !prompt.trim()) return Promise.resolve("");
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile(recallCommand, [recallPath, "--inject", ${JSON.stringify(host)}], {
        encoding: "utf8", timeout: 19500, killSignal: "SIGKILL", maxBuffer: 65536,
        windowsHide: true, env: Object.assign({}, process.env, recallEnvironment),
      }, (error, stdout) => {
        if (error || !stdout?.trim()) return resolve("");
        try {
          const content = JSON.parse(stdout)?.hookSpecificOutput?.additionalContext;
          resolve(typeof content === "string" && content.length <= 48000 ? content : "");
        } catch { resolve(""); }
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt, cwd, session_id: sessionId }));
    } catch {
      child?.kill("SIGKILL");
      resolve("");
    }
  });
}

function syncNotify(payload) {
  if (!recallPath) return;
  try {
    const child = spawn(recallCommand, [recallPath, "--sync-notify", ${JSON.stringify(host)}], {
      detached: true, stdio: ["pipe", "ignore", "ignore"], windowsHide: true,
      env: Object.assign({}, process.env, notifyEnvironment),
    });
    child.on("error", () => {});
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(payload));
    child.unref();
  } catch {
    // A sync notification failure must not stop the turn or prevent recall.
  }
}
`;
}

function beforeAgentExtension(
  runtime: RecallRuntime,
  host: "pi" | "n-code",
): string {
  const notifyAssistant = `
  pi.on("turn_end", (event, ctx) => {
    const cwd = ctx?.cwd ?? event?.cwd ?? event?.systemPromptOptions?.cwd;
    syncNotify({
      hook_event_name: "turn_end",
      session_id: sessionId(ctx),
      ...(typeof cwd === "string" && cwd ? { cwd } : {}),
    });
  });`;
  const result =
    host === "pi"
      ? 'return { message: { customType: "memory-cloud", content, display: false } };'
      : 'if (typeof event?.systemPrompt === "string") return { systemPrompt: event.systemPrompt + "\\n\\n" + content };';
  const handler =
    host === "n-code"
      ? `  pi.on("before_agent_start", async (event, ctx) => {
    const id = sessionId(ctx);
    const prompt = event?.prompt ?? "";
    const cwd = ctx?.cwd ?? event?.systemPromptOptions?.cwd;
    const content = await recallAsync(prompt, cwd, id);
    if (!content) return;
    ${result}
  });`
      : `  pi.on("before_agent_start", (event, ctx) => {
    const id = sessionId(ctx);
    const prompt = event?.prompt ?? "";
    const cwd = ctx?.cwd ?? event?.systemPromptOptions?.cwd;
    const content = recall(prompt, cwd, id);
    if (!content) return;
    ${result}
  });`;
  return `${prelude(runtime, host)}
function sessionId(ctx) {
  const file = ctx?.sessionManager?.getSessionFile?.();
  if (typeof file === "string" && file.trim()) return file.trim();
  return ctx?.sessionManager?.getSessionId?.() ?? ${JSON.stringify(host)};
}

export default function oneMemoryExtension(pi) {
${handler}${notifyAssistant}
}
`;
}

export function piExtension(runtime: RecallRuntime): string {
  return beforeAgentExtension(runtime, "pi");
}

/** NCode's extension runner consumes systemPrompt; it ignores Pi's message result. */
export function ncodeExtension(runtime: RecallRuntime): string {
  return beforeAgentExtension(runtime, "n-code");
}

export function openCodePlugin(runtime: RecallRuntime): string {
  return `${prelude(runtime, "opencode")}
export default async function oneMemoryPlugin({ client, directory } = {}) {
  const prompts = new Map();
  const turnCache = new Map();
  const injected = new WeakMap();

  function promptText(parts) {
    if (!Array.isArray(parts)) return "";
    return parts.filter(part => part?.type === "text" && !part.ignored && !part.synthetic && typeof part.text === "string")
      .map(part => part.text).join("\\n");
  }

  function send(sessionId) {
    if (!sessionId) return;
    syncNotify({
      hook_event_name: "session.status",
      status: "idle",
      session_id: sessionId,
      ...(typeof directory === "string" && directory ? { directory } : {}),
    });
  }

  async function currentPrompt(sessionId) {
    if (prompts.has(sessionId)) return prompts.get(sessionId);
    if (!client?.session?.messages) return "";
    const controller = new AbortController();
    let timer;
    try {
      const response = await Promise.race([
        client.session.messages({ path: { id: sessionId }, query: { directory, limit: 50 }, signal: controller.signal }),
        new Promise(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, 500); }),
      ]);
      const messages = response?.data;
      if (!Array.isArray(messages)) return "";
      const latest = [...messages].reverse().find(message => message?.info?.role === "user");
      return promptText(latest?.parts);
    } catch {
      return "";
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    "chat.message": async (input, output) => {
      const sessionId = input?.sessionID;
      if (!sessionId) return;
      prompts.delete(sessionId);
      turnCache.delete(sessionId);
      prompts.set(sessionId, output?.message?.role === "user" ? promptText(output.parts) : "");
      if (prompts.size > 64) prompts.delete(prompts.keys().next().value);
    },
    "experimental.chat.system.transform": async (input, output) => {
      if (!input?.sessionID || !Array.isArray(output?.system)) return;
      const prior = injected.get(output.system);
      if (prior) {
        const index = output.system.lastIndexOf(prior);
        if (index >= 0) output.system.splice(index, 1);
        injected.delete(output.system);
      }
      const prompt = await currentPrompt(input.sessionID);
      if (!prompt || typeof prompt !== "string" || !prompt.trim()) return;
      const cached = turnCache.get(input.sessionID);
      let content;
      if (cached && cached.prompt === prompt) {
        content = cached.content;
      } else {
        content = await recallAsync(prompt, directory, input.sessionID);
        turnCache.delete(input.sessionID);
        turnCache.set(input.sessionID, { prompt, content });
        if (turnCache.size > 64) turnCache.delete(turnCache.keys().next().value);
      }
      if (content) {
        output.system.push(content);
        injected.set(output.system, content);
      }
    },
    event: async ({ event }) => {
      try {
        const type = event?.type;
        const props = event?.properties ?? {};
        const sessionId = props.sessionID ?? props.sessionId ?? props.part?.sessionID ?? event?.sessionID;
        if (type === "session.idle" || (type === "session.status" && (props.status === "idle" || props.status?.type === "idle"))) {
          send(sessionId);
          prompts.delete(sessionId);
          turnCache.delete(sessionId);
        }
        if (type === "session.deleted") {
          const targetId = sessionId ?? props.info?.id;
          prompts.delete(targetId);
          turnCache.delete(targetId);
        }
      } catch {
        // Ignore a shape this OpenCode build does not use.
      }
    },
  };
}
`;
}
