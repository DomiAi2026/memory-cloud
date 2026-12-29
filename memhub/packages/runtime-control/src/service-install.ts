import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import {
  access,
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  assertPrivateNode,
  ensurePrivateDirectory,
  ensurePrivateFile,
  POSIX_CREATE_FLAGS,
  POSIX_READ_FLAGS,
  renameWithRetry,
  sameFilePath,
  syncDirectorySafe,
} from "./fs-security.js";
import { stopRuntimeProcess } from "./runtime-launcher.js";
import { readSdkMigrationBlock } from "./sdk-migration-log.js";
import {
  disableRuntimeService,
  enableRuntimeService,
  readRuntimeServiceOwner,
  runtimeServiceEnabled,
  runtimeServiceEnableMarkerPath,
} from "./service-ownership.js";
import type {
  RuntimeInstallLayout,
  RuntimeServicePlan,
} from "./service-plan.js";
import {
  planUserService,
  priorLaunchAgentDeclarations,
  priorSystemdDeclarations,
  windowsServiceLauncher,
} from "./service-plan.js";
import {
  isUpgradeLockHeld,
  type UpgradeLockOptions,
} from "./upgrade-lock.js";

export type ServiceCommandRunner = (
  command: readonly string[],
) => Promise<void>;

/**
 * `disabled` is a distinct, durable OS state: `launchctl disable` records a
 * persistent override, after which `bootstrap` of the same label fails with
 * exit 5 and the job never loads (verified on macOS 15.1). It is NOT `absent`,
 * because installing over it would silently undo the user's or the system's
 * decision. Nothing here ever calls `launchctl enable`.
 */
export type ServiceRegistrationState =
  | "absent"
  | "managed"
  | "conflict"
  | "disabled";

export type ServiceRegistrationInspector = (
  plan: RuntimeServicePlan,
) => Promise<ServiceRegistrationState>;

interface ServiceOptions {
  uid?: number;
  xdgConfigHome?: string;
  localAppData?: string;
  userId?: string;
  runCommand?: ServiceCommandRunner;
  inspectRegistration?: ServiceRegistrationInspector;
  inspectLinuxState?: (
    serviceId: string,
  ) => Promise<{ code: number | null; stdout: string }>;
  inspectWindowsState?: (
    taskPath: string,
  ) => Promise<{ code: number | null; stdout: string }>;
  inspectWindowsTaskRunning?: (taskPath: string) => Promise<boolean>;
  stopRuntime?: typeof stopRuntimeProcess;
  platform?: NodeJS.Platform;
  environment?: NodeJS.ProcessEnv;
}

export const SWAP_RECOVERY_INTENT_FILE = "swap-recovery-intent.json";

export interface SwapRecoveryIntent {
  schema_version: 1;
  created_at: string;
  service_was_enabled: boolean;
  target_dir_name?: string;
  previous_dir_name?: string | null;
}

export function swapRecoveryIntentPath(dataDir: string): string {
  return path.join(dataDir, SWAP_RECOVERY_INTENT_FILE);
}

export async function writeSwapRecoveryIntent(
  dataDir: string,
  intent: SwapRecoveryIntent,
): Promise<void> {
  await ensurePrivateDirectory(dataDir);
  const target = swapRecoveryIntentPath(dataDir);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  const payload: SwapRecoveryIntent = {
    schema_version: 1,
    created_at: intent.created_at,
    service_was_enabled: intent.service_was_enabled === true,
    ...(intent.target_dir_name === undefined
      ? {}
      : { target_dir_name: intent.target_dir_name }),
    ...(intent.previous_dir_name === undefined
      ? {}
      : { previous_dir_name: intent.previous_dir_name }),
  };
  try {
    await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    await ensurePrivateFile(temporary);
    await renameWithRetry(temporary, target);
    await ensurePrivateFile(target);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function readSwapRecoveryIntent(
  dataDir: string,
): Promise<SwapRecoveryIntent | null> {
  const target = swapRecoveryIntentPath(dataDir);
  const info = await statIfPresent(target);
  if (info === null) return null;
  try {
    await assertPrivateNode(target, {
      expectedType: "file",
      expectedMode: 0o600,
      verifyWindowsAcl: process.platform === "win32",
    });
  } catch {
    throw new Error("swap_recovery_intent_unsafe");
  }
  const handle = await open(target, POSIX_READ_FLAGS).catch(() => null);
  if (handle === null) return null;
  let raw: string;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 16 * 1024) return null;
    raw = await handle.readFile("utf8");
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SwapRecoveryIntent>;
    if (
      parsed.schema_version !== 1 ||
      typeof parsed.created_at !== "string" ||
      typeof parsed.service_was_enabled !== "boolean"
    ) {
      return null;
    }
    return {
      schema_version: 1,
      created_at: parsed.created_at,
      service_was_enabled: parsed.service_was_enabled,
      ...(typeof parsed.target_dir_name === "string"
        ? { target_dir_name: parsed.target_dir_name }
        : {}),
      ...(typeof parsed.previous_dir_name === "string" ||
      parsed.previous_dir_name === null
        ? { previous_dir_name: parsed.previous_dir_name }
        : {}),
    };
  } catch {
    return null;
  }
}

export async function clearSwapRecoveryIntent(dataDir: string): Promise<void> {
  await rm(swapRecoveryIntentPath(dataDir), { force: true }).catch(
    () => undefined,
  );
}

/**
 * Best-effort crash-recovery consumer for `swap-recovery-intent.json`.
 * If an interrupted swap left the service enable marker cleared while no live
 * process holds `auto-update.lock` (and the home is not frozen by an unfinished
 * SDK migration), re-enables the service marker and removes the recovery intent
 * so the service is never left permanently disabled.
 */
export async function recoverInterruptedSwapIfNeeded(
  dataDir: string,
  options: { lockOptions?: UpgradeLockOptions } = {},
): Promise<boolean> {
  const intent = await readSwapRecoveryIntent(dataDir).catch(() => null);
  if (intent === null) return false;
  const lockHeld = await isUpgradeLockHeld(dataDir, options.lockOptions).catch(
    () => true,
  );
  if (lockHeld) return false;
  if (intent.service_was_enabled) {
    const block = await readSdkMigrationBlock(dataDir).catch(() => null);
    if (block?.frozen !== undefined) {
      return false;
    }
    await enableRuntimeService(dataDir);
  }
  await clearSwapRecoveryIntent(dataDir);
  return true;
}

function acceptedServiceDeclarations(
  layout: RuntimeInstallLayout,
  plan: RuntimeServicePlan,
  options: ServiceOptions,
): string[] {
  if (plan.service_file === null) return [];
  const environment = options.environment ?? process.env;
  const shapes: string[] = [plan.service_file.content];
  if (layout.platform === "darwin") {
    shapes.push(...priorLaunchAgentDeclarations(layout, environment));
    const withoutProxyPlan = planUserService(layout, {
      ...options,
      environment: {},
    });
    if (withoutProxyPlan.service_file !== null) {
      shapes.push(withoutProxyPlan.service_file.content);
    }
  } else if (layout.platform === "linux") {
    shapes.push(
      ...priorSystemdDeclarations(layout, options.xdgConfigHome, environment),
    );
    const withoutProxyPlan = planUserService(layout, {
      ...options,
      environment: {},
    });
    if (withoutProxyPlan.service_file !== null) {
      shapes.push(withoutProxyPlan.service_file.content);
    }
  }
  return [...new Set(shapes)];
}

let cachedWindowsUserSid: Promise<string | undefined> | null = null;

