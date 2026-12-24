import { serverUrl } from './serverUrl.ts';
import { getAuthHeaders } from './device.ts';
import {
  MAX_CHAT_ATTACHMENTS,
  sanitizeChatAttachments,
  type ChatAttachment,
} from './chatAttachments.ts';
import { ROOM_BROADCAST_CHANNEL } from './chatChannels.ts';

export const MAX_CONCURRENT_CHAT_ATTACHMENT_UPLOADS = 3;

export type StagedChatFileStatus = 'queued' | 'uploading' | 'uploaded' | 'error';

export interface StagedChatFile {
  id: string;
  file: File;
  previewUrl?: string;
  isImage: boolean;
  status: StagedChatFileStatus;
  progress: number;
  waitingApproval?: boolean;
  uploadedAttachment?: ChatAttachment;
  error?: string;
}

export interface ChatAttachmentUploadCallbacks {
  signal?: AbortSignal;
  onProgress?: (percent: number) => void;
  onWaitingApproval?: (waiting: boolean) => void;
}

export interface ChatAttachmentUploadQueue {
  enqueue: <T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  getActiveCount: () => number;
  getPendingCount: () => number;
}

export function createAbortError(message = 'Upload cancelled'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/**
 * Bounded concurrency queue for background chat attachment uploads so a burst
 * of staged files does not saturate LAN bandwidth or browser connection limits.
 */
export function createChatAttachmentUploadQueue(
  maxConcurrency = MAX_CONCURRENT_CHAT_ATTACHMENT_UPLOADS
): ChatAttachmentUploadQueue {
  const limit = Math.max(1, Math.floor(maxConcurrency));
  let activeCount = 0;

  interface QueueEntry {
    run: () => void;
    cancel: () => void;
  }

  const pending: QueueEntry[] = [];

  const pump = () => {
    while (activeCount < limit && pending.length > 0) {
      const next = pending.shift();
      if (!next) break;
      next.run();
    }
  };

  const enqueue = <T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let started = false;

      const onAbort = () => {
        if (settled || started) return;
        settled = true;
        const idx = pending.indexOf(entry);
        if (idx !== -1) {
          pending.splice(idx, 1);
        }
        reject(createAbortError());
      };

      const entry: QueueEntry = {
        run: () => {
          if (settled) return;
          if (signal?.aborted) {
            settled = true;
            signal.removeEventListener('abort', onAbort);
            reject(createAbortError());
            pump();
            return;
          }
          started = true;
          signal?.removeEventListener('abort', onAbort);
          activeCount += 1;
          let taskPromise: Promise<T>;
          try {
            taskPromise = Promise.resolve(task());
          } catch (syncErr) {
            taskPromise = Promise.reject(syncErr);
          }
          taskPromise
            .then(
              (value) => {
                if (!settled) {
                  settled = true;
                  resolve(value);
                }
              },
              (error) => {
                if (!settled) {
                  settled = true;
                  reject(error);
                }
              }
            )
            .finally(() => {
              activeCount = Math.max(0, activeCount - 1);
              pump();
            });
        },
        cancel: onAbort,
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      pending.push(entry);
      pump();
    });
  };

  return {
    enqueue,
    getActiveCount: () => activeCount,
    getPendingCount: () => pending.length,
  };
}

interface PreflightOutcome {
  transferToken?: string;
}

