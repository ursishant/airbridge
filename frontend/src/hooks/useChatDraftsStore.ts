import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  createChatDraftsStore,
  type AppendStagedFilesResult,
  type ChatDraftsStore,
  type ChatDraftsStoreCallbacks,
  type ChatDraftsStoreSnapshot,
  type SendChannelAttachmentsOutcome,
  type SendChannelAttachmentsRequest,
} from '../utils/chatDraftsStore';

export interface ChatDraftsWorkspaceStore extends ChatDraftsStoreSnapshot {
  setDraftText: (channelId: string, nextText: string) => void;
  appendStagedFiles: (channelId: string, files: File[]) => AppendStagedFilesResult;
  removeStagedFile: (channelId: string, fileId: string) => void;
  discardPendingAttachments: (channelId: string) => void;
  clearChannelDraft: (channelId: string) => void;
  sendChannelAttachments: (
    request: SendChannelAttachmentsRequest
  ) => Promise<SendChannelAttachmentsOutcome>;
  cancelChannelUpload: (channelId: string) => void;
}

export function useChatDraftsStore(
  callbacks: ChatDraftsStoreCallbacks = {}
): ChatDraftsWorkspaceStore {
  const {
    uploadAttachments,
    sendMessage,
    isChatTabActive,
    onBackgroundUploadSent,
    onBackgroundSendFailed,
    onUploadFailed,
  } = callbacks;

  const [store] = useState<ChatDraftsStore>(() =>
    createChatDraftsStore({
      uploadAttachments,
      sendMessage,
      isChatTabActive,
      onBackgroundUploadSent,
      onBackgroundSendFailed,
      onUploadFailed,
    })
  );

  useEffect(() => {
    store.updateCallbacks({
      uploadAttachments,
      sendMessage,
      isChatTabActive,
      onBackgroundUploadSent,
      onBackgroundSendFailed,
      onUploadFailed,
    });
  }, [
    store,
    uploadAttachments,
    sendMessage,
    isChatTabActive,
    onBackgroundUploadSent,
    onBackgroundSendFailed,
    onUploadFailed,
  ]);

  useEffect(() => store.attach(), [store]);

  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot
  );

  return useMemo<ChatDraftsWorkspaceStore>(
    () => ({
      draftsByChannel: snapshot.draftsByChannel,
      activeUploadsByChannel: snapshot.activeUploadsByChannel,
      setDraftText: store.setDraftText,
      appendStagedFiles: store.appendStagedFiles,
      removeStagedFile: store.removeStagedFile,
      discardPendingAttachments: store.discardPendingAttachments,
      clearChannelDraft: store.clearChannelDraft,
      sendChannelAttachments: store.sendChannelAttachments,
      cancelChannelUpload: store.cancelChannelUpload,
    }),
    [snapshot, store]
  );
}