async function resolveServicePlanUserId(
  layout: RuntimeInstallLayout,
  options: ServiceOptions,
): Promise<string | undefined> {
  if (options.userId) return options.userId;
  if (layout.platform !== "win32" || process.platform !== "win32") {
    return undefined;
  }
  cachedWindowsUserSid ??= runServiceProbe([
    "whoami",
    "/user",
    "/fo",
    "csv",
    "/nh",
  ])
    .then((res) => {
      if (res.code !== 0) return undefined;
      const line = res.stdout
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .find(Boolean);
      const match = line?.match(/^"([^"]*)","(S-1-[0-9-]+)"$/i);
      return match ? match[2].toUpperCase() : undefined;
    })
    .catch(() => undefined);
  return cachedWindowsUserSid;
}

export async function installUserService(
  layout: RuntimeInstallLayout,
  options: ServiceOptions = {},
): Promise<RuntimeServicePlan> {
  return installUserServiceInternal(layout, options);
}

/** Internal safety harness for the future managed release implementation. */
export async function installUserServiceInternal(
  layout: RuntimeInstallLayout,
  options: ServiceOptions = {},
): Promise<RuntimeServicePlan> {
  const userId = await resolveServicePlanUserId(layout, options);
  const plan = planUserService(layout, { ...options, userId });
  if (plan.status !== "ready" || plan.service_file === null) {
    throw new Error(plan.blocked_reason ?? "runtime_service_plan_blocked");
  }
  if (layout.platform !== (options.platform ?? process.platform)) {
    throw new Error("runtime_service_platform_mismatch");
  }
  for (const required of [
    layout.nodeCommand,
    layout.runtimeEntry,
    layout.coreCommand,
    layout.mcpEntryPath,
    layout.recallCliPath,
    path.join(layout.syncHookAssetsDirectory, "manifest.json"),
  ]) {
    await access(required).catch(() => {
      throw new Error("runtime_service_install_root_not_ready");
    });
  }
  const target = plan.service_file.path;
  const parent = path.dirname(target);
  const parentExisted = await statIfPresent(parent);
  if (
    parentExisted &&
    (parentExisted.isSymbolicLink() || !parentExisted.isDirectory())
  ) {
    throw new Error("runtime_service_directory_unsafe");
  }
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    try {
      await ensurePrivateDirectory(parent, { verifyOwner: true });
    } catch {
      throw new Error("runtime_service_directory_unsafe");
    }
  }
  const directory = await assertSafeParent(parent);
  const existing = await statIfPresent(target);
  const registration =
    layout.platform === "darwin"
      ? await inspectRegistration(
          plan,
          options.inspectRegistration ?? inspectLaunchAgentRegistration,
        )
      : layout.platform === "win32"
        ? await inspectRegistration(
            plan,
            options.inspectRegistration ??
              ((current) =>
                inspectWindowsTaskRegistration(
                  current,
                  options.inspectWindowsState,
                )),
          )
        : "absent";
  if (registration === "conflict") {
    throw new Error("runtime_service_label_conflict");
  }
  // A disabled service must not be silently re-enabled. `bootstrap` would fail
  // with exit 5 anyway, but that generic error hides the real cause and invites
  // a caller to "fix" it by re-enabling, which is exactly what the product
  // forbids. Report the durable OS state instead.
  if (registration === "disabled") {
    throw new Error("runtime_service_disabled_by_system");
  }
  // The LaunchAgent redirects stdout/stderr into this directory; launchd will
  // not create it. Only do this once the label is known not to be a foreign
  // registration, so a conflict never leaves new artifacts behind.
  await prepareServiceLogDirectory(plan);
  const markerExisted = await statIfPresent(
    runtimeServiceEnableMarkerPath(layout.dataDir),
  );
  const run = options.runCommand ?? runServiceCommand;
  const content = plan.service_file.content;
  const windowsLauncher =
    layout.platform === "win32" ? windowsServiceLauncher(layout) : null;
  if (existing) {
    if (layout.platform === "linux") {
      const owner = await readRuntimeServiceOwner(layout.dataDir).catch(
        () => null,
      );
      if (owner === null) throw new Error("runtime_service_file_exists");
      try {
        await verifyFile(target, content, existing, 1, layout.platform);
      } catch (currentError) {
        const legacy = priorSystemdDeclarations(
          layout,
          options.xdgConfigHome,
          options.environment,
        );
        try {
          await verifyFileOneOf(target, legacy, existing, 1, layout.platform);
        } catch {
          throw currentError;
        }
        await rewriteManagedDeclaration(
          target,
          content,
          legacy,
          existing,
          parent,
          directory,
          layout.platform,
        );
      }
      await enableRuntimeService(layout.dataDir);
      try {
        await runCheckedCommand(run, ["systemctl", "--user", "daemon-reload"]);
        for (const command of plan.commands.restart) {
          await assertSafeParent(parent, directory);
          await verifyFile(
            target,
            content,
            await lstat(target, { bigint: true }),
            1,
            layout.platform,
          );
          await runCheckedCommand(run, command);
          await assertSafeParent(parent, directory);
          await verifyFile(
            target,
            content,
            await lstat(target, { bigint: true }),
            1,
            layout.platform,
          );
        }
      } catch (error) {
        if (markerExisted === null) {
          await disableRuntimeService(layout.dataDir).catch(() => undefined);
        }
        throw error;
      }
      return plan;
    }
    if (layout.platform === "win32") {
      const owner = await readRuntimeServiceOwner(layout.dataDir).catch(
        () => null,
      );
      if (registration === "absent" && owner === null) {
        throw new Error("runtime_service_file_exists");
      }
      if (registration !== "managed" && registration !== "absent") {
        throw new Error("runtime_service_file_exists");
      }
      try {
        await verifyFile(target, content, existing, 1, layout.platform);
      } catch {
        if (owner === null && registration === "absent") {
          throw new Error("runtime_service_file_exists");
        }
        await rewriteManagedDeclaration(
          target,
          content,
          [content],
          existing,
          parent,
          directory,
          layout.platform,
        );
      }
      if (windowsLauncher) {
        await writeSupportFile(
          windowsLauncher.path,
          windowsLauncher.content,
          parent,
          directory,
        );
      }
      await enableRuntimeService(layout.dataDir);
      try {
        if (registration === "managed") {
          await stopWindowsTaskRuntime(
            layout,
            plan,
            run,
            options.stopRuntime,
            options.inspectWindowsTaskRunning,
          );
        }
        await activateManagedDeclaration(
          target,
          content,
          parent,
          directory,
          run,
          plan.commands.install,
          layout.platform,
        );
      } catch (error) {
        if (markerExisted === null) {
          await disableRuntimeService(layout.dataDir).catch(() => undefined);
        }
        throw error;
      }
      return plan;
    }
    if (registration === "absent") {
      const owner = await readRuntimeServiceOwner(layout.dataDir).catch(
        () => null,
      );
      if (owner === null) throw new Error("runtime_service_file_exists");
      try {
        await verifyFile(target, content, existing, 1, layout.platform);
      } catch (currentError) {
        const legacy = priorLaunchAgentDeclarations(
        layout,
        options.environment,
      );
        try {
          await verifyFileOneOf(target, legacy, existing, 1, layout.platform);
        } catch {
          throw currentError;
        }
        await rewriteManagedDeclaration(
          target,
          content,
          legacy,
          existing,
          parent,
          directory,
          layout.platform,
        );
      }
      await enableRuntimeService(layout.dataDir);
      try {
        await activateManagedDeclaration(
          target,
          content,
          parent,
          directory,
          run,
          plan.commands.install,
          layout.platform,
        );
      } catch (error) {
        if (markerExisted === null) {
          await disableRuntimeService(layout.dataDir).catch(() => undefined);
        }
        throw error;
      }
      return plan;
    }
    if (registration !== "managed") {
      throw new Error("runtime_service_file_exists");
    }
    try {
      await verifyFile(target, content, existing, 1, layout.platform);
    } catch (currentError) {
      // A managed registration may still hold an earlier shipped declaration
      // (e.g. the LaunchAgent before stdout/stderr redirects existed). Migrate
      // it exactly; anything else is a user edit and must fail closed.
      const legacy = priorLaunchAgentDeclarations(
        layout,
        options.environment,
      );
      try {
        await verifyFileOneOf(target, legacy, existing, 1, layout.platform);
      } catch {
        throw currentError;
      }
      await rewriteManagedDeclaration(
        target,
        content,
        legacy,
        existing,
        parent,
        directory,
        layout.platform,
      );
      await enableRuntimeService(layout.dataDir);
      try {
        // launchd keeps serving the declaration it loaded, so a changed plist is
        // only picked up by booting the job out and bootstrapping again.
        // `bootout` is allowed to fail because the label may not be loaded yet.
        // `enable` is deliberately not called: a system or user disable must
        // survive an upgrade instead of being silently undone.
        for (const command of plan.commands.stop) {
          await assertSafeParent(parent, directory);
          await runAllowedToFail(run, command);
          await assertSafeParent(parent, directory);
          await verifyFile(
            target,
            content,
            await lstat(target, { bigint: true }),
            1,
            layout.platform,
          );
        }
        await activateManagedDeclaration(
          target,
          content,
          parent,
          directory,
          run,
          plan.commands.install,
          layout.platform,
        );
      } catch (error) {
        if (markerExisted === null) {
          await disableRuntimeService(layout.dataDir).catch(() => undefined);
        }
        throw error;
      }
      return plan;
    }
    await enableRuntimeService(layout.dataDir);
    try {
      for (const command of plan.commands.restart) {
        await assertSafeParent(parent, directory);
        await verifyFile(target, content, existing, 1, layout.platform);
        await runCheckedCommand(run, command);
        await assertSafeParent(parent, directory);
        await verifyFile(target, content, existing, 1, layout.platform);
      }
    } catch (error) {
      if (markerExisted === null) {
        await disableRuntimeService(layout.dataDir).catch(() => undefined);
      }
      throw error;
    }
    return plan;
  }
  const temporary = `${target}.${randomUUID()}.tmp`;
  const commands =
    registration === "managed" && layout.platform !== "win32"
      ? plan.commands.restart
      : plan.commands.install;
  let handle: FileHandle | undefined;
  let owned: BigIntStats | undefined;
  let prepared = false;
  let published = false;
  let temporaryPresent = false;
  let markerEnabled = false;
  let launcherCreated = false;
  let windowsTaskCreated = false;
  try {
    await assertSafeParent(parent, directory);
    if (windowsLauncher) {
      launcherCreated = await writeSupportFile(
        windowsLauncher.path,
        windowsLauncher.content,
        parent,
        directory,
      );
    }
    handle = await open(temporary, POSIX_CREATE_FLAGS, 0o600);
    temporaryPresent = true;
    if (process.platform !== "win32") {
      await handle.chmod(0o600);
    }
    owned = await handle.stat({ bigint: true });
    await handle.writeFile(encodeServiceFileBytes(content, layout.platform));
    await handle.sync();
    prepared = true;
    await assertSafeParent(parent, directory);
    if (process.platform === "win32") {
      await handle.close();
      handle = undefined;
      await ensurePrivateFile(temporary);
      owned = await lstat(temporary, { bigint: true });
    }
    await verifyFile(temporary, content, owned, 1, layout.platform);
    // Hard-link publication is atomic NOREPLACE; rename would overwrite a racer.
    if (layout.platform === "win32") {
      await publishNewFilePortable(temporary, target);
      published = true;
      temporaryPresent = false;
      owned = await lstat(target, { bigint: true });
      await verifyFile(target, content, owned, 1, layout.platform);
    } else {
      await link(temporary, target);
      published = true;
      await assertSafeParent(parent, directory);
      await verifyFile(target, content, owned, 2, layout.platform);
      await verifyFile(temporary, content, owned, 2, layout.platform);
      await unlink(temporary);
      temporaryPresent = false;
      // Keep the post-publication handle state as the stable snapshot. The
      // pre-write/pre-link stat cannot prove that later commands left this exact
      // declaration untouched, while path metadata may still be stale on CephFS.
      owned = await handle!.stat({ bigint: true });
    }
    await syncDirectory(parent, directory);
    await enableRuntimeService(layout.dataDir);
    markerEnabled = true;
    if (layout.platform === "win32" && registration === "managed") {
      await stopWindowsTaskRuntime(
        layout,
        plan,
        run,
        options.stopRuntime,
        options.inspectWindowsTaskRunning,
      );
    }
    for (const command of commands) {
      await assertSafeParent(parent, directory);
      if (handle) {
        await verifyPublishedFile(
          target,
          content,
          handle,
          owned,
          layout.platform,
        );
      } else {
        await verifyFile(target, content, owned, 1, layout.platform);
      }
      await runCheckedCommand(run, command);
      if (
        layout.platform === "win32" &&
        registration === "absent" &&
        command[0] === "schtasks" &&
        command[1] === "/Create"
      ) {
        windowsTaskCreated = true;
      }
      await assertSafeParent(parent, directory);
      if (handle) {
        await verifyPublishedFile(
          target,
          content,
          handle,
          owned,
          layout.platform,
        );
      } else {
        await verifyFile(target, content, owned, 1, layout.platform);
      }
    }
    return plan;
  } catch (error) {
    // Unknown directory durability is not rollback success. Never uninstall an
    // OS service here: a failed command may have affected a pre-existing label.
    if (
      error instanceof Error &&
      error.message === "runtime_service_durability_unknown"
    )
      throw error;
    try {
      if (owned && prepared) {
        await assertSafeParent(parent, directory);
        if (published) {
          if (temporaryPresent) {
            await verifyFile(target, content, owned, 2, layout.platform);
          } else if (handle) {
            await verifyPublishedFile(
              target,
              content,
              handle,
              owned,
              layout.platform,
            );
          } else {
            await verifyFile(target, content, owned, 1, layout.platform);
          }
          if (temporaryPresent) {
            await verifyFile(temporary, content, owned, 2, layout.platform);
          }
          await unlink(target);
        }
        if (temporaryPresent) {
          await verifyFile(temporary, content, owned, 1, layout.platform);
          await unlink(temporary);
        }
        await syncDirectory(parent, directory);
      }
    } finally {
      if (windowsTaskCreated) {
        for (const stopCommand of plan.commands.stop) {
          await runAllowedToFail(run, stopCommand);
        }
        for (const uninstallCommand of plan.commands.uninstall) {
          await runAllowedToFail(run, uninstallCommand);
        }
      }
      if (launcherCreated && windowsLauncher) {
        await unlink(windowsLauncher.path).catch(() => undefined);
      }
      if (markerEnabled && markerExisted === null) {
        await disableRuntimeService(layout.dataDir).catch(() => undefined);
      }
    }
    throw error;
  } finally {
    await handle?.close();
  }
}

