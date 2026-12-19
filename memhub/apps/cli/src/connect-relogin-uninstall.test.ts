import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "./cli.js";
import { enableCloudSourceSync } from "./cloud-source-sync.js";
import { listHosts, readHost, renderHostText } from "./host-flow.js";
import { setSourceSync } from "./source-sync-flow.js";

vi.mock("./cloud-source-sync.js", () => ({
  enableCloudSourceSync: vi.fn(async () => ({
    enabled: [],
    unavailable: [],
    failed: {},
    history: {},
  })),
}));
vi.mock("./source-sync-flow.js", async (original) => {
  const actual = await original<typeof import("./source-sync-flow.js")>();
  return {
    ...actual,
    setSourceSync: vi.fn(async () => ({
      schema_version: 1,
      product: "memcloud",
      state: "committed",
      source_id: "codex",
      sync_enabled: false,
    })),
  };
});
vi.mock("@one-memory/runtime-control", async (original) => ({
  ...(await original<typeof import("@one-memory/runtime-control")>()),
  inspectRuntimeStatus: vi.fn(async () => ({ state: "running", code: "ok" })),
  discoverRuntimeAttachment: vi.fn(async () => ({
    host: "127.0.0.1",
    port: 24689,
    apiToken: ["fixture", "local", "token"].join("-"),
  })),
}));
vi.mock("./host-flow.js", async (original) => {
  const actual = await original<typeof import("./host-flow.js")>();
  return { ...actual, listHosts: vi.fn(), readHost: vi.fn() };
});

