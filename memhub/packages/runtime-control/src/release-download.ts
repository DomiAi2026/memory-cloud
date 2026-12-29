import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import {
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  statfs,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import axios from "axios";
import { Unzip, UnzipInflate, UnzipPassThrough } from "fflate";
import { HttpsProxyAgent } from "https-proxy-agent";
// proxy-from-env 2.1.0 ships ESM/CJS entrypoints but no TypeScript declarations.
// The one exported function used here is pinned by the package version and by
// the real HTTPS_PROXY/NO_PROXY acceptance test.
// @ts-expect-error upstream package has no declaration file
import { getProxyForUrl } from "proxy-from-env";
import * as tar from "tar";
import {
  ensurePrivateDirectory,
  isPathWithinRoot,
  sameFilePath,
} from "./fs-security.js";
import { verifyInstalledDistribution } from "./local-install.js";
import {
  CLI_PROTOCOL,
  CLI_SUPPORTED_RUNTIME_PROTOCOL,
  type ProtocolRange,
  protocolIncludes,
  protocolRange,
} from "./release-contract.js";

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA256 = /^[a-f0-9]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const SAFE_FILE_NAME = /^[0-9A-Za-z][0-9A-Za-z._-]{0,255}$/;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const GITHUB_RELEASE_REDIRECT_HOSTS = [
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
] as const;
const FORBIDDEN_RAW_STORAGE_SUFFIXES = [
  ".r2.cloudflarestorage.com",
  ".r2.dev",
  ".amazonaws.com",
  ".aliyuncs.com",
  ".myqcloud.com",
  ".myhuaweicloud.com",
  ".blob.core.windows.net",
  ".storage.googleapis.com",
] as const;
const execFileAsync = promisify(execFile);

export type ReleaseChannel = "stable" | "prerelease";
export type RuntimeReleasePlatform = "darwin" | "linux" | "win32";
export type RuntimeReleaseArch = "x64" | "arm64";

export interface RuntimeReleaseArtifact {
  kind: "runtime";
  platform: RuntimeReleasePlatform;
  arch: RuntimeReleaseArch;
  format: "tar.gz" | "zip";
  filename: string;
  url: string;
  bytes: number;
  unpacked_bytes: number;
  sha256: string;
  runtime_manifest_schema: 1;
}

export interface DesktopReleaseArtifact {
  kind: "desktop";
  platform: "darwin";
  arch: RuntimeReleaseArch;
  format: "dmg";
  filename: string;
  url: string;
  bytes: number;
  sha256: string;
  minimum_system_version: string;
}

export interface MetadataReleaseArtifact {
  kind: "metadata";
  role: "sbom" | "notices";
  format: "spdx-json" | "markdown";
  filename: string;
  url: string;
  bytes: number;
  sha256: string;
}

export type ReleaseArtifact =
  | RuntimeReleaseArtifact
  | DesktopReleaseArtifact
  | MetadataReleaseArtifact;

export interface RuntimeReleaseManifest {
  schema_version: 1;
  product: "memcloud-release" | "memhub-release";
  version: string;
  build_number: number;
  git_commit: string;
  channel: ReleaseChannel;
  cli_protocol: number;
  supported_runtime_protocol: ProtocolRange;
  runtime_protocol: number;
  supported_cli_protocol: ProtocolRange;
  published_at: string;
  artifacts: ReleaseArtifact[];
}

export interface HttpGetResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: AsyncIterable<Uint8Array>;
}

export type HttpGet = (
  url: string,
  options: {
    signal: AbortSignal;
    timeoutMs: number;
    headers?: Record<string, string>;
  },
) => Promise<HttpGetResponse>;

export interface ReleaseDownloadProgressEvent {
  sourceHost: string;
  filename: string;
  downloadedBytes: number;
  totalBytes: number;
  bytesPerSec: number;
}

export type StatfsAvailable = (
  directory: string,
) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;

