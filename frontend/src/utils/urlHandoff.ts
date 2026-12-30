import { copyToClipboard } from './clipboard.ts';
import { requestHostAction } from './hostActions.ts';
import { resolvePeerLabel, type PeerPreference } from './peerPreferences.ts';
import { isCapabilitySupported, type ServerCapabilities } from './serverCapabilities.ts';
import { formatUrlPreview, normalizeHandoffUrl, validateStrictHandoffUrl } from './urlLinks.ts';
import { translate } from '../i18n/locale.ts';
import type { SupportedLocale } from '../i18n/types.ts';
import type {
  ConnectedDevice,
  RoomDirectoryEntry,
  ShowToastOptions,
} from '../hooks/useWebSocket.ts';

type ShowToastFn = (
  msg: string,
  type?: 'info' | 'success' | 'error' | 'warning',
  options?: ShowToastOptions
) => void;

export const URL_HANDOFF_ACK_TIMEOUT_MS = 10_000;

export interface PendingUrlHandoff {
  targetLabel?: string;
  resolve: (delivered: boolean) => void;
  timeoutId: ReturnType<typeof setTimeout> | null;
}

export type PendingUrlHandoffQueueMap = Map<string, PendingUrlHandoff[]>;

export function enqueuePendingUrlHandoff(
  pendingQueue: PendingUrlHandoffQueueMap,
  targetDeviceId: string,
  targetLabel?: string,
  timeoutMs: number = URL_HANDOFF_ACK_TIMEOUT_MS
): { promise: Promise<boolean>; entry: PendingUrlHandoff } {
  const cleanTargetId = targetDeviceId.trim();
  const cleanLabel = targetLabel && targetLabel.trim() ? targetLabel.trim() : undefined;
  let resolveFn!: (delivered: boolean) => void;
  const promise = new Promise<boolean>((resolve) => {
    resolveFn = resolve;
  });

  const entry: PendingUrlHandoff = {
    targetLabel: cleanLabel,
    resolve: resolveFn,
    timeoutId: null,
  };

  const queue = pendingQueue.get(cleanTargetId) ?? [];
  queue.push(entry);
  pendingQueue.set(cleanTargetId, queue);

  if (timeoutMs > 0) {
    entry.timeoutId = setTimeout(() => {
      entry.timeoutId = null;
      const currentQueue = pendingQueue.get(cleanTargetId);
      if (currentQueue) {
        const idx = currentQueue.indexOf(entry);
        if (idx !== -1) {
          currentQueue.splice(idx, 1);
          if (currentQueue.length === 0) {
            pendingQueue.delete(cleanTargetId);
          }
          entry.resolve(false);
        }
      }
    }, timeoutMs);
  }

  return { promise, entry };
}

export function dequeuePendingUrlHandoff(
  pendingQueue: PendingUrlHandoffQueueMap,
  targetDeviceId?: string
): PendingUrlHandoff | undefined {
  const cleanTargetId = typeof targetDeviceId === 'string' ? targetDeviceId.trim() : '';
  let keyToUse = cleanTargetId;
  if (!keyToUse || !pendingQueue.has(keyToUse)) {
    if (cleanTargetId) {
      return undefined;
    }
    const firstKey = pendingQueue.keys().next().value;
    if (!firstKey) {
      return undefined;
    }
    keyToUse = firstKey;
  }

  const queue = pendingQueue.get(keyToUse);
  if (!queue || queue.length === 0) {
    pendingQueue.delete(keyToUse);
    return undefined;
  }

  const entry = queue.shift();
  if (queue.length === 0) {
    pendingQueue.delete(keyToUse);
  }
  if (entry?.timeoutId !== null && entry?.timeoutId !== undefined) {
    clearTimeout(entry.timeoutId);
    entry.timeoutId = null;
  }
  return entry;
}

export function rejectAllPendingUrlHandoffs(pendingQueue: PendingUrlHandoffQueueMap): void {
  for (const queue of pendingQueue.values()) {
    for (const entry of queue) {
      if (entry.timeoutId !== null) {
        clearTimeout(entry.timeoutId);
        entry.timeoutId = null;
      }
      entry.resolve(false);
    }
  }
  pendingQueue.clear();
}

