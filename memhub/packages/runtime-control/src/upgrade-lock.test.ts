import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireUpgradeLock,
  DEFAULT_UPGRADE_LOCK_STALE_TTL_MS,
  releaseUpgradeLock,
  UpgradeLockBusyError,
  upgradeLockPath,
  withUpgradeLock,
} from "./upgrade-lock.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "memcloud-lock-test-"));
  await chmod(dir, 0o700);
  roots.push(dir);
  return dir;
}

describe("upgrade-lock", () => {
  it("acquires exclusively, rejects live contention, and releases cleanly", async () => {
    const dataDir = await makeTempDir();
    const handle = await acquireUpgradeLock(dataDir, {
      pid: 4242,
      nowMs: Date.parse("2026-12-01T12:00:00.000Z"),
      processIsAlive: (pid) => pid === 4242,
    });
    const owner = JSON.parse(
      await readFile(path.join(upgradeLockPath(dataDir), "owner.json"), "utf8"),
    ) as { pid: number; created_at: string };
    expect(owner.pid).toBe(4242);

    await expect(
      acquireUpgradeLock(dataDir, {
        pid: 4343,
        nowMs: Date.parse("2026-12-01T12:01:00.000Z"),
        processIsAlive: (pid) => pid === 4242,
      }),
    ).rejects.toBeInstanceOf(UpgradeLockBusyError);

    await releaseUpgradeLock(handle);

    const ran = await withUpgradeLock(
      dataDir,
      async () => "ok",
      { pid: 4343, processIsAlive: () => true },
    );
    expect(ran).toBe("ok");
  });

  it("recovers immediately when owning PID is dead", async () => {
    const dataDir = await makeTempDir();
    const lockDir = upgradeLockPath(dataDir);
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(
      path.join(lockDir, "owner.json"),
      JSON.stringify({ pid: 9999, created_at: "2026-12-01T12:00:00.000Z" }),
      { mode: 0o600 },
    );

    const handle = await acquireUpgradeLock(dataDir, {
      pid: 5555,
      nowMs: Date.parse("2026-12-01T12:00:05.000Z"),
      processIsAlive: () => false,
    });
    await releaseUpgradeLock(handle);
  });

  it("recovers expired lock even when PID appears alive (PID reuse guard)", async () => {
    const dataDir = await makeTempDir();
    const lockDir = upgradeLockPath(dataDir);
    await mkdir(lockDir, { mode: 0o700 });
    const createdAt = Date.parse("2026-12-01T09:00:00.000Z");
    await writeFile(
      path.join(lockDir, "owner.json"),
      JSON.stringify({ pid: 4242, created_at: new Date(createdAt).toISOString() }),
      { mode: 0o600 },
    );

    const handle = await acquireUpgradeLock(dataDir, {
      pid: 5555,
      nowMs: createdAt + DEFAULT_UPGRADE_LOCK_STALE_TTL_MS + 1000,
      processIsAlive: () => true,
    });
    await releaseUpgradeLock(handle);
  });

  it("respects grace period when owner.json is missing (concurrent mkdir race)", async () => {
    const dataDir = await makeTempDir();
    const lockDir = upgradeLockPath(dataDir);
    await mkdir(lockDir, { mode: 0o700 });

    await expect(
      acquireUpgradeLock(dataDir, {
        pid: 5555,
        nowMs: Date.now(),
        missingOwnerGraceMs: 30_000,
        processIsAlive: () => true,
      }),
    ).rejects.toBeInstanceOf(UpgradeLockBusyError);

    const handle = await acquireUpgradeLock(dataDir, {
      pid: 5555,
      nowMs: Date.now() + 60_000,
      missingOwnerGraceMs: 30_000,
      processIsAlive: () => true,
    });
    await releaseUpgradeLock(handle);
  });

  it("refuses stale-lock reclaim while another reclaim guard is active", async () => {
    const dataDir = await makeTempDir();
    const lockDir = upgradeLockPath(dataDir);
    const reclaimGuard = `${lockDir}.reclaim.lock`;
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(
      path.join(lockDir, "owner.json"),
      JSON.stringify({ pid: 9999, created_at: "2026-12-01T12:00:00.000Z" }),
      { mode: 0o600 },
    );
    await mkdir(reclaimGuard, { mode: 0o700 });

    await expect(
      acquireUpgradeLock(dataDir, {
        pid: 5555,
        nowMs: Date.now(),
        processIsAlive: () => false,
      }),
    ).rejects.toBeInstanceOf(UpgradeLockBusyError);

    // Dead owner lock must remain intact when reclaim guard blocked contention.
    const owner = JSON.parse(
      await readFile(path.join(lockDir, "owner.json"), "utf8"),
    ) as { pid: number };
    expect(owner.pid).toBe(9999);
  });
});
