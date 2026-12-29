import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  rmdir,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import {
  assertPrivateNode,
  ensurePrivateDirectory,
  isPathWithinRoot,
  normalizeReadlinkTarget,
  readPeBinaryArchitecture,
  renameWithRetry,
  rmWithRetry,
  sameFilePath,
} from "./fs-security.js";
import {
  CLI_PROTOCOL,
  CLI_SUPPORTED_RUNTIME_PROTOCOL,
  type ProtocolRange,
  protocolIncludes,
  protocolRange,
} from "./release-contract.js";

export interface DistributionManifest {
  schema_version: 1;
  product: "memcloud-runtime" | "one-memory-runtime";
  version: string;
  /** Monotonic ordering authority (docs/contracts/c0-anti-downgrade-versioning.md).
   * Optional while packages built before that contract still exist: when either
   * side of a transition omits it, ordering falls back to the pre-contract
   * exact-version behavior rather than inventing a number. */
  build_number?: number;
  git_commit?: string | null;
  runtime_protocol?: number;
  supported_cli_protocol?: ProtocolRange;
  platform: "darwin" | "linux" | "win32";
  arch: string;
  files: Record<string, string>;
}

export interface LocalInstallPlan {
  schema_version: 1;
  source: string;
  install_root: string;
  version_directory: string;
  current_link: string;
  version: string;
  build_number: number | null;
  /** Recorded so `applyLocalInstall` re-verifies with the same opt-in the plan
   * was created under; it does not itself authorize anything. */
  allow_downgrade: boolean;
  /** True when this plan replaces an equal `build_number` whose bytes differ.
   * The incoming build gets its own version directory and the superseded tree
   * is left in place, so the transition is still reversible. */
  same_build_replace: boolean;
  require_protocol_compatibility: boolean;
  platform: DistributionManifest["platform"];
  arch: string;
  files: number;
}

export interface LocalInstallReceipt extends LocalInstallPlan {
  previous_current_target: string | null;
  created_version: boolean;
}

export interface StagedLocalVersion {
  installRoot: string;
  versionDirectory: string;
  versionDirName: string;
  version: string;
  buildNumber: number | null;
  createdVersion: boolean;
}

const SAFE_VERSION_DIR_NAME = /^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/;

/**
 * Copy and verify a runtime distribution into `<installRoot>/versions/<id>`
 * without moving `<installRoot>/current`. Used by the silent auto-updater so
 * the detached swap helper performs the stop/flip/start transition safely.
 */