export interface AcquiredRuntimeDistribution {
  release: RuntimeReleaseManifest;
  artifact: RuntimeReleaseArtifact;
  temporary_root: string;
  distribution: string;
  cleanup(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface ResolvedRuntimeRelease {
  release: RuntimeReleaseManifest;
  artifact: RuntimeReleaseArtifact;
  manifest_url: string;
  allowed_hosts: readonly string[];
  fallback_manifest_urls?: readonly string[];
}

export function parseRuntimeReleaseManifest(
  value: unknown,
  options: { allowLoopbackHttp?: boolean } = {},
): RuntimeReleaseManifest {
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  if (!isObject(value)) throw new Error("release_manifest_invalid");
  const artifacts = value.artifacts;
  if (
    value.schema_version !== 1 ||
    (value.product !== "memcloud-release" &&
      value.product !== "memhub-release") ||
    typeof value.version !== "string" ||
    !SEMVER.test(value.version) ||
    !isBuildNumber(value.build_number) ||
    typeof value.git_commit !== "string" ||
    !COMMIT.test(value.git_commit) ||
    (value.channel !== "stable" && value.channel !== "prerelease") ||
    !isProtocolVersion(value.cli_protocol) ||
    !protocolRange(value.supported_runtime_protocol) ||
    !isProtocolVersion(value.runtime_protocol) ||
    !protocolRange(value.supported_cli_protocol) ||
    typeof value.published_at !== "string" ||
    !validTimestamp(value.published_at) ||
    !Array.isArray(artifacts) ||
    artifacts.length === 0 ||
    artifacts.length > 32
  ) {
    throw new Error("release_manifest_invalid");
  }
  if (
    value.cli_protocol !== CLI_PROTOCOL ||
    !protocolIncludes(CLI_SUPPORTED_RUNTIME_PROTOCOL, value.runtime_protocol) ||
    !protocolIncludes(
      value.supported_runtime_protocol,
      value.runtime_protocol,
    ) ||
    !protocolIncludes(value.supported_cli_protocol, CLI_PROTOCOL)
  ) {
    throw new Error("release_protocol_incompatible");
  }
  const parsed = artifacts.map((artifact) =>
    parseArtifact(artifact, allowLoopbackHttp),
  );
  const identities = new Set<string>();
  for (const artifact of parsed) {
    const identity =
      artifact.kind === "metadata"
        ? `${artifact.kind}/${artifact.role}`
        : `${artifact.kind}/${artifact.platform}/${artifact.arch}`;
    if (identities.has(identity)) throw new Error("release_manifest_invalid");
    identities.add(identity);
  }
  return Object.freeze({
    schema_version: 1,
    product: value.product,
    version: value.version,
    build_number: value.build_number,
    git_commit: value.git_commit,
    channel: value.channel,
    cli_protocol: value.cli_protocol,
    supported_runtime_protocol: Object.freeze({
      min: value.supported_runtime_protocol.min,
      max: value.supported_runtime_protocol.max,
    }),
    runtime_protocol: value.runtime_protocol,
    supported_cli_protocol: Object.freeze({
      min: value.supported_cli_protocol.min,
      max: value.supported_cli_protocol.max,
    }),
    published_at: value.published_at,
    artifacts: Object.freeze(
      parsed.map((artifact) => Object.freeze(artifact)),
    ) as unknown as ReleaseArtifact[],
  });
}

export function selectRuntimeReleaseArtifact(
  release: RuntimeReleaseManifest,
  options: {
    version: string;
    channel: ReleaseChannel;
    platform: NodeJS.Platform;
    arch: string;
  },
): RuntimeReleaseArtifact {
  if (release.version !== options.version) {
    throw new Error("release_version_mismatch");
  }
  if (release.channel !== options.channel) {
    throw new Error("release_channel_mismatch");
  }
  if (
    options.platform !== "darwin" &&
    options.platform !== "linux" &&
    options.platform !== "win32"
  ) {
    throw new Error("release_platform_unsupported");
  }
  if (options.arch !== "x64" && options.arch !== "arm64") {
    throw new Error("release_arch_unsupported");
  }
  const artifact = release.artifacts.find(
    (candidate): candidate is RuntimeReleaseArtifact =>
      candidate.kind === "runtime" &&
      candidate.platform === options.platform &&
      candidate.arch === options.arch,
  );
  if (!artifact) throw new Error("release_artifact_unavailable");
  return artifact;
}

export function selectUpgradeRuntimeArtifact(
  release: RuntimeReleaseManifest,
  options: {
    channel: ReleaseChannel;
    platform: NodeJS.Platform;
    arch: string;
    currentBuildNumber: number;
    allowDowngrade?: boolean;
  },
): RuntimeReleaseArtifact {
  if (
    (release.channel !== "stable" && release.channel !== "prerelease") ||
    release.channel !== options.channel
  ) {
    throw new Error("release_channel_mismatch");
  }
  if (
    release.cli_protocol !== CLI_PROTOCOL ||
    !protocolIncludes(CLI_SUPPORTED_RUNTIME_PROTOCOL, release.runtime_protocol) ||
    !protocolIncludes(
      release.supported_runtime_protocol,
      release.runtime_protocol,
    ) ||
    !protocolIncludes(release.supported_cli_protocol, CLI_PROTOCOL)
  ) {
    throw new Error("release_protocol_incompatible");
  }
  if (
    options.platform !== "darwin" &&
    options.platform !== "linux" &&
    options.platform !== "win32"
  ) {
    throw new Error("release_platform_unsupported");
  }
  if (options.arch !== "x64" && options.arch !== "arm64") {
    throw new Error("release_arch_unsupported");
  }
  if (!isBuildNumber(options.currentBuildNumber)) {
    throw new Error("release_current_build_invalid");
  }
  if (options.allowDowngrade !== true) {
    if (release.build_number < options.currentBuildNumber) {
      throw new Error("release_downgrade_refused");
    }
    if (release.build_number === options.currentBuildNumber) {
      throw new Error("release_not_newer");
    }
  }
  const artifact = release.artifacts.find(
    (candidate): candidate is RuntimeReleaseArtifact =>
      candidate.kind === "runtime" &&
      candidate.platform === options.platform &&
      candidate.arch === options.arch,
  );
  if (!artifact) throw new Error("release_artifact_unavailable");
  return artifact;
}

type ReleaseArtifactSelection =
  | { kind: "exact"; version: string }
  | { kind: "upgrade"; currentBuildNumber: number; allowDowngrade?: boolean };

interface AcquireCommonOptions {
  manifestUrl: string;
  fallbackManifestUrls?: readonly string[];
  channel: ReleaseChannel;
  platform: NodeJS.Platform;
  arch: string;
  allowedHosts?: readonly string[];
  temporaryParent?: string;
  httpGet?: HttpGet;
  manifestTimeoutMs?: number;
  artifactTimeoutMs?: number;
  connectTimeoutMs?: number;
  lowSpeedBytesPerSec?: number;
  lowSpeedWindowMs?: number;
  finalSourceStallMs?: number;
  maxSameSourceRetries?: number;
  onProgress?: (event: ReleaseDownloadProgressEvent) => void;
  maxManifestBytes?: number;
  maxArtifactBytes?: number;
  maxUnpackedBytes?: number;
  maxRedirects?: number;
  statfsImpl?: StatfsAvailable;
  /** Test-only opt-in allowing `http://` exclusively on loopback hosts. */
  allowLoopbackHttp?: boolean;
}

export async function acquireRuntimeDistribution(
  options: AcquireCommonOptions & { expectedVersion: string },
): Promise<AcquiredRuntimeDistribution> {
  return acquireRuntimeDistributionWithSelection(options, {
    kind: "exact",
    version: options.expectedVersion,
  });
}

export async function acquireLatestRuntimeDistribution(
  options: AcquireCommonOptions & {
    currentBuildNumber: number;
    allowDowngrade?: boolean;
  },
): Promise<AcquiredRuntimeDistribution> {
  return acquireRuntimeDistributionWithSelection(options, {
    kind: "upgrade",
    currentBuildNumber: options.currentBuildNumber,
    allowDowngrade: options.allowDowngrade,
  });
}

async function acquireRuntimeDistributionWithSelection(
  options: AcquireCommonOptions,
  selection: ReleaseArtifactSelection,
): Promise<AcquiredRuntimeDistribution> {
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  const candidates = buildCandidateManifestUrls(
    options.manifestUrl,
    options.fallbackManifestUrls,
    allowLoopbackHttp,
  );
  const resolved = await resolveRuntimeReleaseWithSelection(options, selection);
  const { release, artifact } = resolved;
  const httpGet = options.httpGet ?? defaultHttpGet;
  const maxArtifactBytes = options.maxArtifactBytes ?? 2 * 1024 * 1024 * 1024;
  const maxUnpackedBytes = options.maxUnpackedBytes ?? 4 * 1024 * 1024 * 1024;
  if (
    artifact.bytes > maxArtifactBytes ||
    artifact.unpacked_bytes > maxUnpackedBytes
  ) {
    throw new Error("release_artifact_too_large");
  }

  const temporaryParent = path.resolve(options.temporaryParent ?? os.tmpdir());
  await assertDiskSpace(
    temporaryParent,
    artifact.bytes + artifact.unpacked_bytes,
    options.statfsImpl ?? statfs,
  );
  const temporaryRoot = await mkdtemp(
    path.join(temporaryParent, "memhub-runtime-"),
  );
  if (process.platform === "win32") {
    await ensurePrivateDirectory(temporaryRoot);
  } else {
    await chmod(temporaryRoot, 0o700);
  }
  const activeStartIdx = Math.max(
    0,
    candidates.findIndex((u) => u.href === resolved.manifest_url),
  );
  const archive = path.join(temporaryRoot, artifact.filename);
  const extracted = path.join(temporaryRoot, "extracted");
  let activeRelease = release;
  let activeArtifact = artifact;

  try {
    let downloaded = false;
    let lastError: unknown = null;

    for (let idx = activeStartIdx; idx < candidates.length; idx += 1) {
      const srcManifestUrl = candidates[idx];
      const isFinalSource = idx === candidates.length - 1;
      const sourceHosts = sourceAllowedHosts(srcManifestUrl, options.allowedHosts);
      const explicitHosts = new Set((options.allowedHosts ?? []).map(normalizedHost));
      if (idx !== activeStartIdx) {
        // Never splice partial bytes across different download origins.
        await rm(archive, { force: true });
      }

      let candidateRelease = activeRelease;
      let candidateArtifact = activeArtifact;
      let targetArtifactUrl =
        idx === activeStartIdx
          ? resolveArtifactReference(
              candidateArtifact.url,
              srcManifestUrl,
              allowLoopbackHttp,
            )
          : resolveFallbackArtifactReference(
              candidateArtifact,
              srcManifestUrl,
              allowLoopbackHttp,
            );

      try {
        await downloadArtifactWithRetry(targetArtifactUrl, archive, candidateArtifact, {
          httpGet,
          allowedHosts: sourceHosts,
          explicitlyAllowedHosts: explicitHosts,
          timeoutMs: options.artifactTimeoutMs ?? 30 * 60_000,
          connectTimeoutMs: options.connectTimeoutMs ?? 15_000,
          maxRedirects: options.maxRedirects ?? 3,
          maxBytes: maxArtifactBytes,
          isFinalSource,
          lowSpeedBytesPerSec: options.lowSpeedBytesPerSec ?? 64 * 1024,
          lowSpeedWindowMs: options.lowSpeedWindowMs ?? 20_000,
          finalSourceStallMs: options.finalSourceStallMs ?? 30_000,
          maxSameSourceRetries: options.maxSameSourceRetries ?? 3,
          onProgress: options.onProgress,
          allowLoopbackHttp,
        });
        downloaded = true;
        activeRelease = candidateRelease;
        activeArtifact = candidateArtifact;
        break;
      } catch (err) {
        if (
          idx !== activeStartIdx &&
          err instanceof Error &&
          err.message === "release_http_status_404"
        ) {
          await rm(archive, { force: true });
          const fallbackResolved = await resolveSingleRuntimeRelease(
            srcManifestUrl,
            {
              ...options,
              selection,
              httpGet,
              allowedHosts: options.allowedHosts,
            },
          );
          candidateRelease = fallbackResolved.release;
          candidateArtifact = fallbackResolved.artifact;
          if (
            candidateArtifact.bytes > maxArtifactBytes ||
            candidateArtifact.unpacked_bytes > maxUnpackedBytes
          ) {
            throw new Error("release_artifact_too_large");
          }
          targetArtifactUrl = resolveArtifactReference(
            candidateArtifact.url,
            srcManifestUrl,
            allowLoopbackHttp,
          );
          try {
            await downloadArtifactWithRetry(
              targetArtifactUrl,
              archive,
              candidateArtifact,
              {
                httpGet,
                allowedHosts: sourceHosts,
                explicitlyAllowedHosts: explicitHosts,
                timeoutMs: options.artifactTimeoutMs ?? 30 * 60_000,
                connectTimeoutMs: options.connectTimeoutMs ?? 15_000,
                maxRedirects: options.maxRedirects ?? 3,
                maxBytes: maxArtifactBytes,
                isFinalSource,
                lowSpeedBytesPerSec: options.lowSpeedBytesPerSec ?? 64 * 1024,
                lowSpeedWindowMs: options.lowSpeedWindowMs ?? 20_000,
                finalSourceStallMs: options.finalSourceStallMs ?? 30_000,
                maxSameSourceRetries: options.maxSameSourceRetries ?? 3,
                onProgress: options.onProgress,
                allowLoopbackHttp,
              },
            );
            downloaded = true;
            activeRelease = candidateRelease;
            activeArtifact = candidateArtifact;
            break;
          } catch (fallbackErr) {
            lastError = fallbackErr;
            await rm(archive, { force: true });
          }
        } else {
          lastError = err;
          await rm(archive, { force: true });
        }
      }
    }

    if (!downloaded) {
      throw lastError ?? new Error("release_download_failed");
    }

    await mkdir(extracted, { mode: 0o700 });
    await extractRuntimeArchive(
      archive,
      extracted,
      activeArtifact.unpacked_bytes,
      activeArtifact.format,
    );
    const distribution = await locateDistribution(extracted);
    const runtimeManifest = await verifyInstalledDistribution(
      distribution,
      options.platform,
      options.arch,
    );
    if (
      runtimeManifest.version !== activeRelease.version ||
      runtimeManifest.build_number !== activeRelease.build_number ||
      runtimeManifest.git_commit !== activeRelease.git_commit ||
      runtimeManifest.runtime_protocol !== activeRelease.runtime_protocol ||
      runtimeManifest.supported_cli_protocol?.min !==
        activeRelease.supported_cli_protocol.min ||
      runtimeManifest.supported_cli_protocol?.max !==
        activeRelease.supported_cli_protocol.max
    ) {
      throw new Error("release_runtime_identity_mismatch");
    }
    return Object.freeze({
      release: activeRelease,
      artifact: activeArtifact,
      temporary_root: temporaryRoot,
      distribution,
      cleanup: () => rm(temporaryRoot, { recursive: true, force: true }),
      [Symbol.asyncDispose]: () =>
        rm(temporaryRoot, { recursive: true, force: true }),
    });
  } catch (error) {
    await rm(temporaryRoot, { recursive: true, force: true });
    throw error;
  }
}

function buildCandidateManifestUrls(
  primaryRaw: string,
  fallbacksRaw?: readonly string[],
  allowLoopbackHttp = false,
): URL[] {
  const candidates: URL[] = [];
  const seen = new Set<string>();
  const primary = validateManifestUrl(primaryRaw, { allowLoopbackHttp });
  candidates.push(primary);
  seen.add(primary.href);
  for (const raw of fallbacksRaw ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const parsed = validateManifestUrl(trimmed, { allowLoopbackHttp });
    if (!seen.has(parsed.href)) {
      seen.add(parsed.href);
      candidates.push(parsed);
    }
  }
  return candidates;
}

function sourceAllowedHosts(
  manifestUrl: URL,
  configuredAllowedHosts?: readonly string[],
): Set<string> {
  if (configuredAllowedHosts) {
    return new Set(configuredAllowedHosts.map(normalizedHost));
  }
  const defaultHosts =
    normalizedHost(manifestUrl.hostname) === "github.com"
      ? [manifestUrl.hostname, ...GITHUB_RELEASE_REDIRECT_HOSTS]
      : [manifestUrl.hostname];
  return new Set(defaultHosts.map(normalizedHost));
}

export function isForbiddenRawStorageHost(hostname: string): boolean {
  const host = normalizedHost(hostname).replace(/\.+$/, "");
  if (!host) return false;
  if (host === "storage.googleapis.com") return true;
  return FORBIDDEN_RAW_STORAGE_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function isLoopbackHost(hostname: string): boolean {
  const host = normalizedHost(hostname);
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]"
  );
}

/**
 * Validate a candidate manifest or download URL.
 * Production always enforces `https://`, rejects credentials/fragments, and
 * rejects raw object-storage domains (e.g. `*.r2.dev`,
 * `*.r2.cloudflarestorage.com`). Loopback `http://` is permitted only when
 * callers explicitly pass `{ allowLoopbackHttp: true }` for local tests.
 */
export function validateManifestUrl(
  raw: string,
  options: { allowLoopbackHttp?: boolean } = {},
): URL {
  const url = trustedUrl(raw, options.allowLoopbackHttp === true);
  if (isForbiddenRawStorageHost(url.hostname)) {
    throw new Error("release_url_untrusted");
  }
  return url;
}

function resolveArtifactReference(
  rawUrl: string,
  manifestUrl: URL,
  allowLoopbackHttp = false,
): URL {
  if (SAFE_FILE_NAME.test(rawUrl)) {
    return validateManifestUrl(
      new URL(rawUrl, manifestUrl).href,
      { allowLoopbackHttp },
    );
  }
  return validateManifestUrl(rawUrl, { allowLoopbackHttp });
}

function resolveFallbackArtifactReference(
  artifact: RuntimeReleaseArtifact,
  fallbackManifestUrl: URL,
  allowLoopbackHttp = false,
): URL {
  const rel = SAFE_FILE_NAME.test(artifact.url)
    ? artifact.url
    : artifact.filename;
  return validateManifestUrl(new URL(rel, fallbackManifestUrl).href, {
    allowLoopbackHttp,
  });
}

async function resolveSingleRuntimeRelease(
  manifestUrl: URL,
  options: {
    selection: ReleaseArtifactSelection;
    channel: ReleaseChannel;
    platform: NodeJS.Platform;
    arch: string;
    allowedHosts?: readonly string[];
    httpGet?: HttpGet;
    manifestTimeoutMs?: number;
    maxManifestBytes?: number;
    maxRedirects?: number;
    allowLoopbackHttp?: boolean;
  },
): Promise<ResolvedRuntimeRelease> {
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  const allowedHosts = sourceAllowedHosts(manifestUrl, options.allowedHosts);
  const explicitlyAllowedHosts = new Set(
    (options.allowedHosts ?? []).map(normalizedHost),
  );
  if (
    !allowedHosts.has(normalizedHost(manifestUrl.hostname)) ||
    isForbiddenRawStorageHost(manifestUrl.hostname)
  ) {
    throw new Error("release_url_untrusted");
  }
  const httpGet = options.httpGet ?? defaultHttpGet;
  const manifestBytes = await fetchBytes(manifestUrl, {
    httpGet,
    allowedHosts,
    explicitlyAllowedHosts,
    timeoutMs: options.manifestTimeoutMs ?? 15_000,
    maxBytes: options.maxManifestBytes ?? 1024 * 1024,
    maxRedirects: options.maxRedirects ?? 3,
    allowLoopbackHttp,
  });
  let releaseValue: unknown;
  try {
    releaseValue = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes),
    );
  } catch {
    throw new Error("release_manifest_invalid");
  }
  const release = parseRuntimeReleaseManifest(releaseValue, {
    allowLoopbackHttp,
  });
  const artifact =
    options.selection.kind === "exact"
      ? selectRuntimeReleaseArtifact(release, {
          version: options.selection.version,
          channel: options.channel,
          platform: options.platform,
          arch: options.arch,
        })
      : selectUpgradeRuntimeArtifact(release, {
          channel: options.channel,
          platform: options.platform,
          arch: options.arch,
          currentBuildNumber: options.selection.currentBuildNumber,
          allowDowngrade: options.selection.allowDowngrade,
        });
  const artifactUrl = resolveArtifactReference(
    artifact.url,
    manifestUrl,
    allowLoopbackHttp,
  );
  const artHost = normalizedHost(artifactUrl.hostname);
  if (!allowedHosts.has(artHost) || isForbiddenRawStorageHost(artHost)) {
    throw new Error("release_url_untrusted");
  }
  return Object.freeze({
    release,
    artifact,
    manifest_url: manifestUrl.href,
    allowed_hosts: Object.freeze([...allowedHosts]),
  });
}

