import path from "node:path";
import { ncodeExtension } from "./capture-extensions.js";
import type { CaptureFile } from "./capture-hooks.js";
import { sameNormalizedPath } from "./private-fs.js";
import type { RecallHostLayout, RecallRuntime } from "./recall-installer.js";

export const NCODE_RECALL_PLUGIN_ID = "memory-cloud-auto-recall";
const NAME = "Memory Cloud Auto Recall";
const VERSION = "1.0.0";
const DESCRIPTION = "Recall relevant Memory Cloud context before each task.";
const MANAGED = "memory-cloud-auto-recall-v1";

type Layout = RecallHostLayout;
type ReadFile = (target: string) => Promise<string | null>;
type Row = Record<string, unknown>;
export type NcodeAutoRecallFile = CaptureFile;

export interface NcodeAutoRecallTargets {
  pluginRoot: string;
  registryPath: string;
  /** Exact plugin files followed by the native host registry. */
  files: string[];
}

/** The installer must apply its ordinary containment checks to both roots. */
export function ncodeAutoRecallTargets(
  layout: Layout,
): NcodeAutoRecallTargets | null {
  if (layout.hostId !== "n-code" || !layout.ncodeDataRoot) return null;
  if (
    !path.isAbsolute(layout.ncodeDataRoot) ||
    path.normalize(layout.ncodeDataRoot) !== layout.ncodeDataRoot ||
    /[\0\r\n]/.test(layout.ncodeDataRoot)
  ) {
    throw new Error("Noomy data root must be an absolute path");
  }
  const pluginRoot = path.join(
    layout.containmentRoot,
    ".one-memory",
    "n-code-auto-recall",
  );
  const registryPath = path.join(
    layout.ncodeDataRoot,
    "plugins",
    "registry.json",
  );
  return {
    pluginRoot,
    registryPath,
    files: [
      path.join(pluginRoot, "manifest.json"),
      path.join(pluginRoot, "main.cjs"),
      path.join(pluginRoot, "src", "recall.js"),
      registryPath,
    ],
  };
}

export { ncodeAutoRecallTargets as targets };

function document(rows: Row[]): string {
  return `${JSON.stringify(rows, null, 2)}\n`;
}

function parseRegistry(raw: string | null): Row[] {
  if (raw === null) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("Noomy plugin registry is not valid JSON");
  }
  if (
    !Array.isArray(value) ||
    value.some((row) => !row || typeof row !== "object" || Array.isArray(row))
  ) {
    throw new Error(
      "Noomy plugin registry must contain an array of plugin records",
    );
  }
  if (value.filter((row) => row.id === NCODE_RECALL_PLUGIN_ID).length > 1) {
    throw new Error(
      "Noomy plugin registry contains duplicate Memory Cloud plugin ids",
    );
  }
  return value as Row[];
}

function assertOwned(row: Row, targets: NcodeAutoRecallTargets): void {
  if (
    typeof row.path !== "string" ||
    !sameNormalizedPath(row.path, targets.pluginRoot) ||
    row.source !== "dev" ||
    row.bundled === true
  ) {
    throw new Error(
      "Noomy plugin id memory-cloud-auto-recall belongs to another installation",
    );
  }
}

function pluginManifest(): string {
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      id: NCODE_RECALL_PLUGIN_ID,
      name: NAME,
      version: VERSION,
      description: DESCRIPTION,
      main: "main.cjs",
      permissions: ["agent.extension"],
      contributes: { agentExtensions: ["src/recall.js"] },
      memoryCloudManaged: MANAGED,
    },
    null,
    2,
  )}\n`;
}

function checkManifest(before: string | null): void {
  if (before === null) return;
  try {
    const manifest = JSON.parse(before);
    if (
      manifest?.id === NCODE_RECALL_PLUGIN_ID &&
      manifest?.memoryCloudManaged === MANAGED
    )
      return;
  } catch {
    // An invalid or foreign file is not safe to adopt.
  }
  throw new Error(
    "Noomy automatic recall plugin directory contains an unowned manifest",
  );
}

function mergedRegistry(
  before: string | null,
  targets: NcodeAutoRecallTargets,
): string {
  const rows = parseRegistry(before);
  const existing = rows.find((row) => row.id === NCODE_RECALL_PLUGIN_ID);
  if (existing) {
    assertOwned(existing, targets);
    // State the host owns stays intact: enabled, scope, permissions, status,
    // timestamps and any additional fields. Revoked permission is never re-granted.
    const updated = {
      ...existing,
      name: NAME,
      version: VERSION,
      description: DESCRIPTION,
    };
    if (JSON.stringify(updated) === JSON.stringify(existing)) return before!;
    return document(rows.map((row) => (row === existing ? updated : row)));
  }
  return document([
    ...rows,
    {
      id: NCODE_RECALL_PLUGIN_ID,
      name: NAME,
      version: VERSION,
      description: DESCRIPTION,
      enabled: true,
      scope: { mode: "global", projects: [] },
      source: "dev",
      bundled: false,
      status: "ready",
      permissions: ["agent.extension"],
      path: targets.pluginRoot,
      capabilities: ["agentExtension"],
      autoUpdate: false,
    },
  ]);
}

/** Prepare files only. Applying the registry requires the installer's host-root guard. */
export async function planNcodeAutoRecall(
  layout: Layout,
  runtime: RecallRuntime,
  readFile: ReadFile,
): Promise<NcodeAutoRecallFile[]> {
  const targets = ncodeAutoRecallTargets(layout);
  if (!targets || !runtime.recallCliPath) return [];
  const before = await Promise.all(targets.files.map(readFile));
  checkManifest(before[0]);
  const after = [
    pluginManifest(),
    "// Memory Cloud agent extension is declared in manifest.json.\nmodule.exports = {};\n",
    ncodeExtension(runtime),
    mergedRegistry(before[3], targets),
  ];
  return targets.files.map((file, index) => ({
    path: file,
    before: before[index],
    after: after[index],
    command: NCODE_RECALL_PLUGIN_ID,
    kind: index === 3 ? "ncode-registry" : "owned",
  }));
}

/** Upgrade checks also work for older MCP-only installs with no capture journal. */
export async function ncodeAutoRecallDrift(
  layout: Layout,
  runtime: RecallRuntime,
  readFile: ReadFile,
): Promise<boolean> {
  return (await planNcodeAutoRecall(layout, runtime, readFile)).some(
    (file) => file.before !== file.after,
  );
}

/** Undo only our registry row. Later plugins and user changes to other rows survive. */
export function stripNcodeAutoRecallRegistry(
  current: string | null,
  previous: string | null,
  layout: Layout,
): string | null {
  const targets = ncodeAutoRecallTargets(layout);
  if (!targets || current === null) return current;
  const rows = parseRegistry(current);
  const existing = rows.find((row) => row.id === NCODE_RECALL_PLUGIN_ID);
  if (!existing) return current;
  assertOwned(existing, targets);
  const original = parseRegistry(previous).find(
    (row) => row.id === NCODE_RECALL_PLUGIN_ID,
  );
  if (original) assertOwned(original, targets);
  const restored = rows.flatMap((row) =>
    row !== existing ? [row] : original ? [original] : [],
  );
  if (restored.length === 0 && previous === null) return null;
  if (JSON.stringify(restored) === JSON.stringify(rows)) return current;
  return document(restored);
}
