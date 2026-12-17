import type { ImportStatus } from "@one-memory/contracts";
import {
  fetchDeviceEntitlements,
  probeCloudProcessing,
  type DeviceEntitlements,
} from "./cloud-client.js";
import { resolveCredentialForRead } from "./cloud-credential.js";
import { reportCloudHost } from "./cloud-host-report.js";
import { resolveBaseUrl } from "./cloud-login-command.js";
import { companionSourceIds } from "./companion-sources.js";
import type { CoreReader } from "./core-client.js";
import type { CoreOperations } from "./core-operations.js";
import { listHosts, isHostFailure } from "./host-flow.js";
import type { WizardPrompter } from "./init-wizard.js";
import { setSourceSync } from "./source-sync-flow.js";
import { canonicalClientId, runRadioPicker } from "./terminal-picker.js";

const WEIGHTED_TOKENS_PER_CREDIT = 10_000;

const FALLBACK_SOURCE_LABELS: Readonly<Record<string, string>> = {
  "n-code": "Noomy",
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  antigravity: "Antigravity",
  "antigravity-cli": "Antigravity CLI",
  workbuddy: "WorkBuddy",
  opencode: "OpenCode",
  "qwen-code": "Qwen Code",
  openclaw: "OpenClaw",
  hermes: "Hermes",
  pi: "Pi",
  "deepseek-harness": "DeepSeek Harness",
};

/** Build a display label map covering host IDs, profile bases, and companion sources. */
export function buildConnectLabelMap(
  hosts: ReadonlyArray<{ host_id: string; label: string }>,
): Map<string, string> {
  const map = new Map<string, string>(Object.entries(FALLBACK_SOURCE_LABELS));
  for (const host of hosts) {
    if (host.label && (host.label !== host.host_id || !map.has(host.host_id))) {
      map.set(host.host_id, host.label);
    }
    const base = host.host_id.split(":")[0] ?? host.host_id;
    if (!map.has(base)) {
      map.set(base, host.label.split(" · ")[0] ?? host.label);
    }
  }
  return map;
}

/** Resolve a human-readable client/source label from the connect label map or built-in defaults. */
export function formatSourceLabel(
  id: string,
  labels: ReadonlyMap<string, string>,
): string {
  return labels.get(id) ?? FALLBACK_SOURCE_LABELS[id] ?? id;
}

/** Format an async history scan job status for terminal users. */
export function formatHistoryJobStatus(status: ImportStatus | string): string {
  switch (status) {
    case "pending":
      return "已入队，后台扫描中";
    case "running":
      return "后台扫描中";
    case "completed":
      return "本地扫描已完成";
    case "paused":
      return "已暂停";
    case "interrupted":
      return "已中断";
    case "failed":
      return "扫描失败";
    case "cancelled":
      return "已取消";
    default:
      return status;
  }
}

export interface SourceHistoryPreviewRow {
  source_id: string;
  available: boolean;
  total_sessions: number;
  recent_sessions: number | null;
  window_days: number;
  truncated: boolean;
}

export interface CoreHistoryPreview {
  window_days: number;
  sources: SourceHistoryPreviewRow[];
}

export async function fetchCoreHistoryPreview(
  operations: CoreOperations | null | undefined,
  sourceIds: readonly string[],
): Promise<CoreHistoryPreview | null> {
  if (!operations || sourceIds.length === 0) return null;
  try {
    const outcome = await operations.post<unknown>("/api/v1/sources/history-preview", {
      source_ids: [...new Set(sourceIds)],
    });
    if (outcome.state !== "committed") return null;
    const data = outcome.data as Partial<CoreHistoryPreview> | null;
    if (!data || !Array.isArray(data.sources)) return null;
    return {
      window_days: typeof data.window_days === "number" ? data.window_days : 3,
      sources: data.sources.filter(
        (row): row is SourceHistoryPreviewRow =>
          Boolean(row && typeof row.source_id === "string"),
      ),
    };
  } catch {
    return null;
  }
}