export async function uninstallUserService(
  layout: RuntimeInstallLayout,
  options: ServiceOptions = {},
): Promise<"removed" | "not-installed"> {
  const userId = await resolveServicePlanUserId(layout, options);
  const plan = planUserService(layout, { ...options, userId });
  if (plan.status !== "ready" || plan.service_file === null) {
    throw new Error(plan.blocked_reason ?? "runtime_service_plan_blocked");
  }
  if (layout.platform !== (options.platform ?? process.platform)) {
    throw new Error("runtime_service_platform_mismatch");
  }
  const target = plan.service_file.path;
  const windowsLauncher =
    layout.platform === "win32" ? windowsServiceLauncher(layout) : null;
  const info = await statIfPresent(target);
  if (info === null) {
    let removedOrphanTask = false;
    if (layout.platform === "win32") {
      const registration = await inspectRegistration(
        plan,
        options.inspectRegistration ??
          ((current) =>
            inspectWindowsTaskRegistration(
              current,
              options.inspectWindowsState,
            )),
      );
      if (registration === "managed") {
        const run = options.runCommand ?? runServiceCommand;
        await stopWindowsTaskRuntime(
          layout,
          plan,
          run,
          options.stopRuntime,
          options.inspectWindowsTaskRunning,
        );
        for (const command of plan.commands.uninstall) {
          await uninstallBootout(
            run,
            command,
            plan,
            options.inspectLinuxState,
            options.inspectWindowsState,
          );
        }
        removedOrphanTask = true;
      }
    }
    if (windowsLauncher) {
      await unlink(windowsLauncher.path).catch(() => undefined);
    }
    await disableRuntimeService(layout.dataDir);
    return removedOrphanTask ? "removed" : "not-installed";
  }
  const parent = path.dirname(target);
  const directory = await assertSafeParent(parent);
  const accepted = acceptedServiceDeclarations(layout, plan, options);
  await verifyFileOneOf(target, accepted, info, 1, layout.platform);
  const run = options.runCommand ?? runServiceCommand;
  const marker = runtimeServiceEnableMarkerPath(layout.dataDir);
  const markerExisted = await statIfPresent(marker);
  await disableRuntimeService(layout.dataDir);
  try {
    if (layout.platform === "win32") {
      await stopWindowsTaskRuntime(
        layout,
        plan,
        run,
        options.stopRuntime,
        options.inspectWindowsTaskRunning,
      );
    }
    for (const command of plan.commands.uninstall) {
      await assertSafeParent(parent, directory);
      await verifyFileOneOf(target, accepted, info, 1, layout.platform);
      // `launchctl bootout` fails with exit 5 for a label that is not currently
      // loaded (e.g. the user disabled the service, or it was already stopped and
      // booted out; verified on macOS 15.1). That is "already stopped", not a
      // failed uninstall. Tolerate it only when the job really is not loaded;
      // otherwise surface the failure instead of silently leaving a live job and
      // deleting its declaration.
      await uninstallBootout(
        run,
        command,
        plan,
        options.inspectLinuxState,
        options.inspectWindowsState,
      );
      await assertSafeParent(parent, directory);
      await verifyFileOneOf(target, accepted, info, 1, layout.platform);
    }
  } catch (error) {
    if (markerExisted !== null) {
      await enableRuntimeService(layout.dataDir).catch(() => undefined);
    }
    throw error;
  }
  await unlink(target);
  if (windowsLauncher) {
    await unlink(windowsLauncher.path).catch(() => undefined);
  }
  await syncDirectory(parent, directory);
  return "removed";
}

