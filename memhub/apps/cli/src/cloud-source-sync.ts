import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  readFile,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { ImportJob } from "@one-memory/contracts";
import {
  ensurePrivateDirectory,
  ensurePrivateFile,
} from "@one-memory/runtime-control";
import { companionSourceIds } from "./companion-sources.js";
import type { CoreReader } from "./core-client.js";
import type { CoreOperations } from "./core-operations.js";
import { connectSourcesWithImport } from "./headless-flows.js";

type Source = {
  source_id: string;
  available: boolean;
  authorized: boolean;
  sync_enabled: boolean;
  authorization_state?:
    | "ok"
    | "missing_grant"
    | "revoked_grant"
    | "source_identity_changed"
    | "source_root_unavailable"
    | "candidate_changed";
  candidate_root_id?: string;
  candidate_revision?: number;
  candidate_kind: string;
  capabilities: { live_sync: string; historical_import: string };
  grant_revision?: number;
};
export type CloudSyncReceipt = {
  enabled: string[];
  unavailable: string[];
  failed: Record<string, string>;
  history: Record<string, Pick<ImportJob, "job_id" | "status">>;
};
type Context = { dataDir: string; cloudUrl: string };
export type EnableCloudSourceSyncOptions = {
  syncHistory?: boolean;
  /** Explicitly opt into unbounded full historical backfill instead of Core's recent onboarding window. */
  fullHistory?: boolean;
  /** When true (explicit `connect` / `host install`), resume previously paused or revoked sources instead of failing with `sync_disabled_by_user`. */
  resumePaused?: boolean;
};

/** Persist before dispatch: after an uncertain response, reconnect must spend
 * the same Core idempotency key. Successful imports survive CLI restarts. */
async function historyIntent(
  source: Source,
  context: Context,
  existingOnly: boolean,
  scope: "recent" | "full",
) {
  if (!path.isAbsolute(context.dataDir))
    throw new Error("history_storage_invalid");
  const directory = path.join(context.dataDir, "cloud-history");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    await ensurePrivateDirectory(directory);
  }
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (process.platform !== "win32" && (info.mode & 0o077) !== 0)
  )
    throw new Error("history_storage_invalid");
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        new URL(context.cloudUrl).origin,
        source.source_id,
        source.candidate_root_id,
        source.candidate_revision ?? 0,
        scope,
      ]),
    )
    .digest("hex");
  const file = path.join(directory, `${key}.request`);
  if (existingOnly) {
    try {
      await lstat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  const temporary = path.join(directory, `${randomUUID()}.tmp`);
  try {
    const token = randomUUID();
    await writeFile(temporary, token, { mode: 0o600, flag: "wx" });
    try {
      await link(temporary, file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        code === "EPERM" ||
        code === "EXDEV" ||
        code === "ENOTSUP" ||
        code === "ENOSYS"
      ) {
        try {
          await writeFile(file, token, { mode: 0o600, flag: "wx" });
        } catch (writeError) {
          if ((writeError as NodeJS.ErrnoException).code !== "EEXIST") {
            throw writeError;
          }
        }
      } else if (code !== "EEXIST") {
        throw error;
      }
    }
  } finally {
    await unlink(temporary).catch(() => {});
  }
  if (process.platform === "win32") {
    await ensurePrivateFile(file);
  }
  const state = await lstat(file);
  if (
    !state.isFile() ||
    state.isSymbolicLink() ||
    (process.platform !== "win32" && (state.mode & 0o077) !== 0)
  )
    throw new Error("history_storage_invalid");
  const requestId = (await readFile(file, "utf8")).trim();
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      requestId,
    )
  )
    throw new Error("history_receipt_invalid");
  return { file, requestId };
}

function isSourceSyncable(
  source: Source | undefined,
  syncHistory: boolean,
): source is Source {
  return Boolean(
    source?.available &&
      source.capabilities?.live_sync === "implemented" &&
      (!syncHistory ||
        source.capabilities.historical_import === "implemented") &&
      source.candidate_root_id,
  );
}

/** Connect starts bounded recent history (Core onboarding window) in the
 * background and retains future incremental sync. Pass `fullHistory: true` to
 * opt into an unbounded full historical backfill. Reconnect reuses the history
 * receipt and existing cursors. When `syncHistory` is `false`, only
 * live/incremental sync is enabled without starting a historical backfill. */