interface ResolveCommonOptions {
  manifestUrl: string;
  fallbackManifestUrls?: readonly string[];
  channel: ReleaseChannel;
  platform: NodeJS.Platform;
  arch: string;
  allowedHosts?: readonly string[];
  httpGet?: HttpGet;
  manifestTimeoutMs?: number;
  maxManifestBytes?: number;
  maxRedirects?: number;
  allowLoopbackHttp?: boolean;
}

export async function resolveRuntimeRelease(
  options: ResolveCommonOptions & { expectedVersion: string },
): Promise<ResolvedRuntimeRelease> {
  return resolveRuntimeReleaseWithSelection(options, {
    kind: "exact",
    version: options.expectedVersion,
  });
}

export async function resolveLatestRuntimeRelease(
  options: ResolveCommonOptions & {
    currentBuildNumber: number;
    allowDowngrade?: boolean;
  },
): Promise<ResolvedRuntimeRelease> {
  return resolveRuntimeReleaseWithSelection(options, {
    kind: "upgrade",
    currentBuildNumber: options.currentBuildNumber,
    allowDowngrade: options.allowDowngrade,
  });
}

const NON_FALLBACK_SELECTION_ERRORS = new Set([
  "release_not_newer",
  "release_downgrade_refused",
  "release_protocol_incompatible",
  "release_channel_mismatch",
  "release_version_mismatch",
]);

