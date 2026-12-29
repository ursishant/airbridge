'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Readable, Writable } = require('node:stream');

const { CLI_SPEC, parseArgs, getHelpText } = require('../lib/args');
const {
  fetchClipboardHistory,
  fetchClipboardImage,
  readLocalOsClipboard,
  writeLocalOsClipboardText,
  writeLocalOsClipboardImage,
} = require('../lib/clipboard');
const { runCli } = require('../airbridge');

function createCaptureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

function createJsonResponse(status, body, headers = {}) {
  const headerMap = new Map(
    Object.entries({
      'content-type': 'application/json',
      ...headers,
    }).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => headerMap.get(String(name).toLowerCase()) || null,
    },
    async json() {
      return body;
    },
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

function createBinaryResponse(status, buffer, headers = {}) {
  const headerMap = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => headerMap.get(String(name).toLowerCase()) || null,
    },
    async arrayBuffer() {
      return buffer.buffer.slice(
        buffer.byteOffset,
        buffer.byteOffset + buffer.byteLength,
      );
    },
    async text() {
      return buffer.toString('utf8');
    },
  };
}

function createReadyOsClipboardStub(overrides = {}) {
  return {
    probeOsClipboardCapabilities: () => ({
      platform: 'darwin',
      displayServer: 'native',
      status: 'ready',
      canRead: true,
      canWrite: true,
      canReadImage: true,
      canWriteImage: true,
      canWatch: true,
      readTool: '',
      writeTool: '',
      hint: '',
    }),
    readOsClipboard: async () => 'native clipboard text',
    writeOsClipboard: async () => true,
    writeOsClipboardImage: async () => true,
    ...overrides,
  };
}

describe('CLI clipboard argument parsing', () => {
  it('documents --copy in CLI_SPEC and getHelpText', () => {
    const copyOption = CLI_SPEC.options.find((opt) =>
      opt.flags.includes('--copy'),
    );
    assert.ok(copyOption, 'Expected --copy in CLI_SPEC.options');
    assert.equal(copyOption.valueType, 'boolean');

    const help = getHelpText();
    assert.match(help, /--copy\b/);
    assert.match(help, /airbridge clipboard --get \[--copy\]/);
    assert.match(help, /airbridge paste \[--copy\]/);
  });

  it('parses bare clipboard as push mode and allows --copy in read mode', () => {
    const bare = parseArgs(['clipboard'], {});
    assert.equal(bare.command, 'clipboard');
    assert.equal(bare.get, false);
    assert.equal(bare.copy, false);
    assert.equal(bare.text, null);
    assert.equal(bare.readStdin, false);

    const pasteCopy = parseArgs(['paste', '--copy'], {});
    assert.equal(pasteCopy.command, 'clipboard');
    assert.equal(pasteCopy.get, true);
    assert.equal(pasteCopy.copy, true);

    const getCopy = parseArgs(['clipboard', '--get', '--copy'], {});
    assert.equal(getCopy.command, 'clipboard');
    assert.equal(getCopy.get, true);
    assert.equal(getCopy.copy, true);

    const bareGetCopy = parseArgs(['--get', '--copy'], {});
    assert.equal(bareGetCopy.command, 'clipboard');
    assert.equal(bareGetCopy.get, true);
    assert.equal(bareGetCopy.copy, true);
  });

  it('rejects --copy outside clipboard read mode', () => {
    assert.throws(
      () => parseArgs(['clipboard', '--copy'], {}),
      /--copy is only supported with clipboard read mode/,
    );
    assert.throws(
      () => parseArgs(['clipboard', 'hello', '--copy'], {}),
      /--copy is only supported with clipboard read mode/,
    );
    assert.throws(
      () => parseArgs(['send', 'file.txt', '--copy'], {}),
      /--copy is only supported with clipboard read mode/,
    );
    assert.throws(
      () => parseArgs(['--copy'], {}),
      /--copy is only supported with clipboard read mode/,
    );
  });
});

