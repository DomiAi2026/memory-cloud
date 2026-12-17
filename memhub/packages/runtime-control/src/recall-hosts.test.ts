import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { isHostPresent, recallHosts } from "./recall-hosts.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

it("gives every DeepSeek Harness profile a matching unique layout identity", async () => {
  const root = path.join(tmpdir(), `recall-hosts-${process.pid}-${Date.now()}`);
  roots.push(root);
  const dshHome = path.join(root, ".dsh");
  for (const profile of ["web", "headless"]) {
    const directory = path.join(dshHome, "profiles", profile);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "cordis.yml"), "plugins: []\n");
  }

  const hosts = (await recallHosts(root, { DSH_HOME: dshHome })).filter(
    (host) => host.hostId.startsWith("deepseek-harness:"),
  );

  expect(hosts.map((host) => host.hostId)).toEqual([
    "deepseek-harness:headless",
    "deepseek-harness:web",
  ]);
  expect(hosts.map((host) => host.layout.hostId)).toEqual(
    hosts.map((host) => host.hostId),
  );
  expect(hosts.map((host) => host.layout.hostLabel)).toEqual(
    hosts.map((host) => host.label),
  );
});

it("discovers NCode independently of Pi and honors its absolute capability root", async () => {
  const root = path.join(tmpdir(), `ncode-hosts-${process.pid}-${Date.now()}`);
  roots.push(root);
  await mkdir(path.join(root, ".n-code"), { recursive: true });
  const custom = path.join(root, "custom-agents");
  const hosts = await recallHosts(root, {
    ONE_MEMORY_HOST_HOME: root,
    N_CODE_AGENTS_DIR: custom,
  });
  const host = hosts.find((entry) => entry.hostId === "n-code");
  expect(host).toMatchObject({
    label: "Noomy",
    presencePath: path.join(root, ".n-code"),
  });
  expect(host?.layout.configPath).toBe(
    path.join(custom, "servers", "memory-cloud.json"),
  );
  expect(host?.layout.skillPath).toBe(
    path.join(custom, "skills", "memcloud-recall", "SKILL.md"),
  );
  const defaults = await recallHosts(root, { ONE_MEMORY_HOST_HOME: root });
  expect(
    defaults.find((entry) => entry.hostId === "n-code")?.layout.configPath,
  ).toBe(path.join(root, ".agents", "servers", "memory-cloud.json"));
});

it("rejects an unsafe NCode capability root instead of resolving it against the process cwd", async () => {
  await expect(
    recallHosts(tmpdir(), { N_CODE_AGENTS_DIR: "../outside" }),
  ).rejects.toThrow("ncode_agents_directory_invalid");
});

it("uses NCode's native data directory for presence and plugin registration", async () => {
  const root = path.join(tmpdir(), `ncode-data-${process.pid}-${Date.now()}`);
  const native = path.join(root, "native");
  const host = (await recallHosts(root, { N_CODE_DATA_DIR: native })).find(
    (entry) => entry.hostId === "n-code",
  );
  expect(host?.presencePath).toBe(native);
  expect(host?.layout.ncodeDataRoot).toBe(native);
  await expect(
    recallHosts(root, { N_CODE_DATA_DIR: "relative" }),
  ).rejects.toThrow("ncode_data_directory_invalid");
});

