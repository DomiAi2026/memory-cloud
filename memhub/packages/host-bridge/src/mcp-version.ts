import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

declare const __MEMCLOUD_MCP_VERSION__: string | undefined;

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function resolveMcpServerVersion(): string {
  const embedded =
    typeof __MEMCLOUD_MCP_VERSION__ === "string"
      ? __MEMCLOUD_MCP_VERSION__.trim()
      : "";
  if (embedded && embedded !== "0.0.0" && SEMVER.test(embedded)) {
    return embedded;
  }

  try {
    const raw = readFileSync(
      fileURLToPath(new URL("../package.json", import.meta.url)),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (
      typeof parsed.version === "string" &&
      parsed.version.trim() !== "0.0.0" &&
      SEMVER.test(parsed.version.trim())
    ) {
      return parsed.version.trim();
    }
  } catch {
    // Fall through if package.json is unavailable in a relocated bundle.
  }

  return "0.15.0";
}

export const MCP_SERVER_VERSION = resolveMcpServerVersion();