export async function stopUserService(
  layout: RuntimeInstallLayout,
  options: ServiceOptions & {
    disableMarker?: boolean;
    recordRecoveryIntent?: boolean;
    targetDirName?: string;
    previousDirName?: string | null;
  } = {},
): Promise<{ plan: RuntimeServicePlan; wasEnabled: boolean }> {
  const userId = await resolveServicePlanUserId(layout, options);
  const plan = planUserService(layout, { ...options, userId });
  if (plan.status !== "ready" || plan.service_file === null) {
    throw new Error(plan.blocked_reason ?? "runtime_service_plan_blocked");
  }
  if (layout.platform !== (options.platform ?? process.platform)) {
    throw new Error("runtime_service_platform_mismatch");
  }
  const info = await statIfPresent(plan.service_file.path);
  if (!info?.isFile() || info.isSymbolicLink()) {
    throw new Error("runtime_service_not_installed");
  }
  const parent = path.dirname(plan.service_file.path);
  const directory = await assertSafeParent(parent);
  const accepted = acceptedServiceDeclarations(layout, plan, options);
  await verifyFileOneOf(
    plan.service_file.path,
    accepted,
    info,
    1,
    layout.platform,
  );
  const wasEnabled = await runtimeServiceEnabled(layout.dataDir);
  if (options.disableMarker === true && wasEnabled) {
    if (options.recordRecoveryIntent !== false) {
      await writeSwapRecoveryIntent(layout.dataDir, {
        schema_version: 1,
        created_at: new Date().toISOString(),
        service_was_enabled: true,
        ...(options.targetDirName === undefined
          ? {}
          : { target_dir_name: options.targetDirName }),
        ...(options.previousDirName === undefined
          ? {}
          : { previous_dir_name: options.previousDirName }),
      });
    }
    await disableRuntimeService(layout.dataDir);
  }
  const run = options.runCommand ?? runServiceCommand;
  if (layout.platform === "win32") {
    await stopWindowsTaskRuntime(
      layout,
      plan,
      run,
      options.stopRuntime,
      options.inspectWindowsTaskRunning,
    );
    return { plan, wasEnabled };
  }
  for (const command of plan.commands.stop) {
    await assertSafeParent(parent, directory);
    await verifyFileOneOf(
      plan.service_file.path,
      accepted,
      info,
      1,
      layout.platform,
    );
    try {
      await run(command);
    } catch (error) {
      let stopped = false;
      if (layout.platform === "darwin") {
        const domain = plan.commands.install[0]?.[2];
        if (domain) {
          const probe = await runServiceProbe([
            "launchctl",
            "print",
            `${domain}/${plan.service_id}`,
          ]).catch(() => null);
          stopped = probe?.code === 113;
        }
      } else if (layout.platform === "linux") {
        const inspectLinux =
          options.inspectLinuxState ?? inspectLinuxServiceState;
        const state = await inspectLinux(plan.service_id).catch(() => null);
        if (state?.code === 0) {
          const props = Object.fromEntries(
            state.stdout
              .split(/\r?\n/)
              .map((line) => line.split("=", 2))
              .filter((entry) => entry.length === 2),
          );
          const load = props.LoadState?.toLowerCase();
          const active = props.ActiveState?.toLowerCase();
          stopped =
            load === "not-found" || ["inactive", "failed"].includes(active ?? "");
        }
      }
      if (!stopped) throw error;
    }
    await assertSafeParent(parent, directory);
    await verifyFileOneOf(
      plan.service_file.path,
      accepted,
      info,
      1,
      layout.platform,
    );
  }
  await (options.stopRuntime ?? stopRuntimeProcess)({
    dataDir: layout.dataDir,
    platform: layout.platform,
    timeoutMs: 10_000,
  }).catch(() => undefined);
  return { plan, wasEnabled };
}

