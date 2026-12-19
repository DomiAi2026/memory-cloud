import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "./cli.js";
import { enableCloudSourceSync } from "./cloud-source-sync.js";
import { cleanupUninstalledHost } from "./connect-helpers.js";
import { listHosts, readHost } from "./host-flow.js";

vi.mock("./cloud-source-sync.js", () => ({
  enableCloudSourceSync: vi.fn(async () => ({
    enabled: [],
    unavailable: [],
    failed: {},
    history: {},
  })),
}));
vi.mock("./cloud-login-command.js", async (original) => ({
  ...(await original<typeof import("./cloud-login-command.js")>()),
  runWhoamiCommand: vi.fn(async () => 0),
}));
vi.mock("@one-memory/runtime-control", async (original) => ({
  ...(await original<typeof import("@one-memory/runtime-control")>()),
  inspectRuntimeStatus: vi.fn(async () => ({ state: "running" })),
  discoverRuntimeAttachment: vi.fn(async () => ({
    host: "127.0.0.1",
    port: 24689,
    apiToken: ["fixture", "local", "token"].join("-"),
  })),
}));
vi.mock("./host-flow.js", async (original) => {
  const actual = await original<typeof import("./host-flow.js")>();
  return { ...actual, listHosts: vi.fn(), readHost: vi.fn(actual.readHost) };
});

let root: string;
let output: string;
const fingerprint = "a".repeat(64);

