import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  dataDir as resolveDefaultDataDir,
  readCloudConfig,
} from "./cloud-config.js";
import {
  CLOUD_BASE_URL_KEY,
  CLOUD_CREDENTIAL_BACKEND_KEY,
} from "./cloud-target.js";
import { resolveHomeDir } from "./private-fs.js";

/** Shared by executable entries; importing credentials must never run a CLI. */
export interface CloudTokenSource {
  read(environment: NodeJS.ProcessEnv): string | null;
}

/**
 * Keychain naming & backend env vars mirrored 1:1 with
 * `apps/cli/src/cloud-credential.ts` so CLI login and host-bridge MCP/recall
 * share identical origin-bound service lookup and legacy fallback behavior.
 */
export const KEYCHAIN_SERVICE = "memcloud";
export const LEGACY_KEYCHAIN_SERVICE = "memhub-cloud";
export const KEYCHAIN_ACCOUNT = "device-token";
export const CREDENTIAL_BACKEND_KEY = "MEMCLOUD_CREDENTIAL_BACKEND";

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export interface KeychainCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type KeychainCommandRunner = (
  command: string,
  args: string[],
  input?: string,
) => KeychainCommandResult;

export interface CloudTokenSourceOptions {
  platform?: NodeJS.Platform;
  runner?: KeychainCommandRunner;
}

function defaultKeychainRunner(
  command: string,
  args: string[],
  input?: string,
): KeychainCommandResult {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    input,
    windowsHide: true,
    env: { ...process.env, HOME: resolveHomeDir(process.env) ?? os.homedir() },
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    ...(result.error ? { error: result.error } : {}),
  };
}

function isTestIsolated(environment: NodeJS.ProcessEnv): boolean {
  return (
    environment.ONE_MEMORY_TEST_ISOLATED === "1" ||
    process.env.ONE_MEMORY_TEST_ISOLATED === "1"
  );
}

/** Origin-scoped keychain service name matching CLI `KeychainStore` / `SecretServiceStore`. */
export function keychainServiceForOrigin(origin: string): string {
  const normalized = normalizeCloudBaseUrl(origin);
  return normalized ? `${KEYCHAIN_SERVICE}:${normalized}` : KEYCHAIN_SERVICE;
}

function isLegacyOriginCompatible(
  expectedOrigin: string,
  environment: NodeJS.ProcessEnv,
): boolean {
  const persisted = readCloudConfig(environment)?.base_url;
  if (!persisted) return true;
  const normalized = normalizeCloudBaseUrl(persisted);
  return normalized === null || normalized === expectedOrigin;
}

function parseKeychainPayload(
  raw: string,
  expectedOrigin: string,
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
      if (typeof parsed.base_url === "string" && parsed.base_url !== "") {
        const boundOrigin = normalizeCloudBaseUrl(parsed.base_url);
        return boundOrigin !== null && boundOrigin === expectedOrigin
          ? parsed.device_token
          : null;
      }
      if (
        isLegacyEntry &&
        !isLegacyOriginCompatible(expectedOrigin, environment)
      ) {
        return null;
      }
      return parsed.device_token;
    } catch {
      // Not JSON; fall through to raw token string.
    }
  }

  if (isLegacyEntry && !isLegacyOriginCompatible(expectedOrigin, environment)) {
    return null;
  }
  return trimmed;
}

function lookupKeychainEntry(
  platform: NodeJS.Platform,
  runner: KeychainCommandRunner,
  service: string,
): string | null {
  if (service === "" || hasControlChar(service)) return null;
  let result: KeychainCommandResult;
  if (platform === "darwin") {
    result = runner("security", [
      "find-generic-password",
      "-s",
      service,
      "-a",
      KEYCHAIN_ACCOUNT,
      "-w",
    ]);
  } else if (platform === "linux") {
    result = runner("secret-tool", [
      "lookup",
      "service",
      service,
      "account",
      KEYCHAIN_ACCOUNT,
    ]);
  } else {
    return null;
  }
  if (result.error || result.status !== 0) return null;
  const value = result.stdout.trim();
  return value === "" ? null : value;
}

/**
 * Read a device token from the OS keychain for the target origin.
 *
 * Looks up the origin-bound service `memcloud:<origin>` first, then performs
 * a read-only compatibility fallback to the legacy `memhub-cloud` service
 * (refusing cross-origin leaks when `cloud-config.json` names another origin).
 */
