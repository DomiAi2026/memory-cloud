import { resolveCredentialForRead } from "./cloud-credential.js";

export class CloudHostReportError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** The server acknowledges configuration registration, not conversation sync.
 * Read the origin-bound credential at call time and never follow redirects. */
export async function reportCloudHost(options: {
  cloudUrl: string;
  hostId?: string;
  status?: "on" | "off";
  hostIds?: string[];
  detectedHosts?: string[];
  environment: NodeJS.ProcessEnv;
}): Promise<void> {
  let origin: string;
  try {
    const url = new URL(options.cloudUrl);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname.replace(/\/+$/, "") !== ""
    ) {
      throw new Error("invalid origin");
    }
    origin = url.origin;
  } catch {
    throw new CloudHostReportError("cloud_host_origin_invalid");
  }
  const valid = (id: string) =>
    /^[a-z0-9][a-z0-9-]{0,31}(:[a-z0-9][a-z0-9-]{0,31})?$/.test(id);
  if (
    options.hostIds !== undefined
      ? options.hostIds.some((id) => !valid(id))
      : !options.hostId || !valid(options.hostId)
  ) {
    throw new CloudHostReportError("cloud_host_id_invalid");
  }
  let token: string | null;
  try {
    token = resolveCredentialForRead(
      process.platform,
      options.environment,
      origin,
    ).token;
  } catch {
    throw new CloudHostReportError("cloud_host_credential_unavailable");
  }
  if (!token) throw new CloudHostReportError("cloud_host_not_logged_in");
  let response: Response;
  try {
    const suffix =
      options.hostIds !== undefined
        ? ""
        : `/${encodeURIComponent(options.hostId!)}`;
    const payload =
      options.hostIds !== undefined
        ? options.detectedHosts !== undefined
          ? { hosts: options.hostIds, detected_hosts: options.detectedHosts }
          : { hosts: options.hostIds }
        : { status: options.status };
    response = await fetch(`${origin}/api/v1/devices/self/hosts${suffix}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new CloudHostReportError("cloud_host_report_unavailable");
  }
  if (response.status !== 204) {
    const body = (await response.json().catch(() => null)) as {
      detail?: unknown;
    } | null;
    const detail =
      typeof body?.detail === "string" && /^[a-z0-9_]+$/.test(body.detail)
        ? body.detail
        : null;
    throw new CloudHostReportError(
      detail ?? `cloud_host_report_http_${response.status}`,
    );
  }
}

export async function reportDetectedHosts(options: {
  cloudUrl: string;
  hostIds: string[];
  environment: NodeJS.ProcessEnv;
}): Promise<void> {
  try {
    const url = new URL(options.cloudUrl);
    const token = resolveCredentialForRead(
      process.platform,
      options.environment,
      url.origin,
    ).token;
    if (!token) return;
    await fetch(`${url.origin}/api/v1/devices/self/detected-hosts`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ hosts: options.hostIds }),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // Best-effort discovery report; never block connect on legacy servers.
  }
}
