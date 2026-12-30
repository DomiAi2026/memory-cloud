import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { namesAutoRecall } from "./auto-recall-hooks.js";
import {
  applyRecallInstall,
  applyRecallUninstall,
  claudeCodeLayout,
  cursorLayout,
  planRecallInstall,
  planRecallUninstall,
  qwenCodeLayout,
} from "./recall-installer.js";
import { planSkillSync } from "./skill-drift.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

describe("automatic prompt hooks across hosts", () => {
  it.each(["cursor", "claude-code", "qwen-code"])(
    "installs, upgrades and runs %s with the existing cloud login",
    async (host) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "auto-recall-host-"));
      cleanup.push(() => rm(root, { recursive: true, force: true }));
      const queries: string[] = [];
      const service = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        queries.push(JSON.parse(Buffer.concat(chunks).toString()).query);
        expect(request.headers.authorization).toBe("Bearer fixture-secret");
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            results: [{ id: "m1", content: "项目使用深绿色" }],
          }),
        );
      });
      await new Promise<void>((resolve) =>
        service.listen(0, "127.0.0.1", resolve),
      );
      cleanup.push(async () => {
        service.closeAllConnections();
        await new Promise<void>((resolve) => service.close(() => resolve()));
      });
      const origin = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
      const dataDir = path.join(root, "data");
      await mkdir(dataDir, { mode: 0o700 });
      await writeFile(
        path.join(dataDir, "cloud-credential.json"),
        JSON.stringify({ base_url: origin, device_token: ["fixture", "secret"].join("-") }),
        { mode: 0o600 },
      );
      const hostDir = path.join(root, host);
      await mkdir(hostDir);
      const layout =
        host === "cursor"
          ? cursorLayout(hostDir)
          : host === "qwen-code"
            ? qwenCodeLayout(hostDir)
            : claudeCodeLayout({
                claudeDir: hostDir,
                configPath: path.join(root, "claude.json"),
              });
      const hooksPath = path.join(
        hostDir,
        host === "cursor" ? "hooks.json" : "settings.json",
      );
      const event = host === "cursor" ? "sessionStart" : "UserPromptSubmit";
      const foreign =
        host === "cursor"
          ? { command: "foreign" }
          : { matcher: "", hooks: [{ type: "command", command: "foreign" }] };
      await writeFile(
        hooksPath,
        JSON.stringify({ custom: "preserve", hooks: { [event]: [foreign] } }),
      );
      const runtime = {
        runtimeCommand: process.execPath,
        mcpEntryPath: path.join(import.meta.dirname, "../dist/mcp.cjs"),
        discoveryPath: path.join(dataDir, "unused-broker.json"),
        recallCliPath: path.join(import.meta.dirname, "../dist/recall-cli.cjs"),
        captureCommand: "/bin/true",
        dataDir,
        cloud: { baseUrl: origin },
      };
      const { recallCliPath: _recall, ...legacy } = runtime;
      await applyRecallInstall(await planRecallInstall(layout, legacy));
      const sync = await planSkillSync(layout, runtime);
      expect(sync?.requiresConfirmation).toBe(false);
      if (!sync) throw new Error("missing automatic hook migration");
      await applyRecallInstall(sync.plan);
      const installed = JSON.parse(await readFile(hooksPath, "utf8"));
      expect(installed.hooks[event]).toContainEqual(foreign);
      expect(installed.custom).toBe("preserve");
      if (host === "qwen-code")
        expect(installed.mcpServers["memory-cloud"]).toBeDefined();
      const hooks = installed.hooks[event].flatMap(
        (group: { command?: string; hooks?: Array<{ command: string }> }) =>
          group.hooks ?? [group],
      );
      const hook = hooks.find((value: { command: string }) =>
        namesAutoRecall(value.command, host),
      );
      expect(hook).toBeDefined();
      if (host === "cursor") {
        expect((hook as { timeout?: number }).timeout).toBe(25);
        expect(installed.hooks.beforeSubmitPrompt).toBeUndefined();
      }
      queries.length = 0;
      const output = await new Promise<string>((resolve, reject) => {
        const child = spawn("/bin/sh", ["-c", hook.command], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MEMCLOUD_DEVICE_TOKEN: "" },
        });
        let stdout = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.on("error", reject);
        child.on("close", (code) =>
          code === 0
            ? resolve(stdout)
            : reject(new Error(`hook failed: ${code}`)),
        );
        child.stdin.end(
          JSON.stringify({
            hook_event_name: event,
            prompt: "帮我设计页面",
            workspace_roots: ["/work/website"],
            cwd: "/work/website",
          }),
        );
      });
      const result = JSON.parse(output);
      expect(
        host === "cursor"
          ? result.additional_context
          : result.hookSpecificOutput.additionalContext,
      ).toContain("项目使用深绿色");
      expect(queries).toEqual(["帮我设计页面"]);
      expect(await planSkillSync(layout, runtime)).toBeNull();
      // Downgrading the managed recall timeout back to legacy 10s must report
      // stale (upgradable) instead of modified (user-edited).
      const legacyDoc = JSON.parse(await readFile(hooksPath, "utf8"));
      if (host === "cursor") {
        const entry = legacyDoc.hooks[event].find((item: { command?: string }) =>
          typeof item.command === "string" && namesAutoRecall(item.command, host),
        );
        entry.timeout = 10;
      } else {
        for (const group of legacyDoc.hooks[event]) {
          for (const h of group.hooks ?? []) {
            if (typeof h.command === "string" && namesAutoRecall(h.command, host)) {
              h.timeout = 10;
            }
          }
        }
      }
      await writeFile(hooksPath, `${JSON.stringify(legacyDoc, null, 2)}\n`);
      const legacySync = await planSkillSync(layout, runtime);
      expect(legacySync?.drift.state).toBe("stale");
      expect(legacySync?.requiresConfirmation).toBe(false);
      await applyRecallInstall(legacySync!.plan);
      await applyRecallUninstall(await planRecallUninstall(layout));
      const restored = JSON.parse(await readFile(hooksPath, "utf8"));
      expect(restored.custom).toBe("preserve");
      expect(restored.hooks[event]).toEqual([foreign]);
      expect(JSON.stringify(restored)).not.toContain("--inject");
      if (host === "qwen-code")
        expect(restored.mcpServers?.["memory-cloud"]).toBeUndefined();
    },
  );
});
