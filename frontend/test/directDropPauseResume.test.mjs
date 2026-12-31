import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.DIRECT_DROP_PAUSE_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge DirectDropManager Pause &amp; Resume Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@direct-drop-pause-resume-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { DirectDropManager } from '/src/components/DirectDropManager.tsx';

window.__toasts = [];
window.__signals = [];
window.__dcMessages = [];
window.__uploads = [];
window.__activeDC = null;
window.__activePC = null;
window.__forcePipeFallback = false;
let offerCounter = 0;

const OriginalFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  if (url.includes('/api/direct-pipe/offer')) {
    offerCounter += 1;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const pipeId = 'pipe-pause-' + offerCounter;
    return new Response(
      JSON.stringify({
        offer: {
          pipeId,
          senderId: 'peer-local',
          senderName: body.senderName || 'Test MacBook',
          targetId: body.targetId || 'peer-mobile',
          filename: body.filename || 'file.bin',
          size: body.size || 0,
          contentType: body.contentType || 'application/octet-stream',
          expiresAt: Date.now() + 60000,
          batchId: body.batchId,
          batchIndex: body.batchIndex,
          batchTotal: body.batchTotal,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  if (url.includes('/api/direct-pipe/') && url.includes('/decline')) {
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return OriginalFetch(input, init);
};

class ControlledXHR {
  constructor() {
    this.upload = { onprogress: null };
    this.onload = null;
    this.onerror = null;
    this.onabort = null;
    this.status = 0;
    this.headers = {};
    this.aborted = false;
    this.settled = false;
    this.url = '';
    this.pipeId = '';
  }
  open(_method, url) {
    this.url = url;
    const match = /\\/api\\/direct-pipe\\/([^/]+)\\/upload/.exec(url);
    this.pipeId = match ? decodeURIComponent(match[1]) : '';
  }
  setRequestHeader(k, v) {
    this.headers[k] = v;
  }
  send(file) {
    this.filename = file?.name || '';
    this.size = file?.size || 0;
    window.__uploads.push(this);
    if (this.upload.onprogress && this.size > 0) {
      this.upload.onprogress({
        lengthComputable: true,
        loaded: Math.floor(this.size * 0.45),
        total: this.size,
      });
    }
  }
  complete(status = 200) {
    if (this.settled) return;
    this.settled = true;
    this.status = status;
    this.onload?.();
  }
  abort() {
    if (this.settled) return;
    this.settled = true;
    this.aborted = true;
    this.onabort?.();
  }
}
window.XMLHttpRequest = ControlledXHR;

class ControlledDataChannel {
  constructor(label) {
    this.label = label;
    this.readyState = 'connecting';
    this.binaryType = 'arraybuffer';
    this.bufferedAmount = 0;
    this.bufferedAmountLowThreshold = 64 * 1024;
    this.onopen = null;
    this.onclose = null;
    this.onerror = null;
    this.onmessage = null;
    this.onbufferedamountlow = null;
    this.holdBackpressure = true;
    this.binaryChunks = 0;
    this._listeners = new Map();
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  _emit(type, ev) {
    const handler = this['on' + type];
    if (typeof handler === 'function') handler(ev);
    const set = this._listeners.get(type);
    if (set) {
      for (const fn of Array.from(set)) fn(ev);
    }
  }
  open() {
    this.readyState = 'open';
    this._emit('open', {});
  }
  send(data) {
    if (typeof data === 'string') {
      window.__dcMessages.push(data);
      return;
    }
    this.binaryChunks += 1;
    if (this.holdBackpressure && this.binaryChunks >= 2) {
      this.bufferedAmount = 16 * 1024 * 1024;
    }
  }
  drain() {
    this.holdBackpressure = false;
    this.bufferedAmount = 0;
    this._emit('bufferedamountlow', {});
  }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this._emit('close', {});
  }
}

class ControlledPeerConnection {
  constructor() {
    this.iceConnectionState = 'new';
    this.connectionState = 'new';
    this.onicecandidate = null;
    this.oniceconnectionstatechange = null;
    this.onconnectionstatechange = null;
    this.ondatachannel = null;
    window.__activePC = this;
  }
  createDataChannel(label) {
    const dc = new ControlledDataChannel(label);
    window.__activeDC = dc;
    return dc;
  }
  async createOffer() {
    return { type: 'offer', sdp: 'v=0\\r\\nmock-offer' };
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'v=0\\r\\nmock-answer' };
  }
  async setLocalDescription(desc) {
    this.localDescription = desc;
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
    if (window.__forcePipeFallback) {
      this.iceConnectionState = 'failed';
      this.oniceconnectionstatechange?.();
      return;
    }
    setTimeout(() => {
      if (window.__activeDC && window.__activeDC.readyState === 'connecting') {
        this.iceConnectionState = 'connected';
        this.connectionState = 'connected';
        this.oniceconnectionstatechange?.();
        window.__activeDC.open();
      }
    }, 30);
  }
  async addIceCandidate() {}
  close() {
    this.iceConnectionState = 'closed';
    this.connectionState = 'closed';
  }
}

window.RTCPeerConnection = ControlledPeerConnection;
window.RTCSessionDescription = function RTCSessionDescription(init) {
  return init;
};
window.RTCIceCandidate = function RTCIceCandidate(init) {
  return init;
};

window.__dispatchDirectEvent = (detail) => {
  window.dispatchEvent(new CustomEvent('airbridge_direct_event', { detail }));
};

let nonceCounter = 0;

window.__resetHarness = () => {
  window.__toasts = [];
  window.__signals = [];
  window.__dcMessages = [];
  window.__uploads = [];
  window.__activeDC = null;
  window.__activePC = null;
  window.__forcePipeFallback = false;
  offerCounter = 0;
};

function PauseResumeHarness() {
  const [pendingSend, setPendingSend] = useState(null);

  useEffect(() => {
    window.__startPendingSend = (peerId, peerName, fileSpecs) => {
      nonceCounter += 1;
      const files = fileSpecs.map((spec) => {
        const buf = new Uint8Array(spec.size);
        for (let i = 0; i < buf.length; i += 1) buf[i] = i & 0xff;
        return new File([buf], spec.name, { type: spec.type || 'application/octet-stream' });
      });
      setPendingSend({ peerId, peerName, files, nonce: nonceCounter });
    };
    return () => {
      delete window.__startPendingSend;
    };
  }, []);

  return React.createElement(
    React.StrictMode,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      React.createElement(
        'main',
        {
          className: 'min-h-screen p-6',
          style: { background: 'var(--surface)', color: 'var(--text-primary)' },
        },
        React.createElement('h1', { className: 'sr-only' }, 'Direct Drop Pause & Resume Harness'),
        React.createElement(DirectDropManager, {
          myDeviceName: 'Test MacBook',
          sendDirectSignal: (targetId, signal) => {
            window.__signals.push({ targetId, signal });
            if (signal.kind === 'invite') {
              window.setTimeout(() => {
                window.__dispatchDirectEvent({
                  type: 'direct_signal',
                  fromId: targetId,
                  fromName: 'Pixel 9 Pro',
                  signal: {
                    kind: 'accept',
                    sessionId: signal.sessionId,
                    mobile: Boolean(window.__forcePipeFallback),
                  },
                });
              }, 20);
            } else if (signal.kind === 'rtc_offer') {
              window.setTimeout(() => {
                window.__dispatchDirectEvent({
                  type: 'direct_signal',
                  fromId: targetId,
                  fromName: 'Pixel 9 Pro',
                  signal: {
                    kind: 'rtc_answer',
                    sessionId: signal.sessionId,
                    sdp: { type: 'answer', sdp: 'v=0\\r\\nmock-answer' },
                  },
                });
              }, 20);
            }
            return true;
          },
          pendingSend,
          onClearPendingSend: () => setPendingSend(null),
          showToast: (message, type) => {
            window.__toasts.push({ message, type });
          },
        })
      )
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(React.createElement(PauseResumeHarness));
});
`;

function harnessPlugin() {
  return {
    name: 'direct-drop-pause-resume-harness',
    configureServer(viteServer) {
      viteServer.middlewares.use(async (req, res, next) => {
        if (req.url?.startsWith('/__pause-resume-harness.html')) {
          const html = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html');
          res.end(html);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === '/@direct-drop-pause-resume-harness') {
        return '\0direct-drop-pause-resume-harness';
      }
      return null;
    },
    load(id) {
      if (id === '\0direct-drop-pause-resume-harness') {
        return HARNESS_ENTRY;
      }
      return null;
    },
  };
}

function resolveChromiumExecutable() {
  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) {
      return bundled;
    }
  } catch {
    // Fall through to system browsers
  }
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function run() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'silent',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [harnessPlugin()],
  });
  await server.listen();
  const address = server.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const browser = await chromium.launch({
    headless: true,
    executablePath: resolveChromiumExecutable(),
    args: ['--no-sandbox'],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  const consoleErrors = [];
  page.on('pageerror', (err) => consoleErrors.push(err.message));

  try {
    await page.goto(`${baseUrl}/__pause-resume-harness.html`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => typeof window.__startPendingSend === 'function');

    // --- Test 1: WebRTC single-file Pause -> Resume -> Complete ---
    console.log('1. Testing WebRTC DataChannel Pause -> Resume -> Complete...');
    await page.evaluate(() => {
      window.__resetHarness();
      window.__startPendingSend('peer-mobile', 'Pixel 9 Pro', [
        { name: 'design-review.zip', size: 512 * 1024, type: 'application/zip' },
      ]);
    });

    await page.getByTestId('direct-drop-pause-btn').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await page.getByTestId('direct-drop-resume-btn').count(), 0);

    if (SCREENSHOT_DIR) {
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, 'direct-drop-p2p-active.png'),
        fullPage: false,
      });
    }

    await page.getByTestId('direct-drop-pause-btn').click();
    await page.getByTestId('direct-drop-resume-btn').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await page.getByTestId('direct-drop-pause-btn').count(), 0);

    const dcMsgsAfterPause = await page.evaluate(() => window.__dcMessages.slice());
    assert.ok(
      dcMsgsAfterPause.some((m) => {
        try {
          return JSON.parse(m).kind === 'pause';
        } catch {
          return false;
        }
      }),
      'Expected a JSON pause control frame over DataChannel'
    );

    if (SCREENSHOT_DIR) {
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, 'direct-drop-p2p-paused.png'),
        fullPage: false,
      });
    }

    await page.getByTestId('direct-drop-resume-btn').click();
    await page.getByTestId('direct-drop-pause-btn').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await page.getByTestId('direct-drop-resume-btn').count(), 0);

    await page.evaluate(() => {
      window.__activeDC?.drain();
    });

    await page.waitForFunction(
      () => window.__dcMessages.some((m) => m.includes('"kind":"eof"')),
      undefined,
      { timeout: 5000 }
    );

    // Wait for UI to return to idle after completion
    await page.waitForFunction(
      () => document.querySelector('[data-testid="direct-drop-pause-btn"]') === null,
      undefined,
      { timeout: 5000 }
    );

    // --- Test 2: Offline / Online auto-pause & auto-resume ---
    console.log('2. Testing window offline/online auto-pause & auto-resume...');
    await page.evaluate(() => {
      window.__resetHarness();
      window.__startPendingSend('peer-mobile', 'Pixel 9 Pro', [
        { name: 'video-clip.mp4', size: 512 * 1024, type: 'video/mp4' },
      ]);
    });

    await page.getByTestId('direct-drop-pause-btn').waitFor({ state: 'visible', timeout: 5000 });

    await page.evaluate(() => {
      window.dispatchEvent(new Event('offline'));
    });

    await page.getByTestId('direct-drop-resume-btn').waitFor({ state: 'visible', timeout: 5000 });
    const offlineText = await page.locator('text=Paused (Offline)').count();
    assert.ok(offlineText >= 1, 'Expected Paused (Offline) status label when offline');

    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
    });

    await page.getByTestId('direct-drop-pause-btn').waitFor({ state: 'visible', timeout: 5000 });
    await page.evaluate(() => {
      window.__activeDC?.drain();
    });
    await page.waitForFunction(
      () => window.__dcMessages.some((m) => m.includes('"kind":"eof"')),
      undefined,
      { timeout: 5000 }
    );
    await page.waitForFunction(
      () => document.querySelector('[data-testid="direct-drop-pause-btn"]') === null,
      undefined,
      { timeout: 5000 }
    );

    // --- Test 3: Direct Pipe Relay hides Pause/Resume and shows tooltip ---
    console.log('3. Testing Direct Pipe Relay hides Pause/Resume and renders tooltip...');
    await page.evaluate(() => {
      window.__resetHarness();
      window.__forcePipeFallback = true;
      window.__startPendingSend('peer-mobile', 'Pixel 9 Pro', [
        { name: 'relay-archive.tar', size: 512 * 1024, type: 'application/x-tar' },
      ]);
    });

    await page.waitForFunction(
      () => window.__uploads.length >= 1,
      undefined,
      { timeout: 6000 }
    );

    // Verify Pause and Resume buttons are NOT rendered in relay mode
    assert.equal(await page.getByTestId('direct-drop-pause-btn').count(), 0);
    assert.equal(await page.getByTestId('direct-drop-resume-btn').count(), 0);

    // Verify relay tooltip is present
    const tooltipCount = await page
      .locator('[title="Live Relay mode does not support mid-file pause or resume"]')
      .count();
    assert.ok(tooltipCount >= 1, 'Expected relay mode no-pause tooltip to be rendered');

    if (SCREENSHOT_DIR) {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, 'direct-drop-relay-no-pause.png'),
        fullPage: false,
      });
    }

    assert.equal(consoleErrors.length, 0, `Unexpected page errors: ${consoleErrors.join('; ')}`);
    console.log('All DirectDropManager Pause/Resume & Relay UI browser tests passed!');
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
