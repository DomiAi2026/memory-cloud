import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_AUTO_RECALL_TIMEOUT_SECONDS,
  DEFAULT_CLIENT_TIMEOUT_SECONDS,
  readLocalSystemPolicy,
  resolveAutoRecallBudgets,
  resolveCloudClientTimeoutMs,
  resolveCloudRecallTimeoutMs,
  SYSTEM_POLICY_FILENAME,
} from "./system-policy-cache.js";

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "memcloud-policy-cache-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("system-policy-cache", () => {
  it("reads valid origin-bound policy and computes nested auto-recall budgets", () => {
    const dir = makeDir();
    writeFileSync(
      path.join(dir, SYSTEM_POLICY_FILENAME),
      JSON.stringify({
        schema_version: 1,
        origin: "https://cloud.example.cn",
        capture_mode: "async",
        client_timeout_seconds: 45,
        auto_recall_timeout_seconds: 9,
      }),
      { mode: 0o600 },
    );
    const env = {
      ONE_MEMORY_DATA_DIR: dir,
      ONE_MEMORY_CLOUD_BASE_URL: "https://cloud.example.cn/",
    };
    const policy = readLocalSystemPolicy(env);
    expect(policy.capture_mode).toBe("async");
    expect(policy.client_timeout_seconds).toBe(45);
    expect(policy.auto_recall_timeout_seconds).toBe(9);
    expect(resolveAutoRecallBudgets(env, true)).toEqual({
      lookupTimeoutMs: 9000,
      raceTimeoutMs: 9500,
      processBudgetMs: 11500,
    });
    expect(resolveCloudClientTimeoutMs(env)).toBe(45000);
    // Global MEMCLOUD_CLIENT_TIMEOUT_MS must not override hook auto-recall timeout.
    expect(
      resolveCloudRecallTimeoutMs(
        { ...env, MEMCLOUD_CLIENT_TIMEOUT_MS: "60000" },
        "hook",
      ),
    ).toBe(9000);
    expect(
      resolveCloudRecallTimeoutMs(
        { ...env, MEMCLOUD_CLIENT_TIMEOUT_MS: "60000" },
        "cli",
      ),
    ).toBe(60000);
  });

  it("falls back to defaults on missing, corrupt, oversized, symlink, wrong-origin, or isolated env", () => {
    const dir = makeDir();
    const env = {
      ONE_MEMORY_DATA_DIR: dir,
      ONE_MEMORY_CLOUD_BASE_URL: "https://cloud.example.cn",
    };

    // Missing
    expect(readLocalSystemPolicy(env).auto_recall_timeout_seconds).toBe(
      DEFAULT_AUTO_RECALL_TIMEOUT_SECONDS,
    );

    // Corrupt JSON
    const policyPath = path.join(dir, SYSTEM_POLICY_FILENAME);
    writeFileSync(policyPath, "{broken");
    expect(readLocalSystemPolicy(env).client_timeout_seconds).toBe(
      DEFAULT_CLIENT_TIMEOUT_SECONDS,
    );

    // Wrong origin
    writeFileSync(
      policyPath,
      JSON.stringify({
        schema_version: 1,
        origin: "https://other.example.cn",
        auto_recall_timeout_seconds: 12,
      }),
    );
    expect(readLocalSystemPolicy(env).auto_recall_timeout_seconds).toBe(
      DEFAULT_AUTO_RECALL_TIMEOUT_SECONDS,
    );

    // Symlink rejected
    const targetDir = makeDir();
    const realFile = path.join(targetDir, "real.json");
    writeFileSync(
      realFile,
      JSON.stringify({
        schema_version: 1,
        origin: "https://cloud.example.cn",
        auto_recall_timeout_seconds: 12,
      }),
    );
    rmSync(policyPath);
    symlinkSync(realFile, policyPath);
    expect(readLocalSystemPolicy(env).auto_recall_timeout_seconds).toBe(
      DEFAULT_AUTO_RECALL_TIMEOUT_SECONDS,
    );

    // Oversized rejected
    rmSync(policyPath);
    writeFileSync(policyPath, JSON.stringify({ pad: "x".repeat(70_000) }));
    expect(readLocalSystemPolicy(env).auto_recall_timeout_seconds).toBe(
      DEFAULT_AUTO_RECALL_TIMEOUT_SECONDS,
    );

    // Test isolation skips reading cache
    writeFileSync(
      policyPath,
      JSON.stringify({
        schema_version: 1,
        origin: "https://cloud.example.cn",
        auto_recall_timeout_seconds: 14,
      }),
    );
    expect(
      readLocalSystemPolicy({ ...env, ONE_MEMORY_TEST_ISOLATED: "1" })
        .auto_recall_timeout_seconds,
    ).toBe(DEFAULT_AUTO_RECALL_TIMEOUT_SECONDS);
    expect(
      readLocalSystemPolicy({
        ONE_MEMORY_CLOUD_BASE_URL: "https://cloud.example.cn",
      }).auto_recall_timeout_seconds,
    ).toBe(DEFAULT_AUTO_RECALL_TIMEOUT_SECONDS);
  });

  it("clamps explicit env overrides safely and keeps local broker auto-recall fast", () => {
    expect(
      resolveCloudClientTimeoutMs({ MEMCLOUD_TIMEOUT_MS: "9999999999" }),
    ).toBe(300_000);
    expect(resolveCloudClientTimeoutMs({ MEMCLOUD_TIMEOUT_MS: "10" })).toBe(
      500,
    );
    expect(
      resolveAutoRecallBudgets({ MEMCLOUD_TIMEOUT_MS: "999999" }, true),
    ).toEqual({
      lookupTimeoutMs: 15_000,
      raceTimeoutMs: 15_500,
      processBudgetMs: 17_500,
    });
    // Non-pure-digit overrides are ignored and fall back to default.
    expect(
      resolveCloudClientTimeoutMs({ MEMCLOUD_TIMEOUT_MS: "10abc" }),
    ).toBe(30_000);
    // Explicit undefined clears ONE_MEMORY_CLOUD_BASE_URL so MEMCLOUD_CLOUD_URL is respected.
    expect(
      resolveAutoRecallBudgets(
        {
          ONE_MEMORY_DATA_DIR: (() => {
            const d = makeDir();
            writeFileSync(
              path.join(d, SYSTEM_POLICY_FILENAME),
              JSON.stringify({
                schema_version: 1,
                origin: "https://cloud.example.cn",
                auto_recall_timeout_seconds: 11,
              }),
            );
            return d;
          })(),
          ONE_MEMORY_CLOUD_BASE_URL: undefined,
          MEMCLOUD_CLOUD_URL: "https://cloud.example.cn",
        },
        true,
      ).lookupTimeoutMs,
    ).toBe(11_000);
    // Missing expectedOrigin must NOT accept arbitrary cached origin.
    const noOriginDir = makeDir();
    writeFileSync(
      path.join(noOriginDir, SYSTEM_POLICY_FILENAME),
      JSON.stringify({
        schema_version: 1,
        origin: "https://other.example.cn",
        auto_recall_timeout_seconds: 14,
      }),
    );
    expect(
      readLocalSystemPolicy({ ONE_MEMORY_DATA_DIR: noOriginDir })
        .auto_recall_timeout_seconds,
    ).toBe(DEFAULT_AUTO_RECALL_TIMEOUT_SECONDS);
    expect(resolveAutoRecallBudgets({}, false)).toEqual({
      lookupTimeoutMs: 3_000,
      raceTimeoutMs: 3_200,
      processBudgetMs: 3_500,
    });
  });

  it("clamps out-of-range numeric policy fields on read", () => {
    const dir = makeDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, SYSTEM_POLICY_FILENAME),
      JSON.stringify({
        schema_version: 1,
        origin: "https://cloud.example.cn",
        capture_mode: "bogus",
        client_timeout_seconds: 1,
        auto_recall_timeout_seconds: 99,
      }),
    );
    const policy = readLocalSystemPolicy({
      ONE_MEMORY_DATA_DIR: dir,
      ONE_MEMORY_CLOUD_BASE_URL: "https://cloud.example.cn",
    });
    expect(policy.capture_mode).toBe("sync");
    expect(policy.client_timeout_seconds).toBe(5);
    expect(policy.auto_recall_timeout_seconds).toBe(15);
  });
});
