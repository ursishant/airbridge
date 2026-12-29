import React, { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  File as FileIcon,
  FileText,
  Film,
  Folder,
  FolderUp,
  HardDrive,
  Image as ImageIcon,
  RotateCw,
  ShieldCheck,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ProgressBar } from './ProgressBar';
import { getDeferredEnglishLang, useTranslation } from '../i18n';
import type { ShowToastOptions } from '../hooks/useWebSocket';
import { isAbortError } from '../utils/abortError';
import { getAuthHeaders } from '../utils/device';
import {
  directDropReducer,
  INITIAL_DIRECT_DROP_STATE,
  isActiveTransferPhase,
  resolveDirectPipeDone,
  resolveLiveRelayFinalSpeed,
} from '../utils/directDropMachine';
import type { DirectPipeOffer } from '../utils/directDropMachine';
import {
  attachReceiverChannelHandlers,
  calcEta,
  DirectDropTransportRegistry,
  PROGRESS_THROTTLE_MS,
  streamFileOverDataChannel,
} from '../utils/directDropTransport';
import {
  isAutoAcceptPeer,
  setAutoAcceptPeer,
} from '../utils/directPrefs';
import { isMobileDevice } from '../utils/downloadCapabilities';
import { formatByteCount } from '../utils/formatDuration';
import { serverUrl } from '../utils/serverUrl';
import { withTransferGuard } from '../utils/transferGuard';
import {
  extractFilesFromList,
  scanDataTransferItems,
} from '../utils/folderUpload';
import {
  buildIncomingBatchRows,
  detectCommonRootFolder,
  findNextQueuedRow,
  getDisplayFolderSubpath,
  mergeComposerItems,
  normalizeComposerRecipients,
  summarizeBatchProgress,
  summarizeBatchSelection,
  toBatchManifest,
  type DirectBatchComposerItem,
  type DirectBatchComposerRequest,
  type DirectBatchFileStatus,
  type DirectBatchManifestItem,
  type DirectBatchRecipient,
  type DirectDeliveryMode,
} from '../utils/directBatch';
import {
  canReofferPeerSession,
  countActiveStreamingPeers,
  createOutgoingPeerSession,
  findPeerSessionByBatchId,
  findPeerSessionByPipeId,
  findPeerSessionBySessionId,
  isPeerSessionInFlight,
  markPeerSessionAccepted,
  markPeerSessionAcked,
  markPeerSessionCanceled,
  markPeerSessionDeclined,
  markPeerSessionFailed,
  markPeerSessionTimedOut,
  MAX_CONCURRENT_FANOUT_PEERS,
  preparePeerSessionRetry,
  selectNextQueuedPeerIds,
  summarizeFanoutSessions,
  type OutgoingPeerBatchSession,
  type OutgoingPeerSessionMap,
} from '../utils/directDropFanout';
import {
  directBatchReducer,
  INITIAL_DIRECT_BATCH_STATE,
  isBatchCancellablePhase,
  isBatchWaitingForAccept,
  type DirectBatchAction,
  type DirectBatchRole,
  type DirectBatchState,
} from '../utils/directBatchMachine';

export type { DirectPipeOffer };

interface PipeBatchContext {
  batchId: string;
  fileId: string;
  relativePath: string;
  batchIndex: number;
  batchTotal: number;
}

interface SendQueueState {
  peerId: string;
  peerName: string;
  files: File[];
  index: number;
  batchId: string;
}

interface PipeUploadResponse {
  bytes?: number;
  transferred?: number;
  total?: number;
  speedBps?: number;
}

const INVITE_ACCEPT_TIMEOUT_MS = 30000;
const RTC_CONNECT_TIMEOUT_MS = 5000;
const PIPE_DIRECT_MIN_BYTES = 32 * 1024 * 1024;
const QUEUE_ADVANCE_DELAY_MS = 200;
const BATCH_OFFER_ACK_TIMEOUT_MS = 2500;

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

function renderFileTypeIcon(name: string, mime: string, muted: boolean): React.ReactNode {
  const lower = name.toLowerCase();
  const color = muted ? 'var(--text-tertiary)' : 'var(--accent)';
  const cls = 'w-4 h-4 shrink-0';
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg|avif|heic)$/.test(lower)) {
    return <ImageIcon className={cls} style={{ color }} aria-hidden="true" />;
  }
  if (mime.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi)$/.test(lower)) {
    return <Film className={cls} style={{ color }} aria-hidden="true" />;
  }
  if (mime === 'application/pdf' || /\.(pdf|md|txt|doc|docx|csv|json)$/.test(lower)) {
    return <FileText className={cls} style={{ color }} aria-hidden="true" />;
  }
  return <FileIcon className={cls} style={{ color }} aria-hidden="true" />;
}

function getStatusMeta(
  status: DirectBatchFileStatus,
  role: DirectBatchRole,
  t: ReturnType<typeof useTranslation>['t']
): { label: string; color: string } {
  switch (status) {
    case 'ready':
      return { label: t('directDrop.statusReady'), color: 'var(--status-success-text)' };
    case 'queued':
      return { label: t('directDrop.statusQueued'), color: 'var(--text-secondary)' };
    case 'sending':
      return { label: t('directDrop.statusSending'), color: 'var(--accent)' };
    case 'receiving':
      return {
        label: role === 'sending' ? t('directDrop.statusSending') : t('directDrop.statusReceiving'),
        color: 'var(--accent)',
      };
    case 'done':
      return { label: t('directDrop.statusDone'), color: 'var(--status-success-text)' };
    case 'failed':
      return { label: t('directDrop.statusFailed'), color: 'var(--status-danger-text)' };
    case 'skipped':
    default:
      return { label: t('directDrop.statusSkipped'), color: 'var(--text-secondary)' };
  }
}

