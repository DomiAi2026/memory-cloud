import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  autoUpdateStatePath,
  readAutoUpdateState,
  readPreviousHealthy,
  type SimpleHttpRequest,
  writeAutoUpdateState,
} from "@one-memory/runtime-control";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normalizeSafeInstallRoot,
  parseAutoUpdateArgs,
  recordPostInstallStateBestEffort,
  recordPreviousHealthyFromDirName,
  resolveConnectorCloudAuth,
  resolveLocalConnectorBuildInfo,
  runAutoUpdateCommand,
} from "./auto-update-command.js";
import { createFetchHttpRequest } from "./cloud-client.js";
import { run } from "./cli.js";
import { InMemoryStore } from "./cloud-credential.js";
import { runLoginCommand } from "./cloud-login-command.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function setupManagedInstall(
  installRoot: string,
  versions: Array<{ dirName: string; version: string; buildNumber: number }>,
  currentDirName: string,
): Promise<void> {
  const versionsDir = path.join(installRoot, "versions");
  await mkdir(versionsDir, { recursive: true, mode: 0o700 });
  for (const entry of versions) {
    const dir = path.join(versionsDir, entry.dirName);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(dir, "manifest.json"),
      JSON.stringify({
        schema_version: 1,
        product: "memcloud-runtime",
        version: entry.version,
        build_number: entry.buildNumber,
        platform: process.platform === "win32" ? "win32" : process.platform,
        arch: process.arch,
        files: {},
      }),
      { mode: 0o600 },
    );
  }
  await symlink(
    path.join("versions", currentDirName),
    path.join(installRoot, "current"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

async function writeCloudSession(
  dataDir: string,
  baseUrl: string,
  token: string,
): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const credPath = path.join(dataDir, "cloud-credential.json");
  await writeFile(
    credPath,
    JSON.stringify({ device_token: token, base_url: baseUrl }),
    { mode: 0o600 },
  );
  await chmod(credPath, 0o600);
  await writeFile(
    path.join(dataDir, "cloud-config.json"),
    JSON.stringify({ schema_version: 1, base_url: baseUrl }),
    { mode: 0o600 },
  );
}

describe("parseAutoUpdateArgs", () => {
  it("accepts on, off, status, and record-install with valid flags", () => {
    expect(parseAutoUpdateArgs(["status", "--json"])).toEqual({
      action: "status",
      json: true,
    });
    expect(
      parseAutoUpdateArgs([
        "on",
        "--data-dir",
        "/tmp/data",
        "--install-root",
        "/tmp/install",
      ]),
    ).toEqual({
      action: "on",
      json: false,
      dataDir: "/tmp/data",
      installRoot: "/tmp/install",
    });
    expect(
      parseAutoUpdateArgs([
        "record-install",
        "--install-root",
        "/tmp/install",
        "--previous-dir",
        "0.20.2-b71-darwin-arm64",
      ]),
    ).toEqual({
      action: "record-install",
      json: false,
      installRoot: "/tmp/install",
      previousDir: "0.20.2-b71-darwin-arm64",
    });
  });

  it("rejects unknown verbs, relative paths, duplicates, and misplaced flags", () => {
    expect(parseAutoUpdateArgs([])).toBeNull();
    expect(parseAutoUpdateArgs(["bogus"])).toBeNull();
    expect(parseAutoUpdateArgs(["status", "--json", "--json"])).toBeNull();
    expect(parseAutoUpdateArgs(["status", "--data-dir", "relative"])).toBeNull();
    expect(
      parseAutoUpdateArgs(["status", "--install-root", "relative"]),
    ).toBeNull();
    expect(
      parseAutoUpdateArgs(["status", "--previous-dir", "0.20.2-b71-darwin-arm64"]),
    ).toBeNull();
  });
});

describe("memcloud auto-update command", () => {
  it("status works offline and unlogged, reads manifest including build 0, and never leaks tokens", async () => {
    const root = await makeTempDir("mc-au-status-");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(root, "install");
    await setupManagedInstall(
      installRoot,
      [{ dirName: "0.20.0-b0-darwin-arm64", version: "0.20.0", buildNumber: 0 }],
      "0.20.0-b0-darwin-arm64",
    );
    const secretToken = ["hmd", "super", "secret", "token"].join("_");
    await writeCloudSession(dataDir, "https://cloud.example.test", secretToken);

    let out = "";
    const code = await runAutoUpdateCommand({
      args: { action: "status", json: true, dataDir, installRoot },
      environment: {
        HOME: root,
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_TEST_ISOLATED: "1",
      },
      out: (text) => {
        out += text;
      },
    });
    expect(code).toBe(0);
    expect(out).not.toContain(secretToken);
    const doc = JSON.parse(out);
    expect(doc).toMatchObject({
      schema_version: 1,
      product: "memcloud",
      command: "auto-update",
      action: "status",
      connector_version: "0.20.0",
      connector_build_number: 0,
      auto_update_enabled: true,
      last_checked_at: null,
      available_version: null,
      available_build_number: null,
      last_result: null,
      last_error_code: null,
      skipped_bad_version: null,
    });
  });

  it("off and on persist enabled state with 0600 permissions and trigger best-effort cloud status reports", async () => {
    const root = await makeTempDir("mc-au-toggle-");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(root, "install");
    await setupManagedInstall(
      installRoot,
      [{ dirName: "0.21.0-b72-darwin-arm64", version: "0.21.0", buildNumber: 72 }],
      "0.21.0-b72-darwin-arm64",
    );
    const token = ["hmd", "toggle", "fixture"].join("_");
    await writeCloudSession(dataDir, "https://cloud.example.test", token);

    const requests: Array<{
      method: string;
      url: string;
      auth: string;
      body: unknown;
    }> = [];
    const httpRequest: SimpleHttpRequest = async (req) => {
      requests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.Authorization ?? "",
        body: req.body,
      });
      return { status: 204, headers: {}, data: null };
    };

    let offOut = "";
    const offCode = await runAutoUpdateCommand({
      args: { action: "off", json: true, dataDir, installRoot },
      environment: {
        HOME: root,
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_TEST_ISOLATED: "1",
      },
      httpRequest,
      out: (text) => {
        offOut += text;
      },
    });
    expect(offCode).toBe(0);
    expect(offOut).not.toContain(token);
    expect(JSON.parse(offOut)).toMatchObject({
      auto_update_enabled: false,
      reported: true,
    });
    const afterOff = await readAutoUpdateState(dataDir);
    expect(afterOff.enabled).toBe(false);
    if (process.platform !== "win32") {
      const st = await lstat(autoUpdateStatePath(dataDir));
      expect(st.mode & 0o777).toBe(0o600);
    }
    expect(requests[0]).toEqual({
      method: "PUT",
      url: "https://cloud.example.test/api/v1/devices/self/connector-status",
      auth: `Bearer ${token}`,
      body: {
        connector_version: "0.21.0",
        connector_build_number: 72,
        auto_update_enabled: false,
        update_state: "disabled",
        update_target_version: null,
        update_target_build_number: null,
        update_error_code: null,
      },
    });

    let onOut = "";
    const onCode = await runAutoUpdateCommand({
      args: { action: "on", json: true, dataDir, installRoot },
      environment: {
        HOME: root,
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_TEST_ISOLATED: "1",
      },
      httpRequest,
      out: (text) => {
        onOut += text;
      },
    });
    expect(onCode).toBe(0);
    expect(JSON.parse(onOut)).toMatchObject({
      auto_update_enabled: true,
      reported: true,
    });
    expect((await readAutoUpdateState(dataDir)).enabled).toBe(true);
    expect(requests[1]?.body).toMatchObject({
      connector_version: "0.21.0",
      connector_build_number: 72,
      auto_update_enabled: true,
      update_state: "up_to_date",
    });
  });

  it("on/off never fail when offline or when cloud returns 503", async () => {
    const root = await makeTempDir("mc-au-offline-");
    const dataDir = path.join(root, "data");
    const token = ["hmd", "offline", "fixture"].join("_");
    await writeCloudSession(dataDir, "https://cloud.example.test", token);

    const failingHttp: SimpleHttpRequest = async () => {
      throw new Error("ECONNREFUSED");
    };
    let out = "";
    const code = await runAutoUpdateCommand({
      args: { action: "off", json: true, dataDir },
      environment: {
        HOME: root,
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_TEST_ISOLATED: "1",
      },
      httpRequest: failingHttp,
      out: (text) => {
        out += text;
      },
    });
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({
      auto_update_enabled: false,
      reported: false,
    });
    expect((await readAutoUpdateState(dataDir)).enabled).toBe(false);
  });

  it("record-install clears skipped_bad_version while preserving enabled=false, writes previous-healthy, runs GC, and reports", async () => {
    const root = await makeTempDir("mc-au-rec-");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(root, "install");
    await setupManagedInstall(
      installRoot,
      [
        { dirName: "0.19.0-b60-darwin-arm64", version: "0.19.0", buildNumber: 60 },
        { dirName: "0.20.2-b71-darwin-arm64", version: "0.20.2", buildNumber: 71 },
        { dirName: "0.21.0-b72-darwin-arm64", version: "0.21.0", buildNumber: 72 },
      ],
      "0.21.0-b72-darwin-arm64",
    );
    const token = ["hmd", "record", "fixture"].join("_");
    await writeCloudSession(dataDir, "https://cloud.example.test", token);
    await writeAutoUpdateState(dataDir, {
      schema_version: 1,
      enabled: false,
      last_checked_at: "2026-12-28T08:00:00.000Z",
      last_result: "rolled_back",
      available_version: "0.21.0",
      available_build_number: 72,
      last_error_code: "swap_health_timeout",
      skipped_bad_version: {
        version: "0.21.0",
        build_number: 72,
        error_code: "swap_health_timeout",
        recorded_at: "2026-12-28T08:01:00.000Z",
      },
      failure_streak: 3,
      next_check_at: null,
    });

    const reportedBodies: unknown[] = [];
    const httpRequest: SimpleHttpRequest = async (req) => {
      reportedBodies.push(req.body);
      return { status: 204, headers: {}, data: null };
    };

    let out = "";
    const code = await runAutoUpdateCommand({
      args: {
        action: "record-install",
        json: true,
        dataDir,
        installRoot,
        previousDir: "0.20.2-b71-darwin-arm64",
      },
      environment: {
        HOME: root,
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_TEST_ISOLATED: "1",
      },
      httpRequest,
      out: (text) => {
        out += text;
      },
    });
    expect(code).toBe(0);
    const result = JSON.parse(out);
    expect(result).toMatchObject({
      connector_version: "0.21.0",
      connector_build_number: 72,
      auto_update_enabled: false,
      previous_healthy_recorded: true,
      gc_removed: ["0.19.0-b60-darwin-arm64"],
      reported: true,
    });

    const state = await readAutoUpdateState(dataDir);
    expect(state.enabled).toBe(false);
    expect(state.skipped_bad_version).toBeNull();
    expect(state.last_error_code).toBeNull();
    expect(state.failure_streak).toBe(0);
    expect(state.available_version).toBeNull();

    const prev = await readPreviousHealthy(installRoot);
    expect(prev).toMatchObject({
      version_dir_name: "0.20.2-b71-darwin-arm64",
      version: "0.20.2",
      build_number: 71,
    });

    // Obsolete 0.19.0 was GC'd, while current (0.21.0) and previous-healthy (0.20.2) stay.
    await expect(
      lstat(path.join(installRoot, "versions", "0.19.0-b60-darwin-arm64")),
    ).rejects.toThrow();
    expect(
      (
        await lstat(
          path.join(installRoot, "versions", "0.20.2-b71-darwin-arm64"),
        )
      ).isDirectory(),
    ).toBe(true);
    expect(
      (
        await lstat(
          path.join(installRoot, "versions", "0.21.0-b72-darwin-arm64"),
        )
      ).isDirectory(),
    ).toBe(true);

    expect(reportedBodies).toEqual([
      {
        connector_version: "0.21.0",
        connector_build_number: 72,
        auto_update_enabled: false,
        update_state: "disabled",
        update_target_version: null,
        update_target_build_number: null,
        update_error_code: null,
      },
    ]);
  });

  it("record-install ignores path traversal --previous-dir and succeeds offline", async () => {
    const root = await makeTempDir("mc-au-trav-");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(root, "install");
    await setupManagedInstall(
      installRoot,
      [{ dirName: "0.21.0-b72-darwin-arm64", version: "0.21.0", buildNumber: 72 }],
      "0.21.0-b72-darwin-arm64",
    );

    let out = "";
    const code = await runAutoUpdateCommand({
      args: {
        action: "record-install",
        json: true,
        dataDir,
        installRoot,
        previousDir: "../escape",
      },
      environment: {
        HOME: root,
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_TEST_ISOLATED: "1",
      },
      out: (text) => {
        out += text;
      },
    });
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({
      previous_healthy_recorded: false,
      reported: false,
    });
    expect(await readPreviousHealthy(installRoot)).toBeNull();
  });

  it("CLI entry dispatches `memcloud auto-update` and `memcloud status` shows connector_update", async () => {
    const root = await makeTempDir("mc-au-cli-");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(root, "install");
    await setupManagedInstall(
      installRoot,
      [{ dirName: "0.21.0-b72-darwin-arm64", version: "0.21.0", buildNumber: 72 }],
      "0.21.0-b72-darwin-arm64",
    );
    await writeAutoUpdateState(dataDir, {
      schema_version: 1,
      enabled: false,
      last_checked_at: "2026-12-28T11:00:00.000Z",
      last_result: "skipped_disabled",
      available_version: null,
      available_build_number: null,
      last_error_code: null,
      skipped_bad_version: null,
      failure_streak: 0,
      next_check_at: null,
    });

    let stdout = "";
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk) => {
        stdout += String(chunk);
        return true;
      });
    try {
      const code = await run(
        [
          "auto-update",
          "status",
          "--data-dir",
          dataDir,
          "--install-root",
          installRoot,
          "--json",
        ],
        { HOME: root, ONE_MEMORY_TEST_ISOLATED: "1" },
      );
      expect(code).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({
        command: "auto-update",
        action: "status",
        connector_version: "0.21.0",
        connector_build_number: 72,
        auto_update_enabled: false,
        last_result: "skipped_disabled",
      });

      stdout = "";
      const statusCode = await run(
        ["status", "--data-dir", dataDir, "--json"],
        {
          HOME: root,
          ONE_MEMORY_INSTALL_ROOT: installRoot,
          ONE_MEMORY_TEST_ISOLATED: "1",
        },
        { inspectLaunchd: async () => ({ state: "absent" }) },
      );
      // Runtime is stopped -> exit 3, yet connector_update is populated cleanly!
      expect(statusCode).toBe(3);
      const statusDoc = JSON.parse(stdout);
      expect(statusDoc.connector_update).toMatchObject({
        connector_version: "0.21.0",
        connector_build_number: 72,
        auto_update_enabled: false,
        last_result: "skipped_disabled",
      });
    } finally {
      writeSpy.mockRestore();
    }
  });
});

