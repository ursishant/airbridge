import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_CHAT_ATTACHMENTS,
  type ChatAttachment,
  type ChatAttachmentUploadOptions,
  type ChatAttachmentUploadResult,
} from '../src/utils/chatAttachments.ts';
import {
  createChatDraftsStore,
  type BackgroundUploadNotice,
  type UploadFailureNotice,
} from '../src/utils/chatDraftsStore.ts';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAttachment(name: string, size = 128): ChatAttachment {
  return {
    name,
    relativePath: name,
    path: `/api/files/${encodeURIComponent(name)}`,
    size,
    mimetype: name.endsWith('.png') ? 'image/png' : 'text/plain',
  };
}

describe('chatDraftsStore workspace store', () => {
  it('preserves unsent text, staged file previews, and pending attachments across subscriber unmounts', () => {
    let urlCounter = 0;
    const revoked: string[] = [];
    const store = createChatDraftsStore({
      createObjectUrl: (file) => `blob:${++urlCounter}:${file.name}`,
      revokeObjectUrl: (url) => revoked.push(url),
    });

    const unsub1 = store.subscribe(() => {});
    store.setDraftText('__room__', 'Broadcast draft');
    store.appendStagedFiles('__room__', [
      new File(['img'], 'photo.png', { type: 'image/png' }),
    ]);
    store.setDraftText('peer-a', 'Private draft');

    // Simulate PeerChat unmounting when user switches to Transfer/Clipboard/Devices
    unsub1();

    assert.deepEqual(revoked, []);
    const snap = store.getSnapshot();
    assert.equal(snap.draftsByChannel['__room__']?.text, 'Broadcast draft');
    assert.equal(snap.draftsByChannel['__room__']?.stagedFiles.length, 1);
    assert.equal(snap.draftsByChannel['__room__']?.stagedFiles[0].previewUrl, 'blob:1:photo.png');
    assert.equal(snap.draftsByChannel['peer-a']?.text, 'Private draft');

    // Re-subscribe (returning to Chat tab) sees the exact same state
    const unsub2 = store.subscribe(() => {});
    assert.equal(store.getSnapshot().draftsByChannel['__room__']?.text, 'Broadcast draft');
    unsub2();
    store.dispose();
  });

  it('completes an upload in the background after leaving the Chat tab without aborting and notifies on completion', async () => {
    let chatTabActive = true;
    const revoked: string[] = [];
    const sentMessages: Array<{
      text: string;
      targetId?: string | null;
      targetName?: string | null;
      attachments?: ChatAttachment[];
    }> = [];
    const bgSentNotices: BackgroundUploadNotice[] = [];

    const deferred = createDeferred<ChatAttachmentUploadResult>();
    let capturedSignal: AbortSignal | undefined;

    const store = createChatDraftsStore({
      isChatTabActive: () => chatTabActive,
      createObjectUrl: () => 'blob:bg-1',
      revokeObjectUrl: (url) => revoked.push(url),
      uploadAttachments: async (_files, _targetId, options) => {
        capturedSignal = options.signal;
        options.onProgress?.({
          loadedBytes: 50,
          totalBytes: 100,
          percent: 50,
          fileCount: 1,
          phase: 'uploading',
        });
        return deferred.promise;
      },
      sendMessage: (text, targetId, targetName, attachments) => {
        sentMessages.push({ text, targetId, targetName, attachments });
        return true;
      },
      onBackgroundUploadSent: (notice) => bgSentNotices.push(notice),
    });

    const unsub = store.subscribe(() => {});
    store.setDraftText('peer-1', 'Check this shot');
    store.appendStagedFiles('peer-1', [
      new File(['abc'], 'shot.png', { type: 'image/png' }),
    ]);

    const uploadPromise = store.sendChannelAttachments({
      channelId: 'peer-1',
      isBroadcast: false,
      targetName: 'iPhone 15',
      targetLabel: 'iPhone 15',
    });

    assert.equal(store.getSnapshot().activeUploadsByChannel['peer-1']?.percent, 50);

    // User switches away from Chat tab -> PeerChat unmounts
    chatTabActive = false;
    unsub();

    assert.equal(capturedSignal?.aborted, false);
    assert.deepEqual(revoked, []);

    deferred.resolve({
      status: 'uploaded',
      attachments: [makeAttachment('shot.png', 3)],
    });

    const outcome = await uploadPromise;
    assert.equal(outcome, 'sent');
    assert.equal(capturedSignal?.aborted, false);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].text, 'Check this shot');
    assert.equal(sentMessages[0].targetId, 'peer-1');
    assert.equal(sentMessages[0].attachments?.[0].name, 'shot.png');
    assert.equal(store.getSnapshot().draftsByChannel['peer-1'], undefined);
    assert.equal(store.getSnapshot().activeUploadsByChannel['peer-1'], undefined);
    assert.deepEqual(revoked, ['blob:bg-1']);
    assert.deepEqual(bgSentNotices, [
      { channelId: 'peer-1', targetLabel: 'iPhone 15', attachmentCount: 1 },
    ]);
    store.dispose();
  });

  it('runs independent concurrent uploads across Channel A and Channel B without blocking each other', async () => {
    const deferredA = createDeferred<ChatAttachmentUploadResult>();
    const deferredB = createDeferred<ChatAttachmentUploadResult>();
    const signals = new Map<string, AbortSignal | undefined>();
    const sentTargets: string[] = [];

    const store = createChatDraftsStore({
      isChatTabActive: () => true,
      createObjectUrl: (file) => `blob:${file.name}`,
      revokeObjectUrl: () => {},
      uploadAttachments: async (_files, targetId, options: ChatAttachmentUploadOptions) => {
        const key = targetId ?? '__room__';
        signals.set(key, options.signal);
        return key === 'channel-a' ? deferredA.promise : deferredB.promise;
      },
      sendMessage: (_text, targetId) => {
        sentTargets.push(targetId ?? '__room__');
        return true;
      },
    });

    store.appendStagedFiles('channel-a', [new File(['a'], 'a.txt', { type: 'text/plain' })]);
    store.appendStagedFiles('channel-b', [new File(['b'], 'b.txt', { type: 'text/plain' })]);

    const promiseA = store.sendChannelAttachments({
      channelId: 'channel-a',
      isBroadcast: false,
      targetName: 'Alice',
    });
    const promiseB = store.sendChannelAttachments({
      channelId: 'channel-b',
      isBroadcast: false,
      targetName: 'Bob',
    });

    // Both uploads are active simultaneously with distinct AbortSignals
    assert.ok(store.getSnapshot().activeUploadsByChannel['channel-a']);
    assert.ok(store.getSnapshot().activeUploadsByChannel['channel-b']);
    assert.notEqual(signals.get('channel-a'), signals.get('channel-b'));

    // Channel B finishes while Channel A is still in flight
    deferredB.resolve({ status: 'uploaded', attachments: [makeAttachment('b.txt', 1)] });
    assert.equal(await promiseB, 'sent');
    assert.equal(store.getSnapshot().activeUploadsByChannel['channel-b'], undefined);
    assert.ok(store.getSnapshot().activeUploadsByChannel['channel-a']);

    // Channel A finishes next
    deferredA.resolve({ status: 'uploaded', attachments: [makeAttachment('a.txt', 1)] });
    assert.equal(await promiseA, 'sent');
    assert.equal(store.getSnapshot().activeUploadsByChannel['channel-a'], undefined);
    assert.deepEqual(sentTargets, ['channel-b', 'channel-a']);
    store.dispose();
  });

  it('preserves files staged and text edited mid-upload, revoking only the uploaded batch', async () => {
    let idSeq = 0;
    const revoked: string[] = [];
    const deferred = createDeferred<ChatAttachmentUploadResult>();

    const store = createChatDraftsStore({
      isChatTabActive: () => true,
      generateFileId: () => `id-${++idSeq}`,
      createObjectUrl: (file) => `blob:${file.name}`,
      revokeObjectUrl: (url) => revoked.push(url),
      uploadAttachments: async () => deferred.promise,
      sendMessage: () => true,
    });

    store.setDraftText('channel-a', 'First caption');
    store.appendStagedFiles('channel-a', [
      new File(['1'], 'first.png', { type: 'image/png' }),
    ]);

    const uploadPromise = store.sendChannelAttachments({
      channelId: 'channel-a',
      isBroadcast: false,
      targetName: 'Alice',
    });

    // Stage a second file and edit text while the first upload is still running
    store.appendStagedFiles('channel-a', [
      new File(['2'], 'second.png', { type: 'image/png' }),
    ]);
    store.setDraftText('channel-a', 'Second caption');

    deferred.resolve({
      status: 'uploaded',
      attachments: [makeAttachment('first.png', 1)],
    });

    assert.equal(await uploadPromise, 'sent');

    // Only first.png was revoked and removed; second.png and edited text remain
    assert.deepEqual(revoked, ['blob:first.png']);
    const remaining = store.getSnapshot().draftsByChannel['channel-a'];
    assert.ok(remaining);
    assert.equal(remaining.text, 'Second caption');
    assert.equal(remaining.stagedFiles.length, 1);
    assert.equal(remaining.stagedFiles[0].id, 'id-2');
    assert.equal(remaining.stagedFiles[0].previewUrl, 'blob:second.png');
    store.dispose();
  });

  it('clears unchanged draft text while keeping files staged mid-upload', async () => {
    const deferred = createDeferred<ChatAttachmentUploadResult>();
    const store = createChatDraftsStore({
      isChatTabActive: () => true,
      createObjectUrl: (file) => `blob:${file.name}`,
      revokeObjectUrl: () => {},
      uploadAttachments: async () => deferred.promise,
      sendMessage: () => true,
    });

    store.setDraftText('channel-a', 'Unchanged caption');
    store.appendStagedFiles('channel-a', [new File(['1'], 'a.png', { type: 'image/png' })]);

    const uploadPromise = store.sendChannelAttachments({
      channelId: 'channel-a',
      isBroadcast: false,
      targetName: 'Alice',
    });

    store.appendStagedFiles('channel-a', [new File(['2'], 'b.png', { type: 'image/png' })]);
    deferred.resolve({ status: 'uploaded', attachments: [makeAttachment('a.png', 1)] });

    assert.equal(await uploadPromise, 'sent');
    const remaining = store.getSnapshot().draftsByChannel['channel-a'];
    assert.ok(remaining);
    assert.equal(remaining.text, '');
    assert.equal(remaining.stagedFiles.length, 1);
    assert.equal(remaining.stagedFiles[0].file.name, 'b.png');
    store.dispose();
  });

  it('cancels only the targeted channel upload and leaves its draft intact for retry', async () => {
    const deferredA = createDeferred<ChatAttachmentUploadResult>();
    const deferredB = createDeferred<ChatAttachmentUploadResult>();
    const revoked: string[] = [];
    const failureNotices: UploadFailureNotice[] = [];
    let signalA: AbortSignal | undefined;
    let signalB: AbortSignal | undefined;

    const store = createChatDraftsStore({
      isChatTabActive: () => true,
      createObjectUrl: (file) => `blob:${file.name}`,
      revokeObjectUrl: (url) => revoked.push(url),
      uploadAttachments: async (_files, targetId, options) => {
        if (targetId === 'channel-a') {
          signalA = options.signal;
          options.signal?.addEventListener('abort', () => {
            deferredA.resolve({ status: 'cancelled' });
          });
          return deferredA.promise;
        }
        signalB = options.signal;
        return deferredB.promise;
      },
      sendMessage: () => true,
      onUploadFailed: (notice) => failureNotices.push(notice),
    });

    store.setDraftText('channel-a', 'Retry me');
    store.appendStagedFiles('channel-a', [new File(['a'], 'a.png', { type: 'image/png' })]);
    store.appendStagedFiles('channel-b', [new File(['b'], 'b.png', { type: 'image/png' })]);

    const promiseA = store.sendChannelAttachments({
      channelId: 'channel-a',
      isBroadcast: false,
      targetName: 'Alice',
    });
    const promiseB = store.sendChannelAttachments({
      channelId: 'channel-b',
      isBroadcast: false,
      targetName: 'Bob',
    });

    store.cancelChannelUpload('channel-a');

    assert.equal(await promiseA, 'cancelled');
    assert.equal(signalA?.aborted, true);
    assert.equal(signalB?.aborted, false);
    assert.deepEqual(failureNotices, []);
    assert.deepEqual(revoked, []);

    // Channel A draft stays intact for retry
    const draftA = store.getSnapshot().draftsByChannel['channel-a'];
    assert.equal(draftA?.text, 'Retry me');
    assert.equal(draftA?.stagedFiles.length, 1);
    assert.equal(draftA?.stagedFiles[0].previewUrl, 'blob:a.png');

    // Channel B still completes unaffected
    deferredB.resolve({ status: 'uploaded', attachments: [makeAttachment('b.png', 1)] });
    assert.equal(await promiseB, 'sent');
    assert.deepEqual(revoked, ['blob:b.png']);
    store.dispose();
  });

  it('retains pendingUploadedAttachments without deleting mid-upload staged files when sendMessage returns false', async () => {
    const revoked: string[] = [];
    const bgFailedNotices: BackgroundUploadNotice[] = [];
    const deferred = createDeferred<ChatAttachmentUploadResult>();

    const store = createChatDraftsStore({
      isChatTabActive: () => false,
      createObjectUrl: (file) => `blob:${file.name}`,
      revokeObjectUrl: (url) => revoked.push(url),
      uploadAttachments: async () => deferred.promise,
      sendMessage: () => false,
      onBackgroundSendFailed: (notice) => bgFailedNotices.push(notice),
    });

    store.setDraftText('channel-a', 'Keep caption');
    store.appendStagedFiles('channel-a', [new File(['1'], 'batch1.png', { type: 'image/png' })]);

    const uploadPromise = store.sendChannelAttachments({
      channelId: 'channel-a',
      isBroadcast: false,
      targetName: 'Alice',
      targetLabel: 'Alice',
    });

    // Stage a new file while the upload is running
    store.appendStagedFiles('channel-a', [new File(['2'], 'batch2.png', { type: 'image/png' })]);

    deferred.resolve({
      status: 'uploaded',
      attachments: [makeAttachment('batch1.png', 1)],
    });

    assert.equal(await uploadPromise, 'send-failed');
    assert.deepEqual(revoked, ['blob:batch1.png']);

    const draft = store.getSnapshot().draftsByChannel['channel-a'];
    assert.ok(draft);
    assert.equal(draft.text, 'Keep caption');
    assert.equal(draft.pendingUploadedAttachments.length, 1);
    assert.equal(draft.pendingUploadedAttachments[0].name, 'batch1.png');
    assert.equal(draft.stagedFiles.length, 1);
    assert.equal(draft.stagedFiles[0].file.name, 'batch2.png');
    assert.equal(draft.stagedFiles[0].previewUrl, 'blob:batch2.png');
    assert.deepEqual(bgFailedNotices, [
      { channelId: 'channel-a', targetLabel: 'Alice', attachmentCount: 1 },
    ]);
    store.dispose();
  });

  it('surfaces upload failures and keeps draft intact for retry', async () => {
    const failureNotices: UploadFailureNotice[] = [];
    const store = createChatDraftsStore({
      isChatTabActive: () => false,
      createObjectUrl: (file) => `blob:${file.name}`,
      revokeObjectUrl: () => {},
      uploadAttachments: async () => ({ status: 'failed', error: 'Host declined transfer' }),
      sendMessage: () => true,
      onUploadFailed: (notice) => failureNotices.push(notice),
    });

    store.appendStagedFiles('__room__', [new File(['x'], 'doc.pdf', { type: 'application/pdf' })]);
    const outcome = await store.sendChannelAttachments({
      channelId: '__room__',
      isBroadcast: true,
      targetLabel: 'Room Broadcast',
    });

    assert.equal(outcome, 'upload-failed');
    assert.deepEqual(failureNotices, [
      { channelId: '__room__', targetLabel: 'Room Broadcast', error: 'Host declined transfer' },
    ]);
    assert.equal(store.getSnapshot().draftsByChannel['__room__']?.stagedFiles.length, 1);
    store.dispose();
  });

  it('enforces MAX_CHAT_ATTACHMENTS in appendStagedFiles', () => {
    const store = createChatDraftsStore({
      createObjectUrl: () => undefined,
      revokeObjectUrl: () => {},
    });

    const files = Array.from(
      { length: MAX_CHAT_ATTACHMENTS + 5 },
      (_, idx) => new File(['x'], `file-${idx}.txt`, { type: 'text/plain' })
    );
    const result = store.appendStagedFiles('__room__', files);
    assert.equal(result.acceptedCount, MAX_CHAT_ATTACHMENTS);
    assert.equal(result.skippedCount, 5);
    assert.equal(store.getSnapshot().draftsByChannel['__room__']?.stagedFiles.length, MAX_CHAT_ATTACHMENTS);
    store.dispose();
  });

  it('aborts all in-flight uploads and revokes all remaining preview URLs only when dispose() is called', () => {
    const revoked: string[] = [];
    let capturedSignal: AbortSignal | undefined;

    const store = createChatDraftsStore({
      createObjectUrl: (file) => `blob:${file.name}`,
      revokeObjectUrl: (url) => revoked.push(url),
      uploadAttachments: async (_files, _targetId, options) => {
        capturedSignal = options.signal;
        return new Promise(() => {});
      },
      sendMessage: () => true,
    });

    store.appendStagedFiles('channel-a', [new File(['a'], 'a.png', { type: 'image/png' })]);
    store.appendStagedFiles('channel-b', [new File(['b'], 'b.png', { type: 'image/png' })]);

    void store.sendChannelAttachments({
      channelId: 'channel-a',
      isBroadcast: false,
      targetName: 'Alice',
    });

    assert.equal(capturedSignal?.aborted, false);
    assert.deepEqual(revoked, []);

    store.dispose();

    assert.equal(capturedSignal?.aborted, true);
    assert.deepEqual(revoked.sort(), ['blob:a.png', 'blob:b.png']);
    assert.deepEqual(store.getSnapshot().draftsByChannel, {});
    assert.deepEqual(store.getSnapshot().activeUploadsByChannel, {});
  });
});