export async function startUserService(
  layout: RuntimeInstallLayout,
  options: ServiceOptions & {
    enableMarker?: boolean;
    clearRecoveryIntent?: boolean;
  } = {},
): Promise<RuntimeServicePlan> {
  const userId = await resolveServicePlanUserId(layout, options);
  const plan = planUserService(layout, { ...options, userId });
  if (plan.status !== "ready" || plan.service_file === null) {
    throw new Error(plan.blocked_reason ?? "runtime_service_plan_blocked");
  }
  if (layout.platform !== (options.platform ?? process.platform)) {
    throw new Error("runtime_service_platform_mismatch");
  }
  const info = await statIfPresent(plan.service_file.path);
  if (!info?.isFile() || info.isSymbolicLink()) {
    throw new Error("runtime_service_not_installed");
  }
  const parent = path.dirname(plan.service_file.path);
  const directory = await assertSafeParent(parent);
  const accepted = acceptedServiceDeclarations(layout, plan, options);
  await verifyFileOneOf(
    plan.service_file.path,
    accepted,
    info,
    1,
    layout.platform,
  );
  if (layout.platform === "win32") {
    const launcher = windowsServiceLauncher(layout);
    await writeSupportFile(launcher.path, launcher.content, parent, directory);
  }
  if (options.enableMarker !== false) {
    await enableRuntimeService(layout.dataDir);
  }
  const run = options.runCommand ?? runServiceCommand;
  for (const command of plan.commands.start) {
    await assertSafeParent(parent, directory);
    await verifyFileOneOf(
      plan.service_file.path,
      accepted,
      info,
      1,
      layout.platform,
    );
    await runCheckedCommand(run, command);
    await assertSafeParent(parent, directory);
    await verifyFileOneOf(
      plan.service_file.path,
      accepted,
      info,
      1,
      layout.platform,
    );
  }
  if (options.clearRecoveryIntent === true) {
    await clearSwapRecoveryIntent(layout.dataDir);
  }
  return plan;
}

export async function restartUserService(
  layout: RuntimeInstallLayout,
  options: ServiceOptions = {},
): Promise<RuntimeServicePlan> {
  const userId = await resolveServicePlanUserId(layout, options);
  const plan = planUserService(layout, { ...options, userId });
  if (plan.status !== "ready" || plan.service_file === null) {
    throw new Error(plan.blocked_reason ?? "runtime_service_plan_blocked");
  }
  if (layout.platform !== (options.platform ?? process.platform)) {
    throw new Error("runtime_service_platform_mismatch");
  }
  const info = await statIfPresent(plan.service_file.path);
  if (!info?.isFile() || info.isSymbolicLink()) {
    throw new Error("runtime_service_not_installed");
  }
  const parent = path.dirname(plan.service_file.path);
  const directory = await assertSafeParent(parent);
  const accepted = acceptedServiceDeclarations(layout, plan, options);
  await verifyFileOneOf(
    plan.service_file.path,
    accepted,
    info,
    1,
    layout.platform,
  );
  const run = options.runCommand ?? runServiceCommand;
  if (layout.platform === "win32") {
    const launcher = windowsServiceLauncher(layout);
    await writeSupportFile(launcher.path, launcher.content, parent, directory);
    await stopWindowsTaskRuntime(
      layout,
      plan,
      run,
      options.stopRuntime,
      options.inspectWindowsTaskRunning,
    );
    for (const command of plan.commands.start) {
      await assertSafeParent(parent, directory);
      await verifyFileOneOf(
        plan.service_file.path,
        accepted,
        info,
        1,
        layout.platform,
      );
      await runCheckedCommand(run, command);
      await assertSafeParent(parent, directory);
      await verifyFileOneOf(
        plan.service_file.path,
        accepted,
        info,
        1,
        layout.platform,
      );
    }
    return plan;
  }
  for (const command of plan.commands.restart) {
    await assertSafeParent(parent, directory);
    await verifyFileOneOf(
      plan.service_file.path,
      accepted,
      info,
      1,
      layout.platform,
    );
    await runCheckedCommand(run, command);
    await assertSafeParent(parent, directory);
    await verifyFileOneOf(
      plan.service_file.path,
      accepted,
      info,
      1,
      layout.platform,
    );
  }
  return plan;
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid
  );
}

