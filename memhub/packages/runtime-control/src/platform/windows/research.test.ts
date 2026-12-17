import { describe, expect, it } from "vitest";
import {
  createWindowsSupportAssessment,
  WINDOWS_RESEARCH_STATE,
} from "./research.js";

describe("Windows platform assessment", () => {
  it("reports win32-x64 capabilities as implemented and keeps arm64 deferred", () => {
    expect(WINDOWS_RESEARCH_STATE.minimum_release_gate).toMatchObject({
      os: "Windows 11",
      arch: "x64",
      status: "implemented",
      blocked_reason: null,
    });
    expect(WINDOWS_RESEARCH_STATE.explicit_matrix).toMatchObject({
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
    });
  });

  it("never permits the POSIX owner-only fallback on Windows", () => {
    const assessment = createWindowsSupportAssessment();
    expect(assessment.canUsePosixOwnerOnlyFallback("win32")).toBe(false);
    expect(assessment.canUsePosixOwnerOnlyFallback("darwin")).toBe(true);
    expect(assessment.canUsePosixOwnerOnlyFallback("linux")).toBe(true);
  });

  it("treats win32-x64 as supported release target and defers arm64", () => {
    const assessment = createWindowsSupportAssessment();
    expect(assessment.isSupportedReleaseTarget("win32", "x64")).toBe(true);
    expect(assessment.blockedReason("win32", "x64")).toBeNull();
    expect(assessment.isSupportedReleaseTarget("win32", "arm64")).toBe(false);
    expect(assessment.blockedReason("win32", "arm64")).toBe(
      "windows_arm64_deferred",
    );
    expect(assessment.blockedReason("darwin", "x64")).toBeNull();
  });

  it("normalizes Windows paths for reparse-point containment checks", () => {
    const assessment = createWindowsSupportAssessment();
    expect(
      assessment.reparseLikePath("C:\\Programs\\中文 One Memory\\runtime"),
    ).toBe("C:\\Programs\\中文 One Memory\\runtime");
    expect(assessment.reparseLikePath("relative\\path")).toBeNull();
    expect(assessment.containsReparseMarker("C:\\One Memory\\runtime")).toBe(
      true,
    );
    expect(assessment.containsReparseMarker("")).toBe(false);
  });
});
