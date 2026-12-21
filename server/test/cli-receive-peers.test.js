'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-cli-rx-test-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../../bin/lib/args');
const {
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  downloadRemoteTarget,
  listRemoteFiles,
} = require('../../bin/lib/receive');
const { fetchClipboardHistory } = require('../../bin/lib/clipboard');
const { fetchPeers, formatPeersTable } = require('../../bin/lib/peers');
const { runCli } = require('../../bin/airbridge');
const { server, stateStore } = require('../index');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

function createCaptureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.getBuffer = () => Buffer.concat(chunks);
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

describe('CLI receive, clipboard read, and peers argument parsing', () => {
  it('parses ls, get/pull, peers/devices, and new download flags', () => {
    const lsParsed = parseArgs(['ls', '--json', '--url', 'http://192.168.1.50:5050', '--pin', '4321'], {});
    assert.equal(lsParsed.command, 'ls');
    assert.equal(lsParsed.json, true);
    assert.equal(lsParsed.baseUrl, 'http://192.168.1.50:5050');
    assert.equal(lsParsed.pin, '4321');

    const getParsed = parseArgs(['get', 'notes.txt', '-o', './downloads', '--overwrite'], {});
    assert.equal(getParsed.command, 'get');
    assert.deepEqual(getParsed.paths, ['notes.txt']);
    assert.equal(getParsed.outDir, './downloads');
    assert.equal(getParsed.overwrite, true);
    assert.equal(getParsed.stdout, false);

    const pullZip = parseArgs(['pull', 'project', '--out=./out', '--zip'], {});
    assert.equal(pullZip.command, 'get');
    assert.deepEqual(pullZip.paths, ['project']);
    assert.equal(pullZip.outDir, './out');
    assert.equal(pullZip.zip, true);

    const stdoutDash = parseArgs(['get', 'notes.txt', '-o', '-'], {});
    assert.equal(stdoutDash.command, 'get');
    assert.equal(stdoutDash.stdout, true);
    assert.equal(stdoutDash.outDir, null);

    const stdoutFlag = parseArgs(['get', 'notes.txt', '--stdout'], {});
    assert.equal(stdoutFlag.command, 'get');
    assert.equal(stdoutFlag.stdout, true);

    const allFlag = parseArgs(['get', '--all', '--zip', '--out', './vault'], {});
    assert.equal(allFlag.command, 'get');
    assert.equal(allFlag.all, true);
    assert.equal(allFlag.zip, true);
    assert.equal(allFlag.outDir, './vault');

    const peersParsed = parseArgs(['peers', '--json'], {});
    assert.equal(peersParsed.command, 'peers');
    assert.equal(peersParsed.json, true);

    const devicesAlias = parseArgs(['devices'], {});
    assert.equal(devicesAlias.command, 'peers');
  });

  it('parses clipboard read modes and preserves clipboard push backwards compatibility', () => {
    const clipGet = parseArgs(['clipboard', '--get'], {});
    assert.equal(clipGet.command, 'clipboard');
    assert.equal(clipGet.clipboardGet, true);
    assert.equal(clipGet.text, null);

    const bareClip = parseArgs(['clipboard'], {});
    assert.equal(bareClip.command, 'clipboard');
    assert.equal(bareClip.clipboardGet, true);

    const pasteAlias = parseArgs(['paste', '--all', '--json'], {});
    assert.equal(pasteAlias.command, 'clipboard');
    assert.equal(pasteAlias.clipboardGet, true);
    assert.equal(pasteAlias.all, true);
    assert.equal(pasteAlias.json, true);

    const pushInline = parseArgs(['clipboard', 'hello world'], {});
    assert.equal(pushInline.command, 'clipboard');
    assert.equal(pushInline.clipboardGet, false);
    assert.equal(pushInline.text, 'hello world');

    const pushDashT = parseArgs(['-t', 'hello'], {});
    assert.equal(pushDashT.command, 'clipboard');
    assert.equal(pushDashT.clipboardGet, false);
    assert.equal(pushDashT.text, 'hello');

    assert.throws(() => parseArgs(['clipboard', '--get', '-t', 'conflict'], {}), /Cannot combine --get/);
    assert.throws(() => parseArgs(['get', 'a.txt', '-o'], {}), /Missing value for -o/);
    assert.ok(getHelpText().includes('airbridge ls'));
    assert.ok(getHelpText().includes('airbridge get|pull'));
    assert.ok(getHelpText().includes('airbridge peers|devices'));
  });
});