describe('CLI clipboard library helpers', () => {
  it('returns latestItem alongside latest text in fetchClipboardHistory', async () => {
    const imageItem = {
      id: 'img_1',
      imageId: 'img_1',
      kind: 'image',
      filename: 'shot.png',
      mimeType: 'image/png',
      size: 128,
      imageUrl: '/api/clipboard/image/img_1',
      from: 'Phone',
      timestamp: 300,
    };
    const textItem = {
      id: 'txt_1',
      kind: 'text',
      text: 'hello text',
      from: 'Mac',
      timestamp: 200,
    };

    const result = await fetchClipboardHistory({
      baseUrl: 'http://127.0.0.1:5050',
      pin: '1234',
      fetchImpl: async () =>
        createJsonResponse(200, { items: [imageItem, textItem] }),
    });

    assert.deepEqual(result.latestItem, imageItem);
    assert.deepEqual(result.latest, textItem);
    assert.equal(result.items.length, 2);
  });

  it('downloads clipboard image bytes with PIN header via fetchClipboardImage', async () => {
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    let seenUrl = '';
    let seenHeaders = null;

    const result = await fetchClipboardImage({
      baseUrl: 'http://127.0.0.1:5050',
      imageId: 'img_abc',
      pin: '4321',
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenHeaders = init.headers;
        return createBinaryResponse(200, pngBytes, {
          'content-type': 'image/png',
        });
      },
    });

    assert.equal(seenUrl, 'http://127.0.0.1:5050/api/clipboard/image/img_abc');
    assert.equal(seenHeaders['X-AirBridge-Pin'], '4321');
    assert.equal(result.mimeType, 'image/png');
    assert.equal(result.size, pngBytes.length);
    assert.deepEqual(result.buffer, pngBytes);
  });

  it('surfaces missing Linux clipboard tool hints when reading or writing OS clipboard', async () => {
    const missingToolsStub = {
      probeOsClipboardCapabilities: () => ({
        platform: 'linux',
        displayServer: 'x11',
        status: 'unavailable',
        canRead: false,
        canWrite: false,
        canReadImage: false,
        canWriteImage: false,
        hint: 'Install xclip to enable X11 host clipboard sync (e.g. sudo apt install xclip).',
      }),
      readOsClipboard: async () => '',
      writeOsClipboard: async () => false,
      writeOsClipboardImage: async () => false,
    };

    await assert.rejects(
      () =>
        readLocalOsClipboard({
          platform: 'linux',
          env: { DISPLAY: ':0' },
          osClipboard: missingToolsStub,
        }),
      /Install xclip.*Pass -t "<text>"/,
    );

    await assert.rejects(
      () =>
        writeLocalOsClipboardText('hello', {
          platform: 'linux',
          env: { DISPLAY: ':0' },
          osClipboard: missingToolsStub,
        }),
      /Install xclip/,
    );
  });

  it('surfaces xsel partial image limitation hint when copying an image on Linux', async () => {
    const xselStub = {
      probeOsClipboardCapabilities: () => ({
        platform: 'linux',
        displayServer: 'x11',
        status: 'partial',
        canRead: true,
        canWrite: true,
        canReadImage: false,
        canWriteImage: false,
        hint: 'xsel only supports text clipboard sync. Install xclip to enable image clipboard sync (e.g. sudo apt install xclip).',
      }),
      writeOsClipboardImage: async () => false,
    };

    await assert.rejects(
      () =>
        writeLocalOsClipboardImage(Buffer.from([1, 2, 3, 4]), 'image/png', {
          platform: 'linux',
          env: { DISPLAY: ':0' },
          osClipboard: xselStub,
        }),
      /xsel only supports text clipboard sync.*Install xclip/,
    );
  });

  it('cleans up temporary image files after writeLocalOsClipboardImage succeeds or fails', async () => {
    const validPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const validJpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    ]);
    let seenPath = '';
    const okStub = createReadyOsClipboardStub({
      writeOsClipboardImage: async (filePath, mimeType) => {
        seenPath = filePath;
        assert.equal(mimeType, 'image/png');
        assert.equal(fs.existsSync(filePath), true);
        return true;
      },
    });

    await writeLocalOsClipboardImage(validPng, 'image/png', {
      osClipboard: okStub,
    });
    assert.ok(seenPath, 'Expected temp file path to be passed to writer');
    assert.equal(fs.existsSync(seenPath), false);

    let failedPath = '';
    const failStub = createReadyOsClipboardStub({
      writeOsClipboardImage: async (filePath, mimeType) => {
        failedPath = filePath;
        assert.equal(mimeType, 'image/jpeg');
        assert.equal(fs.existsSync(filePath), true);
        return false;
      },
    });

    await assert.rejects(
      () =>
        writeLocalOsClipboardImage(validJpeg, 'image/jpeg', {
          osClipboard: failStub,
        }),
      /Failed to write image to the local OS clipboard/,
    );
    assert.ok(failedPath);
    assert.equal(fs.existsSync(failedPath), false);
  });

  it('rejects non-image payloads before writing a temporary file', async () => {
    let writeCalls = 0;
    const stub = createReadyOsClipboardStub({
      writeOsClipboardImage: async () => {
        writeCalls += 1;
        return true;
      },
    });

    await assert.rejects(
      () =>
        writeLocalOsClipboardImage(
          Buffer.from('not a real image payload'),
          'image/png',
          { osClipboard: stub },
        ),
      /not a supported image format/i,
    );
    assert.equal(writeCalls, 0);
  });
});

