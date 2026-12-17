import { spawn } from "node:child_process";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { isAnyPathExcluded } from "./path-exclusions.js";
import { POSIX_READ_FLAGS, verifyWindowsPrivateAcl } from "./private-fs.js";
import { runSyncNotifyProcess } from "./sync-notify.js";

export interface HookConfigPayload {
  schemaVersion?: unknown;
  mode?: unknown;
  host?: unknown;
  captureCommand?: unknown;
  debugDeliveryOnEnv?: unknown;
  timeoutMs?: unknown;
  env?: unknown;
}

export function normalizedConfigEnv(
  rawEnv: unknown,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...baseEnv };
  if (rawEnv && typeof rawEnv === "object" && !Array.isArray(rawEnv)) {
    for (const [key, value] of Object.entries(rawEnv)) {
      if (typeof value === "string") merged[key] = value;
    }
  }
  return merged;
}

export async function readHookConfigFile(
  configPath: string,
): Promise<HookConfigPayload | null> {
  if (
    typeof configPath !== "string" ||
    !configPath ||
    configPath.includes("\0")
  ) {
    return null;
  }
  try {
    const leafInfo = await lstat(configPath, { bigint: true });
    if (
      leafInfo.isSymbolicLink() ||
      !leafInfo.isFile() ||
      leafInfo.nlink !== 1n
    ) {
      return null;
    }
    if (process.platform === "win32") {
      await verifyWindowsPrivateAcl(configPath, "file", {
        allowInheritedFromPrivateParent: true,
      });
    }
    const handle = await open(configPath, POSIX_READ_FLAGS);
    try {
      const opened = await handle.stat({ bigint: true });
      if (
        !opened.isFile() ||
        opened.nlink !== 1n ||
        opened.dev !== leafInfo.dev ||
        opened.ino !== leafInfo.ino
      ) {
        return null;
      }
      if (process.platform !== "win32") {
        const currentUid =
          typeof process.getuid === "function" ? process.getuid() : undefined;
        if (currentUid !== undefined && Number(opened.uid) !== currentUid) {
          return null;
        }
        if ((Number(opened.mode) & 0o022) !== 0) {
          return null;
        }
      }
      const raw = await handle.readFile("utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
      }
      return parsed as HookConfigPayload;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export function silenceStderrUnlessDebug(
  allowDebug: boolean,
  env: NodeJS.ProcessEnv,
): void {
  if (allowDebug && env.ONE_MEMORY_DEBUG_DELIVERY === "1") return;
  process.stderr.write = (() => true) as typeof process.stderr.write;
}

export async function runInjectConfigProcess(
  configPath: string,
  dispatch: (host: string, env: NodeJS.ProcessEnv) => Promise<void>,
): Promise<void> {
  const isAntigravityHint = path
    .basename(configPath)
    .toLowerCase()
    .startsWith("antigravity");
  const config = await readHookConfigFile(configPath);
  const host = typeof config?.host === "string" ? config.host : "";
  const isAntigravity = host === "antigravity" || isAntigravityHint;
  if (config?.schemaVersion !== 1 || config.mode !== "inject" || !host) {
    silenceStderrUnlessDebug(false, process.env);
    if (isAntigravity) {
      process.stdout.write("{}\n");
    }
    process.exit(0);
  }
  const env = normalizedConfigEnv(config.env, process.env);
  silenceStderrUnlessDebug(Boolean(config.debugDeliveryOnEnv), env);
  try {
    await dispatch(host, env);
  } catch {
    if (isAntigravity) {
      process.stdout.write("{}\n");
    }
    process.exit(0);
  }
}

export async function runSyncNotifyConfigProcess(
  configPath: string,
): Promise<void> {
  silenceStderrUnlessDebug(false, process.env);
  const isAntigravityHint = path
    .basename(configPath)
    .toLowerCase()
    .startsWith("antigravity");
  const config = await readHookConfigFile(configPath);
  const host = typeof config?.host === "string" ? config.host : "";
  const isAntigravity = host === "antigravity" || isAntigravityHint;
  if (
    config?.schemaVersion !== 1 ||
    config.mode !== "sync-notify" ||
    !host
  ) {
    if (isAntigravity) {
      process.stdout.write("{}\n");
    }
    process.exit(0);
  }
  const env = normalizedConfigEnv(config.env, process.env);
  try {
    await runSyncNotifyProcess(host, env);
  } catch {
    if (isAntigravity) {
      process.stdout.write("{}\n");
    }
    process.exit(0);
  }
}

export async function runCaptureConfigProcess(
  configPath: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const config = await readHookConfigFile(configPath);
  if (
    config?.schemaVersion !== 1 ||
    config.mode !== "capture" ||
    typeof config.host !== "string" ||
    !config.host ||
    typeof config.captureCommand !== "string" ||
    !config.captureCommand
  ) {
    return 0;
  }
  const env = normalizedConfigEnv(config.env, baseEnv);
  const timeoutMs =
    typeof config.timeoutMs === "number" &&
    Number.isFinite(config.timeoutMs) &&
    config.timeoutMs > 0
      ? Math.min(10_000, config.timeoutMs)
      : 4_000;
  const chunks: Buffer[] = [];
  let bytes = 0;
  const stdinTimer = setTimeout(() => process.exit(0), timeoutMs);
  stdinTimer.unref?.();
  try {
    for await (const chunk of process.stdin) {
      const buf = Buffer.from(chunk);
      bytes += buf.length;
      if (bytes <= 256 * 1024) chunks.push(buf);
    }
  } catch {
    return 0;
  } finally {
    clearTimeout(stdinTimer);
  }
  const input = Buffer.concat(chunks);
  try {
    const parsed = JSON.parse(input.toString("utf8")) as unknown;
    const obj =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    let processCwd: string | undefined;
    try {
      processCwd = process.cwd();
    } catch {
      processCwd = undefined;
    }
    const wsRoots = Array.isArray(obj.workspace_roots)
      ? obj.workspace_roots
      : [];
    const wsPaths = Array.isArray(obj.workspacePaths)
      ? obj.workspacePaths
      : [];
    if (
      isAnyPathExcluded(
        [
          obj.cwd,
          obj.directory,
          obj.workspacePath,
          obj.workspace_path,
          obj.workspace,
          ...wsRoots,
          ...wsPaths,
          processCwd,
        ],
        { environment: env },
      )
    ) {
      return 0;
    }
  } catch {
    // Let Core handle non-JSON inputs fail-open.
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      const child = spawn(
        config.captureCommand as string,
        ["capture", "--fail-open", config.host as string],
        {
          stdio: ["pipe", "ignore", "ignore"],
          env,
          windowsHide: true,
        },
      );
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        finish();
      }, timeoutMs);
      child.once("error", () => {
        clearTimeout(timer);
        finish();
      });
      child.once("close", () => {
        clearTimeout(timer);
        finish();
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    } catch {
      finish();
    }
  });
  return 0;
}
