import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { enableCloudSourceSync } from "./cloud-source-sync.js";
import type { CoreReader } from "./core-client.js";
import type { CoreOperations } from "./core-operations.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
function source(id: string, extra = {}) {
  return {
    source_id: id,
    display_name: id,
    available: true,
    authorized: false,
    sync_enabled: false,
    candidate_root_id: `root-${id}`,
    candidate_revision: 0,
    candidate_kind: "default",
    location_state: "found",
    grant_revision: 0,
    capabilities: {
      live_sync: "implemented",
      historical_import: "implemented",
    },
    ...extra,
  };
}
function job(id: string, status = "pending") {
  return {
    job_id: `job-${id}`,
    source_id: id,
    operation: "history",
    status,
    phase: null,
    checkpoint: null,
    discovered: 0,
    discovered_targets: 0,
    emitted: 0,
    stored: 0,
    revised: 0,
    merged: 0,
    skipped: 0,
    errors: 0,
    created_at: "2026-10-30T00:00:00Z",
    updated_at: "2026-10-30T00:00:00Z",
  };
}
async function fixture(sources = [source("codex")]) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "cloud-history-"));
  roots.push(dataDir);
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const reader: CoreReader = async <T>(url: string) =>
    url === "/api/v1/sources"
      ? { state: "ok", data: sources as T }
      : { state: "not_found", code: "http_404" };
  const receipts = new Map<string, object>();
  const operations: CoreOperations = {
    post: async <T>(url: string, body: Record<string, unknown>) => {
      requests.push({ path: url, body });
      if (url.endsWith("/sync-permission"))
        return {
          state: "committed",
          data: { sync_enabled: body.enabled } as T,
        };
      if (url.endsWith("/authorize"))
        return { state: "committed", data: {} as T };
      const key = body.request_id as string;
      if (!receipts.has(key))
        receipts.set(key, {
          request_id: key,
          accepted_source_ids: body.source_ids,
          failed_sources: {},
          jobs: (body.source_ids as string[]).map((id) => job(id)),
        });
      return { state: "committed", data: receipts.get(key) as T };
    },
  };
  return {
    reader,
    operations,
    requests,
    receipts,
    context: { dataDir, cloudUrl: "https://cloud.example" },
  };
}

it("starts bounded recent history plus incremental sync only for installed sources using Core's onboarding window by default", async () => {
  const f = await fixture([
    source("codex"),
    source("pi"),
    source("deepseek-harness", {
      authorized: true,
      sync_enabled: true,
      grant_revision: 1,
    }),
  ]);
  const result = await enableCloudSourceSync(
    ["codex", "n-code", "deepseek-harness:web"],
    f.reader,
    f.operations,
    f.context,
  );
  expect(result.enabled).toEqual(["codex", "deepseek-harness"]);
  expect(result.unavailable).toEqual(["n-code"]);
  expect(result.failed).toEqual({});
  expect(result.history.codex).toMatchObject({
    job_id: "job-codex",
    status: "pending",
  });
  expect(
    f.requests.filter((r) => r.path.endsWith("/connect")).map((r) => r.body),
  ).toEqual(
    ["codex"].map((id) => ({
      source_ids: [id],
      source_roots: { [id]: `root-${id}` },
      source_candidate_revisions: { [id]: 0 },
      confirm_environment_overrides: false,
      full_rescan: false,
      onboarding: true,
      enable_sync: true,
      history_window_days: 3,
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    })),
  );
  expect(
    f.requests.filter((r) => r.path.endsWith("/sync-permission")),
  ).toHaveLength(0);
});

