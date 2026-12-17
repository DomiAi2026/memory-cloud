/**
 * Persisted cloud route: ONE_MEMORY_DATA_DIR/cloud-config.json
 *
 * Written by `memcloud login` so that mcp.ts and runtime-cli can route to the
 * cloud service even when no environment variable is set — i.e. when a host
 * was installed with the cloud env block and the user opens a new terminal.
 *
 * Schema is intentionally narrow: only `base_url` travels in this file.
 * The device token never appears here (same reason it is absent from the MCP
 * env block: this file is readable by every process running as the user).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathPlatformFor, resolveHomeDir } from "./private-fs.js";

export const CLOUD_CONFIG_FILENAME = "cloud-config.json";

export interface CloudConfig {
  schema_version: 1;
  /** Origin only — no trailing slash, no path. */
  base_url: string;
}

/** Resolve the data directory from the environment, defaulting to `.memcloud-data`
 *  with automatic fallback to an existing legacy `.one-memory` directory. */
export function dataDir(
  environment: NodeJS.ProcessEnv,
  homeOverride?: string,
): string {
  const overrideOneMemory = environment.ONE_MEMORY_DATA_DIR?.trim();
  if (overrideOneMemory) return overrideOneMemory;
  const overrideMemcloud = environment.MEMCLOUD_DATA_DIR?.trim();
  if (overrideMemcloud) return overrideMemcloud;
  const home =
    homeOverride ??
    resolveHomeDir(environment) ??
    (environment === process.env ? os.homedir() : "");
  const paths =
    pathPlatformFor(process.platform, home) === "win32" ? path.win32 : path;
  const preferred = paths.join(home, ".memcloud-data");
  const legacy = paths.join(home, ".one-memory");
  if (existsSync(preferred)) return preferred;
  if (existsSync(legacy)) return legacy;
  return preferred;
}

export function cloudConfigPath(environment: NodeJS.ProcessEnv): string {
  return path.join(dataDir(environment), CLOUD_CONFIG_FILENAME);
}

/**
 * Read the persisted cloud config, returning null when absent or unparseable.
 *
 * Never throws: a missing or corrupt file is the same as "not configured".
 */
export function readCloudConfig(
  environment: NodeJS.ProcessEnv = process.env,
): CloudConfig | null {
  try {
    const raw = readFileSync(cloudConfigPath(environment), "utf8");
    const parsed = JSON.parse(raw) as {
      schema_version?: unknown;
      base_url?: unknown;
    };
    if (
      parsed.schema_version !== 1 ||
      typeof parsed.base_url !== "string" ||
      parsed.base_url === ""
    ) {
      return null;
    }
    return { schema_version: 1, base_url: parsed.base_url };
  } catch {
    return null;
  }
}

/**
 * Persist the cloud origin.  Creates the data directory when needed.
 *
 * The file is 0600 — same as cloud-credential.json — because knowing which
 * cloud service is in use is not itself secret, but the file lives next to
 * the credential file and should have the same posture.
 */
export function writeCloudConfig(
  baseUrl: string,
  environment: NodeJS.ProcessEnv = process.env,
): void {
  const dir = dataDir(environment);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const config: CloudConfig = { schema_version: 1, base_url: baseUrl };
  writeFileSync(
    cloudConfigPath(environment),
    `${JSON.stringify(config, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}
