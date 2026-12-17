import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function isWindowsPathLike(target) {
  return /^[A-Za-z]:[\\/]/.test(target) || target.startsWith("\\\\");
}

function envValue(env, name) {
  const target = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target && typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

/** Resolve the user's home directory across POSIX and Windows environments. */
export function resolveHomeDir(env = process.env, platform = process.platform) {
  const home = env.HOME?.trim();
  const userProfile = env.USERPROFILE?.trim();
  const homeDrive = env.HOMEDRIVE?.trim();
  const homePath = env.HOMEPATH?.trim();
  const effectiveWin32 =
    platform === "win32" ||
    (userProfile !== undefined && isWindowsPathLike(userProfile)) ||
    (home !== undefined && isWindowsPathLike(home));
  if (effectiveWin32) {
    if (home && isWindowsPathLike(home)) return home;
    if (userProfile) return userProfile;
    if (homeDrive && homePath) return `${homeDrive}${homePath}`;
    if (home) return home;
    return "";
  }
  if (home) return home;
  if (userProfile) return userProfile;
  if (homeDrive && homePath) return `${homeDrive}${homePath}`;
  return "";
}

/** Resolve the Memory Cloud data directory (`.memcloud-data` with `.one-memory` upgrade fallback). */
export function resolveDataDir(
  env = process.env,
  homeDir = resolveHomeDir(env),
) {
  const explicit =
    env.ONE_MEMORY_DATA_DIR?.trim() || env.MEMCLOUD_DATA_DIR?.trim();
  if (explicit) return explicit;
  if (!homeDir) return "";
  const joiner = isWindowsPathLike(homeDir) ? path.win32 : path;
  const preferred = joiner.join(homeDir, ".memcloud-data");
  const legacy = joiner.join(homeDir, ".one-memory");
  if (fs.existsSync(preferred)) return preferred;
  if (fs.existsSync(legacy)) return legacy;
  return preferred;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readRuntimeMeta(root) {
  for (const name of [
    "runtime-manifest.json",
    "manifest.json",
    "package.json",
  ]) {
    const doc = readJsonSafe(path.join(root, name));
    if (!doc || typeof doc !== "object") continue;
    const rawBuild = doc.build_number ?? doc.release?.build_number;
    const buildNumber = Number.isInteger(rawBuild) ? rawBuild : 0;
    const version =
      typeof doc.version === "string" && /^\d+\.\d+\.\d+/.test(doc.version)
        ? doc.version.match(/^(\d+\.\d+\.\d+)/)[1]
        : "0.0.0";
    return { buildNumber, version };
  }
  return { buildNumber: 0, version: "0.0.0" };
}

function compareSemver(left, right) {
  const a = left.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const b = right.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  }
  return 0;
}

function isBetterRuntime(cand, best) {
  if (!best) return true;
  if (cand.cap !== best.cap) return cand.cap > best.cap;
  if (cand.buildNumber !== best.buildNumber)
    return cand.buildNumber > best.buildNumber;
  if (cand.mtimeMs !== best.mtimeMs) return cand.mtimeMs > best.mtimeMs;
  return compareSemver(cand.version, best.version) > 0;
}

function resolveRealPath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return targetPath;
  }
}

