import path from "node:path";
import { type CloudTarget, cloudEnv } from "./cloud-target.js";

export interface DshRecallPluginOptions {
  runtimeCommand: string;
  recallCliPath: string;
  discoveryPath?: string;
  credentialFile?: string;
  dataDir?: string;
  cloud?: CloudTarget;
}

/** A profile-local Cordis plugin. It imports only Node builtins, so an absolute
 * plugin path does not need access to the host's private node_modules tree. */
export function renderDshRecallPlugin(options: DshRecallPluginOptions): string {
  if (
    !options.runtimeCommand.trim() ||
    !path.isAbsolute(options.recallCliPath)
  ) {
    throw new Error(
      "DeepSeek recall requires a runtime and absolute recall CLI path",
    );
  }
  const environment = {
    ELECTRON_RUN_AS_NODE: "1",
    ONE_MEMORY_HOST_ID: "deepseek-harness",
    MEMCLOUD_MANAGED_BY: "memory-cloud",
    ...(options.cloud
      ? cloudEnv(options.cloud)
      : {
          MEMCLOUD_CLOUD_URL: "",
          ONE_MEMORY_CLOUD_BASE_URL: "",
          ...(options.discoveryPath
            ? { ONE_MEMORY_BROKER_DISCOVERY: options.discoveryPath }
            : {}),
          ...(options.credentialFile
            ? { ONE_MEMORY_HOST_CREDENTIAL_FILE: options.credentialFile }
            : {}),
        }),
    ...(options.dataDir ? { ONE_MEMORY_DATA_DIR: options.dataDir } : {}),
  };
  return `// Memory Cloud managed DeepSeek Harness automatic recall.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";

export const name = "memory-cloud-auto-recall";
export const inject = ["workingDirectory"];
const command = ${JSON.stringify(options.runtimeCommand)};
const args = ${JSON.stringify([options.recallCliPath, "--inject", "deepseek-harness"])};
const environment = ${JSON.stringify(environment)};

function recall(input, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve("");
    let child;
    try {
      child = execFile(command, args, {
        env: { ...process.env, ...environment },
        timeout: 19500,
        killSignal: "SIGKILL",
        maxBuffer: 262144,
        encoding: "utf8",
        windowsHide: true,
        signal,
      }, (error, stdout) => {
        if (error) return resolve("");
        try {
          const output = JSON.parse(stdout).hookSpecificOutput;
          resolve(output?.hookEventName === "UserPromptSubmit" &&
            typeof output.additionalContext === "string"
            ? output.additionalContext.slice(0, 24000).trim() : "");
        } catch { resolve(""); }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(input));
    } catch {
      child?.kill("SIGKILL");
      resolve("");
    }
  });
}

export function apply(ctx) {
  ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    if (decision.kind !== "enter" || payload.signal?.aborted) return decision;
    // Read the newly submitted input, excluding injected context and tool loops.
    const user = [...payload.messages].reverse().find((message) =>
      message.role === "user" && message.source?.kind === "user");
    if (!user || !decision.messages.some((message) => message.id === user.id)) return decision;
    const prompt = user.content.filter((block) =>
      block.type === "text" && typeof block.text === "string")
      .map((block) => block.text).join("\\n").trim();
    if (!prompt) return decision;
    let context;
    try {
      context = await recall({
        hook_event_name: "UserPromptSubmit",
        prompt,
        cwd: ctx.workingDirectory.get(payload.agent.session),
        session_id: payload.agent.session.id,
      }, payload.signal);
    } catch { return decision; }
    if (!context || payload.signal?.aborted) return decision;
    // Same immutable identified message shape as dsh-llm.createUserMessage.
    const message = Object.freeze({
      id: randomUUID(),
      role: "user",
      content: Object.freeze([Object.freeze({ type: "text", text: context })]),
      source: Object.freeze({ kind: name, form: "recall" }),
    });
    return { ...decision, messages: [...decision.messages, message] };
  });
}
`;
}
