import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "./auto-recall-dedupe.js";
import {
  isWindowsPathLike,
  normalizePathForCompare,
  resolveHomeDir,
} from "./private-fs.js";
import {
  clip,
  cpLength,
  inline,
  REMINDER_BLOCK,
  stripInjectedBlocks,
  TAG,
} from "./recall-tags.js";

export const MAX_INJECTED_MEMORIES = 8;
/** One memory with its quote, counted in code points. */
export const ITEM_CHARACTERS = 640;
export const BLOCK_CHARACTERS = 4000;
export const QUERY_LENGTH = 2000;
export const DEFAULT_MIN_SCORE = 0.45;
export const CLOUD_MIN_SCORE = 0.25;
export const CLOUD_PREFERENCE_MIN_SCORE = 0.05;

export type AutoRecallReason =
  | "explicit_query"
  | "history_reference"
  | "task_continuation"
  | "past_preference_or_decision"
  | "ordinary_message";

export interface AutoRecallDecision {
  action: "search" | "skip";
  reason: AutoRecallReason;
  automatic: boolean;
}

const HISTORY =
  /之前|以前|上次|历史|过去|当时|刚才|前面|记得|回忆|previous|before|last time|history|earlier|remember/iu;
const CONTINUE =
  /继续|接着|续接|接上|做到哪|下一步|未完成|continue|resume|pick up|where (?:did|were) we/iu;
const PERSONAL =
  /我的.{0,12}(?:偏好|习惯|要求|决定)|我.{0,8}(?:喜欢|不喜欢|要求|决定)|my (?:preference|decision)|what did i decide/iu;
const PROJECT_FACT =
  /(?:我们|咱们|本|当前|这个|团队|项目).{0,12}(?:项目周会|团队会议|会议安排|会议时间|周会|项目安排|团队安排|项目计划|约定|偏好|习惯|规范|流程|决定|要求)|(?:项目|团队|组).{0,12}(?:周会|会议|安排|时间|计划|决定|约定|偏好|习惯|规范|流程|要求)/iu;
const CURRENT_STATE =
  /现在|目前|当前|最新|如今|now|currently|latest|up[- ]to[- ]date/iu;
const MEMORY_INTENT =
  /之前|以前|上次|历史|过去|记得|回忆|偏好|习惯|决定|约定|previous|before|last time|history|remember|preference|decision/iu;
const TRIVIAL_ACK_PHRASES = new Set([
  "对",
  "对的",
  "好",
  "好的",
  "好吧",
  "行",
  "行的",
  "嗯",
  "嗯嗯",
  "哦",
  "噢",
  "啊",
  "呀",
  "收到",
  "了解",
  "明白",
  "知道了",
  "谢谢",
  "多谢",
  "感谢",
  "辛苦",
  "辛苦了",
  "继续",
  "继续吧",
  "接着",
  "开始",
  "开始吧",
  "可以",
  "没问题",
  "算了",
  "不用",
  "不用了",
  "再见",
  "拜拜",
  "你好",
  "嗨",
  "哈喽",
  "早",
  "早安",
  "晚安",
  "ok",
  "okay",
  "k",
  "kk",
  "yes",
  "yep",
  "yeah",
  "yup",
  "no",
  "nope",
  "nah",
  "sure",
  "fine",
  "good",
  "great",
  "nice",
  "cool",
  "thanks",
  "thx",
  "ty",
  "got it",
  "go on",
  "next",
  "hi",
  "hello",
  "hey",
  "bye",
]);

const TRAILING_PUNCT_RE = /[.!?,~。！？，、～…\s]+$/gu;
const LEADING_PUNCT_RE = /^[.!?,~。！？，、～…\s]+/gu;