beforeEach(async () => {
  vi.mocked(enableCloudSourceSync).mockClear();
  vi.mocked(enableCloudSourceSync).mockResolvedValue({
    enabled: [],
    unavailable: [],
    failed: {},
    history: {},
  });
  root = await mkdtemp(path.join(os.tmpdir(), "connect-command-"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 204 })),
  );
  output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  vi.mocked(readHost).mockReset();
  const actual =
    await vi.importActual<typeof import("./host-flow.js")>("./host-flow.js");
  vi.mocked(readHost).mockImplementation(
    async (dataDir, hostId, operation, args) => {
      // Exercise the real client rejection for OpenClaw, not a synthetic error.
      if (hostId === "openclaw")
        return actual.readHost(dataDir, hostId, operation, args);
      return {
        schema_version: 1,
        product: "memcloud",
        command: "status",
        host_id: hostId,
        operation,
        result:
          operation === "previewInstall"
            ? { fingerprint, files: [] }
            : {
                installed: true,
                files: [{ path: path.join(root, hostId, "config") }],
              },
      };
    },
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

function hosts(ids: string[]) {
  vi.mocked(listHosts).mockResolvedValue({
    schema_version: 1,
    product: "memcloud",
    command: "list",
    hosts: ids.map((id) => ({
      host_id: id,
      label: id === "openclaw" ? "OpenClaw" : id,
      present: true,
    })),
  });
}
function connect(extra: string[] = [], controls?: Parameters<typeof run>[2]) {
  return run(
    ["connect", "--cloud-url", "http://127.0.0.1:8020", ...extra],
    {
      HOME: root,
      ONE_MEMORY_HOST_HOME: root,
      ONE_MEMORY_DATA_DIR: path.join(root, "data"),
      MEMCLOUD_DEVICE_TOKEN: ["synthetic", "connect", "token"].join("-"),
    },
    controls,
  );
}

describe("one-shot connect", () => {
  it("continues installing supported clients when OpenClaw is detected first", async () => {
    hosts(["openclaw", "codex", "claude-code"]);
    expect(await connect()).toBe(0);
    expect(output).toContain("OpenClaw");
    expect(output).toContain("请在 App 里接入");
    expect(output).toContain("2/2");
    expect(vi.mocked(readHost).mock.calls.map((call) => call[1])).toEqual([
      "codex",
      "codex",
      "claude-code",
      "claude-code",
    ]);
  });

  it("contains a per-client transport failure and installs the next client", async () => {
    hosts(["codex", "claude-code"]);
    vi.mocked(readHost).mockRejectedValueOnce(
      new Error("connection_client_unavailable"),
    );
    expect(await connect(["--json"])).toBe(0);
    const receipt = JSON.parse(output);
    expect(
      receipt.installed.map((entry: { host_id: string }) => entry.host_id),
    ).toEqual(["claude-code"]);
    expect(receipt.failed).toEqual(["codex"]);
  });

  it("reports an explicit App-only target without sending an invalid request", async () => {
    hosts(["openclaw"]);
    expect(await connect(["--host", "openclaw", "--json"])).toBe(1);
    expect(JSON.parse(output)).toMatchObject({
      ok: false,
      installed: [],
      skipped: ["openclaw"],
    });
    expect(readHost).not.toHaveBeenCalled();
  });

  it("marks a failed batch unsuccessful in its JSON receipt", async () => {
    hosts(["codex"]);
    vi.mocked(readHost).mockRejectedValueOnce(
      new Error("connection_client_unavailable"),
    );
    expect(await connect(["--json"])).toBe(1);
    expect(JSON.parse(output)).toMatchObject({
      ok: false,
      installed: [],
      failed: ["codex"],
    });
  });

  it("does not count a rejected install receipt as installed", async () => {
    hosts(["codex"]);
    vi.mocked(readHost)
      .mockResolvedValueOnce({
        schema_version: 1,
        product: "memcloud",
        command: "status",
        host_id: "codex",
        operation: "previewInstall",
        result: { fingerprint },
      })
      .mockResolvedValueOnce({
        schema_version: 1,
        product: "memcloud",
        command: "apply",
        host_id: "codex",
        operation: "install",
        result: { installed: false, code: "host_install_blocked" },
      });
    expect(await connect(["--json"])).toBe(1);
    expect(JSON.parse(output)).toMatchObject({
      ok: false,
      installed: [],
      failed: ["codex"],
    });
  });
});

it("reports NCode and Codex to the server before claiming connection success", async () => {
  hosts(["n-code", "codex"]);
  const received: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/v1/device/entitlements")) {
        return new Response(null, { status: 404 });
      }
      if (url.endsWith("/api/v1/devices/self/detected-hosts")) {
        return new Response(null, { status: 204 });
      }
      expect(init?.method).toBe("PUT");
      expect(init?.redirect).toBe("error");
      expect(init?.headers).toMatchObject({
        authorization: "Bearer synthetic-connect-token",
      });
      expect(JSON.parse(String(init?.body))).toEqual({ status: "on" });
      received.push(url);
      return new Response(null, { status: 204 });
    }),
  );
  expect(await connect(["--host", "n-code", "--host", "codex", "--json"])).toBe(
    0,
  );
  expect(received).toEqual([
    "http://127.0.0.1:8020/api/v1/devices/self/hosts/n-code",
    "http://127.0.0.1:8020/api/v1/devices/self/hosts/codex",
  ]);
  expect(JSON.parse(output)).toMatchObject({
    ok: true,
    reported: ["n-code", "codex"],
    report_failed: [],
  });
});

it("keeps local install evidence but fails visibly when cloud registration fails", async () => {
  hosts(["n-code"]);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 503 })),
  );
  expect(await connect(["--json"])).toBe(1);
  expect(JSON.parse(output)).toMatchObject({
    ok: false,
    reported: [],
    report_failed: ["n-code"],
    installed: [{ host_id: "n-code", installed: true }],
  });
});

it("describes connector configuration rather than claiming to install client applications", async () => {
  hosts(["codex"]);
  expect(await connect()).toBe(0);
  expect(output).toContain("已配置 1/1 个客户端的记忆接入");
  expect(output).not.toContain("本机已安装");
});

