import { describe, expect, it, vi } from "vitest";

import { mapTokenResponse, runDeviceLogin, type CloudClient } from "./cloud-login.js";

const CODE = {
  device_code: "hdc_test",
  user_code: "ABCD-2345",
  verification_uri: "https://example.test/device",
  expires_in: 60,
  interval: 3,
};

function clientOf(
  poll: CloudClient["pollDeviceToken"],
): CloudClient {
  return {
    requestDeviceCode: async () => CODE,
    pollDeviceToken: poll,
  };
}

const fast = { sleep: async () => {}, intervalSeconds: 0 };

describe("设备授权轮询", () => {
  it("等待后成功，token 一并带出", async () => {
    let calls = 0;
    const client = clientOf(async () => {
      calls += 1;
      return calls < 3
        ? { kind: "pending" }
        : { kind: "ok", deviceToken: ["hmd", "secret"].join("_"), deviceId: "dev_1" };
    });
    const phases: string[] = [];
    const result = await runDeviceLogin(
      client,
      { name: "mac", platform: "darwin" },
      { ...fast, onPhase: (p) => phases.push(p.phase) },
    );
    expect(result).toEqual({
      phase: "success", deviceId: "dev_1", deviceToken: ["hmd", "secret"].join("_"),
    });
    expect(phases).toContain("waiting");
  });

  it("用户拒绝 -> denied，不是失败", async () => {
    const client = clientOf(async () => ({ kind: "denied" }));
    const result = await runDeviceLogin(client, { name: "m", platform: "p" }, fast);
    expect(result.phase).toBe("denied");
  });

  it("过期 -> expired", async () => {
    const client = clientOf(async () => ({ kind: "expired" }));
    const result = await runDeviceLogin(client, { name: "m", platform: "p" }, fast);
    expect(result.phase).toBe("expired");
  });

  it("到了 expires_in 就停止轮询，不无限重试", async () => {
    let clock = 0;
    let calls = 0;
    const client = clientOf(async () => {
      calls += 1;
      return { kind: "pending" };
    });
    const result = await runDeviceLogin(client, { name: "m", platform: "p" }, {
      sleep: async () => { clock += 30_000; },
      now: () => clock,
      intervalSeconds: 0,
    });
    expect(result.phase).toBe("expired");
    // 60 秒有效期、每次 sleep 前进 30 秒 -> 最多 3 次
    expect(calls).toBeLessThanOrEqual(3);
  });

  it("打开浏览器的副作用被调用一次", async () => {
    const open = vi.fn();
    const client = clientOf(async () => ({ kind: "denied" }));
    await runDeviceLogin(client, { name: "m", platform: "p" }, { ...fast, openBrowser: open });
    expect(open).toHaveBeenCalledExactlyOnceWith(CODE.verification_uri);
  });
});

describe("状态码映射（对齐 devices.py）", () => {
  it("200 -> ok", () => {
    expect(mapTokenResponse(200, { device_token: "t", device_id: "d" }))
      .toEqual({ kind: "ok", deviceToken: "t", deviceId: "d" });
  });

  it("428 -> pending", () => {
    expect(mapTokenResponse(428, { detail: "authorization_pending" }))
      .toEqual({ kind: "pending" });
  });

  it("403 -> denied", () => {
    expect(mapTokenResponse(403, { detail: "access_denied" })).toEqual({ kind: "denied" });
  });

  it("410 -> expired", () => {
    expect(mapTokenResponse(410, { detail: "expired_token" })).toEqual({ kind: "expired" });
  });

  it("200 但缺字段要报错，不能当成成功", () => {
    expect(() => mapTokenResponse(200, { device_token: "t" })).toThrow(/device_id/);
  });

  it("未预期状态码要报错", () => {
    expect(() => mapTokenResponse(500, {})).toThrow(/未预期/);
  });
});