async function statIfPresent(target: string): Promise<BigIntStats | null> {
  try {
    return await lstat(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Atomically replace a managed declaration whose exact prior bytes are already
 * known, then re-check identity. Used only for an in-place migration of the
 * LaunchAgent or Windows Task declaration to the current shape.
 */
async function rewriteManagedDeclaration(
  target: string,
  content: string,
  accepted: readonly string[],
  before: BigIntStats,
  parent: string,
  directory: BigIntStats,
  platform: RuntimeInstallLayout["platform"],
): Promise<void> {
  await assertSafeParent(parent, directory);
  await verifyFileOneOf(target, accepted, before, 1, platform);
  const temporary = `${target}.${randomUUID()}.migrate`;
  const handle = await open(temporary, POSIX_CREATE_FLAGS, 0o600);
  let owned: BigIntStats | undefined;
  try {
    if (process.platform !== "win32") {
      await handle.chmod(0o600);
      owned = await handle.stat({ bigint: true });
    }
    await handle.writeFile(encodeServiceFileBytes(content, platform));
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (process.platform === "win32") {
    await ensurePrivateFile(temporary);
    owned = await lstat(temporary, { bigint: true });
  }
  if (!owned) throw new Error("runtime_service_file_unmanaged");
  try {
    await assertSafeParent(parent, directory);
    await verifyFile(temporary, content, owned, 1, platform);
    await renameWithRetry(temporary, target);
    if (process.platform === "win32") {
      await ensurePrivateFile(target);
      owned = await lstat(target, { bigint: true });
    }
  } catch (error) {
    await lstat(temporary)
      .then((info) => (info.isFile() ? unlink(temporary) : undefined))
      .catch(() => undefined);
    throw error;
  }
  await assertSafeParent(parent, directory);
  await verifyFile(target, content, owned, 1, platform);
  await syncDirectory(parent, directory);
}

async function activateManagedDeclaration(
  target: string,
  content: string,
  parent: string,
  directory: BigIntStats,
  run: ServiceCommandRunner,
  commands: readonly string[][],
  platform: RuntimeInstallLayout["platform"],
): Promise<void> {
  for (const command of commands) {
    await assertSafeParent(parent, directory);
    const info = await lstat(target, { bigint: true });
    await verifyFile(target, content, info, 1, platform);
    await runCheckedCommand(run, command);
    await assertSafeParent(parent, directory);
    const after = await lstat(target, { bigint: true });
    await verifyFile(target, content, after, 1, platform);
  }
}

/**
 * launchd refuses to start a LaunchAgent whose StandardOutPath/StandardErrorPath
 * parent does not exist, and it will not create the file itself. Prepare an
 * owner-only directory plus both files so a login start always has somewhere to
 * write, and so the redirect can never downgrade to a world-writable path.
 */
async function prepareServiceLogDirectory(
  plan: RuntimeServicePlan,
): Promise<void> {
  if (plan.log_directory === null) return;
  await mkdir(plan.log_directory, { recursive: true, mode: 0o700 });
  await assertSafeParent(plan.log_directory);
  for (const name of ["service.log", "service-error.log"]) {
    const target = path.join(plan.log_directory, name);
    try {
      const handle = await open(
        target,
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_WRONLY |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await handle.chmod(0o600);
      } finally {
        await handle.close();
      }
    } catch (error) {
      // A concurrent install may have created the file between our check and
      // the exclusive open; validate whatever is there instead of failing.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const info = await statIfPresent(target);
    if (
      info === null ||
      !info.isFile() ||
      info.isSymbolicLink() ||
      (Number(info.mode) & 0o7777) !== 0o600 ||
      (typeof process.getuid === "function" &&
        Number(info.uid) !== process.getuid())
    ) {
      throw new Error("runtime_service_log_unmanaged");
    }
  }
}

async function assertSafeParent(
  target: string,
  expected?: BigIntStats,
): Promise<BigIntStats> {
  const info = await lstat(target, { bigint: true });
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (expected !== undefined && !sameIdentity(info, expected)) ||
    (process.platform !== "win32" &&
      ((Number(info.mode) & 0o022) !== 0 ||
        (typeof process.getuid === "function" &&
          Number(info.uid) !== process.getuid())))
  ) {
    throw new Error("runtime_service_directory_unsafe");
  }
  if (process.platform === "win32") {
    try {
      await assertPrivateNode(target, {
        expectedType: "directory",
        verifyWindowsAcl: true,
      });
    } catch {
      throw new Error("runtime_service_directory_unsafe");
    }
  }
  return info;
}

export function encodeServiceFileBytes(
  content: string,
  platform: RuntimeInstallLayout["platform"],
): Buffer {
  if (platform === "win32") {
    return Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(content, "utf16le"),
    ]);
  }
  return Buffer.from(content, "utf8");
}

export function decodeWindowsBuffer(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return bytes.subarray(2).toString("utf16le");
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.from(bytes.subarray(2));
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    return bytes.subarray(3).toString("utf8");
  }
  let oddZeros = 0;
  const sampleLen = Math.min(bytes.length, 64);
  for (let index = 1; index < sampleLen; index += 2) {
    if (bytes[index] === 0) oddZeros += 1;
  }
  if (sampleLen >= 4 && oddZeros >= Math.floor(sampleLen / 4)) {
    return bytes.toString("utf16le");
  }
  return bytes.toString("utf8");
}

async function verifyFile(
  target: string,
  content: string,
  expected: BigIntStats,
  links = 1,
  platform: RuntimeInstallLayout["platform"] = process.platform === "win32"
    ? "win32"
    : process.platform === "darwin"
      ? "darwin"
      : "linux",
): Promise<void> {
  await verifyFileOneOf(target, [content], expected, links, platform);
}

/**
 * Accept any of several exact declarations. Used for the LaunchAgent, where a
 * managed registration may still hold a prior shipped declaration shape; the
 * installer then rewrites it. A declaration matching none of the accepted
 * shapes is a user edit and fails closed.
 */
async function verifyFileOneOf(
  target: string,
  contents: readonly string[],
  expected: BigIntStats,
  links = 1,
  platform: RuntimeInstallLayout["platform"] = process.platform === "win32"
    ? "win32"
    : process.platform === "darwin"
      ? "darwin"
      : "linux",
): Promise<void> {
  const before = await lstat(target, { bigint: true });
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    Number(before.nlink) !== links ||
    !sameIdentity(before, expected) ||
    (process.platform !== "win32" &&
      ((Number(before.mode) & 0o7777) !== 0o600 ||
        (process.getuid && Number(before.uid) !== process.getuid())))
  ) {
    throw new Error("runtime_service_file_unmanaged");
  }
  if (process.platform === "win32") {
    try {
      await assertPrivateNode(target, {
        expectedType: "file",
        verifyWindowsAcl: true,
      });
    } catch {
      throw new Error("runtime_service_file_unmanaged");
    }
  }
  const file = await open(target, POSIX_READ_FLAGS);
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || !sameFileState(opened, before))
      throw new Error("runtime_service_file_unmanaged");
    const expectedBytes = contents.map((content) =>
      encodeServiceFileBytes(content, platform),
    );
    if (!expectedBytes.some((bytes) => BigInt(bytes.length) === opened.size))
      throw new Error("runtime_service_file_modified");
    const readLimit =
      Math.max(...expectedBytes.map((bytes) => bytes.length)) + 1;
    const bytes = Buffer.alloc(readLimit);
    let total = 0;
    while (total < bytes.length) {
      const { bytesRead } = await file.read({
        buffer: bytes,
        offset: total,
        length: bytes.length - total,
        position: total,
      });
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const finished = await file.stat({ bigint: true });
    const after = await lstat(target, { bigint: true });
    if (!sameFileState(finished, opened) || !sameFileState(after, opened))
      throw new Error("runtime_service_file_unmanaged");
    if (
      !expectedBytes.some(
        (candidate) =>
          total === candidate.length &&
          bytes.subarray(0, total).equals(candidate),
      )
    )
      throw new Error("runtime_service_file_modified");
  } finally {
    await file.close();
  }
}

/** Verify a declaration published from a file handle this process still owns.
 *
 * CephFS may briefly return stale link-count and ctime data from `lstat(path)`
 * after the temporary hard link is removed, even though `fstat(handle)` already
 * reports the authoritative single-link state. The open handle is stronger
 * identity evidence than path timestamps: while it remains open, a replacement
 * inode cannot reuse its dev/inode pair. Keep the path checks for type,
 * ownership, permissions and exact bytes, but take identity and link count from
 * the retained handle instead of guessing how quickly path metadata converges.
 */
async function verifyPublishedFile(
  target: string,
  content: string,
  ownedHandle: FileHandle,
  expected: BigIntStats,
  platform: RuntimeInstallLayout["platform"] = process.platform === "win32"
    ? "win32"
    : process.platform === "darwin"
      ? "darwin"
      : "linux",
): Promise<void> {
  const authoritative = await ownedHandle.stat({ bigint: true });
  if (
    !authoritative.isFile() ||
    authoritative.nlink !== 1n ||
    !sameFileState(authoritative, expected) ||
    (process.platform !== "win32" &&
      ((Number(authoritative.mode) & 0o7777) !== 0o600 ||
        (process.getuid && Number(authoritative.uid) !== process.getuid())))
  ) {
    throw new Error("runtime_service_file_unmanaged");
  }
  const before = await lstat(target, { bigint: true });
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    !sameIdentity(before, authoritative) ||
    (process.platform !== "win32" &&
      ((Number(before.mode) & 0o7777) !== 0o600 ||
        (process.getuid && Number(before.uid) !== process.getuid())))
  ) {
    throw new Error("runtime_service_file_unmanaged");
  }
  const file = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || !sameIdentity(opened, authoritative)) {
      throw new Error("runtime_service_file_unmanaged");
    }
    const expectedBytes = encodeServiceFileBytes(content, platform);
    if (opened.size !== BigInt(expectedBytes.length)) {
      throw new Error("runtime_service_file_modified");
    }
    const bytes = Buffer.alloc(expectedBytes.length + 1);
    let total = 0;
    while (total < bytes.length) {
      const { bytesRead } = await file.read({
        buffer: bytes,
        offset: total,
        length: bytes.length - total,
        position: total,
      });
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const finished = await file.stat({ bigint: true });
    const after = await lstat(target, { bigint: true });
    const finalAuthoritative = await ownedHandle.stat({ bigint: true });
    if (
      !sameIdentity(finished, authoritative) ||
      !sameIdentity(after, authoritative) ||
      !sameFileState(finalAuthoritative, authoritative) ||
      finalAuthoritative.nlink !== 1n
    ) {
      throw new Error("runtime_service_file_unmanaged");
    }
    if (
      total !== expectedBytes.length ||
      !bytes.subarray(0, total).equals(expectedBytes)
    ) {
      throw new Error("runtime_service_file_modified");
    }
  } finally {
    await file.close();
  }
}

