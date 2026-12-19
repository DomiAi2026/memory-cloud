import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createCloudTokenSource } from "../../../packages/host-bridge/src/cloud-token-source.js";
import * as credentials from "./cloud-credential.js";
import { AutoCredentialStore, FileStore, credentialFilePath, KeychainStore, SecretServiceStore, keychainServiceForOrigin, resolveCredentialForRead } from "./cloud-credential.js";
import { runLoginCommand, runWhoamiCommand } from "./cloud-login-command.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, {recursive:true,force:true}); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function env() {
  const root=mkdtempSync(path.join(os.tmpdir(),"cloud-login-binding-")); roots.push(root);
  return {HOME:root,ONE_MEMORY_DATA_DIR:root};
}

it("login writes the requested data directory with origin-bound credentials and route",async()=>{
  const environment=env();
  vi.stubGlobal("fetch",vi.fn(async(url:string)=>url.endsWith("/device/code")
    ?Response.json({device_code:"device",user_code:"AAAA-BBBB",verification_uri:"https://cloud.example/auth",expires_in:600,interval:0})
    :Response.json({device_token:["hmd","fixture"].join("_"),device_id:"device"})));
  const result=await runLoginCommand({json:true,baseUrl:"https://cloud.example",environment,
    openBrowser:()=>{},out:()=>{},err:()=>{}});
  expect(result).toBe(0);
  const credential=JSON.parse(readFileSync(path.join(environment.ONE_MEMORY_DATA_DIR,"cloud-credential.json"),"utf8"));
  expect(credential).toEqual({device_token:["hmd","fixture"].join("_"),base_url:"https://cloud.example"});
  expect(JSON.parse(readFileSync(path.join(environment.ONE_MEMORY_DATA_DIR,"cloud-config.json"),"utf8")))
    .toEqual({schema_version:1,base_url:"https://cloud.example"});
});

it("whoami refuses an unbound or other-origin token before any cloud operation",async()=>{
  const environment=env(),file=path.join(environment.ONE_MEMORY_DATA_DIR,"cloud-credential.json");
  for(const credential of [{device_token:["hmd","fixture"].join("_")},{device_token:["hmd","fixture"].join("_"),base_url:"https://other.example"}]){
    writeFileSync(file,JSON.stringify(credential));chmodSync(file,0o600);
    expect(await runWhoamiCommand({json:true,environment,baseUrl:"https://cloud.example",out:()=>{},err:()=>{}})).toBe(3);
  }
});

it("binds repeated login to a stable machine key scoped to the cloud origin", async () => {
  const environment = { ...env(), ONE_MEMORY_TEST_ISOLATED: "1" };
  const keys: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/device/code")) {
      keys.push(JSON.parse(String(init.body)).machine_key);
      return Response.json({ device_code: "device", user_code: "AAAA-BBBB", verification_uri: "https://cloud.example/auth", expires_in: 600, interval: 0 });
    }
    return Response.json({ device_token: ["hmd", "fixture"].join("_"), device_id: "device" });
  }));
  for (const baseUrl of ["https://cloud.example", "https://cloud.example", "https://other.example"]) {
    expect(await runLoginCommand({ json: true, baseUrl, environment, openBrowser: () => {}, out: () => {}, err: () => {} })).toBe(0);
  }
  expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});

it.each([false, true])("reports failed verified Keychain persistence without success or secrets (json=%s)", async json => {
  const environment = env();
  const output: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/device/code")
    ? Response.json({ device_code: "device", user_code: "AAAA-BBBB", verification_uri: "https://cloud.example/auth", expires_in: 600, interval: 0 })
    : Response.json({ device_token: ["fixture", "sensitive"].join("-"), device_id: "device" })));
  const store = new KeychainStore({ boundBaseUrl: "https://cloud.example", runner: () => ({
    status: 0, stdout: "", stderr: "inner command failed",
  }) });
  expect(await runLoginCommand({ json, store, environment, baseUrl: "https://cloud.example",
    openBrowser: () => {}, out: line => output.push(line), err: line => output.push(line) })).toBe(1);
  expect(output.join("\n")).toContain("凭证保存失败");
  expect(output.join("\n")).not.toMatch(/fixture-sensitive|已登录|凭证已存入|"ok":true/);
  expect(existsSync(path.join(environment.ONE_MEMORY_DATA_DIR, "cloud-config.json"))).toBe(false);
});

