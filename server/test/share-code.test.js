'use strict';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const {
  SHARE_CODE_RE,
  normalizeShareCode,
  isValidShareCodeFormat,
  generateSpeakableShareCode,
  createShareLink,
  resolveShareCode,
  revokeShareLink,
  consumeShareDownload,
  invalidateShareLinksForPath,
  clearShareLinks,
} = require('../security/shareLinks');
const {
  createShareLinksManagementRouter,
  createShareLinkCodeResolveRouter,
  resetShareLinkRateLimiters,
} = require('../routes/shareLinks');
const {
  createRequireOfficeAuth,
  getSecurityEvents,
  clearSecurityEvents,
} = require('../middleware/auth');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-share-code-'));
const UPLOADS_DIR = path.join(TMP_DIR, 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.writeFileSync(path.join(UPLOADS_DIR, 'report.pdf'), 'PDF-CONTENT-123');

beforeEach(() => {
  clearShareLinks();
  resetShareLinkRateLimiters();
  clearSecurityEvents();
});

after(() => {
  clearShareLinks();
  resetShareLinkRateLimiters();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

describe('Speakable share code unit tests', () => {
  it('generates valid speakable codes and normalizes user input', () => {
    const seen = new Set();
    for (let i = 0; i < 30; i += 1) {
      const code = generateSpeakableShareCode();
      assert.match(code, SHARE_CODE_RE);
      assert.equal(isValidShareCodeFormat(code), true);
      seen.add(code);
    }
    assert.ok(seen.size >= 25, 'Expected diverse random speakable codes');

    assert.equal(normalizeShareCode('  482 AMBER_FOX  '), '482-amber-fox');
    assert.equal(isValidShareCodeFormat('482-AMBER-FOX'), true);
    assert.equal(isValidShareCodeFormat('482 amber fox'), true);
    assert.equal(isValidShareCodeFormat('12-amber-fox'), false);
    assert.equal(isValidShareCodeFormat('482-amber'), false);
    assert.equal(isValidShareCodeFormat('not-a-code'), false);
    assert.equal(isValidShareCodeFormat(''), false);
  });

  it('defaults issueCode links to 15m TTL unless overridden, and resolves with timing-safe lookup', () => {
    const link = createShareLink({
      relPath: 'report.pdf',
      name: 'report.pdf',
      size: 15,
      issueCode: true,
      createdBy: { isHost: true },
    });
    assert.ok(link.code);
    assert.match(link.code, SHARE_CODE_RE);
    assert.equal(link.expiresIn, '15m');

    const resolved = resolveShareCode(link.code.toUpperCase());
    assert.equal(resolved.ok, true);
    assert.equal(resolved.link.id, link.id);
    assert.equal(resolved.link.token, link.token);

    const customLink = createShareLink({
      relPath: 'report.pdf',
      name: 'report.pdf',
      size: 15,
      issueCode: true,
      expiresIn: '1h',
      createdBy: { isHost: true },
    });
    assert.equal(customLink.expiresIn, '1h');
    assert.notEqual(customLink.code, link.code);

    const missing = resolveShareCode('999-amber-fox');
    assert.equal(missing.ok, false);
    assert.equal(missing.httpStatus, 404);
    assert.equal(missing.status, 'not_found');
  });

  it('automatically rejects expired, revoked, target-removed, and exhausted share codes with HTTP 410', () => {
    const expiredLink = createShareLink({
      relPath: 'report.pdf',
      name: 'report.pdf',
      issueCode: true,
      createdBy: { isHost: true },
    });
    expiredLink.expiresAt = Date.now() - 1000;
    const expiredRes = resolveShareCode(expiredLink.code);
    assert.equal(expiredRes.ok, false);
    assert.equal(expiredRes.httpStatus, 410);
    assert.equal(expiredRes.status, 'expired');

    const revokedLink = createShareLink({
      relPath: 'report.pdf',
      name: 'report.pdf',
      issueCode: true,
      createdBy: { isHost: true },
    });
    revokeShareLink(revokedLink.id, { isHost: true });
    const revokedRes = resolveShareCode(revokedLink.code);
    assert.equal(revokedRes.ok, false);
    assert.equal(revokedRes.httpStatus, 410);
    assert.equal(revokedRes.status, 'revoked');

    const removedLink = createShareLink({
      relPath: 'report.pdf',
      name: 'report.pdf',
      issueCode: true,
      createdBy: { isHost: true },
    });
    invalidateShareLinksForPath('report.pdf');
    const removedRes = resolveShareCode(removedLink.code);
    assert.equal(removedRes.ok, false);
    assert.equal(removedRes.httpStatus, 410);
    assert.equal(removedRes.status, 'unavailable');

    const singleUseLink = createShareLink({
      relPath: 'report.pdf',
      name: 'report.pdf',
      issueCode: true,
      singleUse: true,
      createdBy: { isHost: true },
    });
    assert.equal(
      consumeShareDownload(
        { method: 'GET', socket: { remoteAddress: '127.0.0.1' } },
        singleUseLink,
      ),
      true,
    );
    const exhaustedRes = resolveShareCode(singleUseLink.code);
    assert.equal(exhaustedRes.ok, false);
    assert.equal(exhaustedRes.httpStatus, 410);
    assert.equal(exhaustedRes.status, 'exhausted');
  });
});

describe('POST /api/share-links/resolve-code HTTP integration tests', () => {
  async function startTestServer({ officeSecurityEnabled = true } = {}) {
    const app = express();
    app.use(express.json());
    const state = {
      officeSecurity: {
        enabled: officeSecurityEnabled,
        pin: '9876',
        requireApproval: false,
      },
      approvedDevices: [],
      pendingApprovalRequests: [],
      roomSettings: { allowUploads: true, requireReceiveReview: false },
    };
    const stateStore = { getState: () => state };
    const requireOfficeAuth = createRequireOfficeAuth(() => state);

    app.use('/api/share-links', createShareLinkCodeResolveRouter());
    app.use(
      '/api/share-links',
      requireOfficeAuth,
      createShareLinksManagementRouter({ UPLOADS_DIR, stateStore }),
    );

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      close: async () => {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      },
    };
  }

  it('issues speakable code on POST /api/share-links and resolves it without office auth or PIN leakage', async () => {
    const srv = await startTestServer({ officeSecurityEnabled: true });
    try {
      const createRes = await fetch(`${srv.baseUrl}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-pin': '9876',
        },
        body: JSON.stringify({
          mode: 'send',
          path: 'report.pdf',
          issueCode: true,
          requirePin: true,
          pin: '4321',
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.ok(created.code);
      assert.match(created.code, SHARE_CODE_RE);
      assert.equal(created.expiresIn, '15m');
      assert.equal(created.pin, '4321');

      // Peer without office PIN can resolve the code
      const resolveRes = await fetch(
        `${srv.baseUrl}/api/share-links/resolve-code`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': '1',
          },
          body: JSON.stringify({ code: created.code }),
        },
      );
      assert.equal(resolveRes.status, 200);
      assert.match(resolveRes.headers.get('cache-control') || '', /no-store/i);
      assert.equal(resolveRes.headers.get('set-cookie'), null);
      const resolved = await resolveRes.json();
      assert.equal(resolved.token, created.token);
      assert.equal(resolved.sharePath, created.sharePath);
      assert.equal(resolved.name, 'report.pdf');
      assert.equal(resolved.requirePin, true);
      assert.equal(
        Object.prototype.hasOwnProperty.call(resolved, 'pin'),
        false,
        'resolve-code must never leak share link PIN',
      );

      // Invalid format returns 400
      const badRes = await fetch(
        `${srv.baseUrl}/api/share-links/resolve-code`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: 'bad' }),
        },
      );
      assert.equal(badRes.status, 400);

      // Revoking the link makes resolve-code return 410
      const revokeRes = await fetch(
        `${srv.baseUrl}/api/share-links/${created.id}`,
        {
          method: 'DELETE',
          headers: { 'x-airbridge-pin': '9876' },
        },
      );
      assert.equal(revokeRes.status, 200);

      const afterRevoke = await fetch(
        `${srv.baseUrl}/api/share-links/resolve-code`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: created.code }),
        },
      );
      assert.equal(afterRevoke.status, 410);
    } finally {
      await srv.close();
    }
  });

  it('triggers HTTP 429 rate limiting and logs a security audit event on repeated invalid lookups', async () => {
    const srv = await startTestServer({ officeSecurityEnabled: false });
    try {
      let rateLimitedStatus = null;
      let rateLimitedBody = null;
      for (let i = 0; i < 20; i += 1) {
        const res = await fetch(`${srv.baseUrl}/api/share-links/resolve-code`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: '123-amber-fox' }),
        });
        if (res.status === 429) {
          rateLimitedStatus = res.status;
          rateLimitedBody = await res.json();
          break;
        }
        assert.equal(res.status, 404);
      }
      assert.equal(rateLimitedStatus, 429);
      assert.equal(rateLimitedBody.code, 'SHARE_CODE_RATE_LIMITED');

      const events = getSecurityEvents(20);
      assert.ok(
        events.some(
          (ev) =>
            ev.type === 'share_link_rate_limited' &&
            /Share code resolution/i.test(ev.detail || ''),
        ),
        'Expected share_link_rate_limited security audit event',
      );
    } finally {
      await srv.close();
    }
  });
});
