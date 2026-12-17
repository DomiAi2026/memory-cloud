import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { planDshRecallFiles } from "./dsh-auto-install.js";
import {
  codexLayout,
  deepseekHarnessLayout,
  type RecallRuntime,
} from "./recall-installer.js";

const runtime: RecallRuntime = {
  runtimeCommand: "/runtime/node",
  mcpEntryPath: "/runtime/mcp.cjs",
  recallCliPath: "/runtime/recall-cli.cjs",
  discoveryPath: "/private-data/broker.json",
  credentialFile: "/private-data/host-credential.json",
};

describe("DeepSeek profile-owned recall installation", () => {
  it("plans the selected profile's plugin with previous contents for upgrade and rollback", async () => {
    const layout = deepseekHarnessLayout({
      dshHome: "/fixture/dsh",
      profile: "custom",
    });
    const read = vi.fn(async () => "previous plugin");
    const [file] = await planDshRecallFiles(layout, runtime, read);
    expect(file.path).toBe(
      path.join("/fixture/dsh/profiles/custom", "memory-cloud-recall.mjs"),
    );
    expect(read).toHaveBeenCalledExactlyOnceWith(file.path);
    expect(file.before).toBe("previous plugin");
    expect(file.kind).toBe("owned");
    expect(file.command).toBe(runtime.runtimeCommand);
    expect(file.after).toContain(
      '"ONE_MEMORY_HOST_CREDENTIAL_FILE":"/private-data/host-credential.json"',
    );
    expect(file.after).toContain('"--inject","deepseek-harness"');
  });

  it("leaves other hosts and older runtimes without an injection entrypoint alone", async () => {
    const read = vi.fn(async () => null);
    expect(
      await planDshRecallFiles(codexLayout("/fixture/codex"), runtime, read),
    ).toEqual([]);
    expect(
      await planDshRecallFiles(
        deepseekHarnessLayout({ dshHome: "/fixture/dsh", profile: "web" }),
        { ...runtime, recallCliPath: undefined },
        read,
      ),
    ).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });
});