it("keychain login then default login feeds the new credential to whoami and host recall", async () => {
  const environment = { ...env(), ONE_MEMORY_CLOUD_BASE_URL: "https://cloud.example" };
  let authorized = "old-fixture";
  let keychain = "";
  const runner = (_command: string, args: string[]) => ({
    status: 0, stderr: "", stdout: args[0] === "-i" ? (keychain = authorized, "")
      : args[0] === "delete-generic-password" ? (keychain = "", "") : keychain,
  });
  vi.spyOn(credentials, "tryResolveSystemKeychainStore").mockImplementation(() =>
    new KeychainStore({ boundBaseUrl: "https://cloud.example", runner }));
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/device/code")
    ? Response.json({ device_code: "device", user_code: "AAAA-BBBB", verification_uri: "https://cloud.example/auth", expires_in: 600, interval: 0 })
    : Response.json({ device_token: authorized, device_id: "device" })));
  const options = { json: true, environment, baseUrl: "https://cloud.example", openBrowser: () => {}, out: () => {}, err: () => {} };
  expect(await runLoginCommand({ ...options, store: new KeychainStore({ boundBaseUrl: options.baseUrl, runner }) })).toBe(0);
  authorized = "new-fixture";
  expect(await runLoginCommand(options)).toBe(0);
  expect(keychain).toBe("");
  expect(resolveCredentialForRead("darwin", environment, options.baseUrl, { runner })).toEqual({ token: ["new", "fixture"].join("-"), backend: "file" });
  const output: string[] = [];
  expect(await runWhoamiCommand({ ...options, out: line => output.push(line) })).toBe(0);
  expect(JSON.parse(output[0])).toEqual({ logged_in: true, backend: "file" });
  expect(createCloudTokenSource({ platform: "darwin", runner }).read(environment)).toBe("new-fixture");
});

// Only synthetic fixtures are used; the runner never accesses a system keyring.
it.each((["darwin", "linux"] as const).flatMap(platform =>
  ["keychain", "auto", "system"].map(backend => ({ platform, backend }))))("file then $backend login on $platform removes the shadowing file for CLI and host reads", async ({ platform, backend }) => {
  const origin = "https://cloud.example";
  const environment = { ...env(), ONE_MEMORY_CLOUD_BASE_URL: origin };
  let authorized = "first-fixture";
  const entries = new Map<string, string>();
  const runner: credentials.CommandRunner = (_command, args, input) => {
    const service = args[args.indexOf(platform === "darwin" ? "-s" : "service") + 1];
    if (args[0] === "store") entries.set(keychainServiceForOrigin(origin), input ?? "");
    if (args[0] === "clear") entries.delete(service);
    if (args[0] === "-i") entries.set(keychainServiceForOrigin(origin), authorized);
    if (args[0] === "delete-generic-password") entries.delete(service);
    return { status: 0, stderr: "", stdout: ["find-generic-password", "lookup"].includes(args[0]) ? entries.get(service) ?? "" : "" };
  };
  const keychain = platform === "darwin"
    ? new KeychainStore({ boundBaseUrl: origin, runner })
    : new SecretServiceStore({ boundBaseUrl: origin, runner });
  vi.spyOn(credentials, "tryResolveSystemKeychainStore").mockReturnValue(keychain);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/device/code")
    ? Response.json({ device_code: "device", user_code: "AAAA-BBBB", verification_uri: origin, expires_in: 600, interval: 0 })
    : Response.json({ device_token: authorized, device_id: "device" })));
  const options = { json: true, environment, baseUrl: origin, openBrowser: () => {}, out: () => {}, err: () => {} };
  expect(await runLoginCommand(options)).toBe(0);
  expect(existsSync(credentialFilePath(environment))).toBe(true);
  authorized = "second-fixture";
  const store = backend === "keychain" ? keychain
    : new AutoCredentialStore(keychain, new FileStore(credentialFilePath(environment), origin));
  expect(await runLoginCommand({ ...options, store,
    environment: { ...environment, MEMCLOUD_CREDENTIAL_BACKEND: backend } })).toBe(0);
  expect(existsSync(credentialFilePath(environment))).toBe(false);
  expect(resolveCredentialForRead(platform, environment, origin, { runner })).toEqual({ token: authorized, backend: keychain.backend });
  const readCredential = credentials.resolveCredentialForRead;
  vi.spyOn(credentials, "resolveCredentialForRead").mockImplementation((_platform, readEnv, readOrigin) =>
    readCredential(platform, readEnv, readOrigin, { runner }));
  const output: string[] = [];
  expect(await runWhoamiCommand({ ...options, out: line => output.push(line) })).toBe(0);
  expect(JSON.parse(output[0])).toEqual({ logged_in: true, backend: keychain.backend });
  expect(createCloudTokenSource({ platform, runner }).read(environment)).toBe(authorized);
});