it.each([
  { directories: [".noomy"], expected: ".noomy", present: true },
  { directories: [".n-code"], expected: ".n-code", present: true },
  { directories: [".n-code", ".noomy"], expected: ".noomy", present: true },
  { directories: [], expected: ".noomy", present: false },
])(
  "discovers Noomy at $expected without inventing another client",
  async ({ directories, expected, present }) => {
    const root = path.join(
      tmpdir(),
      `noomy-hosts-${process.pid}-${Date.now()}`,
    );
    roots.push(root);
    for (const directory of directories)
      await mkdir(path.join(root, directory), { recursive: true });
    const hosts = await recallHosts(root, {});
    const matching = hosts.filter((host) => host.hostId === "n-code");
    expect(matching).toHaveLength(1);
    const host = matching[0]!;
    expect(host.label).toBe("Noomy");
    expect(host.layout.hostLabel).toBe("Noomy");
    expect(host.presencePath).toBe(path.join(root, expected));
    expect(host.layout.ncodeDataRoot).toBe(path.join(root, expected));
    expect(await isHostPresent(host)).toBe(present);
    expect(
      await isHostPresent(hosts.find((entry) => entry.hostId === "pi")!),
    ).toBe(false);
  },
);

it("keeps an explicit missing data root authoritative instead of using other installed profiles", async () => {
  const root = path.join(
    tmpdir(),
    `noomy-override-${process.pid}-${Date.now()}`,
  );
  roots.push(root);
  await mkdir(path.join(root, ".noomy/sessions"), { recursive: true });
  await mkdir(path.join(root, ".n-code/sessions"), { recursive: true });
  const custom = path.join(root, "selected-profile");
  const host = (await recallHosts(root, { N_CODE_DATA_DIR: custom })).find(
    (row) => row.hostId === "n-code",
  )!;
  expect(host.presencePath).toBe(custom);
  expect(host.layout.ncodeDataRoot).toBe(custom);
  expect(await isHostPresent(host)).toBe(false);
});

it("supports NOOMY_DATA_DIR and NOOMY_AGENTS_DIR with precedence over legacy N_CODE_* variables", async () => {
  const root = path.join(tmpdir(), `noomy-env-${process.pid}-${Date.now()}`);
  roots.push(root);
  const noomyData = path.join(root, "noomy-data");
  const legacyData = path.join(root, "legacy-data");
  const noomyAgents = path.join(root, "noomy-agents");
  const legacyAgents = path.join(root, "legacy-agents");

  const host = (
    await recallHosts(root, {
      NOOMY_DATA_DIR: noomyData,
      N_CODE_DATA_DIR: legacyData,
      NOOMY_AGENTS_DIR: noomyAgents,
      N_CODE_AGENTS_DIR: legacyAgents,
    })
  ).find((row) => row.hostId === "n-code")!;

  expect(host.presencePath).toBe(noomyData);
  expect(host.layout.ncodeDataRoot).toBe(noomyData);
  expect(host.layout.configPath).toBe(
    path.join(noomyAgents, "servers", "memory-cloud.json"),
  );
  expect(host.layout.skillPath).toBe(
    path.join(noomyAgents, "skills", "memcloud-recall", "SKILL.md"),
  );

  await expect(
    recallHosts(root, { NOOMY_DATA_DIR: "relative" }),
  ).rejects.toThrow("ncode_data_directory_invalid");
  await expect(
    recallHosts(root, { NOOMY_AGENTS_DIR: "../outside" }),
  ).rejects.toThrow("ncode_agents_directory_invalid");
});

