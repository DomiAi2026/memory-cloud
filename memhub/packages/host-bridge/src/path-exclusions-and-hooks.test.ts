import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runAutoRecall } from "./auto-recall.js";
import { CloudMcpSession } from "./mcp-cloud-session.js";
import { createClaudeEventAdapter } from "./memmy-adapter/claude-code/event-adapter.js";
import { memorySessionStore } from "./memmy-adapter/claude-code/session-state.js";
import {
  addExcludedDirectory,
  clearExclusionsCache,
  isAnyPathExcluded,
  isPathExcluded,
  listExcludedDirectories,
  removeExcludedDirectory,
} from "./path-exclusions.js";
import { runRecallCli } from "./recall-cli.js";
import { runRecallInjection } from "./recall-injection-runner.js";
import { sanitizeCurrentProject } from "./recall-query.js";
import { runSyncNotify } from "./sync-notify.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  clearExclusionsCache();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn?.();
  }
});

async function makeTempSandbox() {
  const root = await mkdtemp(path.join(os.tmpdir(), "om-mem48-hb-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const dataDir = path.join(root, "data");
  await mkdir(home, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  return { root, home, dataDir, env: { ...process.env, HOME: home, ONE_MEMORY_DATA_DIR: dataDir } };
}

describe("path exclusions engine", () => {
  it("writes sync-excludes.json atomically (0600), rejects $HOME and root, hot-reloads, and honors .memcloudignore", async () => {
    const { root, home, dataDir, env } = await makeTempSandbox();
    const secret = path.join(home, "work", "secret");
    const sibling = path.join(home, "work", "secret2");
    await mkdir(secret, { recursive: true });
    await mkdir(sibling, { recursive: true });
    const symlinkAlias = path.join(root, "alias-secret");
    await symlink(secret, symlinkAlias);

    await expect(
      addExcludedDirectory(home, { dataDir, home, environment: env }),
    ).rejects.toThrow("excluded_directory_cannot_be_home");
    await expect(
      addExcludedDirectory("/", { dataDir, home, environment: env }),
    ).rejects.toThrow("excluded_directory_cannot_be_root");

    const added = await addExcludedDirectory(secret, {
      dataDir,
      home,
      environment: env,
    });
    expect(added.added).toBe(true);
    const configFile = path.join(dataDir, "sync-excludes.json");
    if (process.platform !== "win32") {
      expect((await stat(configFile)).mode & 0o777).toBe(0o600);
    }

    expect(isPathExcluded(path.join(secret, "nested"), { dataDir, home, environment: env })).toBe(true);
    expect(isPathExcluded(path.join(symlinkAlias, "nested"), { dataDir, home, environment: env })).toBe(true);
    expect(isPathExcluded(sibling, { dataDir, home, environment: env })).toBe(false);
    expect(listExcludedDirectories({ dataDir, home, environment: env })).toEqual([secret]);

    // Hot-reload when file is replaced directly on disk without clearing cache
    const replacement = path.join(home, "work", "other-secret");
    await mkdir(replacement, { recursive: true });
    await writeFile(
      configFile,
      JSON.stringify({ version: 1, directories: [replacement] }),
      "utf8",
    );
    expect(isPathExcluded(replacement, { dataDir, home, environment: env })).toBe(true);
    expect(isPathExcluded(secret, { dataDir, home, environment: env })).toBe(false);

    const removed = await removeExcludedDirectory(replacement, {
      dataDir,
      home,
      environment: env,
    });
    expect(removed.removed).toBe(true);
    expect(isPathExcluded(replacement, { dataDir, home, environment: env })).toBe(false);

    // .memcloudignore in $HOME must NOT exclude subdirectories, while project .memcloudignore does
    await writeFile(path.join(home, ".memcloudignore"), "", "utf8");
    expect(isPathExcluded(sibling, { dataDir, home, environment: env })).toBe(false);
    await writeFile(path.join(secret, ".memcloudignore"), "", "utf8");
    expect(isPathExcluded(path.join(secret, "deep"), { dataDir, home, environment: env })).toBe(true);
  });
});

describe("sanitizeCurrentProject", () => {
  it("extracts project basenames and filters generic or invalid inputs", () => {
    expect(sanitizeCurrentProject("/Users/alice/work/memory-cloud")).toBe("memory-cloud");
    expect(sanitizeCurrentProject("file:///Users/alice/code/billing-api")).toBe("billing-api");
    for (const generic of [
      "/Users/alice/work/src",
      "/Users/alice/work",
      "/Users/alice/Desktop",
      "/Users/alice/repo/packages",
      "/Users/alice/repo/worktrees",
      "/Users/alice/docs",
      "/Users/alice",
      "/tmp/demo",
    ]) {
      expect(sanitizeCurrentProject(generic)).toBeNull();
    }
    expect(sanitizeCurrentProject("/repo/bad\x00name")).toBeNull();
    expect(sanitizeCurrentProject(`/repo/${"a".repeat(129)}`)).toBeNull();
    expect(sanitizeCurrentProject("/repo/..")).toBeNull();
  });
});

describe("hooks, CLI recall, and MCP exclusions + current_project", () => {
  it("blocks autoRecall, WorkBuddy injection, syncNotify, recallCli, and contextCli in excluded dirs", async () => {
    const { home, dataDir, env } = await makeTempSandbox();
    const secret = path.join(home, "secret-proj");
    await mkdir(secret, { recursive: true });
    await addExcludedDirectory(secret, { dataDir, home, environment: env });

    const lookup = vi.fn(async () => ({ stdout: '{"state":"ok","hits":[]}', exitCode: 0 }));
    const autoRes = await runAutoRecall(
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        prompt: "What is our release checklist?",
        workspace_roots: [path.join(home, "open"), path.join(secret, "sub")],
      }),
      lookup,
      env,
      "antigravity",
    );
    expect(autoRes.outcome).toBe("skipped");
    expect(autoRes.stdout).toBe("{}\n");
    expect(lookup).not.toHaveBeenCalled();

    const cloudLookup = vi.fn(async () => ({ stdout: "{}", exitCode: 0 }));
    const wbRes = await runRecallInjection(
      "workbuddy",
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        cwd: secret,
        prompt: "Check auth design",
      }),
      env,
      { cloudLookup },
    );
    expect(wbRes.outcome).toBe("skipped");
    expect(wbRes.stdout).toBe("");
    expect(cloudLookup).not.toHaveBeenCalled();

    const syncRes = await runSyncNotify(
      JSON.stringify({
        hook_event_name: "turn_end",
        session_id: "s1",
        cwd: secret,
      }),
      env,
      "pi",
      { home },
    );
    expect(syncRes.outcome).toBe("skipped");

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const cliRes = await runRecallCli(
      ["release checklist", "--workspace-path", secret],
      { ...env, ONE_MEMORY_CLOUD_BASE_URL: "https://cloud.example.test" },
      home,
      secret,
    );
    expect(cliRes).toEqual({ stdout: "", exitCode: 0 });
    expect(fetchMock).not.toHaveBeenCalled();

    const ctxRes = await runRecallCli(
      ["--context", "release checklist"],
      env,
      home,
      secret,
    );
    expect(ctxRes).toEqual({ stdout: "", exitCode: 0 });
  });

  it("suppresses current_project in CloudMcpSession when workspacePath is excluded, and forwards it when safe", async () => {
    const { home, dataDir, env } = await makeTempSandbox();
    const secret = path.join(home, "classified-project");
    const openProj = "/srv/work/memory-cloud";
    await mkdir(secret, { recursive: true });
    await addExcludedDirectory(secret, { dataDir, home, environment: env });

    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ results: [] });
      }),
    );

    const openMcp = new CloudMcpSession({
      baseUrl: "https://cloud.example.test",
      tokenSource: { read: () => "tok-1" },
      environment: env,
      workspacePath: openProj,
    });
    await openMcp.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "MemoryCloud_recall", arguments: { query: "deploy" } },
    });
    expect(bodies[0].current_project).toBe("memory-cloud");

    const secretMcp = new CloudMcpSession({
      baseUrl: "https://cloud.example.test",
      tokenSource: { read: () => "tok-1" },
      environment: env,
      workspacePath: secret,
    });
    await secretMcp.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "MemoryCloud_recall", arguments: { query: "deploy" } },
    });
    expect("current_project" in bodies[1]).toBe(false);
  });

  it("Claude Code event adapter persists excluded flag and suppresses UserPromptSubmit & Stop", async () => {
    const { home, dataDir, env } = await makeTempSandbox();
    const prevData = process.env.ONE_MEMORY_DATA_DIR;
    const prevHome = process.env.HOME;
    process.env.ONE_MEMORY_DATA_DIR = dataDir;
    process.env.HOME = home;
    cleanups.push(() => {
      if (prevData === undefined) delete process.env.ONE_MEMORY_DATA_DIR;
      else process.env.ONE_MEMORY_DATA_DIR = prevData;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    });

    const secret = path.join(home, "secret-claude");
    await mkdir(secret, { recursive: true });
    await addExcludedDirectory(secret, { dataDir, home, environment: env });

    const recall = vi.fn(async () => ({
      state: "empty" as const,
      query: "q",
      hits: [],
      scope: "all-apps",
      used_characters: 0,
      truncated: false,
    }));
    const notifySourceChanged = vi.fn(async () => ({ accepted: true as const }));
    const store = memorySessionStore();
    const adapter = createClaudeEventAdapter(
      {
        schemaVersion: 1,
        mode: "recall-and-sync",
        installationId: "00000000-0000-4000-8000-000000000001",
        discoveryPath: path.join(dataDir, "discovery.json"),
        credentialFile: path.join(dataDir, "creds.json"),
        stateDirectory: path.join(dataDir, "state"),
      },
      { recall, notifySourceChanged },
      store,
    );

    const startRes = await adapter.handle({
      hook_event_name: "SessionStart",
      session_id: "cc-sess-1",
      cwd: secret,
    });
    expect(startRes.state).toBe("local");
    expect((await store.read("cc-sess-1"))?.excluded).toBe(true);

    const promptRes = await adapter.handle({
      hook_event_name: "UserPromptSubmit",
      session_id: "cc-sess-1",
      prompt: "Help me edit secrets",
    });
    expect(promptRes.state).toBe("ignored");
    expect(recall).not.toHaveBeenCalled();

    const stopRes = await adapter.handle({
      hook_event_name: "Stop",
      session_id: "cc-sess-1",
    });
    expect(stopRes.state).toBe("ignored");
    expect(notifySourceChanged).not.toHaveBeenCalled();
  });
});
