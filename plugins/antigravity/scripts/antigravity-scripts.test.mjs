import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  candidateRuntimeRoots,
  findHostBridgeEntry,
  resolveHomeDir,
} from "./memory-cloud-common.mjs";

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Antigravity plugin Windows & cross-platform MJS/CMD launchers", () => {
  it("restores bash/.sh entries in mcp_config.json and hooks.json and ships Windows .cmd launchers", () => {
    const pluginDir = path.resolve(import.meta.dirname, "..");
    const mcpConfig = JSON.parse(
      fs.readFileSync(path.join(pluginDir, "mcp_config.json"), "utf8"),
    );
    assert.equal(mcpConfig.mcpServers.mcp.command, "bash");
    assert.deepEqual(mcpConfig.mcpServers.mcp.args, [
      "${PLUGIN_ROOT}/scripts/memory-cloud-mcp.sh",
    ]);
    assert.equal(mcpConfig.mcpServers.mcp.tools, undefined);

    const hooksConfig = JSON.parse(
      fs.readFileSync(path.join(pluginDir, "hooks.json"), "utf8"),
    );
    assert.equal(
      hooksConfig["memory-cloud"].SessionStart[0].command,
      "./scripts/memory-cloud-hook.sh inject",
    );
    assert.equal(hooksConfig["memory-cloud"].SessionStart[0].timeout, 25);
    assert.equal(hooksConfig["memory-cloud"].PreInvocation[0].timeout, 25);
    assert.equal(
      hooksConfig["memory-cloud"].Stop[0].command,
      "./scripts/memory-cloud-hook.sh sync-notify",
    );
    assert.equal(hooksConfig["memory-cloud"].Stop[0].timeout, 5);

    const mcpCmd = fs.readFileSync(
      path.join(import.meta.dirname, "memory-cloud-mcp.cmd"),
      "utf8",
    );
    assert.ok(mcpCmd.includes(".memcloud\\current\\bin\\node.exe"));
    assert.ok(mcpCmd.includes("One Memory\\current\\bin\\node.exe"));
    assert.ok(mcpCmd.includes("Memory Cloud\\current\\bin\\node.exe"));
    assert.ok(mcpCmd.includes("memory-cloud-mcp.mjs"));

    const hookCmd = fs.readFileSync(
      path.join(import.meta.dirname, "memory-cloud-hook.cmd"),
      "utf8",
    );
    assert.ok(hookCmd.includes(".memcloud\\current\\bin\\node.exe"));
    assert.ok(hookCmd.includes("memory-cloud-hook.mjs"));
  });

  it("prefers USERPROFILE over POSIX /c/Users HOME on win32 and finds current/ and release.build_number", () => {
    assert.equal(
      resolveHomeDir(
        { HOME: "/c/Users/Alice", USERPROFILE: "C:\\Users\\Alice" },
        "win32",
      ),
      "C:\\Users\\Alice",
    );

    const winRoots = candidateRuntimeRoots({
      env: {
        PATH: "C:\\Tools",
        PROGRAMFILES: "C:\\Program Files",
        LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
      },
      platform: "win32",
      homeDir: "C:\\Users\\Alice",
    });
    assert.ok(winRoots.includes("C:\\Users\\Alice\\.memcloud\\current"));
    assert.ok(
      winRoots.includes(
        "C:\\Users\\Alice\\AppData\\Local\\One Memory\\current",
      ),
    );
    assert.ok(winRoots.includes("C:\\Program Files\\Memory Cloud\\resources"));

    const tmp = makeTempDir("ag-mjs-roots-");
    const installRoot = path.join(tmp, "custom-install");
    const binDir = path.join(installRoot, "bin");
    const bridgeDir = path.join(installRoot, "current", "host-bridge");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(bridgeDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "memcloud"), "#!/bin/sh\n");
    fs.writeFileSync(path.join(bridgeDir, "mcp.cjs"), "// mcp\n");
    fs.writeFileSync(
      path.join(bridgeDir, "recall-cli.cjs"),
      "// --sync-notify\n",
    );
    fs.writeFileSync(
      path.join(installRoot, "current", "package.json"),
      JSON.stringify({ version: "0.7.0", release: { build_number: 42 } }),
    );

    const roots = candidateRuntimeRoots({
      env: { PATH: binDir },
      platform: process.platform,
      homeDir: tmp,
    });
    const realInstallRoot = fs.realpathSync(installRoot);
    assert.ok(roots.includes(path.join(realInstallRoot, "current")));

    const entry = findHostBridgeEntry("mcp.cjs", {
      env: { PATH: binDir },
      platform: process.platform,
      homeDir: tmp,
    });
    assert.equal(entry, fs.realpathSync(path.join(bridgeDir, "mcp.cjs")));
  });

  it("forwards argv and emits local-mode missing-credential stderr notice in memory-cloud-mcp.mjs", () => {
    const tmp = makeTempDir("ag-mjs-mcp-");
    const runtimeRoot = path.join(tmp, "runtime");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(path.join(runtimeRoot, "bin"), { recursive: true });
    fs.mkdirSync(path.join(runtimeRoot, "host-bridge"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(runtimeRoot, "bin", "node"));
    fs.writeFileSync(
      path.join(runtimeRoot, "host-bridge", "mcp.cjs"),
      "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');\n",
    );

    const result = spawnSync(
      process.execPath,
      [
        path.join(import.meta.dirname, "memory-cloud-mcp.mjs"),
        "--stdio",
        "--tag",
      ],
      {
        env: {
          ...process.env,
          HOME: tmp,
          ONE_MEMORY_RUNTIME_ROOT: runtimeRoot,
          ONE_MEMORY_DATA_DIR: dataDir,
          ONE_MEMORY_CLOUD_BASE_URL: "",
        },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0);
    assert.match(result.stderr, /memcloud host authorize antigravity/);
    assert.deepEqual(JSON.parse(result.stdout), { argv: ["--stdio", "--tag"] });
  });

  it("exits 0 with {} when stdin hangs in memory-cloud-hook.mjs", async () => {
    const tmp = makeTempDir("ag-mjs-hook-");
    const runtimeRoot = path.join(tmp, "runtime");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(path.join(runtimeRoot, "bin"), { recursive: true });
    fs.mkdirSync(path.join(runtimeRoot, "host-bridge"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(runtimeRoot, "bin", "node"));
    fs.writeFileSync(
      path.join(runtimeRoot, "host-bridge", "recall-cli.cjs"),
      "process.stdout.write('{}');\n",
    );

    const child = spawn(
      process.execPath,
      [path.join(import.meta.dirname, "memory-cloud-hook.mjs"), "sync-notify"],
      {
        env: {
          ...process.env,
          HOME: tmp,
          ONE_MEMORY_RUNTIME_ROOT: runtimeRoot,
          ONE_MEMORY_DATA_DIR: dataDir,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    // Keep stdin open intentionally to exercise the deadline guard.
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    const code = await new Promise((resolve) => {
      child.once("exit", (exitCode) => resolve(exitCode));
    });
    assert.equal(code, 0);
    assert.equal(stdout, "{}\n");
  });
});