export function readDeviceTokenFromKeychain(
  environment: NodeJS.ProcessEnv,
  options?: CloudTokenSourceOptions,
): string | null {
  const target = environment[CLOUD_BASE_URL_KEY];
  if (!target) return null;
  const expectedOrigin = normalizeCloudBaseUrl(target);
  if (expectedOrigin === null) return null;

  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") return null;

  const customRunner = options?.runner;
  if (!customRunner && isTestIsolated(environment)) return null;
  const runner = customRunner ?? defaultKeychainRunner;

  const primaryService = keychainServiceForOrigin(expectedOrigin);
  const primaryRaw = lookupKeychainEntry(platform, runner, primaryService);
  if (primaryRaw !== null) {
    const token = parseKeychainPayload(
      primaryRaw,
      expectedOrigin,
      environment,
      false,
    );
    if (token !== null) return token;
  }

  const legacyRaw = lookupKeychainEntry(
    platform,
    runner,
    LEGACY_KEYCHAIN_SERVICE,
  );
  if (legacyRaw !== null) {
    return parseKeychainPayload(legacyRaw, expectedOrigin, environment, true);
  }

  return null;
}

/**
 * Build a CloudTokenSource with optional platform/runner overrides for testing.
 *
 * Resolution order:
 *   1. `MEMCLOUD_DEVICE_TOKEN` (env override, highest priority)
 *   2. Backend mode (`MEMCLOUD_CREDENTIAL_BACKEND` > `ONE_MEMORY_CLOUD_CREDENTIAL_BACKEND`):
 *      - `file`: read origin-bound `cloud-credential.json` only
 *      - `keychain` / `secret-service`: read OS keychain only (origin-bound + legacy fallback)
 *      - unset: read origin-bound file first, then OS keychain
 *      - `system` / `auto`: try OS keychain first, then fall back to file
 *      - unknown value: fail closed (`null`)
 */
export function createCloudTokenSource(
  options?: CloudTokenSourceOptions,
): CloudTokenSource {
  return {
    read(environment) {
      const explicit = environment.MEMCLOUD_DEVICE_TOKEN?.trim();
      if (explicit) return explicit;

      const requested =
        environment[CREDENTIAL_BACKEND_KEY]?.trim().toLowerCase() ||
        environment[CLOUD_CREDENTIAL_BACKEND_KEY]?.trim().toLowerCase() ||
        "";

      if (requested === "file") {
        return readDeviceTokenFromFile(environment);
      }

      if (requested === "keychain" || requested === "secret-service") {
        return readDeviceTokenFromKeychain(environment, options);
      }

      if (requested === "") {
        return (
          readDeviceTokenFromFile(environment) ??
          readDeviceTokenFromKeychain(environment, options)
        );
      }

      if (requested === "system" || requested === "auto") {
        return (
          readDeviceTokenFromKeychain(environment, options) ??
          readDeviceTokenFromFile(environment)
        );
      }

      return null;
    },
  };
}

export const cloudTokenSource: CloudTokenSource = createCloudTokenSource();

/** Read only a credential bound to the target origin; legacy unbound files
 * require login again. */
export function readDeviceTokenFromFile(
  environment: NodeJS.ProcessEnv,
): string | null {
  const target = environment[CLOUD_BASE_URL_KEY];
  if (!target) return null;
  const expectedOrigin = normalizeCloudBaseUrl(target);
  if (expectedOrigin === null) return null;
  const dataDir = resolveDefaultDataDir(
    environment,
    resolveHomeDir(environment) ?? os.homedir(),
  );
  let parsed: { device_token?: unknown; base_url?: unknown };
  try {
    parsed = JSON.parse(
      readFileSync(path.join(dataDir, "cloud-credential.json"), "utf8"),
    );
  } catch {
    return null;
  }
  if (
    typeof parsed.device_token !== "string" ||
    parsed.device_token === "" ||
    typeof parsed.base_url !== "string" ||
    parsed.base_url === ""
  ) {
    return null;
  }
  const boundOrigin = normalizeCloudBaseUrl(parsed.base_url);
  return boundOrigin !== null && boundOrigin === expectedOrigin
    ? parsed.device_token
    : null;
}

/** Preserve recall CLI origin normalization and its null-on-invalid contract. */
export function normalizeCloudBaseUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed.origin;
}
