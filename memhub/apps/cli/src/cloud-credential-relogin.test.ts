import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CommandResult, type CommandRunner, KeychainStore,
  keychainServiceForOrigin, resolveCredentialForRead, resolveCredentialStore,
} from "./cloud-credential.js";
const roots: string[] = [];
function tempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "credential-relogin-"));
  roots.push(dir);
  return dir;
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function createStubRunner(handler: (call: { args: string[] }) => Partial<CommandResult>) {
  const calls: { args: string[] }[] = [];
  const runner: CommandRunner = (_command, args) => {
    const call = { args };
    calls.push(call);
    return { status: 0, stdout: "", stderr: "", ...handler(call) };
  };
  return { runner, calls };
}

describe("Issue 6 regressions", () => {
  const origin = "https://cloud.example";
  it.each(["", "old-fixture"])("rejects outer status 0 with readback %j", (stdout) => {
    const { runner } = createStubRunner(() => ({ status: 0, stdout }));
    const store = new KeychainStore({ boundBaseUrl: origin, runner });
    expect(() => store.write("new-fixture")).toThrow(/写后读回校验失败/);
  });
  it("does not echo escaped interactive diagnostics", () => {
    const secret = 'fixture"with\\escape';
    const { runner } = createStubRunner(() => ({
      status: 1, stderr: JSON.stringify({ echoed: secret }),
    }));
    let message = "";
    try { new KeychainStore({ runner }).write(secret); }
    catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/写入 Keychain 失败/);
    expect(message).not.toContain("fixture");
    expect(message).not.toContain("escape");
  });
  it("verifies the effective origin and never accepts a legacy entry", () => {
    const { runner, calls } = createStubRunner(call => ({
      stdout: call.args.includes(keychainServiceForOrigin(origin)) ? "new-fixture" : "",
    }));
    new KeychainStore({ boundBaseUrl: "https://other.example", runner }).write("new-fixture", origin);
    expect(calls[1].args).toContain(keychainServiceForOrigin(origin));
    expect(calls).toHaveLength(2);
  });
  it.each(["darwin", "linux"] as NodeJS.Platform[])("default file relogin wins over old keychain on %s", platform => {
    const environment = { ONE_MEMORY_DATA_DIR: tempDir() };
    const { runner } = createStubRunner(() => ({ stdout: "old-fixture" }));
    expect(resolveCredentialForRead(platform, environment, origin, { runner }).token).toBe("old-fixture");
    resolveCredentialStore(platform, environment, origin, { runner }).write("new-fixture", origin);
    expect(resolveCredentialForRead(platform, environment, origin, { runner })).toEqual({
      token: ["new", "fixture"].join("-"), backend: "file",
    });
    expect(resolveCredentialForRead(platform, { ...environment, MEMCLOUD_CREDENTIAL_BACKEND: "auto" }, origin, { runner }).token).toBe("old-fixture");
  });
});
