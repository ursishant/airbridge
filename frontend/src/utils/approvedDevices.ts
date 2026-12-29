export interface LivePeerNameSource {
  id?: string;
  name?: string;
}

export interface ApprovedDeviceEntry {
  id: string;
  displayName: string;
  truncatedId: string;
  hasPeerName: boolean;
}

const DEFAULT_MAX_DEVICE_ID_LENGTH = 20;

export function formatTruncatedDeviceId(
  deviceId: string,
  maxLength = DEFAULT_MAX_DEVICE_ID_LENGTH
): string {
  const trimmed = deviceId.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  const headLength = Math.max(4, Math.min(12, maxLength - 7));
  const tailLength = Math.max(4, maxLength - headLength - 1);
  return `${trimmed.slice(0, headLength)}…${trimmed.slice(-tailLength)}`;
}

function collectPeerNames(
  nameMap: Map<string, string>,
  sources?: unknown
): void {
  if (!Array.isArray(sources)) return;
  for (const item of sources) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as LivePeerNameSource;
    const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
    const name = typeof candidate.name === 'string' ? candidate.name.trim() : '';
    if (id && name && !nameMap.has(id)) {
      nameMap.set(id, name);
    }
  }
}

export function resolveApprovedDeviceEntries(
  serverInfo?: {
    approvedDevices?: unknown;
    devices?: unknown;
    peers?: unknown;
  } | null,
  liveDevices?: readonly LivePeerNameSource[]
): ApprovedDeviceEntry[] {
  const rawList = serverInfo?.approvedDevices;
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return [];
  }

  const peerNames = new Map<string, string>();
  collectPeerNames(peerNames, liveDevices);
  collectPeerNames(peerNames, serverInfo?.devices);
  collectPeerNames(peerNames, serverInfo?.peers);

  const seen = new Set<string>();
  const entries: ApprovedDeviceEntry[] = [];

  for (const raw of rawList) {
    let id = '';
    let inlineName = '';

    if (typeof raw === 'string') {
      id = raw.trim();
    } else if (raw && typeof raw === 'object') {
      const obj = raw as LivePeerNameSource;
      id = typeof obj.id === 'string' ? obj.id.trim() : '';
      inlineName = typeof obj.name === 'string' ? obj.name.trim() : '';
    }

    if (!id || seen.has(id)) continue;
    seen.add(id);

    const resolvedName = inlineName || peerNames.get(id) || '';
    const truncatedId = formatTruncatedDeviceId(id);

    entries.push({
      id,
      displayName: resolvedName || truncatedId,
      truncatedId,
      hasPeerName: Boolean(resolvedName),
    });
  }

  return entries;
}

export function removeApprovedDeviceId(
  approvedDevices: readonly string[] | undefined,
  deviceId: string
): string[] {
  if (!Array.isArray(approvedDevices)) return [];
  return approvedDevices.filter((id) => id !== deviceId);
}
