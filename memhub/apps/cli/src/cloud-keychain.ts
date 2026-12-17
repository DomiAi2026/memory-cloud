/**
 * 系统钥匙串后端（macOS Keychain / Linux Secret Service）与安全传参工具。
 *
 * 与 `packages/host-bridge/src/cloud-token-source.ts` 保持 1:1 协议一致：
 * - 新版按 origin 绑定 service 名：`memcloud:<origin>`（account=`device-token`）；
 * - 写入时 token 严格走 stdin（macOS `security -i` / Linux `secret-tool store`），
 *   绝不出现在任何子进程 `argv` 中，并校验/转义参数防止命令注入；
 * - 读取时对历史 `memhub-cloud` 条目做只读回退兼容（并结合 `cloud-config.json` 防跨源泄露）。
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveDefaultDataDir,
  resolveHomeDirectory,
} from "@one-memory/runtime-control";

/** 新版钥匙串服务名前缀；按 origin 绑定为 `memcloud:<origin>` */
export const SERVICE = "memcloud";
/** 历史版本使用的钥匙串服务名，仅用于只读回退与退出清理 */
export const LEGACY_SERVICE = "memhub-cloud";
export const ACCOUNT = "device-token";

export class CredentialStoreUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialStoreUnavailable";
  }
}

export interface CredentialStore {
  readonly backend: string;
  read(): string | null;
  write(token: string, baseUrl?: string): void;
  clear(): void;
}

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type CommandRunner = (
  command: string,
  args: string[],
  input?: string,
) => CommandResult;

export interface KeychainStoreOptions {
  boundBaseUrl?: string;
  environment?: NodeJS.ProcessEnv;
  runner?: CommandRunner;
}

/** 默认数据目录：与 ONE_MEMORY_DATA_DIR / MEMCLOUD_DATA_DIR 的约定保持一致 */
export function defaultDataDir(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  return resolveDefaultDataDir(
    resolveHomeDirectory(environment) ?? os.homedir(),
    environment,
  );
}

/** 规范化云端 origin（scheme://host[:port]）；非法地址返回 undefined */
export function normalizeCredentialOrigin(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  return parsed.origin;
}

/** 与 host-bridge 保持一致的 origin 绑定钥匙串 service 名 */
export function keychainServiceForOrigin(origin?: string): string {
  const normalized = normalizeCredentialOrigin(origin);
  return normalized ? `${SERVICE}:${normalized}` : SERVICE;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** 校验写入钥匙串命令的参数，禁止空值与任何控制字符（防止 security -i 换行注入） */
export function assertSafeKeychainArg(value: string, label: string): void {
  if (value === "") {
    throw new CredentialStoreUnavailable(`钥匙串参数 ${label} 不能为空`);
  }
  if (hasControlChar(value)) {
    throw new CredentialStoreUnavailable(
      `钥匙串参数 ${label} 包含非法控制字符，已拒绝执行`,
    );
  }
}

/** 为 macOS `security -i` 交互行安全转义单个参数（双引号包裹，转义反斜杠与双引号） */
export function quoteSecurityInteractiveArg(
  value: string,
  label: string,
): string {
  assertSafeKeychainArg(value, label);
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

export function defaultCommandRunner(
  command: string,
  args: string[],
  input?: string,
): CommandResult {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    input,
    // 凭证不能出现在进程列表里：token 走 stdin，不走 argv
    windowsHide: true,
    env: {
      ...process.env,
      HOME: resolveHomeDirectory(process.env) ?? os.homedir(),
    },
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    ...(result.error ? { error: result.error } : {}),
  };
}

function sanitizeErrorDetail(detail: string, secret: string): string {
  const trimmed = detail.trim();
  if (!trimmed) return "未知错误";
  return secret ? trimmed.split(secret).join("[REDACTED]") : trimmed;
}

function readPersistedCloudOrigin(
  environment: NodeJS.ProcessEnv,
): string | undefined {
  try {
    const raw = readFileSync(
      path.join(defaultDataDir(environment), "cloud-config.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { base_url?: unknown };
    return typeof parsed.base_url === "string"
      ? normalizeCredentialOrigin(parsed.base_url)
      : undefined;
  } catch {
    return undefined;
  }
}

function isLegacyOriginCompatible(
  boundOrigin: string | undefined,
  environment: NodeJS.ProcessEnv,
): boolean {
  if (!boundOrigin) return true;
  const persisted = readPersistedCloudOrigin(environment);
  return persisted === undefined || persisted === boundOrigin;
}

function parseKeychainPayload(
  raw: string,
  boundOrigin: string | undefined,
  environment: NodeJS.ProcessEnv,
  isLegacyEntry: boolean,
): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        device_token?: unknown;
        base_url?: unknown;
      };
      if (
        typeof parsed.device_token !== "string" ||
        parsed.device_token === ""
      ) {
        return null;
      }
      if (boundOrigin !== undefined) {
        if (typeof parsed.base_url === "string" && parsed.base_url !== "") {
          return normalizeCredentialOrigin(parsed.base_url) === boundOrigin
            ? parsed.device_token
            : null;
        }
        if (
          isLegacyEntry &&
          !isLegacyOriginCompatible(boundOrigin, environment)
        ) {
          return null;
        }
      }
      return parsed.device_token;
    } catch {
      // 不是合法 JSON，按纯文本 token 处理
    }
  }

  if (isLegacyEntry && !isLegacyOriginCompatible(boundOrigin, environment)) {
    return null;
  }
  return trimmed;
}