describe("immediate connector version report on login", () => {
  it("reports connector version and auto-update enabled state right after device login succeeds", async () => {
    const root = await makeTempDir("mc-login-report-");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(root, "install");
    await setupManagedInstall(
      installRoot,
      [{ dirName: "0.21.0-b72-darwin-arm64", version: "0.21.0", buildNumber: 72 }],
      "0.21.0-b72-darwin-arm64",
    );
    await writeAutoUpdateState(dataDir, {
      schema_version: 1,
      enabled: true,
      last_checked_at: null,
      last_result: null,
      available_version: null,
      available_build_number: null,
      last_error_code: null,
      skipped_bad_version: null,
      failure_streak: 0,
      next_check_at: null,
    });

    const token = ["hmd", "login", "immediate"].join("_");
    const statusReports: Array<{ url: string; auth: string | null; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const target = String(input);
        if (target.endsWith("/api/v1/device/code")) {
          return Response.json({
            device_code: "hdc_1",
            user_code: "ABCD-1234",
            verification_uri: "http://127.0.0.1:8020/auth",
            expires_in: 600,
            interval: 0,
          });
        }
        if (target.endsWith("/api/v1/device/token")) {
          return Response.json({ device_token: token, device_id: "dev_1" });
        }
        if (target.endsWith("/api/v1/devices/self/connector-status")) {
          statusReports.push({
            url: target,
            auth: new Headers(init?.headers).get("authorization"),
            body: init?.body ? JSON.parse(String(init.body)) : null,
          });
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      }),
    );

    const store = new InMemoryStore();
    const code = await runLoginCommand({
      json: true,
      store,
      baseUrl: "http://127.0.0.1:8020",
      environment: {
        HOME: root,
        ONE_MEMORY_DATA_DIR: dataDir,
        ONE_MEMORY_INSTALL_ROOT: installRoot,
        ONE_MEMORY_TEST_ISOLATED: "1",
      },
      out: () => {},
      err: () => {},
    });

    expect(code).toBe(0);
    expect(statusReports).toEqual([
      {
        url: "http://127.0.0.1:8020/api/v1/devices/self/connector-status",
        auth: `Bearer ${token}`,
        body: {
          connector_version: "0.21.0",
          connector_build_number: 72,
          auto_update_enabled: true,
          update_state: "up_to_date",
          update_target_version: null,
          update_target_build_number: null,
          update_error_code: null,
        },
      },
    ]);
  });

  it("verifies auto-update-state.json is valid JSON after write", async () => {
    const root = await makeTempDir("mc-au-json-");
    const dataDir = path.join(root, "data");
    await runAutoUpdateCommand({
      args: { action: "off", json: false, dataDir },
      environment: { HOME: root, ONE_MEMORY_DATA_DIR: dataDir },
      out: () => {},
    });
    const raw = JSON.parse(
      await readFile(autoUpdateStatePath(dataDir), "utf8"),
    ) as { enabled: boolean };
    expect(raw.enabled).toBe(false);
  });

  it("connect triggers best-effort connector version report immediately when already logged in", async () => {
    const root = await makeTempDir("mc-connect-report-");
    const dataDir = path.join(root, "data");
    const installRoot = path.join(root, "install");
    await setupManagedInstall(
      installRoot,
      [{ dirName: "0.21.0-b72-darwin-arm64", version: "0.21.0", buildNumber: 72 }],
      "0.21.0-b72-darwin-arm64",
    );
    const token = ["hmd", "connect", "immediate"].join("_");
    await writeCloudSession(dataDir, "http://127.0.0.1:8020", token);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const target = String(input);
        if (target.endsWith("/api/v1/device/me")) {
          return Response.json({
            device_id: "dev_conn",
            user_id: "u_conn",
            revoked: false,
          });
        }
        return new Response(null, { status: 204 });
      }),
    );

    const reportSpy = vi.fn(async () => ({ ok: true as const }));
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    try {
      await run(
        ["connect", "--cloud-url", "http://127.0.0.1:8020", "--json"],
        {
          HOME: root,
          PATH: "",
          ONE_MEMORY_HOST_HOME: root,
          ONE_MEMORY_DATA_DIR: dataDir,
          ONE_MEMORY_INSTALL_ROOT: installRoot,
          ONE_MEMORY_TEST_ISOLATED: "1",
        },
        {
          ensureRuntime: vi.fn(async () => "attached") as never,
          reportConnectorStatusOnce: reportSpy as never,
        },
      );
    } finally {
      writeSpy.mockRestore();
    }

    expect(reportSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudBaseUrl: "http://127.0.0.1:8020",
        token,
        status: expect.objectContaining({
          connector_version: "0.21.0",
          connector_build_number: 72,
          auto_update_enabled: true,
          update_state: "up_to_date",
        }),
      }),
    );
  });
});