function isFileSafe(targetPath) {
  try {
    return fs.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function isExecutableSafe(targetPath, platform = process.platform) {
  try {
    const info = fs.statSync(targetPath);
    if (!info.isFile()) return false;
    if (platform === "win32") return true;
    fs.accessSync(targetPath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function envPathEntries(env = process.env, platform = process.platform) {
  const raw = envValue(env, "PATH");
  if (typeof raw !== "string" || !raw) return [];
  const delimiter = platform === "win32" ? ";" : path.delimiter;
  return raw.split(delimiter).filter(Boolean);
}

export function candidateRuntimeRoots({
  env = process.env,
  platform = process.platform,
  homeDir = resolveHomeDir(env, platform),
} = {}) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const roots = [];
  const cliBins = [];

  const pathDirs = envPathEntries(env, platform);
  const cmdSuffixes =
    platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const name of ["memcloud", "memhub", "one-memory"]) {
    for (const dir of pathDirs) {
      for (const suffix of cmdSuffixes) {
        cliBins.push(paths.join(dir, `${name}${suffix}`));
      }
    }
  }

  if (homeDir) {
    for (const name of ["memcloud", "memhub", "one-memory"]) {
      for (const suffix of cmdSuffixes) {
        cliBins.push(paths.join(homeDir, ".local", "bin", `${name}${suffix}`));
        cliBins.push(
          paths.join(homeDir, ".memcloud", "bin", `${name}${suffix}`),
        );
      }
    }
  }

  for (const binCandidate of cliBins) {
    if (!isFileSafe(binCandidate)) continue;
    const realBin = resolveRealPath(binCandidate);
    const root = paths.dirname(paths.dirname(realBin));
    roots.push(root);
    roots.push(paths.join(root, "current"));
  }

  if (homeDir) {
    roots.push(paths.join(homeDir, ".memcloud", "current"));
    if (platform === "win32") {
      const localAppData =
        envValue(env, "LOCALAPPDATA")?.trim() ||
        paths.join(homeDir, "AppData", "Local");
      roots.push(paths.join(localAppData, "Memory Cloud", "current"));
      roots.push(paths.join(localAppData, "One Memory", "current"));
      roots.push(
        paths.join(localAppData, "Programs", "Memory Cloud", "resources"),
      );
      roots.push(
        paths.join(localAppData, "Programs", "One Memory", "resources"),
      );
      roots.push(paths.join(localAppData, "Programs", "MemHub", "resources"));
    } else if (platform === "darwin") {
      roots.push(
        paths.join(
          homeDir,
          "Library",
          "Application Support",
          "Memory Cloud",
          "current",
        ),
      );
      roots.push(
        paths.join(
          homeDir,
          "Library",
          "Application Support",
          "One Memory",
          "current",
        ),
      );
      roots.push(
        paths.join(
          homeDir,
          "Applications",
          "Memory Cloud.app",
          "Contents",
          "Resources",
        ),
      );
      roots.push(
        paths.join(
          homeDir,
          "Applications",
          "MemHub.app",
          "Contents",
          "Resources",
        ),
      );
      roots.push(
        paths.join(
          homeDir,
          "Applications",
          "One Memory.app",
          "Contents",
          "Resources",
        ),
      );
    } else {
      const xdgData =
        env.XDG_DATA_HOME?.trim() || paths.join(homeDir, ".local", "share");
      roots.push(paths.join(xdgData, "memcloud", "current"));
      roots.push(paths.join(xdgData, "memory-cloud", "current"));
      roots.push(paths.join(xdgData, "one-memory", "current"));
    }
  }

  if (platform === "win32") {
    const programFiles = envValue(env, "ProgramFiles")?.trim();
    const programFilesX86 = envValue(env, "ProgramFiles(x86)")?.trim();
    for (const base of [programFiles, programFilesX86].filter(Boolean)) {
      roots.push(paths.join(base, "Memory Cloud", "resources"));
      roots.push(paths.join(base, "One Memory", "resources"));
      roots.push(paths.join(base, "MemHub", "resources"));
    }
  } else if (platform === "darwin") {
    roots.push("/Applications/Memory Cloud.app/Contents/Resources");
    roots.push("/Applications/MemHub.app/Contents/Resources");
    roots.push("/Applications/One Memory.app/Contents/Resources");
  }

  return Array.from(new Set(roots));
}

export function findHostBridgeEntry(
  entryFilename,
  {
    env = process.env,
    platform = process.platform,
    pluginScriptDir = import.meta.dirname,
    homeDir = resolveHomeDir(env, platform),
  } = {},
) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const isMcp = entryFilename === "mcp.cjs";
  const explicitEntry = isMcp
    ? env.ONE_MEMORY_MCP_ENTRY?.trim() || env.MEMCLOUD_MCP_ENTRY?.trim()
    : env.ONE_MEMORY_RECALL_CLI?.trim() || env.MEMCLOUD_RECALL_CLI?.trim();
  if (explicitEntry && isFileSafe(explicitEntry)) {
    return explicitEntry;
  }

  const explicitRoot =
    env.ONE_MEMORY_RUNTIME_ROOT?.trim() || env.MEMCLOUD_RUNTIME_ROOT?.trim();
  if (explicitRoot) {
    const candidate = paths.join(explicitRoot, "host-bridge", entryFilename);
    if (isFileSafe(candidate)) return candidate;
  }

  let best = null;
  for (const rawRoot of candidateRuntimeRoots({ env, platform, homeDir })) {
    const root = resolveRealPath(rawRoot);
    const entry = paths.join(root, "host-bridge", entryFilename);
    if (!isFileSafe(entry)) continue;
    const realEntry = resolveRealPath(entry);
    let cap = 0;
    try {
      const recallCli = paths.join(root, "host-bridge", "recall-cli.cjs");
      if (
        isFileSafe(recallCli) &&
        fs.readFileSync(recallCli, "utf8").includes("--sync-notify")
      ) {
        cap = 1;
      }
    } catch {}
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(realEntry).mtimeMs;
    } catch {}
    const { buildNumber, version } = readRuntimeMeta(root);
    const cand = { entry, cap, buildNumber, mtimeMs, version };
    if (isBetterRuntime(cand, best)) {
      best = cand;
    }
  }
  if (best) return best.entry;

  if (pluginScriptDir) {
    const repoEntry = path.resolve(
      pluginScriptDir,
      "../../../memhub/packages/host-bridge/dist",
      entryFilename,
    );
    if (isFileSafe(repoEntry)) return resolveRealPath(repoEntry);
  }
  return null;
}

export function findNodeExecutable(
  entryPath,
  { env = process.env, platform = process.platform } = {},
) {
  const explicitNode = env.ONE_MEMORY_NODE?.trim() || env.MEMCLOUD_NODE?.trim();
  if (explicitNode && isExecutableSafe(explicitNode, platform)) {
    return explicitNode;
  }

  const bridgeDir = path.dirname(entryPath);
  const runtimeRoot = path.dirname(bridgeDir);
  const bundledNode = path.join(
    runtimeRoot,
    "bin",
    platform === "win32" ? "node.exe" : "node",
  );
  if (isExecutableSafe(bundledNode, platform)) return bundledNode;

  const execBase = path.basename(process.execPath).toLowerCase();
  if (
    (execBase === "node" || execBase === "node.exe") &&
    isExecutableSafe(process.execPath, platform)
  ) {
    return process.execPath;
  }

  const nodeNames = platform === "win32" ? ["node.exe"] : ["node"];
  for (const dir of envPathEntries(env, platform)) {
    for (const name of nodeNames) {
      const candidate = path.join(dir, name);
      if (isExecutableSafe(candidate, platform)) return candidate;
    }
  }
  if (platform !== "win32") {
    for (const candidate of [
      "/opt/homebrew/bin/node",
      "/usr/local/bin/node",
      "/usr/bin/node",
    ]) {
      if (isExecutableSafe(candidate, platform)) return candidate;
    }
  }

  const appContents = path.dirname(runtimeRoot);
  const desktopCandidates =
    platform === "win32"
      ? [
          path.join(appContents, "Memory Cloud.exe"),
          path.join(appContents, "MemHub.exe"),
          path.join(appContents, "One Memory.exe"),
        ]
      : platform === "darwin"
        ? [
            path.join(appContents, "MacOS", "Memory Cloud"),
            path.join(appContents, "MacOS", "MemHub"),
            path.join(appContents, "MacOS", "One Memory"),
          ]
        : [];
  for (const candidate of desktopCandidates) {
    if (isExecutableSafe(candidate, platform)) return candidate;
  }
  return null;
}

export function readCloudBaseUrl(dataDir) {
  if (!dataDir) return "";
  const doc = readJsonSafe(path.join(dataDir, "cloud-config.json"));
  if (
    doc &&
    doc.schema_version === 1 &&
    typeof doc.base_url === "string" &&
    /^https?:\/\//.test(doc.base_url.trim())
  ) {
    return doc.base_url.trim();
  }
  return "";
}

export function findHostCredential(dataDir, env = process.env) {
  const explicit = env.ONE_MEMORY_HOST_CREDENTIAL_FILE?.trim();
  if (explicit) return explicit;
  if (!dataDir) return "";

  const direct = path.join(dataDir, "hosts", "antigravity", "credential");
  try {
    fs.accessSync(direct, fs.constants.R_OK);
    return direct;
  } catch {}

  const installsDir = path.join(dataDir, "host-permissions", "installations");
  const grantsFile = path.join(
    dataDir,
    "host-permissions",
    "grants",
    "host-grants.json",
  );
  const grantStatus = new Map();
  const grantsDoc = readJsonSafe(grantsFile);
  if (grantsDoc && Array.isArray(grantsDoc.installations)) {
    for (const item of grantsDoc.installations) {
      if (
        item &&
        typeof item.installationId === "string" &&
        typeof item.status === "string"
      ) {
        grantStatus.set(item.installationId, item.status);
      }
    }
  }

  let best = null;
  let entries = [];
  try {
    entries = fs.readdirSync(installsDir, { withFileTypes: true });
  } catch {
    return "";
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(installsDir, entry.name);
    const metaPath = path.join(dir, "installation.json");
    const credPath = path.join(dir, "credential");
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (!meta || meta.hostId !== "antigravity" || meta.complete !== true)
        continue;
      if (meta.revoked === true || meta.status === "revoked" || meta.revokedAt)
        continue;
      const gStatus =
        typeof meta.installationId === "string"
          ? grantStatus.get(meta.installationId)
          : undefined;
      if (gStatus === "revoked") continue;
      fs.accessSync(credPath, fs.constants.R_OK);
      const metaStat = fs.statSync(metaPath);
      const credStat = fs.statSync(credPath);
      if (!credStat.isFile() || credStat.size === 0) continue;
      const approvedRank = gStatus === "approved" ? 1 : 0;
      const mtimeMs = Math.max(metaStat.mtimeMs, credStat.mtimeMs);
      if (
        !best ||
        approvedRank > best.approvedRank ||
        (approvedRank === best.approvedRank && mtimeMs > best.mtimeMs)
      ) {
        best = { credPath, approvedRank, mtimeMs };
      }
    } catch {}
  }
  return best ? best.credPath : "";
}

