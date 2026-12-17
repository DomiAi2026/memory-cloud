import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  planWindowsRuntime,
  planWindowsRuntimeControl,
} from "./windows-runtime.js";

function layout(home: string) {
  return {
    platform: "win32" as const,
    home,
    installRoot: "C:\\Users\\Example\\AppData\\Local\\One Memory\\current",
    dataDir: "C:\\Users\\Example\\.one-memory",
    nodeCommand:
      "C:\\Users\\Example\\AppData\\Local\\One Memory\\current\\bin\\node.exe",
    runtimeEntry:
      "C:\\Users\\Example\\AppData\\Local\\One Memory\\current\\runtime\\runtime.cjs",
    coreCommand:
      "C:\\Users\\Example\\AppData\\Local\\One Memory\\current\\core\\one-memory.exe",
    mcpEntryPath:
      "C:\\Users\\Example\\AppData\\Local\\One Memory\\current\\host-bridge\\mcp.cjs",
    recallCliPath:
      "C:\\Users\\Example\\AppData\\Local\\One Memory\\current\\host-bridge\\recall-cli.cjs",
    syncHookAssetsDirectory:
      "C:\\Users\\Example\\AppData\\Local\\One Memory\\current\\host-bridge\\sync-hook",
  };
}

describe("Windows runtime control matrix", () => {
  it("publishes a ready per-user Task Scheduler plan for Windows", () => {
    const plan = planWindowsRuntime(layout("C:\\Users\\Example"));
    expect(plan).toMatchObject({
      status: "ready",
      blocked_reason: null,
      service_id: "\\MemoryCloud\\Runtime",
      core_port: 8765,
    });
    expect(plan.service_file?.path).toBe(
      "C:\\Users\\Example\\AppData\\Local\\One Memory\\service\\memcloud.task.xml",
    );
    expect(plan.service_file?.content).toContain(
      "<LogonType>InteractiveToken</LogonType>",
    );
    expect(plan.service_file?.content).toContain(
      "<RunLevel>LeastPrivilege</RunLevel>",
    );
    expect(plan.service_file?.content).toContain(
      "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    );
    expect(plan.commands.install[0]).toEqual([
      "schtasks",
      "/Create",
      "/TN",
      "\\MemoryCloud\\Runtime",
      "/XML",
      "C:\\Users\\Example\\AppData\\Local\\One Memory\\service\\memcloud.task.xml",
      "/F",
    ]);
  });

  it("reports ready when Windows host capabilities are available", () => {
    const plan = planWindowsRuntimeControl({
      home: "C:\\Users\\Example",
      installRoot: "C:\\Users\\Example\\AppData\\Local\\One Memory\\current",
      host: { windowsPowerShell: true, currentUserDataRoot: true },
    });
    expect(plan.platform).toBe("win32");
    expect(plan.capabilities).toEqual({
      windows_power_shell: "available",
      current_user_data_root: "available",
    });
    expect(plan.blocked_reason).toBeNull();
  });

  it("builds an isolated Windows Task Scheduler layout with spaced and Unicode paths", () => {
    const plan = planWindowsRuntimeControl({
      home: "C:\\Users\\张三",
      installRoot:
        "C:\\Users\\张三\\AppData\\Local\\One Memory With Spaces\\current",
      host: { windowsPowerShell: false, currentUserDataRoot: false },
    });
    expect(plan.current_user_service.service_id).toMatch(
      /^\\MemoryCloud\\Runtime-[0-9a-f]{16}$/,
    );
    expect(plan.capabilities.current_user_data_root).toBe("unavailable");
    expect(plan.blocked_reason).toBe(
      "windows_current_user_data_root_unavailable",
    );
  });
});
