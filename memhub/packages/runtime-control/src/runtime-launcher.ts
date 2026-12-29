import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn } from "node:child_process";
import { access, lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type { HealthResponse } from "@one-memory/contracts";
import axios from "axios";
import { processIsAlive } from "./core-supervisor.js";
import {
  discoverRuntimeAttachment,
  type RuntimeAttachment,
  RuntimeDiscoveryError,
} from "./discovery.js";
import { assertPrivateNode } from "./fs-security.js";
import { readSdkMigrationBlock } from "./sdk-migration-log.js";

export interface RuntimeLaunch {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface EnsureRuntimeOptions {
  dataDir: string;
  launch: RuntimeLaunch;
  attempts?: number;
  delayMs?: number;
  platform?: NodeJS.Platform;
  spawnProcess?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ChildProcess;
  processIsAlive?: (pid: number) => boolean;
  probeIdentity?: (port: number, apiToken: string) => Promise<HealthResponse>;
}

export interface StopRuntimeOptions {
  dataDir: string;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  processIsAlive?: (pid: number) => boolean;
  signalProcess?: (pid: number, signal: NodeJS.Signals) => void;
  shutdownRuntime?: (attachment: RuntimeAttachment) => Promise<boolean>;
  killProcessTree?: (pid: number) => Promise<void>;
  probeIdentity?: (port: number, apiToken: string) => Promise<HealthResponse>;
}

export interface WaitForRuntimeOptions {
  dataDir: string;
  attempts?: number;
  delayMs?: number;
  platform?: NodeJS.Platform;
  processIsAlive?: (pid: number) => boolean;
  probeIdentity?: (port: number, apiToken: string) => Promise<HealthResponse>;
  previousInstanceId?: string;
}

/**
 * Windows cold starts run `sdk-migration-status` (10-25s under Defender)
 * sequentially before CoreSupervisor's own 60s readiness budget and Broker
 * startup, so keep the outer ceiling at 90s (`360 * 250ms`).
 */
export function defaultRuntimeReadyAttempts(
  platform: NodeJS.Platform = process.platform,
): number {
  return platform === "win32" ? 360 : 120;
}

export async function ensureRuntimeProcess(
  options: EnsureRuntimeOptions,
): Promise<"attached" | "started"> {
  const existing = await discover(options);
  if (existing) return "attached";

  const spawnProcess = options.spawnProcess ?? spawn;
  const child = spawnProcess(options.launch.command, options.launch.args, {
    cwd: options.launch.cwd,
    env: { ...process.env, ...options.launch.env },
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  const childState: {
    exit: { code: number | null; signal: NodeJS.Signals | null } | null;
    error: Error | null;
  } = { exit: null, error: null };
  child.once("exit", (code, signal) => {
    childState.exit = { code, signal };
  });
  child.once("error", (error) => {
    childState.error = error;
  });
  child.unref();

  const attempts =
    options.attempts ?? defaultRuntimeReadyAttempts(options.platform);
  const delayMs = options.delayMs ?? 250;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      if (await discover(options)) return "started";
    } catch (error) {
      // Our Runtime writes its service receipt after its Core's receipt, so a
      // receipt left by the previous Runtime is expected until it catches up.
      if (
        !(error instanceof RuntimeDiscoveryError) ||
        (error.code !== "runtime_service_not_ready" &&
          error.code !== "runtime_service_receipt_invalid" &&
          error.code !== "runtime_identity_unavailable")
      ) {
        throw error;
      }
    }
    const spawnError = childState.error;
    if (spawnError) {
      throw new Error(`MemHub Runtime could not start: ${spawnError.message}`, {
        cause: spawnError,
      });
    }
    const exit = childState.exit;
    if (exit) {
      throw new Error(
        `MemHub Runtime exited before becoming ready (${exit.code ?? exit.signal ?? "unknown"})`,
      );
    }
    await delay(delayMs);
  }
  throw new Error("Timed out waiting for MemHub Runtime");
}

export async function waitForRuntimeProcess(
  options: WaitForRuntimeOptions,
): Promise<void> {
  const attempts =
    options.attempts ?? defaultRuntimeReadyAttempts(options.platform);
  const delayMs = options.delayMs ?? 250;
  const waitStarted = Date.now();
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const attachment = await discoverRuntimeAttachment({
        dataDir: options.dataDir,
        processIsAlive: options.processIsAlive ?? processIsAlive,
        probeIdentity: options.probeIdentity ?? defaultProbeIdentity,
        requireServiceReceipt: true,
      });
      if (
        attachment !== null &&
        (options.previousInstanceId === undefined ||
          attachment.instanceId !== options.previousInstanceId)
      ) {
        return;
      }
    } catch (error) {
      if (
        !(error instanceof RuntimeDiscoveryError) ||
        (error.code !== "runtime_service_not_ready" &&
          error.code !== "runtime_service_receipt_invalid" &&
          error.code !== "runtime_identity_unavailable")
      ) {
        throw error;
      }
    }
    // The service refused to spawn Core because its migration was deferred
    // during this wait: it will never become ready, so say why now instead of
    // after the whole budget. An older note may predate a retry that is still
    // running, so it only counts once the wait has timed out.
    const refused = await readSdkMigrationBlock(options.dataDir);
    if (refused !== null && Date.parse(refused.at) >= waitStarted) {
      throw new Error(refused.code);
    }
    await delay(delayMs);
  }
  const blocked = await readSdkMigrationBlock(options.dataDir);
  if (blocked !== null) throw new Error(blocked.code);
  throw new Error("Timed out waiting for managed MemHub Runtime");
}

