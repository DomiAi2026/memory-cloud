import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLOUD_BASE_URL_KEY,
  CLOUD_CREDENTIAL_BACKEND_KEY,
} from "./cloud-target.js";
import {
  CREDENTIAL_BACKEND_KEY,
  createCloudTokenSource,
  KEYCHAIN_ACCOUNT,
  KEYCHAIN_SERVICE,
  type KeychainCommandResult,
  type KeychainCommandRunner,
  keychainServiceForOrigin,
  LEGACY_KEYCHAIN_SERVICE,
  readDeviceTokenFromKeychain,
} from "./cloud-token-source.js";
import { CloudMcpSession } from "./mcp-cloud-session.js";

const ORIGIN = "https://memory.example.cn";
const OTHER_ORIGIN = "https://other.example.com";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "host-bridge-token-"));
  tempDirs.push(dir);
  return dir;
}

function writeCredentialFile(
  dir: string,
  payload: Record<string, unknown>,
): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "cloud-credential.json"),
    JSON.stringify(payload),
    { encoding: "utf8", mode: 0o600 },
  );
}

function writeCloudConfigFile(dir: string, baseUrl: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "cloud-config.json"),
    JSON.stringify({ schema_version: 1, base_url: baseUrl }),
    { encoding: "utf8", mode: 0o600 },
  );
}

interface RecordedCall {
  command: string;
  args: string[];
  input?: string;
}

