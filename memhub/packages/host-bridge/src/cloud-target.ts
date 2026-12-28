/** Where the hosted Memory Cloud service lives, as an MCP entry has to name it.
 *
 * Cloud mode does not change the command a host runs — the same recall CLI is
 * launched with the same arguments. Only the environment differs, so the two
 * variable names and the one rule about what a valid address looks like live
 * here rather than being spelled out again at each call site.
 */

export interface CloudTarget {
  /** Origin only, e.g. "https://memory.example.cn" — no trailing slash, no path. */
  baseUrl: string;
}

/** Origin of the hosted service. The CLI appends `/api/v1/...` to it itself. */
export const CLOUD_BASE_URL_KEY = "ONE_MEMORY_CLOUD_BASE_URL";

/** Public/user-facing alias for the hosted service origin. */
export const MEMCLOUD_CLOUD_URL_KEY = "MEMCLOUD_CLOUD_URL";

/** Default hosted Memory Cloud origin for standalone pure-cloud MCP mode. */
export const DEFAULT_CLOUD_BASE_URL = "https://www.memcloud.app";

/** Names the credential store the CLI reads the device token from. */
export const CLOUD_CREDENTIAL_BACKEND_KEY =
  "ONE_MEMORY_CLOUD_CREDENTIAL_BACKEND";

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

/**
 * Reduce an address the user typed into the origin the env block records.
 *
 * Two things are refused rather than repaired. A path is refused because the
 * API paths are appended by the caller, so `https://host/api/v1` would silently
 * become `https://host/api/v1/api/v1` — a 404 on every recall, which reads to
 * the host exactly like an empty memory store. A non-http scheme is refused
 * because no other scheme reaches the service at all.
 *
 * Trailing slashes are not an error: they are what a browser address bar leaves
 * behind, and they mean the same origin.
 */
export function normalizeCloudBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error(
      "Cloud base URL is empty; expected an http(s) origin such as https://memory.example.cn",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `Cloud base URL is not an absolute URL: "${raw}"; expected an http(s) origin such as https://memory.example.cn`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Cloud base URL must use http or https, got "${parsed.protocol}" in "${raw}"`,
    );
  }
  if (parsed.protocol === "http:" && !isLoopbackHostname(parsed.hostname)) {
    throw new Error(
      `Cloud base URL must use https for non-loopback hosts, got "${raw}"`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(
      `Cloud base URL must not carry credentials in the URL: "${raw}"`,
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname !== "") {
    throw new Error(
      `Cloud base URL must be an origin with no path, got "${parsed.pathname}" in "${raw}"`,
    );
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(
      `Cloud base URL must not carry a query or fragment: "${raw}"`,
    );
  }
  return parsed.origin;
}

/**
 * The env block of a cloud MCP entry. Nothing else belongs in it.
 *
 * The device token is deliberately absent. This map is serialised verbatim into
 * the host's MCP configuration file, which is plain text: readable by every
 * process running as the user, copied into dotfile backups, and frequently
 * pasted into an issue when a connection misbehaves. The token lives in the OS
 * keychain instead (service `memhub-cloud`, account `device-token`), and the
 * `system` backend below is the CLI's instruction to fetch it from there. A
 * token in this map would be a credential leak with no way to revoke it beyond
 * rotating every device.
 *
 * `ONE_MEMORY_BROKER_DISCOVERY` is equally absent: it names a local broker file,
 * and a host that carried both would have to guess which service to call.
 *
 * `NODE_USE_ENV_PROXY=1` carries no credentials; it lets standalone Node 24
 * pure-cloud MCP entries honor `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`.
 */
export function cloudEnv(target: CloudTarget): Record<string, string> {
  return {
    MEMCLOUD_CLOUD_URL: target.baseUrl,
    [CLOUD_BASE_URL_KEY]: target.baseUrl,
    [CLOUD_CREDENTIAL_BACKEND_KEY]: "system",
    NODE_USE_ENV_PROXY: "1",
  };
}