export async function stageLocalVersion(options: {
  source: string;
  installRoot: string;
  platform: NodeJS.Platform;
  arch: string;
  allowDowngrade?: boolean;
  allowSameBuildReplace?: boolean;
  requireProtocolCompatibility?: boolean;
}): Promise<StagedLocalVersion> {
  const plan = await planLocalInstall(options);
  const installRoot = path.resolve(plan.install_root);
  const versions = path.join(installRoot, "versions");
  const versionDirectory = path.resolve(plan.version_directory);
  if (
    !sameFilePath(path.dirname(versionDirectory), versions, plan.platform)
  ) {
    throw new Error("install_plan_invalid");
  }
  const installRootExisted = await lstat(installRoot).catch(() => null);
  const versionsExisted = await lstat(versions).catch(() => null);
  if (
    installRootExisted &&
    (installRootExisted.isSymbolicLink() || !installRootExisted.isDirectory())
  ) {
    throw new Error("install_root_unsafe");
  }
  if (
    versionsExisted &&
    (versionsExisted.isSymbolicLink() || !versionsExisted.isDirectory())
  ) {
    throw new Error("install_root_unsafe");
  }
  await assertExistingDirectoryAncestrySafe(installRoot);
  await mkdir(versions, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    try {
      await ensurePrivateDirectory(installRoot, { verifyOwner: true });
      await ensurePrivateDirectory(versions, { verifyOwner: true });
    } catch {
      throw new Error("install_root_unsafe");
    }
  } else {
    if (!installRootExisted) await chmod(installRoot, 0o700);
    if (!versionsExisted) await chmod(versions, 0o700);
  }
  await assertPrivateDirectory(installRoot);
  await assertPrivateDirectory(versions);
  await assertExistingDirectoryAncestrySafe(installRoot);

  const stage = `${versionDirectory}.stage.${randomUUID()}`;
  let createdVersion = false;
  try {
    await cp(plan.source, stage, {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
      errorOnExist: true,
      force: false,
    });
    await verifyDistribution(stage, plan.platform, plan.arch);
    const existing = await lstat(versionDirectory).catch(() => null);
    createdVersion = existing === null;
    if (existing) {
      if (!existing.isDirectory() || existing.isSymbolicLink()) {
        throw new Error("installed_version_unsafe");
      }
      await verifySameTree(stage, versionDirectory);
      await rmWithRetry(stage, { recursive: true, force: true });
    } else {
      await renameWithRetry(stage, versionDirectory);
      if (process.platform === "win32") {
        await ensurePrivateDirectory(versionDirectory);
      }
    }
    return Object.freeze({
      installRoot,
      versionDirectory,
      versionDirName: path.basename(versionDirectory),
      version: plan.version,
      buildNumber: plan.build_number,
      createdVersion,
    });
  } catch (error) {
    await rmWithRetry(stage, { recursive: true, force: true }).catch(
      () => undefined,
    );
    if (createdVersion) {
      await rmWithRetry(versionDirectory, {
        recursive: true,
        force: true,
      }).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Atomically move `<installRoot>/current` to `<installRoot>/versions/<targetDirName>`.
 * Reuses the exact POSIX relative symlink rename and Windows junction swap
 * strategy used by `applyLocalInstall`, and never deletes either version tree.
 */
export async function flipCurrentLinkAtomic(options: {
  installRoot: string;
  targetDirName: string;
  platform?: NodeJS.Platform;
  beforeSwap?: () => Promise<void>;
}): Promise<{ previousTarget: string | null; previousDirName: string | null }> {
  const platform = options.platform ?? process.platform;
  if (!isPlatform(platform)) {
    throw new Error("distribution_platform_unsupported");
  }
  if (!SAFE_VERSION_DIR_NAME.test(options.targetDirName)) {
    throw new Error("install_target_invalid");
  }
  const installRoot = path.resolve(options.installRoot);
  const versions = path.join(installRoot, "versions");
  const targetDir = path.resolve(versions, options.targetDirName);
  const currentLink = path.join(installRoot, "current");

  if (
    !sameFilePath(path.dirname(targetDir), versions, platform) ||
    !isPathWithinRoot(versions, targetDir, platform)
  ) {
    throw new Error("install_target_invalid");
  }
  const rootInfo = await lstat(installRoot).catch(() => null);
  const versionsInfo = await lstat(versions).catch(() => null);
  const targetInfo = await lstat(targetDir).catch(() => null);
  if (
    !rootInfo?.isDirectory() ||
    rootInfo.isSymbolicLink() ||
    !versionsInfo?.isDirectory() ||
    versionsInfo.isSymbolicLink()
  ) {
    throw new Error("install_root_unsafe");
  }
  if (!targetInfo?.isDirectory() || targetInfo.isSymbolicLink()) {
    throw new Error("install_target_invalid");
  }
  await assertExistingDirectoryAncestrySafe(installRoot);
  await assertPrivateDirectory(installRoot);
  await assertPrivateDirectory(versions);

  if (platform === "win32" || process.platform === "win32") {
    await recoverOrphanedCurrentLink(installRoot, versions, currentLink, platform);
  }
  const current = await lstat(currentLink).catch(() => null);
  let previousTarget: string | null = null;
  let previousDirName: string | null = null;
  if (current) {
    if (!current.isSymbolicLink()) {
      throw new Error("install_current_unmanaged");
    }
    previousTarget = normalizeReadlinkTarget(
      await readlink(currentLink),
      platform,
    );
    const resolvedPrevious = path.resolve(installRoot, previousTarget);
    if (!isPathWithinRoot(versions, resolvedPrevious, platform)) {
      throw new Error("install_current_unmanaged");
    }
    if (sameFilePath(path.dirname(resolvedPrevious), versions, platform)) {
      previousDirName = path.basename(resolvedPrevious);
    }
  }

  const temporaryLink = path.join(installRoot, `.current.${randomUUID()}`);
  const backupLink = path.join(installRoot, `.current.old.${randomUUID()}`);
  let movedOld = false;
  try {
    if (platform === "win32" || process.platform === "win32") {
      await options.beforeSwap?.();
      await symlink(
        targetDir,
        temporaryLink,
        process.platform === "win32" ? "junction" : "dir",
      );
      if (current) {
        await renameWithRetry(currentLink, backupLink);
        movedOld = true;
      }
      try {
        await renameWithRetry(temporaryLink, currentLink);
      } catch (swapError) {
        if (movedOld) {
          await renameWithRetry(backupLink, currentLink).catch(() => undefined);
          movedOld = false;
        }
        throw swapError;
      }
      if (movedOld) {
        await removeJunctionOrSymlink(backupLink).catch(() => undefined);
      }
    } else {
      await options.beforeSwap?.();
      await symlink(path.relative(installRoot, targetDir), temporaryLink, "dir");
      await renameWithRetry(temporaryLink, currentLink);
    }
    return { previousTarget, previousDirName };
  } catch (error) {
    await removeJunctionOrSymlink(temporaryLink).catch(() => undefined);
    throw error;
  }
}

export async function planLocalInstall(options: {
  source: string;
  installRoot: string;
  platform: NodeJS.Platform;
  arch: string;
  /** Explicit, per-invocation opt-in required to install a distribution whose
   * `build_number` is lower than the selected one. Default is refusal. */
  allowDowngrade?: boolean;
  /** Explicit, per-invocation opt-in required to replace an equal
   * `build_number` whose bytes differ. Default is refusal
   * (`installed_version_conflict`); see `inspectBuildNumberTransition`. */
  allowSameBuildReplace?: boolean;
  requireProtocolCompatibility?: boolean;
}): Promise<LocalInstallPlan> {
  if (!isPlatform(options.platform))
    throw new Error("distribution_platform_unsupported");
  const source = await realpath(options.source);
  const sourceInfo = await lstat(source);
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) {
    throw new Error("distribution_source_invalid");
  }
  const manifest = await verifyDistribution(
    source,
    options.platform,
    options.arch,
  );
  if (options.requireProtocolCompatibility === true) {
    assertDistributionProtocolCompatibility(manifest);
  }
  const transition = await inspectBuildNumberTransition({
    installRoot: options.installRoot,
    incoming: manifest,
    incomingSource: source,
    allowDowngrade: options.allowDowngrade === true,
    allowSameBuildReplace: options.allowSameBuildReplace === true,
  });
  const files = Object.keys(manifest.files).sort();
  const installRoot = path.resolve(options.installRoot);
  if (overlaps(source, installRoot))
    throw new Error("distribution_install_overlap");
  // A numbered build must have its own version directory. Otherwise every
  // hourly package with the same displayed `version` (for example `0.0.0`)
  // lands in one path, and the equal-version same-tree check rejects a higher
  // build with `installed_version_conflict` before `current` can move.
  // Unnumbered pre-contract packages retain the legacy path.
  const id =
    manifest.build_number === undefined
      ? `${manifest.version}-${manifest.platform}-${manifest.arch}`
      : `${manifest.version}-b${manifest.build_number}-${manifest.platform}-${manifest.arch}`;
  return Object.freeze({
    schema_version: 1,
    source,
    install_root: installRoot,
    version_directory: path.join(
      installRoot,
      "versions",
      transition.sameBuildReplace
        ? `${id}-r${manifestFingerprint(manifest)}`
        : id,
    ),
    current_link: path.join(installRoot, "current"),
    version: manifest.version,
    build_number: manifest.build_number ?? null,
    allow_downgrade: options.allowDowngrade === true,
    same_build_replace: transition.sameBuildReplace,
    require_protocol_compatibility:
      options.requireProtocolCompatibility === true,
    platform: manifest.platform,
    arch: manifest.arch,
    files: files.length,
  });
}

export async function applyLocalInstall(
  plan: LocalInstallPlan,
  options: { beforeSwap?: () => Promise<void> } = {},
): Promise<LocalInstallReceipt> {
  const installRoot = path.resolve(plan.install_root);
  const versions = path.join(installRoot, "versions");
  const versionDirectory = path.resolve(plan.version_directory);
  const expectedParent = path.resolve(versions);
  const verified = await planLocalInstall({
    source: plan.source,
    installRoot,
    platform: plan.platform,
    arch: plan.arch,
    allowDowngrade: plan.allow_downgrade,
    allowSameBuildReplace: plan.same_build_replace,
    requireProtocolCompatibility: plan.require_protocol_compatibility,
  });
  if (
    !sameFilePath(
      path.dirname(versionDirectory),
      expectedParent,
      plan.platform,
    ) ||
    !sameFilePath(
      versionDirectory,
      verified.version_directory,
      plan.platform,
    ) ||
    !sameFilePath(
      path.resolve(plan.current_link),
      verified.current_link,
      plan.platform,
    ) ||
    plan.version !== verified.version ||
    plan.build_number !== verified.build_number ||
    plan.same_build_replace !== verified.same_build_replace ||
    plan.require_protocol_compatibility !==
      verified.require_protocol_compatibility ||
    plan.files !== verified.files
  ) {
    throw new Error("install_plan_invalid");
  }
  const installRootExisted = await lstat(installRoot).catch(() => null);
  const versionsExisted = await lstat(versions).catch(() => null);
  if (
    installRootExisted &&
    (installRootExisted.isSymbolicLink() || !installRootExisted.isDirectory())
  ) {
    throw new Error("install_root_unsafe");
  }
  if (
    versionsExisted &&
    (versionsExisted.isSymbolicLink() || !versionsExisted.isDirectory())
  ) {
    throw new Error("install_root_unsafe");
  }
  await assertExistingDirectoryAncestrySafe(installRoot);
  await mkdir(versions, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    try {
      await ensurePrivateDirectory(installRoot, { verifyOwner: true });
      await ensurePrivateDirectory(versions, { verifyOwner: true });
    } catch {
      throw new Error("install_root_unsafe");
    }
  } else {
    if (!installRootExisted) await chmod(installRoot, 0o700);
    if (!versionsExisted) await chmod(versions, 0o700);
  }
  await assertPrivateDirectory(installRoot);
  await assertPrivateDirectory(versions);
  await assertExistingDirectoryAncestrySafe(installRoot);
  if (plan.platform === "win32" || process.platform === "win32") {
    await recoverOrphanedCurrentLink(
      installRoot,
      versions,
      plan.current_link,
      plan.platform,
    );
  }
  const current = await lstat(plan.current_link).catch(() => null);
  let previousCurrentTarget: string | null = null;
  let legacyCurrentManifest: DistributionManifest | null = null;
  if (current) {
    if (current.isSymbolicLink()) {
      previousCurrentTarget = normalizeReadlinkTarget(
        await readlink(plan.current_link),
        plan.platform,
      );
      const target = path.resolve(installRoot, previousCurrentTarget);
      if (!isPathWithinRoot(versions, target, plan.platform)) {
        throw new Error("install_current_unmanaged");
      }
    } else if (current.isDirectory()) {
      legacyCurrentManifest = await inspectLegacyCurrentDirectory(
        plan.current_link,
      );
    } else {
      throw new Error("install_current_unmanaged");
    }
  }
  const stage = `${versionDirectory}.stage.${randomUUID()}`;
  const temporaryLink = path.join(installRoot, `.current.${randomUUID()}`);
  const backupLink = path.join(installRoot, `.current.old.${randomUUID()}`);
  let createdVersion = false;
  let movedOld = false;
  let migratedLegacyTarget: string | null = null;
  try {
    await cp(plan.source, stage, {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
      errorOnExist: true,
      force: false,
    });
    await verifyDistribution(stage, plan.platform, plan.arch);
    const existing = await lstat(versionDirectory).catch(() => null);
    createdVersion = existing === null;
    if (existing) {
      if (!existing.isDirectory() || existing.isSymbolicLink()) {
        throw new Error("installed_version_unsafe");
      }
      await verifySameTree(stage, versionDirectory);
      await rmWithRetry(stage, { recursive: true, force: true });
    } else {
      await renameWithRetry(stage, versionDirectory);
      if (process.platform === "win32") {
        await ensurePrivateDirectory(versionDirectory);
      }
    }
    if (legacyCurrentManifest !== null) {
      const legacyDirName = versionDirectoryNameFor(legacyCurrentManifest);
      let candidate = path.join(versions, legacyDirName);
      if (
        sameFilePath(candidate, versionDirectory, plan.platform) ||
        (await lstat(candidate).catch(() => null)) !== null
      ) {
        candidate = path.join(
          versions,
          `${legacyDirName}-legacy-${randomUUID().slice(0, 8)}`,
        );
      }
      await renameWithRetry(plan.current_link, candidate);
      if (process.platform === "win32") {
        await ensurePrivateDirectory(candidate);
      }
      migratedLegacyTarget = candidate;
      previousCurrentTarget =
        plan.platform === "win32" || process.platform === "win32"
          ? candidate
          : path.relative(installRoot, candidate);
    }
    if (plan.platform === "win32" || process.platform === "win32") {
      await options.beforeSwap?.();
      const absTarget = path.resolve(versionDirectory);
      await symlink(
        absTarget,
        temporaryLink,
        process.platform === "win32" ? "junction" : "dir",
      );
      if (current && migratedLegacyTarget === null) {
        await renameWithRetry(plan.current_link, backupLink);
        movedOld = true;
      }
      try {
        await renameWithRetry(temporaryLink, plan.current_link);
      } catch (swapError) {
        if (movedOld) {
          await renameWithRetry(backupLink, plan.current_link).catch(
            () => undefined,
          );
          movedOld = false;
        } else if (migratedLegacyTarget !== null) {
          await renameWithRetry(migratedLegacyTarget, plan.current_link).catch(
            () => undefined,
          );
          migratedLegacyTarget = null;
        }
        throw swapError;
      }
      if (movedOld) {
        await removeJunctionOrSymlink(backupLink).catch(() => undefined);
      }
    } else {
      await symlink(
        path.relative(installRoot, versionDirectory),
        temporaryLink,
        "dir",
      );
      try {
        await renameWithRetry(temporaryLink, plan.current_link);
      } catch (swapError) {
        if (migratedLegacyTarget !== null) {
          await renameWithRetry(migratedLegacyTarget, plan.current_link).catch(
            () => undefined,
          );
          migratedLegacyTarget = null;
        }
        throw swapError;
      }
    }
    const receipt = Object.freeze({
      ...plan,
      previous_current_target: previousCurrentTarget,
      created_version: createdVersion,
    });
    return receipt;
  } catch (error) {
    await rmWithRetry(stage, { recursive: true, force: true }).catch(
      () => undefined,
    );
    await removeJunctionOrSymlink(temporaryLink).catch(() => undefined);
    if (createdVersion) {
      await rmWithRetry(versionDirectory, {
        recursive: true,
        force: true,
      }).catch(() => undefined);
    }
    throw error;
  }
}

async function assertExistingDirectoryAncestrySafe(
  target: string,
): Promise<void> {
  const resolved = path.resolve(target);
  const root = path.parse(resolved).root;
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return;
      }
      throw error;
    }
    if (
      info.isSymbolicLink() &&
      process.platform === "darwin" &&
      ["/tmp", "/var", "/etc"].includes(current)
    ) {
      current = await realpath(current);
      continue;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("install_root_unsafe");
    }
  }
}

