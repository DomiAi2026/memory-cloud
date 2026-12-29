import { lstat, mkdtemp, rm, symlink, writeFile, chmod } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  autoUpdateStatePath,
  clampNextCheckAt,
  clearSkippedBadVersion,
  defaultAutoUpdateState,
  MAX_NEXT_CHECK_AHEAD_MS,
  previousHealthyPath,
  readAutoUpdateState,
  readPreviousHealthy,
  sanitizeErrorCode,
  updateAutoUpdateState,
  writeAutoUpdateState,
  writePreviousHealthy,
} from "./auto-update-state.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "memcloud-state-test-"));
  await chmod(dir, 0o700);
  roots.push(dir);
  return dir;
}

describe("auto-update-state", () => {
  it("returns default state when file is missing", async () => {
    const dataDir = await makeTempDir();
    expect(await readAutoUpdateState(dataDir)).toEqual(defaultAutoUpdateState());
  });

  it("writes and reads state with 0o600 permissions and clamps next_check_at <= 24h", async () => {
    const dataDir = await makeTempDir();
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const farFuture = "2027-01-01T00:00:00.000Z";

    const written = await writeAutoUpdateState(
      dataDir,
      {
        schema_version: 1,
        enabled: false,
        last_checked_at: "2026-12-01T11:55:00.000Z",
        last_result: "rolled_back",
        available_version: "0.21.0",
        available_build_number: 0,
        last_error_code: "token=/Users/alice/secret",
        skipped_bad_version: {
          version: "0.21.0",
          build_number: 0,
          error_code: "startup_timeout",
          recorded_at: "2026-12-01T11:56:00.000Z",
        },
        failure_streak: 3,
        next_check_at: farFuture,
      },
      nowMs,
    );

    const expectedCeiling = new Date(nowMs + MAX_NEXT_CHECK_AHEAD_MS).toISOString();
    expect(written.next_check_at).toBe(expectedCeiling);
    expect(written.last_error_code).toBe("unknown_error");
    expect(written.available_build_number).toBe(0);
    expect(written.skipped_bad_version?.build_number).toBe(0);

    if (process.platform !== "win32") {
      const info = await lstat(autoUpdateStatePath(dataDir));
      expect(info.mode & 0o777).toBe(0o600);
    }

    const reloaded = await readAutoUpdateState(dataDir, nowMs);
    expect(reloaded).toEqual(written);

    const cleared = await clearSkippedBadVersion(dataDir, nowMs);
    expect(cleared.skipped_bad_version).toBeNull();
    expect(cleared.last_error_code).toBeNull();
    expect(cleared.failure_streak).toBe(0);
    expect(cleared.enabled).toBe(false);
  });

  it("refuses symlinked or world-readable state files", async () => {
    const dataDir = await makeTempDir();
    const realFile = path.join(dataDir, "elsewhere.json");
    await writeFile(realFile, JSON.stringify(defaultAutoUpdateState()), { mode: 0o600 });
    await symlink(realFile, autoUpdateStatePath(dataDir));
    await expect(readAutoUpdateState(dataDir)).rejects.toThrow("auto_update_state_unsafe");

    await rm(autoUpdateStatePath(dataDir), { force: true });
    if (process.platform !== "win32") {
      await writeFile(autoUpdateStatePath(dataDir), JSON.stringify(defaultAutoUpdateState()), {
        mode: 0o644,
      });
      await expect(readAutoUpdateState(dataDir)).rejects.toThrow("auto_update_state_unsafe");
    }
  });

  it("clamps corrupted future next_check_at on read as well as write", async () => {
    const dataDir = await makeTempDir();
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    expect(clampNextCheckAt("2030-01-01T00:00:00.000Z", nowMs)).toBe(
      new Date(nowMs + MAX_NEXT_CHECK_AHEAD_MS).toISOString(),
    );
    expect(clampNextCheckAt("not-a-date", nowMs)).toBeNull();
    await updateAutoUpdateState(
      dataDir,
      (cur) => ({ ...cur, next_check_at: "2026-12-01T18:00:00.000Z" }),
      nowMs,
    );
    const earlier = Date.parse("2026-11-29T12:00:00.000Z");
    const clamped = await readAutoUpdateState(dataDir, earlier);
    expect(clamped.next_check_at).toBe(
      new Date(earlier + MAX_NEXT_CHECK_AHEAD_MS).toISOString(),
    );
  });

  it("sanitizes error codes strictly", () => {
    expect(sanitizeErrorCode("release_http_status_429")).toBe("release_http_status_429");
    expect(sanitizeErrorCode("ENOENT /Users/alice/.memcloud/token")).toBe("unknown_error");
    expect(sanitizeErrorCode(new Error("C:\\Users\\bob\\secret"))).toBe("unknown_error");
    expect(sanitizeErrorCode(new Error("policy_unreachable"))).toBe("policy_unreachable");
    expect(sanitizeErrorCode("a".repeat(65), "fallback_code")).toBe("fallback_code");
  });

  it("validates previous-healthy.json and rejects traversal names", async () => {
    const installRoot = await makeTempDir();
    await expect(
      writePreviousHealthy(installRoot, {
        schema_version: 1,
        version_dir_name: "../escape",
        version: "0.20.2",
        build_number: 71,
        recorded_at: "2026-12-01T12:00:00.000Z",
      }),
    ).rejects.toThrow("previous_healthy_invalid");

    await expect(
      writePreviousHealthy(installRoot, {
        schema_version: 1,
        version_dir_name: "a/b",
        version: "0.20.2",
        build_number: 71,
        recorded_at: "2026-12-01T12:00:00.000Z",
      }),
    ).rejects.toThrow("previous_healthy_invalid");

    const saved = await writePreviousHealthy(installRoot, {
      schema_version: 1,
      version_dir_name: "0.20.2-b0-darwin-arm64",
      version: "0.20.2",
      build_number: 0,
      recorded_at: "2026-12-01T12:00:00.000Z",
    });
    expect(saved.build_number).toBe(0);
    expect(await readPreviousHealthy(installRoot)).toEqual(saved);
    if (process.platform !== "win32") {
      const info = await lstat(previousHealthyPath(installRoot));
      expect(info.mode & 0o777).toBe(0o600);
    }
  });
});
