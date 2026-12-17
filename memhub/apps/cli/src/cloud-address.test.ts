import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveBaseUrl, runLoginCommand, runWhoamiCommand } from "./cloud-login-command.js";

const roots: string[] = [];
function environment() {
  const root = mkdtempSync(path.join(os.tmpdir(), "cloud-address-"));
  roots.push(root);
  return { ONE_MEMORY_DATA_DIR: root };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("explicit cloud address", () => {
  for (const command of [runLoginCommand, runWhoamiCommand]) {
    for (const json of [false, true]) {
      it(`${command.name} rejects missing configuration before any network request (json=${json})`, async () => {
        const fetch = vi.spyOn(globalThis, "fetch");
        const lines: string[] = [];
        expect(await command({ json, environment: environment(), out: l => lines.push(l), err: l => lines.push(l) })).toBe(1);
        const message = json ? JSON.parse(lines[0]).error : lines.join("\n");
        expect(message).toMatch(/--base-url/);
        expect(message).toMatch(/MEMCLOUD_CLOUD_URL/);
        expect(message).toMatch(/MEMHUB_CLOUD_URL/);
        expect(message).toMatch(/install.sh/);
        expect(fetch).not.toHaveBeenCalled();
      });
    }
  }
  it("preserves explicit URL, environment and persisted config precedence", () => {
    const env = environment();
    writeFileSync(path.join(env.ONE_MEMORY_DATA_DIR, "cloud-config.json"), JSON.stringify({ schema_version: 1, base_url: "https://persisted.example" }));
    expect(resolveBaseUrl({ json: false, environment: env })).toBe("https://persisted.example");
    const legacy = { ...env, MEMHUB_CLOUD_URL: "https://legacy.example/" };
    expect(resolveBaseUrl({ json: false, environment: legacy })).toBe("https://legacy.example");
    const current = { ...legacy, MEMCLOUD_CLOUD_URL: "https://configured.example/" };
    expect(resolveBaseUrl({ json: false, environment: current })).toBe("https://configured.example");
    expect(resolveBaseUrl({ json: false, environment: current, baseUrl: "https://memory.example.cn/" })).toBe("https://memory.example.cn");
  });
  it("treats blank configuration as missing", () => {
    expect(() => resolveBaseUrl({ json: false, baseUrl: " ", environment: { ...environment(), MEMCLOUD_CLOUD_URL: " ", MEMHUB_CLOUD_URL: " " } })).toThrow(/--base-url/);
  });
});