function sameFileState(left: BigIntStats, right: BigIntStats): boolean {
  return (
    sameIdentity(left, right) &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

async function runCheckedCommand(
  run: ServiceCommandRunner,
  command: readonly string[],
): Promise<void> {
  try {
    await run(command);
  } catch {
    throw new Error("runtime_service_command_failed");
  }
}

/**
 * A bootout for a label that is not currently loaded is a no-op failure, not a
 * lost update. Callers must have already verified the declaration on disk.
 */
async function runAllowedToFail(
  run: ServiceCommandRunner,
  command: readonly string[],
): Promise<void> {
  try {
    await run(command);
  } catch {
    // Intentionally ignored: absence of the label is acceptable here.
  }
}

/** Run `bootout`, treating "not currently loaded" as success but never a
 * genuine failure. Only the exact managed declaration reaches this point.
 *
 * The re-probe asks the OS directly whether the job is loaded. A job that is
 * `disable`d but not loaded is the common case here (the user turned the
 * service off), and `bootout` reports that as exit 5. A job that is still
 * loaded after a failed `bootout` is a real failure and must surface.
 */
async function uninstallBootout(
  run: ServiceCommandRunner,
  command: readonly string[],
  plan: RuntimeServicePlan,
  inspectLinuxState?: (
    serviceId: string,
  ) => Promise<{ code: number | null; stdout: string }>,
  inspectWindowsState?: (
    taskPath: string,
  ) => Promise<{ code: number | null; stdout: string }>,
): Promise<void> {
  try {
    await run(command);
    return;
  } catch (error) {
    if (
      plan.platform === "win32" &&
      command[0] === "schtasks" &&
      command.includes("/Delete")
    ) {
      const state = await inspectWindowsTaskRegistration(
        plan,
        inspectWindowsState,
      ).catch(() => null);
      if (state === "absent") return;
      throw error;
    }
    if (
      plan.platform === "linux" &&
      command[0] === "systemctl" &&
      command.includes("disable") &&
      (await linuxServiceDisabledAndStopped(
        plan.service_id,
        inspectLinuxState ?? inspectLinuxServiceState,
      ))
    ) {
      return;
    }
    const domain = plan.commands.install[0]?.[2];
    if (plan.platform !== "darwin" || !domain) throw error;
    const probe = await runServiceProbe([
      "launchctl",
      "print",
      `${domain}/${plan.service_id}`,
    ]).catch(() => null);
    // 113 means the label is not loaded: nothing left to stop.
    if (probe?.code === 113) return;
    throw error;
  }
}

/** A failed `systemctl disable --now` may still have reached its exact target.
 *
 * systemd returns non-zero when the unit became absent while the command was
 * stopping/disabling it. Treat that as idempotent success only after two
 * independent probes agree that the unit is no longer enabled and no process
 * is active. Any enabled/active/unparseable state remains a hard failure, so a
 * live service declaration is never deleted on the strength of an exit code.
 */
async function linuxServiceDisabledAndStopped(
  serviceId: string,
  inspect: (
    serviceId: string,
  ) => Promise<{ code: number | null; stdout: string }>,
): Promise<boolean> {
  const state = await inspect(serviceId).catch(() => null);
  if (state?.code !== 0) return false;
  const properties = Object.fromEntries(
    state.stdout
      .split(/\r?\n/)
      .map((line) => line.split("=", 2))
      .filter((entry) => entry.length === 2),
  );
  const load = properties.LoadState?.toLowerCase();
  const unitFile = properties.UnitFileState?.toLowerCase();
  const active = properties.ActiveState?.toLowerCase();
  const disabled =
    load === "not-found" ||
    ["disabled", "masked", "not-found"].includes(unitFile ?? "");
  const stopped = ["inactive", "failed"].includes(active ?? "");
  return disabled && stopped;
}

async function inspectLinuxServiceState(
  serviceId: string,
): Promise<{ code: number | null; stdout: string }> {
  return runServiceProbe([
    "systemctl",
    "--user",
    "show",
    serviceId,
    "--property=LoadState",
    "--property=UnitFileState",
    "--property=ActiveState",
    "--no-pager",
  ]);
}

async function inspectLaunchAgentRegistration(
  plan: RuntimeServicePlan,
): Promise<ServiceRegistrationState> {
  if (plan.platform !== "darwin" || plan.service_file === null) return "absent";
  const domain = plan.commands.install[0]?.[2];
  if (!domain) throw new Error("runtime_service_inspection_failed");
  // A persistent `launchctl disable` override must be detected before we treat
  // the label as installable. `print` returns 113 for a disabled-but-unloaded
  // job, which would otherwise look exactly like `absent`; bootstrapping it
  // then fails with exit 5. Read the override table first so a disabled service
  // is never silently re-enabled or misreported as a fresh install.
  if (await launchAgentIsDisabled(domain, plan.service_id)) return "disabled";
  const result = await runServiceProbe([
    "launchctl",
    "print",
    `${domain}/${plan.service_id}`,
  ]);
  if (result.code === 113) return "absent";
  if (result.code !== 0) throw new Error("runtime_service_inspection_failed");
  // launchd reports the resolved plist path, which can differ textually from
  // the user-facing one (e.g. /private/var vs /var, symlinked HOME). Compare
  // real paths so a genuine managed registration is never misread as conflict.
  const wanted = await resolvedPath(plan.service_file.path);
  const declared = parseLaunchctlPlistPath(result.stdout);
  if (declared === null) return "conflict";
  return (await resolvedPath(declared)) === wanted ? "managed" : "conflict";
}

/** True when launchd currently records a `disable` override for this label.
 *
 * `launchctl print-disabled <domain>` exits 0 and lists every override as
 * `"<label>" => disabled|enabled`. Any failure to read the table is reported as
 * "not disabled" so the caller keeps its existing fail-closed behavior on the
 * subsequent `print`/`bootstrap` rather than inventing a state.
 */
async function launchAgentIsDisabled(
  domain: string,
  serviceId: string,
): Promise<boolean> {
  const result = await runServiceProbe(["launchctl", "print-disabled", domain]);
  if (result.code !== 0) return false;
  return parseDisabledOverride(result.stdout, serviceId);
}

/** Parse `launchctl print-disabled <domain>` output for one label.
 * A label absent from the table has no override and is treated as not disabled.
 */
export function parseDisabledOverride(
  stdout: string,
  serviceId: string,
): boolean {
  const quoted = `"${serviceId}"`;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(quoted)) continue;
    const value = trimmed
      .slice(quoted.length)
      .replace(/^\s*=>\s*/, "")
      .trim();
    return value === "disabled";
  }
  return false;
}

/** Extract the `path = ...` line launchctl prints for a loaded job. */
export function parseLaunchctlPlistPath(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("path = ")) continue;
    const value = trimmed.slice("path = ".length).trim();
    const unquoted =
      value.length >= 2 && value.startsWith('"') && value.endsWith('"')
        ? value.slice(1, -1)
        : value;
    if (unquoted.startsWith("/")) return unquoted;
  }
  return null;
}

async function resolvedPath(target: string): Promise<string> {
  return realpath(target).catch(() => target);
}

async function inspectRegistration(
  plan: RuntimeServicePlan,
  inspect: ServiceRegistrationInspector,
): Promise<ServiceRegistrationState> {
  try {
    const state = await inspect(plan);
    if (
      state === "absent" ||
      state === "managed" ||
      state === "conflict" ||
      state === "disabled"
    ) {
      return state;
    }
  } catch {
    // Registration probing is a trust boundary; never expose launchctl output.
  }
  throw new Error("runtime_service_inspection_failed");
}