async function resolveRuntimeReleaseWithSelection(
  options: ResolveCommonOptions,
  selection: ReleaseArtifactSelection,
): Promise<ResolvedRuntimeRelease> {
  const candidates = buildCandidateManifestUrls(
    options.manifestUrl,
    options.fallbackManifestUrls,
    options.allowLoopbackHttp === true,
  );
  let lastError: unknown = null;
  for (let idx = 0; idx < candidates.length; idx += 1) {
    const manifestUrl = candidates[idx];
    try {
      const resolved = await resolveSingleRuntimeRelease(manifestUrl, {
        ...options,
        selection,
      });
      const remaining = candidates.slice(idx + 1).map((u) => u.href);
      return remaining.length > 0
        ? Object.freeze({
            ...resolved,
            fallback_manifest_urls: Object.freeze(remaining),
          })
        : resolved;
    } catch (err) {
      if (
        err instanceof Error &&
        NON_FALLBACK_SELECTION_ERRORS.has(err.message)
      ) {
        throw err;
      }
      lastError = err;
    }
  }
  throw lastError ?? new Error("release_manifest_invalid");
}

export async function resolveWindowsSystemProxy(targetUrl: string): Promise<string | undefined> {
  if (process.platform !== "win32") return undefined;
  try {
    const { stdout } = await execFileAsync(
      "reg.exe",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
      ],
      { timeout: 1500, windowsHide: true },
    );
    const enabledMatch = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i.exec(stdout);
    if (!enabledMatch || Number.parseInt(enabledMatch[1], 16) !== 1) {
      return undefined;
    }
    const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
    if (!serverMatch) return undefined;
    const raw = serverMatch[1].trim();
    if (!raw) return undefined;
    const targetScheme = new URL(targetUrl).protocol.replace(":", "").toLowerCase();
    let picked = raw;
    if (raw.includes("=")) {
      const entries = new Map<string, string>();
      for (const part of raw.split(";")) {
        const eq = part.indexOf("=");
        if (eq > 0) {
          entries.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
        }
      }
      picked =
        entries.get(targetScheme) ??
        entries.get("https") ??
        entries.get("http") ??
        "";
    }
    if (!picked) return undefined;
    const candidate = /^https?:\/\//i.test(picked) ? picked : `http://${picked}`;
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

async function defaultHttpGet(
  url: string,
  options: {
    signal: AbortSignal;
    timeoutMs: number;
    headers?: Record<string, string>;
  },
): Promise<HttpGetResponse> {
  const proxyUrl = getProxyForUrl(url) || (await resolveWindowsSystemProxy(url));
  const httpsAgent = proxyUrl ? trustedProxyAgent(proxyUrl) : undefined;
  const response = await axios.get<Readable>(url, {
    responseType: "stream",
    timeout: options.timeoutMs,
    signal: options.signal,
    maxRedirects: 0,
    proxy: false,
    ...(options.headers ? { headers: options.headers } : {}),
    ...(httpsAgent ? { httpsAgent } : {}),
    validateStatus: () => true,
  });
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    headers[name.toLowerCase()] = Array.isArray(value)
      ? value.join(", ")
      : value === undefined
        ? undefined
        : String(value);
  }
  return { status: response.status, headers, body: response.data };
}

