/**
 * 云端设备凭证的本地存储。
 *
 * 默认写入策略：写入本地配置文件 `~/.one-memory/cloud-credential.json`，权限 0600。
 * 与 Claude Code（`~/.claude.json`）、Codex（`~/.codex/config.toml`）等工具
 * 存 API key 的做法一致，跨平台可用，不依赖系统钥匙串。
 *
 * 可选后端（`MEMCLOUD_CREDENTIAL_BACKEND` 或 `ONE_MEMORY_CLOUD_CREDENTIAL_BACKEND`）：
 * - `file`（默认）：0600 本地 JSON 文件，带 origin 绑定。
 * - `keychain` / `secret-service`：强制使用系统钥匙串（macOS Keychain / Linux Secret Service），
 *   按 origin 隔离 service 名（`memcloud:<origin>`），token 严格走 stdin 不进子进程 argv；
 *   读取时对历史 `memhub-cloud` 条目做只读回退兼容。
 * - `auto` / `system`：具备可用系统钥匙串时优先写入与读取钥匙串，无钥匙串或 headless/CI 时
 *   自动回退 0600 文件后端。
 *
 * 环境变量兜底：`MEMCLOUD_DEVICE_TOKEN` 直接提供 token，供 CI / 容器使用，
 * 不写盘。优先级最高。
 *
 * 安全说明（不粉饰）：文件后端是**明文**。能读这个文件的进程、备份工具、
 * 同步盘、误传进 git 的仓库都能拿到 token。token 等同于本机登录态，
 * 可读取该账号的全部记忆。共享机器上请用 keychain / auto 后端或环境变量。
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  type CommandRunner,
  type CredentialStore,
  CredentialStoreUnavailable,
  defaultCommandRunner,
  defaultDataDir,
  KeychainStore,
  type KeychainStoreOptions,
  normalizeCredentialOrigin,
  SecretServiceStore,
} from "./cloud-keychain.js";

export {
  ACCOUNT,
  assertSafeKeychainArg,
  type CommandResult,
  type CommandRunner,
  type CredentialStore,
  CredentialStoreUnavailable,
  defaultDataDir,
  KeychainStore,
  type KeychainStoreOptions,
  keychainServiceForOrigin,
  LEGACY_SERVICE,
  normalizeCredentialOrigin,
  quoteSecurityInteractiveArg,
  SERVICE,
  SecretServiceStore,
} from "./cloud-keychain.js";

export const CREDENTIAL_BACKEND_ENV_KEY = "MEMCLOUD_CREDENTIAL_BACKEND";
export const HOST_CREDENTIAL_BACKEND_ENV_KEY =
  "ONE_MEMORY_CLOUD_CREDENTIAL_BACKEND";

export interface ResolveCredentialStoreOptions {
  runner?: CommandRunner;
}

/** 明文配置文件的位置 */
export function credentialFilePath(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(defaultDataDir(environment), "cloud-credential.json");
}

function isTestIsolated(environment: NodeJS.ProcessEnv): boolean {
  return (
    environment.ONE_MEMORY_TEST_ISOLATED === "1" ||
    process.env.ONE_MEMORY_TEST_ISOLATED === "1"
  );
}

const WINDOWS_SYSTEM_SID = "S-1-5-18";

export interface WindowsSyncCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type WindowsSyncCommandRunner = (
  command: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
) => WindowsSyncCommandResult;

export interface FileStoreOptions {
  platform?: NodeJS.Platform;
  runWindowsCommandSync?: WindowsSyncCommandRunner;
}

function defaultWindowsSyncRunner(
  command: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): WindowsSyncCommandResult {
  const result = spawnSync(command, [...args], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    ...(result.error ? { error: result.error } : {}),
  };
}

function resolveWindowsUserSidSync(runner: WindowsSyncCommandRunner): string {
  const result = runner("whoami", ["/user", "/fo", "csv", "/nh"]);
  if (result.error || result.status !== 0) {
    throw new Error("fs_security_windows_identity_unavailable");
  }
  const line = result.stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find(Boolean);
  const match = line?.match(/^"([^"]*)","(S-1-[0-9-]+)"$/i);
  if (!match) {
    throw new Error("fs_security_windows_identity_unavailable");
  }
  return match[2].toUpperCase();
}

