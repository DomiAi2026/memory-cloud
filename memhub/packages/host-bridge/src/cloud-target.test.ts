import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLOUD_BASE_URL_KEY,
  CLOUD_CREDENTIAL_BACKEND_KEY,
  cloudEnv,
  normalizeCloudBaseUrl,
} from "./cloud-target.js";
import {
  cursorLayout,
  DISCOVERY_KEY,
  OWNER_KEY,
  OWNER_VALUE,
  planRecallInstall,
  renderMcpInstallSnippet,
  SERVER_NAME,
  type RecallRuntime,
} from "./recall-installer.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("normalizeCloudBaseUrl", () => {
  it("accepts an https origin unchanged", () => {
    expect(normalizeCloudBaseUrl("https://memory.example.cn")).toBe(
      "https://memory.example.cn",
    );
  });

  it("accepts http for loopback hosts, so a local or on-premises service is installable", () => {
    expect(normalizeCloudBaseUrl("http://127.0.0.1:8787")).toBe(
      "http://127.0.0.1:8787",
    );
    expect(normalizeCloudBaseUrl("http://localhost:8020")).toBe(
      "http://localhost:8020",
    );
  });

  it("rejects plaintext http for non-loopback hosts to protect device credentials", () => {
    expect(() => normalizeCloudBaseUrl("http://evil.example.com")).toThrow(
      /must use https for non-loopback hosts/,
    );
    expect(() => normalizeCloudBaseUrl("http://10.0.0.1:8080")).toThrow(
      /must use https for non-loopback hosts/,
    );
  });

  it("strips trailing slashes rather than recording them", () => {
    expect(normalizeCloudBaseUrl("https://memory.example.cn/")).toBe(
      "https://memory.example.cn",
    );
    expect(normalizeCloudBaseUrl("https://memory.example.cn///")).toBe(
      "https://memory.example.cn",
    );
  });

  it("rejects a bare host, which has no scheme to reach the service with", () => {
    expect(() => normalizeCloudBaseUrl("memory.example.cn")).toThrow(
      /not an absolute URL/,
    );
  });

  it("rejects a path, because the API paths are appended by the caller", () => {
    expect(() => normalizeCloudBaseUrl("https://memory.example.cn/api/v1")).toThrow(
      /must be an origin with no path/,
    );
  });

  it("rejects a non-http scheme and an empty value", () => {
    expect(() => normalizeCloudBaseUrl("ftp://memory.example.cn")).toThrow(
      /must use http or https/,
    );
    expect(() => normalizeCloudBaseUrl("   ")).toThrow(/is empty/);
  });
});

describe("cloudEnv", () => {
  const target = { baseUrl: "https://memory.example.cn" };

  it("names the hosted origin, keychain backend, and env proxy flag, and nothing else", () => {
    expect(cloudEnv(target)).toEqual({
      MEMCLOUD_CLOUD_URL: "https://memory.example.cn",
      [CLOUD_BASE_URL_KEY]: "https://memory.example.cn",
      [CLOUD_CREDENTIAL_BACKEND_KEY]: "system",
      NODE_USE_ENV_PROXY: "1",
    });
  });

  it("carries no device token: the config file it lands in is plain text", () => {
    const env = cloudEnv(target);
    expect(Object.keys(env).filter((key) => /TOKEN|SECRET|PASSWORD/i.test(key))).toEqual(
      [],
    );
    // No value may look like a bearer credential either, whatever it is called.
    for (const value of Object.values(env)) {
      expect(value).not.toMatch(/omd_v1_|Bearer |[A-Za-z0-9_-]{32,}/);
    }
  });

  it("carries no local broker discovery path", () => {
    expect(cloudEnv(target)).not.toHaveProperty(DISCOVERY_KEY);
  });
});