function trustedProxyAgent(raw: string): HttpsProxyAgent<string> {
  let proxy: URL;
  try {
    proxy = new URL(raw);
  } catch {
    throw new Error("release_proxy_invalid");
  }
  if (
    (proxy.protocol !== "http:" && proxy.protocol !== "https:") ||
    proxy.hash !== "" ||
    (proxy.pathname !== "" && proxy.pathname !== "/") ||
    proxy.search !== ""
  ) {
    throw new Error("release_proxy_invalid");
  }
  return new HttpsProxyAgent(proxy);
}

async function fetchBytes(
  initial: URL,
  options: {
    httpGet: HttpGet;
    allowedHosts: Set<string>;
    explicitlyAllowedHosts: Set<string>;
    timeoutMs: number;
    maxBytes: number;
    maxRedirects: number;
    allowLoopbackHttp?: boolean;
  },
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  await forResponse(initial, options, async (response) => {
    const declared = contentLength(response.headers);
    if (declared !== null && declared > options.maxBytes) {
      throw new Error("release_response_too_large");
    }
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > options.maxBytes)
        throw new Error("release_response_too_large");
      chunks.push(chunk);
    }
  });
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

class RangeResetSignal extends Error {
  constructor(message: string) {
    super(message);
  }
}

async function downloadArtifactWithRetry(
  initial: URL,
  destination: string,
  artifact: RuntimeReleaseArtifact,
  options: {
    httpGet: HttpGet;
    allowedHosts: Set<string>;
    explicitlyAllowedHosts: Set<string>;
    timeoutMs: number;
    connectTimeoutMs: number;
    maxRedirects: number;
    maxBytes: number;
    isFinalSource: boolean;
    lowSpeedBytesPerSec: number;
    lowSpeedWindowMs: number;
    finalSourceStallMs: number;
    maxSameSourceRetries: number;
    onProgress?: (event: ReleaseDownloadProgressEvent) => void;
    allowLoopbackHttp?: boolean;
  },
): Promise<void> {
  const maxAttempts = Math.max(1, options.maxSameSourceRetries);
  let lastError: unknown = null;
  let rangeResetCount = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const existingInfo = await stat(destination).catch(() => null);
    const resumeFrom =
      existingInfo?.isFile() && existingInfo.size > 0 && existingInfo.size < artifact.bytes
        ? existingInfo.size
        : 0;
    if (existingInfo && resumeFrom === 0) {
      await rm(destination, { force: true });
    }

    try {
      await downloadArtifactAttempt(initial, destination, artifact, resumeFrom, options);
      return;
    } catch (error) {
      if (error instanceof RangeResetSignal) {
        await rm(destination, { force: true });
        rangeResetCount += 1;
        if (rangeResetCount <= 2) {
          attempt -= 1;
          continue;
        }
        lastError = new Error(error.message);
        break;
      }
      lastError = error;
      if (
        error instanceof Error &&
        (error.message === "release_url_untrusted" ||
          error.message === "release_url_invalid" ||
          error.message === "release_artifact_size_mismatch" ||
          error.message === "release_artifact_hash_mismatch" ||
          error.message === "release_response_too_large" ||
          error.message === "release_http_status_404" ||
          error.message === "release_http_status_403" ||
          error.message === "release_http_status_401" ||
          (!options.isFinalSource && error.message === "release_download_too_slow"))
      ) {
        await rm(destination, { force: true });
        throw error;
      }
    }
  }
  await rm(destination, { force: true });
  throw lastError ?? new Error("release_download_failed");
}