export async function stopRuntimeProcess(
  options: StopRuntimeOptions,
): Promise<"stopped" | "not-running"> {
  const alive = options.processIsAlive ?? processIsAlive;
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;

  let attachment: RuntimeAttachment | null = null;
  try {
    attachment = await discoverRuntimeAttachment({
      dataDir: options.dataDir,
      processIsAlive: alive,
      probeIdentity: options.probeIdentity ?? defaultProbeIdentity,
      requireServiceReceipt: true,
    });
  } catch (error) {
    if (
      !(error instanceof RuntimeDiscoveryError) ||
      (error.code !== "runtime_identity_unavailable" &&
        error.code !== "runtime_service_not_ready")
    ) {
      throw error;
    }
  }

  let servicePid: number | null = attachment?.servicePid ?? null;
  let fallbackControlTarget: RuntimeAttachment | null = attachment;
  let verifiedOwnership = attachment !== null;

  if (fallbackControlTarget === null) {
    const fallback = await readRuntimeServiceControlTarget(
      options.dataDir,
      platform,
      alive,
    );
    if (fallback === null) return "not-running";
    servicePid = fallback.servicePid;
    fallbackControlTarget = fallback;
  }

  if (servicePid === null) {
    throw new RuntimeDiscoveryError("runtime_service_receipt_invalid");
  }

  if (platform === "win32") {
    const gracefulTriggered = fallbackControlTarget.controlPort
      ? await (options.shutdownRuntime ?? defaultShutdownRuntime)(
          fallbackControlTarget,
        ).catch(() => false)
      : false;
    if (gracefulTriggered) {
      verifiedOwnership = true;
      const gracefulBudgetMs = Math.max(50, Math.floor(timeoutMs * 0.7));
      const gracefulDeadline = Math.min(
        deadline,
        Date.now() + gracefulBudgetMs,
      );
      const exitedGracefully = await waitForRuntimeExit(
        servicePid,
        options.dataDir,
        alive,
        gracefulDeadline,
        Math.min(RECEIPT_CLEANUP_GRACE_MS, timeoutMs),
      );
      if (exitedGracefully) return "stopped";
    }
    if (!verifiedOwnership) {
      // Never blindly taskkill an unverified PID on Windows (PID reuse risk).
      return "not-running";
    }
    await (options.killProcessTree ?? runTaskkill)(servicePid).catch(
      () => undefined,
    );
    const killDeadline = Math.max(deadline, Date.now() + 2_000);
    const exitedAfterKill = await waitForRuntimeExit(
      servicePid,
      options.dataDir,
      alive,
      killDeadline,
      Math.min(RECEIPT_CLEANUP_GRACE_MS, timeoutMs),
    );
    if (exitedAfterKill) return "stopped";
    throw new Error("Timed out waiting for MemHub Runtime to stop");
  }
  if (!verifiedOwnership && fallbackControlTarget.controlPort) {
    const gracefulTriggered = await (
      options.shutdownRuntime ?? defaultShutdownRuntime
    )(fallbackControlTarget).catch(() => false);
    if (gracefulTriggered) {
      verifiedOwnership = true;
      const exited = await waitForRuntimeExit(
        servicePid,
        options.dataDir,
        alive,
        deadline,
        Math.min(RECEIPT_CLEANUP_GRACE_MS, timeoutMs),
      );
      if (exited) return "stopped";
    }
  }
  if (!verifiedOwnership) {
    throw new RuntimeDiscoveryError("runtime_identity_unavailable");
  }
  const signal = options.signalProcess ?? process.kill;
  signal(servicePid, "SIGTERM");
  const exited = await waitForRuntimeExit(
    servicePid,
    options.dataDir,
    alive,
    deadline,
    Math.min(RECEIPT_CLEANUP_GRACE_MS, timeoutMs),
  );
  if (exited) return "stopped";
  throw new Error("Timed out waiting for MemHub Runtime to stop");
}

