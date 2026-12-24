import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_CHAT_ATTACHMENTS,
  MAX_CHAT_COMPOSER_LINES,
  buildChatAttachmentPaths,
  computeComposerTextareaHeight,
  isImageChatAttachment,
  sanitizeChatAttachments,
} from '../src/utils/chatAttachments.ts';
import {
  MAX_CONCURRENT_CHAT_ATTACHMENT_UPLOADS,
  cleanupUploadedChatAttachments,
  createChatAttachmentUploadQueue,
  isAbortError,
  partitionFilesForChatLimit,
  resolveSendableAttachments,
  uploadSingleChatAttachment,
} from '../src/utils/chatAttachmentUpload.ts';
import { sanitizeChatMessages } from '../src/utils/historyStore.ts';

describe('chatAttachments utilities', () => {
  it('sanitizes valid attachments, reconstructs canonical paths, and rejects traversal or hidden files', () => {
    const cleaned = sanitizeChatAttachments([
      {
        name: 'Q4-Design-Specs.pdf',
        relativePath: 'Q4-Design-Specs.pdf',
        path: 'javascript:alert(1)',
        size: 2457600,
        mimetype: 'application/pdf',
        uploadedAt: 1700000000000,
      },
      {
        name: 'checkout flow.png',
        relativePath: 'screens/checkout flow.png',
        path: '/evil/path',
        size: 430080,
        mimetype: 'image/png',
      },
      { name: 'passwd', relativePath: '../etc/passwd', path: '/api/files/passwd', size: 12 },
      { name: '.env', relativePath: '.env', path: '/api/files/.env', size: 12 },
      { name: 'config', relativePath: '.git/config', path: '/api/files/config', size: 12 },
      null,
      {},
    ]);

    assert.equal(cleaned.length, 2);
    assert.deepEqual(cleaned[0], {
      name: 'Q4-Design-Specs.pdf',
      relativePath: 'Q4-Design-Specs.pdf',
      path: '/api/files/Q4-Design-Specs.pdf',
      size: 2457600,
      mimetype: 'application/pdf',
      uploadedAt: 1700000000000,
    });
    assert.equal(cleaned[1].path, '/api/files/screens/checkout%20flow.png');
    assert.equal(cleaned[1].relativePath, 'screens/checkout flow.png');
  });

  it('caps sanitized attachments at MAX_CHAT_ATTACHMENTS', () => {
    const input = Array.from({ length: MAX_CHAT_ATTACHMENTS + 5 }, (_, i) => ({
      name: `file-${i}.txt`,
      relativePath: `file-${i}.txt`,
      path: `/api/files/file-${i}.txt`,
      size: 100 + i,
    }));
    const cleaned = sanitizeChatAttachments(input);
    assert.equal(cleaned.length, MAX_CHAT_ATTACHMENTS);
  });

  it('classifies raster images as inline images and excludes SVG and documents', () => {
    assert.equal(isImageChatAttachment({ name: 'shot.png', mimetype: 'image/png' }), true);
    assert.equal(isImageChatAttachment({ name: 'photo.JPG' }), true);
    assert.equal(isImageChatAttachment({ name: 'diagram.webp', mimetype: 'image/webp' }), true);
    assert.equal(isImageChatAttachment({ name: 'vector.svg', mimetype: 'image/svg+xml' }), false);
    assert.equal(isImageChatAttachment({ name: 'Q4-Design-Specs.pdf', mimetype: 'application/pdf' }), false);
  });

  it('builds canonical thumbnail, raw preview, and download paths', () => {
    const paths = buildChatAttachmentPaths({
      name: 'my shot.png',
      relativePath: 'my shot.png',
      path: '/api/files/my%20shot.png',
      size: 420000,
      uploadedAt: 123456,
    });
    assert.equal(paths.downloadPath, '/api/files/my%20shot.png');
    assert.equal(paths.rawPreviewPath, '/api/files-raw/my%20shot.png');
    assert.equal(paths.thumbnailPath, '/api/thumbnails/my%20shot.png?w=480&v=123456');
  });

  it('clamps composer textarea height at 5 lines before enabling internal scroll', () => {
    const oneLine = computeComposerTextareaHeight(40, 20, 20, MAX_CHAT_COMPOSER_LINES);
    assert.deepEqual(oneLine, { height: 40, shouldScroll: false });

    const threeLines = computeComposerTextareaHeight(80, 20, 20, MAX_CHAT_COMPOSER_LINES);
    assert.deepEqual(threeLines, { height: 80, shouldScroll: false });

    const eightLines = computeComposerTextareaHeight(180, 20, 20, MAX_CHAT_COMPOSER_LINES);
    assert.deepEqual(eightLines, { height: 120, shouldScroll: true });
  });

  it('preserves sanitized attachments across historyStore.sanitizeChatMessages hydration', () => {
    const hydrated = sanitizeChatMessages([
      {
        id: 'msg_1',
        text: 'Line 1\nLine 2',
        from: 'MacBook',
        fromId: 'dev_1',
        targetId: 'dev_2',
        targetName: 'iPhone 15 Pro',
        timestamp: 1000,
        attachments: [
          {
            name: 'checkout-flow.png',
            relativePath: 'checkout-flow.png',
            path: '/api/files/checkout-flow.png',
            size: 420000,
            mimetype: 'image/png',
          },
          {
            name: '.env',
            relativePath: '.env',
            path: '/api/files/.env',
            size: 10,
          },
        ],
      },
    ]);

    assert.equal(hydrated.length, 1);
    assert.equal(hydrated[0].text, 'Line 1\nLine 2');
    assert.equal(hydrated[0].attachments?.length, 1);
    assert.equal(hydrated[0].attachments?.[0].name, 'checkout-flow.png');
  });
});