async function runSingleFileUploadPreflight(
  file: File,
  sender: string,
  callbacks?: ChatAttachmentUploadCallbacks
): Promise<PreflightOutcome> {
  const signal = callbacks?.signal;
  if (signal?.aborted) {
    throw createAbortError();
  }
  if (typeof fetch !== 'function') {
    return {};
  }

  const res = await fetch(serverUrl('/api/upload-preflight'), {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      sender,
      files: [
        {
          relativePath: file.name,
          name: file.name,
          size: file.size,
        },
      ],
    }),
    signal,
  });

  if (res.status === 404 || res.status === 501) {
    return {};
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      typeof data?.error === 'string' && data.error.trim()
        ? data.error.trim()
        : `Upload preflight failed (HTTP ${res.status})`
    );
  }

  if (data?.status === 'approved') {
    return {
      transferToken: typeof data.transferToken === 'string' ? data.transferToken : undefined,
    };
  }

  if (data?.status === 'pending' && typeof data.sessionId === 'string') {
    const sessionId = data.sessionId;
    callbacks?.onWaitingApproval?.(true);
    try {
      while (!signal?.aborted) {
        const statusRes = await fetch(
          serverUrl(`/api/upload-preflight/${encodeURIComponent(sessionId)}/status?waitMs=5000`),
          {
            method: 'GET',
            headers: getAuthHeaders(),
            signal,
          }
        );
        const statusData = await statusRes.json().catch(() => ({}));
        if (!statusRes.ok) {
          throw new Error(
            typeof statusData?.error === 'string' && statusData.error.trim()
              ? statusData.error.trim()
              : 'Failed to check host transfer approval'
          );
        }
        if (statusData?.status === 'approved') {
          return {
            transferToken:
              typeof statusData.transferToken === 'string' ? statusData.transferToken : undefined,
          };
        }
        if (statusData?.status === 'declined') {
          throw new Error(
            typeof statusData?.error === 'string' && statusData.error.trim()
              ? statusData.error.trim()
              : 'Transfer declined by host'
          );
        }
        if (statusData?.status === 'expired') {
          throw new Error(
            typeof statusData?.error === 'string' && statusData.error.trim()
              ? statusData.error.trim()
              : 'Transfer approval timed out'
          );
        }
      }
      throw createAbortError();
    } finally {
      callbacks?.onWaitingApproval?.(false);
    }
  }

  return {};
}

function sendSingleFileUploadXhr(
  file: File,
  sender: string,
  targetId: string | null | undefined,
  transferToken: string | undefined,
  callbacks?: ChatAttachmentUploadCallbacks
): Promise<ChatAttachment> {
  const signal = callbacks?.signal;
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const formData = new FormData();
  formData.append('sender', sender || 'Unknown Device');
  const cleanTargetId =
    typeof targetId === 'string' && targetId.trim().length > 0 && targetId !== ROOM_BROADCAST_CHANNEL
      ? targetId.trim()
      : null;
  if (cleanTargetId) {
    formData.append('recipients', JSON.stringify([cleanTargetId]));
  }
  formData.append('paths', JSON.stringify([file.name]));
  formData.append('files', file, file.name);

  return new Promise<ChatAttachment>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;

    const cleanupSignal = () => {
      signal?.removeEventListener('abort', handleAbort);
    };

    const finishResolve = (att: ChatAttachment) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      resolve(att);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      reject(err);
    };

    const handleAbort = () => {
      xhr.abort();
      finishReject(createAbortError());
    };

    if (signal) {
      signal.addEventListener('abort', handleAbort, { once: true });
    }

    xhr.open('POST', serverUrl('/api/upload'), true);
    const authHeaders = getAuthHeaders();
    for (const [key, val] of Object.entries(authHeaders)) {
      xhr.setRequestHeader(key, val);
    }
    if (transferToken) {
      xhr.setRequestHeader('X-Airbridge-Preflight-Token', transferToken);
    }

    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable || event.total <= 0) return;
        const pct = Math.min(99, Math.max(0, Math.round((event.loaded / event.total) * 100)));
        callbacks?.onProgress?.(pct);
      };
    }

    xhr.onload = () => {
      let data: { error?: string; files?: unknown } | null = null;
      try {
        data = xhr.responseText ? (JSON.parse(xhr.responseText) as { error?: string; files?: unknown }) : null;
      } catch {
        data = null;
      }

      if (xhr.status < 200 || xhr.status >= 300) {
        finishReject(
          new Error(
            typeof data?.error === 'string' && data.error.trim()
              ? data.error.trim()
              : `Upload failed (HTTP ${xhr.status})`
          )
        );
        return;
      }

      const uploaded = sanitizeChatAttachments(data?.files);
      if (uploaded.length === 0) {
        finishReject(new Error('No files were uploaded'));
        return;
      }
      callbacks?.onProgress?.(100);
      finishResolve(uploaded[0]);
    };

    xhr.onerror = () => {
      finishReject(new Error('Network error while uploading attachment'));
    };

    xhr.onabort = () => {
      finishReject(createAbortError());
    };

    xhr.send(formData);
  });
}

