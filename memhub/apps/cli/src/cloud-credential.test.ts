import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  ACCOUNT,
  AutoCredentialStore,
  type CommandResult,
  type CommandRunner,
  CredentialStoreUnavailable,
  credentialFilePath,
  defaultDataDir,
  FileStore,
  InMemoryStore,
  KeychainStore,
  keychainServiceForOrigin,
  LEGACY_SERVICE,
  quoteSecurityInteractiveArg,
  resolveCredentialForRead,
  resolveCredentialStore,
  SERVICE,
  SecretServiceStore,
  tryResolveSystemKeychainStore,
} from "./cloud-credential.js";

const tempRoots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "memcloud-cred-"));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedCall {
  command: string;
  args: string[];
  input?: string;
}

function createStubRunner(
  handler: (call: RecordedCall) => Partial<CommandResult>,
): { runner: CommandRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const runner: CommandRunner = (command, args, input) => {
    const call: RecordedCall = { command, args, input };
    calls.push(call);
    const result = handler(call);
    return {
      status: result.status ?? 0,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      ...(result.error ? { error: result.error } : {}),
    };
  };
  return { runner, calls };
}

describe("凭证存储", () => {
  it("内存实现可读可写可清", () => {
    const store = new InMemoryStore();
    expect(store.read()).toBeNull();
    store.write("hmd_x");
    expect(store.read()).toBe("hmd_x");
    store.clear();
    expect(store.read()).toBeNull();
  });

  it("默认后端是文件，Windows 也能用", () => {
    for (const platform of ["darwin", "linux", "win32"] as NodeJS.Platform[]) {
      const store = resolveCredentialStore(platform, { HOME: "/tmp/h" });
      expect(store.backend).toBe("file");
    }
  });

  it("MEMCLOUD_DEVICE_TOKEN 优先于任何落盘后端", () => {
    const store = resolveCredentialStore("win32", {
      MEMCLOUD_DEVICE_TOKEN: ["env", "token"].join("-"),
    });
    expect(store.backend).toBe("environment");
    expect(store.read()).toBe("env-token");
    // 环境变量后端不允许写盘
    expect(() => store.write("x")).toThrow(CredentialStoreUnavailable);
    expect(() => store.clear()).toThrow(/unset/);
  });

  it("显式要求 keychain 但平台不支持时报错，并指出怎么回退", () => {
    const { runner } = createStubRunner(() => ({ status: 0 }));
    expect(() =>
      resolveCredentialStore(
        "win32",
        { MEMCLOUD_CREDENTIAL_BACKEND: "keychain" },
        undefined,
        { runner },
      ),
    ).toThrow(/不可用.*文件后端/s);
  });

  it("未知后端值报错并列出可选项", () => {
    expect(() =>
      resolveCredentialStore("darwin", {
        MEMCLOUD_CREDENTIAL_BACKEND: "vault",
      }),
    ).toThrow(/未知的 MEMCLOUD_CREDENTIAL_BACKEND=vault.*file/s);
  });

  it("隔离测试环境未注入 mock runner 时拒绝触碰真实钥匙串", () => {
    expect(
      tryResolveSystemKeychainStore("darwin", {
        ONE_MEMORY_TEST_ISOLATED: "1",
      }),
    ).toBeNull();
    expect(() =>
      resolveCredentialStore("darwin", {
        MEMCLOUD_CREDENTIAL_BACKEND: "keychain",
        ONE_MEMORY_TEST_ISOLATED: "1",
      }),
    ).toThrow(CredentialStoreUnavailable);
  });
});

