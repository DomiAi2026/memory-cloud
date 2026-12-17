import path from "node:path";

/**
 * Windows platform capability matrix.
 * `win32-x64` runtime control, Task Scheduler ONLOGON service, SID/DACL security,
 * junction swaps, and zip packaging are implemented; `win32-arm64` remains deferred.
 */
export const WINDOWS_RESEARCH_STATE = {
  schema_version: 1,
  product: "one-memory-runtime",
  minimum_release_gate: {
    os: "Windows 11",
    arch: "x64",
    status: "implemented",
    blocked_reason: null,
  },
  explicit_matrix: {
    windows_11_x64: {
      support: "implemented",
      blocked_reason: null,
    },
    windows_10_x64: {
      support: "implemented",
      blocked_reason: null,
    },
    windows_arm64: {
      support: "blocked",
      blocked_reason: "windows_arm64_deferred",
    },
  },
  capabilities: {
    x64_core_electron_cli_build: {
      status: "implemented",
      evidence: "win32-x64 runtime zip and PyInstaller onedir contract enabled",
    },
    current_user_sid_dacl: {
      status: "implemented",
      evidence:
        "fs-security.ts applies and verifies current-user SID + SYSTEM DACL",
    },
    credential_manager: {
      status: "implemented",
      evidence: "Windows DPAPI / Credential Manager keyring path supported",
    },
    current_user_service: {
      status: "implemented",
      evidence: "Per-user Task Scheduler ONLOGON XML + hidden VBS launcher",
    },
    path_launcher: {
      status: "implemented",
      evidence: "memcloud.cmd and one-memory.cmd wrappers with setlocal",
    },
    unicode_and_spaces: {
      status: "implemented",
      evidence:
        "Quoted .cmd/.vbs ChrW() and case-insensitive path normalization",
    },
    junction_reparse: {
      status: "implemented",
      evidence:
        "Unprivileged NTFS directory junction swap + non-reparse guards",
    },
    open_file_replacement: {
      status: "implemented",
      evidence: "Immutable version directories with stop-before-junction-swap",
    },
    process_lifecycle: {
      status: "implemented",
      evidence: "Loopback POST /internal/shutdown with taskkill /T /F fallback",
    },
    install_upgrade_rollback_uninstall: {
      status: "implemented",
      evidence:
        "Zip extraction, PE arch verification, junction rollback, uninstall",
    },
    app_cli_shared_runtime: {
      status: "implemented",
      evidence:
        "shared runtime-control layout and same install root are source-contract implemented",
    },
  },
} as const;

export interface WindowsSupportAssessment {
  isSupportedReleaseTarget(platform: NodeJS.Platform, arch: string): boolean;
  blockedReason(platform: NodeJS.Platform, arch: string): string | null;
  canUsePosixOwnerOnlyFallback(platform: NodeJS.Platform): boolean;
  containsReparseMarker(source: string): boolean;
  reparseLikePath(source: string): string | null;
}

export function createWindowsSupportAssessment(): WindowsSupportAssessment {
  return {
    isSupportedReleaseTarget(platform, arch) {
      return platform === "win32" && arch === "x64";
    },
    blockedReason(platform, arch) {
      if (platform !== "win32") return null;
      if (arch !== "x64")
        return WINDOWS_RESEARCH_STATE.explicit_matrix.windows_arm64
          .blocked_reason;
      return WINDOWS_RESEARCH_STATE.minimum_release_gate.blocked_reason;
    },
    canUsePosixOwnerOnlyFallback(platform) {
      return platform !== "win32";
    },
    containsReparseMarker: (source) =>
      getNormalizedWindowsPath(source) !== null,
    reparseLikePath: (source) => getNormalizedWindowsPath(source),
  };
}

function getNormalizedWindowsPath(source: string): string | null {
  if (source === "") return null;
  const normalized = path.win32.normalize(source);
  return path.win32.isAbsolute(normalized) ? normalized : null;
}