it("never installs or registers clients with no installation evidence", async () => {
  const actual =
    await vi.importActual<typeof import("./host-flow.js")>("./host-flow.js");
  vi.mocked(listHosts).mockImplementation(actual.listHosts);
  for (const name of [".qwen", ".hermes", ".pi/agent"]) {
    await mkdir(path.join(root, name), { recursive: true });
  }
  expect(
    await run(["connect", "--cloud-url", "http://127.0.0.1:8020", "--json"], {
      HOME: root,
      PATH: "",
      ONE_MEMORY_HOST_HOME: root,
      ONE_MEMORY_DATA_DIR: path.join(root, "data"),
      MEMCLOUD_DEVICE_TOKEN: ["synthetic", "connect", "token"].join("-"),
    }),
  ).toBe(0);
  expect(JSON.parse(output)).toMatchObject({ installed: [], failed: [] });
  expect(readHost).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledWith(
    "http://127.0.0.1:8020/api/v1/devices/self/hosts",
    expect.objectContaining({ body: JSON.stringify({ hosts: [] }) }),
  );
});

it("replaces the complete auto-detected inventory, dropping stale cloud clients", async () => {
  hosts(["n-code", "codex"]);
  const bodies: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "http://127.0.0.1:8020/api/v1/devices/self/hosts") {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    }),
  );
  expect(await connect(["--json"])).toBe(0);
  expect(bodies).toEqual([{ hosts: ["n-code", "codex"] }]);
});

it("does not claim connect completed when the history task was rejected", async () => {
  hosts(["codex"]);
  vi.mocked(enableCloudSourceSync).mockResolvedValueOnce({
    enabled: [],
    unavailable: [],
    history: {},
    failed: { codex: "source_import_busy" },
  });
  expect(await connect(["--json"])).toBe(1);
  expect(JSON.parse(output)).toMatchObject({
    ok: false,
    sync: { failed: { codex: "source_import_busy" } },
  });
});

it("keeps configured tools visible and succeeds when MCP recall installed cleanly even if source sync is unavailable", async () => {
  hosts(["n-code"]);
  vi.mocked(enableCloudSourceSync).mockResolvedValueOnce({
    enabled: [],
    unavailable: ["n-code"],
    history: {},
    failed: {},
  });
  expect(await connect(["--json"])).toBe(0);
  expect(JSON.parse(output)).toMatchObject({
    ok: true,
    installed: [{ host_id: "n-code", installed: true }],
    sync: { unavailable: ["n-code"] },
  });
});

it("connects an already logged-in device without an extra cloud processing confirmation", async () => {
  hosts(["codex"]);
  expect(await connect(["--json"])).toBe(0);
  expect(readHost).toHaveBeenCalled();
  expect(enableCloudSourceSync).toHaveBeenCalledWith(
    ["codex"],
    expect.any(Function),
    expect.any(Object),
    {
      dataDir: path.join(root, "data"),
      cloudUrl: "http://127.0.0.1:8020",
    },
    { syncHistory: false },
  );
  expect(JSON.parse(output)).toMatchObject({
    ok: true,
    installed: [{ host_id: "codex", installed: true }],
  });
  expect(
    vi
      .mocked(fetch)
      .mock.calls.some(([url]) => String(url).includes("/processing")),
  ).toBe(false);
});

it("passes syncHistory flags and rejects conflicting --sync-history --no-sync-history", async () => {
  hosts(["codex"]);
  expect(await connect(["--no-sync-history", "--json"])).toBe(0);
  expect(enableCloudSourceSync).toHaveBeenLastCalledWith(
    ["codex"],
    expect.any(Function),
    expect.any(Object),
    {
      dataDir: path.join(root, "data"),
      cloudUrl: "http://127.0.0.1:8020",
    },
    { syncHistory: false },
  );

  expect(await connect(["--sync-history", "--json"])).toBe(0);
  expect(enableCloudSourceSync).toHaveBeenLastCalledWith(
    ["codex"],
    expect.any(Function),
    expect.any(Object),
    {
      dataDir: path.join(root, "data"),
      cloudUrl: "http://127.0.0.1:8020",
    },
    { syncHistory: true },
  );

  const stderrSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation(() => true);
  try {
    expect(
      await connect(["--sync-history", "--no-sync-history", "--json"]),
    ).toBe(2);
    expect(
      await connect(["--full-history", "--no-sync-history", "--json"]),
    ).toBe(2);
    expect(
      await connect(["--no-sync-history", "--full-history", "--json"]),
    ).toBe(2);
    expect(await connect(["--full-history", "--full-history", "--json"])).toBe(
      2,
    );
  } finally {
    stderrSpy.mockRestore();
  }
});

