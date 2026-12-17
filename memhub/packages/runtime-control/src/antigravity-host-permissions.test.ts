import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SourceResponse } from "@one-memory/contracts";
import { RecallBroker, readHostCredentialFile } from "@one-memory/host-bridge";
import {
  antigravityLayout,
  codexLayout,
  type RecallRuntime,
} from "@one-memory/host-bridge/installer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionController } from "./connection-controller.js";
import {
  HostPermissions,
  type RecallPermissionStatus,
} from "./host-permissions.js";

const roots: string[] = [];
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function makeTempRoot(): Promise<string> {
  const dir = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "om-ag-host-perms-")),
  );
  roots.push(dir);
  return dir;
}

function makeRuntime(
  root: string,
  overrides: Partial<RecallRuntime> = {},
): RecallRuntime {
  return {
    runtimeCommand: "/opt/memhub/v1/bin/node",
    mcpEntryPath: "/opt/memhub/v1/host-bridge/mcp.cjs",
    discoveryPath: path.join(
      root,
      "data",
      "integrations",
      "cursor-broker.json",
    ),
    recallCliPath: "/opt/memhub/v1/host-bridge/recall-cli.cjs",
    dataDir: path.join(root, "data"),
    ...overrides,
  };
}

describe.skipIf(process.platform === "win32")(
  "Antigravity HostPermissions lifecycle, cloud mode, credential-only auth, and dual-source controller",
  () => {
    it("uninstalls cleanly without review deadlock after runtime upgrade or local-to-cloud switch (CRIT-07 Path A)", async () => {
      const root = await makeTempRoot();
      const dataDir = path.join(root, "data");
      const configDir = path.join(root, ".gemini", "config");
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await mkdir(configDir, { recursive: true });
      const layout = antigravityLayout(configDir);

      const permsV1 = await HostPermissions.open(dataDir, makeRuntime(root));
      const installPreview = await permsV1.previewInstall(layout);
      await permsV1.install(layout, installPreview.fingerprint);

      // Upgrade to v2 + switch to cloud WITHOUT running sync/repair first.
      const permsV2Cloud = await HostPermissions.open(
        dataDir,
        makeRuntime(root, {
          runtimeCommand: "/opt/memhub/v2/bin/node",
          mcpEntryPath: "/opt/memhub/v2/host-bridge/mcp.cjs",
          recallCliPath: "/opt/memhub/v2/host-bridge/recall-cli.cjs",
          cloud: { baseUrl: "https://memory.example.cn" },
        }),
      );
      const uninstallPreview = await permsV2Cloud.previewUninstall(layout);
      expect(uninstallPreview.review).toEqual([]);
      const removed = await permsV2Cloud.uninstall(
        layout,
        uninstallPreview.fingerprint,
      );
      expect(removed.installed).toBe(false);
      await expect(
        readFile(path.join(configDir, "hooks.json"), "utf8"),
      ).rejects.toThrow();
      await expect(
        readFile(path.join(configDir, "mcp_config.json"), "utf8"),
      ).rejects.toThrow();
    });

    it("refreshes binding.deletions on repairInstalledCommands and syncStaleInstalls so subsequent uninstall never deadlocks (CRIT-07 Path B)", async () => {
      const root = await makeTempRoot();
      const dataDir = path.join(root, "data");
      const configDir = path.join(root, ".gemini", "config");
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await mkdir(configDir, { recursive: true });
      const layout = antigravityLayout(configDir);

      // First install creates mcp_config.json and hooks.json from scratch.
      const permsV1 = await HostPermissions.open(dataDir, makeRuntime(root));
      const preview = await permsV1.previewInstall(layout);
      await permsV1.install(layout, preview.fingerprint);

      // Runtime upgrades to v2 -> repairInstalledCommands + syncStaleInstalls rewrite both files.
      const permsV2 = await HostPermissions.open(
        dataDir,
        makeRuntime(root, {
          runtimeCommand: "/opt/memhub/v2/bin/node",
          mcpEntryPath: "/opt/memhub/v2/host-bridge/mcp.cjs",
          recallCliPath: "/opt/memhub/v2/host-bridge/recall-cli.cjs",
        }),
      );
      expect(await permsV2.repairInstalledCommands([layout])).toEqual([
        "antigravity",
      ]);
      expect(await permsV2.syncStaleInstalls([layout])).toEqual([]);

      // Uninstalling afterwards MUST succeed without host_uninstall_modified_files.
      const uninstallPreview = await permsV2.previewUninstall(layout);
      expect(uninstallPreview.review).toEqual([]);
      const removed = await permsV2.uninstall(
        layout,
        uninstallPreview.fingerprint,
      );
      expect(removed.installed).toBe(false);
      await expect(
        readFile(path.join(configDir, "hooks.json"), "utf8"),
      ).rejects.toThrow();
    });

    it("recognizes cloud-mode Antigravity ownership without ONE_MEMORY_HOST_CREDENTIAL_FILE and supports drift repair (MED-02)", async () => {
      const root = await makeTempRoot();
      const dataDir = path.join(root, "data");
      const configDir = path.join(root, ".gemini", "config");
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await mkdir(configDir, { recursive: true });
      const layout = antigravityLayout(configDir);

      const permsCloudV1 = await HostPermissions.open(
        dataDir,
        makeRuntime(root, {
          cloud: { baseUrl: "https://memory.example.cn/" },
        }),
      );
      const preview = await permsCloudV1.previewInstall(layout);
      const installed = await permsCloudV1.install(layout, preview.fingerprint);
      expect(installed.permission.state).toBe("install-only");
      expect(installed.permission.reason).toBeNull();

      // Upgrade in cloud mode: repairInstalledCommands recognizes ownership and repairs cleanly.
      const permsCloudV2 = await HostPermissions.open(
        dataDir,
        makeRuntime(root, {
          runtimeCommand: "/opt/memhub/v2/bin/node",
          mcpEntryPath: "/opt/memhub/v2/host-bridge/mcp.cjs",
          recallCliPath: "/opt/memhub/v2/host-bridge/recall-cli.cjs",
          cloud: { baseUrl: "https://memory.example.cn" },
        }),
      );
      expect((await permsCloudV2.getPermission(layout)).state).toBe(
        "install-only",
      );
      expect(await permsCloudV2.repairInstalledCommands([layout])).toEqual([
        "antigravity",
      ]);

      // Uninstall after cloud repair succeeds cleanly.
      const uninstallPreview = await permsCloudV2.previewUninstall(layout);
      expect(uninstallPreview.review).toEqual([]);
      await permsCloudV2.uninstall(layout, uninstallPreview.fingerprint);
    });

    it("authorizeCredential issues a 0600 credential & approved grant for standalone plugin use without touching ~/.gemini/config (CRIT-08)", async () => {
      const root = await makeTempRoot();
      const dataDir = path.join(root, "data");
      const configDir = path.join(root, ".gemini", "config");
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const layout = antigravityLayout(configDir);

      const perms = await HostPermissions.open(dataDir, makeRuntime(root));
      const result = await perms.authorizeCredential(layout, {
        userConfirmed: true,
        allowedTools: ["om_recall", "om_conversations", "om_diagnostic_trace"],
        allowedScopes: [
          "all-apps",
          "source:antigravity",
          "source:antigravity-cli",
        ],
      });

      expect(result.authorized).toBe(true);
      expect(result.credentialOnly).toBe(true);
      expect(result.permission.state).toBe("approved");
      expect(result.permission.reason).toBeNull();

      // Host config directory was never created or modified.
      await expect(lstat(configDir)).rejects.toThrow();

      // Credential file exists with 0600 mode and authenticates against RecallBroker.
      const credFile = perms.runtimeFor(layout).credentialFile;
      expect((await lstat(credFile)).mode & 0o777).toBe(0o600);
      const secret = await readHostCredentialFile(credFile);
      expect(secret).toMatch(/^omhg_v1_[A-Za-z0-9_-]{43}$/);

      // syncStaleInstalls leaves host config untouched for credential-only bindings.
      expect(await perms.syncStaleInstalls([layout])).toEqual([]);
      await expect(lstat(configDir)).rejects.toThrow();

      // Verify RecallBroker accepts this credential for /granted-tools and /source-changed.
      const discoveryPath = path.join(
        dataDir,
        "integrations",
        "cursor-broker.json",
      );
      const synced: string[] = [];
      const broker = new RecallBroker({
        coreBaseUrl: "http://127.0.0.1:1",
        coreApiToken: "unused",
        discoveryPath,
        instanceId: "broker-cred-only",
        hostGrantStore: perms.hostGrantStore,
        sourceNotificationHandler: {
          checkSource: async () => {},
          synchronize: async (sourceId) => {
            synced.push(sourceId);
          },
        },
      });
      await broker.start();
      stops.push(() => broker.stop());
      const discovery = JSON.parse(await readFile(discoveryPath, "utf8")) as {
        host: string;
        port: number;
      };
      const toolsResp = await fetch(
        `http://${discovery.host}:${discovery.port}/granted-tools`,
        { headers: { Authorization: `Bearer ${secret}` } },
      );
      expect(toolsResp.status).toBe(200);
      expect(await toolsResp.json()).toMatchObject({
        allowed_tools: ["om_recall", "om_conversations", "om_diagnostic_trace"],
      });

      const notifyResp = await fetch(
        `http://${discovery.host}:${discovery.port}/source-changed`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${secret}`,
          },
          body: JSON.stringify({
            version: 1,
            event_id: "a".repeat(64),
            session_id: "conv-plugin-1",
            event_kind: "source-changed",
          }),
        },
      );
      expect(notifyResp.status).toBe(200);
      expect(synced).toEqual(["antigravity"]);
    });

    it("merges antigravity and antigravity-cli in ConnectionController without throwing duplicate_host (HIGH-09)", async () => {
      const root = await makeTempRoot();
      const dataDir = path.join(root, "data");
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const layout = antigravityLayout(path.join(root, ".gemini", "config"));

      const makeSource = (id: string, name: string): SourceResponse =>
        ({
          source_id: id,
          display_name: name,
          authorized: true,
          available: true,
          root_id: `root-${id}`,
          candidate_root_id: `root-${id}`,
          candidate_path: path.join(root, ".gemini", id),
          grant_revision: 1,
          sync_enabled: false,
          location_state: "found",
          capabilities: {
            live_sync: "implemented",
            installer: "implemented",
            recall: "implemented",
          },
        }) as SourceResponse;

      const sources = [
        makeSource("antigravity", "Antigravity"),
        makeSource("antigravity-cli", "Antigravity CLI"),
      ];
      let permission: RecallPermissionStatus = {
        hostId: "antigravity",
        state: "not-installed",
        reason: null,
        receipt: null,
      };
      const controller = await ConnectionController.initialize({
        dataDir,
        stableOwner: { userId: "user-1", runtimeId: "rt-1" },
        resolveHostLayout: (id) =>
          id === "antigravity" || id === "antigravity-cli" ? layout : null,
        getSources: async () => structuredClone(sources),
        setSourceSync: async (source, enabled) => {
          const target = sources.find((s) => s.source_id === source.source_id);
          if (target) target.sync_enabled = enabled;
          return {
            source_id: source.source_id,
            sync_enabled: enabled,
          } as never;
        },
        hostPermissions: {
          getPermission: vi.fn(async () => structuredClone(permission)),
          previewInstall: vi.fn(async () => ({
            hostId: "antigravity",
            hostLabel: "Antigravity",
            files: [],
            supersedes: null,
            fingerprint: "b".repeat(64),
          })),
          install: vi.fn(async () => {
            permission = {
              hostId: "antigravity",
              state: "install-only",
              reason: null,
              receipt: {
                hostId: "antigravity",
                installationId: "install-ag-1",
                revision: 1,
                status: "install-only",
                allowedTools: [],
                allowedScopes: [],
              },
            };
            return {
              hostId: "antigravity",
              installed: true,
              permission: structuredClone(permission),
            };
          }),
          setPermission: vi.fn(async (_layout, input: unknown) => {
            const req = input as {
              allowedTools: string[];
              allowedScopes: string[];
            };
            permission = {
              hostId: "antigravity",
              state: "approved",
              reason: null,
              receipt: {
                hostId: "antigravity",
                installationId: "install-ag-1",
                revision: 2,
                status: "approved",
                allowedTools: req.allowedTools as never,
                allowedScopes: req.allowedScopes,
              },
            };
            return structuredClone(permission);
          }),
        },
      });

      const preview = await controller.preview({
        syncSourceIds: ["antigravity", "antigravity-cli"],
        hostSourceIds: ["antigravity", "antigravity-cli"],
      });

      const installItems = preview.items.filter((i) => i.kind === "install");
      const grantItems = preview.items.filter((i) => i.kind === "readGrant");
      expect(installItems).toHaveLength(1);
      expect(grantItems).toHaveLength(1);
      expect(grantItems[0]?.allowedScopes).toEqual([
        "all-apps",
        "source:antigravity",
        "source:antigravity-cli",
      ]);

      const execution = await controller.execute({
        planId: preview.planId,
        digest: preview.digest,
        userConfirmed: true,
      });
      expect(execution.state).toBe("completed");
    });

    it("checks previewInstall before revoking existing binding, returns files from install(), maps error codes, and isolates repair failures", async () => {
      const root = await makeTempRoot();
      const dataDir = path.join(root, "data");
      const codexDir = path.join(root, ".codex");
      const okDir = path.join(root, ".codex-ok");
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await mkdir(codexDir, { recursive: true });
      await mkdir(okDir, { recursive: true });

      const codex = codexLayout(codexDir);
      const perms = await HostPermissions.open(dataDir, makeRuntime(root));
      const p1 = await perms.previewInstall(codex);
      const installed = await perms.install(codex, p1.fingerprint);
      expect(installed.files.length).toBeGreaterThan(0);

      // Modify the managed SKILL.md without approval; previewInstall should fail WITHOUT revoking binding.
      await writeFile(String(codex.skillPath), "# user modified\n");
      await expect(perms.previewInstall(codex)).rejects.toThrow(
        "host_install_modified_files",
      );
      const statusAfter = await perms.getPermission(codex);
      expect(statusAfter.state).not.toBe("revoked");

      // repairInstalledCommands continues to the second layout even if the first fails
      const healthyLayout = { ...codexLayout(okDir), hostId: "cursor" as const, hostLabel: "Cursor" };
      const pOk = await perms.previewInstall(healthyLayout);
      await perms.install(healthyLayout, pOk.fingerprint);

      // Re-open with updated runtime so healthyLayout has command drift to repair, while brokenLayout throws
      const permsV2 = await HostPermissions.open(
        dataDir,
        makeRuntime(root, {
          runtimeCommand: "/opt/memhub/v2/bin/node",
          mcpEntryPath: "/opt/memhub/v2/host-bridge/mcp.cjs",
        }),
      );
      const badDir = path.join(root, "bad-outside");
      await mkdir(badDir, { recursive: true });
      const brokenLayout = { ...codexLayout(path.join(root, ".broken")), hostId: "hermes" as const };
      await expect(
        permsV2.repairInstalledCommands([brokenLayout, healthyLayout]),
      ).resolves.toEqual(["cursor"]);

      // Symlinked skills ancestor maps to host_install_path_unsafe
      const unsafeHostDir = path.join(root, ".unsafe-codex");
      await mkdir(unsafeHostDir, { recursive: true });
      await symlink(badDir, path.join(unsafeHostDir, "skills"));
      await expect(perms.previewInstall(codexLayout(unsafeHostDir))).rejects.toThrow(
        "host_install_path_unsafe",
      );
    });
  },
);
