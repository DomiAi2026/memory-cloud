import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  installCliLink,
  planCliLink,
  rollbackCliLink,
  windowsCliShimContent,
} from "./cli-link.js";

describe("public CLI link", () => {
  it("creates memcloud plus an idempotent one-memory compatibility link when opted in", async () => {
    if (process.platform === "win32") return;
    const home = await mkdtemp(path.join(tmpdir(), "om-cli-link-"));
    const installRoot = path.join(home, "runtime");
    const target = path.join(installRoot, "current", "bin", "memcloud");
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "launcher");
    const plan = await planCliLink({
      home,
      installRoot,
      includeCompatibilityAlias: true,
    });

    const receipt = await installCliLink(plan);

    expect(await readlink(plan.link_path)).toBe(plan.target_path);
    expect(plan.link_path.endsWith("/memcloud")).toBe(true);
    expect(plan.compat_link_path?.endsWith("/one-memory")).toBe(true);
    expect(await readlink(plan.compat_link_path!)).toBe(
      plan.compat_target_path,
    );
    expect((await planCliLink({ home, installRoot })).status).toBe("present");
    await rollbackCliLink(receipt);
    await expect(readFile(plan.link_path)).rejects.toThrow();
    await expect(readFile(plan.compat_link_path!)).rejects.toThrow();
  });

  it("can install only the memcloud command for a packaged App", async () => {
    if (process.platform === "win32") return;
    const home = await mkdtemp(path.join(tmpdir(), "om-cli-link-"));
    const installRoot = path.join(home, "runtime");
    const target = path.join(installRoot, "current", "bin", "memcloud");
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "launcher");

    const plan = await planCliLink({
      home,
      installRoot,
    });
    await installCliLink(plan);

    expect(await readlink(plan.link_path)).toBe(target);
    expect(plan.compat_link_path).toBeUndefined();
    await expect(
      readFile(path.join(home, ".local", "bin", "one-memory")),
    ).rejects.toThrow();
  });

  it("does not overwrite an unmanaged command", async () => {
    if (process.platform === "win32") return;
    const home = await mkdtemp(path.join(tmpdir(), "om-cli-link-"));
    const command = path.join(home, ".local", "bin", "memcloud");
    await mkdir(path.dirname(command), { recursive: true });
    await writeFile(command, "another product");

    const plan = await planCliLink({
      home,
      installRoot: path.join(home, "runtime"),
      includeCompatibilityAlias: true,
    });

    expect(plan.status).toBe("blocked");
    await expect(installCliLink(plan)).rejects.toThrow("cli_link_unmanaged");
    expect(await readFile(command, "utf8")).toBe("another product");
  });

  it("does not overwrite an unmanaged compatibility command", async () => {
    if (process.platform === "win32") return;
    const home = await mkdtemp(path.join(tmpdir(), "om-cli-link-"));
    const command = path.join(home, ".local", "bin", "one-memory");
    await mkdir(path.dirname(command), { recursive: true });
    await writeFile(command, "another product");

    const plan = await planCliLink({
      home,
      installRoot: path.join(home, "runtime"),
      includeCompatibilityAlias: true,
    });

    expect(plan.status).toBe("blocked");
    await expect(installCliLink(plan)).rejects.toThrow("cli_link_unmanaged");
    expect(await readFile(command, "utf8")).toBe("another product");
  });

  it("does not create a dangling public command", async () => {
    if (process.platform === "win32") return;
    const home = await mkdtemp(path.join(tmpdir(), "om-cli-link-"));
    const plan = await planCliLink({
      home,
      installRoot: path.join(home, "runtime"),
      includeCompatibilityAlias: true,
    });

    await expect(installCliLink(plan)).rejects.toThrow(
      "cli_link_target_missing",
    );
    await expect(readFile(plan.link_path)).rejects.toThrow();
  });

  it("creates Windows memcloud.cmd and one-memory.cmd shims inside <installRoot>\\bin", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "om-cli-link-win-"));
    const installRoot = path.join(home, "Memory Cloud");
    const target = path.join(installRoot, "current", "bin", "memcloud.cmd");
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "@echo off\r\n");

    const plan = await planCliLink({
      home,
      installRoot,
      platform: "win32",
      includeCompatibilityAlias: true,
    });
    expect(plan.status).toBe("create");
    expect(plan.bin_directory).toBe(path.join(installRoot, "bin"));
    expect(plan.link_path).toBe(path.join(installRoot, "bin", "memcloud.cmd"));
    expect(plan.compat_link_path).toBe(
      path.join(installRoot, "bin", "one-memory.cmd"),
    );

    const receipt = await installCliLink(plan);
    expect(receipt.created).toBe(true);
    expect(receipt.compat_created).toBe(true);

    const shim = await readFile(plan.link_path, "utf8");
    expect(shim).toContain("@echo off");
    expect(shim).toContain("setlocal");
    expect(shim).toContain("ONE_MEMORY_INSTALL_ROOT");
    expect(shim).toContain(
      '"%~dp0..\\current\\bin\\node.exe" "%~dp0..\\current\\bin\\memcloud.cjs" %*',
    );
    expect(shim).not.toContain("call ");

    const customShim = windowsCliShimContent(
      "C:\\Users\\100%张三\\One Memory",
      "D:\\Tools\\bin",
      "C:\\Users\\100%张三\\One Memory\\current\\bin\\memcloud.cmd",
    );
    expect(customShim).toContain("chcp 65001 >nul");
    expect(customShim).toContain(
      'set "ONE_MEMORY_INSTALL_ROOT=C:\\Users\\100%%张三\\One Memory"',
    );
    expect(customShim).toContain(
      '"C:\\Users\\100%%张三\\One Memory\\current\\bin\\node.exe" "C:\\Users\\100%%张三\\One Memory\\current\\bin\\memcloud.cjs" %*',
    );
    const relativeCustomShim = windowsCliShimContent(
      "C:\\Users\\100%张三\\One Memory",
      "C:\\Users\\Alice\\bin",
      "C:\\Users\\100%张三\\One Memory\\current\\bin\\memcloud.cmd",
    );
    expect(relativeCustomShim).toContain(
      '"%~dp0..\\..\\100%%张三\\One Memory\\current\\bin\\node.exe" "%~dp0..\\..\\100%%张三\\One Memory\\current\\bin\\memcloud.cjs" %*',
    );
    expect(() =>
      windowsCliShimContent(
        'C:\\Users\\bad"path\\One Memory',
        "C:\\Users\\Alice\\bin",
        "C:\\Users\\Alice\\One Memory\\current\\bin\\memcloud.cmd",
      ),
    ).toThrow("cli_link_path_invalid");

    const presentPlan = await planCliLink({
      home,
      installRoot,
      platform: "win32",
      includeCompatibilityAlias: true,
    });
    expect(presentPlan.status).toBe("present");

    await rollbackCliLink(receipt);
    await expect(readFile(plan.link_path)).rejects.toThrow();
    await expect(readFile(plan.compat_link_path!)).rejects.toThrow();
  });

  it("refuses to overwrite an unmanaged Windows .cmd shim", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "om-cli-link-win-"));
    const installRoot = path.join(home, "One Memory");
    const binDir = path.join(installRoot, "bin");
    await mkdir(binDir, { recursive: true });
    const shimPath = path.join(binDir, "memcloud.cmd");
    await writeFile(shimPath, "@echo off\r\necho foreign\r\n");

    const plan = await planCliLink({
      home,
      installRoot,
      platform: "win32",
    });
    expect(plan.status).toBe("blocked");
    expect(plan.blocked_reason).toBe("cli_link_unmanaged");
    await expect(installCliLink(plan)).rejects.toThrow("cli_link_unmanaged");
    expect(await readFile(shimPath, "utf8")).toBe(
      "@echo off\r\necho foreign\r\n",
    );
  });
});
