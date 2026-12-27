import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  ShieldCheck,
  X,
  Zap,
} from 'lucide-react';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ProgressBar } from './ProgressBar';
import { useAnnouncer } from '../hooks/useAnnouncer';
import type { ShowToastOptions } from '../hooks/useWebSocket';
import { getDeferredEnglishLang, useTranslation } from '../i18n';
import { getAuthHeaders } from '../utils/device';
import { serverUrl } from '../utils/serverUrl';
import { withTransferGuard } from '../utils/transferGuard';
import {
  isAutoAcceptPeer,
  setAutoAcceptPeer,
} from '../utils/directPrefs';
import {
  buildPipeDownloadPath,
  calcEtaSecs,
  computeIncomingGroupSummary,
  computeOutboundBatchSummary,
  computeTotalRetainedBlobBytes,
  createOutboundBatchCard,
  DOWNLOAD_STALL_PROMPT_MS,
  findIncomingFileByPipeId,
  findIncomingFileBySessionId,
  findOutboundFileByPipeId,
  findOutboundFileBySessionId,
  MAX_CONCURRENT_OUTBOUND,
  pickNextQueuedOutboundBatch,
  reconcileOutboundBatchStatus,
  RETAINED_BLOB_WARN_BYTES,
  upsertIncomingInvite,
  upsertIncomingPipeOffer,
  type DirectDropCard,
  type DirectPipeOffer,
  type IncomingGroupCard,
  type OutboundBatchCard,
} from '../utils/directDropQueue';

export type { DirectPipeOffer };

interface SessionTransport {
  key: string;
  pc: RTCPeerConnection | null;
  dc: RTCDataChannel | null;
  xhr: XMLHttpRequest | null;
  abortController: AbortController | null;
  inviteTimer: number | null;
  fallbackTimer: number | null;
  stallTimer: number | null;
  fallbackTriggered: boolean;
  serverProgressSeen: boolean;
  recvChunks: ArrayBuffer[];
  recvBytes: number;
  recvStart: number;
  lastUiTick: number;
  recvMeta: { name: string; size: number; mime: string };
}

const READ_SLAB_BYTES = 1024 * 1024;
const DEFAULT_CHUNK_BYTES = 64 * 1024;
const MAX_CHUNK_BYTES = 128 * 1024;
const HIGH_WATER_BYTES = 4 * 1024 * 1024;
const LOW_WATER_BYTES = 1024 * 1024;
const PROGRESS_THROTTLE_MS = 100;
const INVITE_ACCEPT_TIMEOUT_MS = 30000;
const RTC_CONNECT_TIMEOUT_MS = 5000;
const PIPE_DIRECT_MIN_BYTES = 32 * 1024 * 1024;
const QUEUE_ADVANCE_DELAY_MS = 250;

function isMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
}

class LocalizedDirectDropError extends Error {}

function formatEta(
  secs: number,
  t: ReturnType<typeof useTranslation>['t']
): string {
  if (!Number.isFinite(secs) || secs <= 0.3) return '';
  if (secs < 60) return t('directDrop.etaSecondsLeft', { seconds: Math.ceil(secs) });
  const mins = Math.floor(secs / 60);
  const rem = Math.ceil(secs % 60);
  return rem > 0
    ? t('directDrop.etaMinutesSecondsLeft', { minutes: mins, seconds: rem })
    : t('directDrop.etaMinutesLeft', { minutes: mins });
}