function applyWindowsPrivateAclSync(
  targetPath: string,
  kind: "dir" | "file",
  runner: WindowsSyncCommandRunner,
): void {
  const userSid = resolveWindowsUserSidSync(runner);
  const script = [
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "$ErrorActionPreference = 'Stop'",
    "$target = $env:MEMCLOUD_ACL_TARGET",
    "$kind = $env:MEMCLOUD_ACL_KIND",
    "$userSid = [System.Security.Principal.SecurityIdentifier]::new($env:MEMCLOUD_ACL_USER_SID)",
    `$systemSid = [System.Security.Principal.SecurityIdentifier]::new('${WINDOWS_SYSTEM_SID}')`,
    "if ($kind -eq 'dir') {",
    "  $info = [System.IO.DirectoryInfo]::new($target)",
    "  $acl = $info.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)",
    "  $inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit",
    "  $prop = [System.Security.AccessControl.PropagationFlags]::None",
    "  $userRule = [System.Security.AccessControl.FileSystemAccessRule]::new($userSid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, $prop, [System.Security.AccessControl.AccessControlType]::Allow)",
    "  $systemRule = [System.Security.AccessControl.FileSystemAccessRule]::new($systemSid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, $prop, [System.Security.AccessControl.AccessControlType]::Allow)",
    "} else {",
    "  $info = [System.IO.FileInfo]::new($target)",
    "  $acl = $info.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)",
    "  $userRule = [System.Security.AccessControl.FileSystemAccessRule]::new($userSid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)",
    "  $systemRule = [System.Security.AccessControl.FileSystemAccessRule]::new($systemSid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)",
    "}",
    "$acl.SetAccessRuleProtection($true, $false)",
    "foreach ($rule in @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) {",
    "  [void]$acl.RemoveAccessRuleSpecific($rule)",
    "}",
    "$acl.AddAccessRule($userRule)",
    "$acl.AddAccessRule($systemRule)",
    "$info.SetAccessControl($acl)",
    "try {",
    "  $ownerAcl = $info.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner)",
    "  if ($ownerAcl.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $userSid) {",
    "    $ownerAcl.SetOwner($userSid)",
    "    $info.SetAccessControl($ownerAcl)",
    "  }",
    "} catch {}",
    "$info.Refresh()",
    "$verify = $info.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)",
    "if (-not $verify.AreAccessRulesProtected) { throw 'fs_security_permissions_unsafe' }",
    "$sawUser = $false",
    "foreach ($rule in @($verify.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) {",
    "  if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { throw 'fs_security_permissions_unsafe' }",
    "  $sidValue = $rule.IdentityReference.Value.ToUpperInvariant()",
    "  if ($sidValue -ne $userSid.Value.ToUpperInvariant() -and $sidValue -ne $systemSid.Value.ToUpperInvariant()) { throw 'fs_security_permissions_unsafe' }",
    "  if ($sidValue -eq $userSid.Value.ToUpperInvariant()) { $sawUser = $true }",
    "}",
    "if (-not $sawUser) { throw 'fs_security_permissions_unsafe' }",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const result = runner(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encoded,
    ],
    {
      MEMCLOUD_ACL_TARGET: targetPath,
      MEMCLOUD_ACL_KIND: kind,
      MEMCLOUD_ACL_USER_SID: userSid,
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error("fs_security_windows_acl_apply_failed");
  }
}

/** 文件后端：明文 JSON，权限 0600 */
export class FileStore implements CredentialStore {
  readonly backend = "file";
  readonly #file: string;
  /** When set, write() records this origin alongside the token and read()
   *  refuses to return a token whose recorded origin differs (origin-binding).
   *  Absent means the store has no opinion about which service it belongs to,
   *  which preserves backward compatibility with existing credential files. */
  readonly #boundBaseUrl: string | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #runWindowsCommandSync: WindowsSyncCommandRunner;

  constructor(
    file: string = credentialFilePath(),
    boundBaseUrl?: string,
    options: FileStoreOptions = {},
  ) {
    this.#file = file;
    this.#boundBaseUrl =
      normalizeCredentialOrigin(boundBaseUrl) ?? boundBaseUrl;
    this.#platform = options.platform ?? process.platform;
    this.#runWindowsCommandSync =
      options.runWindowsCommandSync ?? defaultWindowsSyncRunner;
  }

  get file(): string {
    return this.#file;
  }

  read(): string | null {
    if (!existsSync(this.#file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.#file, "utf8")) as {
        device_token?: unknown;
        base_url?: unknown;
      };
      // Origin-binding check: when this store is bound to a target origin, refuse
      // a credential that does not record that exact origin (missing or different),
      // so a token from one cloud installation cannot be used against another.
      if (this.#boundBaseUrl !== undefined) {
        const expected =
          normalizeCredentialOrigin(this.#boundBaseUrl) ?? this.#boundBaseUrl;
        const actual =
          typeof parsed.base_url === "string"
            ? (normalizeCredentialOrigin(parsed.base_url) ?? parsed.base_url)
            : undefined;
        if (actual !== expected) {
          return null;
        }
      }
      return typeof parsed.device_token === "string" &&
        parsed.device_token !== ""
        ? parsed.device_token
        : null;
    } catch {
      // 文件损坏或不是 JSON：当作没有凭证，让用户重新登录。
      return null;
    }
  }

  write(token: string, baseUrl?: string): void {
    const dir = path.dirname(this.#file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const effectiveBaseUrl =
      normalizeCredentialOrigin(baseUrl) ?? baseUrl ?? this.#boundBaseUrl;
    const payload = effectiveBaseUrl
      ? { device_token: token, base_url: effectiveBaseUrl }
      : { device_token: token };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;

    if (this.#platform === "win32") {
      const dirInfo = lstatSync(dir);
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
        throw new Error("fs_security_reparse_point");
      }
      applyWindowsPrivateAclSync(dir, "dir", this.#runWindowsCommandSync);
      if (existsSync(this.#file)) {
        const existingInfo = lstatSync(this.#file);
        if (
          existingInfo.isSymbolicLink() ||
          !existingInfo.isFile() ||
          existingInfo.nlink !== 1
        ) {
          throw new Error("fs_security_not_regular_file");
        }
      }
      const tempFile = path.join(
        dir,
        `${path.basename(this.#file)}.${process.pid}.${randomUUID()}.tmp`,
      );
      try {
        writeFileSync(tempFile, serialized, {
          encoding: "utf8",
          mode: 0o600,
          flag: "wx",
        });
        applyWindowsPrivateAclSync(
          tempFile,
          "file",
          this.#runWindowsCommandSync,
        );
        renameSync(tempFile, this.#file);
      } finally {
        rmSync(tempFile, { force: true });
      }
      const finalInfo = lstatSync(this.#file);
      if (
        finalInfo.isSymbolicLink() ||
        !finalInfo.isFile() ||
        finalInfo.nlink !== 1
      ) {
        throw new Error("fs_security_not_regular_file");
      }
      applyWindowsPrivateAclSync(
        this.#file,
        "file",
        this.#runWindowsCommandSync,
      );
      return;
    }

    // 先收紧目录权限再写文件，避免中间态被别人读走。
    try {
      chmodSync(dir, 0o700);
    } catch {
      // 目录不属于本用户时改不动，继续写文件；权限问题由下面的 chmod 报。
    }
    writeFileSync(this.#file, serialized, {
      encoding: "utf8",
      mode: 0o600,
    });
    // writeFileSync 的 mode 只在新建时生效，已存在的文件要显式 chmod。
    chmodSync(this.#file, 0o600);
  }

  clear(): void {
    rmSync(this.#file, { force: true });
  }

  /** Login cleanup must preserve credentials belonging to another origin. */
  clearForOrigin(origin: string): void {
    if (!existsSync(this.#file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.#file, "utf8")) as {
        base_url?: unknown;
      };
      if (
        typeof parsed.base_url === "string" &&
        normalizeCredentialOrigin(parsed.base_url) ===
          normalizeCredentialOrigin(origin)
      ) {
        this.clear();
      }
    } catch {
      // Malformed credential file has no valid origin to preserve or throw on.
    }
  }
}

/** 环境变量后端：不写盘，供 CI / 容器使用 */
export class EnvironmentStore implements CredentialStore {
  readonly backend = "environment";
  readonly #environment: NodeJS.ProcessEnv;

  constructor(environment: NodeJS.ProcessEnv = process.env) {
    this.#environment = environment;
  }

  read(): string | null {
    const value = this.#environment.MEMCLOUD_DEVICE_TOKEN?.trim();
    return value ? value : null;
  }

  write(): void {
    throw new CredentialStoreUnavailable(
      "MEMCLOUD_DEVICE_TOKEN 已设置：环境变量优先，不再写入任何本地存储。\n" +
        "  要持久登录，请先 unset MEMCLOUD_DEVICE_TOKEN 再运行 memcloud login。",
    );
  }

  clear(): void {
    throw new CredentialStoreUnavailable(
      "凭证来自 MEMCLOUD_DEVICE_TOKEN，请 unset 该环境变量来退出登录。",
    );
  }
}

/** 优先系统钥匙串，读取时兼容回退 0600 文件，退出时一并清理 */
export class AutoCredentialStore implements CredentialStore {
  readonly backend: string;
  readonly #primary: CredentialStore;
  readonly #fallback: FileStore;

  constructor(primary: CredentialStore, fallback: FileStore) {
    this.#primary = primary;
    this.#fallback = fallback;
    this.backend = primary.backend;
  }

  read(): string | null {
    return this.#primary.read() ?? this.#fallback.read();
  }

  write(token: string, baseUrl?: string): void {
    this.#primary.write(token, baseUrl);
  }

  clear(): void {
    this.#primary.clear();
    this.#fallback.clear();
  }
}

function commandExists(command: string, runner: CommandRunner): boolean {
  const probe = runner("sh", [
    "-c",
    'command -v "$1" >/dev/null 2>&1',
    "_",
    command,
  ]);
  return !probe.error && probe.status === 0;
}

/**
 * 若当前平台与环境允许访问系统钥匙串，返回对应的钥匙串后端；否则返回 null。
 * 在隔离测试环境（ONE_MEMORY_TEST_ISOLATED=1）且未注入自定义 runner 时始终返回 null，
 * 避免测试意外读取或污染本机真实登录钥匙串。
 */
export function tryResolveSystemKeychainStore(
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  targetOrigin?: string,
  options?: ResolveCredentialStoreOptions,
): CredentialStore | null {
  const customRunner = options?.runner;
  if (!customRunner && isTestIsolated(environment)) {
    return null;
  }
  const runner = customRunner ?? defaultCommandRunner;
  const storeOptions: KeychainStoreOptions = {
    boundBaseUrl: targetOrigin,
    environment,
    runner,
  };
  if (platform === "darwin" && commandExists("security", runner)) {
    return new KeychainStore(storeOptions);
  }
  if (platform === "linux" && commandExists("secret-tool", runner)) {
    return new SecretServiceStore(storeOptions);
  }
  return null;
}

function requestedBackendName(environment: NodeJS.ProcessEnv): string {
  return (
    environment[CREDENTIAL_BACKEND_ENV_KEY]?.trim().toLowerCase() ||
    environment[HOST_CREDENTIAL_BACKEND_ENV_KEY]?.trim().toLowerCase() ||
    ""
  );
}

/**
 * 选一个凭证后端。
 *
 * 优先级：
 *   1. MEMCLOUD_DEVICE_TOKEN（环境变量，不写盘）
 *   2. MEMCLOUD_CREDENTIAL_BACKEND / ONE_MEMORY_CLOUD_CREDENTIAL_BACKEND 显式指定
 *      - `keychain` / `secret-service`：强制系统钥匙串，不可用时报错
 *      - `auto` / `system`：有系统钥匙串时优先钥匙串并兼容回退 0600 文件，否则回退文件后端
 *      - `file`：仅使用 0600 文件后端
 *   3. 默认文件后端（跨平台，含 Windows，保持现有用户与测试路径不变）
 */
export function resolveCredentialStore(
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  targetOrigin?: string,
  options?: ResolveCredentialStoreOptions,
): CredentialStore {
  if (environment.MEMCLOUD_DEVICE_TOKEN?.trim()) {
    return new EnvironmentStore(environment);
  }

  const requested = requestedBackendName(environment);
  const customRunner = options?.runner;
  const runner = customRunner ?? defaultCommandRunner;
  const fileStore = new FileStore(
    credentialFilePath(environment),
    targetOrigin,
  );

  if (requested === "keychain" || requested === "secret-service") {
    if (!customRunner && isTestIsolated(environment)) {
      throw new CredentialStoreUnavailable(
        "隔离测试环境中禁止访问真实系统钥匙串；请注入 mock runner 或改用 file 后端。",
      );
    }
    const storeOptions: KeychainStoreOptions = {
      boundBaseUrl: targetOrigin,
      environment,
      runner,
    };
    if (platform === "darwin") {
      if (!commandExists("security", runner)) {
        throw new CredentialStoreUnavailable(
          "MEMCLOUD_CREDENTIAL_BACKEND=keychain，但找不到 security 命令",
        );
      }
      return new KeychainStore(storeOptions);
    }
    if (platform === "linux") {
      if (!commandExists("secret-tool", runner)) {
        throw new CredentialStoreUnavailable(
          "MEMCLOUD_CREDENTIAL_BACKEND=secret-service，但找不到 secret-tool（libsecret）。\n" +
            "  Debian/Ubuntu: sudo apt install libsecret-tools\n" +
            "  Fedora:        sudo dnf install libsecret",
        );
      }
      return new SecretServiceStore(storeOptions);
    }
    throw new CredentialStoreUnavailable(
      `MEMCLOUD_CREDENTIAL_BACKEND=${requested} 在 ${platform} 上不可用；` +
        "改用默认的文件后端（unset 该变量即可）",
    );
  }

  if (requested === "auto" || requested === "system") {
    const keychainStore = tryResolveSystemKeychainStore(
      platform,
      environment,
      targetOrigin,
      options,
    );
    return keychainStore
      ? new AutoCredentialStore(keychainStore, fileStore)
      : fileStore;
  }

  if (requested && requested !== "file") {
    throw new CredentialStoreUnavailable(
      `未知的 MEMCLOUD_CREDENTIAL_BACKEND=${requested}；可选：file（默认）、keychain、secret-service、auto`,
    );
  }

  return fileStore;
}

/**
 * 与 host-bridge 一致的只读凭证解析：
 * - 若显式指定了后端（或设置了 MEMCLOUD_DEVICE_TOKEN），严格按该后端读取；
 * - 若未指定后端（默认），依次检查同 origin 的 0600 本地文件 -> 系统钥匙串（若可用），
 *   保证用 `MEMCLOUD_CREDENTIAL_BACKEND=keychain memcloud login` 登录后，
 *   后续 `whoami` / `host-report` / MCP 都能读到凭证。
 */
export function resolveCredentialForRead(
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  targetOrigin?: string,
  options?: ResolveCredentialStoreOptions,
): { token: string | null; backend: string } {
  const store = resolveCredentialStore(
    platform,
    environment,
    targetOrigin,
    options,
  );
  const requested = requestedBackendName(environment);

  if (requested === "" && !environment.MEMCLOUD_DEVICE_TOKEN?.trim()) {
    const fileToken = store.read();
    if (fileToken !== null) return { token: fileToken, backend: store.backend };
    const keychainStore = tryResolveSystemKeychainStore(
      platform,
      environment,
      targetOrigin,
      options,
    );
    if (keychainStore) {
      const keychainToken = keychainStore.read();
      if (keychainToken !== null) {
        return { token: keychainToken, backend: keychainStore.backend };
      }
    }
  }

  return { token: store.read(), backend: store.backend };
}

/** 测试用：不接触任何真实存储的内存实现 */
export class InMemoryStore implements CredentialStore {
  readonly backend = "memory";
  private value: string | null = null;

  read(): string | null {
    return this.value;
  }

  write(token: string): void {
    this.value = token;
  }

  clear(): void {
    this.value = null;
  }
}
