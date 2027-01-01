import { sha256HexSync } from './sha256Sync.ts';

/**
 * Computes a deterministic 4-character uppercase hex tag from a device ID.
 * Works identically on plain HTTP LAN and HTTPS origins without WebCrypto.
 */
export function formatShortDeviceTag(deviceId: string | undefined | null): string {
  const clean = String(deviceId ?? '').trim();
  if (!clean) return '';
  return sha256HexSync(`ab-dev-v1\u001f${clean}`).slice(0, 4).toUpperCase();
}

export interface DeviceCollisionCandidate {
  id: string;
  displayName: string;
}

/**
 * Resolves deterministic 4-char uppercase hex collision tags for any devices
 * sharing the same normalized display name (case- and whitespace-insensitive).
 * Unique display names are omitted from the returned map.
 */
export function resolveDeviceCollisionTags(
  items: ReadonlyArray<DeviceCollisionCandidate>
): Map<string, string> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = String(item.displayName ?? '').trim().toLowerCase();
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const tags = new Map<string, string>();
  for (const item of items) {
    const key = String(item.displayName ?? '').trim().toLowerCase();
    if (!key || (counts.get(key) ?? 0) <= 1) continue;
    const tag = formatShortDeviceTag(item.id);
    if (tag) {
      tags.set(item.id, tag);
    }
  }
  return tags;
}

/**
 * Computes a deterministic 6-digit Short Authentication String (SAS) formatted as "123 456"
 * from shared session fields so both devices display the exact same code to compare.
 */
export function computeVerificationCode(
  ...parts: Array<string | number | undefined | null>
): string {
  const payload = ['ab-sas-v1', ...parts.map((p) => String(p ?? '').trim())].join('\u001f');
  const hex = sha256HexSync(payload);
  const value = parseInt(hex.slice(0, 8), 16) >>> 0;
  const digits = String(value % 1_000_000).padStart(6, '0');
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/**
 * Computes the symmetric 6-digit verification code for a pairing approval request.
 * Both the requester and the host know the requester's deviceId; when HTTPS is active,
 * the server TLS certificate fingerprint is mixed in so a rogue certificate yields a mismatch.
 */
export function getPairingApprovalCode(
  deviceId: string | undefined | null,
  tlsFingerprint?: string | null
): string {
  const clean = String(deviceId ?? '').trim();
  if (!clean) return '';
  const normFp = String(tlsFingerprint ?? '')
    .replace(/[^0-9a-fA-F]/g, '')
    .toUpperCase();
  return computeVerificationCode('pair-approve', clean, normFp);
}

/**
 * Computes the symmetric 6-digit verification code for a Direct Drop transfer or batch offer.
 * Device IDs are sorted so sender and receiver always derive the exact same code.
 */
export function getDirectDropVerificationCode(params: {
  sessionId: string;
  myDeviceId: string;
  peerId: string;
  itemLabel: string;
  totalBytes: number;
  kind?: 'single' | 'batch';
}): string {
  const session = String(params.sessionId || '').trim();
  if (!session) return '';
  const pair = [String(params.myDeviceId || '').trim(), String(params.peerId || '').trim()].sort();
  return computeVerificationCode(
    params.kind === 'batch' ? 'direct-batch' : 'direct-drop',
    session,
    pair[0],
    pair[1],
    params.itemLabel,
    Math.max(0, Math.round(Number(params.totalBytes) || 0))
  );
}