function makeOpaqueId(prefix: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now()}_${hex}`;
}

function createEmptyTransport(key: string): SessionTransport {
  return {
    key,
    pc: null,
    dc: null,
    xhr: null,
    abortController: null,
    inviteTimer: null,
    fallbackTimer: null,
    stallTimer: null,
    fallbackTriggered: false,
    serverProgressSeen: false,
    recvChunks: [],
    recvBytes: 0,
    recvStart: 0,
    lastUiTick: 0,
    recvMeta: {
      name: 'download.bin',
      size: 0,
      mime: 'application/octet-stream',
    },
  };
}

function triggerAnchorDownload(url: string, filename: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download.bin';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export interface DirectDropManagerProps {
  myDeviceName: string;
  inviteTimeoutMs?: number;
  sendDirectSignal: (targetId: string, signal: Record<string, unknown>) => boolean;
  pendingSend: { peerId: string; peerName: string; files: File[]; nonce: number } | null;
  onClearPendingSend: () => void;
  showToast: (
    msg: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => void;
}

export const DirectDropManager: React.FC<DirectDropManagerProps> = ({
  myDeviceName,
  inviteTimeoutMs = INVITE_ACCEPT_TIMEOUT_MS,
  sendDirectSignal,
  pendingSend,
  onClearPendingSend,
  showToast,
}) => {
  const { t, locale } = useTranslation();
  const { announcePolite, announceAssertive } = useAnnouncer();
  const trayPanelId = useId();
  const trayHeaderId = useId();

  const [cards, setCards] = useState<DirectDropCard[]>([]);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [alwaysAcceptByGroup, setAlwaysAcceptByGroup] = useState<Record<string, boolean>>({});

  const cardsRef = useRef<DirectDropCard[]>([]);
  const transportsRef = useRef<Map<string, SessionTransport>>(new Map());
  const pipeToSessionRef = useRef<Map<string, string>>(new Map());
  const batchFilesRef = useRef<Map<string, File[]>>(new Map());
  const queueTimersRef = useRef<Map<string, number>>(new Map());
  const acceptedBatchIdsRef = useRef<Set<string>>(new Set());
  const blobUrlsRef = useRef<Map<string, string>>(new Map());
  const lastHandledNonceRef = useRef<number>(0);

  const applyCards = useCallback((updater: (prev: DirectDropCard[]) => DirectDropCard[]) => {
    const next = updater(cardsRef.current);
    cardsRef.current = next;
    setCards(next);
    return next;
  }, []);

  const getOrCreateTransport = useCallback((key: string): SessionTransport => {
    const existing = transportsRef.current.get(key);
    if (existing) return existing;
    const created = createEmptyTransport(key);
    transportsRef.current.set(key, created);
    return created;
  }, []);

  const cleanupSessionTransport = useCallback((key: string) => {
    if (!key) return;
    const tr = transportsRef.current.get(key);
    if (tr) {
      if (tr.inviteTimer !== null) {
        window.clearTimeout(tr.inviteTimer);
        tr.inviteTimer = null;
      }
      if (tr.fallbackTimer !== null) {
        window.clearTimeout(tr.fallbackTimer);
        tr.fallbackTimer = null;
      }
      if (tr.stallTimer !== null) {
        window.clearTimeout(tr.stallTimer);
        tr.stallTimer = null;
      }
      try {
        tr.dc?.close();
      } catch {
        // ignore close errors
      }
      tr.dc = null;
      try {
        tr.pc?.close();
      } catch {
        // ignore close errors
      }
      tr.pc = null;
      if (tr.xhr) {
        try {
          tr.xhr.abort();
        } catch {
          // ignore abort errors
        }
        tr.xhr = null;
      }
      if (tr.abortController) {
        tr.abortController.abort();
        tr.abortController = null;
      }
      tr.recvChunks = [];
      tr.recvBytes = 0;
      transportsRef.current.delete(key);
    }
    pipeToSessionRef.current.delete(key);
    for (const [pipeId, sessionId] of pipeToSessionRef.current.entries()) {
      if (sessionId === key) {
        pipeToSessionRef.current.delete(pipeId);
      }
    }
  }, []);

  const revokeFileBlobUrl = useCallback((fileId: string) => {
    const url = blobUrlsRef.current.get(fileId);
    if (url) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore revoke errors
      }
      blobUrlsRef.current.delete(fileId);
    }
  }, []);

  const cleanupCardResources = useCallback(
    (card: DirectDropCard) => {
      if (card.kind === 'outbound') {
        const timer = queueTimersRef.current.get(card.id);
        if (timer !== undefined) {
          window.clearTimeout(timer);
          queueTimersRef.current.delete(card.id);
        }
        batchFilesRef.current.delete(card.id);
        for (const file of card.files) {
          if (file.sessionId) cleanupSessionTransport(file.sessionId);
          if (file.pipeId) cleanupSessionTransport(file.pipeId);
        }
        return;
      }
      for (const file of card.files) {
        if (file.sessionId) cleanupSessionTransport(file.sessionId);
        if (file.pipeId) cleanupSessionTransport(file.pipeId);
        revokeFileBlobUrl(file.id);
      }
    },
    [cleanupSessionTransport, revokeFileBlobUrl]
  );

  const armDownloadStallTimer = useCallback(
    (pipeId: string) => {
      if (!pipeId) return;
      const tr = getOrCreateTransport(pipeId);
      if (tr.stallTimer !== null) {
        window.clearTimeout(tr.stallTimer);
      }
      tr.stallTimer = window.setTimeout(() => {
        tr.stallTimer = null;
        let promptedFile = '';
        applyCards((prev) =>
          prev.map((card) => {
            if (card.kind !== 'incoming') return card;
            let changed = false;
            const nextFiles = card.files.map((file) => {
              if (file.pipeId !== pipeId) return file;
              if (file.status !== 'pipe' || file.progressSeen || file.savedByUser) return file;
              changed = true;
              promptedFile = file.filename;
              return { ...file, needsManualSave: true };
            });
            return changed ? { ...card, files: nextFiles } : card;
          })
        );
        if (promptedFile) {
          announcePolite(t('directDrop.announceClickSave', { filename: promptedFile }));
        }
      }, DOWNLOAD_STALL_PROMPT_MS);
    },
    [announcePolite, applyCards, getOrCreateTransport, t]
  );

  const clearDownloadStallTimer = useCallback((pipeId: string) => {
    const tr = transportsRef.current.get(pipeId);
    if (tr && tr.stallTimer !== null) {
      window.clearTimeout(tr.stallTimer);
      tr.stallTimer = null;
    }
  }, []);

  const sendInviteForBatchFileRef = useRef<(batchId: string, fileIndex: number) => void>(() => {});

  const pumpOutboundQueue = useCallback(() => {
    while (true) {
      const nextBatch = pickNextQueuedOutboundBatch(cardsRef.current, MAX_CONCURRENT_OUTBOUND);
      if (!nextBatch) break;
      sendInviteForBatchFileRef.current(nextBatch.id, 0);
    }
  }, []);

  const failOutboundBatch = useCallback(
    (batchId: string, fileIndex: number, errorMsg: string, errorLang?: 'en') => {
      const timer = queueTimersRef.current.get(batchId);
      if (timer !== undefined) {
        window.clearTimeout(timer);
        queueTimersRef.current.delete(batchId);
      }
      batchFilesRef.current.delete(batchId);

      const batchCard = cardsRef.current.find(
        (c): c is OutboundBatchCard => c.kind === 'outbound' && c.id === batchId
      );
      if (batchCard) {
        for (const f of batchCard.files) {
          if (f.sessionId) cleanupSessionTransport(f.sessionId);
          if (f.pipeId) cleanupSessionTransport(f.pipeId);
        }
      }

      applyCards((prev) =>
        prev.map((card) => {
          if (card.kind !== 'outbound' || card.id !== batchId) return card;
          const nextFiles = card.files.map((f, idx) => {
            if (idx === fileIndex) {
              return {
                ...f,
                status: 'error' as const,
                speedBps: 0,
                etaSecs: 0,
                error: errorMsg,
                errorLang,
              };
            }
            if (f.status === 'queued') {
              return {
                ...f,
                status: 'error' as const,
                speedBps: 0,
                etaSecs: 0,
                error: t('directDrop.canceledAfterError'),
                errorLang: undefined,
              };
            }
            return f;
          });
          return {
            ...card,
            status: reconcileOutboundBatchStatus(nextFiles),
            error: errorMsg,
            errorLang,
            files: nextFiles,
          };
        })
      );
      announceAssertive(t('directDrop.announceFailed', { error: errorMsg }));
      pumpOutboundQueue();
    },
    [announceAssertive, applyCards, cleanupSessionTransport, pumpOutboundQueue, t]
  );

  const completeOutboundFile = useCallback(
    (
      batchId: string,
      fileIndex: number,
      sessionId: string,
      pipeId: string,
      fileSize: number,
      speedBps: number,
      via: 'p2p' | 'pipe'
    ) => {
      cleanupSessionTransport(sessionId);
      if (pipeId) cleanupSessionTransport(pipeId);

      let hasNext = false;
      let totalFiles = 0;
      let filename = '';

      applyCards((prev) =>
        prev.map((card) => {
          if (card.kind !== 'outbound' || card.id !== batchId) return card;
          totalFiles = card.files.length;
          const nextFiles = card.files.map((f, idx) => {
            if (idx !== fileIndex) return f;
            filename = f.filename;
            return {
              ...f,
              status: 'done' as const,
              transferred: fileSize,
              speedBps: speedBps > 0 ? speedBps : f.speedBps,
              etaSecs: 0,
            };
          });
          hasNext = fileIndex + 1 < nextFiles.length && nextFiles[fileIndex + 1].status === 'queued';
          return {
            ...card,
            status: reconcileOutboundBatchStatus(nextFiles),
            currentIndex: hasNext ? fileIndex + 1 : nextFiles.length,
            files: nextFiles,
          };
        })
      );

      if (hasNext) {
        const timer = window.setTimeout(() => {
          queueTimersRef.current.delete(batchId);
          const stillExists = cardsRef.current.some(
            (c) => c.kind === 'outbound' && c.id === batchId && c.status === 'active'
          );
          if (stillExists) {
            sendInviteForBatchFileRef.current(batchId, fileIndex + 1);
          }
        }, QUEUE_ADVANCE_DELAY_MS);
        queueTimersRef.current.set(batchId, timer);
        return;
      }

      batchFilesRef.current.delete(batchId);
      const displayFilename = filename || t('directDrop.defaultFile');
      const toastMsg =
        via === 'pipe'
          ? totalFiles > 1
            ? t('directDrop.sentFilesRelay', { count: totalFiles })
            : t('directDrop.sentFileRelay', { filename: displayFilename })
          : totalFiles > 1
            ? t('directDrop.sentFilesP2p', { count: totalFiles })
            : t('directDrop.sentFileP2p', { filename: displayFilename });
      showToast(toastMsg, 'success');
      announcePolite(toastMsg);
      pumpOutboundQueue();
    },
    [announcePolite, applyCards, cleanupSessionTransport, pumpOutboundQueue, showToast, t]
  );

  const sendInviteForBatchFile = useCallback(
    (batchId: string, fileIndex: number) => {
      const files = batchFilesRef.current.get(batchId);
      const file = files?.[fileIndex];
      const batch = cardsRef.current.find(
        (c): c is OutboundBatchCard => c.kind === 'outbound' && c.id === batchId
      );
      if (!files || !file || !batch) {
        return;
      }

      const sessionId = makeOpaqueId('dd');
      getOrCreateTransport(sessionId);

      applyCards((prev) =>
        prev.map((card) => {
          if (card.kind !== 'outbound' || card.id !== batchId) return card;
          const nextFiles = card.files.map((f, idx) =>
            idx === fileIndex
              ? {
                  ...f,
                  sessionId,
                  pipeId: '',
                  status: 'negotiating' as const,
                  transferred: 0,
                  speedBps: 0,
                  etaSecs: 0,
                  error: undefined,
                }
              : f
          );
          return {
            ...card,
            status: 'active' as const,
            currentIndex: fileIndex,
            files: nextFiles,
          };
        })
      );

      const sent = sendDirectSignal(batch.peerId, {
        kind: 'invite',
        sessionId,
        name: file.name,
        size: file.size,
        mime: file.type || 'application/octet-stream',
        batchId: files.length > 1 ? batchId : undefined,
        batchIndex: files.length > 1 ? fileIndex + 1 : undefined,
        batchTotal: files.length > 1 ? files.length : undefined,
      });

      if (!sent) {
        const wsMsg = t('directDrop.wsDisconnected');
        showToast(wsMsg, 'error');
        failOutboundBatch(batchId, fileIndex, wsMsg);
        return;
      }
      const tr = getOrCreateTransport(sessionId);
      if (tr.inviteTimer !== null) {
        window.clearTimeout(tr.inviteTimer);
        tr.inviteTimer = null;
      }
      const timeoutMs =
        Number.isFinite(inviteTimeoutMs) && inviteTimeoutMs > 0
          ? inviteTimeoutMs
          : INVITE_ACCEPT_TIMEOUT_MS;
      tr.inviteTimer = window.setTimeout(() => {
        tr.inviteTimer = null;
        const match = findOutboundFileBySessionId(cardsRef.current, sessionId);
        if (!match || match.file.status !== 'negotiating') return;
        failOutboundBatch(
          match.batch.id,
          match.fileIndex,
          t('directDrop.inviteTimeout', { peerName: match.batch.peerName })
        );
      }, timeoutMs);
    },
    [applyCards, failOutboundBatch, getOrCreateTransport, inviteTimeoutMs, sendDirectSignal, showToast, t]
  );

  useEffect(() => {
    sendInviteForBatchFileRef.current = sendInviteForBatchFile;
  }, [sendInviteForBatchFile]);

  const startPipeFallbackSender = useCallback(
    async (batchId: string, fileIndex: number, sessionId: string, peerId: string, file: File) => {
      const tr = getOrCreateTransport(sessionId);
      if (tr.fallbackTriggered) return;
      tr.fallbackTriggered = true;

      if (tr.fallbackTimer !== null) {
        window.clearTimeout(tr.fallbackTimer);
        tr.fallbackTimer = null;
      }
      try {
        tr.dc?.close();
      } catch {
        // ignore
      }
      tr.dc = null;
      try {
        tr.pc?.close();
      } catch {
        // ignore
      }
      tr.pc = null;

      const files = batchFilesRef.current.get(batchId);
      const hasBatch = Boolean(files && files.length > 1);
      const startedAt = performance.now();
      tr.lastUiTick = 0;
      tr.serverProgressSeen = false;

      applyCards((prev) =>
        prev.map((card) => {
          if (card.kind !== 'outbound' || card.id !== batchId) return card;
          const nextFiles = card.files.map((f, idx) =>
            idx === fileIndex
              ? { ...f, status: 'pipe' as const, transferred: 0, speedBps: 0, etaSecs: 0 }
              : f
          );
          return { ...card, status: 'active' as const, files: nextFiles };
        })
      );

      const ac = new AbortController();
      tr.abortController = ac;
      let assignedPipeId = '';

      try {
        await withTransferGuard(async () => {
          const offerRes = await fetch(serverUrl('/api/direct-pipe/offer'), {
            method: 'POST',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              targetId: peerId,
              filename: file.name,
              size: file.size,
              contentType: file.type || 'application/octet-stream',
              senderName: myDeviceName,
              batchId: hasBatch ? batchId : undefined,
              batchIndex: hasBatch ? fileIndex + 1 : undefined,
              batchTotal: hasBatch && files ? files.length : undefined,
            }),
            signal: ac.signal,
          });
          if (!offerRes.ok) {
            throw new LocalizedDirectDropError(
              t('directDrop.relayOfferFailed', { status: offerRes.status })
            );
          }
          const offerData = (await offerRes.json()) as { offer?: DirectPipeOffer };
          const pipeId = offerData.offer?.pipeId;
          if (!pipeId) {
            throw new LocalizedDirectDropError(t('directDrop.missingRelayPipeId'));
          }
          if (ac.signal.aborted) {
            void fetch(
              serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/decline?reason=canceled`),
              {
                method: 'POST',
                headers: getAuthHeaders(),
              }
            ).catch(() => {});
            return;
          }
          assignedPipeId = pipeId;
          pipeToSessionRef.current.set(pipeId, sessionId);

          applyCards((prev) =>
            prev.map((card) => {
              if (card.kind !== 'outbound' || card.id !== batchId) return card;
              const nextFiles = card.files.map((f, idx) =>
                idx === fileIndex ? { ...f, pipeId } : f
              );
              return { ...card, files: nextFiles };
            })
          );

          await new Promise<void>((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            tr.xhr = xhr;
            xhr.open('POST', serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/upload`), true);
            const headers = getAuthHeaders({
              'Content-Type': file.type || 'application/octet-stream',
            });
            for (const [k, v] of Object.entries(headers)) {
              xhr.setRequestHeader(k, v);
            }
            xhr.upload.onprogress = (ev) => {
              if (tr.serverProgressSeen) return;
              const now = performance.now();
              if (now - tr.lastUiTick < PROGRESS_THROTTLE_MS && ev.loaded < file.size) {
                return;
              }
              tr.lastUiTick = now;
              const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
              const transferred = Math.min(file.size, ev.loaded);
              const speedBps = ev.loaded / elapsedSec;
              const etaSecs = calcEtaSecs(file.size, transferred, speedBps);
              applyCards((prev) =>
                prev.map((card) => {
                  if (card.kind !== 'outbound' || card.id !== batchId) return card;
                  const nextFiles = card.files.map((f, idx) =>
                    idx === fileIndex ? { ...f, transferred, speedBps, etaSecs } : f
                  );
                  return { ...card, files: nextFiles };
                })
              );
            };
            xhr.onload = () => {
              tr.xhr = null;
              if (xhr.status >= 200 && xhr.status < 300) {
                resolve();
              } else {
                reject(
                  new LocalizedDirectDropError(
                    t('directDrop.relayStreamFailed', { status: xhr.status })
                  )
                );
              }
            };
            xhr.onerror = () => {
              tr.xhr = null;
              reject(new LocalizedDirectDropError(t('directDrop.relayNetworkError')));
            };
            xhr.onabort = () => {
              tr.xhr = null;
              reject(new Error('aborted'));
            };
            xhr.send(file);
          });
        });

        const totalSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
        const speedBps = file.size / totalSec;
        completeOutboundFile(batchId, fileIndex, sessionId, assignedPipeId, file.size, speedBps, 'pipe');
      } catch (err) {
        if (ac.signal.aborted || (err instanceof Error && err.message === 'aborted')) return;
        const isLocalized = err instanceof LocalizedDirectDropError;
        const hasRawMessage = !isLocalized && err instanceof Error && err.message.trim().length > 0;
        const msg = isLocalized
          ? err.message
          : hasRawMessage
            ? err.message
            : t('directDrop.transferFailed');
        const errorLang = hasRawMessage ? getDeferredEnglishLang(locale) : undefined;
        failOutboundBatch(batchId, fileIndex, msg, errorLang);
      }
    },
    [applyCards, completeOutboundFile, failOutboundBatch, getOrCreateTransport, locale, myDeviceName, t]
  );

  const streamFileOverDataChannel = useCallback(
    async (
      batchId: string,
      fileIndex: number,
      sessionId: string,
      pc: RTCPeerConnection,
      dc: RTCDataChannel,
      file: File
    ) => {
      const tr = getOrCreateTransport(sessionId);
      const sctpMax = pc.sctp?.maxMessageSize ?? DEFAULT_CHUNK_BYTES;
      const chunkBytes = sctpMax >= MAX_CHUNK_BYTES ? MAX_CHUNK_BYTES : DEFAULT_CHUNK_BYTES;
      const startedAt = performance.now();
      tr.lastUiTick = 0;

      dc.bufferedAmountLowThreshold = LOW_WATER_BYTES;
      dc.send(
        JSON.stringify({
          kind: 'meta',
          name: file.name,
          size: file.size,
          mime: file.type || 'application/octet-stream',
        })
      );

      let offset = 0;
      while (offset < file.size) {
        const slabEnd = Math.min(file.size, offset + READ_SLAB_BYTES);
        const slab = new Uint8Array(await file.slice(offset, slabEnd).arrayBuffer());
        for (let pos = 0; pos < slab.byteLength; pos += chunkBytes) {
          if (dc.readyState !== 'open') {
            throw new LocalizedDirectDropError(t('directDrop.p2pChannelClosed'));
          }
          if (dc.bufferedAmount > HIGH_WATER_BYTES) {
            await new Promise<void>((resolve) => {
              const onLow = () => {
                dc.removeEventListener('bufferedamountlow', onLow);
                resolve();
              };
              dc.addEventListener('bufferedamountlow', onLow);
            });
          }
          const sliceEnd = Math.min(slab.byteLength, pos + chunkBytes);
          dc.send(slab.subarray(pos, sliceEnd));
          offset += sliceEnd - pos;

          const now = performance.now();
          if (now - tr.lastUiTick >= PROGRESS_THROTTLE_MS || offset >= file.size) {
            tr.lastUiTick = now;
            const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
            const curOffset = offset;
            const speedBps = curOffset / elapsedSec;
            const etaSecs = calcEtaSecs(file.size, curOffset, speedBps);
            applyCards((prev) =>
              prev.map((card) => {
                if (card.kind !== 'outbound' || card.id !== batchId) return card;
                const nextFiles = card.files.map((f, idx) =>
                  idx === fileIndex ? { ...f, transferred: curOffset, speedBps, etaSecs } : f
                );
                return { ...card, files: nextFiles };
              })
            );
          }
        }
      }

      dc.send(JSON.stringify({ kind: 'eof' }));
      const totalSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
      completeOutboundFile(batchId, fileIndex, sessionId, '', file.size, file.size / totalSec, 'p2p');
    },
    [applyCards, completeOutboundFile, getOrCreateTransport, t]
  );

  const beginSenderWebRTC = useCallback(
    async (batchId: string, fileIndex: number, sessionId: string, peerId: string, file: File) => {
      if (typeof RTCPeerConnection === 'undefined') {
        void startPipeFallbackSender(batchId, fileIndex, sessionId, peerId, file);
        return;
      }
      const tr = getOrCreateTransport(sessionId);
      tr.fallbackTriggered = false;
      const pc = new RTCPeerConnection({ iceServers: [] });
      tr.pc = pc;
      const dc = pc.createDataChannel('airbridge-direct', { ordered: true });
      dc.binaryType = 'arraybuffer';
      tr.dc = dc;

      tr.fallbackTimer = window.setTimeout(() => {
        if (dc.readyState !== 'open') {
          void startPipeFallbackSender(batchId, fileIndex, sessionId, peerId, file);
        }
      }, RTC_CONNECT_TIMEOUT_MS);

      pc.onicecandidate = (ev) => {
        if (ev.candidate) {
          sendDirectSignal(peerId, {
            kind: 'ice',
            sessionId,
            candidate: ev.candidate.toJSON(),
          });
        }
      };
      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'failed') {
          void startPipeFallbackSender(batchId, fileIndex, sessionId, peerId, file);
        }
      };
      dc.onopen = () => {
        if (tr.fallbackTimer !== null) {
          window.clearTimeout(tr.fallbackTimer);
          tr.fallbackTimer = null;
        }
        applyCards((prev) =>
          prev.map((card) => {
            if (card.kind !== 'outbound' || card.id !== batchId) return card;
            const nextFiles = card.files.map((f, idx) =>
              idx === fileIndex
                ? { ...f, status: 'p2p' as const, transferred: 0, speedBps: 0, etaSecs: 0 }
                : f
            );
            return { ...card, status: 'active' as const, files: nextFiles };
          })
        );
        void withTransferGuard(() =>
          streamFileOverDataChannel(batchId, fileIndex, sessionId, pc, dc, file)
        ).catch(() => {
          void startPipeFallbackSender(batchId, fileIndex, sessionId, peerId, file);
        });
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      sendDirectSignal(peerId, {
        kind: 'rtc_offer',
        sessionId,
        sdp: offer,
      });
    },
    [
      applyCards,
      getOrCreateTransport,
      sendDirectSignal,
      startPipeFallbackSender,
      streamFileOverDataChannel,
    ]
  );

  const attachReceiverChannel = useCallback(
    (sessionId: string, dc: RTCDataChannel) => {
      const tr = getOrCreateTransport(sessionId);
      dc.binaryType = 'arraybuffer';
      tr.dc = dc;
      tr.recvChunks = [];
      tr.recvBytes = 0;
      tr.lastUiTick = 0;

      dc.onopen = () => {
        tr.recvStart = performance.now();
        applyCards((prev) =>
          prev.map((card) => {
            if (card.kind !== 'incoming') return card;
            let changed = false;
            const nextFiles = card.files.map((file) => {
              if (file.sessionId !== sessionId) return file;
              changed = true;
              return {
                ...file,
                status: 'p2p' as const,
                transferred: 0,
                speedBps: 0,
                etaSecs: 0,
              };
            });
            return changed ? { ...card, files: nextFiles } : card;
          })
        );
      };

      dc.onmessage = (ev) => {
        if (typeof ev.data === 'string') {
          try {
            const msg = JSON.parse(ev.data) as {
              kind?: string;
              name?: string;
              size?: number;
              mime?: string;
            };
            if (msg.kind === 'meta') {
              tr.recvStart = performance.now();
              tr.recvMeta = {
                name: msg.name || 'download.bin',
                size: msg.size || 0,
                mime: msg.mime || 'application/octet-stream',
              };
              applyCards((prev) =>
                prev.map((card) => {
                  if (card.kind !== 'incoming') return card;
                  let changed = false;
                  const nextFiles = card.files.map((file) => {
                    if (file.sessionId !== sessionId) return file;
                    changed = true;
                    return {
                      ...file,
                      filename: tr.recvMeta.name,
                      size: tr.recvMeta.size,
                      mime: tr.recvMeta.mime,
                      transferred: 0,
                      speedBps: 0,
                      etaSecs: 0,
                    };
                  });
                  return changed ? { ...card, files: nextFiles } : card;
                })
              );
            } else if (msg.kind === 'eof') {
              const totalSec = Math.max(0.001, (performance.now() - tr.recvStart) / 1000);
              const blob = new Blob(tr.recvChunks, { type: tr.recvMeta.mime });
              const objectUrl = URL.createObjectURL(blob);
              const finalName = tr.recvMeta.name;
              const finalSize = tr.recvMeta.size || blob.size;
              const speedBps = finalSize / totalSec;

              const match = findIncomingFileBySessionId(cardsRef.current, sessionId);
              const fileId = match?.file.id || sessionId;
              revokeFileBlobUrl(fileId);
              blobUrlsRef.current.set(fileId, objectUrl);

              triggerAnchorDownload(objectUrl, finalName);

              applyCards((prev) =>
                prev.map((card) => {
                  if (card.kind !== 'incoming') return card;
                  let changed = false;
                  const nextFiles = card.files.map((file) => {
                    if (file.sessionId !== sessionId) return file;
                    changed = true;
                    return {
                      ...file,
                      status: 'done' as const,
                      size: finalSize,
                      transferred: finalSize,
                      speedBps,
                      etaSecs: 0,
                      downloadUrl: objectUrl,
                      isBlobUrl: true,
                      progressSeen: true,
                      needsManualSave: false,
                    };
                  });
                  return changed ? { ...card, files: nextFiles } : card;
                })
              );
              const receivedMsg = t('directDrop.receivedFileP2p', { filename: finalName });
              showToast(receivedMsg, 'success');
              announcePolite(receivedMsg);
              cleanupSessionTransport(sessionId);
            }
          } catch {
            // ignore malformed control frames
          }
          return;
        }
        if (ev.data instanceof ArrayBuffer) {
          tr.recvChunks.push(ev.data);
          tr.recvBytes += ev.data.byteLength;
          const now = performance.now();
          if (now - tr.lastUiTick >= PROGRESS_THROTTLE_MS) {
            tr.lastUiTick = now;
            const total = tr.recvBytes;
            const elapsedSec = Math.max(0.001, (now - tr.recvStart) / 1000);
            const speedBps = total / elapsedSec;
            const etaSecs = calcEtaSecs(tr.recvMeta.size, total, speedBps);
            applyCards((prev) =>
              prev.map((card) => {
                if (card.kind !== 'incoming') return card;
                let changed = false;
                const nextFiles = card.files.map((file) => {
                  if (file.sessionId !== sessionId) return file;
                  changed = true;
                  return {
                    ...file,
                    transferred: total,
                    speedBps,
                    etaSecs,
                  };
                });
                return changed ? { ...card, files: nextFiles } : card;
              })
            );
          }
        }
      };
    },
    [
      announcePolite,
      applyCards,
      cleanupSessionTransport,
      getOrCreateTransport,
      revokeFileBlobUrl,
      showToast,
      t,
    ]
  );

  // Enqueue new outbound batch without overwriting any active transfers
  useEffect(() => {
    if (!pendingSend || pendingSend.nonce === lastHandledNonceRef.current) {
      return;
    }
    lastHandledNonceRef.current = pendingSend.nonce;
    const files = pendingSend.files.filter(Boolean);
    if (files.length === 0) {
      onClearPendingSend();
      return;
    }
    const batchId = makeOpaqueId('batch');
    const peerId = pendingSend.peerId;
    const peerName = pendingSend.peerName;
    batchFilesRef.current.set(batchId, files);

    window.queueMicrotask(() => {
      const batchCard = createOutboundBatchCard({
        batchId,
        peerId,
        peerName,
        files,
      });
      applyCards((prev) => [...prev, batchCard]);
      setIsCollapsed(false);
      pumpOutboundQueue();
      onClearPendingSend();
    });
  }, [applyCards, onClearPendingSend, pendingSend, pumpOutboundQueue]);

  // Route all incoming WebSocket direct events strictly by sessionId, pipeId, or targetId
  useEffect(() => {
    const onDirectEvent = (e: Event) => {
      const data = (e as CustomEvent<Record<string, unknown>>).detail;
      if (!data || typeof data !== 'object') return;
      const type = String(data.type || '');

      if (type === 'direct_signal_error') {
        const targetId = String(data.targetId || '');
        const affected: Array<{ batchId: string; fileIndex: number }> = [];
        for (const card of cardsRef.current) {
          if (card.kind !== 'outbound') continue;
          if (targetId && card.peerId !== targetId) continue;
          const idx = card.files.findIndex((f) => f.status === 'negotiating');
          if (idx !== -1) {
            affected.push({ batchId: card.id, fileIndex: idx });
          }
        }
        for (const item of affected) {
          failOutboundBatch(item.batchId, item.fileIndex, t('directDrop.peerOffline'));
        }
        return;
      }

      if (type === 'direct_pipe_progress') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId) return;
        const transferred = Number(data.transferred) || 0;
        const total = Number(data.total) || 0;
        const speedBps = Number(data.speedBps) || 0;
        const etaSecs = Number(data.etaSecs) || calcEtaSecs(total, transferred, speedBps);

        const mappedSessionId = pipeToSessionRef.current.get(pipeId);
        if (mappedSessionId) {
          const tr = transportsRef.current.get(mappedSessionId);
          if (tr) tr.serverProgressSeen = true;
        }
        clearDownloadStallTimer(pipeId);

        applyCards((prev) =>
          prev.map((card) => {
            if (card.kind === 'outbound') {
              let changed = false;
              const nextFiles = card.files.map((f) => {
                if (f.pipeId !== pipeId) return f;
                changed = true;
                return {
                  ...f,
                  status: f.status === 'done' ? ('done' as const) : ('pipe' as const),
                  size: total > 0 ? total : f.size,
                  transferred,
                  speedBps,
                  etaSecs,
                };
              });
              return changed ? { ...card, files: nextFiles } : card;
            }
            let changed = false;
            const nextFiles = card.files.map((f) => {
              if (f.pipeId !== pipeId) return f;
              changed = true;
              return {
                ...f,
                status: f.status === 'done' ? ('done' as const) : ('pipe' as const),
                size: total > 0 ? total : f.size,
                transferred,
                speedBps,
                etaSecs,
                progressSeen: true,
                needsManualSave: false,
              };
            });
            return changed ? { ...card, files: nextFiles } : card;
          })
        );
        return;
      }

      if (type === 'direct_pipe_done') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId) return;
        const transferred = Number(data.transferred) || 0;
        const total = Number(data.total) || 0;
        const speedBps = Number(data.speedBps) || 0;
        clearDownloadStallTimer(pipeId);

        let completedIncomingName = '';
        applyCards((prev) =>
          prev.map((card) => {
            if (card.kind === 'outbound') {
              let changed = false;
              const nextFiles = card.files.map((f) => {
                if (f.pipeId !== pipeId) return f;
                changed = true;
                return {
                  ...f,
                  size: total > 0 ? total : f.size,
                  transferred: total > 0 ? total : transferred,
                  speedBps: speedBps > 0 ? speedBps : f.speedBps,
                  etaSecs: 0,
                };
              });
              return changed ? { ...card, files: nextFiles } : card;
            }
            let changed = false;
            const nextFiles = card.files.map((f) => {
              if (f.pipeId !== pipeId) return f;
              changed = true;
              completedIncomingName = f.filename;
              return {
                ...f,
                status: 'done' as const,
                size: total > 0 ? total : f.size,
                transferred: total > 0 ? total : transferred,
                speedBps: speedBps > 0 ? speedBps : f.speedBps,
                etaSecs: 0,
                progressSeen: true,
                needsManualSave: false,
              };
            });
            return changed ? { ...card, files: nextFiles } : card;
          })
        );
        if (completedIncomingName) {
          announcePolite(t('directDrop.announceSaved', { filename: completedIncomingName }));
        }
        return;
      }

      if (type === 'direct_pipe_error') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId) return;
        const rawError = typeof data.error === 'string' ? data.error.trim() : '';
        const errMsg = rawError || t('directDrop.transferInterrupted');
        const errorLang = rawError ? getDeferredEnglishLang(locale) : undefined;
        clearDownloadStallTimer(pipeId);

        const outboundMatch = findOutboundFileByPipeId(cardsRef.current, pipeId);
        if (
          outboundMatch &&
          outboundMatch.file.status !== 'done' &&
          outboundMatch.file.status !== 'error'
        ) {
          failOutboundBatch(outboundMatch.batch.id, outboundMatch.fileIndex, errMsg, errorLang);
        }

        const incomingMatch = findIncomingFileByPipeId(cardsRef.current, pipeId);
        if (
          incomingMatch &&
          incomingMatch.file.status !== 'done' &&
          incomingMatch.file.status !== 'error'
        ) {
          cleanupSessionTransport(pipeId);
          applyCards((prev) =>
            prev.map((card) => {
              if (card.kind !== 'incoming' || card.id !== incomingMatch.group.id) return card;
              const nextFiles = card.files.map((f) =>
                f.pipeId === pipeId
                  ? {
                      ...f,
                      status: 'error' as const,
                      speedBps: 0,
                      etaSecs: 0,
                      needsManualSave: false,
                      error: errMsg,
                      errorLang,
                    }
                  : f
              );
              return { ...card, files: nextFiles };
            })
          );
          announceAssertive(
            t('directDrop.announceDownloadFailed', {
              filename: incomingMatch.file.filename,
              error: errMsg,
            })
          );
        }
        return;
      }

      if (type === 'direct_pipe_offer') {
        const offer = data.offer as DirectPipeOffer | undefined;
        const downloadToken = typeof data.downloadToken === 'string' ? data.downloadToken : undefined;
        if (!offer?.pipeId) return;

        const downloadUrl = serverUrl(buildPipeDownloadPath(offer.pipeId, downloadToken));
        const batchMatches = Boolean(offer.batchId && acceptedBatchIdsRef.current.has(offer.batchId));
        const trusted = isAutoAcceptPeer(offer.senderId);
        const autoStart = batchMatches || trusted;

        const res = upsertIncomingPipeOffer(cardsRef.current, {
          offer,
          downloadToken,
          downloadUrl,
          autoStart,
          trusted,
        });
        cardsRef.current = res.cards;
        setCards(res.cards);
        setIsCollapsed(false);

        if (res.matchedExistingSessionId) {
          cleanupSessionTransport(res.matchedExistingSessionId);
        }

        const senderName = offer.senderName || t('directDrop.lanDevice');
        if (res.shouldAutoDownload) {
          triggerAnchorDownload(downloadUrl, offer.filename);
          armDownloadStallTimer(offer.pipeId);
          if (trusted && !res.matchedExistingSessionId) {
            showToast(
              t('directDrop.autoAcceptingToast', {
                filename: offer.filename,
                peerName: senderName,
              }),
              'info'
            );
          } else {
            showToast(t('directDrop.downloadingToDevice', { filename: offer.filename }), 'info');
          }
          announcePolite(
            t('directDrop.announceDownloadingFrom', {
              filename: offer.filename,
              peerName: senderName,
            })
          );
        } else {
          announcePolite(
            t('directDrop.announceIncoming', {
              filename: offer.filename,
              peerName: senderName,
            })
          );
        }
        return;
      }

      if (type === 'direct_pipe_declined') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId) return;
        const cancelMsg =
          data.reason === 'canceled' || data.reason === 'sender_canceled'
            ? t('directDrop.transferInterrupted')
            : t('directDrop.receiverDeclined');
        clearDownloadStallTimer(pipeId);
        const outboundMatch = findOutboundFileByPipeId(cardsRef.current, pipeId);
        if (
          outboundMatch &&
          outboundMatch.file.status !== 'done' &&
          outboundMatch.file.status !== 'error'
        ) {
          failOutboundBatch(outboundMatch.batch.id, outboundMatch.fileIndex, cancelMsg);
        }
        const incomingMatch = findIncomingFileByPipeId(cardsRef.current, pipeId);
        if (
          incomingMatch &&
          incomingMatch.file.status !== 'done' &&
          incomingMatch.file.status !== 'error'
        ) {
          cleanupSessionTransport(pipeId);
          applyCards((prev) =>
            prev.map((card) => {
              if (card.kind !== 'incoming' || card.id !== incomingMatch.group.id) return card;
              const nextFiles = card.files.map((f) =>
                f.pipeId === pipeId
                  ? {
                      ...f,
                      status: 'error' as const,
                      speedBps: 0,
                      etaSecs: 0,
                      needsManualSave: false,
                      error: cancelMsg,
                      errorLang: undefined,
                    }
                  : f
              );
              return { ...card, files: nextFiles };
            })
          );
          announceAssertive(
            t('directDrop.announceDownloadFailed', {
              filename: incomingMatch.file.filename,
              error: cancelMsg,
            })
          );
        }
        return;
      }

      if (type !== 'direct_signal') return;
      const fromId = String(data.fromId || '');
      const fromName = String(data.fromName || t('directDrop.lanDevice'));
      const sig = data.signal as Record<string, unknown> | undefined;
      if (!sig || !fromId) return;
      const kind = String(sig.kind || '');
      const sessionId = String(sig.sessionId || '');
      if (!sessionId) return;

      if (kind === 'invite') {
        const batchId = typeof sig.batchId === 'string' ? sig.batchId : '';
        const batchIndex = Number(sig.batchIndex) || 0;
        const batchTotal = Number(sig.batchTotal) || 0;
        const filename = String(sig.name || 'transfer.bin');
        const size = Number(sig.size) || 0;
        const mime = String(sig.mime || 'application/octet-stream');
        const trusted = isAutoAcceptPeer(fromId);
        const batchMatches = Boolean(batchId && acceptedBatchIdsRef.current.has(batchId));
        const autoAccept = trusted || batchMatches;

        const res = upsertIncomingInvite(cardsRef.current, {
          sessionId,
          peerId: fromId,
          peerName: fromName,
          filename,
          size,
          mime,
          batchId,
          batchIndex,
          batchTotal,
          autoAccept,
          trusted,
        });
        cardsRef.current = res.cards;
        setCards(res.cards);
        setIsCollapsed(false);

        if (autoAccept) {
          sendDirectSignal(fromId, {
            kind: 'accept',
            sessionId,
            mobile: isMobileBrowser(),
          });
          if (trusted) {
            showToast(t('directDrop.autoAcceptingToast', { filename, peerName: fromName }), 'info');
          }
          announcePolite(t('directDrop.announceAccepting', { filename, peerName: fromName }));
        } else {
          announcePolite(t('directDrop.announceIncoming', { filename, peerName: fromName }));
        }
        return;
      }

      if (kind === 'decline' || kind === 'cancel') {
        const reasonMsg =
          kind === 'decline'
            ? t('directDrop.peerDeclined', { peerName: fromName })
            : t('directDrop.transferInterrupted');
        const outboundMatch = findOutboundFileBySessionId(cardsRef.current, sessionId);
        if (
          outboundMatch &&
          outboundMatch.file.status !== 'done' &&
          outboundMatch.file.status !== 'error'
        ) {
          failOutboundBatch(outboundMatch.batch.id, outboundMatch.fileIndex, reasonMsg);
        }
        const incomingMatch = findIncomingFileBySessionId(cardsRef.current, sessionId);
        if (
          incomingMatch &&
          incomingMatch.file.status !== 'done' &&
          incomingMatch.file.status !== 'error'
        ) {
          cleanupSessionTransport(sessionId);
          applyCards((prev) =>
            prev.map((card) => {
              if (card.kind !== 'incoming' || card.id !== incomingMatch.group.id) return card;
              const nextFiles = card.files.map((f) =>
                f.sessionId === sessionId
                  ? {
                      ...f,
                      status: 'error' as const,
                      speedBps: 0,
                      etaSecs: 0,
                      needsManualSave: false,
                      error: reasonMsg,
                      errorLang: undefined,
                    }
                  : f
              );
              return { ...card, files: nextFiles };
            })
          );
          announceAssertive(
            t('directDrop.announceDownloadFailed', {
              filename: incomingMatch.file.filename,
              error: reasonMsg,
            })
          );
        }
        return;
      }

      if (kind === 'accept') {
        const outboundMatch = findOutboundFileBySessionId(cardsRef.current, sessionId);
        if (!outboundMatch) return;
        const tr = transportsRef.current.get(sessionId);
        if (tr && tr.inviteTimer !== null) {
          window.clearTimeout(tr.inviteTimer);
          tr.inviteTimer = null;
        }
        const files = batchFilesRef.current.get(outboundMatch.batch.id);
        const file = files?.[outboundMatch.fileIndex];
        if (!file) return;
        const receiverIsMobile = Boolean(sig.mobile);
        if (receiverIsMobile || file.size >= PIPE_DIRECT_MIN_BYTES) {
          void startPipeFallbackSender(
            outboundMatch.batch.id,
            outboundMatch.fileIndex,
            sessionId,
            fromId,
            file
          );
        } else {
          void beginSenderWebRTC(
            outboundMatch.batch.id,
            outboundMatch.fileIndex,
            sessionId,
            fromId,
            file
          );
        }
        return;
      }

      if (kind === 'rtc_offer') {
        const incomingMatch = findIncomingFileBySessionId(cardsRef.current, sessionId);
        if (!incomingMatch) return;
        const sdp = sig.sdp as RTCSessionDescriptionInit | undefined;
        if (!sdp || typeof RTCPeerConnection === 'undefined') return;

        const tr = getOrCreateTransport(sessionId);
        if (tr.pc) {
          try {
            tr.pc.close();
          } catch {
            // ignore
          }
        }
        const pc = new RTCPeerConnection({ iceServers: [] });
        tr.pc = pc;
        pc.onicecandidate = (ev) => {
          if (ev.candidate) {
            sendDirectSignal(fromId, {
              kind: 'ice',
              sessionId,
              candidate: ev.candidate.toJSON(),
            });
          }
        };
        pc.ondatachannel = (ev) => attachReceiverChannel(sessionId, ev.channel);
        void pc
          .setRemoteDescription(sdp)
          .then(() => pc.createAnswer())
          .then(async (ans) => {
            await pc.setLocalDescription(ans);
            sendDirectSignal(fromId, { kind: 'rtc_answer', sessionId, sdp: ans });
          });
        return;
      }

      if (kind === 'rtc_answer') {
        const sdp = sig.sdp as RTCSessionDescriptionInit | undefined;
        const tr = transportsRef.current.get(sessionId);
        if (sdp && tr?.pc) {
          void tr.pc.setRemoteDescription(sdp);
        }
        return;
      }

      if (kind === 'ice') {
        const cand = sig.candidate as RTCIceCandidateInit | undefined;
        const tr = transportsRef.current.get(sessionId);
        if (cand && tr?.pc) {
          void tr.pc.addIceCandidate(cand).catch(() => {});
        }
      }
    };

    window.addEventListener('airbridge_direct_event', onDirectEvent);
    return () => window.removeEventListener('airbridge_direct_event', onDirectEvent);
  }, [
    announceAssertive,
    announcePolite,
    applyCards,
    armDownloadStallTimer,
    attachReceiverChannel,
    beginSenderWebRTC,
    cleanupSessionTransport,
    clearDownloadStallTimer,
    failOutboundBatch,
    getOrCreateTransport,
    locale,
    sendDirectSignal,
    showToast,
    startPipeFallbackSender,
    t,
  ]);

  // Clean up every transport, timer, and retained Blob object URL on unmount
  useEffect(() => {
    const transports = transportsRef.current;
    const queueTimers = queueTimersRef.current;
    const batchFiles = batchFilesRef.current;
    const blobUrls = blobUrlsRef.current;

    return () => {
      for (const timer of queueTimers.values()) {
        window.clearTimeout(timer);
      }
      queueTimers.clear();
      for (const key of Array.from(transports.keys())) {
        cleanupSessionTransport(key);
      }
      batchFiles.clear();
      for (const url of blobUrls.values()) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
      blobUrls.clear();
    };
  }, [cleanupSessionTransport]);

  const handleAcceptIncomingGroup = useCallback(
    (groupId: string, nativeAnchorPipeId?: string) => {
      const group = cardsRef.current.find(
        (c): c is IncomingGroupCard => c.kind === 'incoming' && c.id === groupId
      );
      if (!group) return;

      const alwaysAccept = Boolean(alwaysAcceptByGroup[groupId]);
      if (alwaysAccept && group.peerId) {
        setAutoAcceptPeer(group.peerId, group.peerName, true);
        showToast(t('directDrop.alwaysAcceptingToast', { peerName: group.peerName }), 'success');
      }
      if (group.batchId) {
        acceptedBatchIdsRef.current.add(group.batchId);
      }

      const pendingFiles = group.files.filter((f) => f.status === 'incoming');

      applyCards((prev) =>
        prev.map((card) => {
          if (card.kind !== 'incoming' || card.id !== groupId) return card;
          const nextFiles = card.files.map((file) => {
            if (file.status !== 'incoming') return file;
            if (file.pipeOffer) {
              return {
                ...file,
                status: 'pipe' as const,
                transferred: 0,
                speedBps: 0,
                etaSecs: 0,
                autoTriggered: true,
                progressSeen: false,
                needsManualSave: false,
                savedByUser: file.pipeId === nativeAnchorPipeId ? true : file.savedByUser,
              };
            }
            return {
              ...file,
              status: 'negotiating' as const,
            };
          });
          return {
            ...card,
            autoAccepted: card.autoAccepted || alwaysAccept,
            files: nextFiles,
          };
        })
      );

      for (const file of pendingFiles) {
        if (file.pipeOffer && file.downloadUrl) {
          // If the user clicked the native <a> Accept & Save link for this pipeId,
          // the browser already starts the download from the anchor click gesture.
          if (file.pipeId !== nativeAnchorPipeId) {
            triggerAnchorDownload(file.downloadUrl, file.filename);
          }
          armDownloadStallTimer(file.pipeId);
        } else if (file.sessionId) {
          sendDirectSignal(group.peerId, {
            kind: 'accept',
            sessionId: file.sessionId,
            mobile: isMobileBrowser(),
          });
        }
      }
    },
    [alwaysAcceptByGroup, applyCards, armDownloadStallTimer, sendDirectSignal, showToast, t]
  );

  const handleDeclineIncomingGroup = useCallback(
    (groupId: string) => {
      const group = cardsRef.current.find(
        (c): c is IncomingGroupCard => c.kind === 'incoming' && c.id === groupId
      );
      if (!group) return;

      for (const file of group.files) {
        if (file.pipeOffer && (file.status === 'incoming' || file.status === 'pipe')) {
          void fetch(
            serverUrl(`/api/direct-pipe/${encodeURIComponent(file.pipeOffer.pipeId)}/decline`),
            {
              method: 'POST',
              headers: getAuthHeaders(),
            }
          ).catch(() => {});
        } else if (file.status === 'incoming' && group.peerId && file.sessionId) {
          sendDirectSignal(group.peerId, { kind: 'decline', sessionId: file.sessionId });
        }
      }

      cleanupCardResources(group);
      applyCards((prev) => prev.filter((c) => c.id !== groupId));
      setAlwaysAcceptByGroup((prev) => {
        if (!(groupId in prev)) return prev;
        const next = { ...prev };
        delete next[groupId];
        return next;
      });
    },
    [applyCards, cleanupCardResources, sendDirectSignal]
  );

  const handleRemoveCard = useCallback(
    (cardId: string) => {
      const card = cardsRef.current.find((c) => c.id === cardId);
      if (!card) return;

      if (card.kind === 'outbound') {
        for (const file of card.files) {
          if (file.status === 'negotiating' || file.status === 'p2p' || file.status === 'pipe') {
            if (file.pipeId) {
              void fetch(
                serverUrl(`/api/direct-pipe/${encodeURIComponent(file.pipeId)}/decline?reason=canceled`),
                {
                  method: 'POST',
                  headers: getAuthHeaders(),
                }
              ).catch(() => {});
            } else if (card.peerId && file.sessionId) {
              sendDirectSignal(card.peerId, { kind: 'cancel', sessionId: file.sessionId });
            }
          }
        }
      } else {
        for (const file of card.files) {
          if (
            file.status === 'incoming' ||
            file.status === 'negotiating' ||
            file.status === 'p2p' ||
            file.status === 'pipe'
          ) {
            if (file.pipeOffer) {
              void fetch(
                serverUrl(
                  `/api/direct-pipe/${encodeURIComponent(file.pipeOffer.pipeId)}/decline?reason=canceled`
                ),
                {
                  method: 'POST',
                  headers: getAuthHeaders(),
                }
              ).catch(() => {});
            } else if (card.peerId && file.sessionId) {
              sendDirectSignal(card.peerId, { kind: 'cancel', sessionId: file.sessionId });
            }
          }
        }
      }

      cleanupCardResources(card);
      applyCards((prev) => prev.filter((c) => c.id !== cardId));
      if (card.kind === 'outbound') {
        pumpOutboundQueue();
      }
    },
    [applyCards, cleanupCardResources, pumpOutboundQueue, sendDirectSignal]
  );

  const handleManualSaveClick = useCallback(
    (groupId: string, fileId: string, pipeId: string) => {
      if (pipeId) {
        clearDownloadStallTimer(pipeId);
      }
      applyCards((prev) =>
        prev.map((card) => {
          if (card.kind !== 'incoming' || card.id !== groupId) return card;
          const nextFiles = card.files.map((file) =>
            file.id === fileId
              ? {
                  ...file,
                  savedByUser: true,
                  needsManualSave: false,
                  status: file.status === 'incoming' && file.pipeOffer ? ('pipe' as const) : file.status,
                }
              : file
          );
          return { ...card, files: nextFiles };
        })
      );
    },
    [applyCards, clearDownloadStallTimer]
  );

  const handleDisableTrust = useCallback(
    (groupId: string, peerId: string, peerName: string) => {
      if (!peerId) return;
      setAutoAcceptPeer(peerId, peerName, false);
      applyCards((prev) =>
        prev.map((card) =>
          card.kind === 'incoming' && (card.id === groupId || card.peerId === peerId)
            ? { ...card, autoAccepted: false }
            : card
        )
      );
      showToast(t('directDrop.autoAcceptOffToast', { peerName }), 'info');
    },
    [applyCards, showToast, t]
  );

  const handleClearCompleted = useCallback(() => {
    const removable = cardsRef.current.filter((card) => {
      if (card.kind === 'outbound') {
        return computeOutboundBatchSummary(card).canDismiss;
      }
      return computeIncomingGroupSummary(card).allTerminal;
    });
    if (removable.length === 0) return;
    const removableIds = new Set(removable.map((c) => c.id));
    for (const card of removable) {
      cleanupCardResources(card);
    }
    applyCards((prev) => prev.filter((c) => !removableIds.has(c.id)));
  }, [applyCards, cleanupCardResources]);

  const trayStats = useMemo(() => {
    let activeCount = 0;
    let pendingCount = 0;
    let clearableCount = 0;
    for (const card of cards) {
      if (card.kind === 'outbound') {
        const s = computeOutboundBatchSummary(card);
        if (s.canDismiss) {
          clearableCount += 1;
        } else {
          activeCount += 1;
        }
      } else {
        const s = computeIncomingGroupSummary(card);
        if (s.hasPendingInvite) pendingCount += 1;
        if (s.activeCount > 0) {
          activeCount += 1;
        }
        if (s.allTerminal) clearableCount += 1;
      }
    }
    const retainedBlobBytes = computeTotalRetainedBlobBytes(cards);
    return { activeCount, pendingCount, clearableCount, retainedBlobBytes };
  }, [cards]);

  if (cards.length === 0) return null;

  const showBlobMemoryWarning = trayStats.retainedBlobBytes >= RETAINED_BLOB_WARN_BYTES;
  const headerParts: string[] = [];
  if (trayStats.pendingCount > 0) {
    headerParts.push(t('directDrop.trayIncomingCount', { count: trayStats.pendingCount }));
  }
  if (trayStats.activeCount > 0) {
    headerParts.push(t('directDrop.trayActiveCount', { count: trayStats.activeCount }));
  }
  const trayTitle = t('directDrop.trayTitle');
  const headline =
    headerParts.length > 0 ? `${trayTitle} · ${headerParts.join(' · ')}` : `${trayTitle} (${cards.length})`;

  return (
    <aside
      aria-label={trayTitle}
      data-testid="direct-drop-tray"
      className="fixed top-[calc(4.75rem+env(safe-area-inset-top))] inset-x-3 md:top-auto md:inset-x-auto md:bottom-4 md:start-4 md:w-[20rem] lg:w-[25.5rem] max-w-md md:max-w-[calc(100vw-2rem)] mx-auto md:mx-0 z-40 pointer-events-auto"
    >
      <div
        className="rounded-2xl shadow-2xl overflow-hidden backdrop-blur-xl transition-colors"
        style={{
          background: 'var(--surface)',
          border: '1px solid var(--border-hover)',
        }}
      >
        {/* Tray Header */}
        <div
          className="px-3.5 py-2.5 flex items-center justify-between gap-2"
          style={{
            background: 'var(--surface-alt)',
            borderBottom: isCollapsed ? 'none' : '1px solid var(--border)',
          }}
        >
          <button
            type="button"
            aria-expanded={!isCollapsed}
            aria-controls={trayPanelId}
            onClick={() => setIsCollapsed((prev) => !prev)}
            className="flex items-center justify-between gap-2 min-w-0 flex-1 text-start rounded-lg min-h-[32px]"
          >
            <span className="flex items-center gap-2 min-w-0 flex-1">
              <Zap className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span
                id={trayHeaderId}
                className="font-display text-xs font-bold truncate"
                style={{ color: 'var(--text-primary)' }}
              >
                {headline}
              </span>
            </span>
            <span
              className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
              style={{ color: 'var(--text-secondary)' }}
              aria-hidden="true"
            >
              {isCollapsed ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </span>
          </button>

          {trayStats.clearableCount > 0 && (
            <button
              type="button"
              onClick={handleClearCompleted}
              className="text-[11px] font-semibold px-2.5 min-h-[30px] rounded-lg border shrink-0"
              style={{
                background: 'var(--surface)',
                borderColor: 'var(--border)',
                color: 'var(--text-secondary)',
              }}
            >
              {t('directDrop.clearDone')}
            </button>
          )}
        </div>

        {!isCollapsed && (
          <div
            id={trayPanelId}
            role="region"
            aria-labelledby={trayHeaderId}
            tabIndex={0}
            className="max-h-[min(40vh,22rem)] md:max-h-[min(60vh,28rem)] overflow-y-auto p-3 space-y-2.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            {showBlobMemoryWarning && (
              <div
                data-testid="direct-drop-blob-memory-warning"
                className="rounded-xl px-3 py-2 text-[11px] flex items-start gap-2 border"
                style={{
                  background: 'rgba(245, 158, 11, 0.12)',
                  borderColor: 'var(--status-warning-bar)',
                  color: 'var(--status-warning-text)',
                }}
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {t('directDrop.blobMemoryWarning', {
                    size: formatBytes(trayStats.retainedBlobBytes),
                  })}
                </span>
              </div>
            )}

            {cards.map((card) =>
              card.kind === 'outbound' ? (
                <OutboundBatchCardView
                  key={card.id}
                  card={card}
                  t={t}
                  closeLabel={t('common.close')}
                  onRemove={() => handleRemoveCard(card.id)}
                />
              ) : (
                <IncomingGroupCardView
                  key={card.id}
                  card={card}
                  t={t}
                  closeLabel={t('common.close')}
                  alwaysAcceptChecked={Boolean(alwaysAcceptByGroup[card.id])}
                  onAlwaysAcceptChange={(checked) =>
                    setAlwaysAcceptByGroup((prev) => ({ ...prev, [card.id]: checked }))
                  }
                  onAccept={(nativeAnchorPipeId) =>
                    handleAcceptIncomingGroup(card.id, nativeAnchorPipeId)
                  }
                  onDecline={() => handleDeclineIncomingGroup(card.id)}
                  onRemove={() => handleRemoveCard(card.id)}
                  onManualSave={(fileId, pipeId) => handleManualSaveClick(card.id, fileId, pipeId)}
                  onDisableTrust={() => handleDisableTrust(card.id, card.peerId, card.peerName)}
                />
              )
            )}
          </div>
        )}
      </div>
    </aside>
  );
};

type TranslateFn = ReturnType<typeof useTranslation>['t'];

interface OutboundBatchCardViewProps {
  card: OutboundBatchCard;
  t: TranslateFn;
  closeLabel: string;
  onRemove: () => void;
}

const OutboundBatchCardView: React.FC<OutboundBatchCardViewProps> = ({
  card,
  t,
  closeLabel,
  onRemove,
}) => {
  const summary = computeOutboundBatchSummary(card);
  const remainingBytes = Math.max(0, summary.totalBytes - summary.transferredBytes);
  const speedText = formatSpeed(summary.aggregateSpeedBps);
  const etaText = summary.isTerminal ? '' : formatEta(summary.etaSecs, t);
  const metaText = !summary.isTerminal
    ? [
        speedText,
        etaText,
        remainingBytes > 0 ? t('directDrop.bytesLeft', { size: formatBytes(remainingBytes) }) : '',
      ]
        .filter(Boolean)
        .join(' · ') || t('directDrop.startingStream')
    : [speedText, etaText].filter(Boolean).join(' · ');
  const isMultiFile = summary.totalFiles > 1;
  const activeFile = card.files.find(
    (f) => f.status === 'p2p' || f.status === 'pipe' || f.status === 'negotiating'
  );

  const statusLabel =
    card.status === 'queued'
      ? t('transferTray.queued')
      : summary.isComplete
        ? t('directDrop.modeComplete')
        : summary.isTerminal && summary.failedFiles > 0
          ? t('directDrop.modeFailed')
          : activeFile?.status === 'p2p'
            ? t('directDrop.modeDirectLanP2p')
            : activeFile?.status === 'pipe'
              ? t('directDrop.modeLiveRelayNative')
              : t('directDrop.modeConnecting');

  return (
    <article
      data-testid={`direct-drop-card-${card.id}`}
      data-card-kind="outbound"
      data-card-status={card.status}
      className="rounded-xl p-3 border space-y-2"
      style={{
        background: 'var(--surface-alt)',
        borderColor: 'var(--border)',
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="w-7 h-7 rounded-lg inline-flex items-center justify-center shrink-0"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            {card.status === 'queued' ? (
              <Clock className="w-3.5 h-3.5" aria-hidden="true" />
            ) : summary.isComplete ? (
              <CheckCircle2 className="w-3.5 h-3.5" style={{ color: 'var(--status-success-text)' }} aria-hidden="true" />
            ) : (
              <ArrowUpFromLine className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </span>
          <div className="min-w-0">
            <h4 className="text-xs font-bold truncate" style={{ color: 'var(--text-primary)' }}>
              {t('directDrop.sendingTo', { peerName: card.peerName })}
            </h4>
            <LiveStatusRegion
              politeness="polite"
              className="text-[11px] font-mono tabular-nums"
              style={{ color: 'var(--text-secondary)' }}
              data-testid="direct-drop-status"
            >
              {statusLabel}
              {isMultiFile
                ? ` · ${t('directDrop.filesProgress', {
                    completed: summary.completedFiles,
                    total: summary.totalFiles,
                  })}`
                : ''}
            </LiveStatusRegion>
          </div>
        </div>
        <button
          type="button"
          onClick={onRemove}
          aria-label={closeLabel}
          className="w-7 h-7 rounded-lg inline-flex items-center justify-center shrink-0"
          style={{ background: 'var(--surface)', color: 'var(--text-secondary)' }}
        >
          <X className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </div>

      {/* Aggregate progress */}
      <div>
        <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
          <span style={{ color: 'var(--text-secondary)' }}>
            {summary.isComplete
              ? `${formatBytes(summary.totalBytes)} · 100%`
              : `${formatBytes(summary.transferredBytes)} / ${formatBytes(summary.totalBytes)} · ${summary.percent}%`}
          </span>
          {metaText && (
            <span style={{ color: 'var(--text-tertiary)' }}>
              {metaText}
            </span>
          )}
        </div>
        {card.status !== 'error' && (
          <ProgressBar
            value={summary.isComplete ? 100 : summary.percent}
            label={t('directDrop.progressLabel', {
              filename: isMultiFile
                ? t('directDrop.filesCount', { count: summary.totalFiles })
                : card.files[0]?.filename || t('directDrop.defaultFile'),
            })}
            valueText={summary.isComplete ? t('directDrop.progressComplete') : `${summary.percent}%`}
            trackClassName="w-full h-1.5 rounded-full mt-1.5 overflow-hidden"
            trackStyle={{ background: 'var(--border)' }}
            fillClassName="h-full rounded-full transition-all duration-150"
            fillStyle={{ background: summary.isComplete ? 'var(--success)' : 'var(--accent)' }}
            data-testid="direct-drop-progress"
          />
        )}
      </div>

      {/* Per-file status rows */}
      <ul className="space-y-1">
        {card.files.map((file) => {
          const filePct =
            file.status === 'done'
              ? 100
              : file.size > 0
                ? Math.min(100, Math.round((file.transferred / file.size) * 100))
                : 0;
          const fileStatusText =
            file.status === 'done'
              ? t('common.done')
              : file.status === 'error'
                ? t('directDrop.modeFailed')
                : file.status === 'queued'
                  ? t('transferTray.queued')
                  : file.status === 'negotiating'
                    ? t('directDrop.waiting')
                    : `${filePct}%`;
          return (
            <li
              key={file.id}
              data-testid={`outbound-file-row-${file.id}`}
              className="rounded-lg px-2.5 py-1.5 text-[11px] flex items-center justify-between gap-2 border"
              style={{
                background: 'var(--surface)',
                borderColor: 'var(--border)',
              }}
            >
              <div className="min-w-0 flex-1">
                <p className="font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                  {file.filename}
                </p>
                <p
                  lang={file.error ? file.errorLang : undefined}
                  className="font-mono text-[10px] tabular-nums"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  {formatBytes(file.size)}
                  {file.error ? ` · ${file.error}` : ''}
                </p>
              </div>
              <span
                className="font-mono text-[10px] font-semibold shrink-0"
                style={{
                  color:
                    file.status === 'done'
                      ? 'var(--status-success-text)'
                      : file.status === 'error'
                        ? 'var(--status-danger-text)'
                        : file.status === 'queued'
                          ? 'var(--text-tertiary)'
                          : 'var(--accent)',
                }}
              >
                {fileStatusText}
              </span>
            </li>
          );
        })}
      </ul>

      <LiveStatusRegion
        politeness="assertive"
        active={Boolean(card.error)}
        lang={card.errorLang}
        className="text-[11px]"
        style={{ color: 'var(--danger)' }}
        data-testid="direct-drop-error"
      >
        {card.error}
      </LiveStatusRegion>

      <div className="flex justify-end">
        <button
          type="button"
          onClick={onRemove}
          className="apple-press w-full min-h-[34px] rounded-lg text-xs font-semibold border"
          style={{
            background: 'var(--surface)',
            borderColor: 'var(--border)',
            color: 'var(--text-primary)',
          }}
        >
          {summary.canDismiss ? t('common.dismiss') : t('common.cancel')}
        </button>
      </div>
    </article>
  );
};

interface IncomingGroupCardViewProps {
  card: IncomingGroupCard;
  t: TranslateFn;
  closeLabel: string;
  alwaysAcceptChecked: boolean;
  onAlwaysAcceptChange: (checked: boolean) => void;
  onAccept: (nativeAnchorPipeId?: string) => void;
  onDecline: () => void;
  onRemove: () => void;
  onManualSave: (fileId: string, pipeId: string) => void;
  onDisableTrust: () => void;
}

const IncomingGroupCardView: React.FC<IncomingGroupCardViewProps> = ({
  card,
  t,
  closeLabel,
  alwaysAcceptChecked,
  onAlwaysAcceptChange,
  onAccept,
  onDecline,
  onRemove,
  onManualSave,
  onDisableTrust,
}) => {
  const summary = computeIncomingGroupSummary(card);
  const remainingBytes = Math.max(0, summary.totalBytes - summary.transferredBytes);
  const speedText = formatSpeed(summary.aggregateSpeedBps);
  const etaText = summary.allTerminal ? '' : formatEta(summary.etaSecs, t);
  const metaText = !summary.allTerminal
    ? [
        speedText,
        etaText,
        remainingBytes > 0 ? t('directDrop.bytesLeft', { size: formatBytes(remainingBytes) }) : '',
      ]
        .filter(Boolean)
        .join(' · ') || t('directDrop.startingStream')
    : [speedText, etaText].filter(Boolean).join(' · ');
  const isMultiFile = summary.expectedTotal > 1;
  const hasPipeOffer = card.files.some((f) => Boolean(f.pipeOffer));
  const singlePendingPipe =
    summary.hasPendingInvite && card.files.length === 1 && card.files[0].pipeOffer && card.files[0].downloadUrl
      ? card.files[0]
      : null;
  const firstErrorFile = card.files.find((f) => f.error);

  const subtitle = summary.hasPendingInvite
    ? `${hasPipeOffer ? t('directDrop.modeLiveRelayNoDisk') : t('directDrop.modeDirectDropNoDisk')}${
        isMultiFile
          ? ` · ${t('directDrop.filesProgress', {
              completed: card.files.length,
              total: summary.expectedTotal,
            })}`
          : ''
      }`
    : summary.allTerminal && summary.failedFiles === 0
      ? `${t('directDrop.modeComplete')}${
          isMultiFile
            ? ` · ${t('directDrop.filesProgress', {
                completed: summary.completedFiles,
                total: summary.expectedTotal,
              })}`
            : ''
        }`
      : summary.allTerminal && summary.failedFiles > 0
        ? `${t('directDrop.modeFailed')}${
            isMultiFile
              ? ` · ${t('directDrop.savedProgress', {
                  completed: summary.completedFiles,
                  total: summary.expectedTotal,
                })}`
              : ''
          }`
        : `${t('directDrop.receiving')}${
            isMultiFile
              ? ` · ${t('directDrop.filesProgress', {
                  completed: summary.completedFiles,
                  total: summary.expectedTotal,
                })}`
              : ''
          }`;

  return (
    <article
      data-testid={`direct-drop-card-${card.id}`}
      data-card-kind="incoming"
      data-peer-id={card.peerId}
      className="rounded-xl p-3 border space-y-2"
      style={{
        background: 'var(--surface-alt)',
        borderColor: summary.hasManualSavePrompt ? 'var(--status-warning-bar)' : 'var(--border)',
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="w-7 h-7 rounded-lg inline-flex items-center justify-center shrink-0"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            {summary.allTerminal && summary.failedFiles === 0 ? (
              <CheckCircle2 className="w-3.5 h-3.5" style={{ color: 'var(--status-success-text)' }} aria-hidden="true" />
            ) : (
              <ArrowDownToLine className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </span>
          <div className="min-w-0">
            <h4 className="text-xs font-bold truncate" style={{ color: 'var(--text-primary)' }}>
              {summary.hasPendingInvite
                ? t('directDrop.wantsToSend', { peerName: card.peerName })
                : t('directDrop.receivingFrom', { peerName: card.peerName })}
            </h4>
            <LiveStatusRegion
              politeness="polite"
              className="text-[11px] font-mono tabular-nums"
              style={{ color: 'var(--text-secondary)' }}
              data-testid="direct-drop-status"
            >
              {subtitle}
            </LiveStatusRegion>
          </div>
        </div>
        <button
          type="button"
          onClick={summary.hasPendingInvite ? onDecline : onRemove}
          aria-label={closeLabel}
          className="w-7 h-7 rounded-lg inline-flex items-center justify-center shrink-0"
          style={{ background: 'var(--surface)', color: 'var(--text-secondary)' }}
        >
          <X className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </div>

      {/* Aggregate progress when receiving or complete */}
      {!summary.hasPendingInvite && (
        <div>
          <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
            <span style={{ color: 'var(--text-secondary)' }}>
              {summary.allTerminal && summary.failedFiles === 0
                ? `${formatBytes(summary.totalBytes)} · 100%`
                : `${formatBytes(summary.transferredBytes)} / ${formatBytes(summary.totalBytes)} · ${summary.percent}%`}
            </span>
            {metaText && (
              <span style={{ color: 'var(--text-tertiary)' }}>
                {metaText}
              </span>
            )}
          </div>
          {!(summary.allTerminal && summary.failedFiles > 0) && (
            <ProgressBar
              value={summary.allTerminal ? 100 : summary.percent}
              label={t('directDrop.progressLabel', {
                filename: isMultiFile
                  ? t('directDrop.filesCount', { count: summary.expectedTotal })
                  : card.files[0]?.filename || t('directDrop.defaultFile'),
              })}
              valueText={summary.allTerminal ? t('directDrop.progressComplete') : `${summary.percent}%`}
              trackClassName="w-full h-1.5 rounded-full mt-1.5 overflow-hidden"
              trackStyle={{ background: 'var(--border)' }}
              fillClassName="h-full rounded-full transition-all duration-150"
              fillStyle={{ background: summary.allTerminal ? 'var(--success)' : 'var(--accent)' }}
              data-testid="direct-drop-progress"
            />
          )}
        </div>
      )}

      {/* Per-file download cards */}
      <ul className="space-y-1.5">
        {card.files.map((file) => {
          const filePct =
            file.status === 'done'
              ? 100
              : file.size > 0
                ? Math.min(100, Math.round((file.transferred / file.size) * 100))
                : 0;
          const canShowSaveLink = Boolean(
            file.downloadUrl &&
              ((file.pipeOffer && (file.status === 'pipe' || file.status === 'incoming')) ||
                (file.isBlobUrl && file.status === 'done'))
          );
          const isStalledPrompt = Boolean(file.needsManualSave && file.status === 'pipe');

          return (
            <li
              key={file.id}
              data-testid={`incoming-file-row-${file.pipeId || file.sessionId}`}
              className="rounded-lg p-2 border space-y-1.5"
              style={{
                background: 'var(--surface)',
                borderColor: isStalledPrompt ? 'var(--status-warning-bar)' : 'var(--border)',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                    {file.filename}
                  </p>
                  <p className="text-[10px] font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
                    {formatBytes(file.size)}
                    {file.status === 'pipe' || file.status === 'p2p'
                      ? ` · ${filePct}%`
                      : file.status === 'done'
                        ? ` · ${t('directDrop.ready')}`
                        : file.status === 'negotiating'
                          ? ` · ${t('directDrop.modeConnecting')}`
                          : ''}
                  </p>
                </div>

                {canShowSaveLink && file.downloadUrl && (
                  <a
                    href={file.downloadUrl}
                    download={file.filename}
                    data-testid={`direct-drop-save-${file.pipeId || file.sessionId}`}
                    onClick={() => onManualSave(file.id, file.pipeId)}
                    className="apple-press inline-flex items-center gap-1 px-2.5 min-h-[30px] rounded-lg text-[11px] font-semibold shrink-0 border"
                    style={
                      isStalledPrompt
                        ? {
                            background: 'var(--accent)',
                            borderColor: 'var(--accent)',
                            color: 'var(--accent-on)',
                          }
                        : {
                            background: 'var(--accent-soft)',
                            borderColor: 'var(--accent)',
                            color: 'var(--accent)',
                          }
                    }
                  >
                    <Download className="w-3 h-3" aria-hidden="true" />
                    {isStalledPrompt ? t('directDrop.clickSave') : t('common.save')}
                  </a>
                )}
              </div>

              {isStalledPrompt && (
                <p
                  data-testid={`direct-drop-stall-hint-${file.pipeId}`}
                  className="text-[10px] leading-snug"
                  style={{ color: 'var(--status-warning-text)' }}
                >
                  {t('directDrop.autoDownloadStallHint')}
                </p>
              )}

              {file.error && card.files.length > 1 && (
                <p
                  lang={file.errorLang}
                  className="text-[10px] leading-snug"
                  style={{ color: 'var(--danger)' }}
                >
                  {file.error}
                </p>
              )}
            </li>
          );
        })}
      </ul>

      <LiveStatusRegion
        politeness="assertive"
        active={Boolean(firstErrorFile?.error)}
        lang={firstErrorFile?.errorLang}
        className="text-xs leading-snug"
        style={{ color: 'var(--danger)' }}
        data-testid="direct-drop-error"
      >
        {firstErrorFile?.error || ''}
      </LiveStatusRegion>

      {summary.hasPendingInvite && card.peerId && (
        <label
          className="flex items-center gap-2 text-xs cursor-pointer select-none"
          style={{ color: 'var(--text-secondary)' }}
        >
          <input
            type="checkbox"
            checked={alwaysAcceptChecked}
            onChange={(e) => onAlwaysAcceptChange(e.target.checked)}
            className="rounded border accent-blue-500"
          />
          <ShieldCheck className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
          <span className="truncate">{t('directDrop.alwaysAcceptFrom', { peerName: card.peerName })}</span>
        </label>
      )}

      {!summary.hasPendingInvite && card.autoAccepted && card.peerId && (
        <button
          type="button"
          onClick={onDisableTrust}
          className="ab-target-min w-full text-center text-[11px] underline underline-offset-2"
          style={{ color: 'var(--text-tertiary)' }}
        >
          {t('directDrop.stopAutoAccepting', { peerName: card.peerName })}
        </button>
      )}

      {summary.hasPendingInvite ? (
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onDecline}
            className="apple-press flex-1 min-h-[34px] rounded-lg text-xs font-semibold border"
            style={{
              background: 'var(--surface)',
              borderColor: 'var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            {t('incomingTransfer.decline')}
          </button>
          {singlePendingPipe && singlePendingPipe.downloadUrl ? (
            <a
              href={singlePendingPipe.downloadUrl}
              download={singlePendingPipe.filename}
              onClick={() => onAccept(singlePendingPipe.pipeId)}
              className="apple-press flex-1 min-h-[34px] rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5"
              style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
            >
              <Check className="w-3.5 h-3.5" aria-hidden="true" />
              {t('directDrop.acceptAndSave')}
            </a>
          ) : (
            <button
              type="button"
              onClick={() => onAccept()}
              className="apple-press flex-1 min-h-[34px] rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5"
              style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
            >
              <Check className="w-3.5 h-3.5" aria-hidden="true" />
              {t('common.accept')}
            </button>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={onRemove}
          className="apple-press w-full min-h-[34px] rounded-lg text-xs font-semibold border"
          style={{
            background: 'var(--surface)',
            borderColor: 'var(--border)',
            color: 'var(--text-primary)',
          }}
        >
          {summary.allTerminal ? t('common.dismiss') : t('common.cancel')}
        </button>
      )}
    </article>
  );
};
