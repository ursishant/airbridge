import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, Check, ShieldCheck, X, Zap } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ProgressBar } from './ProgressBar';
import { useTranslation } from '../i18n';
import { getAuthHeaders } from '../utils/device';
import { serverUrl } from '../utils/serverUrl';
import { isAbortError } from '../utils/abortError';
import {
  attachReceiverChannelHandlers,
  attachReceiverIceDisconnectHandler,
  createReceiverSessionLifecycle,
  shouldTriggerPipeFallback,
  streamFileOverDataChannelCore,
  type ReceiverSessionLifecycle,
} from '../utils/directDropTransport';
import { withTransferGuard } from '../utils/transferGuard';
import {
  isAutoAcceptPeer,
  setAutoAcceptPeer,
} from '../utils/directPrefs';

export interface DirectPipeOffer {
  pipeId: string;
  senderId: string;
  senderName: string;
  targetId: string;
  filename: string;
  size: number;
  contentType: string;
  expiresAt: number;
  batchId?: string;
  batchIndex?: number;
  batchTotal?: number;
}

type DirectRole = 'idle' | 'sending' | 'incoming' | 'receiving';
type DirectMode = 'negotiating' | 'p2p' | 'pipe' | 'done' | 'error';

interface SendQueueState {
  peerId: string;
  peerName: string;
  files: File[];
  index: number;
  batchId: string;
}

interface DirectState {
  role: DirectRole;
  mode: DirectMode;
  sessionId: string;
  peerId: string;
  peerName: string;
  filename: string;
  size: number;
  mime: string;
  transferred: number;
  speedBps: number;
  etaSecs: number;
  batchId: string;
  batchIndex: number;
  batchTotal: number;
  autoAccepted: boolean;
  error?: string;
  pipeOffer?: DirectPipeOffer;
  downloadToken?: string;
}

const INITIAL_STATE: DirectState = {
  role: 'idle',
  mode: 'negotiating',
  sessionId: '',
  peerId: '',
  peerName: '',
  filename: '',
  size: 0,
  mime: 'application/octet-stream',
  transferred: 0,
  speedBps: 0,
  etaSecs: 0,
  batchId: '',
  batchIndex: 0,
  batchTotal: 0,
  autoAccepted: false,
};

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

function formatEta(secs: number): string {
  if (!Number.isFinite(secs) || secs <= 0.3) return '';
  if (secs < 60) return `${Math.ceil(secs)}s left`;
  const mins = Math.floor(secs / 60);
  const rem = Math.ceil(secs % 60);
  return rem > 0 ? `${mins}m ${rem}s left` : `${mins}m left`;
}

function calcEta(total: number, transferred: number, speedBps: number): number {
  if (speedBps <= 0 || total <= transferred) return 0;
  return (total - transferred) / speedBps;
}