export async function rollbackLocalInstall(
  receipt: LocalInstallReceipt,
  options: { beforeSwap?: () => Promise<void> } = {},
): Promise<void> {
  if (
    !receipt ||
    receipt.schema_version !== 1 ||
    typeof receipt.install_root !== "string" ||
    typeof receipt.version_directory !== "string" ||
    typeof receipt.current_link !== "string" ||
    (receipt.previous_current_target !== null &&
      typeof receipt.previous_current_target !== "string") ||
    typeof receipt.created_version !== "boolean"
  ) {
    throw new Error("install_receipt_invalid");
  }
  const platform = receipt.platform ?? process.platform;
  const installRoot = path.resolve(receipt.install_root);
  const versions = path.join(installRoot, "versions");
  const versionDirectory = path.resolve(receipt.version_directory);
  if (
    !sameFilePath(path.dirname(versionDirectory), versions, platform) ||
    !sameFilePath(
      path.resolve(receipt.current_link),
      path.join(installRoot, "current"),
      platform,
    )
  ) {
    throw new Error("install_receipt_invalid");
  }
  const current = await lstat(receipt.current_link).catch(() => null);
  if (!current?.isSymbolicLink()) throw new Error("install_current_changed");
  const target = path.resolve(
    installRoot,
    normalizeReadlinkTarget(await readlink(receipt.current_link), platform),
  );
  if (!sameFilePath(target, versionDirectory, platform))
    throw new Error("install_current_changed");

  if (platform === "win32" || process.platform === "win32") {
    await options.beforeSwap?.();
  }
  if (receipt.previous_current_target === null) {
    await removeJunctionOrSymlink(receipt.current_link);
  } else {
    const previous = path.resolve(
      installRoot,
      normalizeReadlinkTarget(receipt.previous_current_target, platform),
    );
    if (!isPathWithinRoot(versions, previous, platform)) {
      throw new Error("install_receipt_invalid");
    }
    const temporaryLink = path.join(
      installRoot,
      `.current.rollback.${randomUUID()}`,
    );
    if (platform === "win32" || process.platform === "win32") {
      const backupLink = path.join(installRoot, `.current.old.${randomUUID()}`);
      try {
        await symlink(
          previous,
          temporaryLink,
          process.platform === "win32" ? "junction" : "dir",
        );
        await renameWithRetry(receipt.current_link, backupLink);
        try {
          await renameWithRetry(temporaryLink, receipt.current_link);
        } catch (swapError) {
          await renameWithRetry(backupLink, receipt.current_link).catch(
            () => undefined,
          );
          throw swapError;
        }
        await removeJunctionOrSymlink(backupLink).catch(() => undefined);
      } catch (error) {
        await removeJunctionOrSymlink(temporaryLink).catch(() => undefined);
        throw error;
      }
    } else {
      try {
        await symlink(receipt.previous_current_target, temporaryLink, "dir");
        await renameWithRetry(temporaryLink, receipt.current_link);
      } catch (error) {
        await removeJunctionOrSymlink(temporaryLink).catch(() => undefined);
        throw error;
      }
    }
  }
  if (receipt.created_version) {
    await rmWithRetry(versionDirectory, { recursive: true, force: true });
  }
}

