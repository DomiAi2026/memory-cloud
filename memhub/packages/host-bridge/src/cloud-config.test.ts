import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  cloudConfigPath,
  readCloudConfig,
  writeCloudConfig,
} from "./cloud-config.js";

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "om-cloud-config-"));
  temps.push(dir);
  return dir;
}

describe("readCloudConfig", () => {
  it("returns null when the file does not exist", () => {
    const dir = tempDir();
    expect(readCloudConfig({ ONE_MEMORY_DATA_DIR: dir })).toBeNull();
  });

  it("returns null when the file is not valid JSON", () => {
    const dir = tempDir();
    writeCloudConfig("https://memory.example.cn", { ONE_MEMORY_DATA_DIR: dir });
    // Corrupt the file
    const p = cloudConfigPath({ ONE_MEMORY_DATA_DIR: dir });
    require("node:fs").writeFileSync(p, "not json", "utf8");
    expect(readCloudConfig({ ONE_MEMORY_DATA_DIR: dir })).toBeNull();
  });

  it("returns null when schema_version is wrong", () => {
    const dir = tempDir();
    const p = cloudConfigPath({ ONE_MEMORY_DATA_DIR: dir });
    require("node:fs").mkdirSync(path.dirname(p), { recursive: true });
    require("node:fs").writeFileSync(
      p,
      JSON.stringify({ schema_version: 2, base_url: "https://memory.example.cn" }),
      "utf8",
    );
    expect(readCloudConfig({ ONE_MEMORY_DATA_DIR: dir })).toBeNull();
  });

  it("returns null when base_url is missing", () => {
    const dir = tempDir();
    const p = cloudConfigPath({ ONE_MEMORY_DATA_DIR: dir });
    require("node:fs").mkdirSync(path.dirname(p), { recursive: true });
    require("node:fs").writeFileSync(
      p,
      JSON.stringify({ schema_version: 1 }),
      "utf8",
    );
    expect(readCloudConfig({ ONE_MEMORY_DATA_DIR: dir })).toBeNull();
  });
});

describe("writeCloudConfig / readCloudConfig round-trip", () => {
  it("persists and reads back the base URL", () => {
    const dir = tempDir();
    writeCloudConfig("https://memory.example.cn", { ONE_MEMORY_DATA_DIR: dir });
    const result = readCloudConfig({ ONE_MEMORY_DATA_DIR: dir });
    expect(result).toEqual({
      schema_version: 1,
      base_url: "https://memory.example.cn",
    });
  });

  it("creates the data directory when it does not exist", () => {
    const parent = tempDir();
    const dir = path.join(parent, "nested", "data");
    writeCloudConfig("https://memory.example.cn", { ONE_MEMORY_DATA_DIR: dir });
    expect(readCloudConfig({ ONE_MEMORY_DATA_DIR: dir })).not.toBeNull();
  });

  it("the file is 0600", () => {
    const dir = tempDir();
    writeCloudConfig("https://memory.example.cn", { ONE_MEMORY_DATA_DIR: dir });
    const p = cloudConfigPath({ ONE_MEMORY_DATA_DIR: dir });
    const stat = require("node:fs").statSync(p);
    // eslint-disable-next-line no-bitwise
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it("does not contain the device token or any credential", () => {
    const dir = tempDir();
    writeCloudConfig("https://memory.example.cn", { ONE_MEMORY_DATA_DIR: dir });
    const p = cloudConfigPath({ ONE_MEMORY_DATA_DIR: dir });
    const text = readFileSync(p, "utf8");
    expect(text).not.toMatch(/token|credential|password|secret/i);
  });

  it("uses ONE_MEMORY_DATA_DIR when set", () => {
    const dir = tempDir();
    const env = { ONE_MEMORY_DATA_DIR: dir };
    writeCloudConfig("https://memory.example.cn", env);
    const p = cloudConfigPath(env);
    expect(p).toBe(path.join(dir, "cloud-config.json"));
    expect(readCloudConfig(env)?.base_url).toBe("https://memory.example.cn");
  });

  it("defaults to HOME/.memcloud-data when ONE_MEMORY_DATA_DIR is absent", () => {
    const home = tempDir();
    const env: NodeJS.ProcessEnv = { HOME: home };
    writeCloudConfig("https://memory.example.cn", env);
    const p = cloudConfigPath(env);
    expect(p).toBe(path.join(home, ".memcloud-data", "cloud-config.json"));
    expect(readCloudConfig(env)?.base_url).toBe("https://memory.example.cn");
  });

  it("overwrites a previous value", () => {
    const dir = tempDir();
    const env = { ONE_MEMORY_DATA_DIR: dir };
    writeCloudConfig("https://old.example.cn", env);
    writeCloudConfig("https://new.example.cn", env);
    expect(readCloudConfig(env)?.base_url).toBe("https://new.example.cn");
  });
});
