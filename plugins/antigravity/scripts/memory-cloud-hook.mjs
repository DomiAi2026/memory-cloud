import { spawnSync } from "node:child_process";
import {
  buildChildEnv,
  findHostBridgeEntry,
  findHostCredential,
  findNodeExecutable,
  resolveDataDir,
  resolveHomeDir,
} from "./memory-cloud-common.mjs";

let emitted = false;
function emitFailOpen() {
  if (emitted) return;
  emitted = true;
  process.stdout.write("{}\n");
}

function readAllStdin(timeoutMs) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    const limit = 256 * 1024;
    let settled = false;
    const finish = (buf) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(buf);
    };
    const timer = setTimeout(() => {
      emitFailOpen();
      process.exit(0);
    }, timeoutMs);
    timer.unref?.();
    process.stdin.on("data", (chunk) => {
      const buf = Buffer.from(chunk);
      if (total + buf.length <= limit) {
        chunks.push(buf);
      }
      total += buf.length;
    });
    process.stdin.on("end", () => finish(Buffer.concat(chunks)));
    process.stdin.on("error", () => finish(Buffer.alloc(0)));
  });
}

async function main() {
  const mode = process.argv[2] || "";
  const flag =
    mode === "inject"
      ? "--inject"
      : mode === "sync-notify"
        ? "--sync-notify"
        : null;
  if (!flag) {
    emitFailOpen();
    return;
  }

  const recallCli = findHostBridgeEntry("recall-cli.cjs", {
    pluginScriptDir: import.meta.dirname,
  });
  if (!recallCli) {
    emitFailOpen();
    return;
  }

  const nodeBin = findNodeExecutable(recallCli);
  const homeDir = resolveHomeDir(process.env);
  const dataDir = resolveDataDir(process.env, homeDir);
  if (!nodeBin || !dataDir) {
    emitFailOpen();
    return;
  }

  const credentialFile = findHostCredential(dataDir, process.env);
  const childEnv = buildChildEnv({
    env: process.env,
    dataDir,
    credentialFile,
    includeCloudConfig: mode === "inject",
  });

  const hookTimeoutMs = mode === "sync-notify" ? 4500 : 19500;
  const deadline = Date.now() + hookTimeoutMs;
  const stdinBuffer = await readAllStdin(Math.max(100, deadline - Date.now()));
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    emitFailOpen();
    return;
  }
  const result = spawnSync(nodeBin, [recallCli, flag, "antigravity"], {
    input: stdinBuffer,
    encoding: "utf8",
    timeout: remainingMs,
    killSignal: "SIGKILL",
    maxBuffer: 256 * 1024,
    stdio: ["pipe", "pipe", "ignore"],
    env: childEnv,
    windowsHide: true,
  });

  const stdout = typeof result.stdout === "string" ? result.stdout.trim() : "";
  if (result.status === 0 && stdout.startsWith("{")) {
    emitted = true;
    process.stdout.write(`${stdout}\n`);
    return;
  }
  emitFailOpen();
}

main()
  .catch(() => {
    emitFailOpen();
  })
  .finally(() => {
    process.exit(0);
  });