/**
 * Enforce the release anti-downgrade rule before any write.
 *
 * Ordering authority is `build_number` alone (see
 * `docs/contracts/c0-anti-downgrade-versioning.md`); version strings and
 * directory names are never compared. A lower incoming build is refused unless
 * the caller explicitly opted in. An equal build is only allowed when the
 * selected version directory already contains byte-identical content —
 * otherwise the install would silently swap an equal-build package, which the
 * contract classifies as `installed_version_conflict`.
 *
 * `allowSameBuildReplace` is an explicit, per-invocation escape from that last
 * rule, and it is off by default: a silent equal-build swap is precisely what
 * the refusal protects against. It exists for one caller shape — a runtime
 * shipped inside an app bundle that the OS has already signed and notarized.
 * Such a payload is trusted by construction, and refusing it leaves an affected
 * machine with an app that cannot start at all after a same-build re-release.
 * The replacement never edits the selected tree in place: the incoming build
 * lands in its own version directory and `current` moves atomically, so the
 * superseded tree stays available as a rollback.
 */
async function inspectBuildNumberTransition(options: {
  installRoot: string;
  incoming: DistributionManifest;
  incomingSource: string;
  allowDowngrade: boolean;
  allowSameBuildReplace: boolean;
}): Promise<{ sameBuildReplace: boolean }> {
  const installRoot = path.resolve(options.installRoot);
  const versions = path.join(installRoot, "versions");
  if (options.incoming.platform === "win32" || process.platform === "win32") {
    await recoverOrphanedCurrentLink(
      installRoot,
      versions,
      path.join(installRoot, "current"),
      options.incoming.platform,
    );
  }
  const currentPath = path.join(installRoot, "current");
  const current = await lstat(currentPath).catch(() => null);
  if (!current) return { sameBuildReplace: false };
  let target: string;
  let selectedVerified = true;
  let selected: DistributionManifest | null;
  if (current.isSymbolicLink()) {
    target = path.resolve(
      installRoot,
      normalizeReadlinkTarget(
        await readlink(currentPath),
        options.incoming.platform,
      ),
    );
    if (!isPathWithinRoot(versions, target, options.incoming.platform)) {
      throw new Error("install_current_unmanaged");
    }
    selected = await readManifest(target).catch(() => null);
  } else if (current.isDirectory()) {
    target = currentPath;
    selected = await inspectLegacyCurrentDirectory(currentPath);
  } else {
    throw new Error("install_current_unmanaged");
  }
  if (options.allowSameBuildReplace) {
    // The opt-in may replace a dirty tree, but only one whose build it can
    // still read: without a manifest the downgrade check below has nothing to
    // compare, and a newer runtime would be overwritten by an older one.
    if (selected === null) throw new Error("distribution_manifest_invalid");
    try {
      selected = await verifyDistribution(
        target,
        options.incoming.platform,
        options.incoming.arch,
      );
    } catch {
      selectedVerified = false;
    }
  }
  if (selected === null) return { sameBuildReplace: false };
  // Pre-contract packages have no `build_number`. Comparing them against an
  // invented ordinal would either break the hourly chain or manufacture a
  // downgrade; fall back to the prior exact-version behavior until both sides
  // are numbered.
  if (options.incoming.build_number === undefined)
    return { sameBuildReplace: false };
  if (selected.build_number === undefined) return { sameBuildReplace: false };
  if (options.incoming.build_number > selected.build_number)
    return { sameBuildReplace: false };
  if (options.incoming.build_number === selected.build_number) {
    if (!selectedVerified && options.allowSameBuildReplace) {
      return { sameBuildReplace: true };
    }
    // Same build: an idempotent reinstall is fine only if the bytes match. The
    // incoming source is verified, so compare it against the selected tree.
    try {
      await verifySameTree(options.incomingSource, target);
    } catch {
      if (!options.allowSameBuildReplace) {
        throw new Error("installed_version_conflict");
      }
      if (
        !isReleaseCommit(selected.git_commit) ||
        !isReleaseCommit(options.incoming.git_commit)
      ) {
        throw new Error("installed_version_conflict");
      }
      return { sameBuildReplace: true };
    }
    return { sameBuildReplace: false };
  }
  if (!options.allowDowngrade) {
    throw new Error("distribution_downgrade_refused");
  }
  return { sameBuildReplace: false };
}