const fingerprint = "a".repeat(64);
let root: string;
let dataDir: string;
let output: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "connect-relogin-"));
  dataDir = path.join(root, "data");
  output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  vi.mocked(enableCloudSourceSync).mockClear();
  vi.mocked(setSourceSync).mockClear();
  vi.mocked(listHosts).mockResolvedValue({
    schema_version: 1,
    product: "memcloud",
    command: "list",
    hosts: [{ host_id: "codex", label: "Codex", present: true }],
  });
  vi.mocked(readHost).mockImplementation(async (_dir, hostId, operation) => ({
    schema_version: 1,
    product: "memcloud",
    command:
      operation === "uninstall" || operation === "install" ? "apply" : "status",
    host_id: hostId,
    operation,
    result:
      operation === "previewInstall" || operation === "previewUninstall"
        ? { fingerprint, files: [] }
        : operation === "uninstall"
          ? { hostId, installed: false }
          : { installed: true, files: [] },
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

function writeCredential(token: string, baseUrl: string) {
  const dir = dataDir;
  rmSync(dir, { recursive: true, force: true });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require("node:fs") as typeof import("node:fs");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const credPath = path.join(dir, "cloud-credential.json");
  writeFileSync(
    credPath,
    JSON.stringify({ device_token: token, base_url: baseUrl }),
  );
  chmodSync(credPath, 0o600);
  writeFileSync(
    path.join(dir, "cloud-config.json"),
    JSON.stringify({ schema_version: 1, base_url: baseUrl }),
  );
}

describe("connect 401 auto-relogin & host uninstall cleanup", () => {
  it("clears stale 401 token and triggers device login automatically during connect", async () => {
    const cloudUrl = "http://127.0.0.1:8020";
    writeCredential("hmd_stale", cloudUrl);
    const seenAuthHeaders: Array<{ url: string; auth: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url);
        const auth = new Headers(init?.headers).get("authorization");
        seenAuthHeaders.push({ url: target, auth });
        if (target.endsWith("/api/v1/device/me")) {
          return new Response(null, { status: 401 });
        }
        if (target.endsWith("/api/v1/device/code")) {
          return Response.json({
            device_code: "hdc_new",
            user_code: "WXYZ-1234",
            verification_uri: `${cloudUrl}/auth?code=WXYZ-1234`,
            expires_in: 600,
            interval: 0,
          });
        }
        if (target.endsWith("/api/v1/device/token")) {
          return Response.json({
            device_token: ["hmd", "fresh"].join("_"),
            device_id: "dev_new",
          });
        }
        if (target.endsWith("/api/v1/devices/self/hosts")) {
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      }),
    );

    const openBrowser = vi.fn(async () => true);
    const code = await run(
      ["connect", "--cloud-url", cloudUrl, "--json"],
      {
        HOME: root,
        ONE_MEMORY_HOST_HOME: root,
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_TEST_ISOLATED: "1",
      },
      { openBrowser },
    );

    expect(code).toBe(0);
    expect(openBrowser).toHaveBeenCalledExactlyOnceWith(
      `${cloudUrl}/auth?code=WXYZ-1234`,
    );
    expect(seenAuthHeaders[0]).toEqual({
      url: `${cloudUrl}/api/v1/device/me`,
      auth: "Bearer hmd_stale",
    });
    expect(
      seenAuthHeaders.find((c) => c.url.endsWith("/api/v1/devices/self/hosts"))
        ?.auth,
    ).toBe("Bearer hmd_fresh");
    const saved = JSON.parse(
      readFileSync(path.join(dataDir, "cloud-credential.json"), "utf8"),
    );
    expect(saved.device_token).toBe("hmd_fresh");
  });

  it("reports status off to cloud and disables source sync on host uninstall --approve", async () => {
    const cloudUrl = "http://127.0.0.1:8020";
    writeCredential("hmd_active", cloudUrl);
    const putCalls: Array<{ url: string; auth: string | null; body: unknown }> =
      [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        putCalls.push({
          url: String(url),
          auth: new Headers(init?.headers).get("authorization"),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(null, { status: 204 });
      }),
    );

    const code = await run(
      [
        "host",
        "uninstall",
        "--host",
        "codex",
        "--approve",
        fingerprint,
        "--json",
      ],
      {
        HOME: root,
        ONE_MEMORY_HOST_HOME: root,
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_TEST_ISOLATED: "1",
      },
    );

    expect(code).toBe(0);
    expect(JSON.parse(output)).toMatchObject({
      command: "apply",
      host_id: "codex",
      operation: "uninstall",
      result: { installed: false },
    });
    expect(setSourceSync).toHaveBeenCalledWith(
      expect.any(Function),
      expect.any(Object),
      {
        sourceId: "codex",
        action: "pause",
      },
    );
    expect(putCalls).toEqual([
      {
        url: `${cloudUrl}/api/v1/devices/self/hosts/codex`,
        auth: "Bearer hmd_active",
        body: { status: "off" },
      },
    ]);
  });

  it("completes host uninstall --approve cleanly even when not logged in to cloud", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const code = await run(
      [
        "host",
        "uninstall",
        "--host",
        "codex",
        "--approve",
        fingerprint,
        "--json",
      ],
      {
        HOME: root,
        ONE_MEMORY_HOST_HOME: root,
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_TEST_ISOLATED: "1",
      },
    );
    expect(code).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("pauses both antigravity and companion antigravity-cli and reports both off on host uninstall", async () => {
    const cloudUrl = "http://127.0.0.1:8020";
    writeCredential("hmd_active", cloudUrl);
    const putCalls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        putCalls.push({
          url: String(url),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(null, { status: 204 });
      }),
    );

    const code = await run(
      [
        "host",
        "uninstall",
        "--host",
        "antigravity",
        "--approve",
        fingerprint,
        "--json",
      ],
      {
        HOME: root,
        ONE_MEMORY_HOST_HOME: root,
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_TEST_ISOLATED: "1",
      },
    );

    expect(code).toBe(0);
    expect(setSourceSync).toHaveBeenCalledWith(
      expect.any(Function),
      expect.any(Object),
      {
        sourceId: "antigravity",
        action: "pause",
      },
    );
    expect(setSourceSync).toHaveBeenCalledWith(
      expect.any(Function),
      expect.any(Object),
      {
        sourceId: "antigravity-cli",
        action: "pause",
      },
    );
    expect(putCalls).toEqual([
      {
        url: `${cloudUrl}/api/v1/devices/self/hosts/antigravity`,
        body: { status: "off" },
      },
      {
        url: `${cloudUrl}/api/v1/devices/self/hosts/antigravity-cli`,
        body: { status: "off" },
      },
    ]);
  });

  it("supports memcloud host authorize antigravity for standalone plugin credential issuance", async () => {
    vi.mocked(readHost).mockResolvedValueOnce({
      schema_version: 1,
      product: "memcloud",
      command: "apply",
      host_id: "antigravity",
      operation: "authorizeCredential",
      result: {
        hostId: "antigravity",
        authorized: true,
        credentialOnly: true,
        permission: {
          hostId: "antigravity",
          state: "approved",
          reason: null,
          receipt: {
            hostId: "antigravity",
            installationId: "11111111-1111-4111-8111-111111111111",
            revision: 2,
            status: "approved",
            allowedTools: [
              "om_recall",
              "om_conversations",
              "om_diagnostic_trace",
            ],
            allowedScopes: [
              "all-apps",
              "source:antigravity",
              "source:antigravity-cli",
            ],
          },
        },
      },
    });

    const code = await run(["host", "authorize", "antigravity", "--json"], {
      HOME: root,
      ONE_MEMORY_HOST_HOME: root,
      ONE_MEMORY_DATA_DIR: dataDir,
      ONE_MEMORY_TEST_ISOLATED: "1",
    });

    expect(code).toBe(0);
    expect(readHost).toHaveBeenCalledWith(
      dataDir,
      "antigravity",
      "authorizeCredential",
      [
        {
          userConfirmed: true,
          allowedTools: [
            "om_recall",
            "om_conversations",
            "om_diagnostic_trace",
          ],
          allowedScopes: expect.arrayContaining([
            "all-apps",
            "source:antigravity",
            "source:antigravity-cli",
          ]),
        },
      ],
    );
    expect(JSON.parse(output)).toMatchObject({
      command: "apply",
      host_id: "antigravity",
      operation: "authorizeCredential",
      result: { authorized: true, credentialOnly: true },
    });
  });

  it("supports host uninstall --yes without --approve, --cloud-only fallback, and renders previewUninstall hint correctly", async () => {
    const cloudUrl = "http://127.0.0.1:8020";
    writeCredential("hmd_active", cloudUrl);
    const putCalls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        putCalls.push({
          url: String(url),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(null, { status: 204 });
      }),
    );

    const codeYes = await run(
      ["host", "uninstall", "--host", "codex", "--yes", "--json"],
      {
        HOME: root,
        ONE_MEMORY_HOST_HOME: root,
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_TEST_ISOLATED: "1",
      },
    );
    expect(codeYes).toBe(0);
    expect(readHost).toHaveBeenCalledWith(dataDir, "codex", "previewUninstall");
    expect(readHost).toHaveBeenCalledWith(dataDir, "codex", "uninstall", [fingerprint]);
    expect(putCalls).toContainEqual({
      url: `${cloudUrl}/api/v1/devices/self/hosts/codex`,
      body: { status: "off" },
    });

    putCalls.length = 0;
    const codeCloudOnly = await run(
      ["host", "uninstall", "--host", "cursor", "--cloud-only", "--json"],
      {
        HOME: root,
        ONE_MEMORY_HOST_HOME: root,
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_TEST_ISOLATED: "1",
      },
    );
    expect(codeCloudOnly).toBe(0);
    expect(putCalls).toEqual([
      {
        url: `${cloudUrl}/api/v1/devices/self/hosts/cursor`,
        body: { status: "off" },
      },
    ]);

    const hintText = renderHostText({
      schema_version: 1,
      product: "memcloud",
      command: "status",
      host_id: "codex",
      operation: "previewUninstall",
      result: { fingerprint },
    });
    expect(hintText).toContain(`host uninstall --host codex --approve ${fingerprint}`);
  });
});