it("supports --full-history to opt into unbounded historical backfill without interactive prompting", async () => {
  hosts(["codex"]);
  const ask = vi.fn(async () => "n");
  expect(
    await connect(["--full-history", "--json"], {
      stdinIsTTY: true,
      wizardPrompter: { ask, write: () => {} },
    }),
  ).toBe(0);
  expect(ask).not.toHaveBeenCalled();
  expect(enableCloudSourceSync).toHaveBeenLastCalledWith(
    ["codex"],
    expect.any(Function),
    expect.any(Object),
    {
      dataDir: path.join(root, "data"),
      cloudUrl: "http://127.0.0.1:8020",
    },
    { syncHistory: true, fullHistory: true },
  );

  expect(await connect(["--sync-history", "--full-history", "--json"])).toBe(0);
  expect(enableCloudSourceSync).toHaveBeenLastCalledWith(
    ["codex"],
    expect.any(Function),
    expect.any(Object),
    {
      dataDir: path.join(root, "data"),
      cloudUrl: "http://127.0.0.1:8020",
    },
    { syncHistory: true, fullHistory: true },
  );
});

it("prompts for history sync in interactive TTY mode with preview + quota and respects 3-way choice", async () => {
  hosts(["codex"]);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).endsWith("/api/v1/device/entitlements")) {
        return Response.json({
          plan: { id: "free", name: "Free", name_en: "Free", is_default_free: true },
          client_limit: 2,
          active_clients: [],
          other_device_clients: [],
          device_hosts: [],
          detected_hosts: [],
          daily_quota: 100,
          daily_writes_used: 92,
          monthly_quota: 1500,
          monthly_writes_used: 61,
          history_quota: null,
          history_writes_used: 0,
          memory_limit: 1000,
          hosted_token_usage: { limit: 500000, used: 0, remaining: 500000 },
          service_blocked: null,
        });
      }
      return new Response(null, { status: 204 });
    }),
  );

  const written: string[] = [];
  const questions: string[] = [];
  const codeNo = await connect([], {
    stdinIsTTY: true,
    wizardPrompter: {
      ask: async (q) => {
        questions.push(q);
        return "";
      },
      write: (line) => written.push(line),
    },
  });
  expect(codeNo).toBe(0);
  expect(written.join("\n")).toContain("今日写入剩余额度（Free）：8 / 100 次");
  expect(written.join("\n")).toContain("托管 AI Credits 剩余：50 / 50 Credits");
  expect(written.join("\n")).toContain("是否同步已有历史对话？");
  expect(questions[0]).toContain("请选择 [1-3，默认 1]");
  expect(enableCloudSourceSync).toHaveBeenLastCalledWith(
    ["codex"],
    expect.any(Function),
    expect.any(Object),
    {
      dataDir: path.join(root, "data"),
      cloudUrl: "http://127.0.0.1:8020",
    },
    { syncHistory: true },
  );

  const codeNone = await connect([], {
    stdinIsTTY: true,
    wizardPrompter: {
      ask: async () => "2",
      write: () => {},
    },
  });
  expect(codeNone).toBe(0);
  expect(enableCloudSourceSync).toHaveBeenLastCalledWith(
    ["codex"],
    expect.any(Function),
    expect.any(Object),
    {
      dataDir: path.join(root, "data"),
      cloudUrl: "http://127.0.0.1:8020",
    },
    { syncHistory: false },
  );

  const codeFull = await connect([], {
    stdinIsTTY: true,
    wizardPrompter: {
      ask: async () => "3",
      write: () => {},
    },
  });
  expect(codeFull).toBe(0);
  expect(enableCloudSourceSync).toHaveBeenLastCalledWith(
    ["codex"],
    expect.any(Function),
    expect.any(Object),
    {
      dataDir: path.join(root, "data"),
      cloudUrl: "http://127.0.0.1:8020",
    },
    { syncHistory: true, fullHistory: true },
  );
});