/** Short, stable digest of the complete normalized manifest identity.
 *
 * Two packages of the same `build_number` whose bytes differ must not share a
 * version directory: `applyLocalInstall` compares the staged tree against the
 * directory it is about to occupy and would refuse the replacement before
 * `current` could move. Suffixing the directory with a payload fingerprint
 * keeps the equal-build replacement a plain "install then switch" operation. */
function manifestFingerprint(manifest: DistributionManifest): string {
  const packageId = (
    manifest as DistributionManifest & {
      package_id?: unknown;
    }
  ).package_id;
  const identity = {
    schema_version: manifest.schema_version,
    product: manifest.product,
    version: manifest.version,
    build_number: manifest.build_number ?? null,
    git_commit: manifest.git_commit ?? null,
    runtime_protocol: manifest.runtime_protocol ?? null,
    supported_cli_protocol: manifest.supported_cli_protocol ?? null,
    platform: manifest.platform,
    arch: manifest.arch,
    package_id: typeof packageId === "string" ? packageId : null,
    files: Object.fromEntries(
      Object.entries(manifest.files).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    ),
  };
  return createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex")
    .slice(0, 16);
}

function isReleaseCommit(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

async function assertPrivateDirectory(target: string): Promise<void> {
  try {
    await assertPrivateNode(target, {
      expectedType: "directory",
      forbiddenModeMask: 0o022,
    });
  } catch {
    throw new Error("install_root_unsafe");
  }
}

async function readManifest(source: string): Promise<DistributionManifest> {
  let value: unknown;
  try {
    value = JSON.parse(
      await readFile(path.join(source, "manifest.json"), "utf8"),
    );
  } catch {
    throw new Error("distribution_manifest_invalid");
  }
  if (!value || typeof value !== "object")
    throw new Error("distribution_manifest_invalid");
  const manifest = value as Partial<DistributionManifest>;
  if (
    manifest.schema_version !== 1 ||
    (manifest.product !== "memcloud-runtime" &&
      manifest.product !== "one-memory-runtime") ||
    typeof manifest.version !== "string" ||
    !manifest.version ||
    (manifest.build_number !== undefined &&
      !isBuildNumber(manifest.build_number)) ||
    (manifest.git_commit !== undefined &&
      manifest.git_commit !== null &&
      (typeof manifest.git_commit !== "string" ||
        !/^[0-9a-f]{40}$/.test(manifest.git_commit))) ||
    (manifest.runtime_protocol !== undefined &&
      (!Number.isSafeInteger(manifest.runtime_protocol) ||
        manifest.runtime_protocol < 1)) ||
    (manifest.supported_cli_protocol !== undefined &&
      !protocolRange(manifest.supported_cli_protocol)) ||
    !isPlatform(manifest.platform) ||
    typeof manifest.arch !== "string" ||
    !manifest.arch ||
    !manifest.files ||
    typeof manifest.files !== "object" ||
    Array.isArray(manifest.files) ||
    Object.values(manifest.files).some(
      (digest) => typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest),
    )
  ) {
    throw new Error("distribution_manifest_invalid");
  }
  return manifest as DistributionManifest;
}

export function assertDistributionProtocolCompatibility(
  manifest: DistributionManifest,
): void {
  if (
    manifest.runtime_protocol === undefined ||
    manifest.supported_cli_protocol === undefined
  ) {
    throw new Error("distribution_protocol_missing");
  }
  if (
    !protocolIncludes(
      CLI_SUPPORTED_RUNTIME_PROTOCOL,
      manifest.runtime_protocol,
    ) ||
    !protocolIncludes(manifest.supported_cli_protocol, CLI_PROTOCOL)
  ) {
    throw new Error("distribution_protocol_incompatible");
  }
}

/** A monotonically increasing, JS-safe non-negative integer. Not a boolean. */
function isBuildNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    !Number.isNaN(value)
  );
}

/** Verify an existing distribution without installation or repair. */
export async function verifyInstalledDistribution(
  directory: string,
  platform: NodeJS.Platform,
  arch: string,
): Promise<DistributionManifest> {
  return verifyDistribution(directory, platform, arch);
}

