import { createHash } from "node:crypto";
import path from "node:path";
import { captureHooksDrift } from "./automatic-install-drift.js";
import { PLUGIN_HOOKS } from "./codebuddy-plugin.js";
import { sameNormalizedPath } from "./private-fs.js";
import {
  asInstalled,
  expectedPluginHookFiles,
  planRecallInstall,
  type RecallHostLayout,
  type RecallInstallPlan,
  type RecallRuntime,
  readInstalledRecallCommand,
  renderSkillContent,
  SKILL_VERSION,
} from "./recall-installer.js";
import { probeRecallInstall, type RecallProbe } from "./recall-probe.js";

/** Whether the call-rule skill on disk still matches what we ship.
 *
 * Three states rather than a boolean, because a boolean cannot separate the
 * two failures that matter: the template moved and the bytes are still ours
 * (`stale`, safe to rewrite), against the user edited the skill
 * (`modified`, their asset — rewrite only with an explicit confirmation).
 */
export type SkillDriftState = "in_sync" | "stale" | "modified";

export interface SkillDrift {
  hostId: string;
  state: SkillDriftState;
  /** Version embedded in the disk skill, when the marker is ours. */
  installedVersion: number | null;
  currentVersion: number;
  skillPath: string | null;
  detail: string;
}

export interface SkillSyncPlan {
  drift: SkillDrift;
  plan: RecallInstallPlan;
  /** True when applying would overwrite bytes the user wrote by hand. */
  requiresConfirmation: boolean;
}

export interface HostHealth {
  hostId: string;
  hostLabel: string;
  /** R-24: whether the recall link reaches the app. */
  link: RecallProbe;
  /** R-33: whether the call-rule skill is current. Null when this host has none. */
  skill: SkillDrift | null;
}

/** Read the skill the host will load, wherever this layout keeps it. */
export function skillFilePath(layout: RecallHostLayout): string | null {
  if (layout.skillPath !== null) return layout.skillPath;
  if (layout.plugin !== undefined) {
    return path.join(
      layout.plugin.installRoot,
      "skills",
      layout.plugin.skillName,
      "SKILL.md",
    );
  }
  return null;
}

/** Where the skill a host has now actually sits.
 *
 * Differs from `skillFilePath` only on a host last installed before the
 * MemHub rename, whose skill is still under the old name. Drift has to read
 * that one, or a stale install reads as none and never gets synced.
 */
async function installedSkillFile(
  layout: RecallHostLayout,
): Promise<string | null> {
  const current = skillFilePath(layout);
  if (current === null || (await readOptional(current)) !== null) {
    return current;
  }
  if (layout.plugin !== undefined) {
    const legacy = path.join(
      layout.plugin.installRoot,
      "skills",
      layout.plugin.pluginName,
      "SKILL.md",
    );
    return (await readOptional(legacy)) === null ? current : legacy;
  }
  return (await asInstalled(layout)).skillPath;
}

/** Compare the skill, and a plugin's hook file, to what we would write today.
 *
 * A plugin's hooks change without its skill changing — the recall injection
 * hook arrived that way — so the hook file is judged by the same rule: still
 * the bytes we journaled is stale, anything else is the user's edit.
 */
export async function checkSkillDrift(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
): Promise<SkillDrift | null> {
  const fileSkill = await checkSkillFileDrift(layout, runtime);
  const skill =
    fileSkill ??
    (layout.skillPath === null &&
    (await readOptional(layout.journalPath)) !== null
      ? {
          hostId: layout.hostId,
          state: "in_sync" as const,
          installedVersion: null,
          currentVersion: SKILL_VERSION,
          skillPath: layout.journalPath,
          detail: "native automatic recall integration",
        }
      : null);
  if (skill === null || skill.state === "modified") return skill;
  const hooks = await pluginHooksDrift(layout, runtime);
  if (hooks === "modified") {
    return {
      ...skill,
      state: "modified",
      detail: "the plugin hook file was edited after install",
    };
  }
  if (hooks === "stale" && skill.state === "in_sync") {
    return {
      ...skill,
      state: "stale",
      detail: "plugin hooks are still ours, but have moved since install",
    };
  }
  const capture = await captureHooksDrift(layout, runtime);
  if (capture === "modified") {
    return {
      ...skill,
      state: "modified",
      detail: "the managed command hooks were edited after install",
    };
  }
  if (capture === "stale" && skill.state === "in_sync") {
    return {
      ...skill,
      state: "stale",
      detail: "managed automatic recall and capture integration needs updating",
    };
  }
  if (layout.hostId === "antigravity" && skill.state === "in_sync") {
    const installed = await readInstalledRecallCommand(layout);
    if (
      installed !== null &&
      (installed.tools?.MemoryCloud_recall?.eager !== undefined ||
        installed.tools?.MemoryCloud_write?.eager !== undefined)
    ) {
      return {
        ...skill,
        state: "stale",
        detail: "antigravity MCP tools still contain deprecated eager configuration",
      };
    }
  }
  return skill;
}