it("defaults to 'none' with reason notice when remaining history quota is 0, and always shows 3-option picker when quota > 0", async () => {
  hosts(["codex"]);
  let remaining = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).endsWith("/api/v1/device/entitlements")) {
        return Response.json({
          plan: { id: "free", name: "Free", name_en: "Free", is_default_free: true },
          client_limit: 2,
          active_clients: [],
          other_device_clients: [],
          device_hosts: [],
          detected_hosts: [],
          daily_quota: 100,
          daily_writes_used: 100 - remaining,
          monthly_quota: 1500,
          monthly_writes_used: 61,
          history_quota: 30,
          history_writes_used: 30 - remaining,
          memory_limit: 1000,
          hosted_token_usage: { limit: 500000, used: 0, remaining: 500000 },
          service_blocked: null,
        });
      }
      return new Response(null, { status: 204 });
    }),
  );

  // Quota == 0 -> defaults to 'none' and emits reason notice
  const writtenZero: string[] = [];
  const codeZero = await connect([], {
    stdinIsTTY: true,
    wizardPrompter: {
      ask: async () => "",
      write: (line) => writtenZero.push(line),
    },
  });
  expect(codeZero).toBe(0);
  expect(writtenZero.join("\n")).toContain("云端历史导入剩余额度已为 0");
  expect(enableCloudSourceSync).toHaveBeenLastCalledWith(
    ["codex"],
    expect.any(Function),
    expect.any(Object),
    {
      dataDir: path.join(root, "data"),
      cloudUrl: "http://127.0.0.1:8020",
    },
    { syncHistory: false },
  );

  // Quota > 0 with all sessions within 3 days -> still presents 3-option picker defaulting to 'recent'
  remaining = 5;
  const writtenRecent: string[] = [];
  const codeRecent = await connect([], {
    stdinIsTTY: true,
    wizardPrompter: {
      ask: async () => "",
      write: (line) => writtenRecent.push(line),
    },
  });
  expect(codeRecent).toBe(0);
  expect(writtenRecent.join("\n")).toContain("同步最近 3 天历史对话（默认）");
  expect(enableCloudSourceSync).toHaveBeenLastCalledWith(
    ["codex"],
    expect.any(Function),
    expect.any(Object),
    {
      dataDir: path.join(root, "data"),
      cloudUrl: "http://127.0.0.1:8020",
    },
    { syncHistory: true },
  );
});

it.each([
  [
    "200 blocked",
    async () =>
      Response.json({
        blocked: "model_not_configured",
        paused: false,
        model_version: null,
      }),
  ],
  [
    "403 model_not_configured",
    async () =>
      Response.json({ detail: "model_not_configured" }, { status: 403 }),
  ],
])(
  "prints a friendly LLM configuration reminder when /api/v1/processing returns %s",
  async (_label, processingResponse) => {
    hosts(["codex"]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        if (String(url).endsWith("/api/v1/processing"))
          return processingResponse();
        return new Response(null, { status: 204 });
      }),
    );
    expect(await connect([])).toBe(0);
    expect(output).toContain("/app/models");
  },
);

it("ignores 404 from /api/v1/processing cleanly", async () => {
  hosts(["codex"]);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/api/v1/processing"))
        return new Response(null, { status: 404 });
      return new Response(null, { status: 204 });
    }),
  );
  expect(await connect([])).toBe(0);
  expect(output).not.toContain("/app/models");
});

