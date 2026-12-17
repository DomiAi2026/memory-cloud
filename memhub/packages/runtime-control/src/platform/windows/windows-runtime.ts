import {
  planUserService,
  type RuntimeInstallLayout,
  type RuntimeServicePlan,
  runtimeInstallLayout,
} from "../../service-plan.js";

export type WindowsCapabilityStatus = "available" | "unavailable" | "unknown";

export interface WindowsHostCapabilities {
  /** Windows PowerShell 5.1 is present on every supported desktop release. */
  windowsPowerShell: boolean;
  /** The process can read and write the current user's SID-secured data root. */
  currentUserDataRoot: boolean;
}

export interface WindowsRuntimeControlPlan {
  schema_version: 1;
  platform: "win32";
  capabilities: {
    windows_power_shell: WindowsCapabilityStatus;
    current_user_data_root: WindowsCapabilityStatus;
  };
  blocked_reason: string | null;
  current_user_service: RuntimeServicePlan;
}

export function planWindowsRuntimeControl(input: {
  home: string;
  installRoot: string;
  dataDir?: string;
  localAppData?: string;
  host: WindowsHostCapabilities;
}): WindowsRuntimeControlPlan {
  const layout = runtimeInstallLayout({
    platform: "win32",
    home: input.home,
    installRoot: input.installRoot,
    dataDir: input.dataDir,
    localAppData: input.localAppData,
  });
  const runtime = planWindowsRuntime(layout, input.localAppData);
  const capabilities = {
    windows_power_shell: input.host.windowsPowerShell
      ? ("available" as const)
      : ("unavailable" as const),
    current_user_data_root: input.host.currentUserDataRoot
      ? ("available" as const)
      : ("unavailable" as const),
  };
  const blockedReason = !input.host.currentUserDataRoot
    ? "windows_current_user_data_root_unavailable"
    : runtime.blocked_reason;
  return {
    schema_version: 1,
    platform: "win32",
    capabilities,
    blocked_reason: blockedReason,
    current_user_service: runtime,
  };
}

export function planWindowsRuntime(
  layout: RuntimeInstallLayout,
  localAppData?: string,
): RuntimeServicePlan {
  if (layout.platform !== "win32")
    throw new Error("windows_plan_platform_mismatch");
  return planUserService(layout, { localAppData });
}

export type { RuntimeInstallLayout };