describe('CLI clipboard runCli native OS sync flows', () => {
  it('pushes local OS clipboard text on bare `airbridge clipboard`', async () => {
    let postedBody = null;
    let readCalled = 0;

    const osClipboard = createReadyOsClipboardStub({
      readOsClipboard: async (opts) => {
        readCalled += 1;
        assert.equal(opts.excludePasswords, true);
        return 'copied from os clipboard';
      },
    });

    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const code = await runCli(
      ['clipboard', '--url', 'http://127.0.0.1:5050', '--no-autostart'],
      {
        stdout,
        stderr,
        osClipboard,
        probeImpl: async () => ({ status: 'ready', info: {} }),
        fetchImpl: async (url, init) => {
          assert.equal(url, 'http://127.0.0.1:5050/api/clipboard');
          assert.equal(init.method, 'POST');
          postedBody = JSON.parse(init.body);
          return createJsonResponse(201, {
            success: true,
            item: { id: 'c1', kind: 'text', text: postedBody.text },
          });
        },
      },
    );

    assert.equal(code, 0, stderr.getText());
    assert.equal(readCalled, 1);
    assert.equal(postedBody.text, 'copied from os clipboard');
    assert.match(stdout.getText(), /Clipboard synced/);
  });

  it('preserves explicit -t and stdin input without reading OS clipboard', async () => {
    let osReadCalls = 0;
    const osClipboard = createReadyOsClipboardStub({
      readOsClipboard: async () => {
        osReadCalls += 1;
        return 'should not be used';
      },
    });

    const seenTexts = [];
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      seenTexts.push(body.text);
      return createJsonResponse(201, {
        success: true,
        item: { id: 'c2', kind: 'text', text: body.text },
      });
    };

    const flagCode = await runCli(
      [
        'clipboard',
        '-t',
        'explicit flag text',
        '--url',
        'http://127.0.0.1:5050',
        '--no-autostart',
      ],
      {
        stdout: createCaptureStream(),
        stderr: createCaptureStream(),
        osClipboard,
        probeImpl: async () => ({ status: 'ready', info: {} }),
        fetchImpl,
      },
    );
    assert.equal(flagCode, 0);

    const stdinCode = await runCli(
      [
        'clipboard',
        '-t',
        '-',
        '--url',
        'http://127.0.0.1:5050',
        '--no-autostart',
      ],
      {
        stdout: createCaptureStream(),
        stderr: createCaptureStream(),
        stdin: Readable.from([Buffer.from('stdin piped text')]),
        osClipboard,
        probeImpl: async () => ({ status: 'ready', info: {} }),
        fetchImpl,
      },
    );
    assert.equal(stdinCode, 0);

    assert.equal(osReadCalls, 0);
    assert.deepEqual(seenTexts, ['explicit flag text', 'stdin piped text']);
  });

  it('fails before probing server when OS clipboard is empty or concealed', async () => {
    let probeCalls = 0;
    const osClipboard = createReadyOsClipboardStub({
      readOsClipboard: async () => '',
    });

    const stderr = createCaptureStream();
    const code = await runCli(
      ['clipboard', '--url', 'http://127.0.0.1:5050', '--no-autostart'],
      {
        stdout: createCaptureStream(),
        stderr,
        osClipboard,
        probeImpl: async () => {
          probeCalls += 1;
          return { status: 'ready', info: {} };
        },
      },
    );

    assert.equal(code, 1);
    assert.equal(probeCalls, 0);
    assert.match(stderr.getText(), /empty.*concealed\/excluded/i);
  });

  it('copies fetched text to OS clipboard on `airbridge paste --copy` and `clipboard --get --copy`', async () => {
    const writtenTexts = [];
    const osClipboard = createReadyOsClipboardStub({
      writeOsClipboard: async (text) => {
        writtenTexts.push(text);
        return true;
      },
    });

    const fetchImpl = async () =>
      createJsonResponse(200, {
        items: [{ id: 't1', kind: 'text', text: 'synced from phone' }],
      });

    for (const args of [
      ['paste', '--copy', '--url', 'http://127.0.0.1:5050', '--no-autostart'],
      [
        'clipboard',
        '--get',
        '--copy',
        '--url',
        'http://127.0.0.1:5050',
        '--no-autostart',
      ],
    ]) {
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const code = await runCli(args, {
        stdout,
        stderr,
        osClipboard,
        probeImpl: async () => ({ status: 'ready', info: {} }),
        fetchImpl,
      });
      assert.equal(code, 0, stderr.getText());
      assert.equal(stdout.getText(), 'synced from phone');
    }

    assert.deepEqual(writtenTexts, ['synced from phone', 'synced from phone']);
  });

  it('surfaces clipboard image metadata in default and --json output and copies images with --copy', async () => {
    const imageItem = {
      id: 'img_99',
      imageId: 'img_99',
      kind: 'image',
      text: '',
      filename: 'capture.png',
      mimeType: 'image/png',
      size: 8,
      imageUrl: '/api/clipboard/image/img_99',
      from: 'Phone',
      timestamp: 500,
    };
    const olderTextItem = {
      id: 'txt_98',
      kind: 'text',
      text: 'older text entry',
      from: 'Mac',
      timestamp: 400,
    };
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);

    const fetchImpl = async (url) => {
      if (url === 'http://127.0.0.1:5050/api/clipboard') {
        return createJsonResponse(200, {
          items: [imageItem, olderTextItem],
        });
      }
      if (url === 'http://127.0.0.1:5050/api/clipboard/image/img_99') {
        return createBinaryResponse(200, pngBytes, {
          'content-type': 'image/png',
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    // Default `paste` surfaces image metadata instead of silently skipping it
    const defaultOut = createCaptureStream();
    const defaultCode = await runCli(
      ['paste', '--url', 'http://127.0.0.1:5050', '--no-autostart'],
      {
        stdout: defaultOut,
        stderr: createCaptureStream(),
        probeImpl: async () => ({ status: 'ready', info: {} }),
        fetchImpl,
      },
    );
    assert.equal(defaultCode, 0);
    assert.match(defaultOut.getText(), /Clipboard image: capture\.png/);
    assert.match(defaultOut.getText(), /image\/png, 8 B/);
    assert.match(defaultOut.getText(), /--copy/);

    // `--json` includes `latestItem` and image entries alongside `latest`
    const jsonOut = createCaptureStream();
    const jsonCode = await runCli(
      ['paste', '--json', '--url', 'http://127.0.0.1:5050', '--no-autostart'],
      {
        stdout: jsonOut,
        stderr: createCaptureStream(),
        probeImpl: async () => ({ status: 'ready', info: {} }),
        fetchImpl,
      },
    );
    assert.equal(jsonCode, 0);
    const parsedJson = JSON.parse(jsonOut.getText());
    assert.equal(parsedJson.latestItem.id, 'img_99');
    assert.equal(parsedJson.latestItem.kind, 'image');
    assert.equal(parsedJson.latest.text, 'older text entry');
    assert.equal(parsedJson.items.length, 2);

    // `paste --copy` downloads image to a temp file, writes to OS clipboard, and removes temp file
    let copiedTempPath = '';
    let copiedBytes = null;
    const osClipboard = createReadyOsClipboardStub({
      writeOsClipboardImage: async (filePath, mimeType) => {
        copiedTempPath = filePath;
        copiedBytes = fs.readFileSync(filePath);
        assert.equal(mimeType, 'image/png');
        return true;
      },
    });

    const copyOut = createCaptureStream();
    const copyErr = createCaptureStream();
    const copyCode = await runCli(
      ['paste', '--copy', '--url', 'http://127.0.0.1:5050', '--no-autostart'],
      {
        stdout: copyOut,
        stderr: copyErr,
        osClipboard,
        probeImpl: async () => ({ status: 'ready', info: {} }),
        fetchImpl,
      },
    );
    assert.equal(copyCode, 0, copyErr.getText());
    assert.match(
      copyOut.getText(),
      /Copied clipboard image to local OS clipboard: capture\.png/,
    );
    assert.deepEqual(copiedBytes, pngBytes);
    assert.ok(copiedTempPath);
    assert.equal(fs.existsSync(copiedTempPath), false);
  });

  it('reports headless Linux clipboard unavailability with actionable hint', async () => {
    const headlessStub = {
      probeOsClipboardCapabilities: () => ({
        platform: 'linux',
        displayServer: 'none',
        status: 'unavailable',
        canRead: false,
        canWrite: false,
        canReadImage: false,
        canWriteImage: false,
        hint: '',
      }),
      readOsClipboard: async () => '',
      writeOsClipboard: async () => false,
      writeOsClipboardImage: async () => false,
    };

    const stderr = createCaptureStream();
    const code = await runCli(
      ['clipboard', '--url', 'http://127.0.0.1:5050', '--no-autostart'],
      {
        stdout: createCaptureStream(),
        stderr,
        env: {},
        platform: 'linux',
        osClipboard: headlessStub,
        probeImpl: async () => ({ status: 'ready', info: {} }),
      },
    );
    assert.equal(code, 1);
    assert.match(
      stderr.getText(),
      /WAYLAND_DISPLAY or DISPLAY.*Pass -t "<text>"/,
    );
  });
});
