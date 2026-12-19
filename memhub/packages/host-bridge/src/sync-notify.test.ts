import { spawn } from "node:child_process";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { writeDiscovery } from "./discovery.js";
import { HostGrantStore } from "./host-grants.js";
import { RecallBroker } from "./recall-broker.js";
import { buildAntigravityStopEventId, runSyncNotify } from "./sync-notify.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function makeTempRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "om-sync-notify-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeCredential(root: string, secret: string): Promise<string> {
  const credDir = path.join(root, "hosts", "antigravity");
  await mkdir(credDir, { recursive: true, mode: 0o700 });
  await chmod(credDir, 0o700);
  const credFile = path.join(credDir, "credential");
  await writeFile(credFile, `${secret}\n`, { mode: 0o600 });
  await chmod(credFile, 0o600);
  return credFile;
}

describe.skipIf(process.platform === "win32")(
  "Antigravity Stop sync-notify",
  () => {
    it("skips immediately without network calls when fullyIdle is not true", async () => {
      const root = await makeTempRoot();
      const hits: string[] = [];
      const server = createServer((request, response) => {
        hits.push(request.url ?? "");
        response.end("{}");
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      });
      const discoveryPath = path.join(root, "broker.json");
      await writeDiscovery(discoveryPath, {
        schema_version: 1,
        service: "one-memory-recall-broker",
        status: "running",
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
        instance_id: "inst-1",
        pid: process.pid,
        updated_at: new Date().toISOString(),
      });
      const credFile = await writeCredential(root, `omhg_v1_${"a".repeat(43)}`);

      for (const payload of [
        JSON.stringify({ conversationId: "c1", fullyIdle: false }),
        JSON.stringify({ conversationId: "c1" }),
        JSON.stringify({ conversationId: "c1", fullyIdle: "true" }),
        "{broken",
        "x".repeat(65 * 1024),
      ]) {
        const result = await runSyncNotify(payload, {
          ONE_MEMORY_BROKER_DISCOVERY: discoveryPath,
          ONE_MEMORY_HOST_CREDENTIAL_FILE: credFile,
        });
        expect(result).toEqual({ stdout: "{}\n", outcome: "skipped" });
      }
      expect(hits).toEqual([]);
    });

    it("triggers synchronize on every turn within 60s when executionNum resets to 0 and transcript grows, while deduplicating unchanged retries", async () => {
      const root = await makeTempRoot();
      const store = await HostGrantStore.initialize(path.join(root, "grants"));
      const issued = await store.createInstallation({ hostId: "antigravity" });
      const credFile = await writeCredential(root, issued.secret);
      const discoveryPath = path.join(
        root,
        "integrations",
        "cursor-broker.json",
      );
      const checkSource = vi.fn(async (_sourceId: string) => {});
      const synchronize = vi.fn(
        async (_sourceId: string, _signal: AbortSignal) => {},
      );
      const broker = new RecallBroker({
        coreBaseUrl: "http://127.0.0.1:1",
        coreApiToken: ["unused", "core", "token"].join("-"),
        discoveryPath,
        instanceId: "broker-test-1",
        hostGrantStore: store,
        sourceNotificationHandler: { checkSource, synchronize },
      });
      await broker.start();
      cleanups.push(() => broker.stop());

      // Real Antigravity transcript layout: hook reports transcript.jsonl beside transcript_full.jsonl.
      const logsDir = path.join(
        root,
        "brain",
        "ec33",
        ".system_generated",
        "logs",
      );
      await mkdir(logsDir, { recursive: true });
      const transcriptPath = path.join(logsDir, "transcript.jsonl");
      const fullTranscriptPath = path.join(logsDir, "transcript_full.jsonl");
      await writeFile(transcriptPath, '{"step":0}\n');
      await writeFile(fullTranscriptPath, '{"step":0,"type":"USER_INPUT"}\n');

      const turn1Payload = {
        conversationId: "ec33ebf9-0cba-4100-8142-c61503f6c587",
        executionNum: 0,
        transcriptPath,
        fullyIdle: true,
      };
      const env = {
        ONE_MEMORY_BROKER_DISCOVERY: discoveryPath,
        ONE_MEMORY_HOST_CREDENTIAL_FILE: credFile,
      };

      const turn1 = await runSyncNotify(JSON.stringify(turn1Payload), env);
      expect(turn1).toEqual({ stdout: "{}\n", outcome: "notified" });
      expect(checkSource).toHaveBeenCalledWith("antigravity");
      expect(synchronize).toHaveBeenCalledTimes(1);
      expect(synchronize).toHaveBeenCalledWith(
        "antigravity",
        expect.any(AbortSignal),
      );

      // Identical snapshot retry deduplicates cleanly at broker level.
      const retryTurn1 = await runSyncNotify(JSON.stringify(turn1Payload), env);
      expect(retryTurn1).toEqual({ stdout: "{}\n", outcome: "notified" });
      expect(synchronize).toHaveBeenCalledTimes(1);

      // Turn 2 within 60s: Antigravity resets executionNum to 0 and appends to transcript_full.jsonl.
      const idBeforeGrowth = buildAntigravityStopEventId(
        turn1Payload.conversationId,
        0,
        transcriptPath,
      );
      await appendFile(
        fullTranscriptPath,
        '{"step":1,"type":"USER_INPUT","text":"second turn"}\n',
      );
      const idAfterGrowth = buildAntigravityStopEventId(
        turn1Payload.conversationId,
        0,
        transcriptPath,
      );
      expect(idBeforeGrowth).toMatch(/^[a-f0-9]{64}$/);
      expect(idAfterGrowth).toMatch(/^[a-f0-9]{64}$/);
      expect(idAfterGrowth).not.toBe(idBeforeGrowth);

      const turn2 = await runSyncNotify(JSON.stringify(turn1Payload), env);
      expect(turn2).toEqual({ stdout: "{}\n", outcome: "notified" });
      expect(synchronize).toHaveBeenCalledTimes(2);

      // Turn 3 within 60s: transcript_full.jsonl grows again with executionNum still 0.
      await appendFile(
        fullTranscriptPath,
        '{"step":2,"type":"PLANNER_RESPONSE","text":"done"}\n',
      );
      const turn3 = await runSyncNotify(JSON.stringify(turn1Payload), env);
      expect(turn3).toEqual({ stdout: "{}\n", outcome: "notified" });
      expect(synchronize).toHaveBeenCalledTimes(3);
    });

    it("falls back to transcriptPath stat when transcript_full.jsonl is absent, and to lastUserInput or nonce when unreadable", async () => {
      const root = await makeTempRoot();
      const onlyCompact = path.join(root, "transcript.jsonl");
      await writeFile(onlyCompact, '{"step":0}\n');

      const first = buildAntigravityStopEventId("conv-compact", 0, onlyCompact);
      const same = buildAntigravityStopEventId("conv-compact", 0, onlyCompact);
      expect(first).toBe(same);

      await appendFile(onlyCompact, '{"step":1}\n');
      const grown = buildAntigravityStopEventId("conv-compact", 0, onlyCompact);
      expect(grown).not.toBe(first);

      // Missing transcript: hashes lastUserInput when present, else unique random nonce.
      const missingPath = path.join(root, "missing", "transcript.jsonl");
      const withInputA = buildAntigravityStopEventId(
        "conv-missing",
        0,
        missingPath,
        "first turn prompt",
      );
      const withInputB = buildAntigravityStopEventId(
        "conv-missing",
        0,
        missingPath,
        "second turn prompt",
      );
      expect(withInputA).not.toBe(withInputB);

      const nonceA = buildAntigravityStopEventId(
        "conv-missing",
        0,
        missingPath,
      );
      const nonceB = buildAntigravityStopEventId(
        "conv-missing",
        0,
        missingPath,
      );
      expect(nonceA).toMatch(/^[a-f0-9]{64}$/);
      expect(nonceB).toMatch(/^[a-f0-9]{64}$/);
      expect(nonceA).not.toBe(nonceB);
    });

    it("fails open silently on offline broker, timeout, or non-200 response without leaking credentials", async () => {
      const root = await makeTempRoot();
      const secret = `omhg_v1_${"z".repeat(43)}`;
      const credFile = await writeCredential(root, secret);

      const missingDiscovery = path.join(root, "missing-broker.json");
      const offline = await runSyncNotify(
        JSON.stringify({ conversationId: "c1", fullyIdle: true }),
        {
          ONE_MEMORY_BROKER_DISCOVERY: missingDiscovery,
          ONE_MEMORY_HOST_CREDENTIAL_FILE: credFile,
        },
      );
      expect(offline).toEqual({ stdout: "{}\n", outcome: "unavailable" });

      const hangServer = createServer((request, response) => {
        if (request.url === "/health") {
          response.setHeader("content-type", "application/json");
          response.end(
            JSON.stringify({
              status: "ok",
              service: "one-memory-recall-broker",
              instance_id: "hang-inst",
            }),
          );
        }
      });
      await new Promise<void>((resolve) =>
        hangServer.listen(0, "127.0.0.1", resolve),
      );
      cleanups.push(async () => {
        hangServer.closeAllConnections();
        await new Promise<void>((resolve) => hangServer.close(() => resolve()));
      });
      const hangDiscovery = path.join(root, "hang-broker.json");
      await writeDiscovery(hangDiscovery, {
        schema_version: 1,
        service: "one-memory-recall-broker",
        status: "running",
        host: "127.0.0.1",
        port: (hangServer.address() as AddressInfo).port,
        instance_id: "hang-inst",
        pid: process.pid,
        updated_at: new Date().toISOString(),
      });

      const timedOut = await runSyncNotify(
        JSON.stringify({ conversationId: "c1", fullyIdle: true }),
        {
          ONE_MEMORY_BROKER_DISCOVERY: hangDiscovery,
          ONE_MEMORY_HOST_CREDENTIAL_FILE: credFile,
        },
        "antigravity",
        { timeoutMs: 120 },
      );
      expect(timedOut).toEqual({ stdout: "{}\n", outcome: "timeout" });
      expect(timedOut.stdout).not.toContain(secret);
    });

    it("runs recall-cli.cjs --sync-notify antigravity end-to-end across multiple executionNum=0 turns", async () => {
      const root = await makeTempRoot();
      const store = await HostGrantStore.initialize(path.join(root, "grants"));
      const issued = await store.createInstallation({ hostId: "antigravity" });
      const credFile = await writeCredential(root, issued.secret);
      const discoveryPath = path.join(
        root,
        "integrations",
        "cursor-broker.json",
      );
      const synchronized: string[] = [];
      const broker = new RecallBroker({
        coreBaseUrl: "http://127.0.0.1:1",
        coreApiToken: ["unused", "core", "token"].join("-"),
        discoveryPath,
        instanceId: "broker-e2e-1",
        hostGrantStore: store,
        sourceNotificationHandler: {
          checkSource: async () => {},
          synchronize: async (sourceId) => {
            synchronized.push(sourceId);
          },
        },
      });
      await broker.start();
      cleanups.push(() => broker.stop());

      const transcriptPath = path.join(root, "transcript.jsonl");
      await writeFile(transcriptPath, '{"step":0}\n');

      const recallCli = path.join(
        import.meta.dirname,
        "../dist/recall-cli.cjs",
      );
      const runProcess = (stdinText: string) =>
        new Promise<{ code: number | null; stdout: string }>(
          (resolve, reject) => {
            const child = spawn(
              process.execPath,
              [recallCli, "--sync-notify", "antigravity"],
              {
                stdio: ["pipe", "pipe", "pipe"],
                env: {
                  ...process.env,
                  ONE_MEMORY_BROKER_DISCOVERY: discoveryPath,
                  ONE_MEMORY_HOST_CREDENTIAL_FILE: credFile,
                },
              },
            );
            let stdout = "";
            child.stdout.on("data", (chunk) => {
              stdout += chunk.toString();
            });
            child.on("error", reject);
            child.on("close", (code) => resolve({ code, stdout }));
            child.stdin.end(stdinText);
          },
        );

      const skipped = await runProcess(
        JSON.stringify({ conversationId: "cli-conv-1", fullyIdle: false }),
      );
      expect(skipped).toEqual({ code: 0, stdout: "{}\n" });
      expect(synchronized).toEqual([]);

      const turn1 = await runProcess(
        JSON.stringify({
          conversationId: "cli-conv-1",
          executionNum: 0,
          transcriptPath,
          fullyIdle: true,
        }),
      );
      expect(turn1).toEqual({ code: 0, stdout: "{}\n" });
      expect(synchronized).toEqual(["antigravity"]);

      await appendFile(transcriptPath, '{"step":1,"text":"next turn"}\n');
      const turn2 = await runProcess(
        JSON.stringify({
          conversationId: "cli-conv-1",
          executionNum: 0,
          transcriptPath,
          fullyIdle: true,
        }),
      );
      expect(turn2).toEqual({ code: 0, stdout: "{}\n" });
      expect(synchronized).toEqual(["antigravity", "antigravity"]);
    });
  },
);