export async function triggerCoreQuotaReadmit(
  operations: CoreOperations | null | undefined,
  sourceIds?: readonly string[],
): Promise<void> {
  if (!operations) return;
  if (sourceIds !== undefined && sourceIds.length === 0) return;
  try {
    await operations.post<unknown>(
      "/api/v1/cloud/readmit-quota",
      sourceIds !== undefined ? { source_ids: [...new Set(sourceIds)] } : {},
    );
  } catch {
    // Best-effort: older Core builds without this endpoint simply wait for periodic readmit.
  }
}

function formatAiCredits(weightedTokens: number): string {
  if (!Number.isFinite(weightedTokens) || weightedTokens <= 0) return "0";
  const credits = weightedTokens / WEIGHTED_TOKENS_PER_CREDIT;
  if (Math.abs(credits - Math.round(credits)) < 1e-6 || credits >= 100) {
    return String(Math.round(credits));
  }
  return String(Math.max(0.1, Math.round(credits * 10) / 10));
}

function formatQuotaSummaryLines(
  entitlements: DeviceEntitlements | null | undefined,
): string[] {
  if (!entitlements) return [];
  const lines: string[] = [];
  const planName = entitlements.plan.name || entitlements.plan.name_en || "当前套餐";
  if (entitlements.history_quota !== null) {
    const remaining = Math.max(0, entitlements.history_quota - entitlements.history_writes_used);
    lines.push(
      `  • 历史回填剩余额度（${planName}）：${remaining} / ${entitlements.history_quota} 次`,
    );
  } else if (entitlements.daily_quota !== null) {
    const remaining = Math.max(0, entitlements.daily_quota - entitlements.daily_writes_used);
    lines.push(
      `  • 今日写入剩余额度（${planName}）：${remaining} / ${entitlements.daily_quota} 次（历史与日常共用，超额后本地排队次日续传）`,
    );
  } else if (entitlements.monthly_quota !== null) {
    const remaining = Math.max(0, entitlements.monthly_quota - entitlements.monthly_writes_used);
    lines.push(
      `  • 本周期写入剩余额度（${planName}）：${remaining} / ${entitlements.monthly_quota} 次`,
    );
  }
  if (
    entitlements.hosted_token_usage &&
    entitlements.hosted_token_usage.limit !== null &&
    entitlements.hosted_token_usage.remaining !== null
  ) {
    const remCredits = formatAiCredits(entitlements.hosted_token_usage.remaining);
    const limCredits = formatAiCredits(entitlements.hosted_token_usage.limit);
    lines.push(`  • 托管 AI Credits 剩余：${remCredits} / ${limCredits} Credits`);
  }
  return lines;
}

export function remainingHistoryQuota(
  entitlements: DeviceEntitlements | null | undefined,
): number {
  if (!entitlements) return Number.POSITIVE_INFINITY;
  if (typeof entitlements.history_quota === "number") {
    return Math.max(
      0,
      entitlements.history_quota - (entitlements.history_writes_used ?? 0),
    );
  }
  if (typeof entitlements.daily_quota === "number") {
    return Math.max(
      0,
      entitlements.daily_quota - (entitlements.daily_writes_used ?? 0),
    );
  }
  if (typeof entitlements.monthly_quota === "number") {
    return Math.max(
      0,
      entitlements.monthly_quota - (entitlements.monthly_writes_used ?? 0),
    );
  }
  return Number.POSITIVE_INFINITY;
}

