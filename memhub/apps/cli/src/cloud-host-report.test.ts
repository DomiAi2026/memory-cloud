import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudHostReportError, reportCloudHost, reportDetectedHosts } from "./cloud-host-report.js";

describe("cloud-host-report origin validation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects non-loopback plaintext http in reportCloudHost", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(
      reportCloudHost({
        cloudUrl: "http://evil.example.com",
        hostId: "claude-code",
        status: "on",
        environment: { MEMCLOUD_DEVICE_TOKEN: "tok-123" },
      }),
    ).rejects.toMatchObject({
      code: "cloud_host_origin_invalid",
    } satisfies Partial<CloudHostReportError>);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("silently skips non-loopback plaintext http in reportDetectedHosts", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await reportDetectedHosts({
      cloudUrl: "http://evil.example.com",
      hostIds: ["claude-code"],
      environment: { MEMCLOUD_DEVICE_TOKEN: "tok-123" },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("allows https and loopback http origins with redirect error", async () => {
    const fetchSpy = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchSpy);
    await reportCloudHost({
      cloudUrl: "http://127.0.0.1:8020",
      hostId: "claude-code",
      status: "on",
      environment: { MEMCLOUD_DEVICE_TOKEN: "tok-123" },
    });
    await reportDetectedHosts({
      cloudUrl: "https://www.memcloud.app",
      hostIds: ["claude-code"],
      environment: { MEMCLOUD_DEVICE_TOKEN: "tok-123" },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0]?.[1]?.redirect).toBe("error");
    expect(fetchSpy.mock.calls[1]?.[1]?.redirect).toBe("error");
  });
});