export function isTrivialAcknowledgement(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (MEMORY_INTENT.test(trimmed)) return false;
  const core = trimmed
    .replace(LEADING_PUNCT_RE, "")
    .replace(TRAILING_PUNCT_RE, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
  if (!core) return true;
  if (cpLength(core) > 6) return false;
  return TRIVIAL_ACK_PHRASES.has(core);
}

const GENERIC_FOLLOWUP_RE =
  /^(?:(?:(?:接下来|下面|然后|那么|那|现在|之后)\s*)?(?:(?:如何|怎么|怎样|怎么去|要不要|能否|可以)\s*)?(?:验证|测试|复测|检查|核对|确认|排查|处理|推进|落地|做|办|试一下|试试|再试|看看)(?:呢|啊|呀|吗|吧|一下|下)?|(?:(?:刚才|刚刚)?(?:任务|对话|执行|回复|输出)?(?:中)?断了\s*(?:请|麻烦|帮忙)?(?:接着|继续|恢复)(?:执行|做|完成|处理|推进|运行|回答|输出|吧|啊|呀|一下)*)|(?:(?:请|麻烦|帮忙)?(?:接着(?:刚才的)?(?:继续|做|执行)|继续执行|继续做|继续吧|接着来|接着说|继续说)(?:吧|啊|呀|一下)?)|(?:what(?:'s| is)?\s+next|how\s+(?:to|do\s+(?:i|we))\s+(?:verify|test|check|validate|proceed)|next\s+steps?|lgtm|looks\s+good|(?:(?:(?:task|session|reply|response)\s+)?(?:was\s+)?interrupted\s+)?(?:please\s+)?(?:continue|resume(?:\s+(?:where\s+you\s+(?:left\s+off|stopped)|now))?|keep\s+going|carry\s+on)))$/iu;
const DOMAIN_ENTITY_RE =
  /(?:[a-z][A-Z]|[A-Z]{2,}|[_./:-]|\d)|[\u4e00-\u9fff]*(?:记忆|画像|数据库|部署|发布|发版|登录|注册|计费|配额|权限|同步|插件|脚本|前端|桌面|接口|服务端|向量|模型)/u;

export function isGenericFollowUp(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || MEMORY_INTENT.test(trimmed)) return false;
  const core = trimmed
    .replace(LEADING_PUNCT_RE, "")
    .replace(TRAILING_PUNCT_RE, "")
    .replace(/[，,、；;：:\s]+/gu, " ")
    .trim();
  if (!core || cpLength(core) > 20) return false;
  if (DOMAIN_ENTITY_RE.test(core)) return false;
  return GENERIC_FOLLOWUP_RE.test(core);
}

/** Decide whether a prompt should trigger automatic recall. */
export function autoRecallDecision(query: string): AutoRecallDecision {
  const text = query.trim();
  if (!text || isTrivialAcknowledgement(text) || isGenericFollowUp(text)) {
    return {
      action: "skip",
      reason: "ordinary_message",
      automatic: true,
    };
  }
  let reason: AutoRecallReason | null = null;
  if (CONTINUE.test(text)) reason = "task_continuation";
  else if (PERSONAL.test(text)) reason = "past_preference_or_decision";
  else if (PROJECT_FACT.test(text)) reason = "history_reference";
  else if (CURRENT_STATE.test(text)) reason = "history_reference";
  else if (HISTORY.test(text)) reason = "history_reference";
  return {
    action: "search",
    reason: reason ?? "ordinary_message",
    automatic: true,
  };
}

export const CATEGORY_LABELS: Record<string, string> = {
  preference: "偏好习惯",
  fact: "工作与项目",
  lesson: "经验备忘",
  plan: "计划",
};

const UUID_PREFIX_RE =
  /^\[?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\]?\s*[:：-]?\s*/iu;
const RAW_SCORE_SUFFIX_RE =
  /\s*(?:(?:[·|]\s*)?(?:相关度|score)\s*[:：]?\s*\(?0?\.\d+\)?|[·|]\s*0?\.\d+|[[(（]\s*(?:(?:相关度|score)\s*[:：]?\s*)?0?\.\d+\s*[\])）])\s*$/iu;

export function cleanMemoryContent(text: string): string {
  return inline(
    text.replace(UUID_PREFIX_RE, "").replace(RAW_SCORE_SUFFIX_RE, ""),
  );
}

/** Content-aware fingerprint so identical memories dedupe per session while updates re-inject. */
export function memoryDedupeKey(id: string, content: string): string {
  return sha256Hex(`${id}\n${content}`).slice(0, 24);
}

export function formatCategoryLabel(category: unknown): string {
  if (typeof category !== "string") return "记忆";
  const key = category.trim().toLowerCase();
  if (!key) return "记忆";
  return CATEGORY_LABELS[key] ?? inline(category);
}

export interface FormatCloudOptions {
  header: string;
  minScore?: number;
  maxItems?: number;
  itemBudget?: number;
  blockBudget?: number;
  excludeMemoryIds?: ReadonlySet<string>;
}

export interface FormatCloudResult {
  block: string | null;
  hits: number;
  injectedMemoryIds: string[];
}

export function formatCloudContext(
  receipt: unknown,
  options: FormatCloudOptions,
): FormatCloudResult {
  if (!isRecord(receipt)) {
    throw new Error("invalid_cloud_response");
  }
  const state = receipt.state;
  const rawList = Array.isArray(receipt.hits)
    ? receipt.hits
    : Array.isArray(receipt.results)
      ? receipt.results
      : null;
  if (
    rawList === null ||
    (state !== undefined &&
      !["ok", "grounded", "empty"].includes(String(state)))
  ) {
    throw new Error("invalid_cloud_response");
  }
  const minScore = options.minScore ?? DEFAULT_MIN_SCORE;
  const maxItems = options.maxItems ?? 5;
  const itemBudget = options.itemBudget ?? ITEM_CHARACTERS;
  const blockBudget = options.blockBudget ?? BLOCK_CHARACTERS;
  const items: string[] = [];
  const injectedMemoryIds: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (!isRecord(item) || typeof item.content !== "string") {
      throw new Error("invalid_cloud_memory");
    }
    const id = item.memory_id ?? item.id;
    if (typeof id !== "string" || !id) {
      throw new Error("invalid_memory_identity");
    }
    const itemMinScore =
      minScore < DEFAULT_MIN_SCORE && item.category === "preference"
        ? CLOUD_PREFERENCE_MIN_SCORE
        : minScore;
    if (
      typeof item.score === "number" &&
      Number.isFinite(item.score) &&
      item.score < itemMinScore
    ) {
      continue;
    }
    if (!item.content.trim() || seen.has(id)) continue;
    seen.add(id);
    const cleaned = cleanMemoryContent(item.content);
    if (!cleaned) continue;
    const dedupeKey = memoryDedupeKey(id, cleaned);
    if (
      options.excludeMemoryIds?.has(dedupeKey) ||
      options.excludeMemoryIds?.has(id)
    ) {
      continue;
    }
    const isRaw =
      receipt.mode === "raw" ||
      item.kind === "raw" ||
      item.content_format === "raw";
    const source =
      typeof (item.source ?? item.host) === "string"
        ? String(item.source ?? item.host)
        : "";
    const line = isRaw
      ? `原始对话${source ? `（${inline(source)}）` : ""}：${cleaned}`
      : `[${formatCategoryLabel(item.category)}] ${cleaned}`;
    items.push(clip(line, itemBudget));
    injectedMemoryIds.push(dedupeKey);
    if (items.length === maxItems) break;
  }
  if (items.length === 0) {
    return {
      block: null,
      hits: 0,
      injectedMemoryIds: [],
    };
  }
  const coverage =
    receipt.truncated === true ? "检索结果经过截断，历史覆盖不完整。\n" : "";
  const body = [options.header, `${coverage}${items.join("\n")}`.trimEnd()]
    .filter(Boolean)
    .join("\n");
  const open = `<${TAG}>\n`;
  const close = `\n</${TAG}>`;
  const innerBudget = Math.max(
    0,
    blockBudget - cpLength(open) - cpLength(close),
  );
  return {
    block: `${open}${clip(body, innerBudget)}${close}`,
    hits: items.length,
    injectedMemoryIds,
  };
}

export function cleanQuery(text: string): string | null {
  const cleaned = stripInjectedBlocks(text).replace(REMINDER_BLOCK, "").trim();
  return cleaned ? boundQuery(cleaned) : null;
}

export function boundQuery(text: string): string {
  let result = "";
  for (const character of text) {
    if (result.length + character.length > QUERY_LENGTH) break;
    result += character;
  }
  return result;
}

export function firstNonEmptyString(...values: readonly unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") {
      return value;
    }
  }
  return "";
}

