import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { assertPrivateNode } from "./fs-security.js";
import {
  decodeWindowsBuffer,
  encodeServiceFileBytes,
  inspectWindowsTaskRegistration,
} from "./service-install.js";
import {
  planUserService,
  RUNTIME_SERVICE_ID,
  type RuntimeInstallLayout,
} from "./service-plan.js";

export type BackgroundRegistration =
  | "absent"
  | "registered"
  | "requires_approval"
  | "disabled_by_system"
  | "conflict"
  | "unknown";
export type LegacyBackgroundRegistration =
  | "not_registered"
  | "enabled"
  | "requires_approval"
  | "disabled_by_system"
  | "unknown";

export interface BackgroundRegistrationStatus {
  serviceId: string;
  file: "absent" | "managed" | "conflict" | "unknown";
  registration: BackgroundRegistration;
  runtime: "not_checked";
  reason: string | null;
}

/** Read-only declaration/registration projection; never installs or starts.
 * OS observation must come from the trusted control layer, not renderer input.
 * A managed declaration is not proof of OS registration, Core/Broker health or consent.
 */
export async function inspectBackgroundRegistration(
  layout: RuntimeInstallLayout,
  options: {
    uid?: number;
    localAppData?: string;
    userId?: string;
    legacy?: LegacyBackgroundRegistration;
    observe?: (serviceId: string) => Promise<BackgroundRegistration>;
    inspectWindowsState?: (
      taskPath: string,
    ) => Promise<{ code: number | null; stdout: string }>;
  } = {},
): Promise<BackgroundRegistrationStatus> {
  const base: BackgroundRegistrationStatus = {
    serviceId: RUNTIME_SERVICE_ID,
    file: "unknown",
    registration: "unknown",
    runtime: "not_checked",
    reason: null,
  };
  if (layout.platform !== "darwin" && layout.platform !== "win32") {
    return { ...base, reason: "background_platform_unverified" };
  }
  const plan = planUserService(layout, {
    uid: options.uid,
    localAppData: options.localAppData,
    userId: options.userId,
  });
  if (!plan.service_file || plan.status !== "ready") {
    return { ...base, reason: plan.blocked_reason };
  }
  // The label/task is derived from the install root, so observe the one this
  // plan actually declares rather than the canonical daily label.
  const serviceId = plan.service_id;
  const before = await declarationStamp(plan.service_file.path);
  const file = await inspectDeclaration(
    plan.service_file.path,
    plan.service_file.content,
    layout.platform,
  );
  if (file === "conflict")
    return {
      ...base,
      serviceId,
      file,
      registration: "conflict",
      reason: "service_declaration_conflict",
    };
  if (file === "unknown")
    return {
      ...base,
      serviceId,
      file,
      reason: "service_declaration_unavailable",
    };
  if (layout.platform === "darwin") {
    if (options.legacy === undefined || options.legacy === "unknown") {
      return { ...base, file, reason: "legacy_registration_unknown" };
    }
    if (options.legacy !== "not_registered") {
      return {
        ...base,
        file,
        registration: "conflict",
        reason: "legacy_registration_conflict",
      };
    }
  } else if (
    options.legacy !== undefined &&
    options.legacy !== "not_registered"
  ) {
    return {
      ...base,
      serviceId,
      file,
      registration: options.legacy === "unknown" ? "unknown" : "conflict",
      reason:
        options.legacy === "unknown"
          ? "legacy_registration_unknown"
          : "legacy_registration_conflict",
    };
  }
  const observer =
    options.observe ??
    (layout.platform === "win32" &&
    (process.platform === "win32" || options.inspectWindowsState !== undefined)
      ? async () => {
          const state = await inspectWindowsTaskRegistration(
            plan,
            options.inspectWindowsState,
          );
          if (state === "managed") return "registered" as const;
          if (state === "disabled") return "disabled_by_system" as const;
          if (state === "conflict") return "conflict" as const;
          return "absent" as const;
        }
      : undefined);
  if (!observer)
    return {
      ...base,
      serviceId,
      file,
      reason: "system_registration_not_checked",
    };
  try {
    const registration = await observer(serviceId);
    const after = await declarationStamp(plan.service_file.path);
    if (before === undefined || after === undefined || before !== after) {
      return {
        ...base,
        serviceId,
        file: "unknown",
        reason: "service_declaration_changed",
      };
    }
    if (
      ![
        "absent",
        "registered",
        "requires_approval",
        "disabled_by_system",
        "conflict",
        "unknown",
      ].includes(registration)
    ) {
      return {
        ...base,
        serviceId,
        file,
        reason: "system_registration_unavailable",
      };
    }
    if (
      file === "absent" &&
      registration !== "absent" &&
      registration !== "unknown"
    ) {
      return {
        ...base,
        serviceId,
        file,
        registration: "conflict",
        reason: "system_registration_without_declaration",
      };
    }
    return { ...base, serviceId, file, registration };
  } catch {
    return {
      ...base,
      serviceId,
      file,
      reason: "system_registration_unavailable",
    };
  }
}

