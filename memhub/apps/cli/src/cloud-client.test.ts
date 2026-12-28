import { describe, expect, it, vi } from "vitest";
import { createCloudClient, normalizeBaseUrl, probeDeviceMe } from "./cloud-client.js";

describe("cloud-client normalizeBaseUrl", () => {
  it("allows https origins and trims trailing slashes", () => {
    expect(normalizeBaseUrl("https://www.memcloud.app/")).toBe(
      "https://www.memcloud.app",
    );
    expect(normalizeBaseUrl("  https://memory.example.cn///  ")).toBe(
      "https://memory.example.cn",
    );
  });

  it.each([
    "http://127.0.0.1:8020",
    "http://localhost:8020/",
    "http://[::1]:8020",
  ])("allows plaintext http for loopback host %s", (url) => {
    expect(normalizeBaseUrl(url)).toBe(url.trim().replace(/\/+$/, ""));
  });

  it.each([
    "http://evil.example.com",
    "http://www.memcloud.app",
    "http://10.0.0.1:8020",
    "http://127.0.0.1.evil.com",
    "ftp://www.memcloud.app",
    "not-a-url",
  ])("rejects insecure or invalid base URL %s", (url) => {
    expect(() => normalizeBaseUrl(url)).toThrow();
  });
});

describe("createCloudClient redirect policy", () => {
  it("sets redirect: 'error' on device code and device token requests", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/v1/device/code")) {
        return new Response(
          JSON.stringify({
            device_code: "dev-123",
            user_code: "ABCD-1234",
            verification_uri: "https://www.memcloud.app/verify",
            expires_in: 600,
            interval: 3,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ status: "pending" }), {
        status: 428,
        headers: { "content-type": "application/json" },
      });
    });

    const client = createCloudClient({
      baseUrl: "https://www.memcloud.app",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await client.requestDeviceCode({
      name: "test-host",
      platform: "darwin",
    });
    await client.pollDeviceToken("dev-123");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("error");
    expect(fetchMock.mock.calls[1]?.[1]?.redirect).toBe("error");
  });

  it("rejects non-loopback http in createCloudClient and probeDeviceMe", async () => {
    expect(() =>
      createCloudClient({ baseUrl: "http://evil.example.com" }),
    ).toThrow(/https/);
    await expect(
      probeDeviceMe({ baseUrl: "http://evil.example.com", token: "tok" }),
    ).rejects.toThrow(/https/);
  });
});