export function normalizeWorkspacePath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return undefined;
  let candidate = trimmed;
  if (/^file:\/\//i.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      if (
        parsed.protocol !== "file:" ||
        (parsed.hostname !== "" &&
          parsed.hostname.toLowerCase() !== "localhost") ||
        parsed.search !== "" ||
        parsed.hash !== ""
      ) {
        return undefined;
      }
      candidate = fileURLToPath(parsed);
    } catch {
      return undefined;
    }
  }
  if (/[\0\r\n]/.test(candidate)) return undefined;
  if (isWindowsPathLike(candidate)) {
    const cleaned = candidate.replace(/^\\\\\?\\/, "");
    let normalized = path.win32.normalize(cleaned);
    if (
      normalized.length >= 2 &&
      normalized[1] === ":" &&
      /[a-z]/.test(normalized[0])
    ) {
      normalized = `${normalized[0].toUpperCase()}${normalized.slice(1)}`;
    }
    if (/^[A-Za-z]:\\$/.test(normalized)) return normalized;
    return normalized.replace(/[\\/]+$/, "");
  }
  if (!path.isAbsolute(candidate)) return undefined;
  const normalized = path.normalize(candidate);
  return normalized.length > 1
    ? normalized.replace(/\/+$/, "") || "/"
    : normalized;
}

export function collectHomeDirs(environment: NodeJS.ProcessEnv): Set<string> {
  const homes = new Set<string>();
  const osHome = normalizeWorkspacePath(os.homedir());
  if (osHome) homes.add(normalizePathForCompare(osHome));
  const envHome = normalizeWorkspacePath(resolveHomeDir(environment));
  if (envHome) homes.add(normalizePathForCompare(envHome));
  return homes;
}

