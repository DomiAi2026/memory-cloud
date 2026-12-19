import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createSourceChangeHandler } from "./source-change-handler.js";

const closers: Array<() => Promise<void>> = [];
const coreToken = ["synthetic", "runtime", "core", "token"].join("-");
const rootA = `root:v2:${"a".repeat(64)}`;
const rootB = `root:v2:${"b".repeat(64)}`;
const rootC = `root:v2:${"c".repeat(64)}`;

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

function sourceRow(
  sourceId: string,
  rootId: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    source_id: sourceId,
    authorized: true,
    sync_enabled: true,
    root_id: rootId,
    candidate_root_id: rootId,
    grant_revision: 1,
    sync_completeness: "additions_only",
    capabilities: { live_sync: "implemented" },
    ...overrides,
  };
}

async function fixture(sources: Array<Record<string, unknown>>) {
  const state = {
    sources,
    instanceId: "test-runtime-core",
    claudeJob: {
      source_id: "claude-code",
      operation: "sync",
      status: "completed",
      errors: 0,
    },
    notifyReplies: {
      antigravity: {
        status: 200,
        body: {
          accepted: true,
          source_id: "antigravity",
          queued: true,
          job_id: "job-ag-1",
        },
      },
      "antigravity-cli": {
        status: 200,
        body: {
          accepted: true,
          source_id: "antigravity-cli",
          queued: false,
          job_id: null,
        },
      },
    } as Record<string, { status: number; body: Record<string, unknown> }>,
    afterNotify: (_sourceId: string) => {},
  };

  const requests: Array<{
    path?: string;
    method?: string;
    body: string;
    authorization?: string;
  }> = [];

  const server = createServer((request, response) => {
    void (async () => {
      let body = "";
      for await (const chunk of request) body += chunk.toString();
      requests.push({
        path: request.url,
        method: request.method,
        body,
        authorization: request.headers.authorization,
      });
      response.setHeader("Content-Type", "application/json");
      if (request.url === "/api/v1/health") {
        response.end(
          JSON.stringify({
            status: "ok",
            service: "one-memory-core",
            instance_id: state.instanceId,
          }),
        );
        return;
      }
      if (request.url === "/api/v1/sources") {
        response.end(JSON.stringify(state.sources));
        return;
      }
      if (request.url === "/api/v1/sources/claude-code/sync") {
        response.end(JSON.stringify(state.claudeJob));
        return;
      }
      const match = request.url?.match(/^\/api\/v1\/sources\/([^/]+)\/notify$/);
      if (match?.[1] && request.method === "POST") {
        const sid = match[1];
        state.afterNotify(sid);
        const reply = state.notifyReplies[sid];
        if (!reply) {
          response.statusCode = 404;
          response.end("{}");
          return;
        }
        response.statusCode = reply.status;
        response.end(JSON.stringify(reply.body));
        return;
      }
      response.statusCode = 404;
      response.end("{}");
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    state,
    requests,
    handler: createSourceChangeHandler({
      coreBaseUrl: baseUrl,
      coreApiToken: coreToken,
      instanceId: state.instanceId,
    }),
  };
}

describe("runtime-control source-change handler", () => {
  it("notifies claude-code via /notify instead of waiting for a completed /sync job", async () => {
    const f = await fixture([sourceRow("claude-code", rootA)]);
    // A sync that is still running must not read as a failure (the old 409).
    f.state.claudeJob = { ...f.state.claudeJob, status: "running" };
    f.state.notifyReplies["claude-code"] = {
      status: 200,
      body: { accepted: true, source_id: "claude-code", queued: true, job_id: "j" },
    };
    await expect(f.handler.checkSource("claude-code")).resolves.toBeUndefined();
    await expect(
      f.handler.synchronize("claude-code", new AbortController().signal),
    ).resolves.toBeUndefined();
    expect(f.requests.filter((r) => r.method === "POST")).toEqual([
      {
        path: "/api/v1/sources/claude-code/notify",
        method: "POST",
        body: "",
        authorization: `Bearer ${coreToken}`,
      },
    ]);
  });

  it.each(["cursor", "codex", "opencode", "pi", "workbuddy"])(
    "accepts the %s sync-notify host and schedules its incremental scan",
    async (host) => {
      const f = await fixture([sourceRow(host, rootA)]);
      f.state.notifyReplies[host] = {
        status: 200,
        body: { accepted: true, source_id: host, queued: false, job_id: null },
      };
      await expect(f.handler.checkSource(host)).resolves.toBeUndefined();
      await expect(
        f.handler.synchronize(host, new AbortController().signal),
      ).resolves.toBeUndefined();
      expect(
        f.requests.filter((r) => r.method === "POST").map((r) => r.path),
      ).toEqual([`/api/v1/sources/${host}/notify`]);
    },
  );

  it("refuses a host whose source is not authorized for sync", async () => {
    const f = await fixture([sourceRow("cursor", rootA, { sync_enabled: false })]);
    await expect(f.handler.checkSource("cursor")).rejects.toMatchObject({
      code: "source_notification_permission_required",
      status: 403,
    });
    expect(f.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  it("notifies both authorized antigravity and antigravity-cli sources via /notify with zero empty jobs", async () => {
    const f = await fixture([
      sourceRow("antigravity", rootA),
      sourceRow("antigravity-cli", rootB),
    ]);
    await expect(f.handler.checkSource("antigravity")).resolves.toBeUndefined();
    await expect(
      f.handler.synchronize("antigravity", new AbortController().signal),
    ).resolves.toBeUndefined();
    expect(
      f.requests.filter((r) => r.method === "POST").map((r) => r.path),
    ).toEqual([
      "/api/v1/sources/antigravity/notify",
      "/api/v1/sources/antigravity-cli/notify",
    ]);
  });

  it("notifies only the authorized sync-enabled antigravity source when the sibling is inactive", async () => {
    const f = await fixture([
      sourceRow("antigravity", rootA, {
        authorized: false,
        sync_enabled: false,
      }),
      sourceRow("antigravity-cli", rootB),
    ]);
    await expect(f.handler.checkSource("antigravity")).resolves.toBeUndefined();
    await expect(
      f.handler.synchronize("antigravity", new AbortController().signal),
    ).resolves.toBeUndefined();
    expect(
      f.requests.filter((r) => r.method === "POST").map((r) => r.path),
    ).toEqual(["/api/v1/sources/antigravity-cli/notify"]);
  });

  it("refuses antigravity notification when neither source is authorized with sync enabled", async () => {
    const f = await fixture([
      sourceRow("antigravity", rootA, { authorized: false }),
      sourceRow("antigravity-cli", rootB, { sync_enabled: false }),
    ]);
    await expect(f.handler.checkSource("antigravity")).rejects.toMatchObject({
      code: "source_notification_permission_required",
      status: 403,
    });
    await expect(
      f.handler.synchronize("antigravity", new AbortController().signal),
    ).rejects.toMatchObject({
      code: "source_notification_permission_required",
      status: 403,
    });
    expect(f.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  it.each(["root", "revision", "revoked"] as const)(
    "re-verifies antigravity %s after /notify",
    async (mutation) => {
      const f = await fixture([
        sourceRow("antigravity", rootA),
        sourceRow("antigravity-cli", rootB),
      ]);
      f.state.afterNotify = (sid) => {
        if (sid !== "antigravity-cli") return;
        const cli = f.state.sources[1];
        if (!cli) return;
        if (mutation === "root") {
          cli.root_id = rootC;
          cli.candidate_root_id = rootC;
        } else if (mutation === "revision") {
          cli.grant_revision = 2;
        } else {
          cli.authorized = false;
        }
      };
      await expect(
        f.handler.synchronize("antigravity", new AbortController().signal),
      ).rejects.toMatchObject({
        code: "source_notification_permission_changed",
        status: 403,
      });
    },
  );

  it("maps 409 or invalid /notify replies to source_work_unavailable and rejects unmapped hosts", async () => {
    const f = await fixture([sourceRow("antigravity", rootA)]);
    f.state.notifyReplies.antigravity = {
      status: 409,
      body: { error: "busy" },
    };
    await expect(
      f.handler.synchronize("antigravity", new AbortController().signal),
    ).rejects.toMatchObject({
      code: "source_work_unavailable",
      status: 409,
    });

    f.state.notifyReplies.antigravity = {
      status: 200,
      body: {
        accepted: false,
        source_id: "antigravity",
        queued: false,
        job_id: null,
      },
    };
    await expect(
      f.handler.synchronize("antigravity", new AbortController().signal),
    ).rejects.toMatchObject({
      code: "source_work_unavailable",
      status: 409,
    });

    for (const bad of [
      "hermes",
      "antigravity-cli",
      "ANTIGRAVITY",
      "../antigravity",
      "__proto__",
    ]) {
      await expect(f.handler.checkSource(bad)).rejects.toMatchObject({
        code: "source_host_unsupported",
        status: 403,
      });
    }
  });

  it("tolerates a degraded sibling during discovery and does not starve antigravity-cli when antigravity /notify returns 409", async () => {
    // Degraded antigravity (root mismatch) must not block healthy antigravity-cli.
    const f1 = await fixture([
      sourceRow("antigravity", rootA, { candidate_root_id: rootC }),
      sourceRow("antigravity-cli", rootB),
    ]);
    await expect(
      f1.handler.checkSource("antigravity"),
    ).resolves.toBeUndefined();
    await expect(
      f1.handler.synchronize("antigravity", new AbortController().signal),
    ).resolves.toBeUndefined();
    expect(
      f1.requests.filter((r) => r.method === "POST").map((r) => r.path),
    ).toEqual(["/api/v1/sources/antigravity-cli/notify"]);

    // Both active: antigravity returns 409, antigravity-cli STILL receives /notify (not starved).
    const f2 = await fixture([
      sourceRow("antigravity", rootA),
      sourceRow("antigravity-cli", rootB),
    ]);
    f2.state.notifyReplies.antigravity = {
      status: 409,
      body: { error: "busy" },
    };
    await expect(
      f2.handler.synchronize("antigravity", new AbortController().signal),
    ).rejects.toMatchObject({
      code: "source_work_unavailable",
      status: 409,
    });
    expect(
      f2.requests
        .filter((r) => r.method === "POST")
        .map((r) => r.path)
        .sort(),
    ).toEqual([
      "/api/v1/sources/antigravity-cli/notify",
      "/api/v1/sources/antigravity/notify",
    ]);

    // Single-source revocation during /notify returns 403 source_notification_permission_changed.
    const f3 = await fixture([sourceRow("antigravity", rootA)]);
    f3.state.afterNotify = () => {
      const first = f3.state.sources[0];
      if (first) first.authorized = false;
    };
    await expect(
      f3.handler.synchronize("antigravity", new AbortController().signal),
    ).rejects.toMatchObject({
      code: "source_notification_permission_changed",
      status: 403,
    });

    // Aborted signal maps to 409 source_notification_cancelled instead of 503.
    const f4 = await fixture([sourceRow("antigravity", rootA)]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      f4.handler.synchronize("antigravity", controller.signal),
    ).rejects.toMatchObject({
      code: "source_notification_cancelled",
      status: 409,
    });
  });
});
