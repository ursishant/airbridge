const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const sharp = require('sharp');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-thumbnails-test-'));
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const OUTSIDE_DIR = path.join(TEST_ROOT_DIR, 'outside');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(OUTSIDE_DIR, { recursive: true });

process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore } = require('../index');
const { issueDeviceToken } = require('../middleware/auth');
const { createFilesRouter } = require('../routes/files');
const {
  parseThumbnailDimension,
  negotiateThumbnailFormat,
  createThumbnailService,
} = require('../lib/thumbnails');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

async function withServer(expressApp, fn) {
  const testServer = http.createServer(expressApp);
  await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
  const { port } = testServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => testServer.close(resolve));
  }
}

async function createSolidJpeg(filePath, width, height, rgb = { r: 40, g: 120, b: 200 }) {
  const buf = await sharp({
    create: { width, height, channels: 3, background: rgb },
  })
    .jpeg({ quality: 92 })
    .toBuffer();
  fs.writeFileSync(filePath, buf);
  return buf;
}

describe('Thumbnail helpers & LRU service unit tests', () => {
  it('parses and clamps w/h query parameters to safe bounds [16, 640]', () => {
    assert.equal(parseThumbnailDimension(undefined, 300), 300);
    assert.equal(parseThumbnailDimension('', 224), 224);
    assert.equal(parseThumbnailDimension('abc', 300), 300);
    assert.equal(parseThumbnailDimension('-50', 300), 300);
    assert.equal(parseThumbnailDimension('0', 224), 224);
    assert.equal(parseThumbnailDimension('5', 300), 16);
    assert.equal(parseThumbnailDimension('300', 300), 300);
    assert.equal(parseThumbnailDimension('9999', 300), 640);
  });

  it('negotiates WebP when Accept includes image/webp and JPEG otherwise', () => {
    assert.equal(negotiateThumbnailFormat('image/avif,image/webp,image/*,*/*;q=0.8'), 'webp');
    assert.equal(negotiateThumbnailFormat('image/jpeg, image/png'), 'jpeg');
    assert.equal(negotiateThumbnailFormat(''), 'jpeg');
    assert.equal(negotiateThumbnailFormat(undefined), 'jpeg');
  });

  it('caches thumbnails, hits LRU without re-running sharp, invalidates on file change, and bounds size', async () => {
    const imgA = path.join(UPLOADS_DIR, 'unit-cache-a.jpg');
    const imgB = path.join(UPLOADS_DIR, 'unit-cache-b.jpg');
    await createSolidJpeg(imgA, 800, 600, { r: 220, g: 50, b: 50 });
    await createSolidJpeg(imgB, 800, 600, { r: 50, g: 220, b: 50 });

    let sharpCalls = 0;
    const countingSharp = (...args) => {
      sharpCalls += 1;
      return sharp(...args);
    };
    countingSharp.cache = sharp.cache;

    const svc = createThumbnailService({
      maxCacheEntries: 1,
      maxCacheBytes: 5 * 1024 * 1024,
      loadSharp: () => countingSharp,
    });

    const statA1 = fs.statSync(imgA);
    const first = await svc.getThumbnail({
      filePath: imgA,
      canonicalPath: 'unit-cache-a.jpg',
      stat: statA1,
      width: 300,
      height: 224,
      format: 'jpeg',
    });
    assert.equal(first.cacheHit, false);
    assert.equal(sharpCalls, 1);

    // Second request hits LRU cache without invoking sharp
    const second = await svc.getThumbnail({
      filePath: imgA,
      canonicalPath: 'unit-cache-a.jpg',
      stat: statA1,
      width: 300,
      height: 224,
      format: 'jpeg',
    });
    assert.equal(second.cacheHit, true);
    assert.equal(sharpCalls, 1);
    assert.equal(second.buffer.compare(first.buffer), 0);

    // Modifying file (new size/mtime) invalidates cache key
    await createSolidJpeg(imgA, 1000, 750, { r: 10, g: 20, b: 240 });
    const newTime = new Date(statA1.mtimeMs + 5000);
    fs.utimesSync(imgA, newTime, newTime);
    const statA2 = fs.statSync(imgA);
    const afterModify = await svc.getThumbnail({
      filePath: imgA,
      canonicalPath: 'unit-cache-a.jpg',
      stat: statA2,
      width: 300,
      height: 224,
      format: 'jpeg',
    });
    assert.equal(afterModify.cacheHit, false);
    assert.equal(sharpCalls, 2);

    // Bounded maxCacheEntries = 1 evicts imgA when imgB is inserted
    const statB = fs.statSync(imgB);
    await svc.getThumbnail({
      filePath: imgB,
      canonicalPath: 'unit-cache-b.jpg',
      stat: statB,
      width: 300,
      height: 224,
      format: 'jpeg',
    });
    assert.equal(svc.getStats().entries, 1);
    assert.equal(sharpCalls, 3);
  });

  it('deduplicates concurrent in-flight renders and bounds sharp concurrency via semaphore', async () => {
    const img1 = path.join(UPLOADS_DIR, 'unit-conc-1.jpg');
    const img2 = path.join(UPLOADS_DIR, 'unit-conc-2.jpg');
    const img3 = path.join(UPLOADS_DIR, 'unit-conc-3.jpg');
    const img4 = path.join(UPLOADS_DIR, 'unit-conc-4.jpg');
    await Promise.all([
      createSolidJpeg(img1, 640, 480, { r: 10, g: 10, b: 10 }),
      createSolidJpeg(img2, 640, 480, { r: 20, g: 20, b: 20 }),
      createSolidJpeg(img3, 640, 480, { r: 30, g: 30, b: 30 }),
      createSolidJpeg(img4, 640, 480, { r: 40, g: 40, b: 40 }),
    ]);

    let invocations = 0;
    let currentRunning = 0;
    let peakRunning = 0;

    const slowSharp = (filePath, opts) => {
      invocations += 1;
      const real = sharp(filePath, opts);
      const origToBuffer = real.toBuffer.bind(real);
      real.toBuffer = async (...args) => {
        currentRunning += 1;
        peakRunning = Math.max(peakRunning, currentRunning);
        try {
          await new Promise((r) => setTimeout(r, 25));
          return await origToBuffer(...args);
        } finally {
          currentRunning -= 1;
        }
      };
      return real;
    };
    slowSharp.cache = sharp.cache;

    const svc = createThumbnailService({
      maxConcurrency: 2,
      loadSharp: () => slowSharp,
    });

    // Single-flight: 5 concurrent requests for the same key -> 1 sharp invocation
    const stat1 = fs.statSync(img1);
    const sameKeyResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        svc.getThumbnail({
          filePath: img1,
          canonicalPath: 'unit-conc-1.jpg',
          stat: stat1,
          width: 300,
          height: 224,
          format: 'jpeg',
        })
      )
    );
    assert.equal(invocations, 1);
    for (const r of sameKeyResults) {
      assert.equal(r.buffer.compare(sameKeyResults[0].buffer), 0);
    }

    // Semaphore: 3 distinct concurrent jobs with maxConcurrency = 2 -> peakRunning <= 2
    const distinctFiles = [
      { filePath: img2, canonicalPath: 'unit-conc-2.jpg' },
      { filePath: img3, canonicalPath: 'unit-conc-3.jpg' },
      { filePath: img4, canonicalPath: 'unit-conc-4.jpg' },
    ];
    await Promise.all(
      distinctFiles.map((f) =>
        svc.getThumbnail({
          filePath: f.filePath,
          canonicalPath: f.canonicalPath,
          stat: fs.statSync(f.filePath),
          width: 300,
          height: 224,
          format: 'jpeg',
        })
      )
    );
    assert.equal(invocations, 4);
    assert.ok(peakRunning <= 2, `Expected peak concurrency <= 2, got ${peakRunning}`);
  });

  it('logs a single warning and returns 503 when sharp is unavailable', async () => {
    const warnings = [];
    const unavailableService = createThumbnailService({
      loadSharp: () => {
        throw new Error('Could not load the "sharp" module using the linux-x64 runtime');
      },
      warn: (...args) => warnings.push(args.join(' ')),
    });

    const sampleImg = path.join(UPLOADS_DIR, 'unit-unavailable.jpg');
    await createSolidJpeg(sampleImg, 400, 300);

    const miniApp = express();
    const filesRouter = createFilesRouter({
      UPLOADS_DIR,
      CHUNKS_TEMP_DIR: path.join(TEST_ROOT_DIR, 'chunks'),
      upload: {
        array: () => (_req, _res, next) => next(),
        single: () => (_req, _res, next) => next(),
      },
      chunkUpload: { single: () => (_req, _res, next) => next() },
      broadcastFilesUploaded: () => {},
      broadcast: () => {},
      isMac: false,
      isWindows: false,
      stateStore,
      thumbnailService: unavailableService,
    });
    miniApp.use('/api', filesRouter);

    await withServer(miniApp, async (baseUrl) => {
      const res1 = await fetch(`${baseUrl}/api/thumbnails/unit-unavailable.jpg?w=300&h=224`);
      assert.equal(res1.status, 503);
      const res2 = await fetch(`${baseUrl}/api/thumbnails/unit-unavailable.jpg?w=300&h=224`);
      assert.equal(res2.status, 503);
      // Warning should only be logged once
      assert.equal(warnings.length, 1);
    });
  });
});

