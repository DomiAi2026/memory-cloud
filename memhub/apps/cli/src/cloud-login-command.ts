/**
 * `memcloud login` / `memcloud logout` / `memcloud whoami` 的实现。
 *
 * 这三条是账号级命令，与 `host install` 分开：
 * 登录一次，之后接多个客户端不用重复授权。
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type SimpleHttpRequest,
  type reportConnectorStatusOnce,
} from "@one-memory/runtime-control";
import {
  CloudHttpError,
  createCloudClient,
  probeDeviceMe,
  revokeDeviceToken,
} from "./cloud-client.js";
import { reportCurrentConnectorStatusBestEffort } from "./auto-update-command.js";
import {
  type CredentialStore,
  CredentialStoreUnavailable,
  credentialFilePath,
  defaultDataDir,
  FileStore,
  resolveCredentialForRead,
  resolveCredentialStore,
  tryResolveSystemKeychainStore,
} from "./cloud-credential.js";
import { type LoginPhase, runDeviceLogin } from "./cloud-login.js";
import { cloudMachineKey } from "./cloud-machine-key.js";

/** Persist the cloud route so mcp.ts can find it even without the env var.
 *
 * Mirrors packages/host-bridge/src/cloud-config.ts exactly — same file name,
 * same schema. Kept inline here because apps/cli does not depend on
 * @one-memory/host-bridge and cross-workspace imports are not available at
 * runtime.
 */
export function persistCloudConfig(
  baseUrl: string,
  environment: NodeJS.ProcessEnv = process.env,
): void {
  try {
    const dir = defaultDataDir(environment);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, "cloud-config.json");
    writeFileSync(
      filePath,
      `${JSON.stringify({ schema_version: 1, base_url: baseUrl }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  } catch {
    // Persisting the cloud route is best-effort: the env var in the MCP entry
    // still works. Do not fail the login if the file cannot be written.
  }
}

async function notifyCoreCloudSessionChanged(
  action: "login" | "logout",
  environment: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  try {
    const dir = defaultDataDir(environment);
    const runtimePath = path.join(dir, "runtime.json");
    const tokenPath = path.join(dir, "runtime-token");
    if (!existsSync(runtimePath) || !existsSync(tokenPath)) return;
    const runtimeDoc = JSON.parse(readFileSync(runtimePath, "utf8")) as {
      port?: unknown;
      host?: unknown;
    };
    const token = readFileSync(tokenPath, "utf8").trim();
    if (
      typeof runtimeDoc.port !== "number" ||
      !Number.isInteger(runtimeDoc.port) ||
      runtimeDoc.port <= 0 ||
      !token
    ) {
      return;
    }
    const host =
      typeof runtimeDoc.host === "string" && runtimeDoc.host.trim()
        ? runtimeDoc.host.trim()
        : "127.0.0.1";
    await fetchImpl(`http://${host}:${runtimeDoc.port}/api/v1/cloud/session-changed`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ action }),
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    // Best-effort: Core may not be running during login/logout.
  }
}

class CloudAddressRequired extends Error {
  constructor() {
    super(
      "未配置云地址。请传入 --base-url <云地址>，设置 MEMCLOUD_CLOUD_URL / MEMHUB_CLOUD_URL，或使用云服务提供的 install.sh / install.ps1 安装脚本。",
    );
  }
}