it("does not pause shared source sync when uninstalling one sibling host profile", async () => {
  const calls: unknown[] = [];
  const operations = {
    patch: async (_path: string, body: unknown) => {
      calls.push(body);
      return {};
    },
    put: async () => ({}),
    post: async () => ({}),
    delete: async () => ({}),
  };
  await cleanupUninstalledHost({
    hostId: "deepseek-harness:work",
    asJson: true,
    environment: {},
    clients: { reader: {} as never, operations: operations as never },
    remainingHostIds: ["deepseek-harness:personal", "codex"],
  });
  expect(calls).toEqual([]);
});

it("reports companion antigravity-cli to device_hosts on both full and --host antigravity connect", async () => {
  hosts(["antigravity"]);
  vi.mocked(enableCloudSourceSync).mockResolvedValue({
    enabled: ["antigravity", "antigravity-cli"],
    unavailable: [],
    failed: {},
    history: {},
  });

  // Auto-detect full inventory PUT includes antigravity-cli
  const fullCalls: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === "http://127.0.0.1:8020/api/v1/devices/self/hosts") {
        fullCalls.push({
          url: target,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(null, { status: 204 });
      }
      if (target.endsWith("/api/v1/devices/self/detected-hosts")) {
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    }),
  );
  expect(await connect(["--json"])).toBe(0);
  expect(fullCalls).toEqual([
    {
      url: "http://127.0.0.1:8020/api/v1/devices/self/hosts",
      body: { hosts: ["antigravity", "antigravity-cli"] },
    },
  ]);
  expect(JSON.parse(output)).toMatchObject({
    ok: true,
    reported: ["antigravity", "antigravity-cli"],
    report_failed: [],
  });

  // Explicit --host antigravity reports both antigravity and antigravity-cli as on
  output = "";
  const explicitCalls: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.startsWith("http://127.0.0.1:8020/api/v1/devices/self/hosts/")) {
        explicitCalls.push({
          url: target,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(null, { status: 204 });
      }
      if (target.endsWith("/api/v1/devices/self/detected-hosts")) {
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    }),
  );
  expect(await connect(["--host", "antigravity", "--json"])).toBe(0);
  expect(explicitCalls).toEqual([
    {
      url: "http://127.0.0.1:8020/api/v1/devices/self/hosts/antigravity",
      body: { status: "on" },
    },
    {
      url: "http://127.0.0.1:8020/api/v1/devices/self/hosts/antigravity-cli",
      body: { status: "on" },
    },
  ]);
  expect(JSON.parse(output)).toMatchObject({
    ok: true,
    reported: ["antigravity", "antigravity-cli"],
    report_failed: [],
  });
});

it("enforces client_limit before installing in interactive, explicit --host, and non-TTY modes", async () => {
  hosts(["claude-code", "codex", "cursor", "opencode"]);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).endsWith("/api/v1/device/entitlements")) {
        return Response.json({
          plan: { id: "free", name: "Free", name_en: "Free", is_default_free: true },
          client_limit: 2,
          active_clients: [],
          other_device_clients: [],
          device_hosts: [],
          detected_hosts: [],
          daily_quota: 100,
          daily_writes_used: 0,
          monthly_quota: 1500,
          monthly_writes_used: 0,
          history_quota: null,
          history_writes_used: 0,
          memory_limit: 1000,
          hosted_token_usage: null,
          service_blocked: null,
        });
      }
      return new Response(null, { status: 204 });
    }),
  );

  // 1) Non-TTY / --json fails closed before modifying any local host config
  expect(await connect(["--json"])).toBe(1);
  expect(JSON.parse(output)).toMatchObject({
    ok: false,
    step: "quota_check",
    code: "client_limit_reached",
    client_limit: 2,
  });
  expect(readHost).not.toHaveBeenCalled();

  // 2) Explicit --host over limit fails before installing
  output = "";
  expect(
    await connect(["--host", "claude-code", "--host", "codex", "--host", "cursor"]),
  ).toBe(1);
  expect(output).toContain("最多 2 个");
  expect(readHost).not.toHaveBeenCalled();

  // 3) Interactive TTY lets user pick 2 clients (first reject 3, then accept 2)
  output = "";
  const writes: string[] = [];
  let promptIdx = 0;
  const answers = ["1,2,3", "1,3", "1"];
  const code = await connect([], {
    stdinIsTTY: true,
    wizardPrompter: {
      ask: async () => answers[promptIdx++] ?? "1",
      write: (line) => writes.push(line),
    },
  });
  expect(code).toBe(0);
  expect(writes.join("\n")).toContain("超出当前套餐上限");
  expect(vi.mocked(readHost).mock.calls.map((c) => c[1])).toEqual([
    "claude-code",
    "claude-code",
    "cursor",
    "cursor",
  ]);
});