export async function enableCloudSourceSync(
  hostIds: string[],
  reader: CoreReader,
  operations: CoreOperations,
  context: Context,
  options?: EnableCloudSourceSyncOptions,
): Promise<CloudSyncReceipt> {
  const syncHistory = options?.syncHistory !== false;
  const fullHistory = syncHistory && options?.fullHistory === true;
  const receipt: CloudSyncReceipt = {
    enabled: [],
    unavailable: [],
    failed: {},
    history: {},
  };
  const primaryIds = [...new Set(hostIds.map((id) => id.split(":")[0] ?? id))];
  const response = await reader<Source[]>("/api/v1/sources");
  if (response.state !== "ok" || !Array.isArray(response.data)) {
    for (const id of primaryIds) receipt.failed[id] = "sources_unavailable";
    return receipt;
  }
  const ids = [...primaryIds];
  const seen = new Set(ids);
  const implicitCompanions = new Set<string>();
  for (const id of primaryIds) {
    for (const companionId of companionSourceIds(id)) {
      if (seen.has(companionId)) continue;
      const companion = response.data.find(
        (row) => row.source_id === companionId,
      );
      if (isSourceSyncable(companion, syncHistory)) {
        seen.add(companionId);
        implicitCompanions.add(companionId);
        ids.push(companionId);
      }
    }
  }
  for (const id of ids) {
    const isImplicitCompanion = implicitCompanions.has(id);
    const rawSource = response.data.find((row) => row.source_id === id);
    if (!isSourceSyncable(rawSource, syncHistory)) {
      if (!isImplicitCompanion) {
        const hasAvailableCompanion = companionSourceIds(id).some(
          (companionId) =>
            isSourceSyncable(
              response.data.find((row) => row.source_id === companionId),
              syncHistory,
            ),
        );
        if (!hasAvailableCompanion) {
          receipt.unavailable.push(id);
        }
      }
      continue;
    }
    let source: Source = rawSource;
    const resumePaused = options?.resumePaused === true;
    const defaultRootMoved =
      source.candidate_kind === "default" &&
      (source.authorization_state === "candidate_changed" ||
        source.authorization_state === "source_root_unavailable");
    if (
      !resumePaused &&
      (source.grant_revision ?? 0) > 0 &&
      (!source.authorized || !source.sync_enabled) &&
      !defaultRootMoved
    ) {
      if (!isImplicitCompanion) {
        receipt.failed[id] = source.authorized
          ? "sync_disabled_by_user"
          : "source_authorization_revoked";
      }
      continue;
    }
    if (source.candidate_kind !== "default" && !source.authorized && !resumePaused) {
      if (!isImplicitCompanion) {
        receipt.failed[id] = "environment_override_confirmation_required";
      }
      continue;
    }
    if (resumePaused && (!source.authorized || defaultRootMoved || !source.sync_enabled)) {
      try {
        if (!source.authorized || defaultRootMoved) {
          const auth = await operations.post<unknown>(
            `/api/v1/sources/${encodeURIComponent(id)}/authorize`,
            {
              user_confirmed: true,
              expected_root_id: source.candidate_root_id,
              confirm_environment_override: source.candidate_kind !== "default",
            },
          );
          if (auth.state !== "committed") {
            receipt.failed[id] =
              "code" in auth ? auth.code : "source_authorization_failed";
            continue;
          }
          source = { ...source, authorized: true };
        }
        if (!source.sync_enabled) {
          const sync = await operations.post<unknown>(
            `/api/v1/sources/${encodeURIComponent(id)}/sync-permission`,
            { enabled: true, import_history: false },
          );
          if (sync.state !== "committed") {
            receipt.failed[id] =
              "code" in sync ? sync.code : "source_sync_enable_failed";
            continue;
          }
          source = { ...source, sync_enabled: true };
        }
      } catch {
        receipt.failed[id] = "live_sync_connection_unavailable";
        continue;
      }
    }
    if (!syncHistory) {
      if (source.authorized && source.sync_enabled && !defaultRootMoved) {
        receipt.enabled.push(id);
        continue;
      }
      try {
        if (!source.authorized || defaultRootMoved) {
          const auth = await operations.post<unknown>(
            `/api/v1/sources/${encodeURIComponent(id)}/authorize`,
            {
              user_confirmed: true,
              expected_root_id: source.candidate_root_id,
              confirm_environment_override: source.candidate_kind !== "default",
            },
          );
          if (auth.state !== "committed") {
            receipt.failed[id] =
              "code" in auth ? auth.code : "source_authorization_failed";
            continue;
          }
        }
        const sync = await operations.post<unknown>(
          `/api/v1/sources/${encodeURIComponent(id)}/sync-permission`,
          { enabled: true, import_history: false },
        );
        if (sync.state === "committed") {
          receipt.enabled.push(id);
        } else {
          receipt.failed[id] =
            "code" in sync ? sync.code : "source_sync_enable_failed";
        }
      } catch {
        receipt.failed[id] = "live_sync_connection_unavailable";
      }
      continue;
    }
    try {
      const existingOnly =
        options?.syncHistory === true || fullHistory
          ? false
          : source.authorized && source.sync_enabled;
      const intent = await historyIntent(
        source,
        context,
        existingOnly,
        fullHistory ? "full" : "recent",
      );
      // Older connected sources may predate history receipts; keep their progress.
      if (!intent) {
        receipt.enabled.push(id);
        continue;
      }
      const result = await connectSourcesWithImport(reader, operations, {
        sourceIds: [id],
        confirmOverrides: source.candidate_kind !== "default",
        requestId: intent.requestId,
        onboarding: !fullHistory,
        fullRescan: fullHistory,
        ...(fullHistory ? {} : { historyWindowDays: 3 }),
      });
      const accepted = result.receipt?.accepted_source_ids as
        | string[]
        | undefined;
      const jobs = result.receipt?.jobs as ImportJob[] | undefined;
      const job = jobs?.find(
        (item) => item.source_id === id && item.operation === "history",
      );
      if (
        (result.state === "committed" || result.state === "recovered") &&
        accepted?.includes(id) &&
        job
      ) {
        receipt.history[id] = { job_id: job.job_id, status: job.status };
        receipt.enabled.push(id);
        if (
          ["failed", "cancelled", "interrupted", "paused"].includes(job.status)
        ) {
          receipt.failed[id] = `history_import_${job.status}`;
        }
        continue;
      }
      const failures = result.receipt?.failed_sources as
        | Record<string, string>
        | undefined;
      receipt.failed[id] =
        failures?.[id] ??
        ("code" in result ? result.code : "history_receipt_invalid");
      // A confirmed refusal performed no write. A new explicit connect may
      // retry it; an uncertain dispatch always retains the original ID.
      if (
        result.state === "rejected" &&
        !accepted?.length &&
        (await readFile(intent.file, "utf8")).trim() === intent.requestId
      )
        await unlink(intent.file);
    } catch {
      receipt.failed[id] = "history_connection_unavailable";
    }
  }
  return receipt;
}