describe('chatAttachmentUpload eager queue and cleanup', () => {
  it('enforces bounded concurrency and cancels queued tasks via AbortSignal', async () => {
    const queue = createChatAttachmentUploadQueue(MAX_CONCURRENT_CHAT_ATTACHMENT_UPLOADS);
    let active = 0;
    let peakActive = 0;
    const resolvers: Array<() => void> = [];

    const makeTask = (label: string) => () =>
      new Promise<string>((resolve) => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        resolvers.push(() => {
          active -= 1;
          resolve(label);
        });
      });

    const p1 = queue.enqueue(makeTask('f1'));
    const p2 = queue.enqueue(makeTask('f2'));
    const p3 = queue.enqueue(makeTask('f3'));
    const cancelController = new AbortController();
    const p4 = queue.enqueue(makeTask('f4-cancelled'), cancelController.signal);
    const p5 = queue.enqueue(makeTask('f5'));

    assert.equal(queue.getActiveCount(), 3);
    assert.equal(queue.getPendingCount(), 2);
    assert.equal(peakActive, 3);

    cancelController.abort();
    await assert.rejects(p4, (err: unknown) => isAbortError(err));
    assert.equal(queue.getPendingCount(), 1);

    // Finish first three, which should start f5
    while (resolvers.length > 0) {
      const done = resolvers.shift();
      done?.();
      await Promise.resolve();
      await Promise.resolve();
    }

    const results = await Promise.all([p1, p2, p3, p5]);
    assert.deepEqual(results, ['f1', 'f2', 'f3', 'f5']);
    assert.equal(peakActive, 3);
    assert.equal(queue.getActiveCount(), 0);
    assert.equal(queue.getPendingCount(), 0);
  });

  it('runs /api/upload-preflight and cancellable XHR /api/upload with progress reporting', async () => {
    const originalFetch = globalThis.fetch;
    const originalXhr = globalThis.XMLHttpRequest;
    const originalWindow = (globalThis as { window?: unknown }).window;
    const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

    (globalThis as { window?: unknown }).window = { location: { origin: 'http://127.0.0.1:5050' } };
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };

    const capturedHeaders: Record<string, string> = {};
    const progressValues: number[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      assert.ok(url.includes('/api/upload-preflight'));
      return new Response(
        JSON.stringify({ status: 'approved', transferToken: 'tok_preflight_123' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    class MockXMLHttpRequest {
      status = 200;
      responseText = '';
      upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
        onprogress: null,
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      open(method: string, url: string) {
        assert.equal(method, 'POST');
        assert.ok(url.includes('/api/upload'));
      }
      setRequestHeader(key: string, val: string) {
        capturedHeaders[key] = val;
      }
      send() {
        this.upload.onprogress?.({ lengthComputable: true, loaded: 58, total: 100 });
        this.responseText = JSON.stringify({
          success: true,
          files: [
            {
              name: 'demo-recording.mp4',
              relativePath: 'demo-recording.mp4',
              path: '/api/files/demo-recording.mp4',
              size: 100,
              mimetype: 'video/mp4',
            },
          ],
        });
        this.onload?.();
      }
      abort() {
        this.onabort?.();
      }
    }

    globalThis.XMLHttpRequest = MockXMLHttpRequest as unknown as typeof XMLHttpRequest;
    try {
      const file = new File(['video-bytes'], 'demo-recording.mp4', { type: 'video/mp4' });
      const uploaded = await uploadSingleChatAttachment(file, 'MacBook Pro', 'peer-1', {
        onProgress: (pct) => progressValues.push(pct),
      });

      assert.equal(capturedHeaders['X-Airbridge-Preflight-Token'], 'tok_preflight_123');
      assert.deepEqual(progressValues, [58, 100]);
      assert.equal(uploaded.name, 'demo-recording.mp4');
      assert.equal(uploaded.relativePath, 'demo-recording.mp4');
      assert.equal(uploaded.path, '/api/files/demo-recording.mp4');
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.XMLHttpRequest = originalXhr;
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = originalWindow;
      }
      if (originalLocalStorage === undefined) {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      } else {
        (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
      }
    }
  });

  it('cleans up single and multiple eagerly uploaded attachments via Vault delete endpoints', async () => {
    const originalFetch = globalThis.fetch;
    const originalWindow = (globalThis as { window?: unknown }).window;
    const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { window?: unknown }).window = { location: { origin: 'http://127.0.0.1:5050' } };
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };
    const calls: Array<{ url: string; method: string; body?: string }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method || 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as typeof fetch;

    try {
      const okSingle = await cleanupUploadedChatAttachments([
        {
          name: 'draft shot.png',
          relativePath: 'draft shot.png',
          path: '/api/files/draft%20shot.png',
          size: 42,
        },
      ]);
      assert.equal(okSingle, true);
      assert.equal(calls[0].method, 'DELETE');
      assert.ok(calls[0].url.endsWith('/api/files/draft%20shot.png'));

      const okBulk = await cleanupUploadedChatAttachments([
        { name: 'a.pdf', relativePath: 'a.pdf', path: '/api/files/a.pdf', size: 10 },
        { name: 'b.png', relativePath: 'b.png', path: '/api/files/b.png', size: 20 },
      ]);
      assert.equal(okBulk, true);
      assert.equal(calls[1].method, 'POST');
      assert.ok(calls[1].url.endsWith('/api/files/bulk-delete'));
      assert.deepEqual(JSON.parse(calls[1].body || '{}'), { filenames: ['a.pdf', 'b.png'] });
    } finally {
      globalThis.fetch = originalFetch;
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = originalWindow;
      }
      if (originalLocalStorage === undefined) {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      } else {
        (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
      }
    }
  });

  it('partitions files against MAX_CHAT_ATTACHMENTS and reuses uploaded metadata on Send retry', () => {
    const incoming = Array.from({ length: 6 }, (_, i) => `file-${i}.png`);
    const partial = partitionFilesForChatLimit(18, incoming, MAX_CHAT_ATTACHMENTS);
    assert.equal(partial.accepted.length, 2);
    assert.equal(partial.droppedCount, 4);

    const full = partitionFilesForChatLimit(20, incoming, MAX_CHAT_ATTACHMENTS);
    assert.equal(full.accepted.length, 0);
    assert.equal(full.droppedCount, 6);

    const readyMeta = {
      name: 'architecture-diagram.png',
      relativePath: 'architecture-diagram.png',
      path: '/api/files/architecture-diagram.png',
      size: 4200,
      mimetype: 'image/png',
    };
    const summary = resolveSendableAttachments([
      { status: 'uploaded', uploadedAttachment: readyMeta },
      { status: 'uploading' },
      { status: 'error' },
    ]);
    assert.deepEqual(summary.readyAttachments, [readyMeta]);
    assert.equal(summary.uploadingCount, 1);
    assert.equal(summary.failedCount, 1);
  });
});