async function downloadArtifactAttempt(
  initial: URL,
  destination: string,
  artifact: RuntimeReleaseArtifact,
  resumeFrom: number,
  options: {
    httpGet: HttpGet;
    allowedHosts: Set<string>;
    explicitlyAllowedHosts: Set<string>;
    timeoutMs: number;
    connectTimeoutMs: number;
    maxRedirects: number;
    maxBytes: number;
    isFinalSource: boolean;
    lowSpeedBytesPerSec: number;
    lowSpeedWindowMs: number;
    finalSourceStallMs: number;
    onProgress?: (event: ReleaseDownloadProgressEvent) => void;
    allowLoopbackHttp?: boolean;
  },
): Promise<void> {
  let total = resumeFrom;
  let resetRequired = false;
  let slowAbortError: Error | null = null;

  await forResponse(
    initial,
    {
      ...options,
      acceptedStatuses: resumeFrom > 0 ? new Set([200, 206, 416]) : new Set([200]),
      headers: resumeFrom > 0 ? { Range: `bytes=${resumeFrom}-` } : undefined,
      watchStream: (controller) => {
        const startedAt = Date.now();
        let lastByteAt = startedAt;
        let windowStart = startedAt;
        let windowBytes = 0;
        const intervalMs = Math.max(
          20,
          Math.min(
            500,
            Math.floor(
              (options.isFinalSource
                ? options.finalSourceStallMs
                : options.lowSpeedWindowMs) / 4,
            ),
          ),
        );
        const timer = setInterval(() => {
          const now = Date.now();
          if (options.isFinalSource) {
            if (now - lastByteAt >= options.finalSourceStallMs) {
              slowAbortError = new Error("release_download_timeout");
              controller.abort();
            }
            return;
          }
          const winElapsed = now - windowStart;
          if (winElapsed >= options.lowSpeedWindowMs) {
            const rate = (windowBytes * 1000) / Math.max(1, winElapsed);
            if (rate < options.lowSpeedBytesPerSec) {
              slowAbortError = new Error("release_download_too_slow");
              controller.abort();
              return;
            }
            windowStart = now;
            windowBytes = 0;
          }
        }, intervalMs);
        return {
          onBytes(byteLength: number) {
            lastByteAt = Date.now();
            windowBytes += byteLength;
          },
          dispose() {
            clearInterval(timer);
          },
          getAbortError() {
            return slowAbortError;
          },
        };
      },
    },
    async (response, watcher) => {
      if (resumeFrom > 0 && response.status === 416) {
        resetRequired = true;
        return;
      }
      if (resumeFrom > 0 && response.status === 200) {
        resetRequired = true;
        return;
      }
      if (resumeFrom > 0 && response.status === 206) {
        const contentRange = response.headers["content-range"] ?? "";
        if (!contentRange.toLowerCase().startsWith(`bytes ${resumeFrom}-`)) {
          resetRequired = true;
          return;
        }
      }
      const declared = contentLength(response.headers);
      if (resumeFrom === 0) {
        if (declared !== null && declared !== artifact.bytes) {
          throw new Error("release_artifact_size_mismatch");
        }
      } else if (declared !== null && resumeFrom + declared !== artifact.bytes) {
        throw new Error("release_artifact_size_mismatch");
      }

      const file = await open(
        destination,
        resumeFrom > 0 ? "r+" : "wx",
        0o600,
      );
      let fileOffset = resumeFrom;
      const startedAt = Date.now();
      let lastProgressAt = 0;
      try {
        for await (const chunk of response.body) {
          watcher?.onBytes(chunk.byteLength);
          total += chunk.byteLength;
          if (total > options.maxBytes || total > artifact.bytes) {
            throw new Error("release_response_too_large");
          }
          await writeAllAt(file, chunk, fileOffset);
          fileOffset += chunk.byteLength;
          const now = Date.now();
          if (options.onProgress && now - lastProgressAt >= 500) {
            lastProgressAt = now;
            const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
            options.onProgress({
              sourceHost: initial.host,
              filename: artifact.filename,
              downloadedBytes: total,
              totalBytes: artifact.bytes,
              bytesPerSec: (total - resumeFrom) / elapsedSec,
            });
          }
        }
      } finally {
        await file.close();
      }
    },
  );

  if (resetRequired) {
    throw new RangeResetSignal("release_range_reset");
  }
  if (total !== artifact.bytes) {
    throw new Error("release_artifact_size_mismatch");
  }
  if ((await sha256File(destination)) !== artifact.sha256) {
    throw new Error("release_artifact_hash_mismatch");
  }
}

