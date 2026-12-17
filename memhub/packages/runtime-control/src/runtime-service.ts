import { randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";

import { processIsAlive } from "./core-supervisor.js";
import { type DiagnosticSink, diagnosticError } from "./diagnostic-log.js";
import {
  assertPrivateNode,
  ensurePrivateDirectory,
  ensurePrivateFile,
  renameWithRetry,
} from "./fs-security.js";
import type { RuntimeConnection } from "./runtime-supervisor.js";

export interface ManagedRuntime {
  readonly connection: RuntimeConnection;
  /** Sidecar (Broker) health as the supervisor last observed it. Optional so a
   * purely Core-based embedder keeps working; when present it is published into
   * the outer service receipt so a *separate* process (`status`) can report
   * `degraded` without sharing memory with the Runtime. */
  readonly sidecarState?: "running" | "failed" | "stopped";
  start(): Promise<unknown>;
  stop(): Promise<void>;
}

export interface RuntimeServiceOptions {
  dataDir: string;
  /** Build the supervisor. `onSidecarFault` must be wired into it so a captured
   * post-start sidecar fault reaches the durable receipt this service writes. */
  createSupervisor(
    onSidecarFault: () => void,
  ): ManagedRuntime | Promise<ManagedRuntime>;
  pid?: number;
  processIsAlive?: (pid: number) => boolean;
  diagnostics?: DiagnosticSink;
  onShutdownRequested?: () => void;
  enableControlServer?: boolean;
}

interface LeaseIdentity {
  dev: bigint;
  ino: bigint;
}

/** Publishes one outer Runtime identity around the Core+sidecar supervisor. */
export class RuntimeService {
  private readonly options: RuntimeServiceOptions;
  private lease: LeaseIdentity | null = null;
  private supervisor: ManagedRuntime | null = null;
  private started = false;
  private stopping: Promise<void> | null = null;
  private receiptConnection: Pick<
    RuntimeConnection,
    "instanceId" | "coreBaseUrl"
  > | null = null;
  private sidecarFailed = false;
  private controlServer: Server | null = null;
  private controlPortValue: number | null = null;

  constructor(options: RuntimeServiceOptions) {
    this.options = options;
  }

  get controlPort(): number | null {
    return this.controlPortValue;
  }

  async start(): Promise<void> {
    if (this.lease || this.started) {
      throw new Error("MemHub Runtime service already started");
    }
    await this.options.diagnostics?.log({
      level: "info",
      component: "runtime.service",
      event: "service.starting",
      outcome: "started",
    });
    try {
      await this.acquireLease();
    } catch (error) {
      let holderPid: number | undefined;
      try {
        const raw = await readFile(
          path.join(this.options.dataDir, "runtime-service.json"),
          "utf8",
        );
        const parsed = JSON.parse(raw) as { pid?: unknown };
        if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid)) {
          holderPid = parsed.pid;
        }
      } catch {
        // Best-effort holder PID lookup.
      }
      await this.options.diagnostics?.log({
        level: "error",
        component: "runtime.service",
        event: "service.start_failed",
        outcome: "failed",
        error_code: "runtime_service_lease_held",
        ...diagnosticError(error),
        ...(holderPid === undefined ? {} : { details: { holder_pid: holderPid } }),
      });
      throw error;
    }
    try {
      const supervisor = await this.options.createSupervisor(() => {
        void this.noteSidecarFault();
      });
      this.supervisor = supervisor;
      await supervisor.start();
      const connection = supervisor.connection;
      this.receiptConnection = {
        instanceId: connection.instanceId,
        coreBaseUrl: connection.coreBaseUrl,
      };
      if (this.options.enableControlServer !== false) {
        await this.startControlServer(connection.coreApiToken);
      }
      await this.writeReceipt(
        "running",
        connection.instanceId,
        connection.coreBaseUrl,
      );
      this.started = true;
      await this.options.diagnostics?.log({
        level: "info",
        component: "runtime.service",
        event: "service.ready",
        outcome: "succeeded",
        instance_id: connection.instanceId,
      });
    } catch (error) {
      await this.options.diagnostics?.log({
        level: "error",
        component: "runtime.service",
        event: "service.start_failed",
        outcome: "failed",
        error_code: "runtime_service_start_failed",
        ...diagnosticError(error),
      });
      // Failed cleanup must retain the live owner for a subsequent stop attempt.
      await this.stop();
      throw error;
    }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (!this.lease) return Promise.resolve();
    const work = Promise.resolve().then(() => this.drain());
    const stopping = work.finally(() => {
      if (this.stopping === stopping) this.stopping = null;
    });
    this.stopping = stopping;
    return stopping;
  }

  /** Record that a sidecar (Broker) faulted after startup.
   *
   * The Runtime keeps running; only the receipt is upgraded to carry
   * `sidecar: "failed"` so a *separate* observer process (`status`, the
   * settings page) reports `degraded` instead of `healthy`. Best-effort and
   * idempotent: a failure to write must never take the daemon down, and the
   * first fault is what matters. */
  async noteSidecarFault(): Promise<void> {
    if (this.sidecarFailed || !this.receiptConnection) return;
    this.sidecarFailed = true;
    await this.writeReceipt(
      "running",
      this.receiptConnection.instanceId,
      this.receiptConnection.coreBaseUrl,
      "failed",
    ).catch(() => undefined);
  }

  private async drain(): Promise<void> {
    if (!this.receiptConnection && this.supervisor) {
      try {
        const connection = this.supervisor.connection;
        this.receiptConnection = {
          instanceId: connection.instanceId,
          coreBaseUrl: connection.coreBaseUrl,
        };
      } catch {
        // Partial startup may have no public identity. Keep the lease, not a fabricated receipt.
      }
    }
    if (this.receiptConnection) {
      await this.writeReceipt(
        "stopping",
        this.receiptConnection.instanceId,
        this.receiptConnection.coreBaseUrl,
      ).catch(() => undefined);
    }
    await this.supervisor?.stop();
    await this.stopControlServer();
    this.started = false;
    this.supervisor = null;
    await this.removeReceipt();
    await this.releaseLease();
    this.receiptConnection = null;
    await this.options.diagnostics?.log({
      level: "info",
      component: "runtime.service",
      event: "service.stopped",
      outcome: "succeeded",
    });
  }

  private async acquireLease(): Promise<void> {
    try {
      await ensurePrivateDirectory(this.options.dataDir);
    } catch (error) {
      throw new Error("runtime_service_data_directory_unsafe", {
        cause: error,
      });
    }
    const lock = this.lockPath();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await mkdir(lock, { mode: 0o700 });
        if (process.platform === "win32") {
          await ensurePrivateDirectory(lock);
        }
        const identity = await lstat(lock, { bigint: true });
        this.lease = { dev: identity.dev, ino: identity.ino };
        try {
          await privateWrite(
            path.join(lock, "owner.json"),
            JSON.stringify({
              pid: this.pid(),
              created_at: new Date().toISOString(),
            }),
          );
        } catch (error) {
          await this.releaseLease();
          throw error;
        }
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) {
          throw new Error("runtime_service_lock_unavailable", { cause: error });
        }
        await this.removeStaleLease(lock);
      }
    }
  }

  private async removeStaleLease(lock: string): Promise<void> {
    try {
      await assertPrivateNode(lock, {
        expectedType: "directory",
        forbiddenModeMask: 0o077,
      });
    } catch {
      throw new Error("runtime_service_lock_unsafe");
    }
    let owner: unknown;
    try {
      owner = JSON.parse(await readFile(path.join(lock, "owner.json"), "utf8"));
    } catch {
      throw new Error("runtime_service_lock_invalid");
    }
    const pid =
      owner && typeof owner === "object"
        ? (owner as { pid?: unknown }).pid
        : undefined;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) {
      throw new Error("runtime_service_lock_invalid");
    }
    if ((this.options.processIsAlive ?? processIsAlive)(pid)) {
      throw new Error("runtime_service_already_running");
    }
    const stale = `${lock}.stale.${randomUUID()}`;
    await renameWithRetry(lock, stale);
    await rm(stale, { recursive: true });
  }

  private async releaseLease(): Promise<void> {
    const lease = this.lease;
    this.lease = null;
    if (!lease) return;
    const lock = this.lockPath();
    const current = await lstat(lock, { bigint: true }).catch(() => null);
    if (!current || current.dev !== lease.dev || current.ino !== lease.ino)
      return;
    await rm(path.join(lock, "owner.json"), { force: true });
    await rmdir(lock).catch(() => undefined);
  }

  private async writeReceipt(
    status: "running" | "stopping",
    instanceId: string,
    coreBaseUrl: string,
    sidecar?: "running" | "failed",
  ): Promise<void> {
    const url = new URL(coreBaseUrl);
    if (url.hostname !== "127.0.0.1" || !url.port) {
      throw new Error("runtime_service_core_invalid");
    }
    await privateWrite(
      this.receiptPath(),
      JSON.stringify(
        {
          schema_version: 1,
          service: "one-memory-runtime",
          status,
          instance_id: instanceId,
          pid: this.pid(),
          core_port: Number(url.port),
          ...(this.controlPortValue === null
            ? {}
            : { control_port: this.controlPortValue }),
          ...(sidecar === undefined ? {} : { sidecar }),
          started_at: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
  }

  private async removeReceipt(): Promise<void> {
    await rm(this.receiptPath(), { force: true });
  }

  private receiptPath(): string {
    return path.join(this.options.dataDir, "runtime-service.json");
  }

  private lockPath(): string {
    return path.join(this.options.dataDir, "runtime-service.lock");
  }

  private pid(): number {
    return this.options.pid ?? process.pid;
  }

  private async startControlServer(apiToken: string): Promise<void> {
    const expectedToken = Buffer.from(apiToken, "utf8");
    const server = createServer((request, response) => {
      const remote = request.socket.remoteAddress ?? "";
      if (
        remote !== "127.0.0.1" &&
        remote !== "::1" &&
        remote !== "::ffff:127.0.0.1"
      ) {
        response.writeHead(403, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "loopback_only" }));
        return;
      }
      if (request.method !== "POST" || request.url !== "/internal/shutdown") {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      const header = request.headers.authorization;
      const provided =
        typeof header === "string" && header.startsWith("Bearer ")
          ? Buffer.from(header.slice("Bearer ".length), "utf8")
          : null;
      if (
        !provided ||
        provided.length !== expectedToken.length ||
        !timingSafeEqual(provided, expectedToken)
      ) {
        response.writeHead(401, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      response.writeHead(202, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
      setImmediate(() => {
        if (this.options.onShutdownRequested) {
          this.options.onShutdownRequested();
        } else {
          void this.stop();
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new Error("runtime_service_control_server_invalid");
    }
    this.controlServer = server;
    this.controlPortValue = address.port;
  }

  private async stopControlServer(): Promise<void> {
    const server = this.controlServer;
    this.controlServer = null;
    this.controlPortValue = null;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

async function privateWrite(target: string, value: string): Promise<void> {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${value}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    await ensurePrivateFile(temporary);
    await renameWithRetry(temporary, target);
    await ensurePrivateFile(target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