describe("cloud runtime in the managed server entry", () => {
  const localRuntime = {
    runtimeCommand: "/opt/memhub/runtime",
    mcpEntryPath: "/opt/memhub/mcp.cjs",
    discoveryPath: "/home/user/.memhub/broker.json",
  } satisfies RecallRuntime;

  it("yields a cloud env block, while a local runtime still yields the discovery key", () => {
    const cloud = JSON.parse(
      renderMcpInstallSnippet({
        ...localRuntime,
        cloud: { baseUrl: "https://memory.example.cn" },
      }),
    ).mcpServers[SERVER_NAME];
    const local = JSON.parse(renderMcpInstallSnippet(localRuntime)).mcpServers[
      SERVER_NAME
    ];

    // 云端 env = cloudEnv 的三项 + 启动方式 + 所有权标记（后两项两种模式都要有）
    expect(cloud.env).toMatchObject(cloudEnv({ baseUrl: "https://memory.example.cn" }));
    expect(cloud.env[OWNER_KEY]).toBe(OWNER_VALUE);
    expect(cloud.env).not.toHaveProperty(DISCOVERY_KEY);
    expect(cloud.env).not.toHaveProperty("ONE_MEMORY_HOST_CREDENTIAL_FILE");

    expect(local.env[DISCOVERY_KEY]).toBe(localRuntime.discoveryPath);
    expect(local.env).not.toHaveProperty(CLOUD_BASE_URL_KEY);

    // Only the environment differs: the same command and argument run in both.
    expect(cloud.command).toBe(local.command);
    expect(cloud.args).toEqual(local.args);
  });

  it("keeps the cloud target through planning, normalised, with no credential file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "om-cloud-target-"));
    roots.push(root);
    const plan = await planRecallInstall(cursorLayout(root), {
      ...localRuntime,
      runtimeCommand: process.execPath,
      mcpEntryPath: path.join(root, "mcp.cjs"),
      discoveryPath: path.join(root, "broker.json"),
      credentialFile: path.join(root, "credential"),
      cloud: { baseUrl: "https://memory.example.cn/" },
    });

    expect(plan.runtime.cloud).toEqual({ baseUrl: "https://memory.example.cn" });
    expect(plan.next.server?.env).toMatchObject(
      cloudEnv({ baseUrl: "https://memory.example.cn" }),
    );
    expect(plan.next.server?.env[OWNER_KEY]).toBe(OWNER_VALUE);
  });
});

/**
 * 云端条目必须能被安装器认出来。
 *
 * `isManagedServer` 要求 env 里带 OWNER_KEY。云端 env 若只有地址和凭证后端，
 * 重装会把自己的条目当外来条目拒绝，卸载也不会清掉它——两个都很难在生产里
 * 归因到「env 少了一个键」。这条守着它。
 */
describe("cloud entries are recognisable as ours", () => {
  // 本 describe 独立，不复用别处的局部变量
  const base = {
    runtimeCommand: process.execPath,
    mcpEntryPath: path.join(os.tmpdir(), "mcp.cjs"),
    discoveryPath: path.join(os.tmpdir(), "broker.json"),
  };

  it("carries the owner marker and the electron launcher flag", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "om-cloud-owner-"));
    roots.push(root);
    const plan = await planRecallInstall(cursorLayout(root), {
      ...base,
      runtimeCommand: process.execPath,
      mcpEntryPath: path.join(root, "mcp.cjs"),
      discoveryPath: path.join(root, "broker.json"),
      cloud: { baseUrl: "https://memory.example.cn" },
    });
    const env = plan.next.server?.env ?? {};
    expect(env[OWNER_KEY]).toBe(OWNER_VALUE);
    expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(env[CLOUD_BASE_URL_KEY]).toBe("https://memory.example.cn");
    // 云端模式下绝不能残留本地 broker 路径
    expect(env[DISCOVERY_KEY]).toBeUndefined();
  });

  it("the rendered MCP snippet for a cloud install is a managed entry", () => {
    const server = JSON.parse(
      renderMcpInstallSnippet({
        ...base,
        cloud: { baseUrl: "https://memory.example.cn" },
      }),
    ).mcpServers[SERVER_NAME];
    expect(server.env[OWNER_KEY]).toBe(OWNER_VALUE);
  });
});
