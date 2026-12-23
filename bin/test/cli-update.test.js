'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('../lib/args');
const { runCli } = require('../airbridge');
const {
  writeHostRuntimeToken,
} = require('../../server/security/hostRuntimeToken');

function makeBufferStream() {
  let buf = '';
  return {
    write(chunk) {
      buf += String(chunk);
    },
    toString() {
      return buf;
    },
  };
}

function listen(srv) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
  });
}

function closeServer(srv) {
  return new Promise((resolve) => {
    if (!srv || !srv.listening) return resolve();
    srv.close(() => resolve());
    if (typeof srv.closeAllConnections === 'function') {
      srv.closeAllConnections();
    }
  });
}

describe('CLI update command', () => {
  it('parses update --check, --apply, and --json flags and rejects --check + --apply', () => {
    const checkArgs = parseArgs(['update', '--check', '--json']);
    assert.equal(checkArgs.command, 'update');
    assert.equal(checkArgs.check, true);
    assert.equal(checkArgs.apply, false);
    assert.equal(checkArgs.json, true);

    const applyArgs = parseArgs(['update', '--apply']);
    assert.equal(applyArgs.command, 'update');
    assert.equal(applyArgs.apply, true);
    assert.equal(applyArgs.check, false);

    assert.throws(
      () => parseArgs(['update', '--check', '--apply']),
      /Cannot combine --check with --apply/,
    );
  });

  it('runs airbridge update --check --json offline in check-only mode and prints valid JSON', async () => {
    const stdout = makeBufferStream();
    const stderr = makeBufferStream();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-cli-update-'));

    try {
      const code = await runCli(
        ['update', '--check', '--json', '--port', '59991'],
        {
          stdout,
          stderr,
          appDataDir: tmpDir,
          isStandalone: false,
          fetchImpl: async (url) => {
            assert.ok(url.includes('/releases/latest'));
            return new Response(
              JSON.stringify({
                tag_name: 'v9.9.0',
                html_url:
                  'https://github.com/ursishant/airbridge/releases/tag/v9.9.0',
                body: '- New release notes',
                assets: [],
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            );
          },
        },
      );

      assert.equal(code, 0, stderr.toString());
      const parsed = JSON.parse(stdout.toString());
      assert.equal(typeof parsed.currentVersion, 'string');
      assert.equal(parsed.latestVersion, '9.9.0');
      assert.equal(parsed.status, 'available');
      assert.equal(parsed.mode, 'check_only');
      assert.equal(
        parsed.releaseUrl,
        'https://github.com/ursishant/airbridge/releases/tag/v9.9.0',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('calls POST /api/update/apply on a running local host server with runtime token', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-cli-apply-'));
    const token = 'a'.repeat(64);
    let receivedApplyToken = null;

    const server = http.createServer((req, res) => {
      if (req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            hostname: 'test-host',
            primaryIp: '127.0.0.1',
            allIps: [],
            platform: process.platform,
            officeSecurity: { enabled: false },
            roomSettings: { roomName: 'Test' },
          }),
        );
        return;
      }
      if (req.url === '/api/update/apply' && req.method === 'POST') {
        receivedApplyToken = req.headers['x-airbridge-host-token'] || null;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            restarting: true,
            currentVersion: '1.1.0',
            targetVersion: '1.2.0',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const port = await listen(server);
    writeHostRuntimeToken({
      appDataDir: tmpDir,
      port,
      token,
      pid: process.pid,
    });

    const stdout = makeBufferStream();
    const stderr = makeBufferStream();

    try {
      const code = await runCli(
        ['update', '--apply', '--json', '--port', String(port)],
        {
          stdout,
          stderr,
          appDataDir: tmpDir,
          waitForRestart: false,
        },
      );
      assert.equal(code, 0, stderr.toString());
      assert.equal(receivedApplyToken, token);
      const parsed = JSON.parse(stdout.toString());
      assert.equal(parsed.applied, true);
      assert.equal(parsed.targetVersion, '1.2.0');
    } finally {
      await closeServer(server);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
