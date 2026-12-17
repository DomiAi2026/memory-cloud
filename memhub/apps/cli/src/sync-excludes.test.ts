import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { run } from "./cli.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function captureStreams() {
  let out = "";
  let err = "";
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    err += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  return {
    stdout: () => out,
    stderr: () => err,
    restore: () => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    },
  };
}

describe("memcloud sync exclude / excludes / unexclude", () => {
  it("adds, lists, removes excluded directories and rejects $HOME and root", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "om-cli-excl-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const secret = path.join(home, "secret-repo");
    await mkdir(secret, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    const env = { ...process.env, HOME: home, ONE_MEMORY_DATA_DIR: dataDir };

    // 1) Reject $HOME and filesystem root
    for (const badTarget of [home, "/"]) {
      const s = captureStreams();
      try {
        const code = await run(["sync", "exclude", badTarget, "--json"], env);
        expect(code).toBe(1);
        const parsed = JSON.parse(s.stdout());
        expect(parsed.state).toBe("rejected");
      } finally {
        s.restore();
      }
    }

    // 2) Add excluded dir
    {
      const s = captureStreams();
      try {
        const code = await run(["sync", "exclude", secret, "--json"], env);
        expect(code).toBe(0);
        const parsed = JSON.parse(s.stdout());
        expect(parsed).toMatchObject({
          state: "ok",
          action: "exclude",
          added: true,
          path: secret,
          directories: [secret],
        });
        expect(parsed.notes.join(" ")).toContain("不会自动删除");
      } finally {
        s.restore();
      }
    }

    // 3) List excluded dirs (human & JSON)
    {
      const s = captureStreams();
      try {
        const code = await run(["sync", "excludes"], env);
        expect(code).toBe(0);
        expect(s.stdout()).toContain(secret);
        expect(s.stdout()).toContain(".memcloudignore");
      } finally {
        s.restore();
      }
    }

    // 4) Unexclude dir
    {
      const s = captureStreams();
      try {
        const code = await run(["sync", "unexclude", secret, "--json"], env);
        expect(code).toBe(0);
        const parsed = JSON.parse(s.stdout());
        expect(parsed).toMatchObject({
          state: "ok",
          action: "unexclude",
          removed: true,
          path: secret,
          directories: [],
        });
      } finally {
        s.restore();
      }
    }
  });
});
