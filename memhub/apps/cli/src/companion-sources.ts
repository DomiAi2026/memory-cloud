/** Companion conversation sources that share one host connector (e.g. Antigravity App + CLI). */
export const COMPANION_SOURCES: Record<string, readonly string[]> = {
  antigravity: ["antigravity-cli"],
};

export function companionSourceIds(hostOrSourceId: string): readonly string[] {
  const baseId = hostOrSourceId.split(":")[0] ?? hostOrSourceId;
  return COMPANION_SOURCES[baseId] ?? [];
}

/** Companion sources activated during source sync that should also be registered on `device_hosts`. */
export function enabledCompanionHosts(
  installedHostIds: readonly string[],
  enabledSourceIds: readonly string[],
): string[] {
  const installed = new Set(installedHostIds);
  const enabled = new Set(enabledSourceIds);
  const companions: string[] = [];
  const seen = new Set<string>();
  for (const hostId of installedHostIds) {
    for (const companionId of companionSourceIds(hostId)) {
      if (
        !installed.has(companionId) &&
        enabled.has(companionId) &&
        !seen.has(companionId)
      ) {
        seen.add(companionId);
        companions.push(companionId);
      }
    }
  }
  return companions;
}