async function runServiceProbe(
  command: readonly string[],
): Promise<{ code: number | null; stdout: string }> {
  const [program, ...args] = command;
  if (!program) throw new Error("runtime_service_inspection_failed");
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        child.kill();
        return;
      }
      chunks.push(chunk);
    });
    child.once("error", () =>
      reject(new Error("runtime_service_inspection_failed")),
    );
    child.once("close", (code) => {
      if (size > 64 * 1024) {
        reject(new Error("runtime_service_inspection_failed"));
        return;
      }
      resolve({ code, stdout: decodeWindowsBuffer(Buffer.concat(chunks)) });
    });
  });
}

async function syncDirectory(
  target: string,
  expected: BigIntStats,
): Promise<void> {
  await assertSafeParent(target, expected);
  if (process.platform === "win32") return;
  try {
    await syncDirectorySafe(target, { expected });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "fs_security_directory_changed"
    ) {
      throw new Error("runtime_service_directory_unsafe");
    }
    throw new Error("runtime_service_durability_unknown");
  }
  await assertSafeParent(target, expected);
}

async function publishNewFilePortable(
  temporary: string,
  target: string,
): Promise<void> {
  try {
    await link(temporary, target);
    await unlink(temporary);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code !== "EPERM" &&
      code !== "EXDEV" &&
      code !== "ENOTSUP" &&
      code !== "ENOSYS"
    ) {
      throw error;
    }
    const existing = await statIfPresent(target);
    if (existing !== null) {
      throw new Error("runtime_service_file_exists");
    }
    await renameWithRetry(temporary, target);
  }
  if (process.platform === "win32") {
    await ensurePrivateFile(target);
  }
}

async function writeSupportFile(
  target: string,
  content: string,
  parent: string,
  directory: BigIntStats,
): Promise<boolean> {
  const existing = await statIfPresent(target);
  if (existing !== null) {
    const current = await readFile(target, "utf8").catch(() => null);
    if (current === content) {
      if (process.platform === "win32") {
        await ensurePrivateFile(target);
      }
      return false;
    }
  }
  const temporary = `${target}.${randomUUID()}.tmp`;
  await assertSafeParent(parent, directory);
  const handle = await open(temporary, POSIX_CREATE_FLAGS, 0o600);
  try {
    try {
      if (process.platform !== "win32") {
        await handle.chmod(0o600);
      }
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (process.platform === "win32") {
      await ensurePrivateFile(temporary);
    }
    await renameWithRetry(temporary, target);
    if (process.platform === "win32") {
      await ensurePrivateFile(target);
    }
    return existing === null;
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

function decodeXmlEntities(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function parseWscriptLauncherArg(declaredArgs: string): string | null {
  const match = declaredArgs
    .trim()
    .match(/^\/\/B\s+\/\/Nologo\s+"([^"\r\n]+)"$/i);
  return match ? match[1] : null;
}

export async function inspectWindowsTaskRegistration(
  plan: RuntimeServicePlan,
  inspectState?: (
    taskPath: string,
  ) => Promise<{ code: number | null; stdout: string }>,
): Promise<ServiceRegistrationState> {
  if (plan.platform !== "win32" || plan.service_file === null) return "absent";
  const result = await (inspectState ?? inspectWindowsScheduledTask)(
    plan.service_id,
  );
  if (result.code !== 0) return "absent";
  const servicePaths =
    process.platform === "win32" ||
    /^[A-Za-z]:/.test(plan.service_file.path) ||
    plan.service_file.path.includes("\\")
      ? path.win32
      : path.posix;
  const expectedLauncher = servicePaths.join(
    servicePaths.dirname(plan.service_file.path),
    "launch-runtime.vbs",
  );
  const argsMatch = result.stdout.match(/<Arguments>([\s\S]*?)<\/Arguments>/i);
  const commandMatch = result.stdout.match(/<Command>([\s\S]*?)<\/Command>/i);
  const declaredCommand = decodeXmlEntities(
    (commandMatch?.[1] ?? "").trim(),
  ).replace(/^"|"$/g, "");
  const declaredArgs = decodeXmlEntities((argsMatch?.[1] ?? "").trim());
  const commandBase = servicePaths.basename(declaredCommand).toLowerCase();
  const launcherArg = parseWscriptLauncherArg(declaredArgs);
  if (
    (commandBase !== "wscript.exe" && commandBase !== "wscript") ||
    launcherArg === null ||
    !sameFilePath(launcherArg, expectedLauncher, "win32")
  ) {
    return "conflict";
  }
  const settingsMatch = result.stdout.match(
    /<Settings>([\s\S]*?)<\/Settings>/i,
  );
  if (
    settingsMatch &&
    /<Enabled>\s*false\s*<\/Enabled>/i.test(settingsMatch[1])
  ) {
    return "disabled";
  }
  return "managed";
}

async function inspectWindowsScheduledTask(
  taskPath: string,
): Promise<{ code: number | null; stdout: string }> {
  return runServiceProbe(["schtasks", "/Query", "/TN", taskPath, "/XML"]);
}

async function defaultInspectWindowsTaskRunning(
  taskPath: string,
): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$tn = $env:MEMCLOUD_TASK_NAME",
    "$leaf = Split-Path -Path $tn -Leaf",
    "$dir = Split-Path -Path $tn -Parent",
    "if (-not $dir -or $dir -eq '\\') { $tp = '\\' } else { $tp = ($dir.TrimEnd('\\') + '\\') }",
    "$task = Get-ScheduledTask -TaskPath $tp -TaskName $leaf -ErrorAction SilentlyContinue",
    "if ($null -eq $task) { 'Absent' } else { $task.State.ToString() }",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const probe = await new Promise<{ code: number | null; stdout: string }>(
    (resolve) => {
      const child = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-EncodedCommand",
          encoded,
        ],
        {
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
          env: { ...process.env, MEMCLOUD_TASK_NAME: taskPath },
        },
      );
      const chunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.once("error", () => resolve({ code: 1, stdout: "" }));
      child.once("close", (code) =>
        resolve({
          code,
          stdout: decodeWindowsBuffer(Buffer.concat(chunks)),
        }),
      );
    },
  );
  return probe.code === 0 && probe.stdout.trim().toLowerCase() === "running";
}

async function waitForWindowsTaskStopped(
  taskPath: string,
  inspectRunning: (
    taskPath: string,
  ) => Promise<boolean> = defaultInspectWindowsTaskRunning,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const running = await inspectRunning(taskPath).catch(() => false);
    if (!running) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

async function stopWindowsTaskRuntime(
  layout: RuntimeInstallLayout,
  plan: RuntimeServicePlan,
  run: ServiceCommandRunner,
  stopRuntimeFn: typeof stopRuntimeProcess = stopRuntimeProcess,
  inspectRunning?: (taskPath: string) => Promise<boolean>,
): Promise<void> {
  await stopRuntimeFn({
    dataDir: layout.dataDir,
    platform: "win32",
    timeoutMs: 5_000,
  }).catch(() => undefined);
  const inspectTaskRunning =
    inspectRunning ?? defaultInspectWindowsTaskRunning;
  const stillRunning = await inspectTaskRunning(plan.service_id).catch(
    () => false,
  );
  if (!stillRunning) {
    return;
  }
  for (const command of plan.commands.stop) {
    await runAllowedToFail(run, command);
  }
  await waitForWindowsTaskStopped(plan.service_id, inspectTaskRunning);
}

async function runServiceCommand(command: readonly string[]): Promise<void> {
  const [program, ...args] = command;
  if (!program) throw new Error("runtime_service_command_invalid");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(program, args, {
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    });
    child.once("error", () =>
      reject(new Error("runtime_service_command_failed")),
    );
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error("runtime_service_command_failed"));
    });
  });
}