function resolveHandoffPeerName(
  deviceId: string,
  fallbackName: string | undefined,
  devices: readonly ConnectedDevice[],
  roomDirectory: readonly Pick<RoomDirectoryEntry, 'deviceId' | 'roomAlias' | 'lastKnownName'>[] | undefined,
  peerPreferences: Record<string, PeerPreference> | undefined,
  activeLocale: SupportedLocale
): string {
  const cleanId = deviceId.trim();
  const matchedDevice = cleanId ? devices.find((d) => d.id === cleanId) : undefined;
  const matchedDir = cleanId ? roomDirectory?.find((e) => e.deviceId === cleanId) : undefined;
  const pref = cleanId ? peerPreferences?.[cleanId] : undefined;
  const rawFallback =
    (typeof fallbackName === 'string' && fallbackName.trim()) ||
    matchedDevice?.name ||
    matchedDir?.lastKnownName ||
    pref?.lastKnownName ||
    '';

  if (!cleanId && !rawFallback) {
    return translate(activeLocale, 'common.unknownDevice');
  }

  const resolved = resolvePeerLabel(
    {
      id: cleanId || undefined,
      name: rawFallback || undefined,
      roomAlias: matchedDevice?.roomAlias ?? matchedDir?.roomAlias ?? null,
      lastKnownName: matchedDir?.lastKnownName ?? null,
    },
    pref
  );

  if (resolved.isLocalNickname || resolved.isOverridden || rawFallback) {
    return resolved.displayName;
  }

  return translate(activeLocale, 'common.unknownDevice');
}

function showHostOpenFallbackToast(
  validUrl: string,
  getActiveLocale: () => SupportedLocale,
  showToast: ShowToastFn
): void {
  const fallbackLocale = getActiveLocale();
  showToast(translate(fallbackLocale, 'ws.urlOpenFailed'), 'error', {
    detail: formatUrlPreview(validUrl),
    detailTitle: validUrl,
    durationMs: 15000,
    actions: [
      {
        label: translate(fallbackLocale, 'ws.openLink'),
        href: validUrl,
        variant: 'primary',
        testId: 'url-handoff-fallback-open-link',
      },
      {
        label: translate(fallbackLocale, 'common.copy'),
        variant: 'secondary',
        testId: 'url-handoff-fallback-copy-btn',
        onClick: () => {
          void copyToClipboard(validUrl).then((ok) => {
            if (ok) {
              showToast(translate(getActiveLocale(), 'clipboard.copied'), 'success');
            } else {
              showToast(translate(getActiveLocale(), 'pairing.linkCopyFailed'), 'error');
            }
          });
        },
      },
    ],
  });
}

export interface IncomingOpenUrlContext {
  data: Record<string, unknown>;
  myDeviceId: string;
  devices: ConnectedDevice[];
  roomDirectory?: readonly Pick<RoomDirectoryEntry, 'deviceId' | 'roomAlias' | 'lastKnownName'>[];
  peerPreferences?: Record<string, PeerPreference>;
  getActiveLocale: () => SupportedLocale;
  getServerInfo: () => { isHost?: boolean; capabilities?: ServerCapabilities } | null;
  showToast: ShowToastFn;
  requestHostActionImpl?: typeof requestHostAction;
}

export function handleIncomingOpenUrlRequest(ctx: IncomingOpenUrlContext): void {
  const {
    data,
    myDeviceId,
    devices,
    roomDirectory,
    peerPreferences,
    getActiveLocale,
    getServerInfo,
    showToast,
    requestHostActionImpl = requestHostAction,
  } = ctx;
  const targetId = typeof data.targetDeviceId === 'string' ? data.targetDeviceId.trim() : '';
  if (targetId && myDeviceId && targetId !== myDeviceId) {
    return;
  }
  const validUrl = validateStrictHandoffUrl(typeof data.url === 'string' ? data.url : '');
  if (!validUrl) {
    return;
  }
  const activeLocale = getActiveLocale();
  const senderId = typeof data.fromId === 'string' ? data.fromId.trim() : '';
  const payloadSenderName =
    (typeof data.fromName === 'string' && data.fromName.trim()) ||
    (typeof data.from === 'string' && data.from.trim()) ||
    undefined;
  const senderName = resolveHandoffPeerName(
    senderId,
    payloadSenderName,
    devices,
    roomDirectory,
    peerPreferences,
    activeLocale
  );

  showToast(translate(activeLocale, 'ws.urlReceivedFrom', { sender: senderName }), 'info', {
    detail: formatUrlPreview(validUrl),
    detailTitle: validUrl,
    durationMs: 15000,
    actions: [
      {
        label: translate(activeLocale, 'ws.openLink'),
        variant: 'primary',
        testId: 'url-handoff-open-btn',
        onClick: () => {
          const currentInfo = getServerInfo();
          const canUseHostEndpoint =
            Boolean(currentInfo?.isHost) &&
            isCapabilitySupported(currentInfo?.capabilities, 'openUrl');
          if (canUseHostEndpoint) {
            const localeForOpen = getActiveLocale();
            void requestHostActionImpl(
              '/api/open-url',
              { url: validUrl },
              {
                forbiddenError: translate(localeForOpen, 'ws.urlOpenFailed'),
                fallbackError: translate(localeForOpen, 'tools.openUrlFailed'),
                networkError: translate(localeForOpen, 'tools.openUrlError'),
                unavailableError: translate(localeForOpen, 'errors.featureUnavailable'),
              }
            ).then((res) => {
              if (!res.ok) {
                showHostOpenFallbackToast(validUrl, getActiveLocale, showToast);
              }
            });
            return;
          }
          const opened = window.open(validUrl, '_blank', 'noopener,noreferrer');
          if (!opened) {
            showHostOpenFallbackToast(validUrl, getActiveLocale, showToast);
          }
        },
      },
      {
        label: translate(activeLocale, 'common.copy'),
        variant: 'secondary',
        testId: 'url-handoff-copy-btn',
        onClick: () => {
          void copyToClipboard(validUrl).then((ok) => {
            if (ok) {
              showToast(translate(getActiveLocale(), 'clipboard.copied'), 'success');
            } else {
              showToast(translate(getActiveLocale(), 'pairing.linkCopyFailed'), 'error');
            }
          });
        },
      },
    ],
  });
}

