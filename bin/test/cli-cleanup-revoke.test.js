'use strict';

const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-cleanup-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs } = require('../lib/args');
const { generateCompletionScript } = require('../lib/completions');
const {
  getReceiptsConfigPath,
  loadRevokeReceipts,
  saveRevokeReceipt,
  findRevokeReceipt,
  getLatestRevokeReceipt,
  removeRevokeReceipt,
} = require('../lib/revokeReceipts');
const { runCli } = require('../airbridge');
const { app, stateStore, BOOT_HOST_SECRET } = require('../../server/index');
const {
  clearShareLinks,
  getShareLinkById,
} = require('../../server/security/shareLinks');
const {
  resetShareLinkRateLimiters,
} = require('../../server/routes/shareLinks');
const { resetPinAttempts } = require('../../server/security/deviceRegistry');

after(async () => {
  try {
    clearShareLinks();
  } catch {}
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createCaptureStream(options = {}) {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.isTTY = Boolean(options.isTTY);
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

describe('CLI cleanup argument parsing & shell completions', () => {
  it('parses rm/delete, links ls|inspect|revoke, revoke, clipboard --clear|--delete, --yes, and --revoke-on-exit', () => {
    const rmParsed = parseArgs(['rm', 'a.txt', 'dir/b.txt'], {});
    assert.equal(rmParsed.command, 'rm');
    assert.deepEqual(rmParsed.paths, ['a.txt', 'dir/b.txt']);

    const delAlias = parseArgs(['delete', '--all', '-y', '--json'], {});
    assert.equal(delAlias.command, 'rm');
    assert.equal(delAlias.all, true);
    assert.equal(delAlias.yes, true);
    assert.equal(delAlias.json, true);

    const linksDefault = parseArgs(['links'], {});
    assert.equal(linksDefault.command, 'links');
    assert.equal(linksDefault.linksAction, null);

    const linksLs = parseArgs(['links', 'ls', '--json'], {});
    assert.equal(linksLs.command, 'links');
    assert.equal(linksLs.linksAction, 'ls');

    const linksInspect = parseArgs(['links', 'inspect', 'abc123'], {});
    assert.equal(linksInspect.command, 'links');
    assert.equal(linksInspect.linksAction, 'inspect');
    assert.deepEqual(linksInspect.paths, ['abc123']);

    const linksRevokeAll = parseArgs(['links', 'revoke', '--all', '--yes'], {});
    assert.equal(linksRevokeAll.command, 'links');
    assert.equal(linksRevokeAll.linksAction, 'revoke');
    assert.equal(linksRevokeAll.all, true);
    assert.equal(linksRevokeAll.yes, true);

    const topRevoke = parseArgs(['revoke', 'abc123'], {});
    assert.equal(topRevoke.command, 'revoke');
    assert.deepEqual(topRevoke.paths, ['abc123']);

    const clipClear = parseArgs(
      ['clipboard', '--clear', '--include-pinned', '--yes'],
      {},
    );
    assert.equal(clipClear.command, 'clipboard');
    assert.equal(clipClear.clear, true);
    assert.equal(clipClear.includePinned, true);
    assert.equal(clipClear.yes, true);
    assert.equal(clipClear.get, false);

    const clipDelete = parseArgs(['clipboard', '--delete', 'clip_42'], {});
    assert.equal(clipDelete.command, 'clipboard');
    assert.equal(clipDelete.deleteId, 'clip_42');
    assert.equal(clipDelete.get, false);

    const sendRevokeOnExit = parseArgs(
      ['send', '--revoke-on-exit', 'file.zip'],
      {},
    );
    assert.equal(sendRevokeOnExit.command, 'send');
    assert.equal(sendRevokeOnExit.qr, true);
    assert.equal(sendRevokeOnExit.revokeOnExit, true);
  });

  it('rejects invalid flag combinations for cleanup commands', () => {
    assert.throws(
      () => parseArgs(['rm', '--all', 'file.txt'], {}),
      /Cannot combine --all with explicit paths/i,
    );
    assert.throws(
      () => parseArgs(['links', 'unknown'], {}),
      /Invalid links action/i,
    );
    assert.throws(
      () => parseArgs(['links', 'revoke', '--all', 'id1'], {}),
      /Cannot combine --all with a share link ID/i,
    );
    assert.throws(
      () => parseArgs(['revoke', '--all', 'id1'], {}),
      /Cannot combine --all with a share link ID/i,
    );
    assert.throws(
      () => parseArgs(['clipboard', '--clear', '--delete', 'c1'], {}),
      /Cannot combine multiple clipboard modes/i,
    );
    assert.throws(
      () => parseArgs(['clipboard', '--include-pinned'], {}),
      /--include-pinned can only be used with "clipboard --clear"/i,
    );
    assert.throws(
      () => parseArgs(['ls', '--revoke-on-exit'], {}),
      /--revoke-on-exit is only supported with "send"/i,
    );
  });

  it('generates bash, zsh, and fish completions covering all new commands and flags', () => {
    for (const shell of ['bash', 'zsh', 'fish']) {
      const script = generateCompletionScript(shell);
      for (const token of [
        'rm',
        'delete',
        'links',
        'revoke',
        'ls inspect revoke',
        'revoke-on-exit',
        'yes',
        'include-pinned',
      ]) {
        assert.ok(
          script.includes(token),
          `${shell} completion missing "${token}"`,
        );
      }
    }
  });
});

describe('Local revoke receipt store (bin/lib/revokeReceipts.js)', () => {
  it('stores receipts with 0600 permissions on POSIX and prunes expired entries automatically', () => {
    const receiptsPath = path.join(TEST_ROOT_DIR, 'cfg-unit', 'receipts.json');
    const now = Date.now();

    saveRevokeReceipt(
      {
        id: 'old_link',
        hostBaseUrl: 'http://192.168.1.20:5050',
        revokeToken: 'tok_old',
        expiresAt: now + 5000,
        createdAt: now - 2000,
      },
      { receiptsPath, now },
    );
    saveRevokeReceipt(
      {
        id: 'new_link',
        hostBaseUrl: 'http://192.168.1.20:5050',
        revokeToken: 'tok_new',
        expiresAt: now + 60_000,
        createdAt: now - 1000,
      },
      { receiptsPath, now },
    );

    if (process.platform !== 'win32') {
      const mode = fs.statSync(receiptsPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    assert.equal(getLatestRevokeReceipt({ receiptsPath, now }).id, 'new_link');
    assert.equal(
      findRevokeReceipt('old_link', { receiptsPath, now }).revokeToken,
      'tok_old',
    );

    // Advance time past old_link expiry: loadRevokeReceipts prunes it automatically
    const futureNow = now + 10_000;
    const loaded = loadRevokeReceipts({ receiptsPath, now: futureNow });
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, 'new_link');

    // Verify pruned state was persisted to disk
    const onDisk = JSON.parse(fs.readFileSync(receiptsPath, 'utf8'));
    assert.equal(onDisk.receipts.length, 1);
    assert.equal(onDisk.receipts[0].id, 'new_link');

    // Remove remaining receipt
    const removed = removeRevokeReceipt('new_link', {
      receiptsPath,
      now: futureNow,
    });
    assert.equal(removed.removed, true);
    assert.equal(
      loadRevokeReceipts({ receiptsPath, now: futureNow }).length,
      0,
    );

    // Default path uses same config dir as hosts.json
    const defaultPath = getReceiptsConfigPath({
      xdgConfigHome: path.join(TEST_ROOT_DIR, 'xdg'),
      platform: 'linux',
    });
    assert.equal(
      defaultPath,
      path.join(TEST_ROOT_DIR, 'xdg', 'airbridge', 'receipts.json'),
    );
  });
});

describe('CLI cleanup & revoke receipts end-to-end integration', () => {
  let server;
  let receiptsPath;
  let hostsConfigPath;

  beforeEach(() => {
    clearShareLinks();
    resetShareLinkRateLimiters();
    resetPinAttempts('127.0.0.1');
    fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const cfgDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'cli-cfg-'));
    receiptsPath = path.join(cfgDir, 'receipts.json');
    hostsConfigPath = path.join(cfgDir, 'hosts.json');

    const state = stateStore.getState();
    state.officeSecurity.enabled = true;
    state.officeSecurity.pin = '7788';
    state.officeSecurity.requireApproval = false;
    state.roomSettings.allowUploads = true;
    state.roomSettings.requireReceiveReview = false;
    state.clipboardHistory = [];
    state.targetedFiles = {};
    stateStore.targetedFiles.clear();
  });

  async function withServer(fn) {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      await fn(baseUrl);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  function createSimulatedPeerFetch() {
    return (url, init = {}) => {
      const headers = new Headers(init.headers || {});
      headers.set('x-airbridge-simulated-peer', 'true');
      return fetch(url, { ...init, headers });
    };
  }

  it('remote non-host peer creates send --qr receipt (0600) and revokes with airbridge revoke without host privileges', async () => {
    await withServer(async (baseUrl) => {
      const srcFile = path.join(TEST_ROOT_DIR, 'remote-secret.txt');
      fs.writeFileSync(srcFile, 'remote peer payload');

      const peerFetch = createSimulatedPeerFetch();
      const sendOut = createCaptureStream();
      const sendErr = createCaptureStream();

      const sendCode = await runCli(
        [
          'send',
          '--qr',
          '--url',
          baseUrl,
          '--pin',
          '7788',
          '--no-progress',
          srcFile,
        ],
        {
          stdout: sendOut,
          stderr: sendErr,
          fetchImpl: peerFetch,
          disableLocalStage: true,
          qrModule: null,
          receiptsPath,
          hostsConfigPath,
        },
      );
      assert.equal(sendCode, 0, sendErr.getText());

      const receipts = loadRevokeReceipts({ receiptsPath });
      assert.equal(receipts.length, 1);
      const receipt = receipts[0];
      assert.equal(receipt.hostBaseUrl, baseUrl);
      assert.ok(receipt.revokeToken.length >= 32);

      if (process.platform !== 'win32') {
        const mode = fs.statSync(receiptsPath).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      // Human-readable stdout must include Share ID and omit revokeToken
      const outText = sendOut.getText();
      assert.match(outText, new RegExp(`Share ID:\\s+${receipt.id}`));
      assert.equal(outText.includes(receipt.revokeToken), false);

      // Now revoke via top-level `airbridge revoke` (no link ID, no --url: uses saved receipt!)
      const revokeOut = createCaptureStream();
      const revokeErr = createCaptureStream();
      const revokeCode = await runCli(['revoke', '--pin', '7788', '--json'], {
        stdout: revokeOut,
        stderr: revokeErr,
        fetchImpl: peerFetch,
        receiptsPath,
        hostsConfigPath,
      });
      assert.equal(revokeCode, 0, revokeErr.getText());
      const revokeJson = JSON.parse(revokeOut.getText());
      assert.equal(revokeJson.success, true);
      assert.equal(revokeJson.id, receipt.id);
      assert.equal(revokeJson.usedReceipt, true);

      // Receipt is removed locally and link is revoked on server
      assert.equal(loadRevokeReceipts({ receiptsPath }).length, 0);
      assert.equal(getShareLinkById(receipt.id).revoked, true);
    });
  });

  it('maintains backward compatibility when an older server omits revokeToken', async () => {
    await withServer(async (baseUrl) => {
      const srcFile = path.join(TEST_ROOT_DIR, 'legacy-server.txt');
      fs.writeFileSync(srcFile, 'legacy');

      const legacyFetch = async (url, init = {}) => {
        const res = await fetch(url, init);
        if (
          String(url).endsWith('/api/share-links') &&
          String(init.method || 'GET').toUpperCase() === 'POST'
        ) {
          const body = await res.json();
          delete body.revokeToken;
          return new Response(JSON.stringify(body), {
            status: res.status,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return res;
      };

      const sendOut = createCaptureStream();
      const sendErr = createCaptureStream();
      const sendCode = await runCli(
        ['send', '--qr', '--url', baseUrl, '--no-progress', srcFile],
        {
          stdout: sendOut,
          stderr: sendErr,
          fetchImpl: legacyFetch,
          disableLocalStage: true,
          qrModule: null,
          receiptsPath,
          hostsConfigPath,
        },
      );
      assert.equal(sendCode, 0, sendErr.getText());
      const idMatch = sendOut.getText().match(/Share ID:\s+([^\s]+)/);
      assert.ok(idMatch, 'Expected Share ID to be printed for older server');
      const linkId = idMatch[1];
      assert.equal(loadRevokeReceipts({ receiptsPath }).length, 0);

      // Host-authenticated `airbridge links revoke <id>` succeeds without a receipt
      const revokeOut = createCaptureStream();
      const revokeErr = createCaptureStream();
      const revokeCode = await runCli(
        ['links', 'revoke', linkId, '--url', baseUrl],
        {
          stdout: revokeOut,
          stderr: revokeErr,
          receiptsPath,
          hostsConfigPath,
        },
      );
      assert.equal(revokeCode, 0, revokeErr.getText());
      assert.match(
        revokeOut.getText(),
        new RegExp(`Revoked share link ${linkId}`),
      );
      assert.equal(getShareLinkById(linkId).revoked, true);
    });
  });

  it('airbridge send --qr --revoke-on-exit revokes link on abort/SIGINT and removes local receipt', async () => {
    await withServer(async (baseUrl) => {
      const srcFile = path.join(TEST_ROOT_DIR, 'ephemeral.txt');
      fs.writeFileSync(srcFile, 'ephemeral share');

      const peerFetch = createSimulatedPeerFetch();
      const ac = new AbortController();
      const sendOut = createCaptureStream();
      const sendErr = createCaptureStream();

      const runPromise = runCli(
        [
          'send',
          '--qr',
          '--revoke-on-exit',
          '--url',
          baseUrl,
          '--pin',
          '7788',
          '--no-progress',
          srcFile,
        ],
        {
          stdout: sendOut,
          stderr: sendErr,
          fetchImpl: peerFetch,
          disableLocalStage: true,
          qrModule: null,
          receiptsPath,
          hostsConfigPath,
          signal: ac.signal,
          revokePollIntervalMs: 5000,
        },
      );

      // Wait until receipt is created on disk, then trigger exit signal
      let createdReceipt = null;
      for (let i = 0; i < 40; i += 1) {
        const list = loadRevokeReceipts({ receiptsPath });
        if (list.length > 0) {
          createdReceipt = list[0];
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(createdReceipt, 'Expected receipt to be saved before exit');
      assert.equal(getShareLinkById(createdReceipt.id).revoked, false);

      ac.abort();
      const exitCode = await runPromise;
      assert.equal(exitCode, 0, sendErr.getText());
      assert.equal(getShareLinkById(createdReceipt.id).revoked, true);
      assert.equal(loadRevokeReceipts({ receiptsPath }).length, 0);
      assert.match(
        sendOut.getText(),
        new RegExp(`Revoked share link ${createdReceipt.id}`),
      );
    });
  });

  it('airbridge send --qr --qr-single-use --revoke-on-exit exits cleanly when single-use download completes', async () => {
    await withServer(async (baseUrl) => {
      const srcFile = path.join(TEST_ROOT_DIR, 'once.txt');
      fs.writeFileSync(srcFile, 'one-time download');

      const sendOut = createCaptureStream();
      const sendErr = createCaptureStream();

      const runPromise = runCli(
        [
          'send',
          '--qr',
          '--qr-single-use',
          '--revoke-on-exit',
          '--url',
          baseUrl,
          '--no-progress',
          srcFile,
        ],
        {
          stdout: sendOut,
          stderr: sendErr,
          disableLocalStage: true,
          qrModule: null,
          receiptsPath,
          hostsConfigPath,
          revokePollIntervalMs: 40,
        },
      );

      // Wait for Share link URL to appear on stdout
      let shareToken = null;
      let linkId = null;
      for (let i = 0; i < 60; i += 1) {
        const text = sendOut.getText();
        const urlMatch = text.match(/\/s\/([^\s]+)/);
        const idMatch = text.match(/Share ID:\s+([^\s]+)/);
        if (urlMatch && idMatch) {
          shareToken = urlMatch[1];
          linkId = idMatch[1];
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(shareToken && linkId);

      // Consume the single-use download
      const dlRes = await fetch(
        `${baseUrl}/api/share/${encodeURIComponent(shareToken)}/download`,
      );
      assert.equal(dlRes.status, 200);
      assert.equal(await dlRes.text(), 'one-time download');

      const exitCode = await runPromise;
      assert.equal(exitCode, 0, sendErr.getText());
      assert.equal(loadRevokeReceipts({ receiptsPath }).length, 0);
      assert.match(sendOut.getText(), /no longer active \(exhausted\)/);
    });
  });

  it('supports airbridge rm (single, bulk, --all with confirmation/--yes, --json)', async () => {
    await withServer(async (baseUrl) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'one.txt'), '1');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'two.txt'), '2');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'three.txt'), '3');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'four.txt'), '4');

      // Single delete with --json
      const singleOut = createCaptureStream();
      const singleCode = await runCli(
        ['rm', 'one.txt', '--url', baseUrl, '--json'],
        {
          stdout: singleOut,
          stderr: createCaptureStream(),
          hostsConfigPath,
        },
      );
      assert.equal(singleCode, 0);
      const singleJson = JSON.parse(singleOut.getText());
      assert.equal(singleJson.deletedCount, 1);
      assert.deepEqual(singleJson.deleted, ['one.txt']);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'one.txt')), false);

      // Bulk delete multiple files using `delete` alias
      const multiOut = createCaptureStream();
      const multiCode = await runCli(
        ['delete', 'two.txt', 'three.txt', '--url', baseUrl, '--json'],
        {
          stdout: multiOut,
          stderr: createCaptureStream(),
          hostsConfigPath,
        },
      );
      assert.equal(multiCode, 0);
      const multiJson = JSON.parse(multiOut.getText());
      assert.equal(multiJson.deletedCount, 2);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'two.txt')), false);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'three.txt')), false);

      // `rm --all` refuses in non-interactive mode without --yes
      const blockedErr = createCaptureStream();
      const blockedCode = await runCli(['rm', '--all', '--url', baseUrl], {
        stdout: createCaptureStream(),
        stderr: blockedErr,
        stdin: { isTTY: false },
        hostsConfigPath,
      });
      assert.equal(blockedCode, 1);
      assert.match(blockedErr.getText(), /without --yes/i);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'four.txt')), true);

      // `rm --all` cancels on interactive "n"
      const cancelOut = createCaptureStream();
      const cancelCode = await runCli(['rm', '--all', '--url', baseUrl], {
        stdout: cancelOut,
        stderr: createCaptureStream(),
        promptLineImpl: async () => 'n',
        hostsConfigPath,
      });
      assert.equal(cancelCode, 0);
      assert.match(cancelOut.getText(), /Cancelled/i);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'four.txt')), true);

      // `rm --all --yes --json` deletes remaining file
      const allOut = createCaptureStream();
      const allCode = await runCli(
        ['rm', '--all', '--yes', '--url', baseUrl, '--json'],
        {
          stdout: allOut,
          stderr: createCaptureStream(),
          hostsConfigPath,
        },
      );
      assert.equal(allCode, 0);
      const allJson = JSON.parse(allOut.getText());
      assert.equal(allJson.deletedCount, 1);
      assert.deepEqual(allJson.deleted, ['four.txt']);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'four.txt')), false);
    });
  });

  it('supports airbridge links ls, inspect, revoke, and revoke --all with --json', async () => {
    await withServer(async (baseUrl) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'alpha.txt'), 'a');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'beta.txt'), 'b');

      const r1 = await fetch(`${baseUrl}/api/share-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'alpha.txt' }),
      });
      const link1 = await r1.json();

      const r2 = await fetch(`${baseUrl}/api/share-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'beta.txt' }),
      });
      const link2 = await r2.json();

      // links ls --json
      const lsOut = createCaptureStream();
      const lsCode = await runCli(['links', 'ls', '--url', baseUrl, '--json'], {
        stdout: lsOut,
        stderr: createCaptureStream(),
        hostsConfigPath,
        receiptsPath,
      });
      assert.equal(lsCode, 0);
      const lsJson = JSON.parse(lsOut.getText());
      assert.equal(lsJson.count, 2);

      // links inspect <id> --json
      const inspectOut = createCaptureStream();
      const inspectCode = await runCli(
        ['links', 'inspect', link1.id, '--url', baseUrl, '--json'],
        {
          stdout: inspectOut,
          stderr: createCaptureStream(),
          hostsConfigPath,
          receiptsPath,
        },
      );
      assert.equal(inspectCode, 0);
      const inspectJson = JSON.parse(inspectOut.getText());
      assert.equal(inspectJson.link.id, link1.id);
      assert.equal(inspectJson.link.revokeToken, undefined);

      // links revoke --all refuses without --yes in non-interactive mode
      const blockedErr = createCaptureStream();
      const blockedCode = await runCli(
        ['links', 'revoke', '--all', '--url', baseUrl],
        {
          stdout: createCaptureStream(),
          stderr: blockedErr,
          stdin: { isTTY: false },
          hostsConfigPath,
          receiptsPath,
        },
      );
      assert.equal(blockedCode, 1);
      assert.match(blockedErr.getText(), /without --yes/i);

      // links revoke --all --yes --json
      const revokeAllOut = createCaptureStream();
      const revokeAllCode = await runCli(
        ['links', 'revoke', '--all', '--yes', '--url', baseUrl, '--json'],
        {
          stdout: revokeAllOut,
          stderr: createCaptureStream(),
          hostsConfigPath,
          receiptsPath,
        },
      );
      assert.equal(revokeAllCode, 0);
      const revokeAllJson = JSON.parse(revokeAllOut.getText());
      assert.equal(revokeAllJson.revokedCount, 2);
      assert.equal(getShareLinkById(link1.id).revoked, true);
      assert.equal(getShareLinkById(link2.id).revoked, true);
    });
  });

  it('supports airbridge clipboard --delete <id> and --clear [--include-pinned] with confirmation and --json', async () => {
    await withServer(async (baseUrl) => {
      // Seed clipboard entries via API
      const c1Res = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'first clip', from: 'cli-test' }),
      });
      const c1 = await c1Res.json();

      const c2Res = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'pinned clip', from: 'cli-test' }),
      });
      const c2 = await c2Res.json();

      const c3Res = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'third clip', from: 'cli-test' }),
      });
      assert.equal(c3Res.status, 201);

      // Pin c2
      const pinRes = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(c2.item.id)}/pin`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pinned: true }),
        },
      );
      assert.equal(pinRes.status, 200);

      // Delete c1 via `airbridge clipboard --delete <id> --json`
      const delOut = createCaptureStream();
      const delCode = await runCli(
        ['clipboard', '--delete', c1.item.id, '--url', baseUrl, '--json'],
        {
          stdout: delOut,
          stderr: createCaptureStream(),
          hostsConfigPath,
          hostToken: BOOT_HOST_SECRET,
        },
      );
      assert.equal(delCode, 0);
      const delJson = JSON.parse(delOut.getText());
      assert.equal(delJson.success, true);
      assert.equal(delJson.id, c1.item.id);

      // `clipboard --clear` refuses without --yes in non-interactive mode
      const blockedErr = createCaptureStream();
      const blockedCode = await runCli(
        ['clipboard', '--clear', '--url', baseUrl],
        {
          stdout: createCaptureStream(),
          stderr: blockedErr,
          stdin: { isTTY: false },
          hostsConfigPath,
          hostToken: BOOT_HOST_SECRET,
        },
      );
      assert.equal(blockedCode, 1);
      assert.match(blockedErr.getText(), /without --yes/i);

      // `clipboard --clear --yes --json` preserves pinned item
      const clearOut = createCaptureStream();
      const clearCode = await runCli(
        ['clipboard', '--clear', '--yes', '--url', baseUrl, '--json'],
        {
          stdout: clearOut,
          stderr: createCaptureStream(),
          hostsConfigPath,
          hostToken: BOOT_HOST_SECRET,
        },
      );
      assert.equal(clearCode, 0);
      const clearJson = JSON.parse(clearOut.getText());
      assert.equal(clearJson.success, true);
      assert.equal(clearJson.preservedPinned, true);
      assert.equal(stateStore.getState().clipboardHistory.length, 1);
      assert.equal(stateStore.getState().clipboardHistory[0].id, c2.item.id);

      // `clipboard --clear --include-pinned --yes --json` clears pinned item too
      const clearAllOut = createCaptureStream();
      const clearAllCode = await runCli(
        [
          'clipboard',
          '--clear',
          '--include-pinned',
          '--yes',
          '--url',
          baseUrl,
          '--json',
        ],
        {
          stdout: clearAllOut,
          stderr: createCaptureStream(),
          hostsConfigPath,
          hostToken: BOOT_HOST_SECRET,
        },
      );
      assert.equal(clearAllCode, 0);
      const clearAllJson = JSON.parse(clearAllOut.getText());
      assert.equal(clearAllJson.success, true);
      assert.equal(clearAllJson.preservedPinned, false);
      assert.equal(stateStore.getState().clipboardHistory.length, 0);
    });
  });
});
