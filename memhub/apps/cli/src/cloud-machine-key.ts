import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveHomeDirectory } from "@one-memory/runtime-control";

/** A non-secret, origin-scoped identity; never an authentication credential.
 * Raw OS identifiers never leave this process. No hostname-only deduplication. */
export function cloudMachineKey(
  origin: string,
  environment: NodeJS.ProcessEnv,
): string {
  const home = resolveHomeDirectory(environment) ?? os.homedir();
  let identity: string | undefined;
  if (environment.ONE_MEMORY_TEST_ISOLATED !== "1") {
    try {
      if (process.platform === "darwin") {
        const output = execFileSync(
          "/usr/sbin/ioreg",
          ["-rd1", "-c", "IOPlatformExpertDevice"],
          { encoding: "utf8", timeout: 3000, maxBuffer: 262144 },
        );
        identity = output.match(
          /"IOPlatformUUID"\s*=\s*"([0-9a-f-]{36})"/i,
        )?.[1];
      } else if (process.platform === "linux") {
        identity = readFileSync("/etc/machine-id", "utf8").trim();
      } else if (process.platform === "win32") {
        const output = execFileSync(
          "reg.exe",
          [
            "query",
            "HKLM\\SOFTWARE\\Microsoft\\Cryptography",
            "/v",
            "MachineGuid",
          ],
          {
            encoding: "utf8",
            timeout: 3000,
            maxBuffer: 262144,
            windowsHide: true,
          },
        );
        identity = output.match(/MachineGuid\s+REG_SZ\s+([0-9a-f-]{36})/i)?.[1];
      }
    } catch {
      /* Fall back to a private user-local identity, not the hostname. */
    }
  }
  if (!identity) {
    const dir = path.join(home, ".config", "memcloud");
    const file = path.join(dir, "machine-id");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(file, randomUUID(), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    identity = readFileSync(file, "utf8").trim();
    if (!/^[0-9a-f-]{36}$/i.test(identity))
      throw new Error("machine_identity_invalid");
  }
  return createHash("sha256")
    .update(`memcloud-machine-v1\0${new URL(origin).origin}\0${identity}`)
    .digest("hex");
}