function commandValues(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) commandValues(item, found);
  } else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.command === "string") found.push(record.command);
    for (const item of Object.values(record)) commandValues(item, found);
  }
  return found;
}

async function pluginHooksDrift(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
): Promise<"in_sync" | "stale" | "modified" | null> {
  const expectedFiles = expectedPluginHookFiles(layout, runtime);
  if (expectedFiles.length === 0 || layout.plugin === undefined) return null;
  const hooksEntry = expectedFiles.find(
    (item) => item.relativePath === PLUGIN_HOOKS,
  );
  if (!hooksEntry) return null;
  const hooksPath = path.join(layout.plugin.installRoot, PLUGIN_HOOKS);
  const onDisk = await readOptional(hooksPath);
  if (onDisk === null) return "in_sync";
  let stale = false;
  if (onDisk !== hooksEntry.content) {
    const journaled = await readJournaledPluginHash(layout, hooksPath);
    if (journaled !== null && journaled === hash(onDisk)) {
      stale = true;
    } else if (isRecognizableWorkbuddyHookFile(onDisk)) {
      stale = true;
    } else {
      return "modified";
    }
  }
  for (const configFile of expectedFiles) {
    if (configFile.relativePath === PLUGIN_HOOKS) continue;
    const configPath = path.join(
      layout.plugin.installRoot,
      configFile.relativePath,
    );
    const current = await readOptional(configPath);
    if (current === configFile.content) continue;
    if (current === null) {
      stale = true;
      continue;
    }
    const journaled = await readJournaledPluginHash(layout, configPath);
    if (journaled !== null && journaled === hash(current)) {
      stale = true;
    } else {
      return "modified";
    }
  }
  return stale ? "stale" : "in_sync";
}

/** A plugin hook file old enough that the journal may be absent.
 *
 * A missing journal must not turn our own previous hook into a user edit.
 * Recognize only the structure and the One Memory commands this installer
 * wrote; any foreign or edited structure remains `modified`.
 */
function isRecognizableWorkbuddyHookFile(raw: string): boolean {
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    return false;
  }
  const hooks = (document as { hooks?: unknown }).hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return false;
  const record = hooks as Record<string, unknown>;
  const commands = (event: string): string[] =>
    Array.isArray(record[event])
      ? (record[event] as unknown[]).flatMap((entry) => commandValues(entry))
      : [];
  const start = commands("SessionStart");
  const prompt = commands("UserPromptSubmit");
  const stop = commands("Stop");
  const isInject = (value: string): boolean =>
    value.includes("--inject workbuddy") || value.includes("--inject-config");
  const isCapture = (value: string): boolean =>
    value.includes("capture workbuddy") ||
    (value.includes("capture --fail-open") && value.includes("workbuddy")) ||
    value.includes("--capture-config");
  const isSyncNotify = (value: string): boolean =>
    value.includes("--sync-notify workbuddy") ||
    (value.includes("--sync-notify-config") && value.includes("workbuddy"));
  return (
    start.some(isInject) &&
    (prompt.some(isInject) || prompt.some(isCapture)) &&
    (stop.some(isCapture) || stop.some(isSyncNotify))
  );
}

