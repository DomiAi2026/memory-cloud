#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REAL_HOME = path.resolve(
  process.env.ONE_MEMORY_TEST_REAL_HOME?.trim() || os.homedir(),
);
const TEMP_BASE = process.env.RUNNER_TEMP?.trim() || os.tmpdir();
const RUN_ROOT = mkdtempSync(path.join(TEMP_BASE, "memcloud-tests."));
const CORE_PORT = 25000 + (process.pid % 10000);
const BROKER_PORT = CORE_PORT + 10000;

const HOME_DIR = path.join(RUN_ROOT, "home");
const DATA_DIR = path.join(RUN_ROOT, "data");
const CONFIG_DIR = path.join(RUN_ROOT, "config");
const APPDATA_DIR = path.join(RUN_ROOT, "appdata");
const LOCALAPPDATA_DIR = path.join(RUN_ROOT, "localappdata");
const TMP_DIR = path.join(RUN_ROOT, "tmp");

for (const directory of [
  HOME_DIR,
  DATA_DIR,
  CONFIG_DIR,
  APPDATA_DIR,
  LOCALAPPDATA_DIR,
  TMP_DIR,
]) {
  mkdirSync(directory, { recursive: true });
}

const isolatedEnv = {
  ...process.env,
  ONE_MEMORY_TEST_ISOLATED: "1",
  ONE_MEMORY_TEST_REAL_HOME: REAL_HOME,
  HOME: HOME_DIR,
  USERPROFILE: HOME_DIR,
  APPDATA: APPDATA_DIR,
  LOCALAPPDATA: LOCALAPPDATA_DIR,
  ONE_MEMORY_DATA_DIR: DATA_DIR,
  ONE_MEMORY_SOURCE_HOME: HOME_DIR,
  ONE_MEMORY_HOST_HOME: HOME_DIR,
  XDG_CONFIG_HOME: CONFIG_DIR,
  TMPDIR: TMP_DIR,
  TEMP: TMP_DIR,
  TMP: TMP_DIR,
  ONE_MEMORY_PORT: String(CORE_PORT),
  ONE_MEMORY_CORE_PORT: String(CORE_PORT),
  ONE_MEMORY_RUNTIME_PORT: String(CORE_PORT),
  ONE_MEMORY_BROKER_PORT: String(BROKER_PORT),
};

function cleanup() {
  if (path.basename(RUN_ROOT).startsWith("memcloud-tests.")) {
    rmSync(RUN_ROOT, { recursive: true, force: true });
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    cleanup();
    process.exit(130);
  });
}

function runPnpm(args) {
  const cmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const result = spawnSync(cmd, args, {
    cwd: ROOT,
    env: isolatedEnv,
    stdio: "inherit",
  });
  return result.status ?? 1;
}

let exitCode = 1;
try {
  const assertStatus = spawnSync(
    process.execPath,
    [path.join(ROOT, "scripts", "assert-test-isolation.mjs")],
    { cwd: ROOT, env: isolatedEnv, stdio: "inherit" },
  ).status ?? 1;
  if (assertStatus !== 0) {
    exitCode = assertStatus;
  } else {
    const argv = process.argv.slice(2);
    const mode = argv[0] ?? "workspace";
    const extra = argv.slice(1);
    if (mode === "workspace") {
      exitCode = runPnpm(["-r", "test", ...extra]);
    } else if (mode === "pnpm") {
      exitCode = runPnpm(extra);
    } else {
      process.stderr.write(`usage: ${process.argv[1]} {workspace|pnpm} [args...]\n`);
      exitCode = 64;
    }
  }
} finally {
  cleanup();
}
process.exit(exitCode);