/** macOS：通过 `security -i` 经 stdin 写入，绝不把 token 暴露到进程 argv */
export class KeychainStore implements CredentialStore {
  readonly backend = "macos-keychain";
  readonly #boundOrigin: string | undefined;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #runner: CommandRunner;

  constructor(options: KeychainStoreOptions = {}) {
    this.#boundOrigin = normalizeCredentialOrigin(options.boundBaseUrl);
    this.#environment = options.environment ?? process.env;
    this.#runner = options.runner ?? defaultCommandRunner;
  }

  #readService(service: string): string | null {
    assertSafeKeychainArg(service, "service");
    const result = this.#runner("security", [
      "find-generic-password",
      "-s",
      service,
      "-a",
      ACCOUNT,
      "-w",
    ]);
    if (result.error || result.status !== 0) return null;
    const value = result.stdout.trim();
    return value === "" ? null : value;
  }

  read(): string | null {
    const primaryService = keychainServiceForOrigin(this.#boundOrigin);
    const primaryRaw = this.#readService(primaryService);
    if (primaryRaw !== null) {
      const parsed = parseKeychainPayload(
        primaryRaw,
        this.#boundOrigin,
        this.#environment,
        false,
      );
      if (parsed !== null) return parsed;
    }

    // 只读回退兼容历史 `memhub-cloud` 条目，不破坏已登录用户
    const legacyRaw = this.#readService(LEGACY_SERVICE);
    if (legacyRaw !== null) {
      return parseKeychainPayload(
        legacyRaw,
        this.#boundOrigin,
        this.#environment,
        true,
      );
    }
    return null;
  }

  write(token: string, baseUrl?: string): void {
    const effectiveOrigin =
      normalizeCredentialOrigin(baseUrl) ?? this.#boundOrigin;
    const service = keychainServiceForOrigin(effectiveOrigin);
    // 通过 `security -i` 交互模式从 stdin 传入整条命令与密码，argv 中只有 ["-i"]
    const commandLine = `${[
      "add-generic-password",
      "-U",
      "-s",
      quoteSecurityInteractiveArg(service, "service"),
      "-a",
      quoteSecurityInteractiveArg(ACCOUNT, "account"),
      "-w",
      quoteSecurityInteractiveArg(token, "token"),
    ].join(" ")}\n`;

    const result = this.#runner("security", ["-i"], commandLine);
    if (result.error || result.status !== 0) {
      // Interactive diagnostics may echo the escaped command, including secrets.
      throw new CredentialStoreUnavailable(
        "写入 Keychain 失败：[REDACTED]，未保存凭证",
      );
    }
    // security -i may return 0 even if its inner command failed. Verify only
    // this write's primary service, never a legacy or differently bound entry.
    if (this.#readService(service) !== token) {
      throw new CredentialStoreUnavailable(
        "写入 Keychain 失败：写后读回校验失败",
      );
    }
  }

  clear(): void {
    const primaryService = keychainServiceForOrigin(this.#boundOrigin);
    this.#runner("security", [
      "delete-generic-password",
      "-s",
      primaryService,
      "-a",
      ACCOUNT,
    ]);
    if (isLegacyOriginCompatible(this.#boundOrigin, this.#environment)) {
      this.#runner("security", [
        "delete-generic-password",
        "-s",
        LEGACY_SERVICE,
        "-a",
        ACCOUNT,
      ]);
    }
  }
}

