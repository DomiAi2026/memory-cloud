/**
 * Tests for resolveCloudBaseUrl — the cloud-URL resolution logic added to
 * runtime-cli.ts.
 *
 * Priority order:
 *   1. MEMCLOUD_CLOUD_URL
 *   2. MEMHUB_CLOUD_URL  (legacy)
 *   3. ONE_MEMORY_DATA_DIR/cloud-config.json  (persisted by `memcloud login`)
 */

import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCloudBaseUrl } from "./runtime-cli.js";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "om-runtime-cli-cloud-"));
  temps.push(dir);
  return dir;
}

/** Write a minimal cloud-config.json into the given data dir. */
function writeCloudConfig(dir: string, baseUrl: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "cloud-config.json"),
    JSON.stringify({ schema_version: 1, base_url: baseUrl }, null, 2),
    { encoding: "utf8", mode: 0o600 },
  );
}

describe("resolveCloudBaseUrl", () => {
  it("returns undefined when no env var and no config file", () => {
    const dir = tempDir();
    expect(resolveCloudBaseUrl({ ONE_MEMORY_DATA_DIR: dir })).toBeUndefined();
  });

  it("returns the MEMCLOUD_CLOUD_URL value", () => {
    const dir = tempDir();
    const result = resolveCloudBaseUrl({
      MEMCLOUD_CLOUD_URL: "https://memory.example.cn",
      ONE_MEMORY_DATA_DIR: dir,
    });
    expect(result).toBe("https://memory.example.cn");
  });

  it("falls back to MEMHUB_CLOUD_URL when MEMCLOUD_CLOUD_URL is absent", () => {
    const dir = tempDir();
    const result = resolveCloudBaseUrl({
      MEMHUB_CLOUD_URL: "https://legacy.example.cn",
      ONE_MEMORY_DATA_DIR: dir,
    });
    expect(result).toBe("https://legacy.example.cn");
  });

  it("MEMCLOUD_CLOUD_URL takes precedence over MEMHUB_CLOUD_URL", () => {
    const dir = tempDir();
    const result = resolveCloudBaseUrl({
      MEMCLOUD_CLOUD_URL: "https://primary.example.cn",
      MEMHUB_CLOUD_URL: "https://legacy.example.cn",
      ONE_MEMORY_DATA_DIR: dir,
    });
    expect(result).toBe("https://primary.example.cn");
  });

  it("falls back to cloud-config.json when both env vars are absent", () => {
    const dir = tempDir();
    writeCloudConfig(dir, "https://persisted.example.cn");
    const result = resolveCloudBaseUrl({ ONE_MEMORY_DATA_DIR: dir });
    expect(result).toBe("https://persisted.example.cn");
  });

  it("env var takes precedence over cloud-config.json", () => {
    const dir = tempDir();
    writeCloudConfig(dir, "https://persisted.example.cn");
    const result = resolveCloudBaseUrl({
      MEMCLOUD_CLOUD_URL: "https://env.example.cn",
      ONE_MEMORY_DATA_DIR: dir,
    });
    expect(result).toBe("https://env.example.cn");
  });

  it("strips trailing slash from env var value", () => {
    const dir = tempDir();
    const result = resolveCloudBaseUrl({
      MEMCLOUD_CLOUD_URL: "https://memory.example.cn/",
      ONE_MEMORY_DATA_DIR: dir,
    });
    expect(result).toBe("https://memory.example.cn");
  });

  it("strips trailing slash from persisted config value", () => {
    const dir = tempDir();
    // Write with trailing slash; resolver should strip it.
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "cloud-config.json"),
      JSON.stringify({ schema_version: 1, base_url: "https://persisted.example.cn/" }),
      { encoding: "utf8", mode: 0o600 },
    );
    const result = resolveCloudBaseUrl({ ONE_MEMORY_DATA_DIR: dir });
    expect(result).toBe("https://persisted.example.cn");
  });

  it("returns undefined when MEMCLOUD_CLOUD_URL is empty string", () => {
    const dir = tempDir();
    const result = resolveCloudBaseUrl({
      MEMCLOUD_CLOUD_URL: "",
      ONE_MEMORY_DATA_DIR: dir,
    });
    expect(result).toBeUndefined();
  });

  it("returns undefined when MEMCLOUD_CLOUD_URL is whitespace only", () => {
    const dir = tempDir();
    const result = resolveCloudBaseUrl({
      MEMCLOUD_CLOUD_URL: "   ",
      ONE_MEMORY_DATA_DIR: dir,
    });
    expect(result).toBeUndefined();
  });

  it("reads updated cloud-config.json dynamically from an explicit dataDir argument", () => {
    const dir = tempDir();
    expect(resolveCloudBaseUrl({}, dir)).toBeUndefined();
    writeCloudConfig(dir, "http://127.0.0.1:5180/");
    expect(resolveCloudBaseUrl({}, dir)).toBe("http://127.0.0.1:5180");
    writeCloudConfig(dir, "https://cloud.updated.example/");
    expect(resolveCloudBaseUrl({}, dir)).toBe("https://cloud.updated.example");
  });
});