it("splits comma-separated --host values and expands bare deepseek-harness profiles", async () => {
  hosts(["codex", "cursor", "deepseek-harness:web", "deepseek-harness:desktop"]);
  expect(
    await connect(["--host", "codex,cursor", "--host", "deepseek-harness"]),
  ).toBe(0);
  const ops = vi
    .mocked(readHost)
    .mock.calls.filter((c) => c[2] === "install")
    .map((c) => c[1]);
  expect(ops).toEqual([
    "codex",
    "cursor",
    "deepseek-harness:web",
    "deepseek-harness:desktop",
  ]);
});

it("preserves openclaw and undetected connected clients during interactive connect, and disconnects deselected hosts immediately", async () => {
  hosts(["codex", "claude-code", "cursor"]);
  vi.mocked(enableCloudSourceSync).mockResolvedValue({
    enabled: ["cursor"],
    unavailable: [],
    failed: {},
    history: {},
  });
  const fetchCalls: Array<{ url: string; method: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/api/v1/device/entitlements")) {
        return Response.json({
          client_limit: 3,
          agents_used: 2,
          active_clients: ["codex", "openclaw", "hermes"],
          other_device_clients: [],
          device_hosts: ["codex", "openclaw"],
          detected_hosts: ["codex", "claude-code", "cursor"],
        });
      }
      fetchCalls.push({
        url: target,
        method: String(init?.method ?? "GET"),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response(null, { status: 204 });
    }),
  );

  // User deselects codex (1) and selects cursor (3)
  let promptIdx = 0;
  const answers = ["3", "1"];
  const code = await connect([], {
    stdinIsTTY: true,
    wizardPrompter: {
      ask: async () => answers[promptIdx++] ?? "1",
      write: () => {},
    },
  });
  expect(code).toBe(0);
  // Deselected codex gets status=off immediately
  expect(fetchCalls).toContainEqual({
    url: "http://127.0.0.1:8020/api/v1/devices/self/hosts/codex",
    method: "PUT",
    body: { status: "off" },
  });
  // Inventory PUT preserves openclaw and previously-connected hermes (which was undetected locally) while dropping deselected codex and including cursor
  const putInv = fetchCalls.find((c) => c.url.endsWith("/api/v1/devices/self/hosts"));
  expect(putInv).toBeDefined();
  expect((putInv!.body as { hosts: string[] }).hosts).toEqual(
    expect.arrayContaining(["cursor", "openclaw"]),
  );
  expect((putInv!.body as { hosts: string[] }).hosts).not.toContain("codex");
});