export function firstWorkspacePath(
  candidates: ReadonlyArray<{ value: unknown; isCwd: boolean }>,
  homeDirs: ReadonlySet<string>,
): string | undefined {
  for (const { value, isCwd } of candidates) {
    const normalized = normalizeWorkspacePath(value);
    if (!normalized) continue;
    if (isCwd && homeDirs.has(normalizePathForCompare(normalized))) continue;
    return normalized;
  }
  return undefined;
}

const REJECTED_CONTEXT_HINTS = new Set([
  "users",
  "home",
  "tmp",
  "temp",
  "root",
  "orca",
  ".orca",
  "manual",
  "manual-import",
  "chat-export",
  "transcript",
  "untitled",
  "unknown",
  "default",
  "none",
  "null",
  ".",
  "..",
]);
const NON_WORKSPACE_TITLE_RE =
  /\b(?:chat|conversation|transcript|export|exported|manual|untitled|import(?:ed)?)\b/i;

/** Reduce a workspace path or label to a safe project basename, or null. */
export function sanitizeContextHint(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = inline(value);
  if (!cleaned || cleaned.startsWith("workspace:v1:")) return null;
  let candidate = cleaned;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(candidate);
  if (scheme && scheme[1].length > 1) {
    if (scheme[1].toLowerCase() !== "file") return null;
    candidate = candidate.replace(/^file:\/+/i, "/");
  }
  const parts = candidate
    .split(/[/\\]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const lowered = parts.map((p) => p.toLowerCase());
  const base = parts[parts.length - 1].slice(0, 128).trim();
  const baseLower = base.toLowerCase();
  if (
    !base ||
    /^[A-Za-z]:$/.test(base) ||
    REJECTED_CONTEXT_HINTS.has(baseLower)
  ) {
    return null;
  }
  if (lowered.includes(".orca") || lowered.includes("orca-worktrees"))
    return null;
  if (lowered.length >= 2) {
    const parent = lowered[lowered.length - 2];
    if (parent === "users" || parent === "home") return null;
  }
  const parentDirs = lowered.slice(0, -1);
  if (
    parentDirs.includes("tmp") ||
    parentDirs.includes("temp") ||
    (lowered.includes("var") && lowered.includes("folders"))
  ) {
    return null;
  }
  const localUsers = new Set<string>();
  const homeBase = path.basename(os.homedir()).toLowerCase();
  if (homeBase) localUsers.add(homeBase);
  try {
    const uname = os.userInfo().username?.toLowerCase();
    if (uname) localUsers.add(uname);
  } catch {
    // Ignore restricted userInfo environments.
  }
  if (localUsers.has(baseLower)) return null;
  if (
    parts.length === 1 &&
    /\s/.test(base) &&
    NON_WORKSPACE_TITLE_RE.test(base)
  ) {
    return null;
  }
  return base;
}

export function workspaceBasename(workspace: string | undefined): string {
  if (!workspace) return "";
  return sanitizeContextHint(workspace) ?? "";
}

export const GENERIC_PROJECT_DIRS: ReadonlySet<string> = new Set([
  "src",
  "app",
  "apps",
  "web",
  "server",
  "client",
  "code",
  "work",
  "works",
  "project",
  "projects",
  "desktop",
  "documents",
  "downloads",
  "home",
  "users",
  "user",
  "root",
  "tmp",
  "temp",
  "var",
  "workspace",
  "workspaces",
  "worktree",
  "worktrees",
  "docs",
  "doc",
  "package",
  "packages",
  "demo",
  "demos",
  "test",
  "tests",
  "repo",
  "repos",
  "git",
  "dev",
  "public",
  "private",
  "local",
  "dist",
  "build",
  "out",
  "lib",
  "libs",
  "bin",
  "cmd",
  "pkg",
  "internal",
  "api",
  "ui",
  "frontend",
  "backend",
  "fullstack",
  "monorepo",
  "main",
  "master",
  "default",
  "untitled",
  "new folder",
]);

/** Extract and validate a clean project basename for cloud recall hints, or null. */
export function sanitizeCurrentProject(workspacePath: unknown): string | null {
  if (typeof workspacePath !== "string") return null;
  if (/[\x00-\x1f\x7f]/.test(workspacePath)) return null;
  const trimmed = workspacePath.trim();
  if (!trimmed) return null;
  const rawSegments = trimmed.split(/[/\\]+/).filter(Boolean);
  if (rawSegments.length === 0) return null;
  if (rawSegments.includes("..")) return null;
  const rawBase = rawSegments[rawSegments.length - 1];
  if (rawBase.length > 128) return null;

  const base = sanitizeContextHint(trimmed);
  if (!base || base.length > 128) return null;
  if (/[/\\:]/.test(base) || base.includes("..") || base === ".") return null;
  if (GENERIC_PROJECT_DIRS.has(base.toLowerCase())) return null;
  return base;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