async function inspectDeclaration(
  target: string,
  expected: string,
  platform: RuntimeInstallLayout["platform"],
): Promise<BackgroundRegistrationStatus["file"]> {
  try {
    const metadata = await lstat(target, { bigint: true });
    const parent = await lstat(path.dirname(target), { bigint: true });
    const uid = process.getuid?.();
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.nlink !== 1n ||
      metadata.size > 65536n ||
      !parent.isDirectory() ||
      parent.isSymbolicLink()
    ) {
      return "conflict";
    }
    if (platform === "win32") {
      try {
        await assertPrivateNode(path.dirname(target), {
          platform,
          expectedType: "directory",
          verifyWindowsAcl: process.platform === "win32",
        });
        await assertPrivateNode(target, {
          platform,
          expectedType: "file",
          verifyWindowsAcl: process.platform === "win32",
        });
      } catch {
        return "conflict";
      }
    } else if (
      (Number(metadata.mode) & 0o077) !== 0 ||
      (uid !== undefined && Number(metadata.uid) !== uid) ||
      (Number(parent.mode) & 0o022) !== 0 ||
      (uid !== undefined && Number(parent.uid) !== uid)
    ) {
      return "conflict";
    }
    const handle = await open(
      target,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    try {
      const opened = await handle.stat({ bigint: true });
      if (
        !opened.isFile() ||
        opened.nlink !== 1n ||
        opened.mode !== metadata.mode ||
        opened.uid !== metadata.uid ||
        opened.ino !== metadata.ino ||
        opened.dev !== metadata.dev
      )
        return "unknown";
      const buffer = Buffer.alloc(65537);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(
          buffer,
          total,
          buffer.length - total,
          total,
        );
        if (!bytesRead) break;
        total += bytesRead;
      }
      if (BigInt(total) !== metadata.size || total > 65536) return "unknown";
      const rawSlice = buffer.subarray(0, total);
      const expectedBytes = encodeServiceFileBytes(expected, platform);
      const text =
        platform === "win32"
          ? decodeWindowsBuffer(rawSlice)
          : new TextDecoder("utf-8", { fatal: true }).decode(rawSlice);
      const current = await lstat(target, { bigint: true });
      if (
        current.ino !== metadata.ino ||
        current.dev !== metadata.dev ||
        current.size !== metadata.size ||
        current.mtimeNs !== metadata.mtimeNs ||
        current.ctimeNs !== metadata.ctimeNs ||
        current.mode !== metadata.mode ||
        current.uid !== metadata.uid ||
        current.nlink !== 1n
      )
        return "unknown";
      if (rawSlice.equals(expectedBytes)) return "managed";
      return text === expected && platform !== "win32" ? "managed" : "conflict";
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "absent";
    if (code === "ELOOP" || code === "ENOTDIR") return "conflict";
    return "unknown";
  }
}

async function declarationStamp(
  target: string,
): Promise<string | null | undefined> {
  try {
    const info = await lstat(target, { bigint: true });
    return JSON.stringify([
      info.dev.toString(),
      info.ino.toString(),
      info.mode.toString(),
      info.uid.toString(),
      info.nlink.toString(),
      info.size.toString(),
      info.mtimeNs.toString(),
      info.ctimeNs.toString(),
    ]);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? null
      : undefined;
  }
}