describe('GET /api/thumbnails/* HTTP integration, byte savings, and security', () => {
  it('resizes a 12MP JPEG to 300x224 under 25 KB while leaving /api/files/ and /api/files-raw/ untouched', async () => {
    // Generate a 4000x3000 (12MP) noisy JPEG to approximate real smartphone photo compression
    const width = 4000;
    const height = 3000;
    const raw = crypto.randomBytes(width * height * 3);
    const photoPath = path.join(UPLOADS_DIR, 'IMG_0001.jpg');
    const originalBuf = await sharp(raw, { raw: { width, height, channels: 3 } })
      .jpeg({ quality: 85 })
      .toBuffer();
    fs.writeFileSync(photoPath, originalBuf);

    await withServer(app, async (baseUrl) => {
      // JPEG thumbnail
      const jpgRes = await fetch(`${baseUrl}/api/thumbnails/IMG_0001.jpg?w=300&h=224`, {
        headers: { Accept: 'image/jpeg' },
      });
      assert.equal(jpgRes.status, 200);
      assert.equal(jpgRes.headers.get('content-type'), 'image/jpeg');
      assert.equal(jpgRes.headers.get('cache-control'), 'private, max-age=86400');
      assert.equal(jpgRes.headers.get('vary'), 'Accept');
      assert.equal(jpgRes.headers.get('x-content-type-options'), 'nosniff');
      const jpgBuf = Buffer.from(await jpgRes.arrayBuffer());
      assert.ok(jpgBuf.byteLength < 25 * 1024, `Expected JPEG thumbnail < 25 KB, got ${jpgBuf.byteLength} bytes`);
      const jpgMeta = await sharp(jpgBuf).metadata();
      assert.equal(jpgMeta.width, 300);
      assert.equal(jpgMeta.height, 224);
      assert.equal(jpgMeta.format, 'jpeg');

      // WebP thumbnail via Accept negotiation
      const webpRes = await fetch(`${baseUrl}/api/thumbnails/IMG_0001.jpg?w=300&h=224`, {
        headers: { Accept: 'image/webp,image/*,*/*;q=0.8' },
      });
      assert.equal(webpRes.status, 200);
      assert.equal(webpRes.headers.get('content-type'), 'image/webp');
      assert.equal(webpRes.headers.get('vary'), 'Accept');
      const webpBuf = Buffer.from(await webpRes.arrayBuffer());
      assert.ok(webpBuf.byteLength < 25 * 1024, `Expected WebP thumbnail < 25 KB, got ${webpBuf.byteLength} bytes`);
      const webpMeta = await sharp(webpBuf).metadata();
      assert.equal(webpMeta.width, 300);
      assert.equal(webpMeta.height, 224);
      assert.equal(webpMeta.format, 'webp');

      // Original endpoints remain byte-for-byte identical
      const rawRes = await fetch(`${baseUrl}/api/files-raw/IMG_0001.jpg`);
      assert.equal(rawRes.status, 200);
      const rawBuf = Buffer.from(await rawRes.arrayBuffer());
      assert.equal(rawBuf.compare(originalBuf), 0);

      const dlRes = await fetch(`${baseUrl}/api/files/IMG_0001.jpg`);
      assert.equal(dlRes.status, 200);
      const dlBuf = Buffer.from(await dlRes.arrayBuffer());
      assert.equal(dlBuf.compare(originalBuf), 0);
    });
  });

  it('does not enlarge small images and auto-orients EXIF rotated images', async () => {
    // Small 80x60 image should not be enlarged to 300x224
    const smallPath = path.join(UPLOADS_DIR, 'tiny-icon.png');
    const tinyBuf = await sharp({
      create: { width: 80, height: 60, channels: 3, background: { r: 255, g: 128, b: 0 } },
    })
      .png()
      .toBuffer();
    fs.writeFileSync(smallPath, tinyBuf);

    // 400x200 landscape JPEG with EXIF Orientation=6 (90° CW -> portrait 200x400)
    const rotatedPath = path.join(UPLOADS_DIR, 'exif-rotated.jpg');
    const rotatedBuf = await sharp({
      create: { width: 400, height: 200, channels: 3, background: { r: 0, g: 128, b: 255 } },
    })
      .withMetadata({ orientation: 6 })
      .jpeg({ quality: 90 })
      .toBuffer();
    fs.writeFileSync(rotatedPath, rotatedBuf);

    await withServer(app, async (baseUrl) => {
      const tinyRes = await fetch(`${baseUrl}/api/thumbnails/tiny-icon.png?w=300&h=224`, {
        headers: { Accept: 'image/jpeg' },
      });
      assert.equal(tinyRes.status, 200);
      const tinyMeta = await sharp(Buffer.from(await tinyRes.arrayBuffer())).metadata();
      assert.ok(tinyMeta.width <= 80 && tinyMeta.height <= 60, `Expected no enlargement, got ${tinyMeta.width}x${tinyMeta.height}`);

      // Requesting 150x300 on a 400x200 image with EXIF orientation 6 (logical 200x400):
      // After .rotate(), dimensions are 200x400, so resizing to 150x300 cover produces 150x300
      const rotRes = await fetch(`${baseUrl}/api/thumbnails/exif-rotated.jpg?w=150&h=300`, {
        headers: { Accept: 'image/jpeg' },
      });
      assert.equal(rotRes.status, 200);
      const rotMeta = await sharp(Buffer.from(await rotRes.arrayBuffer())).metadata();
      assert.equal(rotMeta.width, 150);
      assert.equal(rotMeta.height, 300);
    });
  });

  it('rejects .svg and non-image files with 415', async () => {
    fs.writeFileSync(
      path.join(UPLOADS_DIR, 'vector.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><script>alert(1)</script></svg>'
    );
    fs.writeFileSync(path.join(UPLOADS_DIR, 'notes.txt'), 'plain text');

    await withServer(app, async (baseUrl) => {
      const svgRes = await fetch(`${baseUrl}/api/thumbnails/vector.svg`);
      assert.equal(svgRes.status, 415);

      const txtRes = await fetch(`${baseUrl}/api/thumbnails/notes.txt`);
      assert.equal(txtRes.status, 415);
    });
  });

  it('blocks symlink escapes, hidden segments, and unauthorized peers with 403, and never burns targeted download quota', async () => {
    // 1. Symlink escape
    const outsideImg = path.join(OUTSIDE_DIR, 'secret.jpg');
    await createSolidJpeg(outsideImg, 320, 240);
    const escapeLink = path.join(UPLOADS_DIR, 'escape-link.jpg');
    try { fs.unlinkSync(escapeLink); } catch (_) {}
    fs.symlinkSync(outsideImg, escapeLink);

    // 2. Hidden segment
    const hiddenDir = path.join(UPLOADS_DIR, '.hidden-photos');
    fs.mkdirSync(hiddenDir, { recursive: true });
    await createSolidJpeg(path.join(hiddenDir, 'private.jpg'), 320, 240);
    await createSolidJpeg(path.join(UPLOADS_DIR, '.dotphoto.jpg'), 320, 240);

    // 3. Targeted file with maxDownloads = 1 for peer-allowed
    const targetedImg = path.join(UPLOADS_DIR, 'targeted-photo.jpg');
    await createSolidJpeg(targetedImg, 640, 480);
    stateStore.setTargetedFile('targeted-photo.jpg', {
      recipientIds: ['peer-allowed'],
      maxDownloads: 1,
      downloadCount: 0,
      senderDeviceId: 'host-device',
    });

    const peerHeaders = (deviceId) => ({
      'X-AirBridge-Simulated-Peer': '1',
      'X-AirBridge-Device-Token': issueDeviceToken(deviceId),
    });

    await withServer(app, async (baseUrl) => {
      const symlinkRes = await fetch(`${baseUrl}/api/thumbnails/escape-link.jpg`);
      assert.equal(symlinkRes.status, 403);

      const hiddenDirRes = await fetch(`${baseUrl}/api/thumbnails/.hidden-photos/private.jpg`);
      assert.equal(hiddenDirRes.status, 403);

      const hiddenFileRes = await fetch(`${baseUrl}/api/thumbnails/.dotphoto.jpg`);
      assert.equal(hiddenFileRes.status, 403);

      // Unauthorized simulated peer gets 403
      const unauthRes = await fetch(`${baseUrl}/api/thumbnails/targeted-photo.jpg`, {
        headers: peerHeaders('peer-intruder'),
      });
      assert.equal(unauthRes.status, 403);

      // Authorized simulated peer gets 200 and downloadCount stays 0
      const authThumb1 = await fetch(`${baseUrl}/api/thumbnails/targeted-photo.jpg`, {
        headers: peerHeaders('peer-allowed'),
      });
      assert.equal(authThumb1.status, 200);

      const authThumb2 = await fetch(`${baseUrl}/api/thumbnails/targeted-photo.jpg?w=160&h=120`, {
        headers: peerHeaders('peer-allowed'),
      });
      assert.equal(authThumb2.status, 200);

      const ruleAfterThumbs = stateStore.getTargetedFile('targeted-photo.jpg');
      assert.equal(ruleAfterThumbs.downloadCount, 0, 'Thumbnail fetches must not increment downloadCount');

      // Actual file download still succeeds using the untouched download credit
      const actualDownload = await fetch(`${baseUrl}/api/files/targeted-photo.jpg`, {
        headers: peerHeaders('peer-allowed'),
      });
      assert.equal(actualDownload.status, 200);
      await actualDownload.arrayBuffer();
      const ruleAfterDownload = stateStore.getTargetedFile('targeted-photo.jpg');
      assert.equal(ruleAfterDownload.downloadCount, 1);

      // Second actual download is blocked by quota
      const exhaustedDownload = await fetch(`${baseUrl}/api/files/targeted-photo.jpg`, {
        headers: peerHeaders('peer-allowed'),
      });
      assert.equal(exhaustedDownload.status, 403);
    });
  });
});