export async function promptHistorySyncPlan(options: {
  preview: CoreHistoryPreview | null;
  entitlements: DeviceEntitlements | null;
  selectedLabels: ReadonlyMap<string, string>;
  injectedPrompter?: WizardPrompter;
  emit?: (text: string) => void;
}): Promise<{ syncHistory: boolean; fullHistory: boolean }> {
  const emit =
    options.emit ??
    ((text: string) => {
      if (options.injectedPrompter) {
        options.injectedPrompter.write(text.replace(/\n$/, ""));
      } else {
        process.stdout.write(text);
      }
    });

  const rows = options.preview?.sources ?? [];
  const windowDays = options.preview?.window_days ?? 3;
  const anyTruncated = rows.some((r) => r.truncated);
  const availableRows = rows.filter((r) => r.available);

  if (rows.length > 0 && availableRows.length > 0 && !anyTruncated) {
    const allZero = availableRows.every((r) => r.total_sessions === 0);
    if (allZero) {
      emit("\n所选客户端暂未检测到已有历史对话，将仅同步后续新对话。\n");
      return { syncHistory: false, fullHistory: false };
    }
  }

  let totalSessions = 0;
  let recentKnown = availableRows.length > 0;
  let recentSessions = 0;

  if (availableRows.length > 0) {
    emit("\n历史对话预检：\n");
    for (const row of availableRows) {
      const label = formatSourceLabel(row.source_id, options.selectedLabels);
      const suffix = row.truncated ? "+" : "";
      totalSessions += row.total_sessions;
      if (row.recent_sessions === null) {
        recentKnown = false;
        emit(`  • ${label}：本地共 ${row.total_sessions}${suffix} 个会话\n`);
      } else {
        recentSessions += row.recent_sessions;
        emit(
          `  • ${label}：本地共 ${row.total_sessions}${suffix} 个会话（近 ${windowDays} 天 ${row.recent_sessions}${suffix} 个）\n`,
        );
      }
    }
  }

  const quotaLines = formatQuotaSummaryLines(options.entitlements);
  if (quotaLines.length > 0) {
    if (availableRows.length === 0) emit("\n");
    emit("云端可用额度：\n");
    for (const line of quotaLines) {
      emit(`${line}\n`);
    }
  }
  emit("\n");

  const hasQuotaRemaining = remainingHistoryQuota(options.entitlements) > 0;
  if (!hasQuotaRemaining) {
    emit(
      "提示：云端历史导入剩余额度已为 0，本次默认仅同步后续新对话（如需提前排队或待额度重置后再导入，仍可手动改选）。\n\n",
    );
  }

  const recentHint =
    recentKnown && availableRows.length > 0
      ? `（约 ${recentSessions}${anyTruncated ? "+" : ""} 个会话，按最近活跃优先，受剩余额度上限保护）`
      : "（按最近活跃优先，受剩余额度上限保护）";
  const fullHint =
    availableRows.length > 0
      ? `（约 ${totalSessions}${anyTruncated ? "+" : ""} 个会话，按最近活跃优先，受剩余额度上限保护）`
      : "（按最近活跃优先，受剩余额度上限保护）";

  const recentItem = {
    value: "recent" as const,
    label: hasQuotaRemaining
      ? `同步最近 ${windowDays} 天历史对话（默认）`
      : `同步最近 ${windowDays} 天历史对话`,
    hint: recentHint,
    shortcuts: ["y", "yes"],
  };
  const noneItem = {
    value: "none" as const,
    label: hasQuotaRemaining ? "仅同步后续新对话" : "仅同步后续新对话（默认）",
    shortcuts: ["n", "no"],
  };
  const fullItem = {
    value: "full" as const,
    label: "同步全部历史对话",
    hint: fullHint,
  };

  const picked = await runRadioPicker<"none" | "recent" | "full">({
    title: "是否同步已有历史对话？",
    items: hasQuotaRemaining
      ? [recentItem, noneItem, fullItem]
      : [noneItem, recentItem, fullItem],
    defaultIndex: 0,
    prompter: options.injectedPrompter,
  });

  if (picked === "recent") return { syncHistory: true, fullHistory: false };
  if (picked === "full") return { syncHistory: true, fullHistory: true };
  return { syncHistory: false, fullHistory: false };
}