async function verifyDistribution(
  source: string,
  platform: NodeJS.Platform,
  arch: string,
): Promise<DistributionManifest> {
  const manifest = await readManifest(source);
  if (manifest.platform !== platform || manifest.arch !== arch) {
    throw new Error("distribution_target_mismatch");
  }
  await verifyPayloadArchitecture(source, manifest);
  const files = Object.keys(manifest.files).sort();
  if (
    !/^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/.test(manifest.version) ||
    !/^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/.test(manifest.arch) ||
    files.length === 0 ||
    files.some((file) => !safeRelative(file))
  ) {
    throw new Error("distribution_manifest_invalid");
  }
  const actual = await treeFiles(source);
  const expected = [...files, "manifest.json"].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error("distribution_manifest_incomplete");
  }
  for (const file of files) {
    if ((await sha256(path.join(source, file))) !== manifest.files[file]) {
      throw new Error("distribution_hash_mismatch");
    }
  }
  return manifest;
}

/** Native payloads whose Mach-O architecture must agree with the manifest.
 * `bin/node` is the bundled interpreter and `core/one-memory` is the packaged
 * Core; both are platform binaries. A forged `manifest.arch` must not be able
 * to smuggle an arm64 payload into an "x64" install. */
const NATIVE_PAYLOAD_FILES: Record<string, string[]> = {
  darwin: ["bin/node", "core/memcloud-core"],
  win32: ["bin/node.exe", "core/memcloud-core.exe"],
};

/**
 * Refuse a distribution whose declared `arch` is not actually present in its
 * native binaries (Mach-O on darwin, PE on win32).
 */
async function verifyPayloadArchitecture(
  source: string,
  manifest: DistributionManifest,
): Promise<void> {
  const targets = NATIVE_PAYLOAD_FILES[manifest.platform];
  if (!targets) return;
  let verifiedSlices = 0;
  for (const relative of targets) {
    const file = path.join(source, relative);
    const info = await lstat(file).catch(() => null);
    if (!info) continue;
    if (manifest.platform === "win32") {
      const arch = await readPeBinaryArchitecture(file);
      if (arch === null) continue;
      if (arch !== manifest.arch) {
        throw new Error("distribution_arch_mismatch");
      }
      verifiedSlices += 1;
      continue;
    }
    const architectures = await machoArchitectures(file);
    // Some legitimate layouts replace a native payload with a launcher script
    // (the packaged-App installer writes `bin/node` as a shell launcher that
    // execs Electron). Those carry no architecture of their own, so they are
    // skipped -- but at least one real Mach-O slice must still be verified, and
    // any Mach-O that IS present must contain the declared architecture.
    if (architectures === null) continue;
    if (!architectures.includes(manifest.arch)) {
      throw new Error("distribution_arch_mismatch");
    }
    verifiedSlices += 1;
  }
  if (targets.length > 0 && verifiedSlices === 0) {
    // A darwin/win32 distribution with no inspectable native payload cannot prove its
    // declared architecture; fail closed rather than pass vacuously.
    throw new Error("distribution_arch_mismatch");
  }
}

// Mach-O file magic numbers. `*_CIGAM*` are the byte-swapped variants, which is
// how a little-endian host tells that a big-endian image follows.
const MH_MAGIC = 0xfeedface;
const MH_MAGIC_64 = 0xfeedfacf;
const MH_CIGAM = 0xcefaedfe;
const MH_CIGAM_64 = 0xcffaedfe;
const FAT_MAGIC = 0xcafebabe;
const FAT_CIGAM = 0xbebafeca;
const FAT_MAGIC_64 = 0xcafebabf;
const FAT_CIGAM_64 = 0xbfbafeca;

const CPU_ARCH_ABI64 = 0x01000000;
const CPU_TYPE_X86 = 7;
const CPU_TYPE_ARM = 12;
const CPU_TYPE_ARM64_32 = 12 | 0x02000000;

/** Map a Mach-O `cputype` to the architecture token used in manifests. */
function archName(cputype: number): string | null {
  switch (cputype) {
    case CPU_TYPE_X86:
      return "i386";
    case CPU_TYPE_X86 | CPU_ARCH_ABI64:
      return "x86_64";
    case CPU_TYPE_ARM:
      return "arm";
    case CPU_TYPE_ARM | CPU_ARCH_ABI64:
      return "arm64";
    case CPU_TYPE_ARM64_32:
      return "arm64_32";
    default:
      return null;
  }
}

/** Read the architecture list of a thin or fat Mach-O directly from its header.
 *
 * Deliberately does not shell out to `lipo`: the header is the authoritative
 * statement of the slice architecture, and parsing it keeps this check usable
 * on stripped build artifacts and in unit tests. Returns null when the file is
 * not a Mach-O this parser understands. */
async function machoArchitectures(file: string): Promise<string[] | null> {
  const bytes = await readFile(file).catch(() => null);
  if (bytes === null || bytes.length < 8) return null;
  const magic = bytes.readUInt32BE(0);
  if (
    magic === FAT_MAGIC ||
    magic === FAT_CIGAM ||
    magic === FAT_MAGIC_64 ||
    magic === FAT_CIGAM_64
  ) {
    // Fat headers store the byte order in the magic; read the count with the
    // matching endianness, then walk the fat_arch entries.
    const little = magic === FAT_CIGAM || magic === FAT_CIGAM_64;
    const read = (offset: number) =>
      little ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset);
    const entrySize =
      magic === FAT_MAGIC_64 || magic === FAT_CIGAM_64 ? 32 : 20;
    const count = read(4);
    const architectures: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const offset = 8 + index * entrySize;
      if (offset + 4 > bytes.length) return null;
      const name = archName(read(offset));
      if (name !== null) architectures.push(name);
    }
    return architectures.length > 0 ? architectures : null;
  }
  if (
    magic !== MH_MAGIC &&
    magic !== MH_MAGIC_64 &&
    magic !== MH_CIGAM &&
    magic !== MH_CIGAM_64
  ) {
    return null;
  }
  // A little-endian Mach-O stores `MH_MAGIC_64` (0xfeedfacf) as bytes
  // `cf fa ed fe`, which a big-endian read reports as `MH_CIGAM_64`. So the
  // byte-swapped magic is what marks a little-endian image on this host.
  const little = magic === MH_CIGAM || magic === MH_CIGAM_64;
  const cputype = little ? bytes.readUInt32LE(4) : bytes.readUInt32BE(4);
  const name = archName(cputype);
  return name === null ? null : [name];
}