async function checkSkillFileDrift(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
): Promise<SkillDrift | null> {
  const skillPath = await installedSkillFile(layout);
  if (skillPath === null) return null;

  const onDisk = await readOptional(skillPath);
  if (onDisk === null) return null;
  if (!isManagedSkill(onDisk)) {
    // Present but not ours. Treated as modified so sync asks before touching.
    return {
      hostId: layout.hostId,
      state: "modified",
      installedVersion: null,
      currentVersion: SKILL_VERSION,
      skillPath,
      detail: "this skill is not marked as managed by Memory Cloud",
    };
  }

  const expected = renderSkillContent(layout.channel, runtime);
  const installedVersion = readSkillVersion(onDisk);
  if (onDisk === expected) {
    return {
      hostId: layout.hostId,
      state: "in_sync",
      installedVersion,
      currentVersion: SKILL_VERSION,
      skillPath,
      detail: "call rules match the template shipping with this app",
    };
  }

  // Content differs. Stale means the bytes are still exactly what we last
  // wrote (journal fingerprint matches); anything else is the user's edit.
  const journalHash = await readInstalledSkillHash(layout);
  const onDiskHash = hash(onDisk);
  if (journalHash !== null && onDiskHash === journalHash) {
    return {
      hostId: layout.hostId,
      state: "stale",
      installedVersion,
      currentVersion: SKILL_VERSION,
      skillPath,
      detail:
        "call rules are still ours, but the template has moved since install",
    };
  }
  return {
    hostId: layout.hostId,
    state: "modified",
    installedVersion,
    currentVersion: SKILL_VERSION,
    skillPath,
    detail: "the call-rule skill was edited after install",
  };
}

/** Plan a sync of the call-rule skill through the ordinary install path.
 *
 * Returns a plan rather than writing, so preview and apply stay one path, and
 * so a modified skill can be shown as a conflict before anything is touched.
 */
export async function planSkillSync(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
): Promise<SkillSyncPlan | null> {
  const drift = await checkSkillDrift(layout, runtime);
  if (drift === null || drift.state === "in_sync") return null;
  // Takeover: the entry being replaced is our own (stale) or was ours and is
  // now edited (modified). Without it the planner would refuse to touch a
  // skill it no longer recognises as matching the journal.
  const plan = await planRecallInstall(layout, runtime, { takeover: true });
  return {
    drift,
    plan,
    requiresConfirmation: drift.state === "modified",
  };
}

/** Link state and call-rule state in one round trip for the detail page. */
export async function hostHealthCheck(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
): Promise<HostHealth> {
  const [link, skill] = await Promise.all([
    probeRecallInstall(layout),
    checkSkillDrift(layout, runtime),
  ]);
  return {
    hostId: layout.hostId,
    hostLabel: layout.hostLabel,
    link,
    skill,
  };
}

const MANAGED_PATTERN =
  /<!--\s*one-memory-managed(?:\s+skill-version=(\d+))?\s*-->/;

export function isManagedSkill(text: string): boolean {
  return MANAGED_PATTERN.test(text) || text.includes("one-memory-managed:v1");
}

export function readSkillVersion(text: string): number | null {
  const match = text.match(MANAGED_PATTERN);
  if (match?.[1] !== undefined) return Number(match[1]);
  // Legacy marker from before versioned skills.
  if (text.includes("<!-- one-memory-managed:v1 -->")) return 1;
  return null;
}

async function readInstalledSkillHash(
  layout: RecallHostLayout,
): Promise<string | null> {
  const raw = await readOptional(layout.journalPath);
  if (raw === null) return null;
  try {
    const journal = JSON.parse(raw) as { installed_skill_hash?: string | null };
    return typeof journal.installed_skill_hash === "string"
      ? journal.installed_skill_hash
      : null;
  } catch {
    return null;
  }
}

async function readJournaledPluginHash(
  layout: RecallHostLayout,
  filePath: string,
): Promise<string | null> {
  const raw = await readOptional(layout.journalPath);
  if (raw === null) return null;
  try {
    const journal = JSON.parse(raw) as {
      plugin_files?: Array<{ path?: unknown; hash?: unknown }>;
    };
    const entry = journal.plugin_files?.find(
      (file) =>
        typeof file.path === "string" &&
        sameNormalizedPath(file.path, filePath),
    );
    return typeof entry?.hash === "string" ? entry.hash : null;
  } catch {
    return null;
  }
}

async function readOptional(targetPath: string): Promise<string | null> {
  try {
    const { readFile } = await import("node:fs/promises");
    return await readFile(targetPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
