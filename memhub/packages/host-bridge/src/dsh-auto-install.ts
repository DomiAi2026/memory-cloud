import path from "node:path";
import type { CaptureFile } from "./capture-hooks.js";
import { renderDshRecallPlugin } from "./dsh-recall.js";
import type { RecallHostLayout, RecallRuntime } from "./recall-installer.js";

/** Keep the native plugin inside the selected profile and its install journal. */
export async function planDshRecallFiles(
  layout: RecallHostLayout,
  runtime: RecallRuntime,
  readFile: (target: string) => Promise<string | null>,
): Promise<CaptureFile[]> {
  if (layout.format !== "dsh" || !layout.configPath || !runtime.recallCliPath)
    return [];
  const target = path.join(
    path.dirname(layout.configPath),
    "memory-cloud-recall.mjs",
  );
  return [
    {
      path: target,
      before: await readFile(target),
      after: renderDshRecallPlugin({
        ...runtime,
        recallCliPath: runtime.recallCliPath,
      }),
      command: runtime.runtimeCommand,
      kind: "owned",
    },
  ];
}