it.each([
  {
    directories: [".gemini/antigravity"],
    expected: ".gemini/antigravity",
    present: true,
  },
  {
    directories: [".gemini/antigravity-cli"],
    expected: ".gemini/antigravity-cli",
    present: true,
  },
  {
    directories: [".gemini/antigravity-ide"],
    expected: ".gemini/antigravity-ide",
    present: true,
  },
  {
    directories: [".gemini/antigravity-cli", ".gemini/antigravity"],
    expected: ".gemini/antigravity",
    present: true,
  },
  {
    directories: [".gemini/config"],
    expected: ".gemini/antigravity",
    present: false,
  },
  {
    directories: [],
    expected: ".gemini/antigravity",
    present: false,
  },
])(
  "discovers Antigravity presence at $expected without using ~/.gemini/config",
  async ({ directories, expected, present }) => {
    const root = path.join(
      tmpdir(),
      `antigravity-hosts-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    roots.push(root);
    for (const directory of directories) {
      await mkdir(path.join(root, directory), { recursive: true });
    }
    const hosts = await recallHosts(root, {});
    const host = hosts.find((entry) => entry.hostId === "antigravity");
    expect(host).toBeDefined();
    if (!host) throw new Error("expected antigravity host");
    expect(host.label).toBe("Antigravity");
    expect(host.layout.containmentRoot).toBe(
      path.join(root, ".gemini", "config"),
    );
    expect(host.layout.configPath).toBe(
      path.join(root, ".gemini", "config", "mcp_config.json"),
    );
    expect(host.layout.skillPath).toBe(
      path.join(
        root,
        ".gemini",
        "config",
        "skills",
        "memcloud-recall",
        "SKILL.md",
      ),
    );
    expect(host.presencePath).toBe(path.join(root, expected));
    expect(await isHostPresent(host)).toBe(present);
  },
);

it("honors ANTIGRAVITY_CONFIG_DIR and rejects relative config paths", async () => {
  const root = path.join(
    tmpdir(),
    `antigravity-env-${process.pid}-${Date.now()}`,
  );
  roots.push(root);
  const customConfig = path.join(root, "custom-ag-config");
  const host = (
    await recallHosts(root, { ANTIGRAVITY_CONFIG_DIR: customConfig })
  ).find((entry) => entry.hostId === "antigravity");
  expect(host).toBeDefined();
  if (!host) throw new Error("expected antigravity host");
  expect(host.layout.containmentRoot).toBe(customConfig);
  expect(host.layout.configPath).toBe(
    path.join(customConfig, "mcp_config.json"),
  );
  await expect(
    recallHosts(root, { ANTIGRAVITY_CONFIG_DIR: "../relative" }),
  ).rejects.toThrow("antigravity_config_directory_invalid");
});

it("dynamically detects Antigravity presence paths after runtime startup and honors ANTIGRAVITY_*_DATA_DIR overrides", async () => {
  const root = path.join(
    tmpdir(),
    `antigravity-dyn-${process.pid}-${Date.now()}`,
  );
  roots.push(root);

  // Neither App nor CLI dir exists at startup
  const hosts = await recallHosts(root, {});
  const host = hosts.find((entry) => entry.hostId === "antigravity");
  expect(host).toBeDefined();
  if (!host) throw new Error("expected antigravity host");
  expect(await isHostPresent(host)).toBe(false);

  // User later runs `agy` which creates ~/.gemini/antigravity-cli
  await mkdir(path.join(root, ".gemini", "antigravity-cli"), {
    recursive: true,
  });
  expect(await isHostPresent(host)).toBe(true);

  // Env overrides ANTIGRAVITY_DATA_DIR / ANTIGRAVITY_HOME / ANTIGRAVITY_CLI_DATA_DIR
  const customApp = path.join(root, "custom-ag-app");
  const customCli = path.join(root, "custom-ag-cli");
  await mkdir(customCli, { recursive: true });
  const overridden = (
    await recallHosts(root, {
      ANTIGRAVITY_DATA_DIR: customApp,
      ANTIGRAVITY_CLI_DATA_DIR: customCli,
    })
  ).find((entry) => entry.hostId === "antigravity");
  expect(overridden).toBeDefined();
  if (!overridden) throw new Error("expected overridden antigravity host");
  expect(overridden.presencePath).toBe(customCli);
  expect(overridden.presencePaths).toEqual([customApp, customCli]);
  expect(await isHostPresent(overridden)).toBe(true);

  await expect(
    recallHosts(root, { ANTIGRAVITY_DATA_DIR: "relative/path" }),
  ).rejects.toThrow("antigravity_data_directory_invalid");
  await expect(
    recallHosts(root, { ANTIGRAVITY_CLI_DATA_DIR: "../relative" }),
  ).rejects.toThrow("antigravity_cli_data_directory_invalid");
});
