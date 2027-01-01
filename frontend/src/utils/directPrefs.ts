import { getAllPeerPreferences } from './historyStore.ts';
import type { PeerPreference } from './peerPreferences.ts';

export interface AutoAcceptPeerPref {
  id: string;
  label: string;
  addedAt: number;
}

export type DirectQuickSaveMode = 'off' | 'favorites' | 'all';

export const DIRECT_QUICK_SAVE_MODES: readonly DirectQuickSaveMode[] = [
  'off',
  'favorites',
  'all',
] as const;

export const DEFAULT_DIRECT_QUICK_SAVE_MODE: DirectQuickSaveMode = 'favorites';

export type DirectDropTrustSource = 'none' | 'all' | 'favorite' | 'peer_override';

export interface DirectDropAutoAcceptEvaluation {
  shouldAutoAccept: boolean;
  mode: DirectQuickSaveMode;
  source: DirectDropTrustSource;
  isFavorite: boolean;
  hasPeerOverride: boolean;
}

export interface EvaluateDirectDropAutoAcceptOptions {
  peerId: string;
  mode?: DirectQuickSaveMode;
  peerPreferences?: Readonly<Record<string, Pick<PeerPreference, 'isFavorite'>>> | null;
  isFavorite?: boolean;
  autoAcceptPeers?: Readonly<Record<string, AutoAcceptPeerPref>> | null;
}

const STORAGE_KEY = 'airbridge_direct_auto_accept_v1';
export const DIRECT_QUICK_SAVE_MODE_STORAGE_KEY = 'airbridge_direct_quick_save_mode_v1';
export const DIRECT_PREFS_CHANGED_EVENT = 'airbridge_direct_prefs_changed';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function dispatchDirectPrefsChanged(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(DIRECT_PREFS_CHANGED_EVENT));
}

export function normalizeDirectQuickSaveMode(value: unknown): DirectQuickSaveMode {
  if (value === 'off' || value === 'favorites' || value === 'all') {
    return value;
  }
  return DEFAULT_DIRECT_QUICK_SAVE_MODE;
}

export function loadDirectQuickSaveMode(): DirectQuickSaveMode {
  if (typeof window === 'undefined') return DEFAULT_DIRECT_QUICK_SAVE_MODE;
  try {
    return normalizeDirectQuickSaveMode(
      window.localStorage.getItem(DIRECT_QUICK_SAVE_MODE_STORAGE_KEY)
    );
  } catch {
    return DEFAULT_DIRECT_QUICK_SAVE_MODE;
  }
}

export function setDirectQuickSaveMode(mode: DirectQuickSaveMode): void {
  const normalized = normalizeDirectQuickSaveMode(mode);
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DIRECT_QUICK_SAVE_MODE_STORAGE_KEY, normalized);
  } catch {
    // ignore storage quota errors
  }
  dispatchDirectPrefsChanged();
}

export function loadAutoAcceptPeers(): Record<string, AutoAcceptPeerPref> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return {};
    const out: Record<string, AutoAcceptPeerPref> = {};
    for (const entry of parsed) {
      if (!isRecord(entry) || typeof entry.id !== 'string' || !entry.id) continue;
      out[entry.id] = {
        id: entry.id,
        label: typeof entry.label === 'string' && entry.label ? entry.label : 'LAN Device',
        addedAt: typeof entry.addedAt === 'number' ? entry.addedAt : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function saveAutoAcceptPeers(entries: AutoAcceptPeerPref[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // ignore storage quota errors
  }
  dispatchDirectPrefsChanged();
}

export function isAutoAcceptPeer(peerId: string): boolean {
  if (!peerId) return false;
  return Boolean(loadAutoAcceptPeers()[peerId]);
}

export function setAutoAcceptPeer(peerId: string, label: string, enabled: boolean): void {
  if (!peerId) return;
  const current = loadAutoAcceptPeers();
  if (enabled) {
    current[peerId] = {
      id: peerId,
      label: label || current[peerId]?.label || 'LAN Device',
      addedAt: Date.now(),
    };
  } else {
    delete current[peerId];
  }
  saveAutoAcceptPeers(Object.values(current));
}

export function evaluateDirectDropAutoAccept(
  options: EvaluateDirectDropAutoAcceptOptions
): DirectDropAutoAcceptEvaluation {
  const peerId = typeof options.peerId === 'string' ? options.peerId.trim() : '';
  const mode = normalizeDirectQuickSaveMode(options.mode ?? loadDirectQuickSaveMode());
  const isFavorite =
    typeof options.isFavorite === 'boolean'
      ? options.isFavorite
      : Boolean(peerId && options.peerPreferences?.[peerId]?.isFavorite);
  const hasPeerOverride = peerId
    ? options.autoAcceptPeers != null
      ? Boolean(options.autoAcceptPeers[peerId])
      : isAutoAcceptPeer(peerId)
    : false;

  if (!peerId || mode === 'off') {
    return {
      shouldAutoAccept: false,
      mode,
      source: 'none',
      isFavorite,
      hasPeerOverride,
    };
  }

  if (mode === 'all') {
    return {
      shouldAutoAccept: true,
      mode,
      source: 'all',
      isFavorite,
      hasPeerOverride,
    };
  }

  if (isFavorite) {
    return {
      shouldAutoAccept: true,
      mode,
      source: 'favorite',
      isFavorite,
      hasPeerOverride,
    };
  }

  if (hasPeerOverride) {
    return {
      shouldAutoAccept: true,
      mode,
      source: 'peer_override',
      isFavorite,
      hasPeerOverride,
    };
  }

  return {
    shouldAutoAccept: false,
    mode,
    source: 'none',
    isFavorite,
    hasPeerOverride,
  };
}

export function shouldAutoAcceptDirectDrop(
  peerId: string,
  options?: Omit<EvaluateDirectDropAutoAcceptOptions, 'peerId'>
): boolean {
  return evaluateDirectDropAutoAccept({ ...options, peerId }).shouldAutoAccept;
}

export async function resolveDirectDropAutoAccept(
  peerId: string,
  options?: Omit<EvaluateDirectDropAutoAcceptOptions, 'peerId'> & {
    loadPeerPreferences?: () => Promise<PeerPreference[]>;
  }
): Promise<DirectDropAutoAcceptEvaluation> {
  const normalizedPeerId = typeof peerId === 'string' ? peerId.trim() : '';
  const mode = normalizeDirectQuickSaveMode(options?.mode ?? loadDirectQuickSaveMode());

  if (
    !normalizedPeerId ||
    mode !== 'favorites' ||
    typeof options?.isFavorite === 'boolean' ||
    options?.peerPreferences !== undefined
  ) {
    return evaluateDirectDropAutoAccept({
      ...options,
      peerId: normalizedPeerId,
      mode,
    });
  }

  let isFavorite = false;
  try {
    const loader = options?.loadPeerPreferences ?? getAllPeerPreferences;
    const records = await loader();
    isFavorite = records.some(
      (record) => record.deviceId === normalizedPeerId && Boolean(record.isFavorite)
    );
  } catch {
    isFavorite = false;
  }

  return evaluateDirectDropAutoAccept({
    ...options,
    peerId: normalizedPeerId,
    mode,
    isFavorite,
  });
}
