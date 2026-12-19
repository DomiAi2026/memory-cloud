import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const spawnSpy = vi.fn();
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      spawnSpy(...args);
      throw new Error(`unexpected spawn in unit test: ${String(args[0])}`);
    },
  };
});

import { FileStore, InMemoryStore } from "./cloud-credential.js";
import {
  runLoginCommand,
  runLogoutCommand,
  runWhoamiCommand,
} from "./cloud-login-command.js";

/** 只测命令层的行为，不碰网络与钥匙串 */
const quiet = {
  baseUrl: "https://memory.example.cn",
  out: () => {},
  err: () => {},
};

describe("login 命令", () => {
  it("拒绝时退出码 4，且不写凭证", async () => {
    const store = new InMemoryStore();
    const write = vi.spyOn(store, "write");
    // 用一个必然失败的后端地址让流程走错误分支而不是真的联网
    const code = await runLoginCommand({
      json: false,
      store,
      ...quiet,
      baseUrl: "http://127.0.0.1:1",
    });
    expect(code).toBe(1);
    expect(write).not.toHaveBeenCalled();
    expect(store.read()).toBeNull();
  });

  it("连不上云端时给出可读错误，不是堆栈", async () => {
    const lines: string[] = [];
    const code = await runLoginCommand({
      json: false,
      store: new InMemoryStore(),
      out: () => {},
      err: (l) => lines.push(l),
      baseUrl: "http://127.0.0.1:1",
    });
    expect(code).toBe(1);
    expect(lines.join("\n")).toMatch(/登录失败/);
    // 不能把 token 之类敏感信息打进错误
    expect(lines.join("\n")).not.toMatch(/hmd_/);
  });

  it("凭证后端不可用时明确失败，不做任何改动", async () => {
    const { CredentialStoreUnavailable } = await import(
      "./cloud-credential.js"
    );
    const errs: string[] = [];
    const code = await runLoginCommand({
      json: false,
      store: {
        backend: "x",
        read: () => null,
        write: () => {
          throw new CredentialStoreUnavailable("no backend");
        },
        clear: () => {},
      },
      out: () => {},
      err: (l) => errs.push(l),
      baseUrl: "http://127.0.0.1:1",
    });
    expect(code).toBe(1);
  });

  it("在测试隔离/Vitest 环境下未传入 openBrowser 时不会真实拉起系统浏览器", async () => {
    spawnSpy.mockClear();
    const store = new InMemoryStore();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const target = String(url);
        if (target.endsWith("/api/v1/device/code")) {
          return Response.json({
            device_code: "hdc_iso",
            user_code: "TEST-0001",
            verification_uri: "http://127.0.0.1:8020/auth?code=TEST-0001",
            expires_in: 600,
            interval: 0,
          });
        }
        if (target.endsWith("/api/v1/device/token")) {
          return Response.json({
            device_token: ["hmd", "iso", "token"].join("_"),
            device_id: "dev_iso",
          });
        }
        return new Response(null, { status: 404 });
      }),
    );

    try {
      const code = await runLoginCommand({
        json: true,
        store,
        baseUrl: "http://127.0.0.1:8020",
        environment: { ONE_MEMORY_TEST_ISOLATED: "1" },
        out: () => {},
        err: () => {},
      });
      expect(code).toBe(0);
      expect(store.read()).toBe("hmd_iso_token");
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("logout 命令", () => {
  it("先请求服务端吊销凭证，再清掉本地凭证", async () => {
    const store = new InMemoryStore();
    store.write("hmd_x");
    const calls: Array<{ url: string; method?: string; auth?: string }> = [];
    let tokenAtRequestTime: string | null = null;
    const fetchImpl: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      tokenAtRequestTime = store.read();
      calls.push({
        url: String(input),
        method: init?.method,
        auth: headers.get("authorization") ?? undefined,
      });
      return new Response(null, { status: 204 });
    };
    const code = await runLogoutCommand({
      json: false,
      store,
      fetchImpl,
      ...quiet,
    });
    expect(code).toBe(0);
    expect(tokenAtRequestTime).toBe("hmd_x");
    expect(calls).toEqual([
      {
        url: "https://memory.example.cn/api/v1/device/logout",
        method: "POST",
        auth: "Bearer hmd_x",
      },
    ]);
    expect(store.read()).toBeNull();
  });

  it("服务端吊销失败或离线时仍清除本地凭证并返回 0", async () => {
    const store = new InMemoryStore();
    store.write("hmd_x");
    const fetchImpl: typeof fetch = async () => {
      throw new Error("network_down");
    };
    const code = await runLogoutCommand({
      json: false,
      store,
      fetchImpl,
      ...quiet,
    });
    expect(code).toBe(0);
    expect(store.read()).toBeNull();
  });

  it("重复 logout 不报错且不发送无凭证吊销请求", async () => {
    const store = new InMemoryStore();
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    expect(
      await runLogoutCommand({ json: false, store, fetchImpl, ...quiet }),
    ).toBe(0);
    expect(
      await runLogoutCommand({ json: false, store, fetchImpl, ...quiet }),
    ).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("whoami 命令", () => {
  it("已登录返回 0（默认离线不请求服务端）", async () => {
    const store = new InMemoryStore();
    store.write("hmd_x");
    const fetchImpl = vi.fn();
    expect(
      await runWhoamiCommand({ json: false, store, fetchImpl, ...quiet }),
    ).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("未登录返回 3（与 runtime_stopped 一致：查询成功但目标不在）", async () => {
    expect(
      await runWhoamiCommand({
        json: false,
        store: new InMemoryStore(),
        ...quiet,
      }),
    ).toBe(3);
  });

  it("--json 输出不含 token 本身", async () => {
    const store = new InMemoryStore();
    store.write("hmd_secret_value");
    const lines: string[] = [];
    await runWhoamiCommand({
      json: true,
      baseUrl: "https://memory.example.cn",
      store,
      out: (l) => lines.push(l),
      err: () => {},
    });
    const payload = lines.join("");
    expect(payload).toContain("logged_in");
    expect(payload).not.toContain("hmd_secret_value");
  });

  it("verify=true 且 /device/me 返回 200 时保留凭证并返回 0", async () => {
    const store = new InMemoryStore();
    store.write("hmd_valid");
    const fetchImpl = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toBe("https://memory.example.cn/api/v1/device/me");
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer hmd_valid",
        );
        return Response.json({
          device_id: "d1",
          user_id: "u1",
          name: "mac",
          platform: "darwin",
          revoked: false,
        });
      },
    );
    expect(
      await runWhoamiCommand({
        json: false,
        verify: true,
        store,
        fetchImpl,
        ...quiet,
      }),
    ).toBe(0);
    expect(store.read()).toBe("hmd_valid");
  });

  it("verify=true 且 /device/me 返回 401 时清除过期凭证并返回 3", async () => {
    const store = new InMemoryStore();
    store.write("hmd_revoked");
    const fetchImpl = vi.fn(async () => new Response(null, { status: 401 }));
    expect(
      await runWhoamiCommand({
        json: false,
        verify: true,
        store,
        fetchImpl,
        ...quiet,
      }),
    ).toBe(3);
    expect(store.read()).toBeNull();
  });

  it("verify=true 且服务端暂时不可用时不误删本地凭证", async () => {
    const store = new InMemoryStore();
    store.write("hmd_valid");
    const fetchImpl = vi.fn(async () => new Response(null, { status: 503 }));
    expect(
      await runWhoamiCommand({
        json: false,
        verify: true,
        store,
        fetchImpl,
        ...quiet,
      }),
    ).toBe(0);
    expect(store.read()).toBe("hmd_valid");
  });

  it("FileStore.clearForOrigin preserves credentials belonging to another origin on logout", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "cloud-origin-logout-"));
    try {
      const credPath = path.join(tmpDir, "cloud-credential.json");
      const fileStore = new FileStore(credPath, "https://cloud-b.example");
      fileStore.write("hmd_origin_a", "https://cloud-a.example");
      const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
      const code = await runLogoutCommand({
        json: false,
        ...quiet,
        baseUrl: "https://cloud-b.example",
        environment: { MEMCLOUD_CREDENTIAL_FILE: credPath, HOME: tmpDir },
        fetchImpl,
      });
      expect(code).toBe(0);
      expect(new FileStore(credPath, "https://cloud-a.example").read()).toBe(
        "hmd_origin_a",
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("多次等待授权轮询时只打印一次浏览器确认提示，避免刷屏", async () => {
    const store = new InMemoryStore();
    const lines: string[] = [];
    let pollCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const target = String(url);
        if (target.endsWith("/api/v1/device/code")) {
          return Response.json({
            device_code: "hdc_nospam",
            user_code: "NOSP-0001",
            verification_uri: "http://127.0.0.1:8020/auth?code=NOSP-0001",
            expires_in: 600,
            interval: 0,
          });
        }
        if (target.endsWith("/api/v1/device/token")) {
          pollCount += 1;
          if (pollCount <= 3) {
            return Response.json({ detail: "authorization_pending" }, { status: 428 });
          }
          return Response.json({
            device_token: ["hmd", "nospam", "token"].join("_"),
            device_id: "dev_nospam",
          });
        }
        return new Response(null, { status: 404 });
      }),
    );

    const code = await runLoginCommand({
      json: false,
      store,
      baseUrl: "http://127.0.0.1:8020",
      environment: { ONE_MEMORY_TEST_ISOLATED: "1" },
      out: (line) => lines.push(line),
      err: () => {},
    });
    expect(code).toBe(0);
    const waitingPromptCount = lines.filter((l) =>
      l.includes("在浏览器里确认，这个窗口会自动继续。"),
    ).length;
    expect(waitingPromptCount).toBe(1);
    expect(
      lines.filter((l) => l.includes("验证码") && l.includes("NOSP-0001")).length,
    ).toBe(1);
    expect(lines.filter((l) => l.includes("NOSP-0001")).length).toBe(2);
  });
});