async function readRuntimeServiceControlTarget(
  dataDir: string,
  platform: NodeJS.Platform,
  alive: (pid: number) => boolean,
): Promise<RuntimeAttachment | null> {
  const receiptRaw = await readFile(
    path.join(dataDir, "runtime-service.json"),
    "utf8",
  ).catch(() => null);
  if (!receiptRaw) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(receiptRaw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (
    parsed.schema_version !== 1 ||
    parsed.service !== "one-memory-runtime" ||
    typeof parsed.instance_id !== "string" ||
    !parsed.instance_id ||
    typeof parsed.pid !== "number" ||
    !Number.isInteger(parsed.pid) ||
    parsed.pid <= 1 ||
    !alive(parsed.pid)
  ) {
    return null;
  }
  const controlPort =
    typeof parsed.control_port === "number" &&
    Number.isInteger(parsed.control_port) &&
    parsed.control_port >= 1024 &&
    parsed.control_port <= 65_535
      ? parsed.control_port
      : null;
  const tokenPath = path.join(dataDir, "runtime-token");
  try {
    if (platform === "win32") {
      await assertPrivateNode(tokenPath, {
        platform,
        expectedType: "file",
        verifyWindowsAcl: process.platform === "win32",
      });
    } else {
      const info = await lstat(tokenPath);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        (info.mode & 0o077) !== 0
      ) {
        return null;
      }
      if (
        typeof process.getuid === "function" &&
        info.uid !== process.getuid()
      ) {
        return null;
      }
    }
  } catch {
    return null;
  }
  const token = await readFile(tokenPath, "utf8").catch(() => "");
  if (!token || token.length > 4096) return null;
  return Object.freeze({
    instanceId: parsed.instance_id,
    apiToken: token,
    host: "127.0.0.1",
    port: typeof parsed.core_port === "number" ? parsed.core_port : 0,
    servicePid: parsed.pid,
    controlPort,
    sidecarState: null,
    health: {
      status: "ok" as const,
      service: "one-memory-core" as const,
      version: "unknown",
      instance_id: parsed.instance_id,
    },
  });
}

async function waitForRuntimeExit(
  pid: number,
  dataDir: string,
  alive: (pid: number) => boolean,
  deadline: number,
  receiptGraceMs: number,
): Promise<boolean> {
  // The process exiting is the authoritative stop signal. The receipt files
  // are cleanup artifacts: a Runtime that is killed hard can leave one behind,
  // and requiring all three to disappear reported a real stop as a timeout.
  let exitedAt: number | null = null;
  while (Date.now() < deadline) {
    if (!alive(pid)) {
      exitedAt ??= Date.now();
      if (await receiptsAreGone(dataDir)) return true;
      if (Date.now() - exitedAt >= receiptGraceMs) return true;
    } else {
      exitedAt = null;
    }
    await delay(100);
  }
  return false;
}

async function defaultShutdownRuntime(
  attachment: RuntimeAttachment,
): Promise<boolean> {
  if (!attachment.controlPort) return false;
  const response = await axios.post(
    `http://127.0.0.1:${attachment.controlPort}/internal/shutdown`,
    {},
    {
      headers: { Authorization: `Bearer ${attachment.apiToken}` },
      timeout: 2_000,
      proxy: false,
      maxRedirects: 0,
      validateStatus: () => true,
    },
  );
  return response.status >= 200 && response.status < 300;
}

async function runTaskkill(pid: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`taskkill_failed_${code ?? "unknown"}`));
    });
  });
}

/** How long a stopped process may take to clean up its own receipts. */
const RECEIPT_CLEANUP_GRACE_MS = 500;

async function receiptsAreGone(dataDir: string): Promise<boolean> {
  return (
    !(await exists(path.join(dataDir, "runtime-service.json"))) &&
    !(await exists(path.join(dataDir, "runtime.json"))) &&
    !(await exists(path.join(dataDir, "runtime-token")))
  );
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function discover(options: EnsureRuntimeOptions) {
  return discoverRuntimeAttachment({
    dataDir: options.dataDir,
    processIsAlive: options.processIsAlive ?? processIsAlive,
    probeIdentity: options.probeIdentity ?? defaultProbeIdentity,
    requireServiceReceipt: true,
  });
}

async function defaultProbeIdentity(
  port: number,
  apiToken: string,
): Promise<HealthResponse> {
  return (
    await axios.get<HealthResponse>(
      `http://127.0.0.1:${port}/api/v1/runtime/identity`,
      {
        headers: { Authorization: `Bearer ${apiToken}` },
        timeout: 500,
        proxy: false,
        maxRedirects: 0,
      },
    )
  ).data;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