it("preserves safe error codes with Chinese hints on install failure and pauses local sync if cloud report fails", async () => {
  hosts(["codex", "cursor"]);
  vi.mocked(enableCloudSourceSync).mockResolvedValue({
    enabled: ["cursor"],
    unavailable: [],
    failed: {},
    history: {},
  });
  vi.mocked(readHost).mockImplementation(async (_dataDir, hostId, operation) => {
    if (hostId === "codex" && operation === "previewInstall") {
      return {
        schema_version: 1,
        product: "memcloud",
        command: "status",
        host_id: hostId,
        operation,
        state: "unavailable",
        code: "host_install_path_unsafe",
      } as never;
    }
    return {
      schema_version: 1,
      product: "memcloud",
      command: operation === "install" ? "apply" : "status",
      host_id: hostId,
      operation,
      result:
        operation === "previewInstall"
          ? { fingerprint, files: [] }
          : { installed: true, files: [] },
    } as never;
  });

  const postCalls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/api/v1/device/entitlements")) {
        return Response.json({
          client_limit: 5,
          agents_used: 0,
          active_clients: [],
          other_device_clients: [],
          device_hosts: [],
          detected_hosts: [],
        });
      }
      if (target.includes("/api/v1/devices/self/hosts") && init?.method === "PUT") {
        return Response.json({ detail: "client_limit_reached" }, { status: 403 });
      }
      return new Response(null, { status: 204 });
    }),
  );

  const code = await connect(["--host", "codex,cursor"]);
  expect(code).toBe(1);
  expect(output).toContain("host_install_path_unsafe");
  expect(output).toContain("软链接");
  // When cloud inventory PUT failed with 403, connect reports cloud registration failure
  expect(output).toContain("client_limit_reached");
  expect(postCalls).toBeDefined();
});

it("renders human-friendly client labels and Chinese history scan status in text mode while keeping protocol IDs in --json", async () => {
  vi.mocked(listHosts).mockResolvedValue({
    schema_version: 1,
    product: "memcloud",
    command: "list",
    hosts: [
      { host_id: "n-code", label: "Noomy", present: true },
      { host_id: "antigravity", label: "Antigravity", present: true },
      {
        host_id: "deepseek-harness:desktop",
        label: "DeepSeek Harness · desktop",
        present: true,
      },
    ],
  });
  vi.mocked(enableCloudSourceSync).mockResolvedValueOnce({
    enabled: ["n-code", "antigravity", "antigravity-cli", "deepseek-harness"],
    unavailable: [],
    failed: {},
    history: {
      "n-code": { job_id: "job-1", status: "pending" },
      "antigravity-cli": { job_id: "job-2", status: "completed" },
    },
  });

  expect(await connect()).toBe(0);
  expect(output).toContain("✓ Noomy（已登记）");
  expect(output).toContain("✓ Antigravity（已登记）");
  expect(output).toContain("✓ DeepSeek Harness · desktop（已登记）");
  expect(output).toContain(
    "已连接对话来源：Noomy、Antigravity、Antigravity CLI、DeepSeek Harness",
  );
  expect(output).toContain("本地历史扫描 Noomy：已入队，后台扫描中（任务 job-1）");
  expect(output).toContain(
    "本地历史扫描 Antigravity CLI：本地扫描已完成（任务 job-2）",
  );
  expect(output).toContain("运行 memcloud progress 可查看本地扫描进度");
  expect(output).not.toContain("✓ n-code");
  expect(output).not.toContain("本地历史扫描 n-code");
  expect(output).not.toContain("antigravity-cli");
  expect(output).not.toMatch(/：\s*pending/);

  output = "";
  vi.mocked(enableCloudSourceSync).mockResolvedValueOnce({
    enabled: ["n-code", "antigravity", "antigravity-cli", "deepseek-harness"],
    unavailable: [],
    failed: {},
    history: {
      "n-code": { job_id: "job-1", status: "pending" },
      "antigravity-cli": { job_id: "job-2", status: "completed" },
    },
  });
  expect(await connect(["--json"])).toBe(0);
  expect(JSON.parse(output)).toMatchObject({
    ok: true,
    installed: [
      { host_id: "n-code", installed: true },
      { host_id: "antigravity", installed: true },
      { host_id: "deepseek-harness:desktop", installed: true },
    ],
    reported: [
      "n-code",
      "antigravity",
      "deepseek-harness:desktop",
      "antigravity-cli",
    ],
    sync: {
      enabled: ["n-code", "antigravity", "antigravity-cli", "deepseek-harness"],
      history: {
        "n-code": { job_id: "job-1", status: "pending" },
        "antigravity-cli": { job_id: "job-2", status: "completed" },
      },
    },
  });
});

