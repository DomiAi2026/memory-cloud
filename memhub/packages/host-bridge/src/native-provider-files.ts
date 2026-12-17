import { readFile } from "node:fs/promises";
import path from "node:path";
import type { RecallRuntime } from "./recall-installer.js";

export async function nativeProviderContents(
  runtime: RecallRuntime,
): Promise<Map<string, string>> {
  const desired = new Map<string, string>();
  if (!runtime.hermesProviderSource) return desired;
  if (runtime.cloud ? !runtime.dataDir : !runtime.credentialFile)
    throw new Error(
      "Hermes native provider requires its connection credential location",
    );
  for (const relative of ["__init__.py", "plugin.yaml", "provider.py"]) {
    desired.set(
      relative,
      await readFile(path.join(runtime.hermesProviderSource, relative), "utf8"),
    );
  }
  desired.set(
    "connection.json",
    `${JSON.stringify(
      {
        schema_version: 1,
        ...(runtime.cloud
          ? {
              transport: "memory-cloud",
              base_url: runtime.cloud.baseUrl,
              data_dir: runtime.dataDir,
            }
          : {
              transport: "memhub-broker",
              discovery_path: runtime.discoveryPath,
              credential_file: runtime.credentialFile,
            }),
      },
      null,
      2,
    )}\n`,
  );
  return desired;
}