/** Query cloud processing status after connect and return a user hint if no LLM key is configured. */
export async function readLlmReadinessHint(
  cloudUrl: string,
  environment: NodeJS.ProcessEnv,
): Promise<string | null> {
  let token: string | null = null;
  try {
    token = resolveCredentialForRead(
      process.platform,
      environment,
      cloudUrl,
    ).token;
  } catch {
    return null;
  }
  if (!token) {
    return null;
  }
  const processing = await probeCloudProcessing({ baseUrl: cloudUrl, token });
  if (processing?.blocked === "model_not_configured") {
    return `\n提示：云端尚未配置大模型 API Key，对话暂时无法提炼为记忆。\n请前往控制台配置模型 Key：${cloudUrl}/app/models\n`;
  }
  return null;
}

/** Best-effort check for spare Agent slots + unconnected local hosts for `status` / `host list`. */
export async function readSpareClientSlotsHint(
  environment: NodeJS.ProcessEnv,
  hostHome: string,
): Promise<string | null> {
  let cloudUrl: string;
  let token: string | null;
  try {
    cloudUrl = resolveBaseUrl({ json: false, environment });
    token = resolveCredentialForRead(process.platform, environment, cloudUrl).token;
  } catch {
    return null;
  }
  if (!token) return null;

  const [entitlements, hostList] = await Promise.all([
    fetchDeviceEntitlements({ baseUrl: cloudUrl, token, timeoutMs: 2_000 }),
    listHosts(hostHome, environment).catch(() => null),
  ]);
  if (!entitlements || !hostList || isHostFailure(hostList)) return null;

  const limit = entitlements.client_limit;
  const activeSet = new Set(entitlements.active_clients);
  if (limit !== null && activeSet.size >= limit) return null;

  const unconnectedLabels = hostList.hosts
    .filter(
      (h) =>
        h.present &&
        h.host_id !== "openclaw" &&
        !activeSet.has(canonicalClientId(h.host_id)) &&
        !entitlements.device_hosts.includes(h.host_id),
    )
    .map((h) => h.label);

  if (unconnectedLabels.length === 0) return null;
  const limitLabel = limit === null ? "不限数量" : `最多 ${limit} 个`;
  const previewNames = unconnectedLabels.slice(0, 3).join("、");
  const suffix =
    unconnectedLabels.length > 3 ? ` 等 ${unconnectedLabels.length} 个` : "";
  return `\n提示：当前套餐支持${limitLabel} AI 客户端（已接入 ${activeSet.size} 个），本机另检测到 ${previewNames}${suffix} 未接入。运行 memcloud connect 即可添加。\n`;
}

/** Best-effort cloud status off + local source sync pause after uninstalling a host. */
export async function cleanupUninstalledHost(options: {
  hostId: string;
  asJson: boolean;
  environment: NodeJS.ProcessEnv;
  clients?: { reader: CoreReader | null; operations: CoreOperations | null };
  remainingHostIds?: string[];
}): Promise<void> {
  const { hostId, asJson, environment, clients, remainingHostIds } = options;
  const sourceId = hostId.split(":")[0] ?? hostId;
  const hasSiblingHost =
    Array.isArray(remainingHostIds) &&
    remainingHostIds.some(
      (otherId) => otherId !== hostId && otherId.split(":")[0] === sourceId,
    );
  const companions = companionSourceIds(sourceId);
  if (clients?.reader && clients.operations && !hasSiblingHost) {
    for (const targetSourceId of [sourceId, ...companions]) {
      try {
        await setSourceSync(clients.reader, clients.operations, {
          sourceId: targetSourceId,
          action: "pause",
        });
      } catch {
        // Best-effort: local host uninstall already succeeded.
      }
    }
  }
  try {
    const cloudUrl = resolveBaseUrl({ json: asJson, environment });
    const cloudHostIds = hasSiblingHost ? [hostId] : [hostId, ...companions];
    for (const targetHostId of cloudHostIds) {
      try {
        await reportCloudHost({
          cloudUrl,
          hostId: targetHostId,
          status: "off",
          environment,
        });
      } catch {
        // Best-effort per host.
      }
    }
  } catch {
    // Best-effort: user may not be logged in or cloud may be unreachable.
  }
}
