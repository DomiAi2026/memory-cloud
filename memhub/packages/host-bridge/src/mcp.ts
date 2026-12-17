import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  type BrokerClientOptions,
  diagnosticTraceThroughBroker,
  grantedToolsThroughBroker,
  memoryAddThroughBroker,
  readHostCredentialFile,
  recallThroughBroker,
} from "./broker-client.js";
import { dataDir as resolveDefaultDataDir } from "./cloud-config.js";
import { resolveHostWorkspacePath } from "./host-workspace.js";
import { CloudMcpSession } from "./mcp-cloud-session.js";
import { processMcpLine } from "./mcp-protocol.js";
import { resolveMcpCloudBaseUrl } from "./mcp-route.js";
import { McpSession } from "./mcp-session.js";

const cloudBaseUrl = resolveMcpCloudBaseUrl(process.env);

let session: McpSession | CloudMcpSession;

if (cloudBaseUrl !== undefined) {
  // Cloud mode: use HTTP(S) to the hosted service; no local broker involved.
  // Credentials are read at call time from the credential store (file or
  // keychain) or MEMCLOUD_DEVICE_TOKEN inside CloudMcpSession.
  try {
    session = new CloudMcpSession({
      baseUrl: cloudBaseUrl,
      environment: process.env,
      workspacePath: resolveHostWorkspacePath({
        env: process.env,
        cwd: process.cwd(),
        home: os.homedir(),
      }),
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Invalid cloud base URL";
    process.stderr.write(`Memory Cloud MCP configuration error: ${message}\n`);
    process.exit(1);
  }
} else {
  const discoveryPath =
    process.env.ONE_MEMORY_BROKER_DISCOVERY ??
    path.join(
      resolveDefaultDataDir(process.env, os.homedir()),
      "integrations",
      "cursor-broker.json",
    );
  const credentialFile = process.env.ONE_MEMORY_HOST_CREDENTIAL_FILE;
  const clientOptions: BrokerClientOptions =
    credentialFile === undefined
      ? {}
      : { credentialProvider: () => readHostCredentialFile(credentialFile) };
  // Resolved here rather than inside the session: reading the environment is
  // the entry point's job, and a session that did it could not be tested
  // without one.
  session = new McpSession(
    discoveryPath,
    (discovery, request) =>
      recallThroughBroker(discovery, request, clientOptions),
    resolveHostWorkspacePath({
      env: process.env,
      cwd: process.cwd(),
      home: os.homedir(),
    }),
    // The broker refuses a write without an authenticated installation.
    (discovery, request) =>
      memoryAddThroughBroker(discovery, request, clientOptions),
    (discovery, request) =>
      diagnosticTraceThroughBroker(discovery, request, clientOptions),
    // What the grant allows, so the list a host sees is the list it may use.
    // Unreadable means every tool stays listed; a call is still refused on
    // arrival if the grant does not allow it.
    (discovery) => grantedToolsThroughBroker(discovery, clientOptions),
  );
}
const lines = createInterface({
  input: process.stdin,
  crlfDelay: Number.POSITIVE_INFINITY,
});

lines.on("line", (line) => {
  void handleLine(line);
});

async function handleLine(line: string): Promise<void> {
  const response = await processMcpLine(session, line);
  if (response) process.stdout.write(response);
}
