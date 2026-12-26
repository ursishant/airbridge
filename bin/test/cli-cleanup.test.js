'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-cleanup-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;

const { parseArgs, getHelpText } = require('../lib/args');
const { deleteVaultFile, bulkDeleteVaultFiles } = require('../lib/files');
const {
  listShareLinks,
  inspectShareLink,
  revokeShareLink,
} = require('../lib/shareLinks');
const {
  deleteClipboardEntry,
  clearClipboardHistory,
} = require('../lib/clipboard');
const { upsertHostProfile } = require('../lib/hostProfiles');
const { runCli } = require('../airbridge');
const { server, stateStore } = require('../../server/index');
const { BOOT_HOST_SECRET } = require('../../server/security/session');
const {
  writeHostRuntimeToken,
  removeHostRuntimeToken,
} = require('../../server/security/hostRuntimeToken');
const { clearShareLinks } = require('../../server/security/shareLinks');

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
  stream.columns = options.columns || 100;
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

function createInputStream(options = {}) {
  const stream = new Readable({
    read() {},
  });
  stream.isTTY = Boolean(options.isTTY);
  return stream;
}

async function withLiveServer(fn) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  writeHostRuntimeToken({
    appDataDir: stateStore.appDataDir,
    port,
    token: BOOT_HOST_SECRET,
    pid: process.pid,
  });
  try {
    return await fn({ baseUrl, port });
  } finally {
    removeHostRuntimeToken({
      appDataDir: stateStore.appDataDir,
      port,
      pid: process.pid,
    });
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('CLI cleanup argument parsing (rm, links, clipboard)', () => {
  it('parses rm and delete commands with single, multiple, and --all flags', () => {
    const single = parseArgs(['rm', 'report.pdf'], {});
    assert.equal(single.command, 'rm');
    assert.deepEqual(single.paths, ['report.pdf']);
    assert.equal(single.all, false);
    assert.equal(single.yes, false);

    const multi = parseArgs(['delete', 'a.txt', 'dir/', '-y'], {});
    assert.equal(multi.command, 'rm');
    assert.deepEqual(multi.paths, ['a.txt', 'dir/']);
    assert.equal(multi.yes, true);

    const all = parseArgs(['rm', '--all', '--yes', '--json'], {});
    assert.equal(all.command, 'rm');
    assert.equal(all.all, true);
    assert.equal(all.yes, true);
    assert.equal(all.json, true);

    const help = parseArgs(['rm', '--help'], {});
    assert.equal(help.command, 'rm');
    assert.equal(help.help, true);

    assert.throws(() => parseArgs(['rm'], {}), /At least one remote file/i);
    assert.throws(
      () => parseArgs(['rm', '--all', 'a.txt'], {}),
      /Cannot combine --all with explicit file paths/i,
    );
  });

  it('parses links subcommands and aliases', () => {
    assert.equal(parseArgs(['links'], {}).linksAction, 'ls');
    assert.equal(parseArgs(['links', 'ls'], {}).linksAction, 'ls');
    assert.equal(parseArgs(['links', 'list'], {}).linksAction, 'ls');

    const inspect = parseArgs(['links', 'inspect', 'lnk_123'], {});
    assert.equal(inspect.command, 'links');
    assert.equal(inspect.linksAction, 'inspect');
    assert.deepEqual(inspect.paths, ['lnk_123']);

    const getAlias = parseArgs(['links', 'get', 'lnk_456'], {});
    assert.equal(getAlias.linksAction, 'inspect');
    assert.deepEqual(getAlias.paths, ['lnk_456']);

    const revoke = parseArgs(['links', 'revoke', 'lnk_123'], {});
    assert.equal(revoke.linksAction, 'revoke');
    assert.deepEqual(revoke.paths, ['lnk_123']);

    assert.equal(parseArgs(['links', 'rm', 'lnk_1'], {}).linksAction, 'revoke');
    assert.equal(
      parseArgs(['links', 'delete', 'lnk_1'], {}).linksAction,
      'revoke',
    );

    const revokeAll = parseArgs(['links', 'revoke', '--all', '-y'], {});
    assert.equal(revokeAll.linksAction, 'revoke');
    assert.equal(revokeAll.all, true);
    assert.equal(revokeAll.yes, true);

    assert.throws(
      () => parseArgs(['links', 'bogus'], {}),
      /Invalid links action/i,
    );
    assert.throws(
      () => parseArgs(['links', 'ls', 'extra'], {}),
      /Unexpected argument/i,
    );
    assert.throws(
      () => parseArgs(['links', 'ls', '--all'], {}),
      /Cannot use --all with "links ls"/i,
    );
    assert.throws(
      () => parseArgs(['links', 'inspect'], {}),
      /Share link ID is required/i,
    );
    assert.throws(
      () => parseArgs(['links', 'inspect', 'a', 'b'], {}),
      /Unexpected argument/i,
    );
    assert.throws(
      () => parseArgs(['links', 'revoke'], {}),
      /At least one share link ID/i,
    );
    assert.throws(
      () => parseArgs(['links', 'revoke', '--all', 'lnk_1'], {}),
      /Cannot combine --all with explicit share link IDs/i,
    );
  });

  it('parses clipboard --clear, --include-pinned, and --delete options and validates conflicts', () => {
    const clear = parseArgs(['clipboard', '--clear', '--yes'], {});
    assert.equal(clear.command, 'clipboard');
    assert.equal(clear.clear, true);
    assert.equal(clear.includePinned, false);
    assert.equal(clear.yes, true);
    assert.equal(clear.get, false);

    const clearPinned = parseArgs(
      ['clipboard', '--clear', '--include-pinned', '-y'],
      {},
    );
    assert.equal(clearPinned.clear, true);
    assert.equal(clearPinned.includePinned, true);
    assert.equal(clearPinned.yes, true);

    const del = parseArgs(['clipboard', '--delete', 'clip_42'], {});
    assert.equal(del.command, 'clipboard');
    assert.equal(del.deleteId, 'clip_42');
    assert.equal(del.get, false);

    const delEq = parseArgs(['clipboard', '--delete=clip_99'], {});
    assert.equal(delEq.deleteId, 'clip_99');

    // hosts default --clear remains intact
    const hostsClear = parseArgs(['hosts', 'default', '--clear'], {});
    assert.equal(hostsClear.command, 'hosts');
    assert.equal(hostsClear.hostsAction, 'default');
    assert.equal(hostsClear.clearDefault, true);

    assert.throws(
      () => parseArgs(['clipboard', '--clear', '--delete', 'clip_1'], {}),
      /Cannot combine --clear with --delete/i,
    );
    assert.throws(
      () => parseArgs(['clipboard', '--include-pinned'], {}),
      /--include-pinned can only be used with "clipboard --clear"/i,
    );
    assert.throws(
      () => parseArgs(['clipboard', '--clear', '--get'], {}),
      /Cannot combine clipboard cleanup/i,
    );
    assert.throws(
      () => parseArgs(['clipboard', '--clear', 'hello'], {}),
      /Cannot combine clipboard cleanup/i,
    );
    assert.throws(
      () => parseArgs(['clipboard', '--delete', 'clip_1', 'hello'], {}),
      /Cannot combine clipboard cleanup/i,
    );
    assert.throws(
      () => parseArgs(['ls', '--include-pinned'], {}),
      /--include-pinned is only supported with "clipboard --clear"/i,
    );
    assert.throws(
      () => parseArgs(['ls', '--delete', 'clip_1'], {}),
      /--delete is only supported with "clipboard"/i,
    );

    const help = getHelpText();
    assert.match(help, /airbridge rm\|delete/);
    assert.match(help, /airbridge links <ls\|inspect\|revoke>/);
    assert.match(help, /airbridge clipboard --delete <id>/);
    assert.match(help, /airbridge clipboard --clear/);
    assert.match(help, /--include-pinned/);
    assert.match(help, /-y, --yes/);
  });
});

describe('CLI cleanup HTTP helpers: PIN auth and actionable 403 errors', () => {
  it('sends X-AirBridge-Pin and decorates HTTP 403 with host/ownership guidance', async () => {
    const seenHeaders = [];
    const forbiddenFetch = async (_url, init = {}) => {
      seenHeaders.push(init.headers || {});
      return new Response(JSON.stringify({ error: 'Forbidden' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const calls = [
      () =>
        deleteVaultFile({
          baseUrl: 'http://192.168.1.20:5050',
          filename: 'secret.txt',
          pin: '1234',
          fetchImpl: forbiddenFetch,
        }),
      () =>
        bulkDeleteVaultFiles({
          baseUrl: 'http://192.168.1.20:5050',
          filenames: ['a.txt', 'b.txt'],
          pin: '1234',
          fetchImpl: forbiddenFetch,
        }),
      () =>
        listShareLinks({
          baseUrl: 'http://192.168.1.20:5050',
          pin: '1234',
          fetchImpl: forbiddenFetch,
        }),
      () =>
        inspectShareLink({
          baseUrl: 'http://192.168.1.20:5050',
          id: 'lnk_1',
          pin: '1234',
          fetchImpl: forbiddenFetch,
        }),
      () =>
        revokeShareLink({
          baseUrl: 'http://192.168.1.20:5050',
          id: 'lnk_1',
          pin: '1234',
          fetchImpl: forbiddenFetch,
        }),
      () =>
        deleteClipboardEntry({
          baseUrl: 'http://192.168.1.20:5050',
          id: 'clip_1',
          pin: '1234',
          fetchImpl: forbiddenFetch,
        }),
      () =>
        clearClipboardHistory({
          baseUrl: 'http://192.168.1.20:5050',
          includePinned: false,
          pin: '1234',
          fetchImpl: forbiddenFetch,
        }),
    ];

    for (const invoke of calls) {
      await assert.rejects(
        invoke,
        (err) =>
          err.statusCode === 403 &&
          /host access/i.test(err.message) &&
          /device ownership/i.test(err.message),
      );
    }

    assert.equal(seenHeaders.length, calls.length);
    for (const headers of seenHeaders) {
      assert.equal(headers['X-AirBridge-Pin'], '1234');
    }
  });
});

describe('CLI cleanup confirmation guardrails', () => {
  it('rejects rm --all, links revoke --all, and clipboard --clear in non-TTY mode without --yes', async () => {
    let fetchCalled = false;
    const failFetch = async () => {
      fetchCalled = true;
      throw new Error('Should not have called fetch');
    };

    for (const argv of [
      ['rm', '--all', '--url', 'http://127.0.0.1:5050'],
      ['links', 'revoke', '--all', '--url', 'http://127.0.0.1:5050'],
      ['clipboard', '--clear', '--url', 'http://127.0.0.1:5050'],
      ['rm', '--all', '--json', '--url', 'http://127.0.0.1:5050'],
    ]) {
      const stdout = createCaptureStream({ isTTY: false });
      const stderr = createCaptureStream({ isTTY: false });
      const stdin = createInputStream({ isTTY: false });
      const code = await runCli(argv, {
        stdout,
        stderr,
        stdin,
        fetchImpl: failFetch,
        env: {},
      });
      assert.equal(code, 1, `Expected exit 1 for ${argv.join(' ')}`);
      assert.match(stderr.getText(), /--yes/i);
    }

    assert.equal(fetchCalled, false);
  });

  it('prompts on TTY and aborts when declined, proceeds when confirmed', async () => {
    let clearedCount = 0;
    const mockFetch = async (url, init = {}) => {
      if (url.endsWith('/api/clipboard/clear') && init.method === 'POST') {
        clearedCount += 1;
        return new Response(
          JSON.stringify({ success: true, preservedPinned: 0 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
    const readyProbe = async () => ({ status: 'ready', info: {} });

    // Decline on TTY
    const declineOut = createCaptureStream({ isTTY: true });
    const declineErr = createCaptureStream({ isTTY: true });
    const declineIn = createInputStream({ isTTY: true });
    const declineCode = await runCli(
      ['clipboard', '--clear', '--url', 'http://127.0.0.1:5050'],
      {
        stdout: declineOut,
        stderr: declineErr,
        stdin: declineIn,
        fetchImpl: mockFetch,
        probeImpl: readyProbe,
        promptLineImpl: async () => 'n',
        env: {},
      },
    );
    assert.equal(declineCode, 1);
    assert.match(declineErr.getText(), /Aborted/i);
    assert.equal(clearedCount, 0);

    // Accept on TTY
    const acceptOut = createCaptureStream({ isTTY: true });
    const acceptErr = createCaptureStream({ isTTY: true });
    const acceptIn = createInputStream({ isTTY: true });
    const acceptCode = await runCli(
      ['clipboard', '--clear', '--url', 'http://127.0.0.1:5050'],
      {
        stdout: acceptOut,
        stderr: acceptErr,
        stdin: acceptIn,
        fetchImpl: mockFetch,
        probeImpl: readyProbe,
        promptLineImpl: async () => 'y',
        env: {},
      },
    );
    assert.equal(acceptCode, 0);
    assert.match(acceptOut.getText(), /Cleared clipboard history/i);
    assert.equal(clearedCount, 1);
  });

  it('prompts on TTY for multi-target rm and aborts when declined', async () => {
    let deleteCalled = false;
    const mockFetch = async () => {
      deleteCalled = true;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };
    const stdout = createCaptureStream({ isTTY: true });
    const stderr = createCaptureStream({ isTTY: true });
    const stdin = createInputStream({ isTTY: true });
    const code = await runCli(
      ['rm', 'a.txt', 'b.txt', '--url', 'http://127.0.0.1:5050'],
      {
        stdout,
        stderr,
        stdin,
        fetchImpl: mockFetch,
        probeImpl: async () => ({ status: 'ready', info: {} }),
        promptLineImpl: async () => '',
        env: {},
      },
    );
    assert.equal(code, 1);
    assert.match(stderr.getText(), /Aborted/i);
    assert.equal(deleteCalled, false);
  });
});

describe('CLI cleanup end-to-end integration against live AirBridge server', () => {
  it('deletes single, multiple (with partial failure), and --all vault files and folders', async () => {
    await withLiveServer(async ({ baseUrl }) => {
      // Seed vault files and a folder
      fs.writeFileSync(path.join(UPLOADS_DIR, 'single.txt'), 'hello');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'a.txt'), 'alpha');
      fs.mkdirSync(path.join(UPLOADS_DIR, 'dir'), { recursive: true });
      fs.writeFileSync(path.join(UPLOADS_DIR, 'dir', 'nested.txt'), 'nested');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'keep-for-all.txt'), 'all');

      // 1. Single delete
      const singleOut = createCaptureStream();
      const singleErr = createCaptureStream();
      const singleCode = await runCli(['rm', 'single.txt', '--url', baseUrl], {
        stdout: singleOut,
        stderr: singleErr,
        stdin: createInputStream(),
        env: {},
      });
      assert.equal(singleCode, 0, singleErr.getText());
      assert.match(singleOut.getText(), /Deleted single\.txt/);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'single.txt')), false);

      // 2. Multi-item bulk delete including directory with trailing slash
      const bulkRequests = [];
      const trackingFetch = async (url, init) => {
        bulkRequests.push({ url: String(url), method: init?.method || 'GET' });
        return fetch(url, init);
      };
      const multiOut = createCaptureStream();
      const multiErr = createCaptureStream();
      const multiCode = await runCli(
        ['rm', 'a.txt', 'dir/', '--url', baseUrl],
        {
          stdout: multiOut,
          stderr: multiErr,
          stdin: createInputStream(),
          fetchImpl: trackingFetch,
          env: {},
        },
      );
      assert.equal(multiCode, 0, multiErr.getText());
      assert.ok(
        bulkRequests.some(
          (req) =>
            req.url.endsWith('/api/files/bulk-delete') && req.method === 'POST',
        ),
        'Expected single POST /api/files/bulk-delete request',
      );
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'a.txt')), false);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'dir')), false);

      // 3. Partial failure in bulk delete exits non-zero and reports per-item error
      fs.writeFileSync(path.join(UPLOADS_DIR, 'partial.txt'), 'partial');
      const partialOut = createCaptureStream();
      const partialErr = createCaptureStream();
      const partialCode = await runCli(
        ['rm', 'partial.txt', 'does-not-exist.txt', '--url', baseUrl, '--json'],
        {
          stdout: partialOut,
          stderr: partialErr,
          stdin: createInputStream(),
          env: {},
        },
      );
      assert.equal(partialCode, 1);
      const partialJson = JSON.parse(partialOut.getText());
      assert.equal(partialJson.success, false);
      assert.deepEqual(partialJson.deleted, ['partial.txt']);
      assert.equal(partialJson.errors.length, 1);
      assert.equal(partialJson.errors[0].filename, 'does-not-exist.txt');

      // 4. rm --all --yes deletes remaining files
      const allOut = createCaptureStream();
      const allErr = createCaptureStream();
      const allCode = await runCli(
        ['rm', '--all', '--yes', '--url', baseUrl, '--json'],
        {
          stdout: allOut,
          stderr: allErr,
          stdin: createInputStream(),
          env: {},
        },
      );
      assert.equal(allCode, 0, allErr.getText());
      const allJson = JSON.parse(allOut.getText());
      assert.equal(allJson.success, true);
      assert.ok(allJson.deleted.includes('keep-for-all.txt'));
      assert.equal(
        fs.existsSync(path.join(UPLOADS_DIR, 'keep-for-all.txt')),
        false,
      );
    });
  });

  it('prints Share ID in send --qr and supports links ls, inspect, revoke, and revoke --all', async () => {
    await withLiveServer(async ({ baseUrl }) => {
      clearShareLinks();
      const srcDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'src-'));
      const file1 = path.join(srcDir, 'deck.txt');
      const file2 = path.join(srcDir, 'notes.txt');
      fs.writeFileSync(file1, 'presentation');
      fs.writeFileSync(file2, 'notes');

      // 1. send --qr prints Share ID in human output
      const sendOut = createCaptureStream();
      const sendErr = createCaptureStream();
      const sendCode = await runCli(
        ['send', '--qr', '--no-progress', '--url', baseUrl, file1],
        {
          stdout: sendOut,
          stderr: sendErr,
          stdin: createInputStream(),
          qrModule: null,
          env: {},
        },
      );
      assert.equal(sendCode, 0, sendErr.getText());
      const sendText = sendOut.getText();
      assert.match(sendText, /Share link:\s+http/);
      const idMatch = sendText.match(/Share ID:\s+(\S+)/);
      assert.ok(idMatch, `Expected Share ID in send --qr output:\n${sendText}`);
      const firstLinkId = idMatch[1];

      // 2. links ls human table and --json
      const lsOut = createCaptureStream();
      const lsErr = createCaptureStream();
      const lsCode = await runCli(['links', 'ls', '--url', baseUrl], {
        stdout: lsOut,
        stderr: lsErr,
        stdin: createInputStream(),
        env: {},
      });
      assert.equal(lsCode, 0, lsErr.getText());
      const lsText = lsOut.getText();
      assert.match(lsText, /ID\s+MODE\s+PATH\s+EXPIRES\s+DOWNLOADS/);
      assert.ok(lsText.includes(firstLinkId));
      assert.ok(lsText.includes('deck.txt'));

      const lsJsonOut = createCaptureStream();
      const lsJsonCode = await runCli(
        ['links', 'ls', '--json', '--url', baseUrl],
        {
          stdout: lsJsonOut,
          stderr: createCaptureStream(),
          stdin: createInputStream(),
          env: {},
        },
      );
      assert.equal(lsJsonCode, 0);
      const lsJson = JSON.parse(lsJsonOut.getText());
      assert.equal(lsJson.links.length, 1);
      assert.equal(lsJson.links[0].id, firstLinkId);

      // 3. links inspect <id>
      const inspectOut = createCaptureStream();
      const inspectCode = await runCli(
        ['links', 'inspect', firstLinkId, '--json', '--url', baseUrl],
        {
          stdout: inspectOut,
          stderr: createCaptureStream(),
          stdin: createInputStream(),
          env: {},
        },
      );
      assert.equal(inspectCode, 0);
      const inspectJson = JSON.parse(inspectOut.getText());
      assert.equal(inspectJson.id, firstLinkId);
      assert.equal(inspectJson.mode, 'send');

      // 4. links revoke <id> invalidates link so subsequent fetches return 410 or 404
      const revokeOut = createCaptureStream();
      const revokeErr = createCaptureStream();
      const revokeCode = await runCli(
        ['links', 'revoke', firstLinkId, '--url', baseUrl],
        {
          stdout: revokeOut,
          stderr: revokeErr,
          stdin: createInputStream(),
          env: {},
        },
      );
      assert.equal(revokeCode, 0, revokeErr.getText());
      assert.match(
        revokeOut.getText(),
        new RegExp(`Revoked share link ${firstLinkId}`),
      );

      const afterRevokeRes = await fetch(
        `${baseUrl}/api/share-links/${encodeURIComponent(firstLinkId)}`,
      );
      assert.ok(
        afterRevokeRes.status === 410 || afterRevokeRes.status === 404,
        `Expected 410 or 404 after revoke, got ${afterRevokeRes.status}`,
      );

      // 5. Create another link and revoke all via links revoke --all --yes
      const send2Out = createCaptureStream();
      const send2Code = await runCli(
        ['send', '--qr', '--no-progress', '--json', '--url', baseUrl, file2],
        {
          stdout: send2Out,
          stderr: createCaptureStream(),
          stdin: createInputStream(),
          qrModule: null,
          env: {},
        },
      );
      assert.equal(send2Code, 0);
      const send2Json = JSON.parse(send2Out.getText());
      const secondLinkId = send2Json.shareLink.id;

      const revokeAllOut = createCaptureStream();
      const revokeAllCode = await runCli(
        ['links', 'revoke', '--all', '--yes', '--json', '--url', baseUrl],
        {
          stdout: revokeAllOut,
          stderr: createCaptureStream(),
          stdin: createInputStream(),
          env: {},
        },
      );
      assert.equal(revokeAllCode, 0);
      const revokeAllJson = JSON.parse(revokeAllOut.getText());
      assert.equal(revokeAllJson.success, true);
      assert.deepEqual(revokeAllJson.revoked, [secondLinkId]);
    });
  });

  it('supports clipboard --delete, --clear (preserving pinned), --clear --include-pinned, and saved host profiles', async () => {
    await withLiveServer(async ({ baseUrl }) => {
      const hostsConfigPath = path.join(TEST_ROOT_DIR, 'hosts.json');
      upsertHostProfile(
        {
          alias: 'local-test',
          baseUrl,
        },
        { configPath: hostsConfigPath },
      );

      // Push 3 clipboard entries
      const pushEntry = async (text) => {
        const out = createCaptureStream();
        const code = await runCli(
          ['clipboard', text, '--host-alias', 'local-test', '--json'],
          {
            stdout: out,
            stderr: createCaptureStream(),
            stdin: createInputStream(),
            hostsConfigPath,
            env: {},
          },
        );
        assert.equal(code, 0);
        return JSON.parse(out.getText());
      };

      const item1 = await pushEntry('ephemeral-secret');
      const item2 = await pushEntry('pinned-note');
      const item3 = await pushEntry('delete-me-individually');

      const id1 = item1.item ? item1.item.id : item1.id;
      const id2 = item2.item ? item2.item.id : item2.id;
      const id3 = item3.item ? item3.item.id : item3.id;
      assert.ok(id1 && id2 && id3);

      // Pin item2 via server API
      const pinRes = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(id2)}/pin`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pinned: true }),
        },
      );
      assert.equal(pinRes.status, 200);

      // 1. Delete item3 individually via CLI using saved host profile
      const delOut = createCaptureStream();
      const delErr = createCaptureStream();
      const delCode = await runCli(
        ['clipboard', '--delete', id3, '--host-alias', 'local-test', '--json'],
        {
          stdout: delOut,
          stderr: delErr,
          stdin: createInputStream(),
          hostsConfigPath,
          appDataDir: stateStore.appDataDir,
          env: {},
        },
      );
      assert.equal(delCode, 0, delErr.getText());
      const delJson = JSON.parse(delOut.getText());
      assert.equal(delJson.success, true);
      assert.equal(delJson.id, id3);

      // 2. Clear unpinned entries (preserves pinned item2)
      const clearOut = createCaptureStream();
      const clearErr = createCaptureStream();
      const clearCode = await runCli(
        ['clipboard', '--clear', '--yes', '--host-alias', 'local-test'],
        {
          stdout: clearOut,
          stderr: clearErr,
          stdin: createInputStream(),
          hostsConfigPath,
          appDataDir: stateStore.appDataDir,
          env: {},
        },
      );
      assert.equal(clearCode, 0, clearErr.getText());
      assert.match(clearOut.getText(), /pinned items preserved/i);

      const histAfterClear = await (
        await fetch(`${baseUrl}/api/clipboard`)
      ).json();
      assert.equal(histAfterClear.items.length, 1);
      assert.equal(histAfterClear.items[0].id, id2);

      // 3. Clear including pinned entries
      const clearAllOut = createCaptureStream();
      const clearAllErr = createCaptureStream();
      const clearAllCode = await runCli(
        [
          'clipboard',
          '--clear',
          '--include-pinned',
          '--yes',
          '--json',
          '--host-alias',
          'local-test',
        ],
        {
          stdout: clearAllOut,
          stderr: clearAllErr,
          stdin: createInputStream(),
          hostsConfigPath,
          appDataDir: stateStore.appDataDir,
          env: {},
        },
      );
      assert.equal(clearAllCode, 0, clearAllErr.getText());
      const clearAllJson = JSON.parse(clearAllOut.getText());
      assert.equal(clearAllJson.success, true);
      assert.equal(clearAllJson.includePinned, true);
      assert.equal(clearAllJson.preservedPinned, false);

      const histAfterAll = await (
        await fetch(`${baseUrl}/api/clipboard`)
      ).json();
      assert.equal(histAfterAll.items.length, 0);
    });
  });
});