/**
 * Runs per-file `/api/upload-preflight` followed by a cancellable XHR `POST /api/upload`.
 */
export async function uploadSingleChatAttachment(
  file: File,
  sender: string,
  targetId?: string | null,
  callbacks?: ChatAttachmentUploadCallbacks
): Promise<ChatAttachment> {
  const preflight = await runSingleFileUploadPreflight(file, sender, callbacks);
  return sendSingleFileUploadXhr(file, sender, targetId, preflight.transferToken, callbacks);
}

/**
 * Cleans up eagerly uploaded chat attachment files from the Vault when the user
 * cancels or removes staged cards before sending the chat message.
 */
export async function cleanupUploadedChatAttachments(
  attachments: ChatAttachment[],
  options?: { keepalive?: boolean }
): Promise<boolean> {
  const filenames = Array.from(
    new Set(
      attachments
        .map((att) => (att.relativePath || att.name || '').trim())
        .filter((name) => name.length > 0)
    )
  );
  if (filenames.length === 0 || typeof fetch !== 'function') {
    return true;
  }

  try {
    if (filenames.length === 1) {
      const encoded = filenames[0]
        .split('/')
        .filter(Boolean)
        .map(encodeURIComponent)
        .join('/');
      const res = await fetch(serverUrl(`/api/files/${encoded}`), {
        method: 'DELETE',
        headers: getAuthHeaders(),
        keepalive: Boolean(options?.keepalive),
      });
      return res.ok || res.status === 404;
    }

    const res = await fetch(serverUrl('/api/files/bulk-delete'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ filenames }),
      keepalive: Boolean(options?.keepalive),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Partitions incoming files against the remaining attachment slots (capped at MAX_CHAT_ATTACHMENTS).
 */
export function partitionFilesForChatLimit<T>(
  existingCount: number,
  incoming: T[],
  maxAttachments = MAX_CHAT_ATTACHMENTS
): { accepted: T[]; droppedCount: number } {
  const safeExisting = Math.max(0, existingCount);
  const remainingSlots = Math.max(0, maxAttachments - safeExisting);
  if (remainingSlots === 0) {
    return { accepted: [], droppedCount: incoming.length };
  }
  const accepted = incoming.slice(0, remainingSlots);
  const droppedCount = Math.max(0, incoming.length - accepted.length);
  return { accepted, droppedCount };
}

/**
 * Extracts completed ChatAttachment metadata from staged cards without triggering re-uploads.
 */
export function resolveSendableAttachments(cards: Pick<StagedChatFile, 'status' | 'uploadedAttachment'>[]): {
  readyAttachments: ChatAttachment[];
  uploadingCount: number;
  failedCount: number;
} {
  const readyAttachments: ChatAttachment[] = [];
  let uploadingCount = 0;
  let failedCount = 0;

  for (const card of cards) {
    if (card.status === 'uploaded' && card.uploadedAttachment) {
      readyAttachments.push(card.uploadedAttachment);
    } else if (card.status === 'queued' || card.status === 'uploading') {
      uploadingCount += 1;
    } else if (card.status === 'error') {
      failedCount += 1;
    }
  }

  return { readyAttachments, uploadingCount, failedCount };
}
