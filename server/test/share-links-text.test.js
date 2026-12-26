const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-share-links-text-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const {
  app,
  server: mainServer,
  stateStore,
  BOOT_HOST_SECRET,
} = require('../index');
const { WebSocket } = require('ws');
const {
  MAX_SHARE_TEXT_BYTES,
  clearShareLinks,
} = require('../security/shareLinks');
const { resetShareLinkRateLimiters } = require('../routes/shareLinks');
const { resetPinAttempts } = require('../security/deviceRegistry');
const { clearSecurityEvents } = require('../middleware/auth');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('Share-via-Link Text Send & Receive Text Note Modes', () => {
  let server;
  let baseUrl = '';

  beforeEach(() => {
    clearShareLinks();
    resetShareLinkRateLimiters();
    clearSecurityEvents();
    resetPinAttempts('127.0.0.1');
    fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const state = stateStore.getState();
    state.officeSecurity.enabled = true;
    state.officeSecurity.pin = '7788';
    state.officeSecurity.requireApproval = false;
    state.roomSettings.allowUploads = true;
    state.roomSettings.allowClipboard = true;
    state.roomSettings.requireReceiveReview = false;
    state.clipboardHistory = [];
    state.targetedFiles = {};
    stateStore.targetedFiles.clear();
  });

  async function withServer(fn) {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      await fn(baseUrl);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  const hostHeaders = () => ({
    'Content-Type': 'application/json',
    'x-airbridge-host-token': BOOT_HOST_SECRET,
  });

  it('creates an in-memory text share link without writing to vault and hides text in meta', async () => {
    await withServer(async (url) => {
      const secretText = 'Meeting Wi-Fi: Studio-5G\nPass: bridge-42';
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostHeaders(),
        body: JSON.stringify({
          mode: 'text',
          title: 'Studio Wi-Fi',
          text: secretText,
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.mode, 'text');
      assert.equal(created.name, 'Studio Wi-Fi');
      assert.equal(created.text, secretText);
      assert.equal(created.size, Buffer.byteLength(secretText, 'utf8'));
      assert.equal(created.isUrl, false);
      assert.equal(created.hasUrl, false);

      // Vault directory MUST remain completely empty (strictly in-memory)
      assert.deepEqual(fs.readdirSync(UPLOADS_DIR), []);

      // Listed under GET /api/share-links?mode=text
      const listRes = await fetch(`${url}/api/share-links?mode=text`, {
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      assert.equal(listRes.status, 200);
      const listData = await listRes.json();
      assert.equal(listData.links.length, 1);
      assert.equal(listData.links[0].id, created.id);
      assert.equal(listData.links[0].mode, 'text');

      // GET /:token/meta MUST NOT expose text payload
      const metaRes = await fetch(`${url}/api/share/${created.token}/meta`);
      assert.equal(metaRes.status, 200);
      const meta = await metaRes.json();
      assert.equal(meta.mode, 'text');
      assert.equal(meta.name, 'Studio Wi-Fi');
      assert.equal(meta.size, Buffer.byteLength(secretText, 'utf8'));
      assert.equal(meta.isUrl, false);
      assert.equal(meta.hasUrl, false);
      assert.equal('text' in meta, false);
      assert.equal('textContent' in meta, false);

      // GET /:token/download is rejected on text links
      const dlRes = await fetch(`${url}/api/share/${created.token}/download`);
      assert.equal(dlRes.status, 400);

      // GET /:token/text returns the text payload
      const textRes = await fetch(`${url}/api/share/${created.token}/text`);
      assert.equal(textRes.status, 200);
      const textData = await textRes.json();
      assert.equal(textData.text, secretText);
      assert.equal(textData.name, 'Studio Wi-Fi');
      assert.equal(textData.downloadCount, 1);
    });
  });

  it('rejects empty text with 400 and oversized >256 KiB UTF-8 text with 413', async () => {
    await withServer(async (url) => {
      const emptyRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostHeaders(),
        body: JSON.stringify({ mode: 'text', text: '' }),
      });
      assert.equal(emptyRes.status, 400);
      const emptyBody = await emptyRes.json();
      assert.equal(emptyBody.errorCode, 'SHARE_TEXT_REQUIRED');

      const exactMaxText = 'a'.repeat(MAX_SHARE_TEXT_BYTES);
      const okRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostHeaders(),
        body: JSON.stringify({ mode: 'text', text: exactMaxText }),
      });
      assert.equal(okRes.status, 201);

      // 1 byte over 256 KiB using a multi-byte UTF-8 character
      const overMaxText = 'a'.repeat(MAX_SHARE_TEXT_BYTES - 1) + '€';
      assert.ok(Buffer.byteLength(overMaxText, 'utf8') > MAX_SHARE_TEXT_BYTES);
      const tooLargeRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostHeaders(),
        body: JSON.stringify({ mode: 'text', text: overMaxText }),
      });
      assert.equal(tooLargeRes.status, 413);
      const tooLargeBody = await tooLargeRes.json();
      assert.equal(tooLargeBody.errorCode, 'SHARE_TEXT_TOO_LARGE');
    });
  });

  it('enforces PIN verification, single-use view limit (410), and instant revocation (410)', async () => {
    await withServer(async (url) => {
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostHeaders(),
        body: JSON.stringify({
          mode: 'text',
          text: 'One-time secret code: 987654',
          requirePin: true,
          pin: '2468',
          singleUse: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      // Meta shows requirePin: true, verified: false, no text
      const metaRes = await fetch(`${url}/api/share/${created.token}/meta`);
      assert.equal(metaRes.status, 200);
      const meta = await metaRes.json();
      assert.equal(meta.requirePin, true);
      assert.equal(meta.verified, false);
      assert.equal('text' in meta, false);

      // Text endpoint blocked without PIN
      const unauthTextRes = await fetch(
        `${url}/api/share/${created.token}/text`,
      );
      assert.equal(unauthTextRes.status, 401);

      // Verify PIN
      const verifyRes = await fetch(
        `${url}/api/share/${created.token}/verify`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: '2468' }),
        },
      );
      assert.equal(verifyRes.status, 200);
      const { accessToken } = await verifyRes.json();
      assert.ok(accessToken);

      // First view succeeds
      const firstView = await fetch(`${url}/api/share/${created.token}/text`, {
        headers: { 'x-airbridge-share-access': accessToken },
      });
      assert.equal(firstView.status, 200);
      const firstBody = await firstView.json();
      assert.equal(firstBody.text, 'One-time secret code: 987654');
      assert.equal(firstBody.downloadCount, 1);

      // Second view fails with 410 exhausted
      const secondView = await fetch(`${url}/api/share/${created.token}/text`, {
        headers: { 'x-airbridge-share-access': accessToken },
      });
      assert.equal(secondView.status, 410);
      const secondBody = await secondView.json();
      assert.equal(secondBody.status, 'exhausted');

      // Revocation test on a fresh link
      const create2 = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostHeaders(),
        body: JSON.stringify({ mode: 'text', text: 'Revoke me' }),
      });
      const link2 = await create2.json();
      const delRes = await fetch(`${url}/api/share-links/${link2.id}`, {
        method: 'DELETE',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      assert.equal(delRes.status, 200);

      const revokedTextRes = await fetch(
        `${url}/api/share/${link2.token}/text`,
      );
      assert.equal(revokedTextRes.status, 410);
      const revokedBody = await revokedTextRes.json();
      assert.equal(revokedBody.status, 'revoked');
    });
  });

  it('enforces host approval (autoAccept: false) on text share links', async () => {
    await withServer(async (url) => {
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostHeaders(),
        body: JSON.stringify({
          mode: 'text',
          title: 'Private Note',
          text: 'Approved eyes only',
          autoAccept: false,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      // Direct text fetch blocked with 403 approval_required
      const blocked = await fetch(`${url}/api/share/${created.token}/text`);
      assert.equal(blocked.status, 403);
      const blockedBody = await blocked.json();
      assert.equal(blockedBody.status, 'approval_required');

      // Guest requests access
      const reqRes = await fetch(
        `${url}/api/share/${created.token}/request-access`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceLabel: 'Guest Phone' }),
        },
      );
      assert.equal(reqRes.status, 202);
      const reqData = await reqRes.json();
      assert.equal(reqData.status, 'pending');

      // Host approves request
      const approveRes = await fetch(
        `${url}/api/share-links/${created.id}/requests/${reqData.requestId}/decision`,
        {
          method: 'POST',
          headers: hostHeaders(),
          body: JSON.stringify({ decision: 'accept' }),
        },
      );
      assert.equal(approveRes.status, 200);

      // Guest polls status and receives approvalToken
      const statusRes = await fetch(
        `${url}/api/share/${created.token}/request-status/${reqData.requestId}`,
      );
      assert.equal(statusRes.status, 200);
      const statusData = await statusRes.json();
      assert.equal(statusData.status, 'approved');
      assert.ok(statusData.approvalToken);

      // Guest retrieves text with approvalToken
      const textRes = await fetch(`${url}/api/share/${created.token}/text`, {
        headers: { 'x-airbridge-share-approval': statusData.approvalToken },
      });
      assert.equal(textRes.status, 200);
      const textBody = await textRes.json();
      assert.equal(textBody.text, 'Approved eyes only');
    });
  });

  it('strictly detects only http:// and https:// URLs for isUrl and hasUrl', async () => {
    await withServer(async (url) => {
      const cases = [
        {
          text: 'https://airbridge.local/docs',
          isUrl: true,
          hasUrl: true,
        },
        {
          text: 'Check out http://192.168.1.5:3000/status please',
          isUrl: false,
          hasUrl: true,
        },
        {
          text: 'javascript:alert(1)',
          isUrl: false,
          hasUrl: false,
        },
        {
          text: 'data:text/html,<script>alert(1)</script>',
          isUrl: false,
          hasUrl: false,
        },
      ];

      for (const tc of cases) {
        const res = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: hostHeaders(),
          body: JSON.stringify({ mode: 'text', text: tc.text }),
        });
        assert.equal(res.status, 201);
        const created = await res.json();
        assert.equal(created.isUrl, tc.isUrl, `isUrl mismatch for ${tc.text}`);
        assert.equal(
          created.hasUrl,
          tc.hasUrl,
          `hasUrl mismatch for ${tc.text}`,
        );
      }
    });
  });

  it('delivers guest text notes on receive links to Universal Clipboard and broadcasts clipboard_sync', async () => {
    await new Promise((resolve) => mainServer.listen(0, '127.0.0.1', resolve));
    const port = mainServer.address().port;
    const url = `http://127.0.0.1:${port}`;
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
    });

    try {
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });

      const receivedClipboardEvents = [];
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'clipboard_sync') {
            receivedClipboardEvents.push(msg.payload);
          }
        } catch {}
      });

      // Create receive link
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostHeaders(),
        body: JSON.stringify({
          mode: 'receive',
          name: 'Guest Notes Box',
          autoAccept: true,
          singleUse: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const link = await createRes.json();

      // Empty text -> 400
      const emptyRes = await fetch(`${url}/api/share/${link.token}/text`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '' }),
      });
      assert.equal(emptyRes.status, 400);

      // >256 KiB -> 413
      const bigRes = await fetch(`${url}/api/share/${link.token}/text`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'x'.repeat(MAX_SHARE_TEXT_BYTES + 1) }),
      });
      assert.equal(bigRes.status, 413);

      // Valid note -> 201, recorded in clipboardHistory, broadcast via WS, no files in vault
      const noteText = 'https://example.com/guest-note';
      const postRes = await fetch(`${url}/api/share/${link.token}/text`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: noteText, sender: 'Guest iPhone' }),
      });
      assert.equal(postRes.status, 201);
      const postData = await postRes.json();
      assert.equal(postData.success, true);
      assert.equal(postData.item.text, noteText);
      assert.equal(postData.item.from, 'Guest iPhone');
      assert.equal(postData.item.isUrl, true);

      // Recorded in stateStore.clipboardHistory
      const history = stateStore.getState().clipboardHistory;
      assert.ok(history.some((item) => item.id === postData.item.id));

      // Wait briefly for WS broadcast
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(
        receivedClipboardEvents.some((item) => item.id === postData.item.id),
      );

      // No vault files written
      assert.deepEqual(fs.readdirSync(UPLOADS_DIR), []);

      // Single-use exhausted on second submission
      const secondRes = await fetch(`${url}/api/share/${link.token}/text`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Second attempt' }),
      });
      assert.equal(secondRes.status, 410);
    } finally {
      ws.close();
      await new Promise((resolve) => mainServer.close(resolve));
    }
  });

  it('enforces allowClipboard: false (403) and requireReceiveReview approval flow on receive text notes', async () => {
    await withServer(async (url) => {
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: hostHeaders(),
        body: JSON.stringify({
          mode: 'receive',
          name: 'Reviewed Dropbox',
          autoAccept: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const link = await createRes.json();

      // Disable clipboard in room settings -> meta reports allowClipboard: false and POST returns 403
      stateStore.getState().roomSettings.allowClipboard = false;
      const metaDisabled = await (
        await fetch(`${url}/api/share/${link.token}/meta`)
      ).json();
      assert.equal(metaDisabled.allowClipboard, false);

      const disabledRes = await fetch(`${url}/api/share/${link.token}/text`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Blocked note' }),
      });
      assert.equal(disabledRes.status, 403);
      const disabledBody = await disabledRes.json();
      assert.equal(disabledBody.errorCode, 'SHARE_CLIPBOARD_DISABLED');

      // Re-enable clipboard and enable requireReceiveReview
      stateStore.getState().roomSettings.allowClipboard = true;
      stateStore.getState().roomSettings.requireReceiveReview = true;

      // Direct POST blocked without approval
      const unapprovedRes = await fetch(`${url}/api/share/${link.token}/text`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Needs review' }),
      });
      assert.equal(unapprovedRes.status, 403);

      // Guest requests approval with text manifest
      const noteText = 'Reviewed guest note payload';
      const byteLength = Buffer.byteLength(noteText, 'utf8');
      const textDigest = crypto
        .createHash('sha256')
        .update(noteText, 'utf8')
        .digest('hex');

      const reqRes = await fetch(
        `${url}/api/share/${link.token}/request-access`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: 'text',
            byteLength,
            textDigest,
            deviceLabel: 'Guest Laptop',
          }),
        },
      );
      assert.equal(reqRes.status, 202);
      const reqData = await reqRes.json();

      // Host approves
      const approveRes = await fetch(
        `${url}/api/share-links/${link.id}/requests/${reqData.requestId}/decision`,
        {
          method: 'POST',
          headers: hostHeaders(),
          body: JSON.stringify({ decision: 'accept' }),
        },
      );
      assert.equal(approveRes.status, 200);

      const statusData = await (
        await fetch(
          `${url}/api/share/${link.token}/request-status/${reqData.requestId}`,
        )
      ).json();
      assert.equal(statusData.status, 'approved');
      assert.ok(statusData.approvalToken);

      // Submitting matching note succeeds
      const okRes = await fetch(`${url}/api/share/${link.token}/text`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-share-approval': statusData.approvalToken,
        },
        body: JSON.stringify({ text: noteText }),
      });
      assert.equal(okRes.status, 201);
      const okBody = await okRes.json();
      assert.equal(okBody.item.text, noteText);
    });
  });
});