it("reuses the persisted history receipt across reconnects instead of creating duplicate history jobs", async () => {
  const f = await fixture();
  await enableCloudSourceSync(["codex"], f.reader, f.operations, f.context);
  await enableCloudSourceSync(["codex"], f.reader, f.operations, f.context);
  const connects = f.requests.filter((r) => r.path.endsWith("/connect"));
  expect(connects).toHaveLength(2);
  expect(connects[0]?.body.request_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(connects[1]?.body.request_id).toBe(connects[0]?.body.request_id);
  expect(f.receipts.size).toBe(1);
});

it("preserves paused and revoked sources and requires confirmation for non-default directories", async () => {
  const f = await fixture([
    source("codex", { candidate_kind: "environment_override" }),
    source("claude-code", {
      authorized: true,
      sync_enabled: false,
      grant_revision: 1,
    }),
    source("pi", { authorized: false, grant_revision: 2 }),
  ]);
  const result = await enableCloudSourceSync(
    ["codex", "claude-code", "pi"],
    f.reader,
    f.operations,
    f.context,
  );
  expect(result.failed).toEqual({
    codex: "environment_override_confirmation_required",
    "claude-code": "sync_disabled_by_user",
    pi: "source_authorization_revoked",
  });
  expect(result.history).toEqual({});
  expect(f.requests).toEqual([]);
});

it("retains an uncertain operation id for recovery rather than silently starting a second import", async () => {
  const f = await fixture();
  const operations: CoreOperations = {
    post: async <T>(url: string, body: Record<string, unknown>) => {
      if (!url.endsWith("/connect"))
        return {
          state: "committed",
          data: { sync_enabled: body.enabled } as T,
        };
      f.requests.push({ path: url, body });
      return { state: "unknown", code: "transport_failed" };
    },
  };
  expect(
    (await enableCloudSourceSync(["codex"], f.reader, operations, f.context))
      .enabled,
  ).toEqual([]);
  await enableCloudSourceSync(["codex"], f.reader, operations, f.context);
  expect(f.requests).toHaveLength(2);
  expect(f.requests[0]?.body.request_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(f.requests[1]?.body.request_id).toBe(f.requests[0]?.body.request_id);
});

it("can retry a definitively busy rejection without replaying the failed intent forever", async () => {
  const f = await fixture();
  const busy: CoreOperations = {
    post: async <T>(url: string, body: Record<string, unknown>) => {
      if (!url.endsWith("/connect"))
        return {
          state: "committed",
          data: { sync_enabled: body.enabled } as T,
        };
      f.requests.push({ path: url, body });
      return {
        state: "committed",
        data: {
          request_id: body.request_id,
          accepted_source_ids: [],
          jobs: [],
          failed_sources: { codex: "source_import_busy" },
        } as T,
      };
    },
  };
  expect(
    (await enableCloudSourceSync(["codex"], f.reader, busy, f.context)).failed
      .codex,
  ).toBe("source_import_busy");
  await enableCloudSourceSync(["codex"], f.reader, f.operations, f.context);
  expect(
    f.requests.find((r, index) => index > 0 && r.path.endsWith("/connect"))
      ?.body.request_id,
  ).not.toBe(f.requests[0]?.body.request_id);
});

it("retains cancelled history intent so reconnect cannot silently start history again", async () => {
  const f = await fixture();
  await enableCloudSourceSync(["codex"], f.reader, f.operations, f.context);
  const key = f.requests.find((r) => r.path.endsWith("/connect"))!.body
    .request_id as string;
  f.receipts.set(key, {
    request_id: key,
    accepted_source_ids: ["codex"],
    failed_sources: {},
    jobs: [job("codex", "cancelled")],
  });
  expect(
    (await enableCloudSourceSync(["codex"], f.reader, f.operations, f.context))
      .failed.codex,
  ).toBe("history_import_cancelled");
  expect(
    (await enableCloudSourceSync(["codex"], f.reader, f.operations, f.context))
      .enabled,
  ).toEqual(["codex"]);
  expect(
    f.requests.filter((r) => r.path.endsWith("/connect")).at(-1)!.body
      .request_id,
  ).toBe(key);
});

it("connects NCode history and incremental sync when its distinct source adapter is available", async () => {
  const f = await fixture([source("n-code")]);
  const result = await enableCloudSourceSync(
    ["n-code"],
    f.reader,
    f.operations,
    f.context,
  );
  expect(result).toMatchObject({
    enabled: ["n-code"],
    unavailable: [],
    failed: {},
    history: { "n-code": { job_id: "job-n-code", status: "pending" } },
  });
  expect(f.requests.filter((r) => r.path.endsWith("/connect"))).toHaveLength(1);
  expect(
    f.requests.find((r) => r.path.endsWith("/connect"))?.body,
  ).toMatchObject({
    source_ids: ["n-code"],
    source_roots: { "n-code": "root-n-code" },
    enable_sync: true,
    onboarding: true,
    full_rescan: false,
  });
});

it("keeps a legacy connected source without a history receipt running without starting another import", async () => {
  const f = await fixture([
    source("codex", {
      authorized: true,
      sync_enabled: true,
      grant_revision: 1,
    }),
  ]);
  for (let i = 0; i < 2; i++) {
    const result = await enableCloudSourceSync(
      ["codex"],
      f.reader,
      f.operations,
      f.context,
    );
    expect(result).toEqual({
      enabled: ["codex"],
      unavailable: [],
      failed: {},
      history: {},
    });
  }
  expect(f.requests).toEqual([]);
  expect(f.receipts.size).toBe(0);
});

it("recovers the original history receipt after source authorization has committed", async () => {
  const sources = [source("codex")];
  const f = await fixture(sources);
  await enableCloudSourceSync(["codex"], f.reader, f.operations, f.context);
  Object.assign(sources[0]!, {
    authorized: true,
    sync_enabled: true,
    grant_revision: 1,
  });
  await enableCloudSourceSync(["codex"], f.reader, f.operations, f.context);
  const connects = f.requests.filter((r) => r.path.endsWith("/connect"));
  expect(connects).toHaveLength(2);
  expect(connects[1]?.body.request_id).toBe(connects[0]?.body.request_id);
  expect(f.receipts.size).toBe(1);
});

it.each(["source_root_unavailable", "candidate_changed"] as const)(
  "reconnects a default source when its root moved (%s) without bypassing revocations",
  async (authorization_state) => {
    const f = await fixture([
      source("n-code", {
        authorized: false,
        sync_enabled: false,
        grant_revision: 1,
        candidate_kind: "default",
        authorization_state,
      }),
    ]);
    const result = await enableCloudSourceSync(
      ["n-code"],
      f.reader,
      f.operations,
      f.context,
    );
    expect(result.enabled).toEqual(["n-code"]);
    expect(result.failed).toEqual({});
    expect(result.history["n-code"]).toMatchObject({
      job_id: "job-n-code",
      status: "pending",
    });
    expect(f.requests.filter((r) => r.path.endsWith("/connect"))).toHaveLength(
      1,
    );
  },
);

it("still refuses revoked, identity-changed, omitted-state, or overridden sources on reconnect", async () => {
  const f = await fixture([
    source("n-code", {
      authorized: false,
      grant_revision: 1,
      authorization_state: "revoked_grant",
    }),
    source("codex", {
      authorized: false,
      grant_revision: 1,
      authorization_state: "source_identity_changed",
    }),
    source("pi", { authorized: false, grant_revision: 1 }),
    source("cursor", {
      authorized: false,
      grant_revision: 1,
      candidate_kind: "environment_override",
      authorization_state: "candidate_changed",
    }),
  ]);
  const result = await enableCloudSourceSync(
    ["n-code", "codex", "pi", "cursor"],
    f.reader,
    f.operations,
    f.context,
  );
  expect(result.enabled).toEqual([]);
  expect(result.failed).toEqual({
    "n-code": "source_authorization_revoked",
    codex: "source_authorization_revoked",
    pi: "source_authorization_revoked",
    cursor: "source_authorization_revoked",
  });
  expect(f.requests).toEqual([]);
});

it("configures live-only sync without historical backfill when syncHistory is false", async () => {
  const f = await fixture([
    source("codex"),
    source("claude-code", {
      authorized: true,
      sync_enabled: true,
      grant_revision: 1,
    }),
  ]);
  const result = await enableCloudSourceSync(
    ["codex", "claude-code"],
    f.reader,
    f.operations,
    f.context,
    {
      syncHistory: false,
    },
  );
  expect(result).toEqual({
    enabled: ["codex", "claude-code"],
    unavailable: [],
    failed: {},
    history: {},
  });
  expect(f.requests).toEqual([
    {
      path: "/api/v1/sources/codex/authorize",
      body: {
        user_confirmed: true,
        expected_root_id: "root-codex",
        confirm_environment_override: false,
      },
    },
    {
      path: "/api/v1/sources/codex/sync-permission",
      body: { enabled: true, import_history: false },
    },
  ]);
  expect(f.receipts.size).toBe(0);
});

it("allows an explicit syncHistory=true connect after a prior live-only connect", async () => {
  const sources = [source("codex")];
  const f = await fixture(sources);
  const liveOnly = await enableCloudSourceSync(
    ["codex"],
    f.reader,
    f.operations,
    f.context,
    { syncHistory: false },
  );
  expect(liveOnly).toEqual({
    enabled: ["codex"],
    unavailable: [],
    failed: {},
    history: {},
  });
  Object.assign(sources[0]!, {
    authorized: true,
    sync_enabled: true,
    grant_revision: 1,
  });
  const withHistory = await enableCloudSourceSync(
    ["codex"],
    f.reader,
    f.operations,
    f.context,
    { syncHistory: true },
  );
  expect(withHistory.enabled).toEqual(["codex"]);
  expect(withHistory.history.codex).toMatchObject({
    job_id: "job-codex",
    status: "pending",
  });
  expect(f.requests.filter((r) => r.path.endsWith("/connect"))).toHaveLength(1);
});

it("reports live-only authorization or sync-permission rejections cleanly", async () => {
  const f = await fixture([source("codex")]);
  const operations: CoreOperations = {
    post: async (url) =>
      url.endsWith("/sync-permission")
        ? { state: "rejected", code: "sync_prepare_failed", http_status: 409 }
        : { state: "committed", data: {} as never },
  };
  const result = await enableCloudSourceSync(
    ["codex"],
    f.reader,
    operations,
    f.context,
    { syncHistory: false },
  );
  expect(result.enabled).toEqual([]);
  expect(result.failed).toEqual({ codex: "sync_prepare_failed" });
});

it("supports explicit fullHistory opt-in with onboarding=false and a distinct idempotent receipt after recent-window connect", async () => {
  const sources = [source("codex")];
  const f = await fixture(sources);

  const recent = await enableCloudSourceSync(
    ["codex"],
    f.reader,
    f.operations,
    f.context,
    { syncHistory: true },
  );
  expect(recent.enabled).toEqual(["codex"]);
  Object.assign(sources[0]!, {
    authorized: true,
    sync_enabled: true,
    grant_revision: 1,
  });

  const fullFirst = await enableCloudSourceSync(
    ["codex"],
    f.reader,
    f.operations,
    f.context,
    { fullHistory: true },
  );
  const fullReplay = await enableCloudSourceSync(
    ["codex"],
    f.reader,
    f.operations,
    f.context,
    {
      syncHistory: true,
      fullHistory: true,
    },
  );
  expect(fullFirst.enabled).toEqual(["codex"]);
  expect(fullReplay.enabled).toEqual(["codex"]);

  const connects = f.requests.filter((r) => r.path.endsWith("/connect"));
  expect(connects).toHaveLength(3);
  expect(connects[0]?.body).toMatchObject({
    onboarding: true,
    full_rescan: false,
    enable_sync: true,
  });
  expect(connects[1]?.body).toMatchObject({
    onboarding: false,
    full_rescan: true,
    enable_sync: true,
  });
  expect(connects[2]?.body).toMatchObject({
    onboarding: false,
    full_rescan: true,
    enable_sync: true,
  });
  expect(connects[1]?.body.request_id).not.toBe(connects[0]?.body.request_id);
  expect(connects[2]?.body.request_id).toBe(connects[1]?.body.request_id);
  expect(f.receipts.size).toBe(2);
});

it("auto-enables companion source antigravity-cli when antigravity connects and antigravity-cli is available", async () => {
  const f = await fixture([source("antigravity"), source("antigravity-cli")]);
  const result = await enableCloudSourceSync(
    ["antigravity"],
    f.reader,
    f.operations,
    f.context,
  );
  expect(result.enabled).toEqual(["antigravity", "antigravity-cli"]);
  expect(result.unavailable).toEqual([]);
  expect(result.failed).toEqual({});
  expect(result.history.antigravity).toMatchObject({
    job_id: "job-antigravity",
    status: "pending",
  });
  expect(result.history["antigravity-cli"]).toMatchObject({
    job_id: "job-antigravity-cli",
    status: "pending",
  });
});

it("silently skips antigravity-cli when absent or unavailable", async () => {
  const f = await fixture([
    source("antigravity"),
    source("antigravity-cli", { available: false }),
  ]);
  const result = await enableCloudSourceSync(
    ["antigravity"],
    f.reader,
    f.operations,
    f.context,
  );
  expect(result.enabled).toEqual(["antigravity"]);
  expect(result.unavailable).toEqual([]);
  expect(result.failed).toEqual({});
  expect(
    f.requests
      .filter((r) => r.path.endsWith("/connect"))
      .map((r) => r.body.source_ids),
  ).toEqual([["antigravity"]]);
});

it("silently skips revoked, paused, or env-overridden companion antigravity-cli without failing connect", async () => {
  for (const override of [
    {
      available: true,
      authorized: false,
      sync_enabled: false,
      grant_revision: 2,
      authorization_state: "revoked_grant",
    },
    {
      available: true,
      authorized: true,
      sync_enabled: false,
      grant_revision: 1,
    },
    {
      available: true,
      authorized: false,
      sync_enabled: false,
      grant_revision: 0,
      candidate_kind: "environment_override",
    },
  ]) {
    const f = await fixture([
      source("antigravity"),
      source("antigravity-cli", override),
    ]);
    const result = await enableCloudSourceSync(
      ["antigravity"],
      f.reader,
      f.operations,
      f.context,
    );
    expect(result.enabled).toEqual(["antigravity"]);
    expect(result.unavailable).toEqual([]);
    expect(result.failed).toEqual({});
    expect(
      f.requests
        .filter((r) => r.path.endsWith("/connect"))
        .map((r) => r.body.source_ids),
    ).toEqual([["antigravity"]]);
  }
});

it("omits primary antigravity unavailable warning on CLI-only machines when antigravity-cli is available", async () => {
  const f = await fixture([
    source("antigravity", { available: false }),
    source("antigravity-cli"),
  ]);
  const result = await enableCloudSourceSync(
    ["antigravity"],
    f.reader,
    f.operations,
    f.context,
  );
  expect(result.enabled).toEqual(["antigravity-cli"]);
  expect(result.unavailable).toEqual([]);
  expect(result.failed).toEqual({});
  expect(result.history["antigravity-cli"]).toMatchObject({
    job_id: "job-antigravity-cli",
    status: "pending",
  });
});

it("enables live-only sync on companion antigravity-cli when syncHistory is false", async () => {
  const f = await fixture([source("antigravity"), source("antigravity-cli")]);
  const result = await enableCloudSourceSync(
    ["antigravity"],
    f.reader,
    f.operations,
    f.context,
    {
      syncHistory: false,
    },
  );
  expect(result).toEqual({
    enabled: ["antigravity", "antigravity-cli"],
    unavailable: [],
    failed: {},
    history: {},
  });
  expect(f.requests.map((r) => r.path)).toEqual([
    "/api/v1/sources/antigravity/authorize",
    "/api/v1/sources/antigravity/sync-permission",
    "/api/v1/sources/antigravity-cli/authorize",
    "/api/v1/sources/antigravity-cli/sync-permission",
  ]);
});

it("resumes a user-disabled or revoked source when resumePaused is true", async () => {
  const f = await fixture([
    source("codex", { authorized: false, sync_enabled: false }),
  ]);
  const result = await enableCloudSourceSync(
    ["codex"],
    f.reader,
    f.operations,
    f.context,
    { syncHistory: false, resumePaused: true },
  );
  expect(result.enabled).toEqual(["codex"]);
  expect(result.failed).toEqual({});
  expect(f.requests.map((r) => r.path)).toEqual([
    "/api/v1/sources/codex/authorize",
    "/api/v1/sources/codex/sync-permission",
  ]);
});