function createStubRunner(
  handler: (call: RecordedCall) => Partial<KeychainCommandResult>,
): { runner: KeychainCommandRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const runner: KeychainCommandRunner = (command, args, input) => {
    const call: RecordedCall = { command, args, input };
    calls.push(call);
    const result = handler(call);
    return {
      status: result.status ?? 0,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      ...(result.error ? { error: result.error } : {}),
    };
  };
  return { runner, calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("cloud-token-source（环境变量 / 钥匙串 / 文件回退一致性）", () => {
  it("MEMCLOUD_DEVICE_TOKEN 优先级最高，不触碰钥匙串与文件", () => {
    const dir = tempDir();
    writeCredentialFile(dir, {
      device_token: ["from", "file"].join("-"),
      base_url: ORIGIN,
    });
    const { runner, calls } = createStubRunner(() => ({
      status: 0,
      stdout: "from-keychain\n",
    }));
    const source = createCloudTokenSource({ platform: "darwin", runner });

    const token = source.read({
      ONE_MEMORY_DATA_DIR: dir,
      [CLOUD_BASE_URL_KEY]: ORIGIN,
      [CLOUD_CREDENTIAL_BACKEND_KEY]: "system",
      MEMCLOUD_DEVICE_TOKEN: ["from", "env"].join("-"),
    });

    expect(token).toBe("from-env");
    expect(calls).toHaveLength(0);
  });

  it("macOS 下读取与 CLI 一致的 origin 绑定钥匙串条目（memcloud:<origin>）", () => {
    const dir = tempDir();
    const { runner, calls } = createStubRunner((call) => {
      if (
        call.command === "security" &&
        call.args.includes(keychainServiceForOrigin(ORIGIN))
      ) {
        return { status: 0, stdout: "hmd_macos_origin_token\n" };
      }
      return { status: 44 };
    });
    const source = createCloudTokenSource({ platform: "darwin", runner });

    const token = source.read({
      ONE_MEMORY_DATA_DIR: dir,
      [CLOUD_BASE_URL_KEY]: `${ORIGIN}/`,
      [CLOUD_CREDENTIAL_BACKEND_KEY]: "system",
    });

    expect(token).toBe("hmd_macos_origin_token");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: "security",
      args: [
        "find-generic-password",
        "-s",
        `${KEYCHAIN_SERVICE}:${ORIGIN}`,
        "-a",
        KEYCHAIN_ACCOUNT,
        "-w",
      ],
    });
  });

  it("Linux 下读取与 CLI 一致的 secret-tool origin 绑定条目", () => {
    const dir = tempDir();
    const { runner, calls } = createStubRunner((call) => {
      if (
        call.command === "secret-tool" &&
        call.args.includes(`${KEYCHAIN_SERVICE}:${ORIGIN}`)
      ) {
        return { status: 0, stdout: "hmd_linux_secret_token\n" };
      }
      return { status: 1 };
    });
    const source = createCloudTokenSource({ platform: "linux", runner });

    const token = source.read({
      ONE_MEMORY_DATA_DIR: dir,
      [CLOUD_BASE_URL_KEY]: ORIGIN,
      [CREDENTIAL_BACKEND_KEY]: "secret-service",
    });

    expect(token).toBe("hmd_linux_secret_token");
    expect(calls[0]).toMatchObject({
      command: "secret-tool",
      args: [
        "lookup",
        "service",
        `${KEYCHAIN_SERVICE}:${ORIGIN}`,
        "account",
        KEYCHAIN_ACCOUNT,
      ],
    });
  });

  it("未命中新 service 名时，只读回退兼容老 memhub-cloud 钥匙串条目", () => {
    const dir = tempDir();
    writeCloudConfigFile(dir, ORIGIN);
    const { runner, calls } = createStubRunner((call) => {
      const idx = call.args.indexOf("-s");
      const service = idx >= 0 ? call.args[idx + 1] : "";
      if (service === `${KEYCHAIN_SERVICE}:${ORIGIN}`) {
        return { status: 44 };
      }
      if (service === LEGACY_KEYCHAIN_SERVICE) {
        return { status: 0, stdout: "hmd_legacy_memhub_token\n" };
      }
      return { status: 44 };
    });
    const source = createCloudTokenSource({ platform: "darwin", runner });

    const token = source.read({
      ONE_MEMORY_DATA_DIR: dir,
      [CLOUD_BASE_URL_KEY]: ORIGIN,
      [CLOUD_CREDENTIAL_BACKEND_KEY]: "system",
    });

    expect(token).toBe("hmd_legacy_memhub_token");
    expect(calls).toHaveLength(2);
    expect(calls[1].args).toContain(LEGACY_KEYCHAIN_SERVICE);
  });

  it("cloud-config.json 绑定到其他 origin 时，拒绝老 memhub-cloud 未绑定条目防止跨源泄露", () => {
    const dir = tempDir();
    writeCloudConfigFile(dir, OTHER_ORIGIN);
    const { runner } = createStubRunner((call) => {
      const idx = call.args.indexOf("-s");
      const service = idx >= 0 ? call.args[idx + 1] : "";
      if (service === LEGACY_KEYCHAIN_SERVICE) {
        return { status: 0, stdout: "hmd_other_cloud_legacy\n" };
      }
      return { status: 44 };
    });
    const source = createCloudTokenSource({ platform: "darwin", runner });

    expect(
      source.read({
        ONE_MEMORY_DATA_DIR: dir,
        [CLOUD_BASE_URL_KEY]: ORIGIN,
        [CREDENTIAL_BACKEND_KEY]: "keychain",
      }),
    ).toBeNull();
  });

  it("老 memhub-cloud 中若存有带 base_url 的 JSON，严格校验 origin", () => {
    const dir = tempDir();
    const { runner } = createStubRunner((call) => {
      const idx = call.args.indexOf("-s");
      const service = idx >= 0 ? call.args[idx + 1] : "";
      if (service === LEGACY_KEYCHAIN_SERVICE) {
        return {
          status: 0,
          stdout: JSON.stringify({
            device_token: ["hmd", "json", "legacy"].join("_"),
            base_url: OTHER_ORIGIN,
          }),
        };
      }
      return { status: 44 };
    });
    const source = createCloudTokenSource({ platform: "darwin", runner });

    expect(
      source.read({
        ONE_MEMORY_DATA_DIR: dir,
        [CLOUD_BASE_URL_KEY]: ORIGIN,
        [CREDENTIAL_BACKEND_KEY]: "keychain",
      }),
    ).toBeNull();

    expect(
      source.read({
        ONE_MEMORY_DATA_DIR: dir,
        [CLOUD_BASE_URL_KEY]: OTHER_ORIGIN,
        [CREDENTIAL_BACKEND_KEY]: "keychain",
      }),
    ).toBe("hmd_json_legacy");
  });

  it("system / auto / 默认模式下钥匙串未命中或工具缺失时回退 0600 文件", () => {
    const dir = tempDir();
    writeCredentialFile(dir, {
      device_token: ["hmd", "file", "fallback"].join("_"),
      base_url: ORIGIN,
    });
    const { runner } = createStubRunner(() => ({
      status: null,
      error: new Error("ENOENT"),
    }));
    const source = createCloudTokenSource({ platform: "darwin", runner });

    for (const backendEnv of [
      {},
      { [CLOUD_CREDENTIAL_BACKEND_KEY]: "system" },
      { [CREDENTIAL_BACKEND_KEY]: "auto" },
    ]) {
      expect(
        source.read({
          ONE_MEMORY_DATA_DIR: dir,
          [CLOUD_BASE_URL_KEY]: ORIGIN,
          ...backendEnv,
        }),
      ).toBe("hmd_file_fallback");
    }

    // Windows 无系统钥匙串时同样回退 0600 文件
    const winSource = createCloudTokenSource({ platform: "win32", runner });
    expect(
      winSource.read({
        ONE_MEMORY_DATA_DIR: dir,
        [CLOUD_BASE_URL_KEY]: ORIGIN,
        [CLOUD_CREDENTIAL_BACKEND_KEY]: "system",
      }),
    ).toBe("hmd_file_fallback");
  });

  it("MEMCLOUD_CREDENTIAL_BACKEND=file 覆盖 system，仅读文件且不调钥匙串", () => {
    const dir = tempDir();
    writeCredentialFile(dir, {
      device_token: ["hmd", "explicit", "file"].join("_"),
      base_url: ORIGIN,
    });
    const { runner, calls } = createStubRunner(() => ({
      status: 0,
      stdout: "hmd_keychain_ignored\n",
    }));
    const source = createCloudTokenSource({ platform: "darwin", runner });

    const token = source.read({
      ONE_MEMORY_DATA_DIR: dir,
      [CLOUD_BASE_URL_KEY]: ORIGIN,
      [CLOUD_CREDENTIAL_BACKEND_KEY]: "system",
      [CREDENTIAL_BACKEND_KEY]: "file",
    });

    expect(token).toBe("hmd_explicit_file");
    expect(calls).toHaveLength(0);
  });

  it("MEMCLOUD_CREDENTIAL_BACKEND=keychain 未命中时不静默回退明文文件", () => {
    const dir = tempDir();
    writeCredentialFile(dir, {
      device_token: ["hmd", "stale", "plaintext"].join("_"),
      base_url: ORIGIN,
    });
    const { runner } = createStubRunner(() => ({ status: 44 }));
    const source = createCloudTokenSource({ platform: "darwin", runner });

    expect(
      source.read({
        ONE_MEMORY_DATA_DIR: dir,
        [CLOUD_BASE_URL_KEY]: ORIGIN,
        [CREDENTIAL_BACKEND_KEY]: "keychain",
      }),
    ).toBeNull();
  });

  it("未知后端值按 fail-closed 返回 null", () => {
    const dir = tempDir();
    writeCredentialFile(dir, {
      device_token: ["hmd", "file", "token"].join("_"),
      base_url: ORIGIN,
    });
    const { runner, calls } = createStubRunner(() => ({
      status: 0,
      stdout: "hmd_keychain_token\n",
    }));
    const source = createCloudTokenSource({ platform: "darwin", runner });

    expect(
      source.read({
        ONE_MEMORY_DATA_DIR: dir,
        [CLOUD_BASE_URL_KEY]: ORIGIN,
        [CREDENTIAL_BACKEND_KEY]: "unknown-vault",
      }),
    ).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("隔离测试环境未注入 runner 时不访问真实系统钥匙串", () => {
    expect(
      readDeviceTokenFromKeychain({
        ONE_MEMORY_TEST_ISOLATED: "1",
        [CLOUD_BASE_URL_KEY]: ORIGIN,
      }),
    ).toBeNull();
  });

  it("CloudMcpSession 打通钥匙串读取并在 recall 请求中携带 Bearer token", async () => {
    const dir = tempDir();
    const { runner } = createStubRunner((call) => {
      if (
        call.command === "security" &&
        call.args.includes(`${KEYCHAIN_SERVICE}:${ORIGIN}`)
      ) {
        return { status: 0, stdout: "hmd_mcp_keychain_token\n" };
      }
      return { status: 44 };
    });
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const session = new CloudMcpSession({
      baseUrl: ORIGIN,
      tokenSource: createCloudTokenSource({ platform: "darwin", runner }),
      environment: {
        ONE_MEMORY_DATA_DIR: dir,
        [CLOUD_CREDENTIAL_BACKEND_KEY]: "system",
      },
    });

    const response = await session.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "MemoryCloud_recall",
        arguments: { query: "keychain integration" },
      },
    });

    expect(
      (response?.result as { isError?: boolean } | undefined)?.isError,
    ).not.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<
      string,
      string
    >;
    expect(headers.authorization).toBe("Bearer hmd_mcp_keychain_token");
  });
});

it.each(["darwin", "linux"] as NodeJS.Platform[])("default relogin file wins over previous keychain on %s", platform => {
  const dir = tempDir();
  const environment = { ONE_MEMORY_DATA_DIR: dir, [CLOUD_BASE_URL_KEY]: ORIGIN };
  const { runner } = createStubRunner(() => ({ stdout: "old-fixture" }));
  const source = createCloudTokenSource({ platform, runner });
  expect(source.read(environment)).toBe("old-fixture");
  writeCredentialFile(dir, { device_token: ["new", "fixture"].join("-"), base_url: ORIGIN });
  expect(source.read(environment)).toBe("new-fixture");
  expect(source.read({ ...environment, [CREDENTIAL_BACKEND_KEY]: "auto" })).toBe("old-fixture");
});