export function buildChildEnv({
  env = process.env,
  dataDir,
  credentialFile,
  includeCloudConfig = true,
} = {}) {
  const childEnv = {
    ...env,
    ELECTRON_RUN_AS_NODE: "1",
    ONE_MEMORY_DATA_DIR: dataDir,
    MEMCLOUD_DATA_DIR: dataDir,
    ONE_MEMORY_HOST_ID: env.ONE_MEMORY_HOST_ID || "antigravity",
    MEMCLOUD_HOST_ID: env.MEMCLOUD_HOST_ID || "antigravity",
    ONE_MEMORY_BROKER_DISCOVERY:
      env.ONE_MEMORY_BROKER_DISCOVERY ||
      path.join(dataDir, "integrations", "cursor-broker.json"),
  };
  if (credentialFile) {
    childEnv.ONE_MEMORY_HOST_CREDENTIAL_FILE = credentialFile;
  }
  if (
    includeCloudConfig &&
    !Object.hasOwn(env, "ONE_MEMORY_CLOUD_BASE_URL") &&
    !Object.hasOwn(env, "MEMCLOUD_CLOUD_URL")
  ) {
    const cloudUrl = readCloudBaseUrl(dataDir);
    if (cloudUrl) {
      childEnv.ONE_MEMORY_CLOUD_BASE_URL = cloudUrl;
    }
  }
  return childEnv;
}

export function defaultDataDirFallback() {
  return resolveDataDir(
    process.env,
    resolveHomeDir(process.env) || os.homedir(),
  );
}
