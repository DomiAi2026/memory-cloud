import { lstat, readdir, readlink, rm } from "node:fs/promises";
import path from "node:path";
import {
  isValidVersionDirName,
  readPreviousHealthy,
} from "./auto-update-state.js";
import {
  isPathWithinRoot,
  normalizeReadlinkTarget,
  sameFilePath,
} from "./fs-security.js";

export const DEFAULT_STAGING_MAX_AGE_MS = 60 * 60 * 1000;

const LOCKED_ERROR_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export interface VersionGcOptions {
  installRoot: string;
  keepNames?: readonly string[];
  stagingMaxAgeMs?: number;
  nowMs?: number;
  platform?: NodeJS.Platform;
  rmImpl?: (
    target: string,
    options: { recursive: boolean; force: boolean },
  ) => Promise<void>;
}

export interface VersionGcResult {
  removed: string[];
  skippedLocked: string[];
}

function isStagingEntryName(name: string): boolean {
  return name.startsWith(".") || name.includes(".stage.");
}

/**
 * Garbage-collect obsolete directories under `<installRoot>/versions/`.
 * Always preserves:
 *  - the currently linked target of `<installRoot>/current`,
 *  - the target recorded in `<installRoot>/previous-healthy.json`,
 *  - any directory name passed in `keepNames`.
 *
 * Never follows symlinks outside `versions/`, skips hidden/staging dirs younger
 * than `stagingMaxAgeMs` (default 1h), and silently skips Windows/OS file-lock
 * errors (`EPERM`, `EBUSY`, `EACCES`).
 */
export async function gcOldVersions(
  options: VersionGcOptions,
): Promise<VersionGcResult> {
  const removed: string[] = [];
  const skippedLocked: string[] = [];
  const platform = options.platform ?? process.platform;
  const nowMs = options.nowMs ?? Date.now();
  const stagingMaxAgeMs =
    options.stagingMaxAgeMs ?? DEFAULT_STAGING_MAX_AGE_MS;
  const rmFn = options.rmImpl ?? rm;

  const installRoot = path.resolve(options.installRoot);
  const versionsDir = path.join(installRoot, "versions");

  const rootInfo = await lstat(installRoot).catch(() => null);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) {
    return { removed, skippedLocked };
  }
  const versionsInfo = await lstat(versionsDir).catch(() => null);
  if (!versionsInfo?.isDirectory() || versionsInfo.isSymbolicLink()) {
    return { removed, skippedLocked };
  }

  // Always fail closed if `current` is absent, non-symlink, or points outside `versions/`.
  const currentLink = path.join(installRoot, "current");
  const currentInfo = await lstat(currentLink).catch(() => null);
  if (!currentInfo?.isSymbolicLink()) {
    return { removed, skippedLocked };
  }
  let currentTargetName: string;
  try {
    const rawTarget = await readlink(currentLink);
    const resolvedTarget = path.resolve(
      installRoot,
      normalizeReadlinkTarget(rawTarget, platform),
    );
    if (
      !isPathWithinRoot(versionsDir, resolvedTarget, platform) ||
      !sameFilePath(path.dirname(resolvedTarget), versionsDir, platform)
    ) {
      return { removed, skippedLocked };
    }
    currentTargetName = path.basename(resolvedTarget);
  } catch {
    return { removed, skippedLocked };
  }

  const protectedNames = new Set<string>([currentTargetName]);
  if (platform === "win32") {
    protectedNames.add(currentTargetName.toLowerCase());
  }

  let previousHealthy;
  try {
    previousHealthy = await readPreviousHealthy(installRoot, { strict: true });
  } catch {
    // Fail closed on unreadable/unsafe/corrupt previous-healthy metadata so GC
    // never removes the rollback target (ENOENT already returns null).
    return { removed, skippedLocked };
  }
  if (previousHealthy !== null) {
    protectedNames.add(previousHealthy.version_dir_name);
    if (platform === "win32") {
      protectedNames.add(previousHealthy.version_dir_name.toLowerCase());
    }
  }
  for (const name of options.keepNames ?? []) {
    if (typeof name === "string" && name.length > 0) {
      protectedNames.add(name);
      if (platform === "win32") {
        protectedNames.add(name.toLowerCase());
      }
    }
  }

  const entries = await readdir(versionsDir, { withFileTypes: true }).catch(
    () => [],
  );
  for (const entry of entries) {
    const name = entry.name;
    if (
      protectedNames.has(name) ||
      (platform === "win32" && protectedNames.has(name.toLowerCase()))
    ) {
      continue;
    }
    // Never follow symlinks or touch non-directory entries.
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      continue;
    }
    const candidate = path.resolve(versionsDir, name);
    if (
      !isPathWithinRoot(versionsDir, candidate, platform) ||
      !sameFilePath(path.dirname(candidate), versionsDir, platform)
    ) {
      continue;
    }
    const candidateInfo = await lstat(candidate).catch(() => null);
    if (!candidateInfo?.isDirectory() || candidateInfo.isSymbolicLink()) {
      continue;
    }

    if (isStagingEntryName(name)) {
      const ageMs = nowMs - candidateInfo.mtimeMs;
      if (ageMs < stagingMaxAgeMs) {
        continue;
      }
    } else if (!isValidVersionDirName(name)) {
      // Skip arbitrary non-version directories.
      continue;
    }

    try {
      await rmFn(candidate, { recursive: true, force: true });
      removed.push(name);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code === "ENOENT") {
        continue;
      }
      if (typeof code === "string" && LOCKED_ERROR_CODES.has(code)) {
        skippedLocked.push(name);
        continue;
      }
      throw error;
    }
  }

  return { removed, skippedLocked };
}
