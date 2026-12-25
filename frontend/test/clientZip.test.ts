import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

interface MockAnchor {
  href: string;
  download: string;
  style: { display: string };
  clicked: boolean;
  click: () => void;
}

describe('clientZip streaming PKZIP writer & encrypted bundle decryptor', () => {
  let vite: ViteDevServer;
  let e2eeMod: typeof import('../src/utils/e2ee.ts');
  let zipMod: typeof import('../src/utils/clientZip.ts');

  const originalDocument = (globalThis as any).document;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  let createdAnchors: MockAnchor[] = [];
  let capturedBlobs: Blob[] = [];

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    e2eeMod = (await vite.ssrLoadModule('/src/utils/e2ee.ts')) as typeof import('../src/utils/e2ee.ts');
    zipMod = (await vite.ssrLoadModule(
      '/src/utils/clientZip.ts'
    )) as typeof import('../src/utils/clientZip.ts');
  });

  after(async () => {
    await vite.close();
  });

  beforeEach(() => {
    createdAnchors = [];
    capturedBlobs = [];

    (globalThis as any).document = {
      createElement(tag: string) {
        assert.equal(tag, 'a');
        const anchor: MockAnchor = {
          href: '',
          download: '',
          style: { display: '' },
          clicked: false,
          click() {
            this.clicked = true;
          },
        };
        createdAnchors.push(anchor);
        return anchor;
      },
      body: {
        appendChild(el: MockAnchor) {
          return el;
        },
        removeChild(el: MockAnchor) {
          return el;
        },
      },
    };

    URL.createObjectURL = (blob: Blob) => {
      capturedBlobs.push(blob);
      return `blob:zip-${capturedBlobs.length}`;
    };
    URL.revokeObjectURL = () => {};
  });

  afterEach(() => {
    if (originalDocument === undefined) {
      delete (globalThis as any).document;
    } else {
      (globalThis as any).document = originalDocument;
    }
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  function inspectZipWithPython(zipBytes: Uint8Array): Record<string, string> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-client-zip-'));
    const zipPath = path.join(tmpDir, 'test.zip');
    try {
      fs.writeFileSync(zipPath, zipBytes);
      const out = execFileSync(
        'python3',
        [
          '-c',
          'import json, sys, zipfile\n' +
            'with zipfile.ZipFile(sys.argv[1], "r") as z:\n' +
            '  assert z.testzip() is None\n' +
            '  print(json.dumps({name: z.read(name).decode("utf-8") for name in z.namelist()}))\n',
          zipPath,
        ],
        { encoding: 'utf8' }
      );
      return JSON.parse(out) as Record<string, string>;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it('builds valid PKZIP archives with streaming entries, UTF-8 names, and deduplication', async () => {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const writer = zipMod.createStreamingZipWriter({
      write: (chunk) => {
        chunks.push(chunk);
      },
    });

    const streamA = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('Hello '));
        controller.enqueue(new TextEncoder().encode('AirBridge!'));
        controller.close();
      },
    });

    await writer.addStreamEntry('../unsafe/report.txt', streamA);
    await writer.addBytesEntry('unsafe/report.txt', new TextEncoder().encode('Second copy'));
    await writer.addBytesEntry('日本語-notes.md', new TextEncoder().encode('UTF-8 content'));
    const finalized = await writer.finalize();

    assert.equal(finalized.entryCount, 3);
    const totalLen = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    assert.equal(finalized.totalBytes, totalLen);

    const zipBytes = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      zipBytes.set(c, offset);
      offset += c.byteLength;
    }

    const extracted = inspectZipWithPython(zipBytes);
    assert.deepEqual(extracted, {
      'unsafe/report.txt': 'Hello AirBridge!',
      'unsafe/report (2).txt': 'Second copy',
      '日本語-notes.md': 'UTF-8 content',
    });
  });

  it('decrypts mixed encrypted (ABENC2) and plaintext bundle items into a valid plaintext ZIP with one bundleSession', async () => {
    const pass = 'bundle-secret-42';
    const file1Plain = 'Q4 Financial Statement — confidential plaintext';
    const file2Plain = 'Design Specs — confidential plaintext payload';
    const file3Plain = '# Release Notes\nAll plaintext.';

    const enc1 = await e2eeMod.encryptFileAesGcm(
      new File([file1Plain], 'Q4_Financials.txt', { type: 'text/plain' }),
      pass,
      1024
    );
    const enc2 = await e2eeMod.encryptFileAesGcm(
      new File([file2Plain], 'Design_Specs.txt', { type: 'text/plain' }),
      pass,
      1024
    );

    const enc1Bytes = new Uint8Array(await enc1.arrayBuffer());
    const enc2Bytes = new Uint8Array(await enc2.arrayBuffer());
    const plain3Bytes = new TextEncoder().encode(file3Plain);

    const seenSessions = new Set<string>();
    const fetchedIndices: number[] = [];

    const result = await zipMod.downloadDecryptedBundleZip({
      items: [
        { index: 0, name: 'Q4_Financials.txt.abenc', isDirectory: false, size: enc1Bytes.byteLength },
        { index: 1, name: 'Design_Specs.txt.abenc', isDirectory: false, size: enc2Bytes.byteLength },
        { index: 2, name: 'Release_Notes.md', isDirectory: false, size: plain3Bytes.byteLength },
      ],
      passphrase: pass,
      zipFilename: zipMod.buildClientBundleZipFilename('abc123.sigxyz'),
      useSaveFilePicker: false,
      fetchItem: async (itemIndex, bundleSession) => {
        seenSessions.add(bundleSession);
        fetchedIndices.push(itemIndex);
        const payload = itemIndex === 0 ? enc1Bytes : itemIndex === 1 ? enc2Bytes : plain3Bytes;
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) },
        });
      },
    });

    assert.equal(result.status, 'success');
    assert.equal(result.filename, 'AirBridge_Share_abc123.zip');
    assert.equal(result.includedCount, 3);
    assert.equal(result.skippedItems.length, 0);
    assert.equal(seenSessions.size, 1);
    assert.deepEqual(fetchedIndices, [0, 1, 2]);
    assert.equal(createdAnchors.length, 1);
    assert.equal(createdAnchors[0].download, 'AirBridge_Share_abc123.zip');
    assert.equal(createdAnchors[0].clicked, true);

    const zipBytes = new Uint8Array(await capturedBlobs[0].arrayBuffer());
    const extracted = inspectZipWithPython(zipBytes);
    assert.deepEqual(extracted, {
      'Q4_Financials.txt': file1Plain,
      'Design_Specs.txt': file2Plain,
      'Release_Notes.md': file3Plain,
    });
    for (const entryName of Object.keys(extracted)) {
      assert.equal(entryName.endsWith('.abenc'), false);
    }
  });

  it('pauses on mismatched passphrase and supports retry with a different passphrase or skipping', async () => {
    const encA = await e2eeMod.encryptFileAesGcm(
      new File(['Alpha secret'], 'alpha.txt', { type: 'text/plain' }),
      'pass-A',
      1024
    );
    const encB = await e2eeMod.encryptFileAesGcm(
      new File(['Beta secret'], 'beta.txt', { type: 'text/plain' }),
      'pass-B',
      1024
    );
    const encABytes = new Uint8Array(await encA.arrayBuffer());
    const encBBytes = new Uint8Array(await encB.arrayBuffer());

    // 1. Retry with second passphrase
    const mismatchNames: string[] = [];
    const retryResult = await zipMod.downloadDecryptedBundleZip({
      items: [
        { index: 0, name: 'alpha.txt.abenc', isDirectory: false, size: encABytes.byteLength },
        { index: 1, name: 'beta.txt.abenc', isDirectory: false, size: encBBytes.byteLength },
      ],
      passphrase: 'pass-A',
      zipFilename: 'AirBridge_Share_retry.zip',
      useSaveFilePicker: false,
      fetchItem: async (itemIndex) => {
        const bytes = itemIndex === 0 ? encABytes : encBBytes;
        return new Response(bytes, { status: 200 });
      },
      onPassphraseMismatch: async (ctx) => {
        mismatchNames.push(ctx.displayName);
        return { action: 'retry', passphrase: 'pass-B' };
      },
    });

    assert.equal(retryResult.status, 'success');
    assert.deepEqual(mismatchNames, ['beta.txt']);
    assert.equal(retryResult.includedCount, 2);
    const retryExtracted = inspectZipWithPython(new Uint8Array(await capturedBlobs[0].arrayBuffer()));
    assert.deepEqual(retryExtracted, {
      'alpha.txt': 'Alpha secret',
      'beta.txt': 'Beta secret',
    });

    // 2. Skip mismatched item and keep the rest
    const skipResult = await zipMod.downloadDecryptedBundleZip({
      items: [
        { index: 0, name: 'alpha.txt.abenc', isDirectory: false, size: encABytes.byteLength },
        { index: 1, name: 'beta.txt.abenc', isDirectory: false, size: encBBytes.byteLength },
      ],
      passphrase: 'pass-A',
      zipFilename: 'AirBridge_Share_skip.zip',
      useSaveFilePicker: false,
      fetchItem: async (itemIndex) => {
        const bytes = itemIndex === 0 ? encABytes : encBBytes;
        return new Response(bytes, { status: 200 });
      },
      onPassphraseMismatch: async () => ({ action: 'skip' }),
    });

    assert.equal(skipResult.status, 'success');
    assert.equal(skipResult.includedCount, 1);
    assert.equal(skipResult.skippedItems.length, 1);
    assert.equal(skipResult.skippedItems[0].name, 'beta.txt.abenc');
    const skipExtracted = inspectZipWithPython(new Uint8Array(await capturedBlobs[1].arrayBuffer()));
    assert.deepEqual(skipExtracted, {
      'alpha.txt': 'Alpha secret',
    });
  });
});