describe('CLI path traversal guards', () => {
  it('blocks traversal, absolute paths, drive letters, and null bytes', () => {
    const badPaths = [
      '',
      '   ',
      '.',
      '..',
      '../secret.txt',
      'sub/../../secret.txt',
      '/etc/passwd',
      '\\Windows\\System32\\cmd.exe',
      'C:\\evil.txt',
      'D:evil.txt',
      'foo\0bar.txt',
    ];

    const outDir = path.join(TEST_ROOT_DIR, 'safe-out');
    for (const bad of badPaths) {
      assert.throws(() => normalizeSafeRelativePath(bad), /Unsafe path blocked/, `Expected rejection for "${bad}"`);
      assert.throws(() => resolveSafeOutputPath(outDir, bad), /Unsafe path blocked/, `Expected rejection for "${bad}"`);
    }

    const valid = resolveSafeOutputPath(outDir, 'project/sub/data.txt');
    assert.equal(valid.relativePath, 'project/sub/data.txt');
    assert.equal(valid.fullPath, path.resolve(outDir, 'project', 'sub', 'data.txt'));
  });

  it('rejects malicious relative paths returned by a server folder manifest without writing to disk', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'malicious-manifest-'));
    const mockFetch = async (url) => {
      if (url.endsWith('/api/files/evil')) {
        return new Response(JSON.stringify({ error: 'Not a file' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/folder-manifest/evil')) {
        return new Response(
          JSON.stringify({
            folderName: 'evil',
            totalBytes: 10,
            files: [
              { relativePath: '../../outside.txt', size: 10, url: '/api/files/evil/outside.txt' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    await assert.rejects(
      () =>
        downloadRemoteTarget({
          baseUrl: 'http://127.0.0.1:9999',
          targetPath: 'evil',
          outDir,
          fetchImpl: mockFetch,
        }),
      /Unsafe path blocked/
    );
    assert.equal(fs.existsSync(path.resolve(outDir, '..', 'outside.txt')), false);
  });
});

describe('GET /api/peers and end-to-end HTTP CLI receive, clipboard, and peers', () => {
  it('supports ls, get (file, folder, zip, all, stdout, overwrite), clipboard --get, peers, and Office Security', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    fs.mkdirSync(path.join(uploadsDir, 'docs', 'nested'), { recursive: true });
    const binaryPayload = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff, 0x41, 0x42, 0x43]);
    fs.writeFileSync(path.join(uploadsDir, 'notes.txt'), 'hello from airbridge vault');
    fs.writeFileSync(path.join(uploadsDir, 'raw.bin'), binaryPayload);
    fs.writeFileSync(path.join(uploadsDir, 'docs', 'readme.txt'), 'docs readme');
    fs.writeFileSync(path.join(uploadsDir, 'docs', 'nested', 'deep.txt'), 'deep nested content');

    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    const prevRoom = { ...state.roomSettings };
    let ws = null;
    try {
      // Connect a single WebSocket peer and enforce maxParticipants = 1
      state.roomSettings.maxParticipants = 1;
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws?name=Pixel9&simulatePeer=1`);
      const initMsg = await new Promise((resolve, reject) => {
        ws.once('error', reject);
        ws.on('message', (raw) => {
          try {
            const parsed = JSON.parse(raw.toString('utf8'));
            if (parsed.type === 'init') {
              resolve(parsed);
            }
          } catch (_) {}
        });
      });
      const assignedPeerId = initMsg.clientId;
      assert.ok(typeof assignedPeerId === 'string' && assignedPeerId.length > 0);

      // 1. GET /api/peers & `airbridge peers` (does not add CLI to connectedClients or exceed maxParticipants)
      const peersOut = createCaptureStream();
      const peersErr = createCaptureStream();
      const peersCode = await runCli(
        ['peers', '--port', String(port), '--json'],
        { stdout: peersOut, stderr: peersErr }
      );
      assert.equal(peersCode, 0, peersErr.getText());
      const peersJson = JSON.parse(peersOut.getText());
      assert.equal(peersJson.devices.length, 1);
      assert.equal(peersJson.devices[0].id, assignedPeerId);
      assert.equal(peersJson.devices[0].name, 'Pixel9');
      assert.equal(typeof peersJson.devices[0].os, 'string');
      assert.equal(typeof peersJson.devices[0].ip, 'string');
      assert.equal(typeof peersJson.devices[0].connectedAt, 'number');
      assert.ok('battery' in peersJson.devices[0]);

      const peersTableOut = createCaptureStream();
      const peersTableErr = createCaptureStream();
      const peersTableCode = await runCli(
        ['devices', '--port', String(port)],
        { stdout: peersTableOut, stderr: peersTableErr }
      );
      assert.equal(peersTableCode, 0, peersTableErr.getText());
      assert.ok(peersTableOut.getText().includes(assignedPeerId));
      assert.ok(peersTableOut.getText().includes('Pixel9'));
      assert.ok(formatPeersTable([]).includes('No connected peers'));

      // Verify /api/info connectedCount is still 1 (CLI was not added as a phantom peer)
      const infoRes = await fetch(`${baseUrl}/api/info`);
      const infoPayload = await infoRes.json();
      assert.equal(infoPayload.connectedCount, 1);

      // 2. `airbridge ls` (table and JSON)
      const lsOut = createCaptureStream();
      const lsErr = createCaptureStream();
      const lsCode = await runCli(['ls', '--port', String(port)], { stdout: lsOut, stderr: lsErr });
      assert.equal(lsCode, 0, lsErr.getText());
      assert.ok(lsOut.getText().includes('notes.txt'));
      assert.ok(lsOut.getText().includes('docs/'));

      const lsJsonOut = createCaptureStream();
      const lsJsonErr = createCaptureStream();
      const lsJsonCode = await runCli(['ls', '--port', String(port), '--json'], {
        stdout: lsJsonOut,
        stderr: lsJsonErr,
      });
      assert.equal(lsJsonCode, 0, lsJsonErr.getText());
      const lsJson = JSON.parse(lsJsonOut.getText());
      assert.ok(lsJson.files.some((f) => f.name === 'notes.txt' && !f.isDirectory));
      assert.ok(lsJson.files.some((f) => f.name === 'docs' && f.isDirectory));

      // 3. `airbridge get <file> --out <dir>` + overwrite refusal + --overwrite
      const downloadDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'dl-single-'));
      const getOut = createCaptureStream();
      const getErr = createCaptureStream();
      const getCode = await runCli(
        ['get', 'notes.txt', '--out', downloadDir, '--port', String(port)],
        { stdout: getOut, stderr: getErr }
      );
      assert.equal(getCode, 0, getErr.getText());
      assert.equal(fs.readFileSync(path.join(downloadDir, 'notes.txt'), 'utf8'), 'hello from airbridge vault');

      // Refuses to overwrite without --overwrite
      const dupOut = createCaptureStream();
      const dupErr = createCaptureStream();
      const dupCode = await runCli(
        ['get', 'notes.txt', '--out', downloadDir, '--port', String(port)],
        { stdout: dupOut, stderr: dupErr }
      );
      assert.equal(dupCode, 1);
      assert.ok(/already exists/i.test(dupErr.getText()));

      // Succeeds with --overwrite using `pull` alias
      fs.writeFileSync(path.join(downloadDir, 'notes.txt'), 'stale local content');
      const overwriteOut = createCaptureStream();
      const overwriteErr = createCaptureStream();
      const overwriteCode = await runCli(
        ['pull', 'notes.txt', '-o', downloadDir, '--overwrite', '--port', String(port)],
        { stdout: overwriteOut, stderr: overwriteErr }
      );
      assert.equal(overwriteCode, 0, overwriteErr.getText());
      assert.equal(fs.readFileSync(path.join(downloadDir, 'notes.txt'), 'utf8'), 'hello from airbridge vault');

      // 4. `airbridge get <file> --stdout` streams exact raw binary bytes with zero extra stdout noise
      const stdoutCap = createCaptureStream();
      const stderrCap = createCaptureStream();
      const stdoutCode = await runCli(
        ['get', 'raw.bin', '--stdout', '--port', String(port)],
        { stdout: stdoutCap, stderr: stderrCap }
      );
      assert.equal(stdoutCode, 0, stderrCap.getText());
      assert.deepEqual(stdoutCap.getBuffer(), binaryPayload);
      assert.equal(stderrCap.getText(), '');

      // Also verify `-o -` alias for stdout
      const dashOutCap = createCaptureStream();
      const dashErrCap = createCaptureStream();
      const dashCode = await runCli(
        ['get', 'notes.txt', '-o', '-', '--port', String(port)],
        { stdout: dashOutCap, stderr: dashErrCap }
      );
      assert.equal(dashCode, 0, dashErrCap.getText());
      assert.equal(dashOutCap.getText(), 'hello from airbridge vault');

      // 5. `airbridge get <folder> --out <dir>` via GET /api/folder-manifest/*
      const folderOutDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'dl-folder-'));
      const folderOut = createCaptureStream();
      const folderErr = createCaptureStream();
      const folderCode = await runCli(
        ['get', 'docs', '--out', folderOutDir, '--port', String(port)],
        { stdout: folderOut, stderr: folderErr }
      );
      assert.equal(folderCode, 0, folderErr.getText());
      assert.equal(fs.readFileSync(path.join(folderOutDir, 'docs', 'readme.txt'), 'utf8'), 'docs readme');
      assert.equal(
        fs.readFileSync(path.join(folderOutDir, 'docs', 'nested', 'deep.txt'), 'utf8'),
        'deep nested content'
      );

      // 6. `airbridge get <folder> --zip --out <dir>` via GET /api/download-folder/*
      const zipOutDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'dl-zip-'));
      const zipOut = createCaptureStream();
      const zipErr = createCaptureStream();
      const zipCode = await runCli(
        ['get', 'docs', '--zip', '--out', zipOutDir, '--port', String(port)],
        { stdout: zipOut, stderr: zipErr }
      );
      assert.equal(zipCode, 0, zipErr.getText());
      const folderZipPath = path.join(zipOutDir, 'docs.zip');
      assert.equal(fs.existsSync(folderZipPath), true);
      const zipMagic = fs.readFileSync(folderZipPath).subarray(0, 4);
      assert.deepEqual(zipMagic, Buffer.from([0x50, 0x4b, 0x03, 0x04]));

      // 7. `airbridge get --all --out <dir>` (file-by-file) and `airbridge get --all --zip --out <dir>`
      const allDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'dl-all-'));
      const allFilesOut = createCaptureStream();
      const allFilesErr = createCaptureStream();
      const allFilesCode = await runCli(
        ['get', '--all', '--out', allDir, '--port', String(port)],
        { stdout: allFilesOut, stderr: allFilesErr }
      );
      assert.equal(allFilesCode, 0, allFilesErr.getText());
      assert.equal(fs.readFileSync(path.join(allDir, 'notes.txt'), 'utf8'), 'hello from airbridge vault');
      assert.equal(fs.readFileSync(path.join(allDir, 'docs', 'nested', 'deep.txt'), 'utf8'), 'deep nested content');

      const allZipOut = createCaptureStream();
      const allZipErr = createCaptureStream();
      const allZipCode = await runCli(
        ['get', '--all', '--zip', '--out', zipOutDir, '--port', String(port)],
        { stdout: allZipOut, stderr: allZipErr }
      );
      assert.equal(allZipCode, 0, allZipErr.getText());
      const allZipPath = path.join(zipOutDir, 'AirBridge_Files.zip');
      assert.equal(fs.existsSync(allZipPath), true);
      assert.deepEqual(fs.readFileSync(allZipPath).subarray(0, 4), Buffer.from([0x50, 0x4b, 0x03, 0x04]));

      // 8. `airbridge clipboard --get`, bare `clipboard`, `paste`, and `--json`
      await runCli(['-t', 'first clip', '--port', String(port)], {
        stdout: createCaptureStream(),
        stderr: createCaptureStream(),
      });
      await runCli(['-t', 'latest synced clip', '--port', String(port)], {
        stdout: createCaptureStream(),
        stderr: createCaptureStream(),
      });

      const clipGetOut = createCaptureStream();
      const clipGetErr = createCaptureStream();
      const clipGetCode = await runCli(
        ['clipboard', '--get', '--port', String(port)],
        { stdout: clipGetOut, stderr: clipGetErr }
      );
      assert.equal(clipGetCode, 0, clipGetErr.getText());
      assert.equal(clipGetOut.getText(), 'latest synced clip');
      assert.equal(clipGetErr.getText(), '');

      const bareClipOut = createCaptureStream();
      const bareClipCode = await runCli(
        ['clipboard', '--port', String(port)],
        { stdout: bareClipOut, stderr: createCaptureStream() }
      );
      assert.equal(bareClipCode, 0);
      assert.equal(bareClipOut.getText(), 'latest synced clip');

      const pasteOut = createCaptureStream();
      const pasteCode = await runCli(
        ['paste', '--port', String(port)],
        { stdout: pasteOut, stderr: createCaptureStream() }
      );
      assert.equal(pasteCode, 0);
      assert.equal(pasteOut.getText(), 'latest synced clip');

      const clipJsonOut = createCaptureStream();
      const clipJsonErr = createCaptureStream();
      const clipJsonCode = await runCli(
        ['clipboard', '--get', '--json', '--port', String(port)],
        { stdout: clipJsonOut, stderr: clipJsonErr }
      );
      assert.equal(clipJsonCode, 0, clipJsonErr.getText());
      const clipJson = JSON.parse(clipJsonOut.getText());
      assert.ok(Array.isArray(clipJson.items));
      assert.ok(clipJson.items.length >= 2);
      assert.equal(clipJson.items[0].text, 'latest synced clip');

      // 9. Office Security PIN enforcement & host approval messaging
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '4321';
      state.officeSecurity.requireApproval = false;

      const simHeaders = { 'x-airbridge-simulated-peer': '1' };

      // Unauthorized simulated peer gets HTTP 401 on GET /api/peers
      const unauthPeersRes = await fetch(`${baseUrl}/api/peers`, { headers: simHeaders });
      assert.equal(unauthPeersRes.status, 401);

      // Wrong PIN gets HTTP 401
      const wrongPinRes = await fetch(`${baseUrl}/api/peers`, {
        headers: { ...simHeaders, 'X-AirBridge-Pin': '9999' },
      });
      assert.equal(wrongPinRes.status, 401);

      // Valid PIN authorizes GET /api/peers, listRemoteFiles, and fetchClipboardHistory
      const authedPeers = await fetchPeers({ baseUrl, pin: '4321', headers: simHeaders });
      assert.ok(Array.isArray(authedPeers.devices));

      const authedFiles = await listRemoteFiles({ baseUrl, pin: '4321', headers: simHeaders });
      assert.ok(authedFiles.files.some((f) => f.name === 'notes.txt'));

      const authedClip = await fetchClipboardHistory({ baseUrl, pin: '4321', headers: simHeaders });
      assert.equal(authedClip.latest.text, 'latest synced clip');

      // CLI fails with clear PIN hint when PIN omitted on simulated remote peer
      const noPinOut = createCaptureStream();
      const noPinErr = createCaptureStream();
      const noPinCode = await runCli(
        ['peers', '--port', String(port)],
        { stdout: noPinOut, stderr: noPinErr, headers: simHeaders }
      );
      assert.equal(noPinCode, 1);
      assert.ok(/--pin/i.test(noPinErr.getText()));

      // Host approval (requireApproval) prints a clear browser-session approval message
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '4321';
      state.officeSecurity.requireApproval = true;

      const approvalOut = createCaptureStream();
      const approvalErr = createCaptureStream();
      const approvalCode = await runCli(
        ['ls', '--port', String(port), '--pin', '4321'],
        { stdout: approvalOut, stderr: approvalErr, headers: simHeaders }
      );
      assert.equal(approvalCode, 1);
      assert.ok(/host approval/i.test(approvalErr.getText()));
      assert.ok(/browser session/i.test(approvalErr.getText()));
    } finally {
      state.officeSecurity = prevSec;
      state.roomSettings = prevRoom;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