export function handleOpenUrlSent(
  data: Record<string, unknown>,
  pendingQueue: PendingUrlHandoffQueueMap,
  devices: ConnectedDevice[],
  activeLocale: SupportedLocale,
  showToast: ShowToastFn,
  options?: {
    roomDirectory?: readonly Pick<RoomDirectoryEntry, 'deviceId' | 'roomAlias' | 'lastKnownName'>[];
    peerPreferences?: Record<string, PeerPreference>;
  }
): void {
  const targetId = typeof data.targetDeviceId === 'string' ? data.targetDeviceId.trim() : '';
  const pendingEntry = dequeuePendingUrlHandoff(pendingQueue, targetId);
  if (pendingEntry) {
    pendingEntry.resolve(true);
  }
  const targetName = resolveHandoffPeerName(
    targetId,
    pendingEntry?.targetLabel,
    devices,
    options?.roomDirectory,
    options?.peerPreferences,
    activeLocale
  );
  showToast(translate(activeLocale, 'ws.urlSentToDevice', { device: targetName }), 'success');
}

export function handleOpenUrlError(
  data: Record<string, unknown>,
  pendingQueue: PendingUrlHandoffQueueMap,
  activeLocale: SupportedLocale,
  showToast: ShowToastFn
): void {
  const targetId = typeof data.targetDeviceId === 'string' ? data.targetDeviceId.trim() : '';
  const pendingEntry = dequeuePendingUrlHandoff(pendingQueue, targetId);
  if (pendingEntry) {
    pendingEntry.resolve(false);
  }
  const reason = typeof data.reason === 'string' ? data.reason : '';
  let key:
    | 'ws.urlErrorTargetOffline'
    | 'ws.urlErrorTooLong'
    | 'ws.urlErrorRateLimited'
    | 'ws.urlErrorInvalidTarget'
    | 'ws.urlErrorInvalidUrl';
  switch (reason) {
    case 'target_offline':
      key = 'ws.urlErrorTargetOffline';
      break;
    case 'url_too_long':
      key = 'ws.urlErrorTooLong';
      break;
    case 'rate_limited':
      key = 'ws.urlErrorRateLimited';
      break;
    case 'invalid_target':
      key = 'ws.urlErrorInvalidTarget';
      break;
    case 'invalid_url':
    default:
      key = 'ws.urlErrorInvalidUrl';
      break;
  }
  showToast(translate(activeLocale, key), 'error');
}

export function prepareOutboundUrlHandoff(
  targetDeviceId: string,
  rawUrl: string
): { ok: true; targetDeviceId: string; url: string } | { ok: false; errorKey: 'ws.urlErrorInvalidTarget' | 'ws.urlErrorInvalidUrl' } {
  const cleanTargetId = typeof targetDeviceId === 'string' ? targetDeviceId.trim() : '';
  if (!cleanTargetId) {
    return { ok: false, errorKey: 'ws.urlErrorInvalidTarget' };
  }
  const normalizedUrl = normalizeHandoffUrl(rawUrl);
  if (!normalizedUrl) {
    return { ok: false, errorKey: 'ws.urlErrorInvalidUrl' };
  }
  return { ok: true, targetDeviceId: cleanTargetId, url: normalizedUrl };
}