export interface DirectDropManagerProps {
  myDeviceName: string;
  sendDirectSignal: (targetId: string, signal: Record<string, unknown>) => boolean;
  pendingSend: { peerId: string; peerName: string; files: File[]; nonce: number } | null;
  onClearPendingSend: () => void;
  composerRequest?: DirectBatchComposerRequest | null;
  onClearComposerRequest?: () => void;
  onFallbackToVault?: (items: DirectBatchComposerItem[], targetPeerIds: string[]) => void;
  consumeQueuedEvents?: () => Record<string, unknown>[];
  showToast: (
    msg: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => void;
}

const DirectDropManagerImpl: React.FC<DirectDropManagerProps> = ({
  myDeviceName,
  sendDirectSignal,
  pendingSend,
  onClearPendingSend,
  composerRequest = null,
  onClearComposerRequest,
  onFallbackToVault,
  consumeQueuedEvents,
  showToast,
}) => {
  const { t, locale } = useTranslation();
  const titleId = useId();
  const [state, dispatch] = useReducer(directDropReducer, INITIAL_DIRECT_DROP_STATE);
  const [alwaysAcceptChecked, setAlwaysAcceptChecked] = useState(false);
  const [composerRecipients, setComposerRecipients] = useState<DirectBatchRecipient[]>([]);
  const [composerItems, setComposerItems] = useState<DirectBatchComposerItem[]>([]);
  const [deliveryMode, setDeliveryMode] = useState<DirectDeliveryMode>('direct');
  const [isComposerDragOver, setIsComposerDragOver] = useState(false);
  const [batchState, setBatchState] = useState<DirectBatchState>(INITIAL_DIRECT_BATCH_STATE);
  const [outgoingSessions, setOutgoingSessions] = useState<OutgoingPeerSessionMap>({});

  const composerFileInputRef = useRef<HTMLInputElement | null>(null);
  const composerFolderInputRef = useRef<HTMLInputElement | null>(null);
  const stateRef = useRef(state);
  const batchStateRef = useRef<DirectBatchState>(INITIAL_DIRECT_BATCH_STATE);
  const outgoingSessionsRef = useRef<OutgoingPeerSessionMap>(outgoingSessions);
  const sendFileRef = useRef<File | null>(null);
  const activeBatchCtxRef = useRef<PipeBatchContext | null>(null);
  const activeBatchFileIdRef = useRef<string>('');
  const acceptedBatchIdRef = useRef<string>('');
  const acceptedFileIdsRef = useRef<Set<string>>(new Set());
  const recvChunksRef = useRef<ArrayBuffer[]>([]);
  const queueTimerRef = useRef<number | null>(null);
  const batchAckTimerRef = useRef<number | null>(null);
  const peerQueueTimersRef = useRef<Map<string, number>>(new Map());
  const peerBatchAckTimersRef = useRef<Map<string, number>>(new Map());
  const peerBatchAcceptTimersRef = useRef<Map<string, number>>(new Map());
  const peerServerPipeSpeedRef = useRef<Map<string, { transferId: string; speedBps: number }>>(new Map());
  const completedOutgoingTransferIdsRef = useRef<Set<string>>(new Set());
  const activeOutgoingTransfersRef = useRef<
    Map<string, { peerId: string; fileId: string; file: File; batchCtx: PipeBatchContext }>
  >(new Map());
  const sendNextRowForPeerRef = useRef<(peerId: string) => boolean>(() => false);
  const pumpQueuedPeersRef = useRef<() => void>(() => {});
  const batchAcceptTimerRef = useRef<number | null>(null);
  const lastHandledNonceRef = useRef<number>(0);
  const lastHandledComposerNonceRef = useRef<number>(0);
  const transportRegistryRef = useRef<DirectDropTransportRegistry | null>(null);
  const queueRef = useRef<SendQueueState | null>(null);
  const serverPipeSpeedRef = useRef<{ transferId: string; speedBps: number } | null>(null);
  const completedSenderTransferIdRef = useRef<string | null>(null);

  const getTransportRegistry = useCallback(() => {
    if (!transportRegistryRef.current) {
      transportRegistryRef.current = new DirectDropTransportRegistry(recvChunksRef);
    }
    return transportRegistryRef.current;
  }, []);

  const clearQueueTimer = useCallback(() => {
    if (queueTimerRef.current !== null) {
      window.clearTimeout(queueTimerRef.current);
      queueTimerRef.current = null;
    }
  }, []);

  const clearBatchAckTimer = useCallback(() => {
    if (batchAckTimerRef.current !== null) {
      window.clearTimeout(batchAckTimerRef.current);
      batchAckTimerRef.current = null;
    }
  }, []);

  const clearPeerQueueTimer = useCallback((peerId: string) => {
    const timer = peerQueueTimersRef.current.get(peerId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      peerQueueTimersRef.current.delete(peerId);
    }
  }, []);

  const clearPeerBatchAckTimer = useCallback((peerId: string) => {
    const timer = peerBatchAckTimersRef.current.get(peerId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      peerBatchAckTimersRef.current.delete(peerId);
    }
  }, []);

  const clearPeerBatchAcceptTimer = useCallback((peerId: string) => {
    const timer = peerBatchAcceptTimersRef.current.get(peerId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      peerBatchAcceptTimersRef.current.delete(peerId);
    }
  }, []);

  const updateOutgoingSessions = useCallback(
    (updater: (prev: OutgoingPeerSessionMap) => OutgoingPeerSessionMap): OutgoingPeerSessionMap => {
      const next = updater(outgoingSessionsRef.current);
      outgoingSessionsRef.current = next;
      setOutgoingSessions(next);
      return next;
    },
    []
  );

  const updateOutgoingPeer = useCallback(
    (
      peerId: string,
      updater: (prev: OutgoingPeerBatchSession) => OutgoingPeerBatchSession
    ): OutgoingPeerBatchSession | null => {
      const cur = outgoingSessionsRef.current[peerId];
      if (!cur) return null;
      const nextPeer = updater(cur);
      const nextMap: OutgoingPeerSessionMap = {
        ...outgoingSessionsRef.current,
        [peerId]: nextPeer,
      };
      outgoingSessionsRef.current = nextMap;
      setOutgoingSessions(nextMap);
      return nextPeer;
    },
    []
  );

  const teardownPeerTransport = useCallback(
    (peerId: string) => {
      clearPeerQueueTimer(peerId);
      clearPeerBatchAckTimer(peerId);
      clearPeerBatchAcceptTimer(peerId);
      peerServerPipeSpeedRef.current.delete(peerId);
      const cur = outgoingSessionsRef.current[peerId];
      if (cur?.activeTransferId) {
        activeOutgoingTransfersRef.current.delete(cur.activeTransferId);
        transportRegistryRef.current?.teardown(cur.activeTransferId);
      }
      for (const [txId, meta] of [...activeOutgoingTransfersRef.current.entries()]) {
        if (meta.peerId === peerId) {
          activeOutgoingTransfersRef.current.delete(txId);
          transportRegistryRef.current?.teardown(txId);
        }
      }
    },
    [clearPeerBatchAcceptTimer, clearPeerBatchAckTimer, clearPeerQueueTimer]
  );

  const closeComposerOnly = useCallback(() => {
    setComposerRecipients([]);
    setComposerItems([]);
    setDeliveryMode('direct');
    setIsComposerDragOver(false);
  }, []);

  const clearBatchAcceptTimer = useCallback(() => {
    if (batchAcceptTimerRef.current !== null) {
      window.clearTimeout(batchAcceptTimerRef.current);
      batchAcceptTimerRef.current = null;
    }
  }, []);

  const dispatchBatch = useCallback((action: DirectBatchAction): DirectBatchState => {
    const next = directBatchReducer(batchStateRef.current, action);
    if (next !== batchStateRef.current) {
      batchStateRef.current = next;
      setBatchState(next);
    }
    return next;
  }, []);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const activeTransferId =
    state.phase !== 'idle' && isActiveTransferPhase(state.phase) ? state.transferId : null;

  useEffect(() => {
    if (!activeTransferId) return;
    const registry = getTransportRegistry();
    registry.getOrCreate(activeTransferId);
    return () => {
      registry.teardown(activeTransferId);
    };
  }, [activeTransferId, getTransportRegistry]);

  useEffect(() => {
    const queueTimers = peerQueueTimersRef.current;
    const ackTimers = peerBatchAckTimersRef.current;
    const acceptTimers = peerBatchAcceptTimersRef.current;
    const activeTransfers = activeOutgoingTransfersRef.current;
    return () => {
      clearQueueTimer();
      clearBatchAckTimer();
      clearBatchAcceptTimer();
      for (const timer of queueTimers.values()) {
        window.clearTimeout(timer);
      }
      queueTimers.clear();
      for (const timer of ackTimers.values()) {
        window.clearTimeout(timer);
      }
      ackTimers.clear();
      for (const timer of acceptTimers.values()) {
        window.clearTimeout(timer);
      }
      acceptTimers.clear();
      activeTransfers.clear();
      transportRegistryRef.current?.teardownAll();
    };
  }, [clearBatchAcceptTimer, clearBatchAckTimer, clearQueueTimer]);

  const resetAll = useCallback(() => {
    clearQueueTimer();
    clearBatchAckTimer();
    clearBatchAcceptTimer();
    const curState = stateRef.current;
    if (curState.phase !== 'idle' && curState.transferId) {
      transportRegistryRef.current?.teardown(curState.transferId);
    }
    sendFileRef.current = null;
    queueRef.current = null;
    serverPipeSpeedRef.current = null;
    completedSenderTransferIdRef.current = null;
    activeBatchCtxRef.current = null;
    activeBatchFileIdRef.current = '';
    acceptedBatchIdRef.current = '';
    acceptedFileIdsRef.current = new Set();
    dispatchBatch({ type: 'RESET' });
    setAlwaysAcceptChecked(false);
    dispatch({ type: 'RESET' });
  }, [clearBatchAcceptTimer, clearBatchAckTimer, clearQueueTimer, dispatchBatch]);

  const sendInviteForQueueItem = useCallback(
    (q: SendQueueState) => {
      const file = q.files[q.index];
      if (!file) {
        queueRef.current = null;
        return false;
      }
      const transferId = makeOpaqueId('tx');
      const sessionId = makeOpaqueId('dd');
      sendFileRef.current = file;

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
        showToast(t('directDrop.wsDisconnected'), 'error');
        sendFileRef.current = null;
        queueRef.current = null;
        if (stateRef.current.phase === 'advancing') {
          dispatch({ type: 'RESET' });
        }
        return false;
      }
      const registry = getTransportRegistry();
      const handle = registry.getOrCreate(transferId);
      registry.clearInviteTimer(transferId);
      handle.inviteTimer = setTimeout(() => {
        handle.inviteTimer = null;
        if (handle.signal.aborted) return;
        const cur = stateRef.current;
        if (cur.phase !== 'negotiating' || cur.role !== 'sending' || cur.transferId !== transferId) {
          return;
        }
        clearQueueTimer();
        sendFileRef.current = null;
        queueRef.current = null;
        dispatch({
          type: 'TRANSPORT_ERROR',
          transferId,
          error: t('directDrop.inviteTimeout', { peerName: q.peerName }),
          errorLang: undefined,
        });
      }, INVITE_ACCEPT_TIMEOUT_MS);
      dispatch({
        type: 'START_SEND',
        transferId,
        sessionId,
        peerId: q.peerId,
        peerName: q.peerName,
        filename: file.name,
        size: file.size,
        mime: file.type || 'application/octet-stream',
        batchId: q.files.length > 1 ? q.batchId : '',
        batchIndex: q.files.length > 1 ? q.index + 1 : 0,
        batchTotal: q.files.length > 1 ? q.files.length : 0,
      });
      return true;
    },
    [clearQueueTimer, getTransportRegistry, sendDirectSignal, showToast, t]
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
    clearQueueTimer();
    queueTimerRef.current = window.setTimeout(() => {
      queueTimerRef.current = null;
      if (queueRef.current === nextQueue) {
        sendInviteForQueueItem(nextQueue);
      }
    }, QUEUE_ADVANCE_DELAY_MS);
    return true;
  }, [clearQueueTimer, sendInviteForQueueItem]);

  const scheduleNextRowForPeer = useCallback(
    (peerId: string) => {
      clearPeerQueueTimer(peerId);
      const timer = window.setTimeout(() => {
        peerQueueTimersRef.current.delete(peerId);
        sendNextRowForPeerRef.current(peerId);
      }, QUEUE_ADVANCE_DELAY_MS);
      peerQueueTimersRef.current.set(peerId, timer);
    },
    [clearPeerQueueTimer]
  );

  const completeOutgoingFile = useCallback(
    (peerId: string, transferId: string, fileId: string, transport: 'p2p' | 'pipe') => {
      if (completedOutgoingTransferIdsRef.current.has(transferId)) {
        return;
      }
      const cur = outgoingSessionsRef.current[peerId];
      if (!cur || cur.activeTransferId !== transferId) return;
      completedOutgoingTransferIdsRef.current.add(transferId);
      activeOutgoingTransfersRef.current.delete(transferId);
      peerServerPipeSpeedRef.current.delete(peerId);
      transportRegistryRef.current?.teardown(transferId);

      const nextRows = cur.rows.map((row) =>
        row.fileId === fileId
          ? { ...row, status: 'done' as const, transferred: row.size, error: undefined }
          : row
      );
      const hasMore = Boolean(findNextQueuedRow(nextRows));
      if (hasMore) {
        updateOutgoingPeer(peerId, (prev) => ({
          ...prev,
          rows: nextRows,
          activeFileId: '',
          activeTransferId: null,
          activeSessionId: '',
          activePipeId: '',
          speedBps: 0,
          etaSecs: 0,
        }));
        scheduleNextRowForPeer(peerId);
        return;
      }

      const prog = summarizeBatchProgress(nextRows);
      if (prog.failedCount > 0) {
        updateOutgoingPeer(peerId, (prev) => ({
          ...prev,
          status: 'failed',
          rows: nextRows,
          activeFileId: '',
          activeTransferId: null,
          activeSessionId: '',
          activePipeId: '',
          speedBps: 0,
          etaSecs: 0,
          error: `${prog.failedCount} ${prog.failedCount === 1 ? 'file' : 'files'} failed. Retry failed items below.`,
          errorLang: getDeferredEnglishLang(locale),
        }));
      } else {
        updateOutgoingPeer(peerId, (prev) => ({
          ...prev,
          status: 'completed',
          rows: nextRows,
          activeFileId: '',
          activeTransferId: null,
          activeSessionId: '',
          activePipeId: '',
          speedBps: 0,
          etaSecs: 0,
          error: undefined,
          errorLang: undefined,
        }));
        const filename = nextRows.find((r) => r.fileId === fileId)?.name || t('directDrop.defaultFile');
        showToast(
          transport === 'p2p'
            ? prog.doneCount > 1
              ? t('directDrop.sentFilesP2p', { count: prog.doneCount })
              : t('directDrop.sentFileP2p', { filename })
            : prog.doneCount > 1
              ? t('directDrop.sentFilesRelay', { count: prog.doneCount })
              : t('directDrop.sentFileRelay', { filename }),
          'success'
        );
      }
      pumpQueuedPeersRef.current();
    },
    [locale, scheduleNextRowForPeer, showToast, t, updateOutgoingPeer]
  );

  const failOutgoingFile = useCallback(
    (peerId: string, transferId: string | null, fileId: string, errMsg: string, errorLang?: 'en') => {
      const cur = outgoingSessionsRef.current[peerId];
      if (!cur) return;
      if (transferId && cur.activeTransferId && cur.activeTransferId !== transferId) return;
      if (transferId) {
        activeOutgoingTransfersRef.current.delete(transferId);
        transportRegistryRef.current?.teardown(transferId);
      }
      peerServerPipeSpeedRef.current.delete(peerId);

      const nextRows = cur.rows.map((row) =>
        row.fileId === fileId ? { ...row, status: 'failed' as const, error: errMsg } : row
      );
      const hasMore = Boolean(findNextQueuedRow(nextRows));
      if (hasMore) {
        updateOutgoingPeer(peerId, (prev) => ({
          ...prev,
          rows: nextRows,
          activeFileId: '',
          activeTransferId: null,
          activeSessionId: '',
          activePipeId: '',
          speedBps: 0,
          etaSecs: 0,
          error: undefined,
          errorLang: undefined,
        }));
        scheduleNextRowForPeer(peerId);
        return;
      }

      const prog = summarizeBatchProgress(nextRows);
      updateOutgoingPeer(peerId, (prev) => ({
        ...prev,
        status: 'failed',
        rows: nextRows,
        activeFileId: '',
        activeTransferId: null,
        activeSessionId: '',
        activePipeId: '',
        speedBps: 0,
        etaSecs: 0,
        error:
          prog.failedCount === 1
            ? errMsg
            : `${prog.failedCount} files failed. Use Retry to re-send them.`,
        errorLang: prog.failedCount === 1 ? errorLang : getDeferredEnglishLang(locale),
      }));
      pumpQueuedPeersRef.current();
    },
    [locale, scheduleNextRowForPeer, updateOutgoingPeer]
  );

  const startOutgoingPipeUpload = useCallback(
    async (peerId: string, transferId: string, file: File, batchCtx: PipeBatchContext) => {
      const registry = getTransportRegistry();
      registry.teardownP2P(transferId);
      const handle = registry.getOrCreate(transferId);
      if (handle.signal.aborted) return;

      updateOutgoingPeer(peerId, (prev) =>
        prev.activeTransferId === transferId ? { ...prev, transport: 'pipe' } : prev
      );

      const startedAt = performance.now();
      let lastUiTick = 0;

      try {
        await withTransferGuard(async () => {
          const offerRes = await fetch(serverUrl('/api/direct-pipe/offer'), {
            method: 'POST',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              targetId: peerId,
              filename: file.name,
              relativePath: batchCtx.relativePath || undefined,
              size: file.size,
              contentType: file.type || 'application/octet-stream',
              senderName: myDeviceName,
              batchId: batchCtx.batchId,
              fileId: batchCtx.fileId,
              batchIndex: batchCtx.batchIndex,
              batchTotal: batchCtx.batchTotal,
            }),
            signal: handle.signal,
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
          if (handle.signal.aborted) {
            void fetch(serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/decline?reason=canceled`), {
              method: 'POST',
              headers: getAuthHeaders(),
            });
            return;
          }
          updateOutgoingPeer(peerId, (prev) =>
            prev.activeTransferId === transferId ? { ...prev, activePipeId: pipeId } : prev
          );

          await new Promise<PipeUploadResponse>((resolve, reject) => {
            if (handle.signal.aborted) {
              reject(new Error('aborted'));
              return;
            }
            const xhr = new XMLHttpRequest();
            handle.xhr = xhr;
            xhr.open('POST', serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/upload`), true);
            const headers = getAuthHeaders({
              'Content-Type': file.type || 'application/octet-stream',
            });
            for (const [k, v] of Object.entries(headers)) {
              xhr.setRequestHeader(k, v);
            }
            xhr.upload.onprogress = (ev) => {
              if (handle.signal.aborted) return;
              const now = performance.now();
              if (now - lastUiTick < PROGRESS_THROTTLE_MS && ev.loaded < file.size) {
                return;
              }
              lastUiTick = now;
              const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
              const transferred = Math.min(file.size, ev.loaded);
              const speedBps = ev.loaded / elapsedSec;
              updateOutgoingPeer(peerId, (prev) => {
                if (prev.activeTransferId !== transferId) return prev;
                return {
                  ...prev,
                  speedBps,
                  etaSecs: calcEta(file.size, transferred, speedBps),
                  rows: prev.rows.map((row) =>
                    row.fileId === batchCtx.fileId ? { ...row, transferred } : row
                  ),
                };
              });
            };
            xhr.onload = () => {
              if (handle.xhr === xhr) handle.xhr = null;
              if (xhr.status >= 200 && xhr.status < 300) {
                let parsed: PipeUploadResponse = {};
                if (xhr.responseText) {
                  try {
                    const data = JSON.parse(xhr.responseText) as Record<string, unknown>;
                    if (data && typeof data === 'object') {
                      parsed = {
                        bytes: typeof data.bytes === 'number' ? data.bytes : undefined,
                        transferred:
                          typeof data.transferred === 'number' ? data.transferred : undefined,
                        total: typeof data.total === 'number' ? data.total : undefined,
                        speedBps: typeof data.speedBps === 'number' ? data.speedBps : undefined,
                      };
                    }
                  } catch {
                    // ignore non-JSON body from legacy servers
                  }
                }
                resolve(parsed);
              } else {
                let serverError = '';
                if (xhr.responseText) {
                  try {
                    const data = JSON.parse(xhr.responseText) as { error?: unknown };
                    if (typeof data?.error === 'string' && data.error.trim()) {
                      serverError = data.error.trim();
                    }
                  } catch {
                    // ignore non-JSON error body
                  }
                }
                reject(
                  serverError
                    ? new Error(serverError)
                    : new LocalizedDirectDropError(
                        t('directDrop.relayStreamFailed', { status: xhr.status })
                      )
                );
              }
            };
            xhr.onerror = () => {
              if (handle.xhr === xhr) handle.xhr = null;
              reject(new LocalizedDirectDropError(t('directDrop.relayNetworkError')));
            };
            xhr.onabort = () => {
              if (handle.xhr === xhr) handle.xhr = null;
              reject(new Error('aborted'));
            };
            xhr.send(file);
          });
        });

        if (handle.signal.aborted) return;
        completeOutgoingFile(peerId, transferId, batchCtx.fileId, 'pipe');
      } catch (err) {
        if (handle.signal.aborted || isAbortError(err) || (err instanceof Error && err.message === 'aborted')) {
          return;
        }
        const isLocalized = err instanceof LocalizedDirectDropError;
        const hasRawMessage = !isLocalized && err instanceof Error && err.message.trim().length > 0;
        const msg = isLocalized
          ? err.message
          : hasRawMessage
            ? err.message
            : t('directDrop.transferFailed');
        const errorLang = hasRawMessage ? getDeferredEnglishLang(locale) : undefined;
        failOutgoingFile(peerId, transferId, batchCtx.fileId, msg, errorLang);
      }
    },
    [completeOutgoingFile, failOutgoingFile, getTransportRegistry, locale, myDeviceName, t, updateOutgoingPeer]
  );

  const beginOutgoingWebRTC = useCallback(
    async (
      peerId: string,
      transferId: string,
      sessionId: string,
      file: File,
      batchCtx: PipeBatchContext
    ) => {
      if (typeof RTCPeerConnection === 'undefined') {
        void startOutgoingPipeUpload(peerId, transferId, file, batchCtx);
        return;
      }
      const registry = getTransportRegistry();
      registry.teardownP2P(transferId);
      const handle = registry.getOrCreate(transferId);
      if (handle.signal.aborted) return;

      const pc = new RTCPeerConnection({ iceServers: [] });
      handle.pc = pc;
      const dc = pc.createDataChannel('airbridge-direct', { ordered: true });
      dc.binaryType = 'arraybuffer';
      handle.dc = dc;

      let fellBack = false;
      const fallbackToPipe = () => {
        if (fellBack || handle.signal.aborted) return;
        fellBack = true;
        void startOutgoingPipeUpload(peerId, transferId, file, batchCtx);
      };

      handle.fallbackTimer = window.setTimeout(() => {
        if (dc.readyState !== 'open' && !handle.signal.aborted) {
          fallbackToPipe();
        }
      }, RTC_CONNECT_TIMEOUT_MS);

      pc.onicecandidate = (ev) => {
        if (ev.candidate && !handle.signal.aborted) {
          sendDirectSignal(peerId, {
            kind: 'ice',
            sessionId,
            candidate: ev.candidate.toJSON(),
          });
        }
      };

      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'failed' && !handle.signal.aborted) {
          fallbackToPipe();
        }
      };

      dc.onopen = () => {
        registry.clearFallbackTimer(transferId);
        if (handle.signal.aborted || fellBack) return;
        updateOutgoingPeer(peerId, (prev) =>
          prev.activeTransferId === transferId ? { ...prev, transport: 'p2p' } : prev
        );
        void withTransferGuard(() =>
          streamFileOverDataChannel({
            pc,
            dc,
            file,
            signal: handle.signal,
            fileId: batchCtx.fileId,
            relativePath: batchCtx.relativePath,
            channelClosedMessage: t('directDrop.p2pChannelClosed'),
            onProgress: ({ transferred, speedBps, etaSecs }) => {
              if (handle.signal.aborted) return;
              updateOutgoingPeer(peerId, (prev) => {
                if (prev.activeTransferId !== transferId) return prev;
                return {
                  ...prev,
                  speedBps,
                  etaSecs,
                  rows: prev.rows.map((row) =>
                    row.fileId === batchCtx.fileId ? { ...row, transferred } : row
                  ),
                };
              });
            },
          })
        )
          .then(() => {
            if (handle.signal.aborted) return;
            completeOutgoingFile(peerId, transferId, batchCtx.fileId, 'p2p');
          })
          .catch((err) => {
            if (handle.signal.aborted || isAbortError(err)) return;
            fallbackToPipe();
          });
      };

      try {
        const offer = await pc.createOffer();
        if (handle.signal.aborted) return;
        await pc.setLocalDescription(offer);
        if (handle.signal.aborted) return;
        sendDirectSignal(peerId, {
          kind: 'rtc_offer',
          sessionId,
          sdp: offer,
        });
      } catch {
        fallbackToPipe();
      }
    },
    [completeOutgoingFile, getTransportRegistry, sendDirectSignal, startOutgoingPipeUpload, t, updateOutgoingPeer]
  );

  const sendNextRowForPeer = useCallback(
    (peerId: string): boolean => {
      const session = outgoingSessionsRef.current[peerId];
      if (!session) return false;
      const nextRow = findNextQueuedRow(session.rows);
      if (!nextRow || !nextRow.file) {
        const prog = summarizeBatchProgress(session.rows);
        updateOutgoingPeer(peerId, (prev) => ({
          ...prev,
          status: prog.failedCount > 0 ? 'failed' : 'completed',
          activeFileId: '',
          activeTransferId: null,
          activeSessionId: '',
          activePipeId: '',
          error:
            prog.failedCount > 0
              ? `${prog.failedCount} ${prog.failedCount === 1 ? 'file' : 'files'} failed. Retry failed items below.`
              : undefined,
          errorLang: prog.failedCount > 0 ? getDeferredEnglishLang(locale) : undefined,
        }));
        pumpQueuedPeersRef.current();
        return false;
      }

      const activeRows = session.rows.filter((r) => r.status !== 'skipped');
      const batchIndex = Math.max(1, activeRows.findIndex((r) => r.fileId === nextRow.fileId) + 1);
      const batchTotal = Math.max(1, activeRows.length);
      const transferId = makeOpaqueId('tx');
      const sessionId = makeOpaqueId('dd');
      const batchCtx: PipeBatchContext = {
        batchId: session.batchId,
        fileId: nextRow.fileId,
        relativePath: nextRow.relativePath,
        batchIndex,
        batchTotal,
      };

      activeOutgoingTransfersRef.current.set(transferId, {
        peerId,
        fileId: nextRow.fileId,
        file: nextRow.file,
        batchCtx,
      });

      updateOutgoingPeer(peerId, (prev) => ({
        ...prev,
        status: 'transferring',
        activeFileId: nextRow.fileId,
        activeTransferId: transferId,
        activeSessionId: sessionId,
        activePipeId: '',
        error: undefined,
        errorLang: undefined,
        rows: prev.rows.map((row) =>
          row.fileId === nextRow.fileId
            ? { ...row, status: 'sending', transferred: 0, error: undefined }
            : row
        ),
      }));

      if (session.negotiated && (session.receiverIsMobile || nextRow.size >= PIPE_DIRECT_MIN_BYTES)) {
        void startOutgoingPipeUpload(peerId, transferId, nextRow.file, batchCtx);
        return true;
      }

      const sent = sendDirectSignal(peerId, {
        kind: 'invite',
        sessionId,
        name: nextRow.name,
        relativePath: nextRow.relativePath,
        fileId: nextRow.fileId,
        size: nextRow.size,
        mime: nextRow.mime,
        batchId: session.batchId,
        batchIndex,
        batchTotal,
      });
      if (!sent) {
        failOutgoingFile(peerId, transferId, nextRow.fileId, t('directDrop.wsDisconnected'));
        return false;
      }

      const registry = getTransportRegistry();
      const handle = registry.getOrCreate(transferId);
      registry.clearInviteTimer(transferId);
      handle.inviteTimer = setTimeout(() => {
        handle.inviteTimer = null;
        if (handle.signal.aborted) return;
        const latest = outgoingSessionsRef.current[peerId];
        if (!latest || latest.activeTransferId !== transferId) return;
        const timeoutMsg = t('directDrop.inviteTimeout', { peerName: latest.peerName });
        failOutgoingFile(peerId, transferId, nextRow.fileId, timeoutMsg);
      }, INVITE_ACCEPT_TIMEOUT_MS);
      return true;
    },
    [failOutgoingFile, getTransportRegistry, locale, sendDirectSignal, startOutgoingPipeUpload, t, updateOutgoingPeer]
  );

  const pumpQueuedPeers = useCallback(() => {
    const nextPeerIds = selectNextQueuedPeerIds(
      outgoingSessionsRef.current,
      MAX_CONCURRENT_FANOUT_PEERS
    );
    for (const peerId of nextPeerIds) {
      sendNextRowForPeer(peerId);
    }
  }, [sendNextRowForPeer]);

  useEffect(() => {
    sendNextRowForPeerRef.current = sendNextRowForPeer;
    pumpQueuedPeersRef.current = pumpQueuedPeers;
  }, [pumpQueuedPeers, sendNextRowForPeer]);

  const sendOfferForOutgoingPeer = useCallback(
    (peerSession: OutgoingPeerBatchSession) => {
      const { peerId, batchId, sessionId, folderName, rows } = peerSession;
      const totalSize = rows.reduce((acc, r) => acc + r.size, 0);
      const sent = sendDirectSignal(peerId, {
        kind: 'batch_offer',
        batchId,
        sessionId,
        folderName: folderName || undefined,
        files: toBatchManifest(rows),
        totalSize,
      });
      if (!sent) {
        updateOutgoingPeer(peerId, (prev) =>
          markPeerSessionFailed(prev, t('directDrop.wsDisconnected'))
        );
        return false;
      }

      clearPeerBatchAckTimer(peerId);
      const timer = window.setTimeout(() => {
        peerBatchAckTimersRef.current.delete(peerId);
        const latest = outgoingSessionsRef.current[peerId];
        if (!latest || latest.batchId !== batchId || latest.negotiated || latest.status !== 'offering') {
          return;
        }
        const canStartNow =
          countActiveStreamingPeers(outgoingSessionsRef.current) < MAX_CONCURRENT_FANOUT_PEERS;
        updateOutgoingPeer(peerId, (prev) => ({
          ...prev,
          legacyFallback: true,
          status: canStartNow ? 'transferring' : 'queued',
        }));
        if (canStartNow) {
          sendNextRowForPeerRef.current(peerId);
        } else {
          pumpQueuedPeersRef.current();
        }
      }, BATCH_OFFER_ACK_TIMEOUT_MS);
      peerBatchAckTimersRef.current.set(peerId, timer);
      return true;
    },
    [clearPeerBatchAckTimer, sendDirectSignal, t, updateOutgoingPeer]
  );

  const startMultiBatchSend = useCallback(
    (recipients: DirectBatchRecipient[], items: DirectBatchComposerItem[]) => {
      const validItems = items.filter((item) => Boolean(item?.file));
      if (recipients.length === 0 || validItems.length === 0) return;

      closeComposerOnly();

      const now = Date.now();
      const createdSessions: OutgoingPeerBatchSession[] = [];
      for (let i = 0; i < recipients.length; i += 1) {
        const recipient = recipients[i];
        teardownPeerTransport(recipient.peerId);
        const session = createOutgoingPeerSession({
          peerId: recipient.peerId,
          peerName: recipient.peerName,
          batchId: makeOpaqueId('batch'),
          sessionId: makeOpaqueId('dd'),
          items: validItems,
          createdAt: now + i,
        });
        createdSessions.push(session);
      }

      updateOutgoingSessions((prev) => {
        const next = { ...prev };
        for (const session of createdSessions) {
          next[session.peerId] = session;
        }
        return next;
      });

      for (const session of createdSessions) {
        sendOfferForOutgoingPeer(session);
      }
    },
    [closeComposerOnly, sendOfferForOutgoingPeer, teardownPeerTransport, updateOutgoingSessions]
  );

  const completeSenderTransfer = useCallback(
    ({
      transferId,
      file,
      speedBps,
      transport,
      transferred,
      total,
      batchCtx,
    }: {
      transferId: string;
      file: File;
      speedBps: number;
      transport: 'pipe' | 'p2p';
      transferred?: number;
      total?: number;
      batchCtx?: PipeBatchContext | null;
    }): boolean => {
      if (completedSenderTransferIdRef.current === transferId) {
        return false;
      }
      const latest = stateRef.current;
      if (
        latest.phase === 'idle' ||
        !isActiveTransferPhase(latest.phase) ||
        latest.role !== 'sending' ||
        latest.transferId !== transferId
      ) {
        return false;
      }
      completedSenderTransferIdRef.current = transferId;
      if (serverPipeSpeedRef.current?.transferId === transferId) {
        serverPipeSpeedRef.current = null;
      }
      if (batchCtx && batchStateRef.current.phase === 'transferring') {
        dispatch({
          type: 'COMPLETE',
          transferId,
          transferred: transferred !== undefined && transferred >= 0 ? transferred : file.size,
          total: total !== undefined && total > 0 ? total : file.size,
          speedBps,
          hasMoreInBatch: false,
        });
        return true;
      }
      const q = queueRef.current;
      const batchCount = q && q.files.length > 1 ? q.files.length : 0;
      const queuedNext = advanceSendQueue();
      dispatch({
        type: 'COMPLETE',
        transferId,
        transferred: transferred !== undefined && transferred >= 0 ? transferred : file.size,
        total: total !== undefined && total > 0 ? total : file.size,
        speedBps,
        hasMoreInBatch: queuedNext,
      });
      if (!queuedNext) {
        if (transport === 'pipe') {
          showToast(
            batchCount > 1
              ? t('directDrop.sentFilesRelay', { count: batchCount })
              : t('directDrop.sentFileRelay', { filename: file.name }),
            'success'
          );
        } else {
          showToast(
            batchCount > 1
              ? t('directDrop.sentFilesP2p', { count: batchCount })
              : t('directDrop.sentFileP2p', { filename: file.name }),
            'success'
          );
        }
      }
      return true;
    },
    [advanceSendQueue, showToast, t]
  );

  const pipeSenderTransferId =
    state.phase === 'transferring_pipe' && state.role === 'sending' ? state.transferId : null;

  useEffect(() => {
    if (!pipeSenderTransferId) return;
    const current = stateRef.current;
    const file = sendFileRef.current;
    if (
      !file ||
      current.phase !== 'transferring_pipe' ||
      current.role !== 'sending' ||
      current.transferId !== pipeSenderTransferId
    ) {
      return;
    }

    const registry = getTransportRegistry();
    registry.teardownP2P(pipeSenderTransferId);
    const handle = registry.getOrCreate(pipeSenderTransferId);
    const batchCtx = activeBatchCtxRef.current;
    const startedAt = performance.now();
    let lastUiTick = 0;

    void (async () => {
      try {
        const uploadResult = await withTransferGuard(async () => {
          const offerRes = await fetch(serverUrl('/api/direct-pipe/offer'), {
            method: 'POST',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              targetId: current.peerId,
              filename: file.name,
              relativePath: batchCtx?.relativePath || undefined,
              size: file.size,
              contentType: file.type || 'application/octet-stream',
              senderName: myDeviceName,
              batchId: batchCtx?.batchId || (current.batchTotal > 1 ? current.batchId : undefined),
              fileId: batchCtx?.fileId || undefined,
              batchIndex: batchCtx?.batchIndex || (current.batchTotal > 1 ? current.batchIndex : undefined),
              batchTotal: batchCtx?.batchTotal || (current.batchTotal > 1 ? current.batchTotal : undefined),
            }),
            signal: handle.signal,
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
          if (handle.signal.aborted) {
            void fetch(serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/decline?reason=canceled`), {
              method: 'POST',
              headers: getAuthHeaders(),
            });
            return {};
          }
          dispatch({ type: 'SET_PIPE_ID', transferId: pipeSenderTransferId, pipeId });

          return await new Promise<PipeUploadResponse>((resolve, reject) => {
            if (handle.signal.aborted) {
              reject(new Error('aborted'));
              return;
            }
            const xhr = new XMLHttpRequest();
            handle.xhr = xhr;
            xhr.open('POST', serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/upload`), true);
            const headers = getAuthHeaders({
              'Content-Type': file.type || 'application/octet-stream',
            });
            for (const [k, v] of Object.entries(headers)) {
              xhr.setRequestHeader(k, v);
            }
            xhr.upload.onprogress = (ev) => {
              if (handle.signal.aborted) return;
              const now = performance.now();
              if (now - lastUiTick < PROGRESS_THROTTLE_MS && ev.loaded < file.size) {
                return;
              }
              lastUiTick = now;
              const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
              const transferred = Math.min(file.size, ev.loaded);
              const speedBps = ev.loaded / elapsedSec;
              if (batchCtx && batchStateRef.current.phase === 'transferring') {
                dispatchBatch({
                  type: 'ROW_PROGRESS',
                  fileId: batchCtx.fileId,
                  transferred,
                });
              }
              dispatch({
                type: 'PROGRESS',
                transferId: pipeSenderTransferId,
                transferred,
                speedBps,
                etaSecs: calcEta(file.size, transferred, speedBps),
                source: 'client_pipe',
              });
            };
            xhr.onload = () => {
              if (handle.xhr === xhr) handle.xhr = null;
              if (xhr.status >= 200 && xhr.status < 300) {
                let parsed: PipeUploadResponse = {};
                if (xhr.responseText) {
                  try {
                    const data = JSON.parse(xhr.responseText) as Record<string, unknown>;
                    if (data && typeof data === 'object') {
                      parsed = {
                        bytes: typeof data.bytes === 'number' ? data.bytes : undefined,
                        transferred:
                          typeof data.transferred === 'number' ? data.transferred : undefined,
                        total: typeof data.total === 'number' ? data.total : undefined,
                        speedBps: typeof data.speedBps === 'number' ? data.speedBps : undefined,
                      };
                    }
                  } catch {
                    // ignore non-JSON body from legacy servers
                  }
                }
                resolve(parsed);
              } else {
                let serverError = '';
                if (xhr.responseText) {
                  try {
                    const data = JSON.parse(xhr.responseText) as { error?: unknown };
                    if (typeof data?.error === 'string' && data.error.trim()) {
                      serverError = data.error.trim();
                    }
                  } catch {
                    // ignore non-JSON error body
                  }
                }
                reject(
                  serverError
                    ? new Error(serverError)
                    : new LocalizedDirectDropError(
                        t('directDrop.relayStreamFailed', { status: xhr.status })
                      )
                );
              }
            };
            xhr.onerror = () => {
              if (handle.xhr === xhr) handle.xhr = null;
              reject(new LocalizedDirectDropError(t('directDrop.relayNetworkError')));
            };
            xhr.onabort = () => {
              if (handle.xhr === xhr) handle.xhr = null;
              reject(new Error('aborted'));
            };
            xhr.send(file);
          });
        });

        if (handle.signal.aborted) return;
        const totalSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
        const recordedSpeed =
          serverPipeSpeedRef.current?.transferId === pipeSenderTransferId
            ? serverPipeSpeedRef.current.speedBps
            : null;
        const speedBps =
          uploadResult.speedBps !== undefined && uploadResult.speedBps > 0
            ? uploadResult.speedBps
            : resolveLiveRelayFinalSpeed(
                stateRef.current,
                pipeSenderTransferId,
                recordedSpeed,
                file.size / totalSec
              );
        completeSenderTransfer({
          transferId: pipeSenderTransferId,
          file,
          speedBps,
          transport: 'pipe',
          transferred: uploadResult.transferred,
          total: uploadResult.total,
          batchCtx,
        });
      } catch (err) {
        if (handle.signal.aborted || isAbortError(err) || (err instanceof Error && err.message === 'aborted')) {
          return;
        }
        const isLocalized = err instanceof LocalizedDirectDropError;
        const hasRawMessage = !isLocalized && err instanceof Error && err.message.trim().length > 0;
        const msg = isLocalized
          ? err.message
          : hasRawMessage
            ? err.message
            : t('directDrop.transferFailed');
        const errorLang = hasRawMessage ? getDeferredEnglishLang(locale) : undefined;
        dispatch({ type: 'TRANSPORT_ERROR', transferId: pipeSenderTransferId, error: msg, errorLang });
        clearQueueTimer();
        sendFileRef.current = null;
        queueRef.current = null;
      }
    })();
  }, [
    clearQueueTimer,
    completeSenderTransfer,
    dispatchBatch,
    getTransportRegistry,
    locale,
    myDeviceName,
    pipeSenderTransferId,
    t,
  ]);

  const beginSenderWebRTC = useCallback(
    async (
      transferId: string,
      sessionId: string,
      peerId: string,
      file: File,
      batchCtx?: PipeBatchContext | null
    ) => {
      if (typeof RTCPeerConnection === 'undefined') {
        dispatch({ type: 'FALLBACK_TO_PIPE', transferId });
        return;
      }
      const registry = getTransportRegistry();
      registry.teardownP2P(transferId);
      const handle = registry.getOrCreate(transferId);
      if (handle.signal.aborted) return;

      const pc = new RTCPeerConnection({ iceServers: [] });
      handle.pc = pc;
      const dc = pc.createDataChannel('airbridge-direct', { ordered: true });
      dc.binaryType = 'arraybuffer';
      handle.dc = dc;

      handle.fallbackTimer = window.setTimeout(() => {
        if (dc.readyState !== 'open' && !handle.signal.aborted) {
          dispatch({ type: 'FALLBACK_TO_PIPE', transferId });
        }
      }, RTC_CONNECT_TIMEOUT_MS);

      pc.onicecandidate = (ev) => {
        if (ev.candidate && !handle.signal.aborted) {
          sendDirectSignal(peerId, {
            kind: 'ice',
            sessionId,
            candidate: ev.candidate.toJSON(),
          });
        }
      };

      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'failed' && !handle.signal.aborted) {
          dispatch({ type: 'FALLBACK_TO_PIPE', transferId });
        }
      };

      dc.onopen = () => {
        registry.clearFallbackTimer(transferId);
        if (handle.signal.aborted) return;
        dispatch({ type: 'P2P_OPEN', transferId });
        void withTransferGuard(() =>
          streamFileOverDataChannel({
            pc,
            dc,
            file,
            signal: handle.signal,
            fileId: batchCtx?.fileId,
            relativePath: batchCtx?.relativePath,
            channelClosedMessage: t('directDrop.p2pChannelClosed'),
            onProgress: ({ transferred, speedBps, etaSecs }) => {
              if (handle.signal.aborted) return;
              if (batchCtx && batchStateRef.current.phase === 'transferring') {
                dispatchBatch({
                  type: 'ROW_PROGRESS',
                  fileId: batchCtx.fileId,
                  transferred,
                });
              }
              dispatch({
                type: 'PROGRESS',
                transferId,
                transferred,
                speedBps,
                etaSecs,
                source: 'p2p',
              });
            },
          })
        )
          .then(({ speedBps }) => {
            if (handle.signal.aborted) return;
            completeSenderTransfer({
              transferId,
              file,
              speedBps,
              transport: 'p2p',
              batchCtx,
            });
          })
          .catch((err) => {
            if (handle.signal.aborted || isAbortError(err)) return;
            dispatch({ type: 'FALLBACK_TO_PIPE', transferId });
          });
      };

      try {
        const offer = await pc.createOffer();
        if (handle.signal.aborted) return;
        await pc.setLocalDescription(offer);
        if (handle.signal.aborted) return;
        sendDirectSignal(peerId, {
          kind: 'rtc_offer',
          sessionId,
          sdp: offer,
        });
      } catch {
        if (!handle.signal.aborted) {
          dispatch({ type: 'FALLBACK_TO_PIPE', transferId });
        }
      }
    },
    [completeSenderTransfer, dispatchBatch, getTransportRegistry, sendDirectSignal, t]
  );

  useEffect(() => {
    if (!composerRequest || composerRequest.nonce === lastHandledComposerNonceRef.current) {
      return;
    }
    lastHandledComposerNonceRef.current = composerRequest.nonce;
    const req = composerRequest;
    const normalized = normalizeComposerRecipients(req);
    window.queueMicrotask(() => {
      if (normalized.length > 0) {
        setComposerItems(req.items);
        setDeliveryMode('direct');
        setIsComposerDragOver(false);
        setComposerRecipients(normalized);
      }
      onClearComposerRequest?.();
    });
  }, [composerRequest, onClearComposerRequest]);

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
    const handleDirectEventDetail = (data: Record<string, unknown>) => {
      const type = String(data.type || '');
      const cur = stateRef.current;
      const curBatch = batchStateRef.current;

      if (type === 'direct_signal_error') {
        const targetId = String(data.targetId || '');
        const targetPeer = targetId ? outgoingSessionsRef.current[targetId] : undefined;
        if (targetPeer) {
          teardownPeerTransport(targetId);
          updateOutgoingPeer(targetId, (prev) =>
            markPeerSessionFailed(prev, t('directDrop.peerOffline'))
          );
          pumpQueuedPeersRef.current();
          return;
        }
        clearQueueTimer();
        clearBatchAckTimer();
        clearBatchAcceptTimer();
        sendFileRef.current = null;
        queueRef.current = null;
        if (cur.phase !== 'idle' && isActiveTransferPhase(cur.phase)) {
          dispatch({
            type: 'TRANSPORT_ERROR',
            transferId: cur.transferId,
            error: t('directDrop.peerOffline'),
            errorLang: undefined,
          });
        }
        if (curBatch.phase !== 'idle') {
          dispatchBatch({
            type: 'SIGNAL_ERROR',
            error: t('directDrop.peerOffline'),
            errorLang: undefined,
          });
        }
        return;
      }

      if (type === 'direct_pipe_progress') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId) return;
        const outgoingPeer = findPeerSessionByPipeId(outgoingSessionsRef.current, pipeId);
        if (outgoingPeer) {
          const transferred = Number(data.transferred) || 0;
          const total = Number(data.total) || 0;
          const speedBps = Number(data.speedBps) || 0;
          const etaSecs = Number(data.etaSecs) || calcEta(total, transferred, speedBps);
          const fileId = typeof data.fileId === 'string' ? data.fileId : outgoingPeer.activeFileId;
          updateOutgoingPeer(outgoingPeer.peerId, (prev) => ({
            ...prev,
            speedBps,
            etaSecs,
            rows: fileId
              ? prev.rows.map((row) => (row.fileId === fileId ? { ...row, transferred } : row))
              : prev.rows,
          }));
          return;
        }
        if (cur.phase !== 'transferring_pipe' || cur.pipeId !== pipeId) return;
        const transferred = Number(data.transferred) || 0;
        const total = Number(data.total) || 0;
        const speedBps = Number(data.speedBps) || 0;
        const etaSecs = Number(data.etaSecs) || calcEta(total, transferred, speedBps);
        const fileId = typeof data.fileId === 'string' ? data.fileId : activeBatchFileIdRef.current;
        if (curBatch.phase === 'transferring' && fileId) {
          dispatchBatch({ type: 'ROW_PROGRESS', fileId, transferred });
        }
        dispatch({
          type: 'PROGRESS',
          transferId: cur.transferId,
          transferred,
          total: total > 0 ? total : undefined,
          speedBps,
          etaSecs,
          source: 'server_pipe',
        });
        return;
      }

      if (type === 'direct_pipe_done') {
        const pipeId = String(data.pipeId || '');
        const transferred = Number(data.transferred) || 0;
        const total = Number(data.total) || 0;
        const speedBps = Number(data.speedBps) || 0;
        const outgoingPeer = findPeerSessionByPipeId(outgoingSessionsRef.current, pipeId);
        if (outgoingPeer) {
          if (outgoingPeer.activeTransferId && speedBps > 0) {
            peerServerPipeSpeedRef.current.set(outgoingPeer.peerId, {
              transferId: outgoingPeer.activeTransferId,
              speedBps,
            });
          }
          return;
        }
        const fileId = typeof data.fileId === 'string' ? data.fileId : activeBatchFileIdRef.current;
        const resolution = resolveDirectPipeDone(cur, { pipeId, transferred, total, speedBps });
        if (resolution.kind === 'complete_receiver') {
          dispatch(resolution.action);
          if (curBatch.phase === 'transferring' && curBatch.role === 'receiving' && fileId) {
            dispatchBatch({ type: 'COMPLETE_ROW', fileId });
          }
        } else if (resolution.kind === 'record_sender_speed') {
          serverPipeSpeedRef.current = {
            transferId: resolution.action.transferId,
            speedBps: resolution.speedBps,
          };
          dispatch(resolution.action);
        }
        return;
      }

      if (type === 'direct_pipe_error') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId) return;
        const rawError = typeof data.error === 'string' ? data.error.trim() : '';
        const errMsg = rawError || t('directDrop.transferInterrupted');
        const errorLang = rawError ? getDeferredEnglishLang(locale) : undefined;
        const outgoingPeer = findPeerSessionByPipeId(outgoingSessionsRef.current, pipeId);
        if (outgoingPeer) {
          const fileId = typeof data.fileId === 'string' ? data.fileId : outgoingPeer.activeFileId;
          failOutgoingFile(outgoingPeer.peerId, outgoingPeer.activeTransferId, fileId, errMsg, errorLang);
          return;
        }
        if (cur.phase !== 'transferring_pipe' || cur.pipeId !== pipeId) return;
        const fileId = typeof data.fileId === 'string' ? data.fileId : activeBatchFileIdRef.current;
        dispatch({
          type: 'TRANSPORT_ERROR',
          transferId: cur.transferId,
          error: errMsg,
          errorLang,
        });
        if (curBatch.phase === 'transferring' && fileId) {
          dispatchBatch({
            type: 'FAIL_ROW',
            fileId,
            error: errMsg,
            errorLang,
          });
          return;
        }
        clearQueueTimer();
        sendFileRef.current = null;
        queueRef.current = null;
        return;
      }

      if (type === 'direct_pipe_offer') {
        const offer = data.offer as DirectPipeOffer | undefined;
        const downloadToken = typeof data.downloadToken === 'string' ? data.downloadToken : undefined;
        if (!offer?.pipeId) return;
        const batchMatches = Boolean(offer.batchId && offer.batchId === acceptedBatchIdRef.current);
        const trusted = isAutoAcceptPeer(offer.senderId);
        const senderName = offer.senderName || t('directDrop.lanDevice');
        const localizedOffer: DirectPipeOffer = { ...offer, senderName };

        if (batchMatches && curBatch.phase === 'transferring' && offer.fileId) {
          activeBatchFileIdRef.current = offer.fileId;
          dispatchBatch({ type: 'START_ROW_TRANSFER', fileId: offer.fileId });
          const alreadyReceivingFromPeer =
            (cur.phase === 'negotiating' || cur.phase === 'transferring_p2p') &&
            cur.role === 'receiving' &&
            cur.peerId === offer.senderId;
          if (alreadyReceivingFromPeer) {
            getTransportRegistry().teardownP2P(cur.transferId);
          }
          const transferId = alreadyReceivingFromPeer ? cur.transferId : makeOpaqueId('tx');
          startNativePipeDownload(localizedOffer, downloadToken);
          dispatch({
            type: 'RECEIVE_PIPE_OFFER',
            transferId,
            offer: localizedOffer,
            downloadToken,
            autoAccept: true,
            trusted: curBatch.autoAccepted || trusted,
          });
          return;
        }

        // Legacy single-file direct_pipe_offer handling
        dispatchBatch({ type: 'RESET' });
        activeBatchFileIdRef.current = '';
        activeBatchCtxRef.current = null;

        const alreadyReceivingFromPeer =
          (cur.phase === 'negotiating' || cur.phase === 'transferring_p2p') &&
          cur.role === 'receiving' &&
          cur.peerId === offer.senderId;
        const autoAccept = alreadyReceivingFromPeer || batchMatches || trusted;

        if (alreadyReceivingFromPeer) {
          getTransportRegistry().teardownP2P(cur.transferId);
        }

        const transferId = alreadyReceivingFromPeer ? cur.transferId : makeOpaqueId('tx');
        if (autoAccept) {
          startNativePipeDownload(localizedOffer, downloadToken);
          if (trusted && !alreadyReceivingFromPeer) {
            showToast(
              t('directDrop.autoAcceptingToast', { filename: offer.filename, peerName: senderName }),
              'info'
            );
          } else {
            showToast(t('directDrop.downloadingToDevice', { filename: offer.filename }), 'info');
          }
        } else {
          setAlwaysAcceptChecked(false);
        }
        dispatch({
          type: 'RECEIVE_PIPE_OFFER',
          transferId,
          offer: localizedOffer,
          downloadToken,
          autoAccept,
          trusted,
        });
        return;
      }

      if (type === 'direct_pipe_declined') {
        const pipeId = String(data.pipeId || '');
        const reason =
          data.reason === 'canceled' || data.reason === 'sender_canceled'
            ? t('directDrop.transferInterrupted')
            : t('directDrop.receiverDeclined');
        const outgoingPeer = findPeerSessionByPipeId(outgoingSessionsRef.current, pipeId);
        if (outgoingPeer) {
          const fileId = typeof data.fileId === 'string' ? data.fileId : outgoingPeer.activeFileId;
          failOutgoingFile(outgoingPeer.peerId, outgoingPeer.activeTransferId, fileId, reason);
          return;
        }
        if (cur.phase !== 'idle' && (!pipeId || !cur.pipeId || cur.pipeId === pipeId)) {
          getTransportRegistry().teardown(cur.transferId);
          dispatch({
            type: 'PEER_CANCEL',
            transferId: cur.transferId,
            pipeId: pipeId || undefined,
            reason,
          });
          clearQueueTimer();
          sendFileRef.current = null;
          showToast(reason, 'info');
          return;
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

      if (kind === 'batch_offer') {
        const batchId = String(sig.batchId || makeOpaqueId('batch'));
        const rawFiles = Array.isArray(sig.files) ? (sig.files as DirectBatchManifestItem[]) : [];
        if (rawFiles.length === 0) return;

        // Immediately acknowledge batch capability so sender cancels legacy fallback timer.
        sendDirectSignal(fromId, { kind: 'batch_ack', batchId, sessionId });

        const built = buildIncomingBatchRows(rawFiles);
        const folderName =
          typeof sig.folderName === 'string' && sig.folderName.trim()
            ? sig.folderName.trim()
            : built.folderName;
        const trusted = isAutoAcceptPeer(fromId);

        clearQueueTimer();
        clearBatchAckTimer();
        clearBatchAcceptTimer();
        if (cur.phase !== 'idle' && cur.transferId) {
          transportRegistryRef.current?.teardown(cur.transferId);
        }
        dispatch({ type: 'RESET' });
        activeBatchFileIdRef.current = '';
        activeBatchCtxRef.current = null;

        if (trusted) {
          const allIds = built.rows.map((r) => r.fileId);
          acceptedBatchIdRef.current = batchId;
          acceptedFileIdsRef.current = new Set(allIds);
          const next = dispatchBatch({
            type: 'RECEIVE_OFFER',
            batchId,
            sessionId,
            peerId: fromId,
            peerName: fromName,
            folderName,
            rows: built.rows,
            autoAccept: true,
          });
          sendDirectSignal(fromId, {
            kind: 'batch_accept',
            batchId,
            sessionId,
            acceptedFileIds: allIds,
            mobile: isMobileDevice(),
          });
          showToast(
            t('directDrop.autoAcceptingBatchToast', {
              count: next.phase !== 'idle' ? next.rows.length : built.rows.length,
              peerName: fromName,
            }),
            'info'
          );
          return;
        }

        acceptedBatchIdRef.current = '';
        acceptedFileIdsRef.current = new Set();
        setAlwaysAcceptChecked(false);
        dispatchBatch({
          type: 'RECEIVE_OFFER',
          batchId,
          sessionId,
          peerId: fromId,
          peerName: fromName,
          folderName,
          rows: built.rows,
          autoAccept: false,
        });
        return;
      }

      if (kind === 'batch_ack') {
        const batchId = String(sig.batchId || '');
        const outgoingPeer = findPeerSessionByBatchId(outgoingSessionsRef.current, batchId);
        if (outgoingPeer) {
          clearPeerBatchAckTimer(outgoingPeer.peerId);
          clearPeerBatchAcceptTimer(outgoingPeer.peerId);
          const nextPeer = updateOutgoingPeer(outgoingPeer.peerId, (prev) =>
            markPeerSessionAcked(prev)
          );
          if (nextPeer && nextPeer.status === 'awaiting_accept' && nextPeer.batchId === batchId) {
            const targetPeerId = nextPeer.peerId;
            const targetPeerName = nextPeer.peerName;
            const timer = window.setTimeout(() => {
              peerBatchAcceptTimersRef.current.delete(targetPeerId);
              const latest = outgoingSessionsRef.current[targetPeerId];
              if (
                !latest ||
                latest.batchId !== batchId ||
                latest.status !== 'awaiting_accept'
              ) {
                return;
              }
              updateOutgoingPeer(targetPeerId, (prev) =>
                markPeerSessionTimedOut(
                  prev,
                  t('directDrop.inviteTimeout', { peerName: targetPeerName })
                )
              );
              pumpQueuedPeersRef.current();
            }, INVITE_ACCEPT_TIMEOUT_MS);
            peerBatchAcceptTimersRef.current.set(targetPeerId, timer);
          }
        }
        return;
      }

      if (kind === 'batch_accept') {
        const batchId = String(sig.batchId || '');
        const outgoingPeer = findPeerSessionByBatchId(outgoingSessionsRef.current, batchId);
        if (!outgoingPeer) return;
        clearPeerBatchAckTimer(outgoingPeer.peerId);
        clearPeerBatchAcceptTimer(outgoingPeer.peerId);
        const acceptedIds = Array.isArray(sig.acceptedFileIds)
          ? sig.acceptedFileIds.map((id) => String(id))
          : [];
        const canStartNow =
          countActiveStreamingPeers(outgoingSessionsRef.current) < MAX_CONCURRENT_FANOUT_PEERS;
        updateOutgoingPeer(outgoingPeer.peerId, (prev) =>
          markPeerSessionAccepted(prev, acceptedIds, Boolean(sig.mobile), canStartNow)
        );
        if (acceptedIds.length === 0) {
          showToast(t('directDrop.peerSkippedAllFiles', { peerName: fromName }), 'info');
          pumpQueuedPeersRef.current();
          return;
        }
        if (canStartNow) {
          sendNextRowForPeerRef.current(outgoingPeer.peerId);
        } else {
          pumpQueuedPeersRef.current();
        }
        return;
      }

      if (kind === 'batch_decline') {
        const batchId = String(sig.batchId || '');
        const outgoingPeer = findPeerSessionByBatchId(outgoingSessionsRef.current, batchId);
        if (!outgoingPeer) return;
        teardownPeerTransport(outgoingPeer.peerId);
        const declinedMsg = t('directDrop.peerDeclined', { peerName: fromName });
        updateOutgoingPeer(outgoingPeer.peerId, (prev) =>
          markPeerSessionDeclined(prev, declinedMsg)
        );
        pumpQueuedPeersRef.current();
        return;
      }

      if (kind === 'batch_cancel') {
        const batchId = String(sig.batchId || '');
        const next = dispatchBatch({
          type: 'PEER_CANCEL',
          batchId: batchId || undefined,
          sessionId: sessionId || undefined,
          peerId: fromId,
        });
        if (next.phase === 'canceled') {
          resetAll();
          showToast(t('directDrop.transferInterrupted'), 'info');
        }
        return;
      }

      if (kind === 'invite') {
        const transferId = makeOpaqueId('tx');
        const batchId = typeof sig.batchId === 'string' ? sig.batchId : '';
        const fileId = typeof sig.fileId === 'string' ? sig.fileId : '';
        const batchIndex = Number(sig.batchIndex) || 0;
        const batchTotal = Number(sig.batchTotal) || 0;
        const filename = String(sig.name || 'transfer.bin');
        const size = Number(sig.size) || 0;
        const mime = String(sig.mime || 'application/octet-stream');
        const trusted = isAutoAcceptPeer(fromId);
        const batchMatches = Boolean(batchId && batchId === acceptedBatchIdRef.current);

        if (batchMatches && curBatch.phase === 'transferring' && fileId) {
          if (acceptedFileIdsRef.current.size > 0 && !acceptedFileIdsRef.current.has(fileId)) {
            sendDirectSignal(fromId, { kind: 'decline', sessionId, fileId });
            return;
          }
          activeBatchFileIdRef.current = fileId;
          dispatchBatch({ type: 'START_ROW_TRANSFER', fileId });
          dispatch({
            type: 'RECEIVE_INVITE',
            transferId,
            sessionId,
            peerId: fromId,
            peerName: fromName,
            filename,
            size,
            mime,
            batchId,
            batchIndex,
            batchTotal,
            autoAccept: true,
            trusted: curBatch.autoAccepted || trusted,
          });
          sendDirectSignal(fromId, {
            kind: 'accept',
            sessionId,
            fileId,
            mobile: isMobileDevice(),
          });
          return;
        }

        // Legacy single-file invite
        dispatchBatch({ type: 'RESET' });
        activeBatchFileIdRef.current = '';
        activeBatchCtxRef.current = null;

        const autoAccept = trusted || batchMatches;
        if (!autoAccept) {
          setAlwaysAcceptChecked(false);
        }
        dispatch({
          type: 'RECEIVE_INVITE',
          transferId,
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
        if (autoAccept) {
          sendDirectSignal(fromId, {
            kind: 'accept',
            sessionId,
            mobile: isMobileDevice(),
          });
          if (trusted) {
            showToast(t('directDrop.autoAcceptingToast', { filename, peerName: fromName }), 'info');
          }
        }
        return;
      }

      const outgoingBySession = findPeerSessionBySessionId(outgoingSessionsRef.current, sessionId);
      if (outgoingBySession && outgoingBySession.activeSessionId === sessionId) {
        const txId = outgoingBySession.activeTransferId;
        if (kind === 'cancel' || kind === 'decline') {
          const reason =
            kind === 'decline'
              ? t('directDrop.peerDeclined', { peerName: fromName })
              : t('directDrop.transferInterrupted');
          failOutgoingFile(
            outgoingBySession.peerId,
            txId,
            outgoingBySession.activeFileId,
            reason
          );
          return;
        }
        if (kind === 'accept' && txId) {
          getTransportRegistry().clearInviteTimer(txId);
          const activeMeta = activeOutgoingTransfersRef.current.get(txId);
          if (activeMeta) {
            const receiverIsMobile = Boolean(sig.mobile);
            if (receiverIsMobile || activeMeta.file.size >= PIPE_DIRECT_MIN_BYTES) {
              void startOutgoingPipeUpload(
                outgoingBySession.peerId,
                txId,
                activeMeta.file,
                activeMeta.batchCtx
              );
            } else {
              void beginOutgoingWebRTC(
                outgoingBySession.peerId,
                txId,
                sessionId,
                activeMeta.file,
                activeMeta.batchCtx
              );
            }
          }
          return;
        }
        if (kind === 'rtc_answer' && txId) {
          const sdp = sig.sdp as RTCSessionDescriptionInit | undefined;
          const handle = getTransportRegistry().get(txId);
          if (sdp && handle?.pc) {
            void (handle.pc as RTCPeerConnection).setRemoteDescription(sdp).catch(() => {});
          }
          return;
        }
        if (kind === 'ice' && txId) {
          const cand = sig.candidate as RTCIceCandidateInit | undefined;
          const handle = getTransportRegistry().get(txId);
          if (cand && handle?.pc) {
            void (handle.pc as RTCPeerConnection).addIceCandidate(cand).catch(() => {});
          }
          return;
        }
      }

      if (cur.phase === 'idle' || cur.sessionId !== sessionId) return;

      if (kind === 'cancel' || kind === 'decline') {
        getTransportRegistry().teardown(cur.transferId);
        const reason =
          kind === 'decline'
            ? t('directDrop.peerDeclined', { peerName: fromName })
            : t('directDrop.transferInterrupted');
        dispatch({
          type: 'PEER_CANCEL',
          transferId: cur.transferId,
          sessionId,
          reason,
        });
        clearQueueTimer();
        sendFileRef.current = null;
        if (curBatch.phase !== 'idle') {
          dispatchBatch({ type: 'RESET' });
        }
        showToast(reason, 'info');
        return;
      }

      if (kind === 'accept' && cur.phase === 'negotiating' && cur.role === 'sending' && sendFileRef.current) {
        getTransportRegistry().clearInviteTimer(cur.transferId);
        const file = sendFileRef.current;
        const receiverIsMobile = Boolean(sig.mobile);
        const batchCtx = activeBatchCtxRef.current;
        if (receiverIsMobile || file.size >= PIPE_DIRECT_MIN_BYTES) {
          dispatch({ type: 'FALLBACK_TO_PIPE', transferId: cur.transferId });
        } else {
          void beginSenderWebRTC(cur.transferId, sessionId, fromId, file, batchCtx);
        }
        return;
      }

      if (kind === 'rtc_offer' && cur.phase === 'negotiating' && cur.role === 'receiving') {
        const sdp = sig.sdp as RTCSessionDescriptionInit | undefined;
        if (!sdp || typeof RTCPeerConnection === 'undefined') return;
        const registry = getTransportRegistry();
        registry.teardownP2P(cur.transferId);
        const handle = registry.getOrCreate(cur.transferId);
        const transferId = cur.transferId;

        const pc = new RTCPeerConnection({ iceServers: [] });
        handle.pc = pc;
        pc.onicecandidate = (ev) => {
          if (ev.candidate && !handle.signal.aborted) {
            sendDirectSignal(fromId, { kind: 'ice', sessionId, candidate: ev.candidate.toJSON() });
          }
        };
        pc.oniceconnectionstatechange = () => {
          if (
            !handle.signal.aborted &&
            (pc.iceConnectionState === 'failed' ||
              pc.iceConnectionState === 'disconnected' ||
              pc.iceConnectionState === 'closed')
          ) {
            recvChunksRef.current = [];
            const interruptedMsg = t('directDrop.transferInterrupted');
            dispatch({
              type: 'TRANSPORT_ERROR',
              transferId,
              error: interruptedMsg,
              errorLang: undefined,
            });
            if (batchStateRef.current.phase === 'transferring' && activeBatchFileIdRef.current) {
              const targetFileId = activeBatchFileIdRef.current;
              dispatchBatch({
                type: 'FAIL_ROW',
                fileId: targetFileId,
                error: interruptedMsg,
                errorLang: undefined,
              });
            }
          }
        };
        pc.ondatachannel = (ev) => {
          handle.dc = ev.channel;
          attachReceiverChannelHandlers({
            dc: ev.channel,
            pc,
            signal: handle.signal,
            recvChunksRef,
            onOpen: () => {
              dispatch({ type: 'P2P_OPEN', transferId });
            },
            onMeta: (meta) => {
              const targetFileId = meta.fileId || activeBatchFileIdRef.current || undefined;
              if (targetFileId && batchStateRef.current.phase === 'transferring') {
                activeBatchFileIdRef.current = targetFileId;
                dispatchBatch({ type: 'START_ROW_TRANSFER', fileId: targetFileId });
              }
              dispatch({
                type: 'UPDATE_META',
                transferId,
                filename: meta.name,
                size: meta.size,
                mime: meta.mime,
              });
            },
            onProgress: ({ transferred, speedBps, etaSecs }) => {
              const targetFileId = activeBatchFileIdRef.current;
              if (targetFileId && batchStateRef.current.phase === 'transferring') {
                dispatchBatch({ type: 'ROW_PROGRESS', fileId: targetFileId, transferred });
              }
              dispatch({
                type: 'PROGRESS',
                transferId,
                transferred,
                speedBps,
                etaSecs,
                source: 'p2p',
              });
            },
            onComplete: ({ chunks, meta, speedBps }) => {
              const blob = new Blob(chunks, { type: meta.mime });
              triggerDownload(blob, meta.name);
              dispatch({
                type: 'COMPLETE',
                transferId,
                transferred: meta.size,
                total: meta.size,
                speedBps,
              });
              const finishedFileId = meta.fileId || activeBatchFileIdRef.current;
              if (finishedFileId && batchStateRef.current.phase === 'transferring') {
                const next = dispatchBatch({ type: 'COMPLETE_ROW', fileId: finishedFileId });
                if (next.phase === 'completed') {
                  const prog = summarizeBatchProgress(next.rows);
                  showToast(
                    prog.doneCount > 1
                      ? t('directDrop.receivedFilesP2p', { count: prog.doneCount })
                      : t('directDrop.receivedFileP2p', { filename: meta.name }),
                    'success'
                  );
                }
              } else {
                showToast(t('directDrop.receivedFileP2p', { filename: meta.name }), 'success');
              }
              registry.teardown(transferId);
            },
            onTransportError: (error) => {
              const errorLang = getDeferredEnglishLang(locale);
              dispatch({
                type: 'TRANSPORT_ERROR',
                transferId,
                error,
                errorLang,
              });
              if (batchStateRef.current.phase === 'transferring' && activeBatchFileIdRef.current) {
                const targetFileId = activeBatchFileIdRef.current;
                dispatchBatch({
                  type: 'FAIL_ROW',
                  fileId: targetFileId,
                  error,
                  errorLang,
                });
              }
            },
          });
        };

        void pc
          .setRemoteDescription(sdp)
          .then(() => pc.createAnswer())
          .then(async (ans) => {
            if (handle.signal.aborted) return;
            await pc.setLocalDescription(ans);
            if (handle.signal.aborted) return;
            sendDirectSignal(fromId, { kind: 'rtc_answer', sessionId, sdp: ans });
          })
          .catch(() => {
            if (!handle.signal.aborted) {
              recvChunksRef.current = [];
              dispatch({
                type: 'TRANSPORT_ERROR',
                transferId,
                error: t('directDrop.transferFailed'),
                errorLang: undefined,
              });
            }
          });
        return;
      }

      if (kind === 'rtc_answer') {
        const sdp = sig.sdp as RTCSessionDescriptionInit | undefined;
        const handle = getTransportRegistry().get(cur.transferId);
        if (sdp && handle?.pc) {
          void (handle.pc as RTCPeerConnection).setRemoteDescription(sdp).catch(() => {});
        }
        return;
      }

      if (kind === 'ice') {
        const cand = sig.candidate as RTCIceCandidateInit | undefined;
        const handle = getTransportRegistry().get(cur.transferId);
        if (cand && handle?.pc) {
          void (handle.pc as RTCPeerConnection).addIceCandidate(cand).catch(() => {});
        }
      }
    };

    const onDirectEvent = (e: Event) => {
      const data = (e as CustomEvent<Record<string, unknown>>).detail;
      if (!data || typeof data !== 'object') return;
      handleDirectEventDetail(data);
    };

    window.addEventListener('airbridge_direct_event', onDirectEvent);
    const queuedEvents = consumeQueuedEvents?.() ?? [];
    for (const queuedDetail of queuedEvents) {
      if (queuedDetail && typeof queuedDetail === 'object') {
        handleDirectEventDetail(queuedDetail);
      }
    }
    return () => window.removeEventListener('airbridge_direct_event', onDirectEvent);
  }, [
    beginOutgoingWebRTC,
    beginSenderWebRTC,
    clearBatchAcceptTimer,
    clearBatchAckTimer,
    clearPeerBatchAcceptTimer,
    clearPeerBatchAckTimer,
    clearQueueTimer,
    consumeQueuedEvents,
    dispatchBatch,
    failOutgoingFile,
    getTransportRegistry,
    locale,
    resetAll,
    sendDirectSignal,
    showToast,
    startOutgoingPipeUpload,
    t,
    teardownPeerTransport,
    updateOutgoingPeer,
  ]);

  const handleAcceptIncoming = useCallback(() => {
    const curBatch = batchStateRef.current;
    if (
      curBatch.phase === 'awaiting_accept' &&
      curBatch.role === 'incoming' &&
      curBatch.rows.length > 0
    ) {
      if (alwaysAcceptChecked && curBatch.peerId) {
        setAutoAcceptPeer(curBatch.peerId, curBatch.peerName, true);
        showToast(t('directDrop.alwaysAcceptingToast', { peerName: curBatch.peerName }), 'success');
      }
      const selectedIds = curBatch.rows.filter((r) => r.selected).map((r) => r.fileId);
      if (selectedIds.length === 0) return;
      acceptedBatchIdRef.current = curBatch.batchId;
      acceptedFileIdsRef.current = new Set(selectedIds);
      dispatchBatch({
        type: 'ACCEPT_INCOMING',
        autoAccepted: alwaysAcceptChecked,
      });
      sendDirectSignal(curBatch.peerId, {
        kind: 'batch_accept',
        batchId: curBatch.batchId,
        sessionId: curBatch.sessionId,
        acceptedFileIds: selectedIds,
        mobile: isMobileDevice(),
      });
      return;
    }

    if (state.phase !== 'incoming') return;
    if (alwaysAcceptChecked && state.peerId) {
      setAutoAcceptPeer(state.peerId, state.peerName, true);
      showToast(t('directDrop.alwaysAcceptingToast', { peerName: state.peerName }), 'success');
    }
    if (state.batchId) {
      acceptedBatchIdRef.current = state.batchId;
    }
    if (state.pipeOffer) {
      startNativePipeDownload(state.pipeOffer, state.downloadToken);
      dispatch({
        type: 'ACCEPT_INCOMING',
        transferId: state.transferId,
        autoAccepted: alwaysAcceptChecked,
      });
      return;
    }
    dispatch({
      type: 'ACCEPT_INCOMING',
      transferId: state.transferId,
      autoAccepted: alwaysAcceptChecked,
    });
    sendDirectSignal(state.peerId, {
      kind: 'accept',
      sessionId: state.sessionId,
      mobile: isMobileDevice(),
    });
  }, [alwaysAcceptChecked, dispatchBatch, sendDirectSignal, showToast, state, t]);

  const handleDeclineIncoming = useCallback(() => {
    const curBatch = batchStateRef.current;
    if (curBatch.phase === 'awaiting_accept' && curBatch.role === 'incoming') {
      if (curBatch.peerId) {
        sendDirectSignal(curBatch.peerId, {
          kind: 'batch_decline',
          batchId: curBatch.batchId,
          sessionId: curBatch.sessionId,
        });
      }
      resetAll();
      return;
    }
    if (state.phase !== 'incoming') return;
    if (state.pipeOffer) {
      void fetch(serverUrl(`/api/direct-pipe/${encodeURIComponent(state.pipeOffer.pipeId)}/decline`), {
        method: 'POST',
        headers: getAuthHeaders(),
      });
    } else if (state.peerId) {
      sendDirectSignal(state.peerId, { kind: 'decline', sessionId: state.sessionId });
    }
    getTransportRegistry().teardown(state.transferId);
    setAlwaysAcceptChecked(false);
    dispatch({ type: 'USER_CANCEL', transferId: state.transferId, reason: 'declined' });
  }, [getTransportRegistry, resetAll, sendDirectSignal, state]);

  const handleCancelOrClose = useCallback(() => {
    clearQueueTimer();
    clearBatchAckTimer();
    clearBatchAcceptTimer();
    const curBatch = batchStateRef.current;

    if (curBatch.phase !== 'idle') {
      if (curBatch.role === 'incoming' && curBatch.phase === 'awaiting_accept') {
        handleDeclineIncoming();
        return;
      }
      if (isBatchCancellablePhase(curBatch.phase)) {
        if (curBatch.peerId) {
          sendDirectSignal(curBatch.peerId, {
            kind: 'batch_cancel',
            batchId: curBatch.batchId,
            sessionId: curBatch.sessionId,
          });
        }
        if (state.phase !== 'idle' && isActiveTransferPhase(state.phase)) {
          if (state.phase === 'transferring_pipe' || state.pipeId) {
            const pipeId = state.pipeId || state.pipeOffer?.pipeId;
            if (pipeId) {
              void fetch(
                serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/decline?reason=canceled`),
                {
                  method: 'POST',
                  headers: getAuthHeaders(),
                }
              );
            }
          } else if (state.peerId && state.sessionId) {
            sendDirectSignal(state.peerId, { kind: 'cancel', sessionId: state.sessionId });
          }
        }
      }
      resetAll();
      return;
    }

    if (state.phase === 'idle' || state.phase === 'canceled') {
      return;
    }
    if (state.phase === 'completed' || state.phase === 'failed') {
      sendFileRef.current = null;
      queueRef.current = null;
      serverPipeSpeedRef.current = null;
      setAlwaysAcceptChecked(false);
      dispatch({ type: 'RESET' });
      return;
    }
    if (state.phase === 'incoming') {
      handleDeclineIncoming();
      return;
    }

    sendFileRef.current = null;
    queueRef.current = null;
    serverPipeSpeedRef.current = null;

    if (state.phase === 'transferring_pipe' || state.pipeId) {
      const pipeId = state.pipeId || state.pipeOffer?.pipeId;
      if (pipeId) {
        void fetch(serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/decline?reason=canceled`), {
          method: 'POST',
          headers: getAuthHeaders(),
        });
      }
    } else if (state.peerId && state.sessionId) {
      sendDirectSignal(state.peerId, { kind: 'cancel', sessionId: state.sessionId });
    }

    getTransportRegistry().teardown(state.transferId);
    setAlwaysAcceptChecked(false);
    dispatch({ type: 'USER_CANCEL', transferId: state.transferId, reason: 'user_canceled' });
  }, [
    clearBatchAcceptTimer,
    clearBatchAckTimer,
    clearQueueTimer,
    getTransportRegistry,
    handleDeclineIncoming,
    resetAll,
    sendDirectSignal,
    state,
  ]);

  const handleDisableTrust = useCallback(() => {
    const curBatch = batchStateRef.current;
    if (curBatch.phase !== 'idle' && curBatch.peerId) {
      setAutoAcceptPeer(curBatch.peerId, curBatch.peerName, false);
      dispatchBatch({ type: 'DISABLE_TRUST' });
      dispatch({ type: 'DISABLE_TRUST' });
      showToast(t('directDrop.autoAcceptOffToast', { peerName: curBatch.peerName }), 'info');
      return;
    }
    if (state.phase === 'idle' || !state.peerId) return;
    setAutoAcceptPeer(state.peerId, state.peerName, false);
    dispatch({ type: 'DISABLE_TRUST' });
    showToast(t('directDrop.autoAcceptOffToast', { peerName: state.peerName }), 'info');
  }, [dispatchBatch, showToast, state, t]);

  const handleCancelOutgoingPeer = useCallback(
    (peerId: string) => {
      const session = outgoingSessionsRef.current[peerId];
      if (!session) return;
      if (isPeerSessionInFlight(session)) {
        if (session.activePipeId) {
          void fetch(
            serverUrl(`/api/direct-pipe/${encodeURIComponent(session.activePipeId)}/decline?reason=canceled`),
            {
              method: 'POST',
              headers: getAuthHeaders(),
            }
          );
        }
        sendDirectSignal(peerId, {
          kind: 'batch_cancel',
          batchId: session.batchId,
          sessionId: session.activeSessionId || session.sessionId,
        });
      }
      teardownPeerTransport(peerId);
      updateOutgoingPeer(peerId, (prev) => markPeerSessionCanceled(prev));
      pumpQueuedPeers();
    },
    [pumpQueuedPeers, sendDirectSignal, teardownPeerTransport, updateOutgoingPeer]
  );

  const handleRetryOutgoingPeer = useCallback(
    (peerId: string, targetFileId?: string) => {
      const session = outgoingSessionsRef.current[peerId];
      if (!session) return;
      const prepared = preparePeerSessionRetry(session, targetFileId);
      if (!prepared.hasWork) return;
      if (prepared.needsOffer) {
        const reoffered: OutgoingPeerBatchSession = {
          ...prepared.session,
          batchId: makeOpaqueId('batch'),
          sessionId: makeOpaqueId('dd'),
          negotiated: false,
          legacyFallback: false,
          status: 'offering',
        };
        teardownPeerTransport(peerId);
        updateOutgoingPeer(peerId, () => reoffered);
        sendOfferForOutgoingPeer(reoffered);
        return;
      }
      updateOutgoingPeer(peerId, () => prepared.session);
      pumpQueuedPeers();
    },
    [pumpQueuedPeers, sendOfferForOutgoingPeer, teardownPeerTransport, updateOutgoingPeer]
  );

  const handleRetryAllFailedOutgoing = useCallback(() => {
    const sessions = Object.values(outgoingSessionsRef.current);
    for (const session of sessions) {
      if (
        session.status === 'failed' ||
        session.status === 'declined' ||
        session.status === 'timed_out' ||
        session.status === 'canceled'
      ) {
        handleRetryOutgoingPeer(session.peerId);
      }
    }
  }, [handleRetryOutgoingPeer]);

  const handleCancelOrCloseAllOutgoing = useCallback(() => {
    const sessions = Object.values(outgoingSessionsRef.current);
    for (const session of sessions) {
      if (isPeerSessionInFlight(session)) {
        if (session.activePipeId) {
          void fetch(
            serverUrl(`/api/direct-pipe/${encodeURIComponent(session.activePipeId)}/decline?reason=canceled`),
            {
              method: 'POST',
              headers: getAuthHeaders(),
            }
          );
        }
        sendDirectSignal(session.peerId, {
          kind: 'batch_cancel',
          batchId: session.batchId,
          sessionId: session.activeSessionId || session.sessionId,
        });
      }
      teardownPeerTransport(session.peerId);
    }
    updateOutgoingSessions(() => ({}));
  }, [sendDirectSignal, teardownPeerTransport, updateOutgoingSessions]);

  const handleComposerAddFiles = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const extracted = extractFilesFromList(e.target.files);
      setComposerItems((prev) => mergeComposerItems(prev, extracted));
      e.target.value = '';
    }
  }, []);

  const handleComposerPickFolder = useCallback(() => {
    const input = composerFolderInputRef.current;
    if (!input) return;
    input.value = '';
    const dirInput = input as HTMLInputElement & { webkitdirectory?: boolean; directory?: boolean };
    dirInput.webkitdirectory = true;
    dirInput.directory = true;
    input.setAttribute('webkitdirectory', '');
    input.setAttribute('directory', '');
    input.click();
  }, []);

  const handleComposerDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsComposerDragOver(false);
      try {
        const scanned = await scanDataTransferItems(e.dataTransfer.items);
        if (scanned.length > 0) {
          setComposerItems((prev) => mergeComposerItems(prev, scanned));
          return;
        }
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          setComposerItems((prev) => mergeComposerItems(prev, extractFilesFromList(e.dataTransfer.files)));
        }
      } catch (err) {
        const rawErr = err instanceof Error && err.message.trim() ? err.message : '';
        showToast(
          rawErr || t('directDrop.couldNotReadDroppedFiles'),
          'error',
          rawErr ? { lang: getDeferredEnglishLang(locale) } : undefined
        );
      }
    },
    [locale, showToast, t]
  );

  const handleSubmitComposer = useCallback(() => {
    if (composerItems.length === 0 || composerRecipients.length === 0) return;
    if (deliveryMode === 'vault' && onFallbackToVault) {
      const itemsToUpload = [...composerItems];
      const targetIds = composerRecipients.map((r) => r.peerId);
      closeComposerOnly();
      onFallbackToVault(itemsToUpload, targetIds);
      return;
    }
    startMultiBatchSend(composerRecipients, composerItems);
  }, [closeComposerOnly, composerItems, composerRecipients, deliveryMode, onFallbackToVault, startMultiBatchSend]);

  const composerSummary = useMemo(() => {
    let totalBytes = 0;
    for (const item of composerItems) {
      totalBytes += item.file.size;
    }
    const folderName = detectCommonRootFolder(composerItems.map((i) => i.relativePath));
    return { count: composerItems.length, totalBytes, folderName };
  }, [composerItems]);

  const outgoingSessionList = useMemo(
    () => Object.values(outgoingSessions).sort((a, b) => a.createdAt - b.createdAt),
    [outgoingSessions]
  );

  // ── 1. Peer-targeted Direct Drop Batch Composer ──
  if (composerRecipients.length > 0) {
    const isMultiRecipient = composerRecipients.length > 1;
    const composerHeading = isMultiRecipient
      ? t('directDrop.composerHeadingMany', { count: composerRecipients.length })
      : t('directDrop.composerHeading', { peerName: composerRecipients[0].peerName });

    return (
      <AccessibleModal
        isOpen
        onClose={closeComposerOnly}
        role="dialog"
        ariaLabelledBy={titleId}
        wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4"
        className="max-w-[540px] w-full p-0 overflow-hidden"
      >
        <input
          ref={composerFileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={handleComposerAddFiles}
        />
        <input
          ref={(el) => {
            composerFolderInputRef.current = el;
            if (el) {
              const dirInput = el as HTMLInputElement & { webkitdirectory?: boolean; directory?: boolean };
              dirInput.webkitdirectory = true;
              dirInput.directory = true;
              el.setAttribute('webkitdirectory', '');
              el.setAttribute('directory', '');
            }
          }}
          type="file"
          multiple
          className="hidden"
          onChange={handleComposerAddFiles}
        />

        {/* Header */}
        <div className="px-6 pt-5 pb-4 flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <span
              className="w-10 h-10 rounded-xl inline-flex items-center justify-center shrink-0"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              <Zap className="w-5 h-5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h3 id={titleId} className="text-base font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                {composerHeading}
              </h3>
              <p
                className="text-xs font-mono tabular-nums mt-0.5"
                style={{ color: 'var(--text-secondary)' }}
                data-testid="direct-composer-summary"
              >
                {composerSummary.count > 0
                  ? composerSummary.count === 1
                    ? t('directDrop.composerSummaryOne', {
                        count: composerSummary.count,
                        size: formatByteCount(composerSummary.totalBytes),
                      })
                    : t('directDrop.composerSummaryMany', {
                        count: composerSummary.count,
                        size: formatByteCount(composerSummary.totalBytes),
                      })
                  : t('directDrop.composerSummaryEmpty')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={closeComposerOnly}
            aria-label={t('common.close')}
            className="apple-press w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0"
            style={{ background: 'var(--surface-alt)', color: 'var(--text-secondary)' }}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div
          className="px-6 pb-4"
          onDragOver={(e) => {
            e.preventDefault();
            setIsComposerDragOver(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setIsComposerDragOver(false);
            }
          }}
          onDrop={(e) => void handleComposerDrop(e)}
        >
          {/* Multi-Recipient Target Chips */}
          {isMultiRecipient && (
            <div
              className="flex flex-wrap items-center gap-1.5 mb-3"
              data-testid="direct-composer-recipients"
            >
              {composerRecipients.map((recipient) => (
                <span
                  key={recipient.peerId}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border"
                  style={{
                    background: 'var(--surface-alt)',
                    borderColor: 'var(--border)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <span className="max-w-[140px] truncate">{recipient.peerName}</span>
                  <button
                    type="button"
                    onClick={() =>
                      setComposerRecipients((prev) =>
                        prev.length > 1 ? prev.filter((r) => r.peerId !== recipient.peerId) : prev
                      )
                    }
                    aria-label={t('directDrop.removeRecipientAria', { peerName: recipient.peerName })}
                    data-testid={`direct-composer-remove-${recipient.peerId}`}
                    className="apple-press w-4 h-4 rounded-full inline-flex items-center justify-center"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <X className="w-3 h-3" aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          )}

          {/* Delivery Mode Switch */}
          <div
            className="grid grid-cols-2 gap-1.5 p-1 rounded-xl mb-3.5"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
            data-testid="direct-composer-mode-switch"
          >
            <button
              type="button"
              aria-pressed={deliveryMode === 'direct'}
              onClick={() => setDeliveryMode('direct')}
              className="apple-press min-h-[34px] px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors"
              style={
                deliveryMode === 'direct'
                  ? { background: 'var(--accent)', color: 'var(--accent-on)' }
                  : { background: 'transparent', color: 'var(--text-secondary)' }
              }
            >
              <Zap className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('directDrop.modeDirectDropNoDisk')}</span>
            </button>
            <button
              type="button"
              aria-pressed={deliveryMode === 'vault'}
              onClick={() => setDeliveryMode('vault')}
              disabled={!onFallbackToVault}
              className="apple-press min-h-[34px] px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-50"
              style={
                deliveryMode === 'vault'
                  ? { background: 'var(--accent)', color: 'var(--accent-on)' }
                  : { background: 'transparent', color: 'var(--text-secondary)' }
              }
            >
              <HardDrive className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('directDrop.roomVault')}</span>
            </button>
          </div>

          {/* Picker Toolbar */}
          <div className="flex items-center justify-between gap-2 mb-2.5">
            <div className="flex items-center gap-1.5 min-w-0 text-xs font-mono" style={{ color: 'var(--text-primary)' }}>
              {composerSummary.folderName ? (
                <>
                  <Folder className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
                  <span className="truncate font-medium">{composerSummary.folderName}/</span>
                </>
              ) : (
                <span style={{ color: 'var(--text-secondary)' }}>{t('directDrop.batchQueue')}</span>
              )}
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => composerFileInputRef.current?.click()}
                className="apple-press min-h-[30px] px-2.5 py-1 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 border"
                style={{
                  background: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('directDrop.sendFiles')}</span>
              </button>
              <button
                type="button"
                onClick={handleComposerPickFolder}
                className="apple-press min-h-[30px] px-2.5 py-1 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 border"
                style={{
                  background: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                <FolderUp className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('directDrop.sendFolder')}</span>
              </button>
            </div>
          </div>

          {/* File List or Drop Empty State */}
          {composerItems.length === 0 ? (
            <div
              className="rounded-xl p-6 text-center transition-colors"
              style={{
                background: 'var(--surface-alt)',
                border: `1.5px dashed ${isComposerDragOver ? 'var(--accent)' : 'var(--border)'}`,
              }}
            >
              <p className="text-xs font-medium" style={{ color: 'var(--text-primary)' }}>
                {t('directDrop.dropFilesOrFolder')}
              </p>
              <p className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
                {t('directDrop.dropFilesOrFolderHint')}
              </p>
            </div>
          ) : (
            <div
              tabIndex={0}
              className="rounded-xl overflow-y-auto max-h-[240px] divide-y"
              style={{
                background: 'var(--surface-alt)',
                border: `1px solid ${isComposerDragOver ? 'var(--accent)' : 'var(--border)'}`,
                borderColor: isComposerDragOver ? 'var(--accent)' : 'var(--border)',
              }}
              data-testid="direct-composer-list"
            >
              {composerItems.map((item, idx) => {
                const subpath = getDisplayFolderSubpath(item.relativePath, composerSummary.folderName);
                return (
                  <div
                    key={`${item.relativePath}-${item.file.size}-${idx}`}
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      {renderFileTypeIcon(item.file.name, item.file.type || '', false)}
                      <div className="min-w-0">
                        <p className="text-xs font-medium truncate" style={{ color: 'var(--text-primary)' }}>
                          {item.file.name}
                        </p>
                        {subpath && (
                          <p className="text-[11px] font-mono truncate" style={{ color: 'var(--text-tertiary)' }}>
                            {subpath}/
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2.5 shrink-0">
                      <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                        {formatByteCount(item.file.size)}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setComposerItems((prev) => prev.filter((_, itemIdx) => itemIdx !== idx))
                        }
                        aria-label={t('common.close')}
                        className="apple-press w-7 h-7 rounded-lg inline-flex items-center justify-center"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        <X className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="px-6 py-3.5 flex items-center justify-between gap-3 border-t"
          style={{ background: 'var(--surface-alt)', borderColor: 'var(--border)' }}
        >
          <button
            type="button"
            onClick={closeComposerOnly}
            className="apple-press min-h-[36px] px-4 rounded-xl text-xs font-semibold border"
            style={{
              background: 'var(--surface)',
              borderColor: 'var(--border)',
              color: 'var(--text-primary)',
            }}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={composerSummary.count === 0}
            onClick={handleSubmitComposer}
            className="apple-press min-h-[36px] px-4 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
            style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
            data-testid="direct-composer-submit"
          >
            {deliveryMode === 'direct' ? (
              <Zap className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <HardDrive className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span className="tabular-nums">
              {deliveryMode === 'direct'
                ? composerSummary.count > 0
                  ? t('directDrop.sendViaDirectDropWithSummary', {
                      count: composerSummary.count,
                      size: formatByteCount(composerSummary.totalBytes),
                    })
                  : t('directDrop.sendViaDirectDrop')
                : composerSummary.count > 0
                  ? t('directDrop.uploadToRoomVaultWithSummary', {
                      count: composerSummary.count,
                      size: formatByteCount(composerSummary.totalBytes),
                    })
                  : t('directDrop.uploadToRoomVault')}
            </span>
          </button>
        </div>
      </AccessibleModal>
    );
  }

  // ── 1.5. Outgoing Single-Peer & Multi-Recipient Fan-out Progress Modal ──
  if (outgoingSessionList.length > 0 && !(batchState.phase !== 'idle' && batchState.rows.length > 0)) {
    if (outgoingSessionList.length === 1) {
      const session = outgoingSessionList[0];
      const prog = summarizeBatchProgress(session.rows);
      const overallPct =
        prog.expectedBytes > 0
          ? Math.min(100, Math.round((prog.transferredBytes / prog.expectedBytes) * 100))
          : prog.doneCount > 0 && prog.doneCount === prog.activeTotalCount
            ? 100
            : 0;
      const isAllFinished = !isPeerSessionInFlight(session);
      const hasSessionError =
        Boolean(session.error) ||
        session.status === 'failed' ||
        session.status === 'declined' ||
        (isAllFinished && prog.failedCount > 0);
      const isTransferActive = isPeerSessionInFlight(session);

      const subtitleText = hasSessionError
        ? t('directDrop.batchSubtitleFailed', {
            failed: Math.max(prog.failedCount, session.status === 'declined' ? 0 : 1),
            done: prog.doneCount,
          })
        : isAllFinished
          ? t('directDrop.batchSubtitleComplete', {
              done: prog.doneCount,
              total: prog.activeTotalCount,
              size: formatByteCount(prog.expectedBytes),
            })
          : session.transport === 'p2p'
            ? t('directDrop.batchSubtitleP2p', {
                done: prog.doneCount,
                total: prog.activeTotalCount,
                percent: overallPct,
              })
            : session.transport === 'pipe'
              ? t('directDrop.batchSubtitleRelay', {
                  done: prog.doneCount,
                  total: prog.activeTotalCount,
                  percent: overallPct,
                })
              : session.status === 'offering' || session.status === 'awaiting_accept'
                ? session.rows.length === 1
                  ? t('directDrop.batchSubtitleWaitingOne', {
                      peerName: session.peerName,
                      count: session.rows.length,
                    })
                  : t('directDrop.batchSubtitleWaitingMany', {
                      peerName: session.peerName,
                      count: session.rows.length,
                    })
                : t('directDrop.batchSubtitleConnecting', {
                    done: prog.doneCount,
                    total: prog.activeTotalCount,
                  });
      const showReoffer = canReofferPeerSession(session);
      const showPerRowRetry = !showReoffer;

      return (
        <AccessibleModal
          isOpen
          onClose={handleCancelOrCloseAllOutgoing}
          role="dialog"
          ariaLabelledBy={titleId}
          wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4"
          className="max-w-[540px] w-full p-0 overflow-hidden"
        >
          <div className="px-6 pt-5 pb-4 flex items-start justify-between gap-3">
            <div className="flex items-start gap-3 min-w-0">
              <span
                className="w-10 h-10 rounded-xl inline-flex items-center justify-center shrink-0"
                style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                <ArrowUpFromLine className="w-5 h-5" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <h3 id={titleId} className="text-base font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                  {t('directDrop.sendingTo', { peerName: session.peerName })}
                </h3>
                <LiveStatusRegion
                  politeness="polite"
                  className="text-xs font-mono tabular-nums mt-0.5"
                  style={{ color: 'var(--text-secondary)' }}
                  data-testid="direct-drop-status"
                >
                  {subtitleText}
                </LiveStatusRegion>
              </div>
            </div>
            <button
              type="button"
              onClick={handleCancelOrCloseAllOutgoing}
              aria-label={t('common.close')}
              className="apple-press w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0"
              style={{ background: 'var(--surface-alt)', color: 'var(--text-secondary)' }}
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <div className="px-6 pb-4">
            <div className="flex items-center justify-between gap-2 mb-2 px-0.5">
              <div className="flex items-center gap-1.5 min-w-0" style={{ color: 'var(--text-primary)' }}>
                <Folder className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
                <span className="text-xs font-mono font-medium truncate">
                  {session.folderName
                    ? `${session.folderName}/`
                    : t('directDrop.batchItemsCount', { count: session.rows.length })}
                </span>
              </div>
              <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
                {formatByteCount(prog.transferredBytes)} / {formatByteCount(prog.expectedBytes)}
              </span>
            </div>

            <div
              tabIndex={0}
              className="rounded-xl border overflow-y-auto max-h-[260px] divide-y"
              style={{
                background: 'var(--surface-alt)',
                borderColor: 'var(--border)',
              }}
              data-testid="direct-batch-list"
            >
              {session.rows.map((row) => {
                const isMuted = row.status === 'skipped';
                const subpath = getDisplayFolderSubpath(row.relativePath, session.folderName);
                const statusMeta = getStatusMeta(row.status, 'sending', t);
                const rowPct =
                  row.size > 0 ? Math.min(100, Math.round((row.transferred / row.size) * 100)) : 0;

                return (
                  <div
                    key={row.fileId}
                    className="px-4 py-2.5 transition-colors"
                    style={{
                      borderColor: 'var(--border)',
                      background: isMuted ? 'var(--surface)' : undefined,
                    }}
                    data-testid={`batch-row-${row.fileId}`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5 min-w-0">
                        {renderFileTypeIcon(row.name, row.mime, isMuted)}
                        <div className="min-w-0">
                          <p
                            className="text-sm truncate"
                            style={{ color: isMuted ? 'var(--text-secondary)' : 'var(--text-primary)' }}
                          >
                            {row.name}
                          </p>
                          {subpath && (
                            <p className="text-[11px] font-mono truncate" style={{ color: 'var(--text-tertiary)' }}>
                              {subpath}/
                            </p>
                          )}
                          {row.status === 'failed' && row.error && (
                            <p className="text-[11px] truncate mt-0.5" style={{ color: 'var(--status-danger-text)' }}>
                              {row.error}
                            </p>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                          {row.status === 'sending' ? `${rowPct}%` : formatByteCount(row.size)}
                        </span>
                        {showPerRowRetry && row.status === 'failed' ? (
                          <button
                            type="button"
                            onClick={() => handleRetryOutgoingPeer(session.peerId, row.fileId)}
                            className="apple-press min-h-[28px] px-2.5 py-1 rounded-lg text-xs font-semibold inline-flex items-center gap-1 border"
                            style={{
                              background: 'var(--surface)',
                              borderColor: 'var(--border)',
                              color: 'var(--accent)',
                            }}
                            data-testid={`batch-retry-${row.fileId}`}
                          >
                            <RotateCw className="w-3 h-3" aria-hidden="true" />
                            <span>{t('common.retry')}</span>
                          </button>
                        ) : (
                          <span
                            className="text-xs font-medium min-w-[56px] text-end whitespace-nowrap"
                            style={{ color: statusMeta.color }}
                          >
                            {statusMeta.label}
                          </span>
                        )}
                      </div>
                    </div>
                    {row.status === 'sending' && (
                      <ProgressBar
                        value={rowPct}
                        label={t('directDrop.progressLabel', { filename: row.name || t('directDrop.defaultFile') })}
                        valueText={`${rowPct}%`}
                        trackClassName="w-full h-1 rounded-full mt-2 overflow-hidden"
                        trackStyle={{ background: 'var(--border)' }}
                        fillClassName="h-full rounded-full transition-all duration-150"
                        fillStyle={{ background: 'var(--accent)' }}
                      />
                    )}
                  </div>
                );
              })}
            </div>

            <LiveStatusRegion
              politeness="assertive"
              active={Boolean(session.error)}
              lang={session.errorLang}
              className="text-xs mt-2.5"
              style={{ color: 'var(--danger)' }}
              data-testid="direct-drop-error"
            >
              {session.error}
            </LiveStatusRegion>
          </div>

          <div
            className="px-6 py-3.5 border-t flex items-center justify-between gap-3"
            style={{ background: 'var(--surface-alt)', borderColor: 'var(--border)' }}
          >
            <button
              type="button"
              onClick={handleCancelOrCloseAllOutgoing}
              className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium border"
              style={{
                background: 'var(--surface)',
                borderColor: 'var(--border)',
                color: 'var(--text-primary)',
              }}
              data-testid="batch-cancel-or-done-btn"
            >
              {isTransferActive ? t('common.cancel') : t('common.done')}
            </button>
            {!isTransferActive && showReoffer ? (
              <button
                type="button"
                onClick={() => handleRetryOutgoingPeer(session.peerId)}
                className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium inline-flex items-center gap-1.5"
                style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
                data-testid="batch-resend-btn"
              >
                <RotateCw className="w-4 h-4" aria-hidden="true" />
                <span className="truncate">{t('directDrop.resendBatch')}</span>
              </button>
            ) : !isTransferActive && (prog.failedCount > 0 || session.status === 'failed') ? (
              <button
                type="button"
                onClick={() => handleRetryOutgoingPeer(session.peerId)}
                className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium inline-flex items-center gap-1.5"
                style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
                data-testid="batch-retry-failed-btn"
              >
                <RotateCw className="w-4 h-4" aria-hidden="true" />
                <span className="tabular-nums truncate">
                  {t('directDrop.retryFailed', { count: Math.max(prog.failedCount, 1) })}
                </span>
              </button>
            ) : null}
          </div>
        </AccessibleModal>
      );
    }

    // Multi-recipient fan-out progress modal
    const fanoutSummary = summarizeFanoutSessions(outgoingSessions);
    const failedOrDeclinedCount = fanoutSummary.failedPeers + fanoutSummary.declinedPeers;
    const retryableCount =
      fanoutSummary.failedPeers + fanoutSummary.declinedPeers + fanoutSummary.canceledPeers;
    const inFlightCount =
      fanoutSummary.activePeers + fanoutSummary.offeringPeers + fanoutSummary.queuedPeers;
    const fanoutSubtitle =
      !fanoutSummary.hasInFlight && retryableCount === 0
        ? t('directDrop.fanoutSummaryComplete', {
            done: fanoutSummary.completedPeers,
            total: fanoutSummary.totalPeers,
            size: formatByteCount(fanoutSummary.expectedBytes),
          })
        : failedOrDeclinedCount > 0
          ? t('directDrop.fanoutSummaryWithFailed', {
              done: fanoutSummary.completedPeers,
              failed: failedOrDeclinedCount,
              active: inFlightCount,
            })
          : t('directDrop.fanoutSummary', {
              done: fanoutSummary.completedPeers,
              total: fanoutSummary.totalPeers,
              active: inFlightCount,
            });

    return (
      <AccessibleModal
        isOpen
        onClose={handleCancelOrCloseAllOutgoing}
        role="dialog"
        ariaLabelledBy={titleId}
        wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4"
        className="max-w-[560px] w-full p-0 overflow-hidden"
      >
        {/* Header */}
        <div className="px-6 pt-5 pb-4 flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <span
              className="w-10 h-10 rounded-xl inline-flex items-center justify-center shrink-0"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              <ArrowUpFromLine className="w-5 h-5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h3 id={titleId} className="text-base font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                {t('directDrop.sendingToMany', { count: outgoingSessionList.length })}
              </h3>
              <LiveStatusRegion
                politeness="polite"
                className="text-xs font-mono tabular-nums mt-0.5"
                style={{ color: 'var(--text-secondary)' }}
                data-testid="direct-drop-status"
              >
                {fanoutSubtitle}
              </LiveStatusRegion>
            </div>
          </div>
          <button
            type="button"
            onClick={handleCancelOrCloseAllOutgoing}
            aria-label={t('common.close')}
            className="apple-press w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0"
            style={{ background: 'var(--surface-alt)', color: 'var(--text-secondary)' }}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Recipient Progress Rows */}
        <div className="px-6 pb-4">
          <div
            tabIndex={0}
            className="rounded-xl border overflow-y-auto max-h-[300px] divide-y"
            style={{
              background: 'var(--surface-alt)',
              borderColor: 'var(--border)',
            }}
            data-testid="direct-fanout-list"
          >
            {outgoingSessionList.map((session) => {
              const prog = summarizeBatchProgress(session.rows);
              const totalFiles = prog.activeTotalCount || session.rows.length;
              const peerPct =
                prog.expectedBytes > 0
                  ? Math.min(100, Math.round((prog.transferredBytes / prog.expectedBytes) * 100))
                  : session.status === 'completed'
                    ? 100
                    : 0;
              const inFlight = isPeerSessionInFlight(session);
              const canRetry =
                session.status === 'failed' ||
                session.status === 'declined' ||
                session.status === 'timed_out' ||
                session.status === 'canceled';

              const statusBadge =
                session.status === 'completed'
                  ? { label: t('directDrop.modeComplete'), color: 'var(--status-success-text)' }
                  : session.status === 'failed' || session.status === 'timed_out'
                    ? { label: t('directDrop.modeFailed'), color: 'var(--status-danger-text)' }
                    : session.status === 'declined'
                      ? { label: t('directDrop.peerStatusDeclined'), color: 'var(--status-danger-text)' }
                      : session.status === 'canceled'
                        ? { label: t('directDrop.peerStatusCanceled'), color: 'var(--text-secondary)' }
                        : session.status === 'queued'
                          ? { label: t('directDrop.peerStatusQueued'), color: 'var(--text-secondary)' }
                          : session.status === 'offering' || session.status === 'awaiting_accept'
                            ? { label: t('directDrop.peerStatusWaiting'), color: 'var(--text-secondary)' }
                            : session.transport === 'p2p'
                              ? { label: t('directDrop.modeDirectLanP2p'), color: 'var(--accent)' }
                              : session.transport === 'pipe'
                                ? { label: t('directDrop.modeLiveRelayNative'), color: 'var(--accent)' }
                                : { label: t('directDrop.modeConnecting'), color: 'var(--accent)' };

              return (
                <div
                  key={session.peerId}
                  className="px-4 py-3 transition-colors"
                  style={{ borderColor: 'var(--border)' }}
                  data-testid={`fanout-peer-${session.peerId}`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <p className="text-sm font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                          {session.peerName}
                        </p>
                        <span
                          className="text-[11px] font-medium whitespace-nowrap"
                          style={{ color: statusBadge.color }}
                          data-testid={`fanout-status-${session.peerId}`}
                        >
                          {statusBadge.label}
                        </span>
                      </div>
                      <p className="text-[11px] font-mono tabular-nums mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                        {t('directDrop.peerFilesProgress', { done: prog.doneCount, total: totalFiles })}
                        {' · '}
                        {formatByteCount(prog.transferredBytes)} / {formatByteCount(prog.expectedBytes)}
                      </p>
                      {(session.status === 'failed' || session.status === 'declined') && session.error && (
                        <p
                          className="text-[11px] truncate mt-0.5"
                          lang={session.errorLang}
                          style={{ color: 'var(--status-danger-text)' }}
                        >
                          {session.error}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {inFlight && (
                        <button
                          type="button"
                          onClick={() => handleCancelOutgoingPeer(session.peerId)}
                          aria-label={t('directDrop.cancelPeerAria', { peerName: session.peerName })}
                          data-testid={`fanout-cancel-${session.peerId}`}
                          className="apple-press min-h-[28px] px-2.5 py-1 rounded-lg text-xs font-medium inline-flex items-center gap-1 border"
                          style={{
                            background: 'var(--surface)',
                            borderColor: 'var(--border)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          <X className="w-3 h-3" aria-hidden="true" />
                          <span>{t('common.cancel')}</span>
                        </button>
                      )}
                      {canRetry && (
                        <button
                          type="button"
                          onClick={() => handleRetryOutgoingPeer(session.peerId)}
                          aria-label={t('directDrop.retryPeerAria', { peerName: session.peerName })}
                          data-testid={`fanout-retry-${session.peerId}`}
                          className="apple-press min-h-[28px] px-2.5 py-1 rounded-lg text-xs font-semibold inline-flex items-center gap-1 border"
                          style={{
                            background: 'var(--surface)',
                            borderColor: 'var(--border)',
                            color: 'var(--accent)',
                          }}
                        >
                          <RotateCw className="w-3 h-3" aria-hidden="true" />
                          <span>{t('common.retry')}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  {session.status === 'transferring' && (
                    <ProgressBar
                      value={peerPct}
                      label={t('directDrop.progressLabel', { filename: session.peerName })}
                      valueText={`${peerPct}%`}
                      trackClassName="w-full h-1 rounded-full mt-2 overflow-hidden"
                      trackStyle={{ background: 'var(--border)' }}
                      fillClassName="h-full rounded-full transition-all duration-150"
                      fillStyle={{ background: 'var(--accent)' }}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Footer */}
        <div
          className="px-6 py-3.5 border-t flex items-center justify-between gap-3"
          style={{ background: 'var(--surface-alt)', borderColor: 'var(--border)' }}
        >
          <button
            type="button"
            onClick={handleCancelOrCloseAllOutgoing}
            data-testid="fanout-close-btn"
            className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium border"
            style={{
              background: 'var(--surface)',
              borderColor: 'var(--border)',
              color: 'var(--text-primary)',
            }}
          >
            {fanoutSummary.hasInFlight ? t('directDrop.cancelAll') : t('common.done')}
          </button>
          {!fanoutSummary.hasInFlight && retryableCount > 0 && (
            <button
              type="button"
              onClick={handleRetryAllFailedOutgoing}
              data-testid="fanout-retry-failed-btn"
              className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium inline-flex items-center gap-1.5"
              style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
            >
              <RotateCw className="w-4 h-4" aria-hidden="true" />
              <span className="tabular-nums truncate">
                {t('directDrop.retryFailed', { count: retryableCount })}
              </span>
            </button>
          )}
        </div>
      </AccessibleModal>
    );
  }

  // ── 2. Interactive Multi-Row Batch Session Modal (matches Stitch Design) ──
  if (batchState.phase !== 'idle' && batchState.phase !== 'canceled' && batchState.rows.length > 0) {
    const isIncoming = batchState.role === 'incoming' && batchState.phase === 'awaiting_accept';
    const isSender = batchState.role === 'sending';
    const sel = summarizeBatchSelection(batchState.rows);
    const prog = summarizeBatchProgress(batchState.rows);
    const overallPct =
      prog.expectedBytes > 0
        ? Math.min(100, Math.round((prog.transferredBytes / prog.expectedBytes) * 100))
        : prog.doneCount > 0 && prog.doneCount === prog.activeTotalCount
          ? 100
          : 0;
    const isTransferActive = isBatchCancellablePhase(batchState.phase);
    const headingText = isIncoming
      ? batchState.folderName
        ? t('directDrop.wantsToSendFolder', { peerName: batchState.peerName })
        : batchState.rows.length === 1
          ? t('directDrop.wantsToSendFileOne', {
              peerName: batchState.peerName,
              count: batchState.rows.length,
            })
          : t('directDrop.wantsToSendFileMany', {
              peerName: batchState.peerName,
              count: batchState.rows.length,
            })
      : isSender
        ? t('directDrop.sendingTo', { peerName: batchState.peerName })
        : t('directDrop.receivingFrom', { peerName: batchState.peerName });

    const subtitleText = isIncoming
      ? t('directDrop.batchSubtitleIncoming', {
          selected: sel.selectedCount,
          total: sel.totalCount,
          size: formatByteCount(sel.selectedBytes),
        })
      : isBatchWaitingForAccept(batchState)
        ? batchState.rows.length === 1
          ? t('directDrop.batchSubtitleWaitingOne', {
              peerName: batchState.peerName,
              count: batchState.rows.length,
            })
          : t('directDrop.batchSubtitleWaitingMany', {
              peerName: batchState.peerName,
              count: batchState.rows.length,
            })
        : batchState.phase === 'partial_failure'
          ? t('directDrop.batchSubtitleFailed', {
              failed: prog.failedCount,
              done: prog.doneCount,
            })
          : batchState.phase === 'declined' || batchState.phase === 'timed_out'
            ? t('directDrop.modeFailed')
            : batchState.phase === 'completed'
              ? t('directDrop.batchSubtitleComplete', {
                  done: prog.doneCount,
                  total: prog.activeTotalCount,
                  size: formatByteCount(prog.expectedBytes),
                })
              : state.phase === 'transferring_p2p'
                ? t('directDrop.batchSubtitleP2p', {
                    done: prog.doneCount,
                    total: prog.activeTotalCount,
                    percent: overallPct,
                  })
                : state.phase === 'transferring_pipe'
                  ? t('directDrop.batchSubtitleRelay', {
                      done: prog.doneCount,
                      total: prog.activeTotalCount,
                      percent: overallPct,
                    })
                  : t('directDrop.batchSubtitleConnecting', {
                      done: prog.doneCount,
                      total: prog.activeTotalCount,
                    });

    return (
      <AccessibleModal
        isOpen
        onClose={isIncoming ? handleDeclineIncoming : handleCancelOrClose}
        role="dialog"
        ariaLabelledBy={titleId}
        wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4"
        className="max-w-[540px] w-full p-0 overflow-hidden"
      >
        {/* Modal Header */}
        <div className="px-6 pt-5 pb-4 flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <span
              className="w-10 h-10 rounded-xl inline-flex items-center justify-center shrink-0"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              {isSender ? (
                <ArrowUpFromLine className="w-5 h-5" aria-hidden="true" />
              ) : (
                <ArrowDownToLine className="w-5 h-5" aria-hidden="true" />
              )}
            </span>
            <div className="min-w-0">
              <h3 id={titleId} className="text-base font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                {headingText}
              </h3>
              <LiveStatusRegion
                politeness="polite"
                className="text-xs font-mono tabular-nums mt-0.5"
                style={{ color: 'var(--text-secondary)' }}
                data-testid="direct-drop-status"
              >
                {subtitleText}
              </LiveStatusRegion>
            </div>
          </div>
          <button
            type="button"
            onClick={isIncoming ? handleDeclineIncoming : handleCancelOrClose}
            aria-label={t('common.close')}
            className="apple-press w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0"
            style={{ background: 'var(--surface-alt)', color: 'var(--text-secondary)' }}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="px-6 pb-4">
          {/* Folder Selection Toolbar */}
          <div className="flex items-center justify-between gap-2 mb-2 px-0.5">
            <div className="flex items-center gap-1.5 min-w-0" style={{ color: 'var(--text-primary)' }}>
              <Folder className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span className="text-xs font-mono font-medium truncate">
                {batchState.folderName
                  ? `${batchState.folderName}/`
                  : t('directDrop.batchItemsCount', { count: batchState.rows.length })}
              </span>
            </div>
            {isIncoming ? (
              <button
                type="button"
                onClick={() => dispatchBatch({ type: 'TOGGLE_ALL_SELECTIONS' })}
                className="ab-target-min text-xs font-medium px-1.5 py-0.5 rounded-md transition-colors"
                style={{ color: 'var(--accent)' }}
                data-testid="batch-toggle-all"
              >
                {sel.allSelected ? t('directDrop.deselectAll') : t('directDrop.selectAll')}
              </button>
            ) : (
              <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
                {formatByteCount(prog.transferredBytes)} / {formatByteCount(prog.expectedBytes)}
              </span>
            )}
          </div>

          {/* Interactive File Table */}
          <div
            tabIndex={0}
            className="rounded-xl border overflow-y-auto max-h-[260px] divide-y"
            style={{
              background: 'var(--surface-alt)',
              borderColor: 'var(--border)',
            }}
            data-testid="direct-batch-list"
          >
            {batchState.rows.map((row) => {
              const isMuted = isIncoming ? !row.selected : row.status === 'skipped';
              const subpath = getDisplayFolderSubpath(row.relativePath, batchState.folderName);
              const statusMeta = getStatusMeta(row.status, batchState.role, t);
              const rowPct =
                row.size > 0 ? Math.min(100, Math.round((row.transferred / row.size) * 100)) : 0;

              if (isIncoming) {
                return (
                  <label
                    key={row.fileId}
                    className="flex items-center justify-between gap-3 px-4 py-2.5 cursor-pointer transition-colors"
                    style={{
                      borderColor: 'var(--border)',
                      background: isMuted ? 'var(--surface)' : undefined,
                    }}
                    data-testid={`batch-row-${row.fileId}`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <input
                        type="checkbox"
                        checked={row.selected}
                        onChange={() =>
                          dispatchBatch({ type: 'TOGGLE_ROW_SELECTION', fileId: row.fileId })
                        }
                        className="w-4 h-4 rounded border accent-blue-600 shrink-0"
                      />
                      {renderFileTypeIcon(row.name, row.mime, isMuted)}
                      <div className="min-w-0">
                        <span
                          className="block text-sm truncate"
                          style={{ color: isMuted ? 'var(--text-secondary)' : 'var(--text-primary)' }}
                        >
                          {row.name}
                        </span>
                        {subpath && (
                          <span className="block text-[11px] font-mono truncate" style={{ color: 'var(--text-secondary)' }}>
                            {subpath}/
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-4 shrink-0">
                      <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                        {formatByteCount(row.size)}
                      </span>
                      <span
                        className="text-xs font-medium min-w-[56px] text-end whitespace-nowrap"
                        style={{ color: statusMeta.color }}
                      >
                        {statusMeta.label}
                      </span>
                    </div>
                  </label>
                );
              }

              return (
                <div
                  key={row.fileId}
                  className="px-4 py-2.5 transition-colors"
                  style={{
                    borderColor: 'var(--border)',
                    background: isMuted ? 'var(--surface)' : undefined,
                  }}
                  data-testid={`batch-row-${row.fileId}`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      {renderFileTypeIcon(row.name, row.mime, isMuted)}
                      <div className="min-w-0">
                        <p
                          className="text-sm truncate"
                          style={{ color: isMuted ? 'var(--text-secondary)' : 'var(--text-primary)' }}
                        >
                          {row.name}
                        </p>
                        {subpath && (
                          <p className="text-[11px] font-mono truncate" style={{ color: 'var(--text-tertiary)' }}>
                            {subpath}/
                          </p>
                        )}
                        {row.status === 'failed' && row.error && (
                          <p className="text-[11px] truncate mt-0.5" style={{ color: 'var(--status-danger-text)' }}>
                            {row.error}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                        {row.status === 'sending' || row.status === 'receiving'
                          ? `${rowPct}%`
                          : formatByteCount(row.size)}
                      </span>
                      <span
                        className="text-xs font-medium min-w-[56px] text-end whitespace-nowrap"
                        style={{ color: statusMeta.color }}
                      >
                        {statusMeta.label}
                      </span>
                    </div>
                  </div>
                  {(row.status === 'sending' || row.status === 'receiving') && (
                    <ProgressBar
                      value={rowPct}
                      label={t('directDrop.progressLabel', { filename: row.name || t('directDrop.defaultFile') })}
                      valueText={`${rowPct}%`}
                      trackClassName="w-full h-1 rounded-full mt-2 overflow-hidden"
                      trackStyle={{ background: 'var(--border)' }}
                      fillClassName="h-full rounded-full transition-all duration-150"
                      fillStyle={{ background: 'var(--accent)' }}
                    />
                  )}
                </div>
              );
            })}
          </div>

          {/* Assertive error region (persistently mounted for screen readers) */}
          <LiveStatusRegion
            politeness="assertive"
            active={Boolean(batchState.error)}
            lang={batchState.errorLang}
            className="text-xs mt-2.5"
            style={{ color: 'var(--danger)' }}
            data-testid="direct-drop-error"
          >
            {batchState.error}
          </LiveStatusRegion>

          {/* Always accept checkbox */}
          {isIncoming && batchState.peerId && (
            <label
              className="flex items-center gap-2.5 text-sm mt-3.5 px-0.5 cursor-pointer select-none"
              style={{ color: 'var(--text-primary)' }}
            >
              <input
                type="checkbox"
                checked={alwaysAcceptChecked}
                onChange={(e) => setAlwaysAcceptChecked(e.target.checked)}
                className="w-4 h-4 rounded border accent-blue-600"
              />
              <ShieldCheck className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span className="truncate">{t('directDrop.alwaysAcceptFrom', { peerName: batchState.peerName })}</span>
            </label>
          )}

          {!isIncoming && batchState.autoAccepted && batchState.peerId && (
            <button
              type="button"
              onClick={handleDisableTrust}
              className="ab-target-min mt-2 w-full text-center text-[11px] underline underline-offset-2"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {t('directDrop.stopAutoAccepting', { peerName: batchState.peerName })}
            </button>
          )}
        </div>

        {/* Modal Footer */}
        <div
          className="px-6 py-3.5 border-t flex items-center justify-between gap-3"
          style={{ background: 'var(--surface-alt)', borderColor: 'var(--border)' }}
        >
          {isIncoming ? (
            <>
              <button
                type="button"
                onClick={handleDeclineIncoming}
                className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium border"
                style={{
                  background: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                {t('incomingTransfer.decline')}
              </button>
              <button
                type="button"
                disabled={sel.selectedCount === 0}
                onClick={handleAcceptIncoming}
                className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
                style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
                data-testid="batch-accept-btn"
              >
                <Check className="w-4 h-4" aria-hidden="true" />
                <span className="tabular-nums truncate">
                  {t('directDrop.acceptSelected', {
                    count: sel.selectedCount,
                    size: formatByteCount(sel.selectedBytes),
                  })}
                </span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={handleCancelOrClose}
                className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium border"
                style={{
                  background: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)',
                }}
                data-testid="batch-cancel-or-done-btn"
              >
                {isTransferActive ? t('common.cancel') : t('common.done')}
              </button>
            </>
          )}
        </div>
      </AccessibleModal>
    );
  }

  // ── 3. Legacy Single-File Direct Drop Card (100% backward compatible) ──
  if (state.phase === 'idle' || state.phase === 'canceled') return null;

  const pct = state.size > 0 ? Math.min(100, Math.round((state.transferred / state.size) * 100)) : 0;
  const remainingBytes = Math.max(0, state.size - state.transferred);
  const speedText = formatSpeed(state.speedBps);
  const isDone = state.phase === 'completed';
  const isAdvancing = state.phase === 'advancing';
  const isError = state.phase === 'failed';
  const isIncoming = state.phase === 'incoming';
  const isTransferring = state.phase === 'transferring_p2p' || state.phase === 'transferring_pipe';
  const etaText = isDone || isAdvancing || isError ? '' : formatEta(state.etaSecs, t);
  const errorMessage = state.phase === 'failed' ? state.error : '';
  const batchLabel = state.batchTotal > 1 ? ` · ${state.batchIndex}/${state.batchTotal}` : '';
  const modeLabel = isIncoming
    ? `${state.incomingTransport === 'pipe' ? t('directDrop.modeLiveRelayNoDisk') : t('directDrop.modeDirectDropNoDisk')}${batchLabel}`
    : state.phase === 'transferring_p2p'
      ? `${t('directDrop.modeDirectLanP2p')}${batchLabel}`
      : state.phase === 'transferring_pipe'
        ? `${t('directDrop.modeLiveRelayNative')}${batchLabel}`
        : isDone
          ? `${t('directDrop.modeComplete')}${batchLabel}`
          : isError
            ? t('directDrop.modeFailed')
            : `${t('directDrop.modeConnecting')}${batchLabel}`;

  return (
    <AccessibleModal
      isOpen
      onClose={isIncoming ? handleDeclineIncoming : handleCancelOrClose}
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
                ? t('directDrop.wantsToSend', { peerName: state.peerName })
                : state.role === 'receiving'
                  ? t('directDrop.receivingFrom', { peerName: state.peerName })
                  : t('directDrop.sendingTo', { peerName: state.peerName })}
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
          onClick={isIncoming ? handleDeclineIncoming : handleCancelOrClose}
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
          {isIncoming || state.phase === 'negotiating'
            ? formatByteCount(state.size)
            : isDone
              ? `${formatByteCount(state.size)} · 100%${speedText ? ` · ${speedText}` : ''}`
              : `${formatByteCount(state.transferred)} / ${formatByteCount(state.size)} · ${pct}%`}
        </p>
        {!isIncoming && isTransferring && (
          <p className="text-[11px] font-mono mt-0.5 tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
            {[
              speedText,
              etaText,
              remainingBytes > 0 ? t('directDrop.bytesLeft', { size: formatByteCount(remainingBytes) }) : '',
            ]
              .filter(Boolean)
              .join(' · ') || t('directDrop.startingStream')}
          </p>
        )}
        {!isIncoming && !isError && (
          <ProgressBar
            value={isDone ? 100 : pct}
            label={t('directDrop.progressLabel', { filename: state.filename || t('directDrop.defaultFile') })}
            valueText={isDone ? t('directDrop.progressComplete') : `${pct}%`}
            trackClassName="w-full h-1.5 rounded-full mt-2.5 overflow-hidden"
            trackStyle={{ background: 'var(--border)' }}
            fillClassName="h-full rounded-full transition-all duration-150"
            fillStyle={{ background: isDone ? 'var(--success)' : 'var(--accent)' }}
            data-testid="direct-drop-progress"
          />
        )}
        <LiveStatusRegion
          politeness="assertive"
          active={Boolean(errorMessage)}
          lang={state.errorLang}
          className="text-xs mt-2"
          style={{ color: 'var(--danger)' }}
          data-testid="direct-drop-error"
        >
          {errorMessage}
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
          <span className="truncate">{t('directDrop.alwaysAcceptFrom', { peerName: state.peerName })}</span>
        </label>
      )}

      {!isIncoming && state.autoAccepted && state.peerId && (
        <button
          type="button"
          onClick={handleDisableTrust}
          className="ab-target-min mb-2 w-full text-center text-[11px] underline underline-offset-2"
          style={{ color: 'var(--text-tertiary)' }}
        >
          {t('directDrop.stopAutoAccepting', { peerName: state.peerName })}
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
            {t('incomingTransfer.decline')}
          </button>
          <button
            type="button"
            onClick={handleAcceptIncoming}
            className="apple-press flex-1 h-9 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5"
            style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
          >
            <Check className="w-3.5 h-3.5" aria-hidden="true" />
            {t('common.accept')}
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={handleCancelOrClose}
          className="apple-press w-full h-9 rounded-xl text-xs font-semibold border"
          style={{
            background: 'var(--surface)',
            borderColor: 'var(--border)',
            color: 'var(--text-primary)',
          }}
        >
          {isDone || isError ? t('common.done') : t('common.cancel')}
        </button>
      )}
    </AccessibleModal>
  );
};

export const DirectDropManager = React.memo(DirectDropManagerImpl);
DirectDropManager.displayName = 'DirectDropManager';
