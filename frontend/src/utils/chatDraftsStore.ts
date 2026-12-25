import {
  EMPTY_CHANNEL_DRAFT,
  MAX_CHAT_ATTACHMENTS,
  hasChannelDraftContent,
  isImageChatAttachment,
  partitionStagedAttachmentLimit,
  type ChannelChatDraft,
  type ChatAttachment,
  type ChatAttachmentUploadOptions,
  type ChatAttachmentUploadProgress,
  type ChatAttachmentUploadResult,
  type StagedChatFile,
} from './chatAttachments.ts';

export interface ChatDraftsStoreSnapshot {
  draftsByChannel: Record<string, ChannelChatDraft>;
  activeUploadsByChannel: Record<string, ChatAttachmentUploadProgress>;
}

export type UploadChannelAttachmentsFn = (
  files: File[],
  targetId: string | null,
  options: ChatAttachmentUploadOptions
) => Promise<ChatAttachmentUploadResult>;

export type SendChannelMessageFn = (
  text: string,
  targetId?: string | null,
  targetName?: string | null,
  attachments?: ChatAttachment[]
) => boolean;

export interface BackgroundUploadNotice {
  channelId: string;
  targetLabel: string;
  attachmentCount: number;
}

export interface UploadFailureNotice {
  channelId: string;
  targetLabel: string;
  error: string;
}

export interface ChatDraftsStoreCallbacks {
  uploadAttachments?: UploadChannelAttachmentsFn;
  sendMessage?: SendChannelMessageFn;
  isChatTabActive?: () => boolean;
  onBackgroundUploadSent?: (notice: BackgroundUploadNotice) => void;
  onBackgroundSendFailed?: (notice: BackgroundUploadNotice) => void;
  onUploadFailed?: (notice: UploadFailureNotice) => void;
}

export interface ChatDraftsStoreOptions extends ChatDraftsStoreCallbacks {
  createObjectUrl?: (file: File) => string | undefined;
  revokeObjectUrl?: (url: string) => void;
  generateFileId?: () => string;
}

export interface SendChannelAttachmentsRequest {
  channelId: string;
  isBroadcast: boolean;
  targetName?: string | null;
  targetLabel?: string;
  onProgress?: (progress: ChatAttachmentUploadProgress) => void;
  onFailed?: (error: string) => void;
  onSendFailed?: (attachmentCount: number) => void;
}

export type SendChannelAttachmentsOutcome =
  | 'sent'
  | 'send-failed'
  | 'cancelled'
  | 'upload-failed'
  | 'noop';

export interface AppendStagedFilesResult {
  acceptedCount: number;
  skippedCount: number;
  added: StagedChatFile[];
}

export interface ChatDraftsStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => ChatDraftsStoreSnapshot;
  updateCallbacks: (next: ChatDraftsStoreCallbacks) => void;
  setDraftText: (channelId: string, nextText: string) => void;
  appendStagedFiles: (channelId: string, files: File[]) => AppendStagedFilesResult;
  removeStagedFile: (channelId: string, fileId: string) => void;
  discardPendingAttachments: (channelId: string) => void;
  clearChannelDraft: (channelId: string) => void;
  sendChannelAttachments: (
    request: SendChannelAttachmentsRequest
  ) => Promise<SendChannelAttachmentsOutcome>;
  cancelChannelUpload: (channelId: string) => void;
  attach: () => () => void;
  dispose: () => void;
}

function defaultCreateObjectUrl(file: File): string | undefined {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return undefined;
  }
  try {
    return URL.createObjectURL(file);
  } catch {
    return undefined;
  }
}

function defaultRevokeObjectUrl(url: string): void {
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') {
    return;
  }
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore revoke errors during teardown
  }
}