async function treeFiles(root: string, current = root): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const entries = await readdir(current, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  const result: string[] = [];
  for (const entry of entries) {
    // Finder may add this metadata file after installation. It is not Runtime
    // payload and must not make an otherwise verified install unreusable.
    if (entry.name === ".DS_Store") {
      if (!entry.isFile()) throw new Error("distribution_path_invalid");
      continue;
    }
    const target = path.join(current, entry.name);
    const relative = path.relative(root, target).split(path.sep).join("/");
    if (!safeRelative(relative)) throw new Error("distribution_path_invalid");
    if (entry.isSymbolicLink()) {
      const link = await readlink(target);
      const resolved = path.resolve(path.dirname(target), link);
      if (path.relative(root, resolved).startsWith("..")) {
        throw new Error("distribution_link_escapes");
      }
      result.push(relative);
    } else if (entry.isDirectory()) {
      result.push(...(await treeFiles(root, target)));
    } else if (entry.isFile()) {
      result.push(relative);
    } else {
      throw new Error("distribution_path_invalid");
    }
  }
  return result.sort();
}

async function verifySameTree(left: string, right: string): Promise<void> {
  const leftFiles = await treeFiles(left);
  const rightFiles = await treeFiles(right);
  if (JSON.stringify(leftFiles) !== JSON.stringify(rightFiles)) {
    throw new Error("installed_version_conflict");
  }
  for (const file of leftFiles) {
    if (
      (await sha256(path.join(left, file))) !==
      (await sha256(path.join(right, file)))
    ) {
      throw new Error("installed_version_conflict");
    }
  }
}

async function sha256(file: string): Promise<string> {
  const digest = createHash("sha256");
  const info = await lstat(file);
  if (info.isSymbolicLink()) {
    digest.update("symlink\0");
    digest.update(await readlink(file));
    return digest.digest("hex");
  }
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
}

function safeRelative(value: string): boolean {
  return (
    value.length > 0 &&
    !path.posix.isAbsolute(value) &&
    value !== ".." &&
    !value.startsWith("../") &&
    !value.includes("\\") &&
    !value.includes("\0")
  );
}

function overlaps(left: string, right: string): boolean {
  return isPathWithinRoot(left, right) || isPathWithinRoot(right, left);
}

export function versionDirectoryNameFor(manifest: DistributionManifest): string {
  return manifest.build_number === undefined
    ? `${manifest.version}-${manifest.platform}-${manifest.arch}`
    : `${manifest.version}-b${manifest.build_number}-${manifest.platform}-${manifest.arch}`;
}

async function inspectLegacyCurrentDirectory(
  currentPath: string,
): Promise<DistributionManifest> {
  try {
    const manifest = await readManifest(currentPath);
    return await verifyDistribution(
      currentPath,
      manifest.platform,
      manifest.arch,
    );
  } catch {
    throw new Error("install_current_unmanaged");
  }
}

async function recoverOrphanedCurrentLink(
  installRoot: string,
  versions: string,
  currentLink: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const currentInfo = await lstat(currentLink).catch(() => null);
  if (currentInfo !== null) return;
  const entries = await readdir(installRoot, { withFileTypes: true }).catch(
    () => [],
  );
  const oldBackups: Array<{ fullPath: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    const fullPath = path.join(installRoot, entry.name);
    if (entry.name.startsWith(".current.old.")) {
      const info = await lstat(fullPath).catch(() => null);
      if (info?.isSymbolicLink()) {
        const target = path.resolve(
          installRoot,
          normalizeReadlinkTarget(await readlink(fullPath), platform),
        );
        if (isPathWithinRoot(versions, target, platform)) {
          oldBackups.push({ fullPath, mtimeMs: info.mtimeMs });
        }
      }
    } else if (/^\.current\.(?:rollback\.)?[0-9a-f-]+$/i.test(entry.name)) {
      await removeJunctionOrSymlink(fullPath).catch(() => undefined);
    }
  }
  if (oldBackups.length === 0) return;
  oldBackups.sort((left, right) => right.mtimeMs - left.mtimeMs);
  const [newest, ...stale] = oldBackups;
  await renameWithRetry(newest.fullPath, currentLink).catch(() => undefined);
  for (const extra of stale) {
    await removeJunctionOrSymlink(extra.fullPath).catch(() => undefined);
  }
}

async function removeJunctionOrSymlink(target: string): Promise<void> {
  if (process.platform === "win32") {
    const info = await lstat(target).catch(() => null);
    if (info?.isSymbolicLink() || info?.isDirectory()) {
      await rmdir(target);
      return;
    }
  }
  await rm(target, { force: true });
}

function isPlatform(value: unknown): value is DistributionManifest["platform"] {
  return value === "darwin" || value === "linux" || value === "win32";
}

export interface LocalUninstallPlan {
  schema_version: 1;
  install_root: string;
  current_link: string;
  version_directories: string[];
  cli_link: string | null;
  /** Never touched. Stated in the plan so a reader can see the boundary. */
  preserved_data_dir: string | null;
  stops_service: boolean;
}

export interface LocalUninstallReceipt extends LocalUninstallPlan {
  removed_current_link: boolean;
  removed_version_directories: string[];
  removed_cli_link: boolean;
}

/**
 * Plan removing the managed installation.
 *
 * The rule this exists to enforce: uninstall removes the *program*, never the
 * *data*. `dataDir` is passed so the plan can name it as preserved — a reader
 * should be able to see the boundary rather than infer it — and it is also
 * checked against the subtree being deleted. If the user pointed the data
 * directory inside `<install-root>/versions/`, the recursive removal would
 * destroy their data while the plan still advertised it as preserved; refusing
 * here is the only honest outcome, and the CLI calls this before it stops the
 * service or touches any file, so the refusal is a no-op on disk.
 */
