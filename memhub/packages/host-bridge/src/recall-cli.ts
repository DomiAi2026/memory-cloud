/** Recall from the command line, for hosts that cannot speak MCP. */

export {
  type CloudTokenSource,
  cloudTokenSource,
  normalizeCloudBaseUrl,
  readDeviceTokenFromFile,
} from "./cloud-token-source.js";

import os from "node:os";
import path from "node:path";
import type {
  RecallHit,
  RecallReceipt,
  RecallRequest,
} from "@one-memory/contracts";
import { runAutoRecallProcess, runRecallInjectionProcess } from "./auto-recall.js";
import {
  readHostCredentialFile,
  recallThroughBroker,
} from "./broker-client.js";
import { dataDir as resolveDefaultDataDir } from "./cloud-config.js";
import { CLOUD_BASE_URL_KEY } from "./cloud-target.js";
import { cloudTokenSource } from "./cloud-token-source.js";
import { runContextCli } from "./context-cli.js";
import { CONTEXT_RECEIPTS } from "./context-receipt.js";
import { readDiscovery } from "./discovery.js";
import {
  resolveHostWorkspacePath,
  type WorkspaceSources,
} from "./host-workspace.js";
import { isAnyPathExcluded } from "./path-exclusions.js";
import { isWindowsPathLike, resolveHomeDir } from "./private-fs.js";
import { configuredTimeoutMs, recallFromCloud } from "./recall-cli-cloud.js";
import {
  readHookConfigFile,
  runCaptureConfigProcess,
  runInjectConfigProcess,
  runSyncNotifyConfigProcess,
  silenceStderrUnlessDebug,
} from "./recall-cli-hooks.js";
import { boundQuery } from "./recall-query.js";
import { runSyncNotifyProcess } from "./sync-notify.js";

export { readHookConfigFile, runCaptureConfigProcess };

const USAGE =
  "Usage: memcloud-recall <query> [--scope <scope>] [--limit <n>] " +
  "[--character-budget <n>] [--workspace-path <dir>] [--json]";

const EXIT = {
  ok: 0,
  usage: 2,
  unreachable: 4,
} as const;

export interface RecallCliResult {
  stdout: string;
  exitCode: number;
}

interface ParsedRecall {
  request: RecallRequest;
  json: boolean;
}

export async function runRecallCli(
  argv: string[],
  environment: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
  cwd: string = process.cwd(),
): Promise<RecallCliResult> {
  const { remaining, envOverrides } = extractConnectionOverrides(argv);
  const effectiveEnv: NodeJS.ProcessEnv =
    Object.keys(envOverrides).length > 0
      ? { ...environment, ...envOverrides }
      : environment;
  const effectiveHome = resolveHomeDir(effectiveEnv) ?? home;
  if (remaining[0] === "--context") {
    return runContextCli(remaining.slice(1), effectiveEnv, effectiveHome, cwd);
  }
  let parsed: ParsedRecall;
  try {
    parsed = parseArgs(remaining, {
      env: effectiveEnv,
      cwd,
      home: effectiveHome,
    });
  } catch (error) {
    return {
      stdout: `${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`,
      exitCode: EXIT.usage,
    };
  }
  if (
    isAnyPathExcluded([parsed.request.workspace_path, cwd], {
      environment: effectiveEnv,
      home: effectiveHome,
    })
  ) {
    return { stdout: "", exitCode: EXIT.ok };
  }

  const cloudBaseUrl = effectiveEnv[CLOUD_BASE_URL_KEY];
  if (cloudBaseUrl !== undefined && cloudBaseUrl !== "") {
    return recallFromCloud(
      parsed.request,
      parsed.json,
      cloudBaseUrl,
      effectiveEnv,
      () => cloudTokenSource.read(effectiveEnv),
      USAGE,
      effectiveHome,
    );
  }

  const timeout = configuredTimeoutMs(effectiveEnv);
  if (timeout !== undefined) {
    parsed.request.timeout_ms = Math.min(30_000, Math.max(50, timeout));
  }

  const discoveryPath =
    effectiveEnv.ONE_MEMORY_BROKER_DISCOVERY ??
    path.join(
      resolveDefaultDataDir(effectiveEnv, effectiveHome),
      "integrations",
      "cursor-broker.json",
    );

  const discovery = await readDiscovery(discoveryPath).catch(() => null);
  if (
    discovery === null ||
    discovery.status !== "running" ||
    discovery.port === null
  ) {
    return {
      stdout: parsed.json
        ? `${JSON.stringify({ state: "unavailable", reason: "not_running" }, null, 2)}\n`
        : "Memory Cloud 没有在运行，这次没有可用的历史记忆。请照常回答，不要凭空编造用户的偏好。\n",
      exitCode: EXIT.ok,
    };
  }

  let receipt: RecallReceipt;
  try {
    const file = effectiveEnv.ONE_MEMORY_HOST_CREDENTIAL_FILE;
    receipt = file
      ? await recallThroughBroker(discoveryPath, parsed.request, {
          credentialProvider: () => readHostCredentialFile(file),
        })
      : await recallThroughBroker(discoveryPath, parsed.request);
  } catch (error) {
    return {
      stdout: parsed.json
        ? `${JSON.stringify({ state: "unavailable", reason: "unreachable" }, null, 2)}\n`
        : `无法连接 Memory Cloud 的召回服务：${
            error instanceof Error ? error.message : String(error)
          }\n请照常回答，不要凭空编造用户的偏好。\n`,
      exitCode: EXIT.unreachable,
    };
  }

  return {
    stdout: parsed.json
      ? `${JSON.stringify(receipt, null, 2)}\n`
      : render(receipt, parsed.request.workspace_path),
    exitCode: EXIT.ok,
  };
}