export interface LoginCommandOptions {
  json: boolean;
  /** 覆盖云端地址（预发环境） */
  baseUrl?: string;
  /** 联网校验本地设备凭证是否仍有效，401 时清理本地残留 */
  verify?: boolean;
  store?: CredentialStore;
  fetchImpl?: typeof fetch;
  httpRequest?: SimpleHttpRequest;
  reportConnectorStatus?: typeof reportConnectorStatusOnce;
  openBrowser?: (url: string) => void;
  out?: (line: string) => void;
  err?: (line: string) => void;
  environment?: NodeJS.ProcessEnv;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Canonical origin (scheme://host[:port]). Falls back to the trimmed input when it is not a URL. */
function normalizeOrigin(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return value;
  }
}

/** Origin recorded by an earlier login in cloud-config.json, if readable. */
function persistedBaseUrl(environment: NodeJS.ProcessEnv): string | undefined {
  try {
    const raw = readFileSync(
      path.join(defaultDataDir(environment), "cloud-config.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { base_url?: unknown };
    return typeof parsed.base_url === "string"
      ? nonEmpty(parsed.base_url)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Target origin: options.baseUrl, then env vars, then cloud-config.json; no implicit cloud target. */
export function resolveBaseUrl(options: LoginCommandOptions): string {
  const env = options.environment ?? process.env;
  const raw =
    nonEmpty(options.baseUrl) ??
    nonEmpty(env.MEMCLOUD_CLOUD_URL) ??
    nonEmpty(env.MEMHUB_CLOUD_URL) ??
    persistedBaseUrl(env);
  if (!raw) throw new CloudAddressRequired();
  return normalizeOrigin(raw);
}

/** Store for the target origin. An explicitly injected store wins. */
function resolveStore(
  options: LoginCommandOptions,
  baseUrl: string,
): CredentialStore {
  return (
    options.store ??
    resolveCredentialStore(
      process.platform,
      options.environment ?? process.env,
      baseUrl,
    )
  );
}

function isTestIsolated(environment: NodeJS.ProcessEnv): boolean {
  return (
    environment.ONE_MEMORY_TEST_ISOLATED === "1" ||
    process.env.ONE_MEMORY_TEST_ISOLATED === "1" ||
    Boolean(environment.VITEST || process.env.VITEST)
  );
}

function validateBrowserUrl(url: string): string {
  if (/[\0\r\n]/.test(url)) {
    throw new Error("browser_url_invalid");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("browser_url_invalid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("browser_url_invalid");
  }
  return url;
}

export function browserOpenInvocation(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; env?: Record<string, string> } {
  const safeUrl = validateBrowserUrl(url);
  if (platform === "darwin") return { command: "open", args: [safeUrl] };
  if (platform === "win32") {
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Start-Process -FilePath $env:MEMCLOUD_OPEN_URL",
      ],
      env: { MEMCLOUD_OPEN_URL: safeUrl },
    };
  }
  return { command: "xdg-open", args: [safeUrl] };
}

/** 默认的打开浏览器方式。失败不致命：用户能自己复制地址。 */
function defaultOpenBrowser(
  url: string,
  environment: NodeJS.ProcessEnv = process.env,
): void {
  // 隔离测试或 Vitest 环境下禁止真实拉起系统浏览器（未显式注入 openBrowser 时直接跳过）
  if (isTestIsolated(environment)) return;
  try {
    const { command, args, env } = browserOpenInvocation(url, process.platform);
    const child = spawn(command, args, {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // 打不开浏览器就让用户手动复制地址，不影响流程
  }
}

function renderPhase(
  phase: LoginPhase,
  out: (line: string) => void,
  state: {
    waitingShown: boolean;
    inlineActive: boolean;
    interactiveStdout: boolean;
  },
): void {
  const clearInline = () => {
    if (state.inlineActive) {
      process.stdout.write("\r\x1b[2K");
      state.inlineActive = false;
    }
  };

  switch (phase.phase) {
    case "waiting": {
      const remainingSec = Math.ceil(phase.remainingMs / 1000);
      if (!state.waitingShown) {
        state.waitingShown = true;
        out(`  验证码  ${phase.userCode}`);
        out(`  地址    ${phase.verificationUri}`);
        out("");
        out("  在浏览器里确认，这个窗口会自动继续。");
        if (state.interactiveStdout) {
          process.stdout.write(`\r\x1b[2K  等待浏览器确认… 剩余 ${remainingSec} 秒`);
          state.inlineActive = true;
        } else {
          out(`  剩余    ${remainingSec} 秒`);
        }
        return;
      }
      if (state.interactiveStdout) {
        process.stdout.write(`\r\x1b[2K  等待浏览器确认… 剩余 ${remainingSec} 秒`);
        state.inlineActive = true;
      }
      break;
    }
    case "success":
      clearInline();
      out("");
      // Report success only after the credential has been persisted.
      break;
    case "denied":
      clearInline();
      out("");
      out("  你在浏览器里拒绝了这次授权，没有保存任何凭证。");
      break;
    case "expired":
      clearInline();
      out("");
      out("  授权已过期或已被使用。重新运行 memcloud login 再试一次。");
      break;
    case "error":
      clearInline();
      out(`  失败：${phase.message}`);
      break;
  }
}

/** 返回值即退出码，与 CLI 既有约定一致 */
export async function runLoginCommand(
  options: LoginCommandOptions,
): Promise<number> {
  const out = options.out ?? ((line) => process.stdout.write(`${line}\n`));
  const err = options.err ?? ((line) => process.stderr.write(`${line}\n`));

  let baseUrl: string;
  let store: CredentialStore;
  try {
    baseUrl = resolveBaseUrl(options);
    store = resolveStore(options, baseUrl);
  } catch (error) {
    if (error instanceof CloudAddressRequired) {
      if (options.json)
        out(JSON.stringify({ ok: false, error: error.message }));
      else err(error.message);
      return 1;
    }
    if (error instanceof CredentialStoreUnavailable) {
      err(error.message);
      err("没有可用的凭证存储，未做任何改动。");
      return 1;
    }
    throw error;
  }

  const client = createCloudClient({ baseUrl });
  const hostname = os.hostname();

  if (!options.json) {
    out(`登录 ${baseUrl}`);
    out(`设备 ${hostname}`);
    out("");
  }

  const phaseState = {
    waitingShown: false,
    inlineActive: false,
    interactiveStdout: !options.out && process.stdout.isTTY === true,
  };

  let result: LoginPhase;
  try {
    result = await runDeviceLogin(
      client,
      {
        name: hostname,
        platform: `${os.type()} ${os.release()}`,
        machine_key: cloudMachineKey(
          baseUrl,
          options.environment ?? process.env,
        ),
      },
      {
        openBrowser:
          options.openBrowser ??
          ((url) =>
            defaultOpenBrowser(url, options.environment ?? process.env)),
        onPhase: options.json
          ? undefined
          : (phase) => renderPhase(phase, out, phaseState),
      },
    );
  } catch (error) {
    const message =
      error instanceof CloudHttpError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
    if (options.json) {
      out(JSON.stringify({ ok: false, error: message }));
    } else {
      err(`登录失败：${message}`);
    }
    return 1;
  }

  if (result.phase === "success") {
    // 凭证立刻写入本地存储（默认 ~/.one-memory/cloud-credential.json，0600），不进日志
    try {
      store.write(result.deviceToken, baseUrl);
      const environment = options.environment ?? process.env;
      if (store.backend === "file") {
        try {
          // Match logout's origin/legacy scope. Cleanup is best-effort because
          // default readers already prefer the newly saved file credential.
          tryResolveSystemKeychainStore(
            process.platform,
            environment,
            baseUrl,
          )?.clear();
        } catch {
          // Runner errors can contain credentials; never report them.
        }
      } else if (
        store.backend === "macos-keychain" ||
        store.backend === "linux-secret-service"
      ) {
        // Required: a stale file would shadow the newly saved system credential.
        new FileStore(credentialFilePath(environment), baseUrl).clearForOrigin(
          baseUrl,
        );
      }
    } catch {
      // Never echo a storage exception: a runner may include the stdin command.
      const message = "凭证保存失败，请重新运行 login 授权。";
      if (options.json) out(JSON.stringify({ ok: false, error: message }));
      else err(message);
      return 1;
    }
    // 同时将云端地址写入 cloud-config.json，供 mcp.ts 在无环境变量时使用
    const loginEnv = options.environment ?? process.env;
    persistCloudConfig(baseUrl, loginEnv);
    await notifyCoreCloudSessionChanged(
      "login",
      loginEnv,
      options.fetchImpl,
    );
    await reportCurrentConnectorStatusBestEffort({
      dataDir: defaultDataDir(loginEnv),
      environment: loginEnv,
      executable: process.argv[1],
      cloudBaseUrl: baseUrl,
      token: result.deviceToken,
      ...(options.httpRequest
        ? { httpRequest: options.httpRequest }
        : { fetchImpl: options.fetchImpl ?? fetch }),
      ...(options.reportConnectorStatus
        ? { reportConnectorStatus: options.reportConnectorStatus }
        : {}),
    });
    if (options.json) {
      out(
        JSON.stringify({
          ok: true,
          device_id: result.deviceId,
          backend: store.backend,
        }),
      );
    } else {
      out("已登录。");
      out(`  凭证已存入 ${store.backend}`);
    }
    return 0;
  }

  if (result.phase === "denied") return 4;
  if (result.phase === "expired") return 1;

  if (options.json) {
    out(JSON.stringify({ ok: false, error: "unknown" }));
  }
  return 1;
}

function clearKeychainForOriginIfUnpinned(
  options: LoginCommandOptions,
  environment: NodeJS.ProcessEnv,
  baseUrl: string,
): void {
  if (
    !options.store &&
    !environment.MEMCLOUD_CREDENTIAL_BACKEND?.trim() &&
    !environment.ONE_MEMORY_CLOUD_CREDENTIAL_BACKEND?.trim()
  ) {
    tryResolveSystemKeychainStore(
      process.platform,
      environment,
      baseUrl,
    )?.clear();
  }
}

function clearStaleCredentialsOnUnauthorized(
  options: LoginCommandOptions,
  environment: NodeJS.ProcessEnv,
  baseUrl: string,
  backend: string,
): void {
  if (options.store) {
    try {
      options.store.clear();
    } catch {
      // Best-effort cleanup of injected store.
    }
    return;
  }
  if (!environment.MEMCLOUD_DEVICE_TOKEN?.trim()) {
    try {
      const targetStore = resolveStore(options, baseUrl);
      if (targetStore instanceof FileStore) {
        targetStore.clearForOrigin(baseUrl);
      } else {
        targetStore.clear();
      }
    } catch {
      // Best-effort cleanup of primary store.
    }
    try {
      clearKeychainForOriginIfUnpinned(options, environment, baseUrl);
    } catch {
      // Best-effort cleanup of keychain entry.
    }
    if (backend === "macos-keychain" || backend === "linux-secret-service") {
      try {
        new FileStore(credentialFilePath(environment), baseUrl).clearForOrigin(
          baseUrl,
        );
      } catch {
        // Best-effort cleanup of shadowing file.
      }
    }
  }
}

export async function runLogoutCommand(
  options: LoginCommandOptions,
): Promise<number> {
  const out = options.out ?? ((line) => process.stdout.write(`${line}\n`));
  const err = options.err ?? ((line) => process.stderr.write(`${line}\n`));
  const environment = options.environment ?? process.env;
  let baseUrl: string;
  let store: CredentialStore;
  try {
    baseUrl = resolveBaseUrl(options);
    store = resolveStore(options, baseUrl);
  } catch (error) {
    if (error instanceof CloudAddressRequired) {
      if (options.json)
        out(JSON.stringify({ ok: false, error: error.message }));
      else err(error.message);
      return 1;
    }
    if (error instanceof CredentialStoreUnavailable) {
      err(error.message);
      return 1;
    }
    throw error;
  }
  if (store.backend !== "environment") {
    let token: string | null = null;
    try {
      token = options.store
        ? options.store.read()
        : resolveCredentialForRead(process.platform, environment, baseUrl)
            .token;
    } catch {
      token = null;
    }
    if (token) {
      await revokeDeviceToken({
        baseUrl,
        token,
        fetchImpl: options.fetchImpl,
      });
    }
  }
  if (store instanceof FileStore) {
    store.clearForOrigin(baseUrl);
  } else {
    store.clear();
  }
  // 未显式锁定后端时，若此前用 keychain 登录，一并清理当前 origin 对应的系统钥匙串条目
  clearKeychainForOriginIfUnpinned(options, environment, baseUrl);
  await notifyCoreCloudSessionChanged(
    "logout",
    environment,
    options.fetchImpl,
  );
  if (options.json) {
    out(JSON.stringify({ ok: true }));
  } else {
    out("已清除本机保存的设备凭证。");
    out("已接入的客户端不会自动断开，但下次写入会失败。");
  }
  return 0;
}

export async function runWhoamiCommand(
  options: LoginCommandOptions,
): Promise<number> {
  const out = options.out ?? ((line) => process.stdout.write(`${line}\n`));
  const err = options.err ?? ((line) => process.stderr.write(`${line}\n`));
  const environment = options.environment ?? process.env;
  let baseUrl: string;
  let token: string | null;
  let backend: string;
  try {
    baseUrl = resolveBaseUrl(options);
    if (options.store) {
      token = options.store.read();
      backend = options.store.backend;
    } else {
      ({ token, backend } = resolveCredentialForRead(
        process.platform,
        environment,
        baseUrl,
      ));
    }
  } catch (error) {
    if (error instanceof CloudAddressRequired) {
      if (options.json)
        out(JSON.stringify({ ok: false, error: error.message }));
      else err(error.message);
      return 1;
    }
    if (error instanceof CredentialStoreUnavailable) {
      err(error.message);
      return 1;
    }
    throw error;
  }
  if (options.verify && token !== null) {
    const probe = await probeDeviceMe({
      baseUrl,
      token,
      fetchImpl: options.fetchImpl,
    });
    if (probe.status === "unauthorized") {
      clearStaleCredentialsOnUnauthorized(
        options,
        environment,
        baseUrl,
        backend,
      );
      token = null;
    }
  }
  if (options.json) {
    out(JSON.stringify({ logged_in: token !== null, backend }));
    return token === null ? 3 : 0;
  }
  if (token === null) {
    out("未登录。运行 memcloud login 登录。");
    return 3;
  }
  out(`已登录（凭证存于 ${backend}）。`);
  return 0;
}