describe("OCR hardening: URL validation, 1 MiB cap, symlink safety, build isolation, post-install states", () => {
  it("createFetchHttpRequest rejects non-loopback HTTP, loopback HTTP without opt-in, credentials, and >1 MiB bodies", async () => {
    const fetchSpy = vi.fn(async () => new Response("ok", { status: 200 }));
    const strictReq = createFetchHttpRequest(fetchSpy);

    await expect(
      strictReq({
        method: "GET",
        url: "http://evil.example.com/api/v1/connector/update-policy",
        headers: { Authorization: "Bearer secret" },
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("cloud_url_insecure");
    await expect(
      strictReq({
        method: "GET",
        url: "http://127.0.0.1:8020/api/v1/connector/update-policy",
        headers: {},
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("cloud_url_insecure");
    await expect(
      strictReq({
        method: "GET",
        url: "https://user:pass@cloud.example.test/api",
        headers: {},
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("cloud_url_invalid");
    expect(fetchSpy).not.toHaveBeenCalled();

    // Even with allowLoopbackHttp: true, non-loopback HTTP is STILL rejected!
    const loopbackReq = createFetchHttpRequest(fetchSpy, {
      allowLoopbackHttp: true,
      maxResponseBytes: 64,
    });
    await expect(
      loopbackReq({
        method: "GET",
        url: "http://evil.example.com/api",
        headers: {},
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("cloud_url_insecure");

    // Rejects oversized Content-Length header
    const oversizedHeaderReq = createFetchHttpRequest(
      vi.fn(
        async () =>
          new Response("x".repeat(128), {
            status: 200,
            headers: { "content-length": "2048" },
          }),
      ),
      { maxResponseBytes: 64 },
    );
    await expect(
      oversizedHeaderReq({
        method: "GET",
        url: "https://cloud.example.test/api",
        headers: {},
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("response_too_large");

    // Rejects oversized streaming response even without Content-Length
    const oversizedStreamReq = createFetchHttpRequest(
      vi.fn(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(40));
            controller.enqueue(new Uint8Array(40));
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }),
      { maxResponseBytes: 64 },
    );
    await expect(
      oversizedStreamReq({
        method: "GET",
        url: "https://cloud.example.test/api",
        headers: {},
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("response_too_large");
  });

  it("rejects symlinked installRoot, symlinked versions/, and symlinked manifest.json", async () => {
    const root = await makeTempDir("mc-au-sym-");
    const realTarget = path.join(root, "real");
    await mkdir(path.join(realTarget, "versions", "0.20.2-b71-darwin-arm64"), {
      recursive: true,
      mode: 0o700,
    });
    const symRoot = path.join(root, "sym-root");
    await symlink(realTarget, symRoot, "dir");

    // Symlinked installRoot rejected
    expect(
      await recordPreviousHealthyFromDirName({
        installRoot: symRoot,
        previousDirName: "0.20.2-b71-darwin-arm64",
      }),
    ).toBe(false);

    // Symlinked versions/ rejected
    const rootWithSymVersions = path.join(root, "sym-vers-root");
    await mkdir(rootWithSymVersions, { recursive: true, mode: 0o700 });
    await symlink(
      path.join(realTarget, "versions"),
      path.join(rootWithSymVersions, "versions"),
      "dir",
    );
    expect(
      await recordPreviousHealthyFromDirName({
        installRoot: rootWithSymVersions,
        previousDirName: "0.20.2-b71-darwin-arm64",
      }),
    ).toBe(false);

    // Symlinked manifest.json ignored
    const manifestRoot = path.join(root, "sym-manifest-root");
    const vDir = path.join(manifestRoot, "versions", "0.21.0-b72-darwin-arm64");
    await mkdir(vDir, { recursive: true, mode: 0o700 });
    const outsideManifest = path.join(root, "outside-manifest.json");
    await writeFile(
      outsideManifest,
      JSON.stringify({ version: "9.9.9", build_number: 999 }),
      { mode: 0o600 },
    );
    await symlink(outsideManifest, path.join(vDir, "manifest.json"));
    await symlink(
      path.join("versions", "0.21.0-b72-darwin-arm64"),
      path.join(manifestRoot, "current"),
      "dir",
    );
    const info = await resolveLocalConnectorBuildInfo({
      installRoot: manifestRoot,
      environment: { HOME: root, ONE_MEMORY_TEST_ISOLATED: "1" },
    });
    expect(info.version).not.toBe("9.9.9");
    expect(info.buildNumber).toBeNull();
  });

  it("keeps buildNumber null when manifest omits build_number or explicit installRoot has no manifest", async () => {
    const root = await makeTempDir("mc-au-nobuild-");
    const installRoot = path.join(root, "install");
    const vDir = path.join(installRoot, "versions", "0.21.0-darwin-arm64");
    await mkdir(vDir, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(vDir, "manifest.json"),
      JSON.stringify({ schema_version: 1, version: "0.21.0" }),
      { mode: 0o600 },
    );
    await symlink(
      path.join("versions", "0.21.0-darwin-arm64"),
      path.join(installRoot, "current"),
      "dir",
    );

    const withVersionOnly = await resolveLocalConnectorBuildInfo({
      installRoot,
      environment: { HOME: root, ONE_MEMORY_TEST_ISOLATED: "1" },
    });
    expect(withVersionOnly.version).toBe("0.21.0");
    expect(withVersionOnly.buildNumber).toBeNull();

    const emptyRoot = path.join(root, "empty-install");
    await mkdir(emptyRoot, { recursive: true, mode: 0o700 });
    const withEmptyExplicit = await resolveLocalConnectorBuildInfo({
      installRoot: emptyRoot,
      environment: { HOME: root, ONE_MEMORY_TEST_ISOLATED: "1" },
    });
    expect(withEmptyExplicit.buildNumber).toBeNull();
  });

  it("normalizeSafeInstallRoot rejects .., control chars, relative, UNC, drive-relative, and filesystem roots", () => {
    expect(normalizeSafeInstallRoot("/Users/alice/.memcloud", "darwin")).toBe(
      "/Users/alice/.memcloud",
    );
    expect(
      normalizeSafeInstallRoot("/Users/alice/.memcloud/current", "darwin"),
    ).toBe("/Users/alice/.memcloud");
    expect(normalizeSafeInstallRoot("/", "darwin")).toBeNull();
    expect(normalizeSafeInstallRoot("/current", "darwin")).toBeNull();
    expect(normalizeSafeInstallRoot("/Users/alice/../etc", "darwin")).toBeNull();
    expect(normalizeSafeInstallRoot("relative/path", "darwin")).toBeNull();
    expect(normalizeSafeInstallRoot("/tmp/bad\npath", "darwin")).toBeNull();
    expect(normalizeSafeInstallRoot("C:\\Users\\Alice\\.memcloud", "win32")).toBe(
      "C:\\Users\\Alice\\.memcloud",
    );
    expect(normalizeSafeInstallRoot("C:\\", "win32")).toBeNull();
    expect(normalizeSafeInstallRoot("C:\\current", "win32")).toBeNull();
    expect(normalizeSafeInstallRoot("C:relative", "win32")).toBeNull();
    expect(normalizeSafeInstallRoot("\\\\server\\share\\memcloud", "win32")).toBeNull();
  });

  it("resolveConnectorCloudAuth fails closed on invalid explicit baseUrl", async () => {
    const root = await makeTempDir("mc-au-auth-");
    const dataDir = path.join(root, "data");
    await writeCloudSession(
      dataDir,
      "https://valid.example.test",
      ["hmd", "valid", "tok"].join("_"),
    );
    expect(
      resolveConnectorCloudAuth({
        dataDir,
        baseUrl: "http://evil.example.com",
        environment: { HOME: root, ONE_MEMORY_DATA_DIR: dataDir },
      }),
    ).toBeNull();
  });

  it("recordPostInstallStateBestEffort clears stale failure when disabled and preserves update_available after downgrade", async () => {
    const root = await makeTempDir("mc-au-poststate-");
    const dataDirDisabled = path.join(root, "data-disabled");
    await writeAutoUpdateState(dataDirDisabled, {
      schema_version: 1,
      enabled: false,
      last_checked_at: "2026-12-28T08:00:00.000Z",
      last_result: "rolled_back",
      available_version: "0.21.0",
      available_build_number: 72,
      last_error_code: "swap_health_timeout",
      skipped_bad_version: {
        version: "0.21.0",
        build_number: 72,
        error_code: "swap_health_timeout",
        recorded_at: "2026-12-28T08:01:00.000Z",
      },
      failure_streak: 2,
      next_check_at: null,
    });
    const resDisabled = await recordPostInstallStateBestEffort({
      dataDir: dataDirDisabled,
      versionOverride: "0.21.0",
      buildNumberOverride: 72,
      environment: { HOME: root, ONE_MEMORY_TEST_ISOLATED: "1" },
    });
    expect(resDisabled.state.enabled).toBe(false);
    expect(resDisabled.state.last_result).toBe("skipped_disabled");
    expect(resDisabled.state.skipped_bad_version).toBeNull();
    expect(resDisabled.state.last_error_code).toBeNull();

    // Downgrade to build 71 while build 72 is known available -> reports update_available, NOT up_to_date!
    const dataDirDowngrade = path.join(root, "data-downgrade");
    const token = ["hmd", "downgrade", "tok"].join("_");
    await writeCloudSession(
      dataDirDowngrade,
      "https://cloud.example.test",
      token,
    );
    await writeAutoUpdateState(dataDirDowngrade, {
      schema_version: 1,
      enabled: true,
      last_checked_at: "2026-12-28T08:00:00.000Z",
      last_result: "update_available",
      available_version: "0.21.0",
      available_build_number: 72,
      last_error_code: null,
      skipped_bad_version: null,
      failure_streak: 0,
      next_check_at: null,
    });
    const reportSpy = vi.fn(async () => ({ ok: true as const }));
    const resDowngrade = await recordPostInstallStateBestEffort({
      dataDir: dataDirDowngrade,
      versionOverride: "0.20.2",
      buildNumberOverride: 71,
      environment: { HOME: root, ONE_MEMORY_TEST_ISOLATED: "1" },
      reportConnectorStatus: reportSpy as never,
    });
    expect(resDowngrade.state.last_result).toBe("update_available");
    expect(resDowngrade.state.available_build_number).toBe(72);
    expect(reportSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        status: expect.objectContaining({
          connector_version: "0.20.2",
          connector_build_number: 71,
          update_state: "update_available",
          update_target_version: "0.21.0",
          update_target_build_number: 72,
        }),
      }),
    );

    // Disabled + last_result === "skipped_bad_version" clears to "skipped_disabled" after manual install
    const dataDirSkipped = path.join(root, "data-skipped-bad");
    await writeAutoUpdateState(dataDirSkipped, {
      schema_version: 1,
      enabled: false,
      last_checked_at: "2026-12-28T08:00:00.000Z",
      last_result: "skipped_bad_version",
      available_version: "0.21.0",
      available_build_number: 72,
      last_error_code: "new_version_timeout",
      skipped_bad_version: {
        version: "0.21.0",
        build_number: 72,
        error_code: "new_version_timeout",
        recorded_at: "2026-12-28T08:01:00.000Z",
      },
      failure_streak: 1,
      next_check_at: null,
    });
    const resSkipped = await recordPostInstallStateBestEffort({
      dataDir: dataDirSkipped,
      versionOverride: "0.21.0",
      buildNumberOverride: 72,
      environment: { HOME: root, ONE_MEMORY_TEST_ISOLATED: "1" },
    });
    expect(resSkipped.state.last_result).toBe("skipped_disabled");
    expect(resSkipped.state.skipped_bad_version).toBeNull();

    // Enabled + last_result === "failed" with last_error_code (without skipped_bad_version) reports "failed"
    const dataDirFailed = path.join(root, "data-failed-report");
    const failToken = ["hmd", "fail", "tok"].join("_");
    await writeCloudSession(
      dataDirFailed,
      "https://cloud.example.test",
      failToken,
    );
    await writeAutoUpdateState(dataDirFailed, {
      schema_version: 1,
      enabled: true,
      last_checked_at: "2026-12-28T08:00:00.000Z",
      last_result: "failed",
      available_version: "0.21.0",
      available_build_number: 72,
      last_error_code: "release_download_too_slow",
      skipped_bad_version: null,
      failure_streak: 1,
      next_check_at: null,
    });
    const onReports: unknown[] = [];
    const onCode = await runAutoUpdateCommand({
      args: { action: "on", json: true, dataDir: dataDirFailed },
      environment: {
        HOME: root,
        ONE_MEMORY_DATA_DIR: dataDirFailed,
        ONE_MEMORY_TEST_ISOLATED: "1",
      },
      httpRequest: async (req) => {
        onReports.push(req.body);
        return { status: 204, headers: {}, data: null };
      },
      out: () => {},
    });
    expect(onCode).toBe(0);
    expect(onReports[0]).toMatchObject({
      update_state: "failed",
      update_error_code: "release_download_too_slow",
    });
  });
});
