import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readPreviousHealthy,
  writePreviousHealthy,
} from "./auto-update-state.js";
import { DEFAULT_STAGING_MAX_AGE_MS, gcOldVersions } from "./version-gc.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeInstallRoot() {
  const installRoot = await mkdtemp(path.join(os.tmpdir(), "memcloud-gc-test-"));
  await chmod(installRoot, 0o700);
  const versions = path.join(installRoot, "versions");
  await mkdir(versions, { mode: 0o700 });
  roots.push(installRoot);
  return { installRoot, versions };
}

describe("version-gc", () => {
  it("retains current, previous-healthy, keepNames, young staging dirs, and symlinks", async () => {
    const { installRoot, versions } = await makeInstallRoot();
    const outside = await mkdtemp(path.join(os.tmpdir(), "memcloud-gc-outside-"));
    roots.push(outside);

    const names = [
      "0.21.0-b73-darwin-arm64", // current
      "0.20.2-b71-darwin-arm64", // previous-healthy
      "0.20.1-b70-darwin-arm64", // keepNames
      "0.19.0-b60-darwin-arm64", // obsolete -> remove
      "0.21.0-b73-darwin-arm64.stage.young", // young staging -> keep
      "0.20.0-b65-darwin-arm64.stage.old", // old staging -> remove
      ".tmp-young", // young hidden -> keep
      ".tmp-old", // old hidden -> remove
    ];
    for (const name of names) {
      await mkdir(path.join(versions, name), { mode: 0o700 });
    }
    await writeFile(path.join(versions, "plain-file.txt"), "keep");
    await symlink(outside, path.join(versions, "outside-link"));
    await symlink(
      "versions/0.21.0-b73-darwin-arm64",
      path.join(installRoot, "current"),
      "dir",
    );
    await writePreviousHealthy(installRoot, {
      schema_version: 1,
      version_dir_name: "0.20.2-b71-darwin-arm64",
      version: "0.20.2",
      build_number: 71,
      recorded_at: "2026-12-01T12:00:00.000Z",
    });

    const nowMs = Date.now();
    const oldTime = new Date(nowMs - DEFAULT_STAGING_MAX_AGE_MS - 60_000);
    await utimes(
      path.join(versions, "0.20.0-b65-darwin-arm64.stage.old"),
      oldTime,
      oldTime,
    );
    await utimes(path.join(versions, ".tmp-old"), oldTime, oldTime);

    const result = await gcOldVersions({
      installRoot,
      keepNames: ["0.20.1-b70-darwin-arm64"],
      nowMs,
    });

    expect(result.removed.sort()).toEqual([
      ".tmp-old",
      "0.19.0-b60-darwin-arm64",
      "0.20.0-b65-darwin-arm64.stage.old",
    ]);
    expect(result.skippedLocked).toEqual([]);
    // Outside target and protected dirs remain intact.
    expect((await lstat(outside)).isDirectory()).toBe(true);
    expect((await lstat(path.join(versions, "outside-link"))).isSymbolicLink()).toBe(true);
    expect((await lstat(path.join(versions, "0.21.0-b73-darwin-arm64"))).isDirectory()).toBe(true);
    expect((await lstat(path.join(versions, "0.20.2-b71-darwin-arm64"))).isDirectory()).toBe(true);
    expect((await lstat(path.join(versions, "0.20.1-b70-darwin-arm64"))).isDirectory()).toBe(true);
    expect((await lstat(path.join(versions, "0.21.0-b73-darwin-arm64.stage.young"))).isDirectory()).toBe(true);
    expect((await lstat(path.join(versions, ".tmp-young"))).isDirectory()).toBe(true);
    expect((await lstat(path.join(versions, "plain-file.txt"))).isFile()).toBe(true);
  });

  it("silently skips Windows EPERM/EBUSY/EACCES lock errors without throwing", async () => {
    const { installRoot, versions } = await makeInstallRoot();
    await mkdir(path.join(versions, "0.21.0-b73-win32-x64"), { mode: 0o700 });
    await mkdir(path.join(versions, "0.18.0-b50-win32-x64"), { mode: 0o700 });
    await mkdir(path.join(versions, "0.19.0-b60-win32-x64"), { mode: 0o700 });
    await mkdir(path.join(versions, "0.20.0-b70-win32-x64"), { mode: 0o700 });
    await mkdir(path.join(versions, "0.17.0-b40-win32-x64"), { mode: 0o700 });
    await symlink(
      path.join("versions", "0.21.0-b73-win32-x64"),
      path.join(installRoot, "current"),
      "dir",
    );

    const result = await gcOldVersions({
      installRoot,
      platform: "win32",
      rmImpl: async (target) => {
        const base = path.basename(target);
        if (base === "0.18.0-b50-win32-x64") {
          const err = new Error("busy") as NodeJS.ErrnoException;
          err.code = "EBUSY";
          throw err;
        }
        if (base === "0.19.0-b60-win32-x64") {
          const err = new Error("perm") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        }
        if (base === "0.20.0-b70-win32-x64") {
          const err = new Error("access") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        }
        await rm(target, { recursive: true, force: true });
      },
    });

    expect(result.removed).toEqual(["0.17.0-b40-win32-x64"]);
    expect(result.skippedLocked.sort()).toEqual([
      "0.18.0-b50-win32-x64",
      "0.19.0-b60-win32-x64",
      "0.20.0-b70-win32-x64",
    ]);
  });

  it("refuses to delete anything when current symlink escapes versions/", async () => {
    const { installRoot, versions } = await makeInstallRoot();
    const outside = await mkdtemp(path.join(os.tmpdir(), "memcloud-gc-escape-"));
    roots.push(outside);
    await mkdir(path.join(versions, "0.19.0-b60-darwin-arm64"), { mode: 0o700 });
    await symlink(outside, path.join(installRoot, "current"), "dir");

    const result = await gcOldVersions({ installRoot });
    expect(result).toEqual({ removed: [], skippedLocked: [] });
    expect((await lstat(path.join(versions, "0.19.0-b60-darwin-arm64"))).isDirectory()).toBe(true);
  });

  it("fails closed without deleting anything when previous-healthy.json is unsafe", async () => {
    const { installRoot, versions } = await makeInstallRoot();
    await mkdir(path.join(versions, "0.21.0-b73-darwin-arm64"), { mode: 0o700 });
    await mkdir(path.join(versions, "0.19.0-b60-darwin-arm64"), { mode: 0o700 });
    await symlink(
      "versions/0.21.0-b73-darwin-arm64",
      path.join(installRoot, "current"),
      "dir",
    );
    const outsideFile = path.join(installRoot, "target.json");
    await writeFile(outsideFile, "{}", { mode: 0o600 });
    await symlink(outsideFile, path.join(installRoot, "previous-healthy.json"));

    const result = await gcOldVersions({ installRoot });
    expect(result).toEqual({ removed: [], skippedLocked: [] });
    expect((await lstat(path.join(versions, "0.19.0-b60-darwin-arm64"))).isDirectory()).toBe(true);
  });

  it("fails closed when previous-healthy.json has corrupt JSON or invalid schema", async () => {
    const { installRoot, versions } = await makeInstallRoot();
    await mkdir(path.join(versions, "0.21.0-b73-darwin-arm64"), { mode: 0o700 });
    await mkdir(path.join(versions, "0.20.2-b71-darwin-arm64"), { mode: 0o700 });
    await symlink(
      "versions/0.21.0-b73-darwin-arm64",
      path.join(installRoot, "current"),
      "dir",
    );

    // Corrupt JSON
    await writeFile(path.join(installRoot, "previous-healthy.json"), "{broken", {
      mode: 0o600,
    });
    await expect(
      readPreviousHealthy(installRoot, { strict: true }),
    ).rejects.toThrow("previous_healthy_invalid");
    expect(await readPreviousHealthy(installRoot)).toBeNull();
    expect(await gcOldVersions({ installRoot })).toEqual({
      removed: [],
      skippedLocked: [],
    });
    expect(
      (await lstat(path.join(versions, "0.20.2-b71-darwin-arm64"))).isDirectory(),
    ).toBe(true);

    // Invalid schema
    await writeFile(
      path.join(installRoot, "previous-healthy.json"),
      JSON.stringify({ schema_version: 99, version_dir_name: "bad" }),
      { mode: 0o600 },
    );
    await expect(
      readPreviousHealthy(installRoot, { strict: true }),
    ).rejects.toThrow("previous_healthy_invalid");
    expect(await gcOldVersions({ installRoot })).toEqual({
      removed: [],
      skippedLocked: [],
    });
    expect(
      (await lstat(path.join(versions, "0.20.2-b71-darwin-arm64"))).isDirectory(),
    ).toBe(true);
  });
});
