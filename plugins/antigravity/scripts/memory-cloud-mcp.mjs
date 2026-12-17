import { spawn } from "node:child_process";
import {
  buildChildEnv,
  findHostBridgeEntry,
  findHostCredential,
  findNodeExecutable,
  readCloudBaseUrl,
  resolveDataDir,
  resolveHomeDir,
} from "./memory-cloud-common.mjs";

const mcpEntry = findHostBridgeEntry("mcp.cjs", {
  pluginScriptDir: import.meta.dirname,
});
if (!mcpEntry) {
  process.stderr.write(
    "Memory Cloud MCP entry (host-bridge/mcp.cjs) not found. Install Memory Cloud CLI or Desktop App, or set ONE_MEMORY_RUNTIME_ROOT.\n",
  );
  process.exit(1);
}

const nodeBin = findNodeExecutable(mcpEntry);
if (!nodeBin) {
  process.stderr.write(
    "Node.js runtime for Memory Cloud MCP server not found. Set ONE_MEMORY_NODE.\n",
  );
  process.exit(1);
}

const homeDir = resolveHomeDir(process.env);
const dataDir = resolveDataDir(process.env, homeDir);
if (!dataDir) {
  process.stderr.write(
    "HOME/USERPROFILE is unset and ONE_MEMORY_DATA_DIR is not provided.\n",
  );
  process.exit(1);
}

const credentialFile = findHostCredential(dataDir, process.env);
const isCloudMode = Object.hasOwn(process.env, "ONE_MEMORY_CLOUD_BASE_URL")
  ? Boolean(process.env.ONE_MEMORY_CLOUD_BASE_URL?.trim())
  : Object.hasOwn(process.env, "MEMCLOUD_CLOUD_URL")
    ? Boolean(process.env.MEMCLOUD_CLOUD_URL?.trim())
    : Boolean(readCloudBaseUrl(dataDir));
if (!isCloudMode && !credentialFile) {
  process.stderr.write(
    "Memory Cloud local mode requires an Antigravity host credential. Run `memcloud host authorize antigravity` (local mode) or `memcloud login` (cloud mode), then restart Antigravity.\n",
  );
}

const childEnv = buildChildEnv({
  env: process.env,
  dataDir,
  credentialFile,
  includeCloudConfig: true,
});

const child = spawn(nodeBin, [mcpEntry, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: childEnv,
  windowsHide: true,
});

child.on("error", (error) => {
  process.stderr.write(
    `Failed to launch Memory Cloud MCP server: ${error.message}\n`,
  );
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