function makeOpaqueId(prefix: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now()}_${hex}`;
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download.bin';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function startNativePipeDownload(offer: DirectPipeOffer, downloadToken?: string): void {
  const qs = downloadToken ? `?tok=${encodeURIComponent(downloadToken)}` : '';
  const a = document.createElement('a');
  a.href = serverUrl(`/api/direct-pipe/${encodeURIComponent(offer.pipeId)}/download${qs}`);
  a.download = offer.filename;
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
  showToast: (msg: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
}

export const DirectDropManager: React.FC<DirectDropManagerProps> = ({
  myDeviceName,
  inviteTimeoutMs = INVITE_ACCEPT_TIMEOUT_MS,
  sendDirectSignal,
  pendingSend,
  onClearPendingSend,
  showToast,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const [state, setState] = useState<DirectState>(INITIAL_STATE);
  const [alwaysAcceptChecked, setAlwaysAcceptChecked] = useState(false);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const sendFileRef = useRef<File | null>(null);
  const queueRef = useRef<SendQueueState | null>(null);
  const activeSessionRef = useRef<string>('');
  const activePipeIdRef = useRef<string>('');
  const activePeerRef = useRef<string>('');
  const serverProgressSeenRef = useRef<boolean>(false);
  const acceptedBatchIdRef = useRef<string>('');
  const roleRef = useRef<DirectRole>('idle');
  const recvChunksRef = useRef<ArrayBuffer[]>([]);
  const recvBytesRef = useRef<number>(0);
  const recvStartRef = useRef<number>(0);
  const lastUiTickRef = useRef<number>(0);
  const recvMetaRef = useRef<{ name: string; size: number; mime: string }>({
    name: 'download.bin',
    size: 0,
    mime: 'application/octet-stream',
  });
  const inviteTimerRef = useRef<number | null>(null);
  const fallbackTimerRef = useRef<number | null>(null);
  const queueTimerRef = useRef<number | null>(null);
  const fallbackTriggeredRef = useRef<boolean>(false);
  const pipeXhrRef = useRef<XMLHttpRequest | null>(null);
  const pipeAbortRef = useRef<AbortController | null>(null);
  const transferAbortRef = useRef<AbortController | null>(null);
  const lastHandledNonceRef = useRef<number>(0);

  const startTransferAbortController = useCallback(() => {
    transferAbortRef.current?.abort();
    const ac = new AbortController();
    transferAbortRef.current = ac;
    return ac;
  }, []);

  const cleanupTransport = useCallback(() => {
    if (inviteTimerRef.current !== null) {
      window.clearTimeout(inviteTimerRef.current);
      inviteTimerRef.current = null;
    }
    if (fallbackTimerRef.current !== null) {
      window.clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    if (queueTimerRef.current !== null) {
      window.clearTimeout(queueTimerRef.current);
      queueTimerRef.current = null;
    }
    try {
      dcRef.current?.close();
    } catch {
      // ignore close errors
    }
    dcRef.current = null;
    try {
      pcRef.current?.close();
    } catch {
      // ignore close errors
    }
    pcRef.current = null;
    if (pipeXhrRef.current) {
      try {
        pipeXhrRef.current.abort();
      } catch {
        // ignore abort errors
      }
      pipeXhrRef.current = null;
    }
    if (pipeAbortRef.current) {
      pipeAbortRef.current.abort();
      pipeAbortRef.current = null;
    }
    recvChunksRef.current = [];
    recvBytesRef.current = 0;
    serverProgressSeenRef.current = false;
  }, []);

  const resetAll = useCallback(() => {
    transferAbortRef.current?.abort();
    transferAbortRef.current = null;
    cleanupTransport();
    sendFileRef.current = null;
    queueRef.current = null;
    activeSessionRef.current = '';
    activePipeIdRef.current = '';
    activePeerRef.current = '';
    fallbackTriggeredRef.current = false;
    setAlwaysAcceptChecked(false);
    setState(INITIAL_STATE);
  }, [cleanupTransport]);

  const sendInviteForQueueItem = useCallback(
    (q: SendQueueState) => {
      const file = q.files[q.index];
      if (!file) {
        queueRef.current = null;
        return false;
      }
      const sessionId = makeOpaqueId('dd');
      startTransferAbortController();
      sendFileRef.current = file;
      activeSessionRef.current = sessionId;
      activePipeIdRef.current = '';
      activePeerRef.current = q.peerId;
      fallbackTriggeredRef.current = false;
      serverProgressSeenRef.current = false;

      const sent = sendDirectSignal(q.peerId, {
        kind: 'invite',
        sessionId,
        name: file.name,
        size: file.size,
        mime: file.type || 'application/octet-stream',
        batchId: q.files.length > 1 ? q.batchId : undefined,
        batchIndex: q.files.length > 1 ? q.index + 1 : undefined,
        batchTotal: q.files.length > 1 ? q.files.length : undefined,
      });
      if (!sent) {
        showToast('WebSocket disconnected; cannot send direct drop', 'error');
        queueRef.current = null;
        return false;
      }
      if (inviteTimerRef.current !== null) {
        window.clearTimeout(inviteTimerRef.current);
        inviteTimerRef.current = null;
      }
      const timeoutMs =
        Number.isFinite(inviteTimeoutMs) && inviteTimeoutMs > 0
          ? inviteTimeoutMs
          : INVITE_ACCEPT_TIMEOUT_MS;
      inviteTimerRef.current = window.setTimeout(() => {
        inviteTimerRef.current = null;
        if (activeSessionRef.current !== sessionId) return;
        transferAbortRef.current?.abort();
        transferAbortRef.current = null;
        cleanupTransport();
        sendFileRef.current = null;
        queueRef.current = null;
        activeSessionRef.current = '';
        activePeerRef.current = '';
        setState((prev) =>
          prev.role === 'sending' && prev.mode === 'negotiating' && prev.sessionId === sessionId
            ? {
                ...prev,
                mode: 'error',
                error: `${q.peerName} did not respond in time. Make sure they are online and try again.`,
              }
            : prev
        );
      }, timeoutMs);
      setState({
        role: 'sending',
        mode: 'negotiating',
        sessionId,
        peerId: q.peerId,
        peerName: q.peerName,
        filename: file.name,
        size: file.size,
        mime: file.type || 'application/octet-stream',
        transferred: 0,
        speedBps: 0,
        etaSecs: 0,
        batchId: q.files.length > 1 ? q.batchId : '',
        batchIndex: q.files.length > 1 ? q.index + 1 : 0,
        batchTotal: q.files.length > 1 ? q.files.length : 0,
        autoAccepted: false,
      });
      return true;
    },
    [cleanupTransport, inviteTimeoutMs, sendDirectSignal, showToast, startTransferAbortController]
  );

  const advanceSendQueue = useCallback(() => {
    const q = queueRef.current;
    if (!q) return false;
    if (q.index + 1 >= q.files.length) {
      queueRef.current = null;
      return false;
    }
    const nextQueue: SendQueueState = { ...q, index: q.index + 1 };
    queueRef.current = nextQueue;
    queueTimerRef.current = window.setTimeout(() => {
      queueTimerRef.current = null;
      if (queueRef.current === nextQueue) {
        sendInviteForQueueItem(nextQueue);
      }
    }, QUEUE_ADVANCE_DELAY_MS);
    return true;
  }, [sendInviteForQueueItem]);

  const startPipeFallbackSender = useCallback(
    async (peerId: string, peerName: string, file: File, signal?: AbortSignal) => {
      if (!shouldTriggerPipeFallback(signal) || fallbackTriggeredRef.current) return;
      fallbackTriggeredRef.current = true;
      cleanupTransport();
      const q = queueRef.current;
      const hasBatch = Boolean(q && q.files.length > 1);
      const startedAt = performance.now();
      lastUiTickRef.current = 0;
      serverProgressSeenRef.current = false;
      setState((prev) => ({
        ...prev,
        role: 'sending',
        mode: 'pipe',
        peerId,
        peerName,
        filename: file.name,
        size: file.size,
        transferred: 0,
        speedBps: 0,
        etaSecs: 0,
      }));
      const ac = new AbortController();
      pipeAbortRef.current = ac;
      const onTransferAbort = () => {
        ac.abort();
        if (pipeXhrRef.current) {
          try {
            pipeXhrRef.current.abort();
          } catch {
            // ignore abort errors
          }
          pipeXhrRef.current = null;
        }
      };
      signal?.addEventListener('abort', onTransferAbort, { once: true });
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
              batchId: hasBatch ? q!.batchId : undefined,
              batchIndex: hasBatch ? q!.index + 1 : undefined,
              batchTotal: hasBatch ? q!.files.length : undefined,
            }),
            signal: ac.signal,
          });
          if (!offerRes.ok) {
            throw new Error(`Live relay offer failed (${offerRes.status})`);
          }
          const offerData = (await offerRes.json()) as { offer?: DirectPipeOffer };
          const pipeId = offerData.offer?.pipeId;
          if (!pipeId) {
            throw new Error('Missing live relay pipe ID');
          }
          if (signal?.aborted || ac.signal.aborted) {
            void fetch(serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/decline`), {
              method: 'POST',
              headers: getAuthHeaders(),
            }).catch(() => {});
            throw new Error('aborted');
          }
          activePipeIdRef.current = pipeId;

          await new Promise<void>((resolve, reject) => {
            if (signal?.aborted || ac.signal.aborted) {
              reject(new Error('aborted'));
              return;
            }
            const xhr = new XMLHttpRequest();
            pipeXhrRef.current = xhr;
            xhr.open('POST', serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/upload`), true);
            const headers = getAuthHeaders({
              'Content-Type': file.type || 'application/octet-stream',
            });
            for (const [k, v] of Object.entries(headers)) {
              xhr.setRequestHeader(k, v);
            }
            xhr.upload.onprogress = (ev) => {
              if (serverProgressSeenRef.current || signal?.aborted || ac.signal.aborted) return;
              const now = performance.now();
              if (now - lastUiTickRef.current < PROGRESS_THROTTLE_MS && ev.loaded < file.size) {
                return;
              }
              lastUiTickRef.current = now;
              const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
              const transferred = Math.min(file.size, ev.loaded);
              const speedBps = ev.loaded / elapsedSec;
              setState((prev) => ({
                ...prev,
                transferred,
                speedBps,
                etaSecs: calcEta(file.size, transferred, speedBps),
              }));
            };
            xhr.onload = () => {
              pipeXhrRef.current = null;
              if (xhr.status >= 200 && xhr.status < 300) {
                resolve();
              } else {
                reject(new Error(`Live relay stream failed (${xhr.status})`));
              }
            };
            xhr.onerror = () => {
              pipeXhrRef.current = null;
              reject(new Error('Network error during live relay stream'));
            };
            xhr.onabort = () => {
              pipeXhrRef.current = null;
              reject(new Error('aborted'));
            };
            xhr.send(file);
          });
        });

        if (signal?.aborted || ac.signal.aborted) return;
        const totalSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
        const queuedNext = advanceSendQueue();
        setState((prev) => ({
          ...prev,
          mode: 'done',
          transferred: file.size,
          speedBps: prev.speedBps > 0 && serverProgressSeenRef.current ? prev.speedBps : file.size / totalSec,
          etaSecs: 0,
        }));
        if (!queuedNext) {
          showToast(
            hasBatch
              ? `Sent ${q!.files.length} files via live relay`
              : `Sent ${file.name} via live relay (zero host disk write)`,
            'success'
          );
        }
      } catch (err) {
        if (
          signal?.aborted ||
          ac.signal.aborted ||
          isAbortError(err) ||
          (err instanceof Error && err.message === 'aborted')
        ) {
          return;
        }
        const msg = err instanceof Error ? err.message : 'Direct transfer failed';
        queueRef.current = null;
        setState((prev) => ({ ...prev, mode: 'error', error: msg }));
      } finally {
        signal?.removeEventListener('abort', onTransferAbort);
      }
    },
    [advanceSendQueue, cleanupTransport, myDeviceName, showToast]
  );

  const streamFileOverDataChannel = useCallback(
    async (pc: RTCPeerConnection, dc: RTCDataChannel, file: File, signal?: AbortSignal) => {
      const startedAt = performance.now();
      lastUiTickRef.current = 0;

      await streamFileOverDataChannelCore({
        pc,
        dc,
        file,
        signal,
        readSlabBytes: READ_SLAB_BYTES,
        defaultChunkBytes: DEFAULT_CHUNK_BYTES,
        maxChunkBytes: MAX_CHUNK_BYTES,
        highWaterBytes: HIGH_WATER_BYTES,
        lowWaterBytes: LOW_WATER_BYTES,
        onProgress: (curOffset) => {
          if (signal?.aborted) return;
          const now = performance.now();
          if (now - lastUiTickRef.current >= PROGRESS_THROTTLE_MS || curOffset >= file.size) {
            lastUiTickRef.current = now;
            const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
            const speedBps = curOffset / elapsedSec;
            setState((prev) => ({
              ...prev,
              transferred: curOffset,
              speedBps,
              etaSecs: calcEta(file.size, curOffset, speedBps),
            }));
          }
        },
      });

      if (signal?.aborted) return;
      const totalSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
      const q = queueRef.current;
      const queuedNext = advanceSendQueue();
      setState((prev) => ({
        ...prev,
        mode: 'done',
        transferred: file.size,
        speedBps: file.size / totalSec,
        etaSecs: 0,
      }));
      if (!queuedNext) {
        showToast(
          q && q.files.length > 1
            ? `Sent ${q.files.length} files directly over LAN P2P`
            : `Sent ${file.name} directly over LAN P2P`,
          'success'
        );
      }
    },
    [advanceSendQueue, showToast]
  );

  const beginSenderWebRTC = useCallback(
    async (sessionId: string, peerId: string, peerName: string, file: File, signal?: AbortSignal) => {
      if (signal?.aborted) return;
      if (typeof RTCPeerConnection === 'undefined') {
        if (shouldTriggerPipeFallback(signal)) {
          void startPipeFallbackSender(peerId, peerName, file, signal);
        }
        return;
      }
      cleanupTransport();
      fallbackTriggeredRef.current = false;
      const pc = new RTCPeerConnection({ iceServers: [] });
      pcRef.current = pc;
      const dc = pc.createDataChannel('airbridge-direct', { ordered: true });
      dc.binaryType = 'arraybuffer';
      dcRef.current = dc;

      fallbackTimerRef.current = window.setTimeout(() => {
        if (!shouldTriggerPipeFallback(signal)) return;
        if (dc.readyState !== 'open') {
          void startPipeFallbackSender(peerId, peerName, file, signal);
        }
      }, RTC_CONNECT_TIMEOUT_MS);

      pc.onicecandidate = (ev) => {
        if (signal?.aborted) return;
        if (ev.candidate) {
          sendDirectSignal(peerId, {
            kind: 'ice',
            sessionId,
            candidate: ev.candidate.toJSON(),
          });
        }
      };
      pc.oniceconnectionstatechange = () => {
        if (!shouldTriggerPipeFallback(signal)) return;
        if (pc.iceConnectionState === 'failed') {
          void startPipeFallbackSender(peerId, peerName, file, signal);
        }
      };
      dc.onopen = () => {
        if (signal?.aborted) return;
        if (fallbackTimerRef.current !== null) {
          window.clearTimeout(fallbackTimerRef.current);
          fallbackTimerRef.current = null;
        }
        setState((prev) => ({ ...prev, mode: 'p2p', transferred: 0, speedBps: 0, etaSecs: 0 }));
        void withTransferGuard(() => streamFileOverDataChannel(pc, dc, file, signal)).catch((err) => {
          if (!shouldTriggerPipeFallback(signal, err)) return;
          void startPipeFallbackSender(peerId, peerName, file, signal);
        });
      };

      try {
        const offer = await pc.createOffer();
        if (signal?.aborted) return;
        await pc.setLocalDescription(offer);
        if (signal?.aborted) return;
        sendDirectSignal(peerId, {
          kind: 'rtc_offer',
          sessionId,
          sdp: offer,
        });
      } catch (err) {
        if (!shouldTriggerPipeFallback(signal, err)) return;
        void startPipeFallbackSender(peerId, peerName, file, signal);
      }
    },
    [cleanupTransport, sendDirectSignal, startPipeFallbackSender, streamFileOverDataChannel]
  );

  const attachReceiverChannel = useCallback(
    (dc: RTCDataChannel, lifecycle: ReceiverSessionLifecycle, signal?: AbortSignal) => {
      dcRef.current = dc;
      recvChunksRef.current = [];
      recvBytesRef.current = 0;
      lastUiTickRef.current = 0;
      attachReceiverChannelHandlers({
        dc,
        lifecycle,
        signal,
        onOpen: () => {
          recvStartRef.current = performance.now();
          setState((prev) => ({
            ...prev,
            role: 'receiving',
            mode: 'p2p',
            transferred: 0,
            speedBps: 0,
            etaSecs: 0,
          }));
        },
        onMeta: (meta) => {
          recvStartRef.current = performance.now();
          recvMetaRef.current = meta;
          setState((prev) => ({
            ...prev,
            filename: meta.name,
            size: meta.size,
            mime: meta.mime,
            transferred: 0,
            speedBps: 0,
            etaSecs: 0,
          }));
        },
        onChunk: (chunk) => {
          recvChunksRef.current.push(chunk);
          recvBytesRef.current += chunk.byteLength;
          const now = performance.now();
          if (now - lastUiTickRef.current >= PROGRESS_THROTTLE_MS) {
            lastUiTickRef.current = now;
            const total = recvBytesRef.current;
            const elapsedSec = Math.max(0.001, (now - recvStartRef.current) / 1000);
            const speedBps = total / elapsedSec;
            setState((prev) => ({
              ...prev,
              transferred: total,
              speedBps,
              etaSecs: calcEta(recvMetaRef.current.size, total, speedBps),
            }));
          }
        },
        onEof: () => {
          const totalSec = Math.max(0.001, (performance.now() - recvStartRef.current) / 1000);
          const blob = new Blob(recvChunksRef.current, { type: recvMetaRef.current.mime });
          triggerDownload(blob, recvMetaRef.current.name);
          setState((prev) => ({
            ...prev,
            mode: 'done',
            transferred: recvMetaRef.current.size,
            speedBps: recvMetaRef.current.size / totalSec,
            etaSecs: 0,
          }));
          showToast(`Received ${recvMetaRef.current.name} directly over LAN P2P`, 'success');
          cleanupTransport();
        },
      });
    },
    [cleanupTransport, showToast]
  );

  useEffect(() => {
    roleRef.current = state.role;
  }, [state.role]);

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
    const q: SendQueueState = {
      peerId: pendingSend.peerId,
      peerName: pendingSend.peerName,
      files,
      index: 0,
      batchId: makeOpaqueId('batch'),
    };
    queueRef.current = q;
    window.queueMicrotask(() => {
      sendInviteForQueueItem(q);
      onClearPendingSend();
    });
  }, [onClearPendingSend, pendingSend, sendInviteForQueueItem]);

  useEffect(() => {
    const onDirectEvent = (e: Event) => {
      const data = (e as CustomEvent<Record<string, unknown>>).detail;
      if (!data || typeof data !== 'object') return;
      const type = String(data.type || '');

      if (type === 'direct_signal_error') {
        transferAbortRef.current?.abort();
        transferAbortRef.current = null;
        cleanupTransport();
        sendFileRef.current = null;
        queueRef.current = null;
        activeSessionRef.current = '';
        activePeerRef.current = '';
        setState((prev) => (prev.role === 'idle' ? prev : { ...prev, mode: 'error', error: 'Peer is offline' }));
        return;
      }

      if (type === 'direct_pipe_progress') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId || pipeId !== activePipeIdRef.current) return;
        serverProgressSeenRef.current = true;
        const transferred = Number(data.transferred) || 0;
        const total = Number(data.total) || 0;
        const speedBps = Number(data.speedBps) || 0;
        const etaSecs = Number(data.etaSecs) || calcEta(total, transferred, speedBps);
        setState((prev) => ({
          ...prev,
          mode: prev.mode === 'done' ? 'done' : 'pipe',
          size: total > 0 ? total : prev.size,
          transferred,
          speedBps,
          etaSecs,
        }));
        return;
      }

      if (type === 'direct_pipe_done') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId || pipeId !== activePipeIdRef.current) return;
        const transferred = Number(data.transferred) || 0;
        const total = Number(data.total) || 0;
        const speedBps = Number(data.speedBps) || 0;
        setState((prev) => ({
          ...prev,
          mode: 'done',
          size: total > 0 ? total : prev.size,
          transferred: total > 0 ? total : transferred,
          speedBps: speedBps > 0 ? speedBps : prev.speedBps,
          etaSecs: 0,
        }));
        return;
      }

      if (type === 'direct_pipe_error') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId || pipeId !== activePipeIdRef.current) return;
        queueRef.current = null;
        setState((prev) => ({
          ...prev,
          mode: 'error',
          error: String(data.error || 'Transfer interrupted'),
        }));
        return;
      }

      if (type === 'direct_pipe_offer') {
        const offer = data.offer as DirectPipeOffer | undefined;
        const downloadToken = typeof data.downloadToken === 'string' ? data.downloadToken : undefined;
        if (!offer?.pipeId) return;
        activePipeIdRef.current = offer.pipeId;
        const batchMatches = Boolean(offer.batchId && offer.batchId === acceptedBatchIdRef.current);
        const trusted = isAutoAcceptPeer(offer.senderId);
        // Auto-start native download if receiver already accepted this sender's invite, batch, or trusted this peer.
        if (
          (activePeerRef.current === offer.senderId && roleRef.current === 'receiving') ||
          batchMatches ||
          trusted
        ) {
          startTransferAbortController();
          startNativePipeDownload(offer, downloadToken);
          if (trusted && roleRef.current !== 'receiving') {
            showToast(`Auto-accepting ${offer.filename} from ${offer.senderName || 'LAN Device'}`, 'info');
          } else {
            showToast(`Downloading ${offer.filename} straight to device`, 'info');
          }
          setState({
            role: 'receiving',
            mode: 'pipe',
            sessionId: offer.pipeId,
            peerId: offer.senderId,
            peerName: offer.senderName || 'LAN Device',
            filename: offer.filename,
            size: offer.size,
            mime: offer.contentType || 'application/octet-stream',
            transferred: 0,
            speedBps: 0,
            etaSecs: 0,
            batchId: offer.batchId || '',
            batchIndex: offer.batchIndex || 0,
            batchTotal: offer.batchTotal || 0,
            autoAccepted: trusted,
            pipeOffer: offer,
            downloadToken,
          });
          return;
        }
        setAlwaysAcceptChecked(false);
        setState({
          role: 'incoming',
          mode: 'pipe',
          sessionId: offer.pipeId,
          peerId: offer.senderId,
          peerName: offer.senderName || 'LAN Device',
          filename: offer.filename,
          size: offer.size,
          mime: offer.contentType || 'application/octet-stream',
          transferred: 0,
          speedBps: 0,
          etaSecs: 0,
          batchId: offer.batchId || '',
          batchIndex: offer.batchIndex || 0,
          batchTotal: offer.batchTotal || 0,
          autoAccepted: false,
          pipeOffer: offer,
          downloadToken,
        });
        return;
      }

      if (type === 'direct_pipe_declined') {
        const pipeId = String(data.pipeId || '');
        if (pipeId && activePipeIdRef.current && pipeId !== activePipeIdRef.current) return;
        transferAbortRef.current?.abort();
        transferAbortRef.current = null;
        cleanupTransport();
        queueRef.current = null;
        sendFileRef.current = null;
        activePipeIdRef.current = '';
        const defaultReason =
          roleRef.current === 'receiving' || roleRef.current === 'incoming'
            ? 'Sender canceled the transfer'
            : 'Receiver declined the transfer';
        const reason = typeof data.reason === 'string' && data.reason ? data.reason : defaultReason;
        if (roleRef.current === 'incoming') {
          activeSessionRef.current = '';
          activePeerRef.current = '';
          setAlwaysAcceptChecked(false);
          setState(INITIAL_STATE);
          showToast(reason, 'info');
          return;
        }
        setState((prev) =>
          prev.role === 'idle' || prev.mode === 'done'
            ? prev
            : { ...prev, mode: 'error', error: reason, speedBps: 0, etaSecs: 0 }
        );
        return;
      }

      if (type !== 'direct_signal') return;
      const fromId = String(data.fromId || '');
      const fromName = String(data.fromName || 'LAN Device');
      const sig = data.signal as Record<string, unknown> | undefined;
      if (!sig || !fromId) return;
      const kind = String(sig.kind || '');
      const sessionId = String(sig.sessionId || '');

      if (kind === 'invite') {
        activeSessionRef.current = sessionId;
        activePeerRef.current = fromId;
        activePipeIdRef.current = '';
        const batchId = typeof sig.batchId === 'string' ? sig.batchId : '';
        const batchIndex = Number(sig.batchIndex) || 0;
        const batchTotal = Number(sig.batchTotal) || 0;
        const filename = String(sig.name || 'transfer.bin');
        const size = Number(sig.size) || 0;
        const mime = String(sig.mime || 'application/octet-stream');
        const trusted = isAutoAcceptPeer(fromId);
        const batchMatches = Boolean(batchId && batchId === acceptedBatchIdRef.current);

        if (trusted || batchMatches) {
          startTransferAbortController();
          setState({
            role: 'receiving',
            mode: 'negotiating',
            sessionId,
            peerId: fromId,
            peerName: fromName,
            filename,
            size,
            mime,
            transferred: 0,
            speedBps: 0,
            etaSecs: 0,
            batchId,
            batchIndex,
            batchTotal,
            autoAccepted: trusted,
          });
          sendDirectSignal(fromId, {
            kind: 'accept',
            sessionId,
            mobile: isMobileBrowser(),
          });
          if (trusted) {
            showToast(`Auto-accepting ${filename} from ${fromName}`, 'info');
          }
          return;
        }

        setAlwaysAcceptChecked(false);
        setState({
          role: 'incoming',
          mode: 'negotiating',
          sessionId,
          peerId: fromId,
          peerName: fromName,
          filename,
          size,
          mime,
          transferred: 0,
          speedBps: 0,
          etaSecs: 0,
          batchId,
          batchIndex,
          batchTotal,
          autoAccepted: false,
        });
        return;
      }

      if (kind === 'decline' && sessionId === activeSessionRef.current) {
        transferAbortRef.current?.abort();
        transferAbortRef.current = null;
        cleanupTransport();
        queueRef.current = null;
        sendFileRef.current = null;
        setState((prev) => ({ ...prev, mode: 'error', error: `${fromName} declined` }));
        return;
      }

      if (kind === 'cancel' && sessionId && sessionId === activeSessionRef.current) {
        transferAbortRef.current?.abort();
        transferAbortRef.current = null;
        cleanupTransport();
        queueRef.current = null;
        sendFileRef.current = null;
        activeSessionRef.current = '';
        activePipeIdRef.current = '';
        activePeerRef.current = '';
        if (roleRef.current === 'incoming') {
          setAlwaysAcceptChecked(false);
          setState(INITIAL_STATE);
          showToast(`${fromName} canceled the transfer`, 'info');
          return;
        }
        setState((prev) =>
          prev.role === 'idle' || prev.mode === 'done'
            ? prev
            : {
                ...prev,
                mode: 'error',
                error: `${fromName} canceled the transfer`,
                speedBps: 0,
                etaSecs: 0,
              }
        );
        return;
      }

      if (kind === 'accept' && sessionId === activeSessionRef.current && sendFileRef.current) {
        if (inviteTimerRef.current !== null) {
          window.clearTimeout(inviteTimerRef.current);
          inviteTimerRef.current = null;
        }
        const file = sendFileRef.current;
        const receiverIsMobile = Boolean(sig.mobile);
        const ac =
          transferAbortRef.current && !transferAbortRef.current.signal.aborted
            ? transferAbortRef.current
            : startTransferAbortController();
        if (receiverIsMobile || file.size >= PIPE_DIRECT_MIN_BYTES) {
          void startPipeFallbackSender(fromId, fromName, file, ac.signal);
        } else {
          void beginSenderWebRTC(sessionId, fromId, fromName, file, ac.signal);
        }
        return;
      }

      if (kind === 'rtc_offer' && sessionId === activeSessionRef.current) {
        const sdp = sig.sdp as RTCSessionDescriptionInit | undefined;
        if (!sdp || typeof RTCPeerConnection === 'undefined') return;
        const ac =
          transferAbortRef.current && !transferAbortRef.current.signal.aborted
            ? transferAbortRef.current
            : startTransferAbortController();
        const lifecycle = createReceiverSessionLifecycle({
          sessionId,
          signal: ac.signal,
          getActiveSessionId: () => activeSessionRef.current,
          onDisconnect: (reason) => {
            cleanupTransport();
            queueRef.current = null;
            setState((prev) =>
              prev.role === 'idle' || prev.mode === 'done' || prev.mode === 'error'
                ? prev
                : {
                    ...prev,
                    mode: 'error',
                    error: reason,
                    speedBps: 0,
                    etaSecs: 0,
                  }
            );
          },
        });
        const pc = new RTCPeerConnection({ iceServers: [] });
        pcRef.current = pc;
        attachReceiverIceDisconnectHandler(pc, lifecycle);
        pc.onicecandidate = (ev) => {
          if (ac.signal.aborted || lifecycle.isSettled()) return;
          if (ev.candidate) {
            sendDirectSignal(fromId, { kind: 'ice', sessionId, candidate: ev.candidate.toJSON() });
          }
        };
        pc.ondatachannel = (ev) => attachReceiverChannel(ev.channel, lifecycle, ac.signal);
        void pc
          .setRemoteDescription(sdp)
          .then(() => {
            if (ac.signal.aborted || lifecycle.isSettled()) return null;
            return pc.createAnswer();
          })
          .then(async (ans) => {
            if (!ans || ac.signal.aborted || lifecycle.isSettled()) return;
            await pc.setLocalDescription(ans);
            if (ac.signal.aborted || lifecycle.isSettled()) return;
            sendDirectSignal(fromId, { kind: 'rtc_answer', sessionId, sdp: ans });
          })
          .catch(() => {
            lifecycle.notifyDisconnect('Failed to establish P2P connection');
          });
        return;
      }

      if (kind === 'rtc_answer' && sessionId === activeSessionRef.current) {
        const sdp = sig.sdp as RTCSessionDescriptionInit | undefined;
        if (sdp && pcRef.current) {
          void pcRef.current.setRemoteDescription(sdp);
        }
        return;
      }

      if (kind === 'ice' && sessionId === activeSessionRef.current) {
        const cand = sig.candidate as RTCIceCandidateInit | undefined;
        if (cand && pcRef.current) {
          void pcRef.current.addIceCandidate(cand).catch(() => {});
        }
      }
    };

    window.addEventListener('airbridge_direct_event', onDirectEvent);
    return () => window.removeEventListener('airbridge_direct_event', onDirectEvent);
  }, [
    attachReceiverChannel,
    beginSenderWebRTC,
    cleanupTransport,
    sendDirectSignal,
    showToast,
    startPipeFallbackSender,
    startTransferAbortController,
  ]);

  useEffect(
    () => () => {
      transferAbortRef.current?.abort();
      transferAbortRef.current = null;
      cleanupTransport();
    },
    [cleanupTransport]
  );

  const handleAcceptIncoming = useCallback(() => {
    startTransferAbortController();
    if (alwaysAcceptChecked && state.peerId) {
      setAutoAcceptPeer(state.peerId, state.peerName, true);
      showToast(`Always accepting Direct Drops from ${state.peerName}`, 'success');
    }
    if (state.batchId) {
      acceptedBatchIdRef.current = state.batchId;
    }
    if (state.pipeOffer) {
      activePipeIdRef.current = state.pipeOffer.pipeId;
      startNativePipeDownload(state.pipeOffer, state.downloadToken);
      setState((prev) => ({
        ...prev,
        role: 'receiving',
        mode: 'pipe',
        transferred: 0,
        speedBps: 0,
        etaSecs: 0,
        autoAccepted: alwaysAcceptChecked,
      }));
      return;
    }
    setState((prev) => ({
      ...prev,
      role: 'receiving',
      mode: 'negotiating',
      autoAccepted: alwaysAcceptChecked,
    }));
    sendDirectSignal(state.peerId, {
      kind: 'accept',
      sessionId: state.sessionId,
      mobile: isMobileBrowser(),
    });
  }, [alwaysAcceptChecked, sendDirectSignal, showToast, startTransferAbortController, state]);

  const handleDeclineIncoming = useCallback(() => {
    if (state.pipeOffer) {
      void fetch(serverUrl(`/api/direct-pipe/${encodeURIComponent(state.pipeOffer.pipeId)}/decline`), {
        method: 'POST',
        headers: getAuthHeaders(),
      }).catch(() => {});
    } else if (state.peerId) {
      sendDirectSignal(state.peerId, { kind: 'decline', sessionId: state.sessionId });
    }
    resetAll();
  }, [resetAll, sendDirectSignal, state.peerId, state.pipeOffer, state.sessionId]);

  const handleCancelTransfer = useCallback(() => {
    const pipeId = activePipeIdRef.current || state.pipeOffer?.pipeId || '';
    const peerId = activePeerRef.current || state.peerId;
    const sessionId = activeSessionRef.current || state.sessionId;

    transferAbortRef.current?.abort();
    transferAbortRef.current = null;

    if (pipeId) {
      void fetch(serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/decline`), {
        method: 'POST',
        headers: getAuthHeaders(),
      }).catch(() => {});
    } else if (peerId && sessionId) {
      sendDirectSignal(peerId, { kind: 'cancel', sessionId });
    }

    resetAll();
  }, [resetAll, sendDirectSignal, state.peerId, state.pipeOffer, state.sessionId]);

  const handleDisableTrust = useCallback(() => {
    if (!state.peerId) return;
    setAutoAcceptPeer(state.peerId, state.peerName, false);
    setState((prev) => ({ ...prev, autoAccepted: false }));
    showToast(`Auto-accept turned off for ${state.peerName}`, 'info');
  }, [showToast, state.peerId, state.peerName]);

  if (state.role === 'idle') return null;

  const pct = state.size > 0 ? Math.min(100, Math.round((state.transferred / state.size) * 100)) : 0;
  const remainingBytes = Math.max(0, state.size - state.transferred);
  const speedText = formatSpeed(state.speedBps);
  const etaText = state.mode === 'done' || state.mode === 'error' ? '' : formatEta(state.etaSecs);
  const isIncoming = state.role === 'incoming';
  const isActiveTransfer =
    (state.role === 'sending' || state.role === 'receiving') &&
    state.mode !== 'done' &&
    state.mode !== 'error';
  const handleDismissOrCancel = isIncoming
    ? handleDeclineIncoming
    : isActiveTransfer
      ? handleCancelTransfer
      : resetAll;
  const batchLabel = state.batchTotal > 1 ? ` · ${state.batchIndex}/${state.batchTotal}` : '';
  const modeLabel = isIncoming
    ? `${state.mode === 'pipe' ? 'Live Relay (no disk)' : 'Direct Drop (no disk)'}${batchLabel}`
    : state.mode === 'p2p'
      ? `Direct LAN P2P${batchLabel}`
      : state.mode === 'pipe'
        ? `Live Relay (native speed)${batchLabel}`
        : state.mode === 'done'
          ? `Complete${batchLabel}`
          : state.mode === 'error'
            ? 'Failed'
            : `Connecting...${batchLabel}`;

  return (
    <AccessibleModal
      isOpen
      onClose={handleDismissOrCancel}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4"
      className="max-w-sm w-full p-6"
    >
      <div className="flex items-start justify-between gap-3 mb-4">
        <div className="flex items-center gap-2.5 min-w-0">
          <span
            className="w-9 h-9 rounded-xl inline-flex items-center justify-center flex-shrink-0"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            {state.role === 'sending' ? (
              <ArrowUpFromLine className="w-4 h-4" aria-hidden="true" />
            ) : isIncoming || state.role === 'receiving' ? (
              <ArrowDownToLine className="w-4 h-4" aria-hidden="true" />
            ) : (
              <Zap className="w-4 h-4" aria-hidden="true" />
            )}
          </span>
          <div className="min-w-0">
            <h3 id={titleId} className="text-sm font-bold truncate" style={{ color: 'var(--text-primary)' }}>
              {isIncoming
                ? `${state.peerName} wants to send`
                : state.role === 'receiving'
                  ? `Receiving from ${state.peerName}`
                  : `Direct Drop to ${state.peerName}`}
            </h3>
            <LiveStatusRegion
              politeness="polite"
              className="text-xs font-mono"
              style={{ color: 'var(--text-tertiary)' }}
              data-testid="direct-drop-status"
            >
              {modeLabel}
            </LiveStatusRegion>
          </div>
        </div>
        <button
          type="button"
          onClick={handleDismissOrCancel}
          aria-label={t('common.close')}
          className="apple-press w-7 h-7 rounded-full inline-flex items-center justify-center"
          style={{ background: 'var(--surface-alt)', color: 'var(--text-secondary)' }}
        >
          <X className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </div>

      <div
        className="rounded-xl p-3 mb-4"
        style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
      >
        <p className="text-sm font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
          {state.filename}
        </p>
        <p className="text-xs font-mono mt-0.5 tabular-nums" style={{ color: 'var(--text-secondary)' }}>
          {isIncoming || state.mode === 'negotiating'
            ? formatBytes(state.size)
            : state.mode === 'done'
              ? `${formatBytes(state.size)} · 100%${speedText ? ` · ${speedText}` : ''}`
              : `${formatBytes(state.transferred)} / ${formatBytes(state.size)} · ${pct}%`}
        </p>
        {!isIncoming && (state.mode === 'p2p' || state.mode === 'pipe') && (
          <p className="text-[11px] font-mono mt-0.5 tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
            {[
              speedText,
              etaText,
              remainingBytes > 0 ? `${formatBytes(remainingBytes)} left` : '',
            ]
              .filter(Boolean)
              .join(' · ') || 'Starting stream...'}
          </p>
        )}
        {!isIncoming && state.mode !== 'error' && (
          <ProgressBar
            value={state.mode === 'done' ? 100 : pct}
            label={`Transfer progress for ${state.filename || 'file'}`}
            valueText={state.mode === 'done' ? 'Complete, 100%' : `${pct}%`}
            trackClassName="w-full h-1.5 rounded-full mt-2.5 overflow-hidden"
            trackStyle={{ background: 'var(--border)' }}
            fillClassName="h-full rounded-full transition-all duration-150"
            fillStyle={{ background: state.mode === 'done' ? 'var(--success)' : 'var(--accent)' }}
            data-testid="direct-drop-progress"
          />
        )}
        <LiveStatusRegion
          politeness="assertive"
          active={Boolean(state.error)}
          className="text-xs mt-2"
          style={{ color: 'var(--danger)' }}
          data-testid="direct-drop-error"
        >
          {state.error}
        </LiveStatusRegion>
      </div>

      {isIncoming && state.peerId && (
        <label
          className="flex items-center gap-2 text-xs mb-3.5 cursor-pointer select-none"
          style={{ color: 'var(--text-secondary)' }}
        >
          <input
            type="checkbox"
            checked={alwaysAcceptChecked}
            onChange={(e) => setAlwaysAcceptChecked(e.target.checked)}
            className="rounded border accent-blue-500"
          />
          <ShieldCheck className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
          <span className="truncate">Always accept from {state.peerName}</span>
        </label>
      )}

      {!isIncoming && state.autoAccepted && state.peerId && (
        <button
          type="button"
          onClick={handleDisableTrust}
          className="ab-target-min mb-2 w-full text-center text-[11px] underline underline-offset-2"
          style={{ color: 'var(--text-tertiary)' }}
        >
          Stop auto-accepting from {state.peerName}
        </button>
      )}

      {isIncoming ? (
        <div className="flex gap-2">
          <button
            type="button"
            onClick={handleDeclineIncoming}
            className="apple-press flex-1 h-9 rounded-xl text-xs font-semibold border"
            style={{
              background: 'var(--surface)',
              borderColor: 'var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            Decline
          </button>
          <button
            type="button"
            onClick={handleAcceptIncoming}
            className="apple-press flex-1 h-9 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5"
            style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
          >
            <Check className="w-3.5 h-3.5" aria-hidden="true" />
            Accept
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={isActiveTransfer ? handleCancelTransfer : resetAll}
          className="apple-press w-full h-9 rounded-xl text-xs font-semibold border"
          style={{
            background: 'var(--surface)',
            borderColor: 'var(--border)',
            color: 'var(--text-primary)',
          }}
        >
          {state.mode === 'done' || state.mode === 'error' ? 'Done' : 'Cancel'}
        </button>
      )}
    </AccessibleModal>
  );
};
