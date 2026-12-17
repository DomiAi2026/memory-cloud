import { readCloudConfig } from "./cloud-config.js";
import {
  CLOUD_BASE_URL_KEY,
  DEFAULT_CLOUD_BASE_URL,
  MEMCLOUD_CLOUD_URL_KEY,
} from "./cloud-target.js";

/**
 * Resolve whether the standalone MCP server should run in pure-cloud mode or
 * fall back to a local broker.
 *
 * Precedence:
 * 1. Explicit `ONE_MEMORY_CLOUD_BASE_URL` (empty string forces local broker mode)
 * 2. Explicit `MEMCLOUD_CLOUD_URL` (empty string forces local broker mode)
 * 3. Persisted `cloud-config.json` `base_url`
 * 4. Explicit `ONE_MEMORY_BROKER_DISCOVERY` (preserves local broker installs)
 * 5. Default hosted Memory Cloud (`https://www.memcloud.app`)
 */
export function resolveMcpCloudBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (Object.hasOwn(env, CLOUD_BASE_URL_KEY)) {
    return env[CLOUD_BASE_URL_KEY]?.trim() || undefined;
  }
  if (Object.hasOwn(env, MEMCLOUD_CLOUD_URL_KEY)) {
    return env[MEMCLOUD_CLOUD_URL_KEY]?.trim() || undefined;
  }
  const persisted = readCloudConfig(env)?.base_url?.trim();
  if (persisted) {
    return persisted;
  }
  if (env.ONE_MEMORY_BROKER_DISCOVERY?.trim()) {
    return undefined;
  }
  return DEFAULT_CLOUD_BASE_URL;
}