it.each(["https://other.example", undefined])("keychain login preserves file bound to %s", async fileOrigin => {
  const environment = env(), origin = "https://cloud.example";
  const file = new FileStore(credentialFilePath(environment));
  file.write("unrelated-fixture", fileOrigin);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/device/code")
    ? Response.json({ device_code: "device", user_code: "AAAA-BBBB", verification_uri: origin, expires_in: 600, interval: 0 })
    : Response.json({ device_token: ["current", "fixture"].join("-"), device_id: "device" })));
  const store = new KeychainStore({ boundBaseUrl: origin, runner: () => ({ status: 0, stdout: "current-fixture", stderr: "" }) });
  expect(await runLoginCommand({ json: true, environment, baseUrl: origin, store, openBrowser: () => {}, out: () => {}, err: () => {} })).toBe(0);
  expect(file.read()).toBe("unrelated-fixture");
});

it.each([false, true])("file login succeeds without leaking a keychain cleanup exception (json=%s)", async json => {
  const environment = env(), origin = "https://cloud.example", output: string[] = [];
  const runner: credentials.CommandRunner = () => { throw new Error("private-cleanup-fixture"); };
  vi.spyOn(credentials, "tryResolveSystemKeychainStore").mockReturnValue(new KeychainStore({ boundBaseUrl: origin, runner }));
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/device/code")
    ? Response.json({ device_code: "device", user_code: "AAAA-BBBB", verification_uri: origin, expires_in: 600, interval: 0 })
    : Response.json({ device_token: ["current", "fixture"].join("-"), device_id: "device" })));
  expect(await runLoginCommand({ json, environment, baseUrl: origin, openBrowser: () => {},
    out: line => {
      if (line === "已登录。") expect(new FileStore(credentialFilePath(environment), origin).read()).toBe("current-fixture");
      output.push(line);
    }, err: line => output.push(line) })).toBe(0);
  expect(output.join("\n")).not.toMatch(/private-cleanup-fixture|current-fixture/);
  expect(output.join("\n")).toContain(json ? '"ok":true' : "已登录。");
});

it("does not report successful login if required file cleanup fails after keychain save", async () => {
  const environment = env(), origin = "https://cloud.example", output: string[] = [];
  new FileStore(credentialFilePath(environment), origin).write("previous-fixture");
  vi.spyOn(FileStore.prototype, "clearForOrigin").mockImplementation(() => { throw new Error("private-cleanup-fixture"); });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/device/code")
    ? Response.json({ device_code: "device", user_code: "AAAA-BBBB", verification_uri: origin, expires_in: 600, interval: 0 })
    : Response.json({ device_token: ["current", "fixture"].join("-"), device_id: "device" })));
  const store = new KeychainStore({ boundBaseUrl: origin, runner: () => ({ status: 0, stdout: "current-fixture", stderr: "" }) });
  expect(await runLoginCommand({ json: false, environment, baseUrl: origin, store, openBrowser: () => {},
    out: line => output.push(line), err: line => output.push(line) })).toBe(1);
  expect(output.join("\n")).toContain("凭证保存失败");
  expect(output.join("\n")).not.toMatch(/private-cleanup-fixture|current-fixture|已登录|凭证已存入/);
});