/** Linux：Secret Service（secret-tool），需要 libsecret，token 严格走 stdin */
export class SecretServiceStore implements CredentialStore {
  readonly backend = "linux-secret-service";
  readonly #boundOrigin: string | undefined;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #runner: CommandRunner;

  constructor(options: KeychainStoreOptions = {}) {
    this.#boundOrigin = normalizeCredentialOrigin(options.boundBaseUrl);
    this.#environment = options.environment ?? process.env;
    this.#runner = options.runner ?? defaultCommandRunner;
  }

  #readService(service: string): string | null {
    assertSafeKeychainArg(service, "service");
    const result = this.#runner("secret-tool", [
      "lookup",
      "service",
      service,
      "account",
      ACCOUNT,
    ]);
    if (result.error || result.status !== 0) return null;
    const value = result.stdout.trim();
    return value === "" ? null : value;
  }

  read(): string | null {
    const primaryService = keychainServiceForOrigin(this.#boundOrigin);
    const primaryRaw = this.#readService(primaryService);
    if (primaryRaw !== null) {
      const parsed = parseKeychainPayload(
        primaryRaw,
        this.#boundOrigin,
        this.#environment,
        false,
      );
      if (parsed !== null) return parsed;
    }

    const legacyRaw = this.#readService(LEGACY_SERVICE);
    if (legacyRaw !== null) {
      return parseKeychainPayload(
        legacyRaw,
        this.#boundOrigin,
        this.#environment,
        true,
      );
    }
    return null;
  }

  write(token: string, baseUrl?: string): void {
    const effectiveOrigin =
      normalizeCredentialOrigin(baseUrl) ?? this.#boundOrigin;
    const service = keychainServiceForOrigin(effectiveOrigin);
    assertSafeKeychainArg(service, "service");
    assertSafeKeychainArg(token, "token");
    // token 从 stdin 读，绝不出现在 argv
    const result = this.#runner(
      "secret-tool",
      [
        "store",
        "--label",
        "MemCloud 云端设备凭证",
        "service",
        service,
        "account",
        ACCOUNT,
      ],
      token,
    );
    if (result.error || result.status !== 0) {
      const detail = sanitizeErrorDetail(
        result.stderr || result.error?.message || "",
        token,
      );
      throw new CredentialStoreUnavailable(
        `写入 Secret Service 失败：${detail}`,
      );
    }
  }

  clear(): void {
    const primaryService = keychainServiceForOrigin(this.#boundOrigin);
    this.#runner("secret-tool", [
      "clear",
      "service",
      primaryService,
      "account",
      ACCOUNT,
    ]);
    if (isLegacyOriginCompatible(this.#boundOrigin, this.#environment)) {
      this.#runner("secret-tool", [
        "clear",
        "service",
        LEGACY_SERVICE,
        "account",
        ACCOUNT,
      ]);
    }
  }
}