async function forResponse(
  initial: URL,
  options: {
    httpGet: HttpGet;
    allowedHosts: Set<string>;
    explicitlyAllowedHosts: Set<string>;
    timeoutMs: number;
    maxRedirects: number;
    allowLoopbackHttp?: boolean;
    acceptedStatuses?: Set<number>;
    headers?: Record<string, string>;
    watchStream?: (controller: AbortController) => {
      onBytes(byteLength: number): void;
      dispose(): void;
      getAbortError(): Error | null;
    };
  },
  consume: (
    response: HttpGetResponse,
    watcher?: { onBytes(byteLength: number): void },
  ) => Promise<void>,
): Promise<void> {
  let current = initial;
  const accepted = options.acceptedStatuses ?? new Set([200]);
  for (let redirect = 0; ; redirect += 1) {
    const host = normalizedHost(current.hostname);
    if (!options.allowedHosts.has(host) || isForbiddenRawStorageHost(host)) {
      throw new Error("release_url_untrusted");
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
    const watcher = options.watchStream?.(controller);
    try {
      const response = await options.httpGet(current.href, {
        signal: controller.signal,
        timeoutMs: options.timeoutMs,
        ...(options.headers ? { headers: options.headers } : {}),
      });
      if (REDIRECTS.has(response.status)) {
        if (redirect >= options.maxRedirects) {
          throw new Error("release_redirect_limit");
        }
        const location = response.headers.location;
        if (!location) throw new Error("release_redirect_invalid");
        current = validateManifestUrl(new URL(location, current).href, {
          allowLoopbackHttp: options.allowLoopbackHttp === true,
        });
        continue;
      }
      if (!accepted.has(response.status)) {
        throw new Error(`release_http_status_${response.status}`);
      }
      await consume(response, watcher);
      return;
    } catch (error) {
      const slowErr = watcher?.getAbortError();
      if (slowErr) throw slowErr;
      if (controller.signal.aborted)
        throw new Error("release_download_timeout");
      throw error;
    } finally {
      watcher?.dispose();
      clearTimeout(timeout);
    }
  }
}

const MAX_ARCHIVE_ENTRIES = 100_000;

async function extractRuntimeArchive(
  archive: string,
  destination: string,
  maxUnpackedBytes: number,
  format?: "tar.gz" | "zip",
): Promise<void> {
  if (format === "zip" || archive.toLowerCase().endsWith(".zip")) {
    await extractZipArchive(archive, destination, maxUnpackedBytes);
    return;
  }
  const seen = new Set<string>();
  let total = 0;
  let validationError: Error | null = null;
  await tar.t({
    file: archive,
    gzip: true,
    strict: true,
    onentry(entry) {
      if (validationError !== null) return;
      try {
        validateTarEntry(entry.path, entry.type, entry.linkpath);
        if (seen.has(entry.path)) {
          throw new Error("release_archive_duplicate_path");
        }
        seen.add(entry.path);
        if (seen.size > MAX_ARCHIVE_ENTRIES) {
          throw new Error("release_archive_too_many_entries");
        }
        total += entry.size;
        if (total > maxUnpackedBytes) {
          throw new Error("release_archive_too_large");
        }
      } catch (error) {
        validationError =
          error instanceof Error ? error : new Error("release_archive_invalid");
      }
    },
  });
  if (validationError !== null) throw validationError;
  await tar.x({
    file: archive,
    cwd: destination,
    gzip: true,
    strict: true,
    preservePaths: false,
    noChmod: false,
    preserveOwner: false,
  });
}

export async function extractZipArchive(
  archive: string,
  destination: string,
  maxUnpackedBytes: number,
): Promise<void> {
  const resolvedDest = await realpath(destination);
  const seen = new Set<string>();
  const openHandles = new Set<FileHandle>();
  let entryCount = 0;
  let declaredTotal = 0;
  let actualTotal = 0;
  let activeFiles = 0;
  let abortedError: Error | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const abortWith = (error: Error): void => {
    if (abortedError === null) abortedError = error;
  };

  const unzipper = new Unzip();
  unzipper.register(UnzipPassThrough);
  unzipper.register(UnzipInflate);

  unzipper.onfile = (file) => {
    if (abortedError !== null) return;
    entryCount += 1;
    if (entryCount > MAX_ARCHIVE_ENTRIES) {
      abortWith(new Error("release_archive_too_many_entries"));
      return;
    }
    if (!safeZipEntryPath(file.name)) {
      abortWith(new Error("release_archive_path_invalid"));
      return;
    }
    const isDirectory = file.name.endsWith("/");
    const cleanRelative = isDirectory ? file.name.slice(0, -1) : file.name;
    const normalizedKey = cleanRelative.toLowerCase();
    if (seen.has(normalizedKey)) {
      abortWith(new Error("release_archive_duplicate_path"));
      return;
    }
    seen.add(normalizedKey);
    if (
      typeof file.originalSize === "number" &&
      Number.isFinite(file.originalSize)
    ) {
      declaredTotal += file.originalSize;
      if (declaredTotal > maxUnpackedBytes) {
        abortWith(new Error("release_archive_too_large"));
        return;
      }
    }
    const segments = cleanRelative.split("/");
    const targetPath = path.resolve(resolvedDest, ...segments);
    if (
      !isPathWithinRoot(resolvedDest, targetPath) ||
      sameFilePath(resolvedDest, targetPath)
    ) {
      abortWith(new Error("release_archive_path_invalid"));
      return;
    }
    if (isDirectory) {
      writeChain = writeChain.then(async () => {
        if (abortedError !== null) return;
        await mkdir(targetPath, { recursive: true, mode: 0o700 });
      });
      return;
    }
    if (file.compression !== 0 && file.compression !== 8) {
      abortWith(new Error("release_archive_invalid"));
      return;
    }

    activeFiles += 1;
    let fileHandle: FileHandle | null = null;
    let fileFinished = false;
    file.ondata = (err, data, final) => {
      if (abortedError !== null) return;
      if (err) {
        abortWith(new Error("release_archive_invalid", { cause: err }));
        return;
      }
      if (data && data.byteLength > 0) {
        actualTotal += data.byteLength;
        if (actualTotal > maxUnpackedBytes) {
          abortWith(new Error("release_archive_too_large"));
          return;
        }
      }
      const chunkCopy = data && data.byteLength > 0 ? Buffer.from(data) : null;
      writeChain = writeChain.then(async () => {
        if (abortedError !== null) return;
        if (fileHandle === null) {
          await mkdir(path.dirname(targetPath), {
            recursive: true,
            mode: 0o700,
          });
          fileHandle = await open(targetPath, "w", 0o700);
          openHandles.add(fileHandle);
        }
        if (chunkCopy !== null) {
          await writeAll(fileHandle, chunkCopy);
        }
        if (final && fileHandle !== null) {
          const handleToClose = fileHandle;
          fileHandle = null;
          openHandles.delete(handleToClose);
          await handleToClose.close();
        }
      });
      if (final && !fileFinished) {
        fileFinished = true;
        activeFiles -= 1;
      }
    };
    try {
      file.start();
    } catch (error) {
      abortWith(
        error instanceof Error && error.message.startsWith("release_archive_")
          ? error
          : new Error("release_archive_invalid", { cause: error }),
      );
    }
  };

  try {
    for await (const rawChunk of createReadStream(archive, {
      highWaterMark: 256 * 1024,
    })) {
      if (abortedError !== null) throw abortedError;
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(rawChunk);
      try {
        unzipper.push(
          new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
          false,
        );
      } catch (error) {
        if (abortedError !== null) throw abortedError;
        if (
          error instanceof Error &&
          error.message.startsWith("release_archive_")
        ) {
          throw error;
        }
        throw new Error("release_archive_invalid", { cause: error });
      }
      if (abortedError !== null) throw abortedError;
      await writeChain;
    }
    try {
      unzipper.push(new Uint8Array(0), true);
    } catch (error) {
      if (abortedError !== null) throw abortedError;
      if (
        error instanceof Error &&
        error.message.startsWith("release_archive_")
      ) {
        throw error;
      }
      throw new Error("release_archive_invalid", { cause: error });
    }
    if (abortedError !== null) throw abortedError;
    await writeChain;
    if (abortedError !== null) throw abortedError;
    if (entryCount === 0 || activeFiles !== 0) {
      throw new Error("release_archive_invalid");
    }
  } finally {
    await writeChain.catch(() => undefined);
    for (const handle of openHandles) {
      await handle.close().catch(() => undefined);
    }
    openHandles.clear();
  }
}

const WINDOWS_RESERVED_NAME =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export function safeZipEntryPath(value: string): boolean {
  if (
    value.length === 0 ||
    value.includes("\0") ||
    value.includes("\\") ||
    value.includes(":") ||
    value.startsWith("/") ||
    value.startsWith("//")
  ) {
    return false;
  }
  if (!safeArchivePath(value)) return false;
  const clean = value.endsWith("/") ? value.slice(0, -1) : value;
  const segments = clean.split("/");
  return segments.every(
    (part) =>
      part.length > 0 &&
      !/[. ]$/.test(part) &&
      !WINDOWS_RESERVED_NAME.test(part),
  );
}

async function writeAll(
  file: Awaited<ReturnType<typeof open>>,
  chunk: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await file.write(
      chunk,
      offset,
      chunk.byteLength - offset,
    );
    if (bytesWritten <= 0) throw new Error("release_artifact_write_failed");
    offset += bytesWritten;
  }
}