export async function planLocalUninstall(options: {
  installRoot: string;
  home: string;
  dataDir: string | null;
  cliLinkPath: string | null;
  stopsService: boolean;
  /** Explicit per-invocation override for the "data inside the removed
   * subtree" refusal. It does NOT make the data safe: it only changes which
   * directory the plan is asked to protect, so the caller must have moved the
   * data out first. Recorded in the plan so a reader can audit the choice. */
  preserveDataDir?: boolean;
}): Promise<LocalUninstallPlan> {
  const installRoot = path.resolve(options.installRoot);
  const versions = path.join(installRoot, "versions");
  // The data directory is out of scope for uninstall. If it happens to live
  // inside the subtree we delete recursively (e.g. the user pointed --data-dir
  // at <install-root>/versions/<something>), removing that subtree would
  // silently destroy their data while the plan still advertises it as
  // preserved. Refuse instead of lying: moving it out is a user decision.
  // `preserveDataDir` is the escape hatch: when the user really did point the
  // data directory inside the subtree we delete recursively, the only ways out
  // are (a) move the data out and retry, or (b) explicitly confirm that THIS
  // invocation must not consider that directory. Without (b) the service could
  // never be uninstalled at all -- the guard would strand it. With (b) the
  // caller has stated, per invocation, what it is protecting, and the plan
  // records that stated boundary instead of silently deleting it.
  if (
    !options.preserveDataDir &&
    options.dataDir !== null &&
    overlaps(path.resolve(options.dataDir), versions)
  ) {
    throw new Error("uninstall_data_inside_install_root");
  }
  const entries = await readdir(versions).catch(() => []);
  // Never list the preserved data directory for deletion, even when it lives
  // under versions/. `preserved_data_dir` has to mean it, otherwise the plan
  // advertises protection while the same plan deletes the directory as if it
  // were a managed version.
  const protectedDataDir =
    options.dataDir === null ? null : path.resolve(options.dataDir);
  const versionDirectories: string[] = [];
  for (const entry of entries) {
    const candidate = path.join(versions, entry);
    if (protectedDataDir !== null && overlaps(candidate, protectedDataDir)) {
      continue;
    }
    const info = await lstat(candidate).catch(() => null);
    if (info?.isDirectory() && !info.isSymbolicLink()) {
      versionDirectories.push(candidate);
    }
  }
  versionDirectories.sort();
  return {
    schema_version: 1,
    install_root: installRoot,
    current_link: path.join(installRoot, "current"),
    version_directories: versionDirectories,
    cli_link: options.cliLinkPath,
    preserved_data_dir: options.dataDir,
    stops_service: options.stopsService,
  };
}

export async function applyLocalUninstall(
  plan: LocalUninstallPlan,
): Promise<LocalUninstallReceipt> {
  return applyLocalUninstallInternal(plan);
}

/** Internal safety harness for the future managed release implementation. */
export async function applyLocalUninstallInternal(
  plan: LocalUninstallPlan,
): Promise<LocalUninstallReceipt> {
  const installRoot = path.resolve(plan.install_root);
  const versions = path.join(installRoot, "versions");
  const removedVersionDirectories: string[] = [];
  // Only paths under the install root are touched, and each is re-checked: a
  // plan is data, and data can be stale by the time it is applied.
  for (const directory of plan.version_directories) {
    const resolved = path.resolve(directory);
    if (!sameFilePath(path.dirname(resolved), versions))
      throw new Error("uninstall_path_unsafe");
    await rmWithRetry(resolved, { recursive: true, force: true });
    removedVersionDirectories.push(resolved);
  }
  const current = path.resolve(plan.current_link);
  if (!sameFilePath(current, path.join(installRoot, "current"))) {
    throw new Error("uninstall_path_unsafe");
  }
  const info = await lstat(current).catch(() => null);
  const removedCurrentLink = Boolean(info);
  if (info) {
    if (info.isDirectory() && !info.isSymbolicLink()) {
      if (
        plan.preserved_data_dir !== null &&
        overlaps(current, path.resolve(plan.preserved_data_dir))
      ) {
        throw new Error("uninstall_data_inside_install_root");
      }
      const manifest = await readManifest(current);
      await verifyDistribution(current, manifest.platform, manifest.arch);
      await rmWithRetry(current, { recursive: true, force: true });
    } else {
      await removeJunctionOrSymlink(current);
    }
  }
  let removedCliLink = false;
  if (plan.cli_link) {
    // Only remove the PATH entry this product created: a symlink pointing at
    // `<install_root>/current/bin/one-memory(.cmd)` or a managed `.cmd` shim.
    const linkInfo = await lstat(plan.cli_link).catch(() => null);
    if (linkInfo?.isSymbolicLink()) {
      const target = path.resolve(
        path.dirname(plan.cli_link),
        normalizeReadlinkTarget(
          await readlink(plan.cli_link),
          process.platform,
        ),
      );
      const expectedPosix = path.join(installRoot, "current", "bin", "memcloud");
      const expectedLegacyPosix = path.join(
        installRoot,
        "current",
        "bin",
        "one-memory",
      );
      const expectedWinOneMemory = path.join(
        installRoot,
        "current",
        "bin",
        "one-memory.cmd",
      );
      const expectedWinMemcloud = path.join(
        installRoot,
        "current",
        "bin",
        "memcloud.cmd",
      );
      if (
        sameFilePath(target, expectedPosix) ||
        sameFilePath(target, expectedLegacyPosix) ||
        sameFilePath(target, expectedWinOneMemory, "win32") ||
        sameFilePath(target, expectedWinMemcloud, "win32")
      ) {
        await rmWithRetry(plan.cli_link, { force: true });
        removedCliLink = true;
      }
    } else if (
      linkInfo?.isFile() &&
      plan.cli_link.toLowerCase().endsWith(".cmd")
    ) {
      const content = await readFile(plan.cli_link, "utf8").catch(() => "");
      if (
        isManagedWindowsShimForInstallRoot(content, plan.cli_link, installRoot)
      ) {
        await rmWithRetry(plan.cli_link, { force: true });
        removedCliLink = true;
      }
    }
  }
  return {
    ...plan,
    removed_current_link: removedCurrentLink,
    removed_version_directories: removedVersionDirectories,
    removed_cli_link: removedCliLink,
  };
}

/**
 * Return true when `content` is a Memory Cloud `.cmd` shim whose target
 * belongs to `installRoot`.
 */
export function isManagedWindowsShimForInstallRoot(
  content: string,
  shimPath: string,
  installRoot: string,
): boolean {
  if (
    !content.includes("ONE_MEMORY_INSTALL_ROOT") ||
    (!content.includes("memcloud.cmd") &&
      !content.includes("memcloud.cjs") &&
      !content.includes("one-memory.cmd") &&
      !content.includes("one-memory.cjs"))
  ) {
    return false;
  }
  const match = content.match(/set\s+"ONE_MEMORY_INSTALL_ROOT=([^"\r\n]+)"/i);
  if (!match) return false;
  const declared = match[1].replaceAll("%%", "%");
  if (declared === "%~fI" || declared.toLowerCase() === "%~fi") {
    const shimInstallRoot = path.win32.dirname(path.win32.dirname(shimPath));
    return sameFilePath(shimInstallRoot, installRoot, "win32");
  }
  return sameFilePath(declared, installRoot, "win32");
}