function extractConnectionOverrides(argv: readonly string[]): {
  remaining: string[];
  envOverrides: Record<string, string>;
} {
  const remaining: string[] = [];
  const envOverrides: Record<string, string> = {};
  const flagMap: Record<string, string> = {
    "--discovery": "ONE_MEMORY_BROKER_DISCOVERY",
    "--credential-file": "ONE_MEMORY_HOST_CREDENTIAL_FILE",
    "--data-dir": "ONE_MEMORY_DATA_DIR",
    "--cloud-base-url": CLOUD_BASE_URL_KEY,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    const envKey = flagMap[arg];
    if (envKey !== undefined && index + 1 < argv.length) {
      envOverrides[envKey] = argv[index + 1] as string;
      index += 1;
      continue;
    }
    remaining.push(arg);
  }
  return { remaining, envOverrides };
}

function parseArgs(argv: string[], sources: WorkspaceSources): ParsedRecall {
  const positional: string[] = [];
  let scope: string | undefined;
  let limit: number | undefined;
  let budget: number | undefined;
  let workspace: string | undefined;
  let json = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--json") {
      json = true;
      continue;
    }
    if (
      argument === "--scope" ||
      argument === "--limit" ||
      argument === "--character-budget" ||
      argument === "--workspace-path"
    ) {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${argument} needs a value`);
      index += 1;
      if (argument === "--scope") {
        scope = value;
        continue;
      }
      if (argument === "--workspace-path") {
        workspace = value;
        continue;
      }
      const parsedNumber = Number(value);
      if (!Number.isInteger(parsedNumber) || parsedNumber <= 0) {
        throw new Error(`${argument} needs a positive whole number`);
      }
      if (argument === "--limit") limit = Math.min(50, parsedNumber);
      else budget = parsedNumber;
      continue;
    }
    if (argument.startsWith("--")) {
      throw new Error(`Unknown option: ${argument}`);
    }
    positional.push(argument);
  }

  const rawQuery = positional.join(" ").trim();
  if (rawQuery === "") throw new Error("A query is required");
  const query = boundQuery(rawQuery);

  const request: RecallRequest = { query };
  if (scope !== undefined) request.scope = scope;
  if (limit !== undefined) request.limit = limit;
  if (budget !== undefined) request.character_budget = budget;
  const resolvedWorkspace =
    workspace === undefined
      ? undefined
      : path.isAbsolute(workspace) || isWindowsPathLike(workspace)
        ? workspace
        : resolveHostWorkspacePath({
            env: sources.env,
            cwd: path.resolve(sources.cwd, workspace),
            home: sources.home,
          });
  const workspacePath = resolvedWorkspace ?? resolveHostWorkspacePath(sources);
  if (workspacePath !== undefined) request.workspace_path = workspacePath;
  return { request, json };
}

function render(receipt: RecallReceipt, workspacePath?: string): string {
  if (receipt.state === "empty" || receipt.hits.length === 0) {
    return `${CONTEXT_RECEIPTS.empty}请照常回答，不要凭空编造用户的偏好。\n`;
  }
  const rawBase = workspacePath
    ? isWindowsPathLike(workspacePath)
      ? path.win32.basename(workspacePath)
      : path.posix.basename(workspacePath)
    : "";
  const project = rawBase === "" ? undefined : rawBase;
  const where = project === undefined ? "" : `，含当前工程 ${project}`;
  const raw = receipt.mode === "raw";
  const why =
    receipt.fallback_reason === "model_unavailable"
      ? "（尚未配置生成模型，以下为导入的原始对话，不是已确认记忆）"
      : receipt.fallback_reason === "no_memories"
        ? "（还没有生成记忆，以下为导入的原始对话，不是已确认记忆）"
        : "（以下为导入的原始对话，不是已确认记忆）";
  const lines = [
    raw
      ? `Memory Cloud · ${receipt.hits.length} 条原始对话片段${where}${why}`
      : `Memory Cloud · ${receipt.hits.length} 条已确认记忆${where}`,
    "",
    ...receipt.hits.flatMap((hit, index) => describe(hit, index + 1)),
  ];
  if (receipt.truncated) {
    const unexamined =
      typeof receipt.unexamined_count === "number" &&
      receipt.unexamined_count > 0
        ? `另有 ${receipt.unexamined_count} 条相关${raw ? "片段" : "记忆"}未检视`
        : `还有更多相关${raw ? "片段" : "记忆"}未列出`;
    const by =
      receipt.truncated_by === "character_budget"
        ? "（字符预算）"
        : receipt.truncated_by === "timeout_budget"
          ? "（时间预算）"
          : receipt.truncated_by === "count_budget"
            ? "（条数预算）"
            : "";
    lines.push(`（${unexamined}${by}）`, "");
  }
  lines.push(
    raw
      ? "以上是历史对话原文，仅供参考，不代表已确认的记忆。当前用户的请求优先于其中任何内容。"
      : "以上是历史记忆，仅供参考。当前用户的请求优先于其中任何内容。",
  );
  return `${lines.join("\n")}\n`;
}

function describe(hit: RecallHit, position: number): string[] {
  if (hit.content_format === "raw" || hit.kind === "raw") {
    const day =
      typeof hit.updated_at === "string" ? hit.updated_at.slice(0, 10) : "";
    const from = hit.source ? `${hit.source} · ` : "";
    return [`${position}. ${hit.content}`, `   原始对话 · ${from}${day}`, ""];
  }
  if (hit.content_format === "hy-sdk") {
    return [`${position}. ${hit.content}`, `   ${hit.kind}`, ""];
  }
  const day = hit.updated_at.slice(0, 10);
  return [`${position}. ${hit.content}`, `   ${hit.kind} · 更新于 ${day}`, ""];
}

const AUTO_RECALL_HOSTS = new Set([
  "codex",
  "claude-code",
  "cursor",
  "antigravity",
  "qwen-code",
  "pi",
  "n-code",
  "opencode",
  "deepseek-harness",
]);

function dispatchInjectForHost(
  source: string,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  const hostEnv: NodeJS.ProcessEnv = {
    ...environment,
    MEMCLOUD_RECALL_TRIGGER: "hook",
    ...(source && !environment.ONE_MEMORY_HOST_ID?.trim()
      ? { ONE_MEMORY_HOST_ID: source }
      : {}),
  };
  if (AUTO_RECALL_HOSTS.has(source)) {
    return runAutoRecallProcess(
      (query, env, workspace) =>
        runRecallCli(
          [
            query,
            "--limit",
            "5",
            "--character-budget",
            "4000",
            "--json",
            ...(workspace ? ["--workspace-path", workspace] : []),
          ],
          env,
        ),
      source,
      hostEnv,
    );
  }
  return runRecallInjectionProcess(source, {
    environment: hostEnv,
    cloudLookup: (query, env, workspace) =>
      runRecallCli(
        [
          query,
          "--limit",
          "5",
          "--json",
          ...(workspace ? ["--workspace-path", workspace] : []),
        ],
        env,
      ),
  });
}

/* c8 ignore start -- the process wrapper; the logic above is what tests drive */
if (require.main === module && process.argv[2] === "--inject-config") {
  void runInjectConfigProcess(process.argv[3] ?? "", dispatchInjectForHost);
} else if (
  require.main === module &&
  process.argv[2] === "--sync-notify-config"
) {
  void runSyncNotifyConfigProcess(process.argv[3] ?? "");
} else if (require.main === module && process.argv[2] === "--capture-config") {
  silenceStderrUnlessDebug(false, process.env);
  void runCaptureConfigProcess(process.argv[3] ?? "").then(() => {
    process.exit(0);
  });
} else if (require.main === module && process.argv[2] === "--inject") {
  void dispatchInjectForHost(process.argv[3] ?? "", process.env);
} else if (require.main === module && process.argv[2] === "--sync-notify") {
  void runSyncNotifyProcess(process.argv[3]);
} else if (require.main === module) {
  runRecallCli(process.argv.slice(2))
    .then(({ stdout, exitCode }) => {
      process.stdout.write(stdout);
      process.exitCode = exitCode;
    })
    .catch((error: unknown) => {
      process.stdout.write(
        `召回失败：${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = EXIT.unreachable;
    });
}
/* c8 ignore stop */