async function writeAllAt(
  file: Awaited<ReturnType<typeof open>>,
  chunk: Uint8Array,
  position: number,
): Promise<void> {
  let offset = 0;
  let pos = position;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await file.write(
      chunk,
      offset,
      chunk.byteLength - offset,
      pos,
    );
    if (bytesWritten <= 0) throw new Error("release_artifact_write_failed");
    offset += bytesWritten;
    pos += bytesWritten;
  }
}

export function validateTarEntry(
  entryPath: string,
  type: string,
  linkPath: string | undefined,
): void {
  if (!safeArchivePath(entryPath))
    throw new Error("release_archive_path_invalid");
  if (!["File", "Directory", "SymbolicLink", "Link"].includes(type)) {
    throw new Error("release_archive_type_invalid");
  }
  if (type === "SymbolicLink" || type === "Link") {
    if (
      !linkPath ||
      path.posix.isAbsolute(linkPath) ||
      linkPath.includes("\\")
    ) {
      throw new Error("release_archive_link_escapes");
    }
    const base = type === "Link" ? "." : path.posix.dirname(entryPath);
    const resolved = path.posix.normalize(path.posix.join(base, linkPath));
    if (!safeArchivePath(resolved))
      throw new Error("release_archive_link_escapes");
  }
}

async function locateDistribution(extracted: string): Promise<string> {
  if (await regularFile(path.join(extracted, "manifest.json")))
    return extracted;
  const entries = await readdir(extracted, { withFileTypes: true });
  const directories = entries.filter((entry) => entry.isDirectory());
  if (entries.length !== 1 || directories.length !== 1) {
    throw new Error("release_archive_layout_invalid");
  }
  const candidate = await realpath(path.join(extracted, directories[0].name));
  if (!(await regularFile(path.join(candidate, "manifest.json")))) {
    throw new Error("release_archive_layout_invalid");
  }
  return candidate;
}

async function regularFile(file: string): Promise<boolean> {
  const info = await lstat(file).catch(() => null);
  return info?.isFile() === true && !info.isSymbolicLink();
}

async function assertDiskSpace(
  directory: string,
  required: number,
  statfsImpl: StatfsAvailable,
): Promise<void> {
  const stats = await statfsImpl(directory);
  const available = Number(stats.bavail) * Number(stats.bsize);
  if (!Number.isSafeInteger(required) || required < 0 || available < required) {
    throw new Error("release_disk_space_insufficient");
  }
}

function parseArtifact(
  value: unknown,
  allowLoopbackHttp = false,
): ReleaseArtifact {
  if (!isObject(value)) throw new Error("release_manifest_invalid");
  if (value.kind === "desktop") {
    if (
      value.platform !== "darwin" ||
      (value.arch !== "x64" && value.arch !== "arm64") ||
      value.format !== "dmg" ||
      typeof value.filename !== "string" ||
      !SAFE_FILE_NAME.test(value.filename) ||
      typeof value.url !== "string" ||
      !isPositiveSafeInteger(value.bytes) ||
      typeof value.sha256 !== "string" ||
      !SHA256.test(value.sha256) ||
      typeof value.minimum_system_version !== "string" ||
      !/^\d+\.\d+$/.test(value.minimum_system_version)
    ) {
      throw new Error("release_manifest_invalid");
    }
    validManifestArtifactUrl(value.url, allowLoopbackHttp);
    return value as unknown as DesktopReleaseArtifact;
  }
  if (value.kind === "metadata") {
    if (
      (value.role !== "sbom" && value.role !== "notices") ||
      (value.format !== "spdx-json" && value.format !== "markdown") ||
      typeof value.filename !== "string" ||
      !SAFE_FILE_NAME.test(value.filename) ||
      typeof value.url !== "string" ||
      !isPositiveSafeInteger(value.bytes) ||
      typeof value.sha256 !== "string" ||
      !SHA256.test(value.sha256)
    ) {
      throw new Error("release_manifest_invalid");
    }
    validManifestArtifactUrl(value.url, allowLoopbackHttp);
    return value as unknown as MetadataReleaseArtifact;
  }
  const expectedFormat = value.platform === "win32" ? "zip" : "tar.gz";
  if (
    value.kind !== "runtime" ||
    (value.platform !== "darwin" &&
      value.platform !== "linux" &&
      value.platform !== "win32") ||
    (value.arch !== "x64" && value.arch !== "arm64") ||
    value.format !== expectedFormat ||
    typeof value.filename !== "string" ||
    !SAFE_FILE_NAME.test(value.filename) ||
    typeof value.url !== "string" ||
    !isPositiveSafeInteger(value.bytes) ||
    !isPositiveSafeInteger(value.unpacked_bytes) ||
    typeof value.sha256 !== "string" ||
    !SHA256.test(value.sha256) ||
    value.runtime_manifest_schema !== 1
  ) {
    throw new Error("release_manifest_invalid");
  }
  validManifestArtifactUrl(value.url, allowLoopbackHttp);
  return value as unknown as RuntimeReleaseArtifact;
}

function validManifestArtifactUrl(
  raw: string,
  allowLoopbackHttp = false,
): void {
  if (SAFE_FILE_NAME.test(raw)) return;
  trustedUrl(raw, allowLoopbackHttp);
}

function trustedUrl(raw: string, allowLoopbackHttp = false): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("release_url_invalid");
  }
  const protocolOk =
    url.protocol === "https:" ||
    (allowLoopbackHttp &&
      url.protocol === "http:" &&
      isLoopbackHost(url.hostname));
  if (
    !protocolOk ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    throw new Error("release_url_invalid");
  }
  return url;
}

function safeArchivePath(value: string): boolean {
  if (
    value.length === 0 ||
    value.includes("\0") ||
    value.includes("\\") ||
    path.posix.isAbsolute(value)
  ) {
    return false;
  }
  const withoutTrailingSlash = value.endsWith("/") ? value.slice(0, -1) : value;
  const segments = withoutTrailingSlash.split("/");
  if (
    withoutTrailingSlash.length === 0 ||
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    )
  ) {
    return false;
  }
  return path.posix.normalize(withoutTrailingSlash) === withoutTrailingSlash;
}

function contentLength(
  headers: Record<string, string | undefined>,
): number | null {
  const raw = headers["content-length"];
  if (raw === undefined) return null;
  if (!/^\d+$/.test(raw)) throw new Error("release_content_length_invalid");
  const value = Number(raw);
  if (!Number.isSafeInteger(value))
    throw new Error("release_content_length_invalid");
  return value;
}

function normalizedHost(value: string): string {
  return value.trim().toLowerCase();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBuildNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isProtocolVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function validTimestamp(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

export async function sha256File(file: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
}

export async function readReleaseManifestFile(
  file: string,
): Promise<RuntimeReleaseManifest> {
  return parseRuntimeReleaseManifest(JSON.parse(await readFile(file, "utf8")));
}