describe("文件后端", () => {
  it("写入后可读回，clear 后消失", () => {
    const file = path.join(tempDir(), "cloud-credential.json");
    const store = new FileStore(file);
    expect(store.read()).toBeNull();
    store.write("hmd_abc");
    expect(store.read()).toBe("hmd_abc");
    store.clear();
    expect(store.read()).toBeNull();
  });

  it("文件权限是 0600，目录是 0700", () => {
    const dir = tempDir();
    const file = path.join(dir, "nested", "cloud-credential.json");
    new FileStore(file).write("hmd_abc");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it("已存在的文件被改写成 0600，不会保留旧权限", () => {
    const dir = tempDir();
    const file = path.join(dir, "cloud-credential.json");
    writeFileSync(file, "{}", "utf8");
    chmodSync(file, 0o644);
    new FileStore(file).write("hmd_new");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("文件损坏时当作没有凭证，不抛错", () => {
    const file = path.join(tempDir(), "cloud-credential.json");
    writeFileSync(file, "not json", "utf8");
    expect(new FileStore(file).read()).toBeNull();
  });

  it("缺字段或空串都当作没有凭证", () => {
    const dir = tempDir();
    const file = path.join(dir, "cloud-credential.json");
    for (const body of [
      '{"other":1}',
      '{"device_token":""}',
      '{"device_token":42}',
    ]) {
      writeFileSync(file, body, "utf8");
      expect(new FileStore(file).read()).toBeNull();
    }
  });

  it("写出的 JSON 结构稳定，便于人工排查", () => {
    const file = path.join(tempDir(), "cloud-credential.json");
    new FileStore(file).write("hmd_abc");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      device_token: "hmd_abc",
    });
  });
});

describe("macOS KeychainStore 安全写入与读取", () => {
  const ORIGIN = "https://memory.example.cn";

  it("write 走 security -i stdin，子进程 argv 绝不包含 token", () => {
    const { runner, calls } = createStubRunner((call) => ({
      status: 0,
      stdout: call.args[0] === "find-generic-password" ? verifiedToken : "",
    }));
    const store = new KeychainStore({
      boundBaseUrl: `${ORIGIN}/`,
      environment: { ONE_MEMORY_DATA_DIR: tempDir() },
      runner,
    });
    const token = ["hmd", "super", "secret", "token", "12345"].join("_");

    const verifiedToken = token;
    store.write(token);

    expect(calls).toHaveLength(2);
    const call = calls[0];
    expect(call.command).toBe("security");
    expect(call.args).toEqual(["-i"]);
    expect(call.args.join(" ")).not.toContain(token);
    expect(call.input).toBe(
      `add-generic-password -U -s "${SERVICE}:${ORIGIN}" -a "${ACCOUNT}" -w "${token}"\n`,
    );
  });

  it("write 正确转义双引号、反斜杠、空格、单引号与 shell 元字符", () => {
    const { runner, calls } = createStubRunner((call) => ({
      status: 0,
      stdout: call.args[0] === "find-generic-password" ? verifiedToken : "",
    }));
    const store = new KeychainStore({
      boundBaseUrl: ORIGIN,
      environment: { ONE_MEMORY_DATA_DIR: tempDir() },
      runner,
    });
    const specialToken =
      "tok \"quoted\" 'single' \\back\\ $HOME $(id) `uname` ; echo hi";

    const verifiedToken = specialToken;
    store.write(specialToken);

    expect(calls).toHaveLength(2);
    expect(calls[0].args).toEqual(["-i"]);
    expect(calls[0].args.join(" ")).not.toContain("quoted");
    expect(calls[0].input).toBe(
      `add-generic-password -U -s ${quoteSecurityInteractiveArg(keychainServiceForOrigin(ORIGIN), "service")} -a "${ACCOUNT}" -w "tok \\"quoted\\" 'single' \\\\back\\\\ $HOME $(id) \`uname\` ; echo hi"\n`,
    );
  });

  it("write 拒绝含换行、回车或 NUL 的注入负载，且不启动子进程", () => {
    const { runner, calls } = createStubRunner(() => ({ status: 0 }));
    const store = new KeychainStore({
      boundBaseUrl: ORIGIN,
      environment: { ONE_MEMORY_DATA_DIR: tempDir() },
      runner,
    });

    for (const bad of [
      "",
      "tok\ndelete-keychain",
      "tok\radd-generic-password",
      "tok\0suffix",
      "tok\twith-tab",
    ]) {
      expect(() => store.write(bad)).toThrow(CredentialStoreUnavailable);
    }
    expect(calls).toHaveLength(0);
  });

  it("write 失败时脱敏错误信息，不泄露 token", () => {
    const secret = ["hmd", "never", "leak", "me"].join("_");
    const { runner } = createStubRunner(() => ({
      status: 1,
      stderr: `failed processing ${secret}`,
    }));
    const store = new KeychainStore({
      boundBaseUrl: ORIGIN,
      environment: { ONE_MEMORY_DATA_DIR: tempDir() },
      runner,
    });

    let caught = "";
    try {
      store.write(secret);
    } catch (error) {
      caught = error instanceof Error ? error.message : String(error);
    }
    expect(caught).toContain("写入 Keychain 失败");
    expect(caught).not.toContain(secret);
    expect(caught).toContain("[REDACTED]");
  });

  it("read 优先查 origin 绑定 service，未命中时只读回退老 memhub-cloud", () => {
    const dir = tempDir();
    const { runner, calls } = createStubRunner((call) => {
      const serviceIdx = call.args.indexOf("-s");
      const service = serviceIdx >= 0 ? call.args[serviceIdx + 1] : "";
      if (service === `${SERVICE}:${ORIGIN}`) {
        return { status: 44, stderr: "not found" };
      }
      if (service === LEGACY_SERVICE) {
        return { status: 0, stdout: "hmd_legacy_keychain_token\n" };
      }
      return { status: 44 };
    });

    const store = new KeychainStore({
      boundBaseUrl: ORIGIN,
      environment: { ONE_MEMORY_DATA_DIR: dir },
      runner,
    });

    expect(store.read()).toBe("hmd_legacy_keychain_token");
    expect(calls.map((c) => c.args)).toEqual([
      [
        "find-generic-password",
        "-s",
        `${SERVICE}:${ORIGIN}`,
        "-a",
        ACCOUNT,
        "-w",
      ],
      ["find-generic-password", "-s", LEGACY_SERVICE, "-a", ACCOUNT, "-w"],
    ]);
  });

  it("read 在 cloud-config.json 指向其他 origin 时拒绝未绑定的老 memhub-cloud 条目", () => {
    const dir = tempDir();
    writeFileSync(
      path.join(dir, "cloud-config.json"),
      JSON.stringify({ schema_version: 1, base_url: "https://other.example" }),
      { mode: 0o600 },
    );
    const { runner } = createStubRunner((call) => {
      const serviceIdx = call.args.indexOf("-s");
      const service = serviceIdx >= 0 ? call.args[serviceIdx + 1] : "";
      if (service === LEGACY_SERVICE) {
        return { status: 0, stdout: "hmd_other_origin_legacy\n" };
      }
      return { status: 44 };
    });

    const store = new KeychainStore({
      boundBaseUrl: ORIGIN,
      environment: { ONE_MEMORY_DATA_DIR: dir },
      runner,
    });

    expect(store.read()).toBeNull();
  });

  it("clear 删除当前 origin 条目；仅在兼容时清理老 memhub-cloud 条目", () => {
    const dir = tempDir();
    writeFileSync(
      path.join(dir, "cloud-config.json"),
      JSON.stringify({ schema_version: 1, base_url: "https://other.example" }),
      { mode: 0o600 },
    );
    const { runner, calls } = createStubRunner(() => ({ status: 0 }));

    new KeychainStore({
      boundBaseUrl: ORIGIN,
      environment: { ONE_MEMORY_DATA_DIR: dir },
      runner,
    }).clear();

    expect(calls.map((c) => c.args)).toEqual([
      ["delete-generic-password", "-s", `${SERVICE}:${ORIGIN}`, "-a", ACCOUNT],
    ]);
  });
});

describe("Linux SecretServiceStore 安全写入与读取", () => {
  const ORIGIN = "https://memory.example.cn";

  it("write 通过 stdin 传递 token，argv 绝不包含 token", () => {
    const { runner, calls } = createStubRunner(() => ({ status: 0 }));
    const store = new SecretServiceStore({
      boundBaseUrl: ORIGIN,
      environment: { ONE_MEMORY_DATA_DIR: tempDir() },
      runner,
    });
    const token = ['hmd', 'linux', '"secret"', 'token'].join("_");

    store.write(token);

    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe("secret-tool");
    expect(calls[0].args).toEqual([
      "store",
      "--label",
      "MemCloud 云端设备凭证",
      "service",
      `${SERVICE}:${ORIGIN}`,
      "account",
      ACCOUNT,
    ]);
    expect(calls[0].args.join(" ")).not.toContain(token);
    expect(calls[0].input).toBe(token);
  });

  it("read 优先查 origin 绑定 service，未命中回退老 memhub-cloud", () => {
    const { runner } = createStubRunner((call) => {
      const idx = call.args.indexOf("service");
      const service = idx >= 0 ? call.args[idx + 1] : "";
      if (service === LEGACY_SERVICE) {
        return { status: 0, stdout: "hmd_linux_legacy\n" };
      }
      return { status: 1 };
    });

    const store = new SecretServiceStore({
      boundBaseUrl: ORIGIN,
      environment: { ONE_MEMORY_DATA_DIR: tempDir() },
      runner,
    });
    expect(store.read()).toBe("hmd_linux_legacy");
  });
});

describe("后端选择与跨端一致性（auto / system / read fallback）", () => {
  const ORIGIN = "https://memory.example.cn";

  it("auto / system 在钥匙串可用时优先钥匙串、读取可回退 0600 文件", () => {
    const dir = tempDir();
    new FileStore(path.join(dir, "cloud-credential.json"), ORIGIN).write(
      "hmd_file_fallback",
    );
    const { runner } = createStubRunner((call) => {
      if (call.command === "sh") return { status: 0 };
      // 钥匙串为空，触发文件回退
      return { status: 44 };
    });

    const store = resolveCredentialStore(
      "darwin",
      {
        ONE_MEMORY_DATA_DIR: dir,
        ONE_MEMORY_CLOUD_CREDENTIAL_BACKEND: "system",
      },
      ORIGIN,
      { runner },
    );

    expect(store).toBeInstanceOf(AutoCredentialStore);
    expect(store.backend).toBe("macos-keychain");
    expect(store.read()).toBe("hmd_file_fallback");
  });

  it("auto / system 在 headless 无钥匙串工具或 Windows 上显式回退 0600 文件", () => {
    const dir = tempDir();
    const { runner } = createStubRunner(() => ({ status: 1 }));

    const headlessLinux = resolveCredentialStore(
      "linux",
      { ONE_MEMORY_DATA_DIR: dir, MEMCLOUD_CREDENTIAL_BACKEND: "auto" },
      ORIGIN,
      { runner },
    );
    expect(headlessLinux.backend).toBe("file");

    const winStore = resolveCredentialStore(
      "win32",
      { ONE_MEMORY_DATA_DIR: dir, MEMCLOUD_CREDENTIAL_BACKEND: "system" },
      ORIGIN,
      { runner },
    );
    expect(winStore.backend).toBe("file");
  });

  it("resolveCredentialForRead 在未显式指定后端时也能读到 keychain 登录凭证", () => {
    const dir = tempDir();
    const { runner } = createStubRunner((call) => {
      if (call.command === "sh") return { status: 0 };
      if (
        call.command === "security" &&
        call.args.includes(`${SERVICE}:${ORIGIN}`)
      ) {
        return { status: 0, stdout: "hmd_from_keychain\n" };
      }
      return { status: 44 };
    });

    const resolved = resolveCredentialForRead(
      "darwin",
      { ONE_MEMORY_DATA_DIR: dir },
      ORIGIN,
      { runner },
    );
    expect(resolved).toEqual({
      token: ["hmd", "from", "keychain"].join("_"),
      backend: "macos-keychain",
    });
  });

  it("resolveCredentialForRead 在显式指定 file 时绝不查询系统钥匙串", () => {
    const dir = tempDir();
    const { runner, calls } = createStubRunner(() => ({
      status: 0,
      stdout: "hmd_should_not_read\n",
    }));

    const resolved = resolveCredentialForRead(
      "darwin",
      { ONE_MEMORY_DATA_DIR: dir, MEMCLOUD_CREDENTIAL_BACKEND: "file" },
      ORIGIN,
      { runner },
    );
    expect(resolved).toEqual({ token: null, backend: "file" });
    expect(calls).toHaveLength(0);
  });
});

describe("路径约定", () => {
  it("默认落在 ~/.memcloud-data", () => {
    expect(defaultDataDir({ HOME: "/Users/x" })).toBe("/Users/x/.memcloud-data");
    expect(credentialFilePath({ HOME: "/Users/x" })).toBe(
      "/Users/x/.memcloud-data/cloud-credential.json",
    );
  });

  it("ONE_MEMORY_DATA_DIR 覆盖默认目录", () => {
    expect(credentialFilePath({ ONE_MEMORY_DATA_DIR: "/data" })).toBe(
      "/data/cloud-credential.json",
    );
  });

  it("Windows FileStore.write 对目录和凭证文件强制应用受保护的 SID/SYSTEM DACL", () => {
    const dir = tempDir();
    const file = path.join(dir, "win-cred", "cloud-credential.json");
    const calls: Array<{
      command: string;
      args: readonly string[];
      env?: NodeJS.ProcessEnv;
    }> = [];
    const userSid = "S-1-5-21-1-2-3-1001";
    const sddlByPath = new Map<string, string>();
    const runner = (
      command: string,
      args: readonly string[],
      env?: NodeJS.ProcessEnv,
    ) => {
      calls.push({ command, args, env });
      if (command === "whoami") {
        return {
          status: 0,
          stdout: `"DESKTOP\\Alice","${userSid}"\r\n`,
          stderr: "",
        };
      }
      if (command === "icacls" && args[1] === "/inheritance:r") {
        const isDir = args.some((a) => a.includes("(OI)(CI)F"));
        const inherit = isDir ? "OICI" : "";
        sddlByPath.set(
          args[0],
          `${path.win32.basename(args[0])}\r\nD:PAI(A;${inherit};FA;;;${userSid})(A;${inherit};FA;;;SY)\r\n`,
        );
        return { status: 0, stdout: "", stderr: "" };
      }
      if (command === "icacls" && args[1] === "/save") {
        const sddl =
          sddlByPath.get(args[0]) ??
          `${path.win32.basename(args[0])}\r\nD:AI(A;;FA;;;WD)(A;;FA;;;${userSid})\r\n`;
        writeFileSync(args[2], Buffer.from(`\uFEFF${sddl}`, "utf16le"));
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const store = new FileStore(file, "https://cloud.example", {
      platform: "win32",
      runWindowsCommandSync: runner,
    });
    store.write("hmd_win_secret");
    expect(store.read()).toBe("hmd_win_secret");
    const psCalls = calls.filter((c) => c.command === "powershell.exe");
    expect(psCalls).toHaveLength(0);
    const restoreCalls = calls.filter(
      (c) => c.command === "icacls" && c.args[1] === "/restore",
    );
    expect(restoreCalls).toHaveLength(0);
    const applyCalls = calls.filter(
      (c) => c.command === "icacls" && c.args[1] === "/inheritance:r",
    );
    expect(applyCalls.length).toBeGreaterThanOrEqual(2);
    expect(applyCalls[0]?.args[0]).toBe(
      path.win32.resolve(path.dirname(file)),
    );
    expect(applyCalls[0]?.args).toContain("/remove:d");
    expect(applyCalls[0]?.args).toContain("/grant:r");
    expect(applyCalls[0]?.args).toContain("*S-1-5-21-1-2-3-1001:(OI)(CI)F");
    expect(applyCalls[0]?.args).toContain("*S-1-5-18:(OI)(CI)F");
    expect(applyCalls[0]?.args.at(-1)).toBe("/L");
    expect(applyCalls.at(-1)?.args[0]).toBe(path.win32.resolve(file));
    expect(applyCalls.at(-1)?.args).toContain("*S-1-5-21-1-2-3-1001:F");
    expect(applyCalls.at(-1)?.args.at(-1)).toBe("/L");
    const ownerCalls = calls.filter(
      (c) => c.command === "icacls" && c.args[1] === "/setowner",
    );
    expect(ownerCalls.length).toBeGreaterThanOrEqual(2);
    expect(ownerCalls[0]?.args[2]).toBe("*S-1-5-21-1-2-3-1001");
    expect(ownerCalls[0]?.args[3]).toBe("/L");

    const failingStore = new FileStore(file, "https://cloud.example", {
      platform: "win32",
      runWindowsCommandSync: () => ({
        status: 1,
        stdout: "",
        stderr: "access denied",
      }),
    });
    expect(() => failingStore.write("hmd_win_secret_2")).toThrow(
      "fs_security_windows_identity_unavailable",
    );

    const applyFailStore = new FileStore(file, "https://cloud.example", {
      platform: "win32",
      runWindowsCommandSync: (command, args) => {
        if (command === "whoami") {
          return {
            status: 0,
            stdout: '"DESKTOP\\Alice","S-1-5-21-1-2-3-1001"\r\n',
            stderr: "",
          };
        }
        if (command === "icacls" && args[1] === "/inheritance:r") {
          return { status: 5, stdout: "", stderr: "access denied" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(() => applyFailStore.write("hmd_win_secret_3")).toThrow(
      "fs_security_windows_acl_apply_failed",
    );

    const foreignSurviveStore = new FileStore(file, "https://cloud.example", {
      platform: "win32",
      runWindowsCommandSync: (command, args) => {
        if (command === "whoami") {
          return {
            status: 0,
            stdout: `"DESKTOP\\Alice","${userSid}"\r\n`,
            stderr: "",
          };
        }
        if (command === "icacls" && args[1] === "/save") {
          writeFileSync(
            args[2],
            Buffer.from(
              `\uFEFF${path.win32.basename(args[0])}\r\nD:P(A;;FA;;;${userSid})(A;;FA;;;SY)(A;;FR;;;S-1-5-21-9-9-9-9999)\r\n`,
              "utf16le",
            ),
          );
          return { status: 0, stdout: "", stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(() => foreignSurviveStore.write("hmd_win_secret_4")).toThrow(
      "fs_security_windows_acl_apply_failed",
    );
  });
});
