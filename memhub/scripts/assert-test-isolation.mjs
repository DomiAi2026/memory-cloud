import path from "node:path";

const RESERVED_PORTS = new Set([8765, 18765]);
const PORT_KEYS = [
  "ONE_MEMORY_PORT",
  "ONE_MEMORY_CORE_PORT",
  "ONE_MEMORY_RUNTIME_PORT",
  "ONE_MEMORY_BROKER_PORT",
];

function fail(message) {
  process.stderr.write(`test isolation refused: ${message}\n`);
  process.exit(78);
}

if (process.env.ONE_MEMORY_TEST_ISOLATED !== "1") {
  fail("run tests through scripts/run-tests-isolated.sh");
}

const isWin32 = process.platform === "win32";

function norm(p) {
  const resolved = path.resolve(p);
  return isWin32 ? resolved.toLowerCase() : resolved;
}

function isInside(child, parent) {
  const c = norm(child);
  const p = norm(parent);
  const sep = p.endsWith(path.sep) ? "" : path.sep;
  return c === p || c.startsWith(`${p}${sep}`);
}

function isExemptWindowsTempRunRoot(targetPath, realHomePath) {
  if (!isWin32) return false;
  const tempBase = norm(path.join(realHomePath, "AppData", "Local", "Temp"));
  const resolved = norm(targetPath);
  const prefix = tempBase.endsWith(path.sep)
    ? tempBase
    : `${tempBase}${path.sep}`;
  if (!resolved.startsWith(prefix)) return false;
  const rel = resolved.slice(prefix.length);
  const firstSegment = rel.split(path.sep)[0] ?? "";
  return firstSegment.startsWith("one-memory-tests.");
}

const realHome = process.env.ONE_MEMORY_TEST_REAL_HOME;
const home = process.env.HOME;
const userProfile = process.env.USERPROFILE;
const dataDir = process.env.ONE_MEMORY_DATA_DIR;
if (!realHome || !home || !dataDir)
  fail("required isolation paths are missing");
if (norm(home) === norm(realHome)) fail("HOME is the real user directory");
if (isWin32 && (!userProfile || norm(userProfile) === norm(realHome)))
  fail("USERPROFILE is the real user directory");
if (
  isInside(dataDir, realHome) &&
  !isExemptWindowsTempRunRoot(dataDir, realHome)
) {
  fail("ONE_MEMORY_DATA_DIR is inside the real user directory");
}

for (const key of PORT_KEYS) {
  const value = Number(process.env[key]);
  if (!Number.isSafeInteger(value) || value < 1024 || value > 65535) {
    fail(`${key} must be an explicit non-privileged test port`);
  }
  if (RESERVED_PORTS.has(value)) fail(`${key} uses a reserved daily port`);
}