function defaultGenerateFileId(): string {
  return `staged_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

export function createChatDraftsStore(options: ChatDraftsStoreOptions = {}): ChatDraftsStore {
  const createObjectUrl = options.createObjectUrl ?? defaultCreateObjectUrl;
  const revokeObjectUrl = options.revokeObjectUrl ?? defaultRevokeObjectUrl;
  const generateFileId = options.generateFileId ?? defaultGenerateFileId;

  let callbacks: ChatDraftsStoreCallbacks = {
    uploadAttachments: options.uploadAttachments,
    sendMessage: options.sendMessage,
    isChatTabActive: options.isChatTabActive,
    onBackgroundUploadSent: options.onBackgroundUploadSent,
    onBackgroundSendFailed: options.onBackgroundSendFailed,
    onUploadFailed: options.onUploadFailed,
  };

  let snapshot: ChatDraftsStoreSnapshot = {
    draftsByChannel: {},
    activeUploadsByChannel: {},
  };

  let disposed = false;
  const listeners = new Set<() => void>();
  const abortControllersByChannel = new Map<string, AbortController>();

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const setDrafts = (nextDrafts: Record<string, ChannelChatDraft>) => {
    if (nextDrafts === snapshot.draftsByChannel) return;
    snapshot = {
      ...snapshot,
      draftsByChannel: nextDrafts,
    };
    emit();
  };

  const setActiveUploads = (
    nextUploads: Record<string, ChatAttachmentUploadProgress>
  ) => {
    if (nextUploads === snapshot.activeUploadsByChannel) return;
    snapshot = {
      ...snapshot,
      activeUploadsByChannel: nextUploads,
    };
    emit();
  };

  const safeRevokeItem = (item: StagedChatFile) => {
    if (item.previewUrl) {
      revokeObjectUrl(item.previewUrl);
    }
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const getSnapshot = (): ChatDraftsStoreSnapshot => snapshot;

  const updateCallbacks = (next: ChatDraftsStoreCallbacks): void => {
    callbacks = {
      ...callbacks,
      ...next,
    };
  };

  const setDraftText = (channelId: string, nextText: string): void => {
    if (disposed) return;
    const prev = snapshot.draftsByChannel;
    const existing = prev[channelId] ?? EMPTY_CHANNEL_DRAFT;
    if (existing.text === nextText) return;
    const updated: ChannelChatDraft = { ...existing, text: nextText };
    if (!hasChannelDraftContent(updated)) {
      if (!(channelId in prev)) return;
      const next = { ...prev };
      delete next[channelId];
      setDrafts(next);
      return;
    }
    setDrafts({ ...prev, [channelId]: updated });
  };

  const appendStagedFiles = (channelId: string, files: File[]): AppendStagedFilesResult => {
    if (disposed || files.length === 0) {
      return { acceptedCount: 0, skippedCount: 0, added: [] };
    }
    const prev = snapshot.draftsByChannel;
    const existing = prev[channelId] ?? EMPTY_CHANNEL_DRAFT;
    const { acceptedCount, skippedCount } = partitionStagedAttachmentLimit(
      existing.stagedFiles.length,
      files.length,
      MAX_CHAT_ATTACHMENTS
    );
    if (acceptedCount === 0) {
      return { acceptedCount: 0, skippedCount, added: [] };
    }

    const added: StagedChatFile[] = files.slice(0, acceptedCount).map((file) => {
      const isImage = isImageChatAttachment({ name: file.name, mimetype: file.type });
      return {
        id: generateFileId(),
        file,
        isImage,
        previewUrl: isImage ? createObjectUrl(file) : undefined,
      };
    });

    setDrafts({
      ...prev,
      [channelId]: {
        ...existing,
        stagedFiles: [...existing.stagedFiles, ...added],
      },
    });

    return { acceptedCount, skippedCount, added };
  };

  const removeStagedFile = (channelId: string, fileId: string): void => {
    if (disposed) return;
    const prev = snapshot.draftsByChannel;
    const existing = prev[channelId];
    if (!existing) return;
    const target = existing.stagedFiles.find((item) => item.id === fileId);
    if (!target) return;
    safeRevokeItem(target);
    const remainingFiles = existing.stagedFiles.filter((item) => item.id !== fileId);
    const updated: ChannelChatDraft = { ...existing, stagedFiles: remainingFiles };
    if (!hasChannelDraftContent(updated)) {
      const next = { ...prev };
      delete next[channelId];
      setDrafts(next);
      return;
    }
    setDrafts({ ...prev, [channelId]: updated });
  };

  const discardPendingAttachments = (channelId: string): void => {
    if (disposed) return;
    const prev = snapshot.draftsByChannel;
    const existing = prev[channelId];
    if (!existing) return;
    for (const item of existing.stagedFiles) {
      safeRevokeItem(item);
    }
    const updated: ChannelChatDraft = {
      ...existing,
      stagedFiles: [],
      pendingUploadedAttachments: [],
    };
    if (!hasChannelDraftContent(updated)) {
      const next = { ...prev };
      delete next[channelId];
      setDrafts(next);
      return;
    }
    setDrafts({ ...prev, [channelId]: updated });
  };

  const clearChannelDraft = (channelId: string): void => {
    if (disposed) return;
    const prev = snapshot.draftsByChannel;
    const existing = prev[channelId];
    if (!existing) return;
    for (const item of existing.stagedFiles) {
      safeRevokeItem(item);
    }
    const next = { ...prev };
    delete next[channelId];
    setDrafts(next);
  };

  const sendChannelAttachments = async (
    request: SendChannelAttachmentsRequest
  ): Promise<SendChannelAttachmentsOutcome> => {
    const { channelId, isBroadcast, targetName, targetLabel } = request;
    if (disposed) return 'noop';
    if (abortControllersByChannel.has(channelId)) return 'noop';
    const uploadFn = callbacks.uploadAttachments;
    const sendFn = callbacks.sendMessage;
    if (!uploadFn || !sendFn) return 'noop';

    const currentDraft = snapshot.draftsByChannel[channelId];
    if (!currentDraft || currentDraft.stagedFiles.length === 0) return 'noop';

    const snapshotFiles = currentDraft.stagedFiles.map((item) => item.file);
    const snapshotFileIds = new Set(currentDraft.stagedFiles.map((item) => item.id));
    const snapshotPending = [...currentDraft.pendingUploadedAttachments];
    const snapshotRawText = currentDraft.text;
    const trimmedText = currentDraft.text.trim();
    const totalBytes = snapshotFiles.reduce((sum, file) => sum + (file.size || 0), 0);
    const resolvedTargetLabel = targetLabel || targetName || channelId;

    const controller = new AbortController();
    abortControllersByChannel.set(channelId, controller);
    setActiveUploads({
      ...snapshot.activeUploadsByChannel,
      [channelId]: {
        loadedBytes: 0,
        totalBytes,
        percent: 0,
        fileCount: snapshotFiles.length,
        phase: 'preflight',
      },
    });

    try {
      const result = await uploadFn(snapshotFiles, isBroadcast ? null : channelId, {
        signal: controller.signal,
        onProgress: (progress) => {
          if (disposed || controller.signal.aborted) return;
          if (abortControllersByChannel.get(channelId) !== controller) return;
          setActiveUploads({
            ...snapshot.activeUploadsByChannel,
            [channelId]: progress,
          });
          request.onProgress?.(progress);
        },
      });

      if (disposed || controller.signal.aborted || result.status === 'cancelled') {
        return 'cancelled';
      }

      if (result.status === 'failed') {
        if (result.error) {
          callbacks.onUploadFailed?.({
            channelId,
            targetLabel: resolvedTargetLabel,
            error: result.error,
          });
        }
        request.onFailed?.(result.error || '');
        return 'upload-failed';
      }

      if (result.attachments.length === 0) {
        callbacks.onUploadFailed?.({
          channelId,
          targetLabel: resolvedTargetLabel,
          error: 'No files were uploaded',
        });
        request.onFailed?.('');
        return 'upload-failed';
      }

      const combinedAttachments = [...snapshotPending, ...result.attachments];
      const latestSendFn = callbacks.sendMessage ?? sendFn;
      const sent = isBroadcast
        ? latestSendFn(trimmedText, undefined, undefined, combinedAttachments)
        : latestSendFn(trimmedText, channelId, targetName, combinedAttachments);

      const prevDrafts = snapshot.draftsByChannel;
      const latestDraft = prevDrafts[channelId] ?? EMPTY_CHANNEL_DRAFT;
      const remainingStagedFiles: StagedChatFile[] = [];
      for (const item of latestDraft.stagedFiles) {
        if (snapshotFileIds.has(item.id)) {
          safeRevokeItem(item);
        } else {
          remainingStagedFiles.push(item);
        }
      }

      if (sent) {
        const nextText = latestDraft.text === snapshotRawText ? '' : latestDraft.text;
        const updated: ChannelChatDraft = {
          text: nextText,
          stagedFiles: remainingStagedFiles,
          pendingUploadedAttachments: [],
        };
        if (!hasChannelDraftContent(updated)) {
          if (channelId in prevDrafts) {
            const next = { ...prevDrafts };
            delete next[channelId];
            setDrafts(next);
          }
        } else {
          setDrafts({ ...prevDrafts, [channelId]: updated });
        }

        if (callbacks.isChatTabActive && !callbacks.isChatTabActive()) {
          callbacks.onBackgroundUploadSent?.({
            channelId,
            targetLabel: resolvedTargetLabel,
            attachmentCount: combinedAttachments.length,
          });
        }
        return 'sent';
      }

      setDrafts({
        ...prevDrafts,
        [channelId]: {
          ...latestDraft,
          stagedFiles: remainingStagedFiles,
          pendingUploadedAttachments: combinedAttachments,
        },
      });

      if (callbacks.isChatTabActive && !callbacks.isChatTabActive()) {
        callbacks.onBackgroundSendFailed?.({
          channelId,
          targetLabel: resolvedTargetLabel,
          attachmentCount: combinedAttachments.length,
        });
      }
      request.onSendFailed?.(combinedAttachments.length);
      return 'send-failed';
    } catch (err) {
      if (disposed || controller.signal.aborted) {
        return 'cancelled';
      }
      const rawError = err instanceof Error ? err.message : '';
      callbacks.onUploadFailed?.({
        channelId,
        targetLabel: resolvedTargetLabel,
        error: rawError || 'Failed to upload chat attachments',
      });
      request.onFailed?.(rawError);
      return 'upload-failed';
    } finally {
      if (abortControllersByChannel.get(channelId) === controller) {
        abortControllersByChannel.delete(channelId);
        if (channelId in snapshot.activeUploadsByChannel) {
          const next = { ...snapshot.activeUploadsByChannel };
          delete next[channelId];
          setActiveUploads(next);
        }
      }
    }
  };

  const cancelChannelUpload = (channelId: string): void => {
    abortControllersByChannel.get(channelId)?.abort();
  };

  const attach = (): (() => void) => {
    disposed = false;
    return () => {
      dispose();
    };
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const controller of abortControllersByChannel.values()) {
      controller.abort();
    }
    abortControllersByChannel.clear();
    for (const draft of Object.values(snapshot.draftsByChannel)) {
      for (const item of draft.stagedFiles) {
        safeRevokeItem(item);
      }
    }
    snapshot = {
      draftsByChannel: {},
      activeUploadsByChannel: {},
    };
  };

  return {
    subscribe,
    getSnapshot,
    updateCallbacks,
    setDraftText,
    appendStagedFiles,
    removeStagedFile,
    discardPendingAttachments,
    clearChannelDraft,
    sendChannelAttachments,
    cancelChannelUpload,
    attach,
    dispose,
  };
}
