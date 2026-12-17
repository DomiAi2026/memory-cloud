/** Shared bridge from authenticated host notifications to the current Core. */
import {
  SourceNotificationError,
  type SourceNotificationHandler,
} from "@one-memory/host-bridge";
import axios from "axios";

interface SourceIdentity {
  sourceId: string;
  root: string;
  revision: number;
}

/** Host id (as notified by `--sync-notify`) -> Core source ids it covers. */
const HOST_SOURCES: Readonly<Record<string, readonly string[]>> = {
  antigravity: ["antigravity", "antigravity-cli"],
  "claude-code": ["claude-code"],
  cursor: ["cursor"],
  codex: ["codex"],
  opencode: ["opencode"],
  pi: ["pi"],
  workbuddy: ["workbuddy"],
};

export const SOURCE_CHANGE_HOSTS: readonly string[] = Object.keys(HOST_SOURCES);

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sourcesFor(host: string): readonly string[] {
  if (!Object.hasOwn(HOST_SOURCES, host))
    throw new SourceNotificationError("source_host_unsupported", 403);
  return HOST_SOURCES[host] as readonly string[];
}

export function createSourceChangeHandler(options: {
  coreBaseUrl: string;
  coreApiToken: string;
  instanceId: string;
}): SourceNotificationHandler {
  const base = new URL(options.coreBaseUrl);
  if (
    base.protocol !== "http:" ||
    base.hostname !== "127.0.0.1" ||
    !base.port ||
    base.username ||
    base.password ||
    base.pathname !== "/" ||
    base.search ||
    base.hash ||
    !options.coreApiToken ||
    !options.instanceId
  )
    throw new Error("invalid_source_notification_core");
  const instanceId = options.instanceId;
  const client = axios.create({
    baseURL: base.origin,
    headers: { Authorization: `Bearer ${options.coreApiToken}` },
    proxy: false,
    maxRedirects: 0,
    timeout: 15_000,
    maxContentLength: 1024 * 1024,
    maxBodyLength: 1024,
  });

  const checkCancelled = (signal?: AbortSignal) => {
    if (signal?.aborted)
      throw new SourceNotificationError("source_notification_cancelled", 409);
  };
  const translate = (error: unknown, signal?: AbortSignal): never => {
    if (error instanceof SourceNotificationError) throw error;
    if (signal?.aborted || axios.isCancel(error))
      throw new SourceNotificationError("source_notification_cancelled", 409);
    if (axios.isAxiosError(error) && error.response?.status === 409)
      throw new SourceNotificationError("source_work_unavailable", 409);
    throw new SourceNotificationError("source_notification_unavailable", 503);
  };
  const fetchCoreSources = async (signal?: AbortSignal): Promise<unknown[]> => {
    const [healthResult, sourcesResult] = await Promise.allSettled([
      client.get<unknown>("/api/v1/health", { signal }),
      client.get<unknown>("/api/v1/sources", { signal }),
    ]);
    if (healthResult.status === "rejected") throw healthResult.reason;
    const health = healthResult.value.data;
    if (
      !object(health) ||
      health.status !== "ok" ||
      health.service !== "one-memory-core" ||
      health.instance_id !== instanceId
    )
      throw new SourceNotificationError(
        "source_notification_core_changed",
        503,
      );
    if (sourcesResult.status === "rejected") throw sourcesResult.reason;
    const sources = sourcesResult.value.data;
    if (!Array.isArray(sources))
      throw new SourceNotificationError("source_notification_unavailable", 503);
    return sources;
  };
  const validateAuthorizedSource = (
    sourceId: string,
    source: Record<string, unknown>,
  ): SourceIdentity => {
    if (
      source.authorized !== true ||
      source.sync_enabled !== true ||
      typeof source.root_id !== "string" ||
      !/^root:v2:[a-f0-9]{64}$/.test(source.root_id) ||
      source.candidate_root_id !== source.root_id ||
      !Number.isSafeInteger(source.grant_revision) ||
      Number(source.grant_revision) < 1
    )
      throw new SourceNotificationError(
        "source_notification_permission_required",
        403,
      );
    if (
      source.sync_completeness === "one_time_snapshot" ||
      !object(source.capabilities) ||
      source.capabilities.live_sync !== "implemented"
    )
      throw new SourceNotificationError("source_work_unavailable", 409);
    return {
      sourceId,
      root: source.root_id,
      revision: Number(source.grant_revision),
    };
  };
  /** Authorized, sync-enabled identities for the host's sources. A degraded
   * sibling (e.g. antigravity) never starves a healthy one (antigravity-cli). */
  const extractIdentities = (
    sources: unknown[],
    sourceIds: readonly string[],
  ): { active: SourceIdentity[]; firstError: SourceNotificationError | null } => {
    const active: SourceIdentity[] = [];
    let firstError: SourceNotificationError | null = null;
    for (const sid of sourceIds) {
      const selected = sources.filter(
        (source) => object(source) && source.source_id === sid,
      );
      if (selected.length > 1) {
        firstError ??= new SourceNotificationError(
          "source_notification_permission_required",
          403,
        );
        continue;
      }
      const source: unknown = selected[0];
      if (!object(source)) continue;
      if (source.authorized !== true || source.sync_enabled !== true) continue;
      try {
        active.push(validateAuthorizedSource(sid, source));
      } catch (error) {
        firstError ??=
          error instanceof SourceNotificationError
            ? error
            : new SourceNotificationError("source_notification_unavailable", 503);
      }
    }
    return { active, firstError };
  };
  const inspect = async (
    host: string,
    signal?: AbortSignal,
  ): Promise<SourceIdentity[]> => {
    const sourceIds = sourcesFor(host);
    checkCancelled(signal);
    try {
      const sources = await fetchCoreSources(signal);
      const { active, firstError } = extractIdentities(sources, sourceIds);
      if (active.length === 0) {
        throw (
          firstError ??
          new SourceNotificationError(
            "source_notification_permission_required",
            403,
          )
        );
      }
      checkCancelled(signal);
      return active;
    } catch (error) {
      return translate(error, signal);
    }
  };
  const notifyOne = async (
    target: SourceIdentity,
    signal: AbortSignal,
  ): Promise<void> => {
    checkCancelled(signal);
    // The Core owns the adapter, cursor, job and model consent. `/notify`
    // schedules an incremental file scan; it carries no transcript content
    // and does not wait for (or require) a completed sync job.
    const reply = (
      await client.post<unknown>(
        `/api/v1/sources/${target.sourceId}/notify`,
        undefined,
        { signal },
      )
    ).data;
    if (
      !object(reply) ||
      reply.accepted !== true ||
      reply.source_id !== target.sourceId ||
      typeof reply.queued !== "boolean" ||
      (reply.job_id !== null &&
        reply.job_id !== undefined &&
        typeof reply.job_id !== "string")
    )
      throw new SourceNotificationError("source_work_unavailable", 409);
  };

  return {
    async checkSource(sourceId) {
      await inspect(sourceId, AbortSignal.timeout(5000));
    },
    async synchronize(sourceId, signal) {
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      const sourceIds = sourcesFor(sourceId);
      const before = await inspect(sourceId, bounded);
      checkCancelled(bounded);
      try {
        const outcomes = await Promise.allSettled(
          before.map((target) => notifyOne(target, bounded)),
        );
        checkCancelled(bounded);
        const afterSources = await fetchCoreSources(bounded);
        const afterBySource = new Map(
          extractIdentities(afterSources, sourceIds).active.map((entry) => [
            entry.sourceId,
            entry,
          ]),
        );
        for (const entry of before) {
          const current = afterBySource.get(entry.sourceId);
          if (
            !current ||
            current.root !== entry.root ||
            current.revision !== entry.revision
          )
            throw new SourceNotificationError(
              "source_notification_permission_changed",
              403,
            );
        }
        const rejected = outcomes.find(
          (outcome): outcome is PromiseRejectedResult =>
            outcome.status === "rejected",
        );
        if (rejected !== undefined) throw rejected.reason;
      } catch (error) {
        translate(error, bounded);
      }
    },
  };
}
