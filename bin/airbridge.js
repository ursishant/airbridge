#!/usr/bin/env node
'use strict';

const path = require('node:path');
const pkg = require('../package.json');
const { parseArgs, getHelpText } = require('./lib/args');
const { ensureServerRunning, isLoopbackHost } = require('./lib/serverControl');
const { collectUploadItems, uploadItems } = require('./lib/upload');
const { readHostRuntimeToken, stageLocalPaths } = require('./lib/stage');
const { readStdinText, pushClipboardText, fetchClipboardHistory } = require('./lib/clipboard');
const { listRemoteFiles, downloadRemoteTarget } = require('./lib/receive');
const { fetchPeers, formatPeersTable } = require('./lib/peers');
const { sendDesktopNotification } = require('./lib/notify');
const {
  installContextMenu,
  uninstallContextMenu,
  getContextMenuStatus,
} = require('./lib/contextMenu');

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes || 0} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(1)} ${units[idx]}`;
}

function formatFilesTable(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return 'No shared files in vault.';
  }

  const rows = files.map((file) => {
    const isDir = Boolean(file && file.isDirectory);
    const name = file && file.name ? String(file.name) : '-';
    const displayName = isDir ? `${name}/` : name;
    const type = isDir ? 'dir' : 'file';
    const size = formatBytes(Number(file && file.size) || 0);
    const extra = isDir && Number.isFinite(file && file.fileCount)
      ? `${file.fileCount} item${file.fileCount === 1 ? '' : 's'}`
      : '';
    return { type, size, name: displayName, extra };
  });

  const typeWidth = Math.max(4, ...rows.map((r) => r.type.length));
  const sizeWidth = Math.max(4, ...rows.map((r) => r.size.length));

  return rows
    .map((r) => {
      const base = `${r.type.padEnd(typeWidth)}  ${r.size.padStart(sizeWidth)}  ${r.name}`;
      return r.extra ? `${base}  (${r.extra})` : base;
    })
    .join('\n');
}

async function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const stdin = io.stdin || process.stdin;
  const env = io.env || process.env;
  const cwd = io.cwd || process.cwd();
  const projectRoot = io.projectRoot || path.resolve(__dirname, '..');

  let parsed;
  try {
    parsed = parseArgs(argv, env);
  } catch (err) {
    stderr.write(`Error: ${err.message}\n`);
    stderr.write('Run "airbridge --help" for usage information.\n');
    return 1;
  }

  if (parsed.help || (!parsed.command && !parsed.version)) {
    stdout.write(`${getHelpText()}\n`);
    return 0;
  }

  if (parsed.version) {
    stdout.write(`airbridge v${pkg.version}\n`);
    return 0;
  }

  try {
    if (parsed.command === 'context-menu') {
      const action = parsed.contextMenuAction || 'status';
      if (action === 'on' || action === 'enable' || action === 'install') {
        const result = await installContextMenu({
          platform: parsed.platform || undefined,
          homeDir: io.homeDir || undefined,
          appDataDir: io.appDataDir || undefined,
          execFileImpl: io.execFileImpl || undefined,
        });
        if (parsed.json) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          stdout.write(`Installed ${result.label}:\n  ${result.path}\n`);
        }
        return 0;
      }
      if (action === 'off' || action === 'disable' || action === 'uninstall') {
        const result = await uninstallContextMenu({
          platform: parsed.platform || undefined,
          homeDir: io.homeDir || undefined,
          appDataDir: io.appDataDir || undefined,
          execFileImpl: io.execFileImpl || undefined,
        });
        if (parsed.json) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else if (result.removed) {
          stdout.write(`Removed context menu action:\n  ${result.path}\n`);
        } else {
          stdout.write(`No context menu action found at:\n  ${result.path}\n`);
        }
        return 0;
      }
      const status = await getContextMenuStatus({
        platform: parsed.platform || undefined,
        homeDir: io.homeDir || undefined,
        appDataDir: io.appDataDir || undefined,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      } else {
        stdout.write(
          `Context menu (${status.platform}): ${status.installed ? 'enabled' : 'disabled'}\n  ${status.path}\n`
        );
      }
      return 0;
    }

    if (parsed.command === 'install-context-menu') {
      const result = await installContextMenu({
        platform: parsed.platform || undefined,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        stdout.write(`Installed ${result.label}:\n  ${result.path}\n`);
      }
      return 0;
    }

    if (parsed.command === 'uninstall-context-menu') {
      const result = await uninstallContextMenu({
        platform: parsed.platform || undefined,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.removed) {
        stdout.write(`Removed context menu action:\n  ${result.path}\n`);
      } else {
        stdout.write(`No context menu action found at:\n  ${result.path}\n`);
      }
      return 0;
    }

    if (parsed.command === 'ls') {
      const serverState = await ensureServerRunning({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        autoStart: parsed.autoStart,
        projectRoot,
        env,
      });

      const { files } = await listRemoteFiles({
        baseUrl: parsed.baseUrl,
        pin: parsed.pin,
        fetchImpl: io.fetchImpl || undefined,
        headers: io.headers || undefined,
      });

      if (parsed.json) {
        stdout.write(`${JSON.stringify({ files, serverStarted: serverState.started }, null, 2)}\n`);
      } else {
        if (serverState.started) {
          stderr.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        stdout.write(`${formatFilesTable(files)}\n`);
      }
      return 0;
    }

    if (parsed.command === 'peers') {
      const serverState = await ensureServerRunning({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        autoStart: parsed.autoStart,
        projectRoot,
        env,
      });

      const { devices } = await fetchPeers({
        baseUrl: parsed.baseUrl,
        pin: parsed.pin,
        fetchImpl: io.fetchImpl || undefined,
        headers: io.headers || undefined,
      });

      if (parsed.json) {
        stdout.write(`${JSON.stringify({ devices, serverStarted: serverState.started }, null, 2)}\n`);
      } else {
        if (serverState.started) {
          stderr.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        stdout.write(`${formatPeersTable(devices)}\n`);
      }
      return 0;
    }

    if (parsed.command === 'get') {
      if (!parsed.all && (!Array.isArray(parsed.paths) || parsed.paths.length === 0)) {
        throw new Error('At least one file or folder path is required, or pass --all.');
      }
      if (parsed.stdout && parsed.paths.length > 1) {
        throw new Error('--stdout supports only a single file or archive target.');
      }
      if (parsed.stdout && parsed.json) {
        throw new Error('Cannot combine --stdout with --json.');
      }

      const serverState = await ensureServerRunning({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        autoStart: parsed.autoStart,
        projectRoot,
        env,
      });

      if (serverState.started && parsed.stdout) {
        stderr.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
      }

      const destDir = path.resolve(cwd, parsed.outDir || '.');
      const allDownloaded = [];
      let totalBytes = 0;

      if (parsed.all) {
        const result = await downloadRemoteTarget({
          baseUrl: parsed.baseUrl,
          all: true,
          outDir: destDir,
          toStdout: parsed.stdout,
          zip: parsed.zip,
          overwrite: parsed.overwrite,
          pin: parsed.pin,
          stdout,
          fetchImpl: io.fetchImpl || undefined,
          headers: io.headers || undefined,
        });
        allDownloaded.push(...result.files);
        totalBytes += result.totalBytes;
      } else {
        for (const targetPath of parsed.paths) {
          const result = await downloadRemoteTarget({
            baseUrl: parsed.baseUrl,
            targetPath,
            all: false,
            outDir: destDir,
            toStdout: parsed.stdout,
            zip: parsed.zip,
            overwrite: parsed.overwrite,
            pin: parsed.pin,
            stdout,
            fetchImpl: io.fetchImpl || undefined,
            headers: io.headers || undefined,
          });
          allDownloaded.push(...result.files);
          totalBytes += result.totalBytes;
        }
      }

      if (!parsed.stdout) {
        if (parsed.json) {
          stdout.write(`${JSON.stringify({
            success: true,
            outDir: destDir,
            files: allDownloaded,
            totalBytes,
            serverStarted: serverState.started,
          }, null, 2)}\n`);
        } else {
          if (serverState.started) {
            stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
          }
          if (allDownloaded.length === 0) {
            stdout.write('No files downloaded.\n');
          } else {
            stdout.write(`Downloaded ${allDownloaded.length} file(s) (${formatBytes(totalBytes)}) to ${destDir}:\n`);
            for (const file of allDownloaded) {
              stdout.write(`  - ${file.relativePath} (${formatBytes(file.size)})\n`);
            }
          }
        }
      }

      if (parsed.notify) {
        const msg = allDownloaded.length === 1
          ? `Downloaded ${allDownloaded[0].relativePath} (${formatBytes(totalBytes)})`
          : `Downloaded ${allDownloaded.length} files (${formatBytes(totalBytes)})`;
        await sendDesktopNotification('AirBridge', msg);
      }
      return 0;
    }

    if (parsed.command === 'clipboard') {
      if (parsed.clipboardGet) {
        const serverState = await ensureServerRunning({
          baseUrl: parsed.baseUrl,
          host: parsed.host,
          port: parsed.port,
          autoStart: parsed.autoStart,
          projectRoot,
          env,
        });

        if (serverState.started && !parsed.json) {
          stderr.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }

        const result = await fetchClipboardHistory({
          baseUrl: parsed.baseUrl,
          pin: parsed.pin,
          fetchImpl: io.fetchImpl || undefined,
          headers: io.headers || undefined,
        });

        if (parsed.json) {
          stdout.write(`${JSON.stringify({
            items: result.items,
            latest: result.latest,
            serverStarted: serverState.started,
          }, null, 2)}\n`);
        } else if (parsed.all) {
          if (result.items.length === 0) {
            throw new Error('No synced clipboard items available.');
          }
          const lines = result.items.map((item) => {
            const from = item && item.from ? item.from : 'Unknown';
            if (item && item.kind === 'image') {
              return `[${from}] <image: ${item.filename || item.imageId || 'clipboard-image'}>`;
            }
            return `[${from}] ${item && typeof item.text === 'string' ? item.text : ''}`;
          });
          stdout.write(`${lines.join('\n')}\n`);
        } else {
          const latestText = result.items.find(
            (item) => item && item.kind !== 'image' && typeof item.text === 'string' && item.text.length > 0
          );
          if (!latestText) {
            throw new Error('No synced clipboard text available.');
          }
          stdout.write(latestText.text);
          if (stdout.isTTY && !latestText.text.endsWith('\n')) {
            stdout.write('\n');
          }
        }

        if (parsed.notify) {
          await sendDesktopNotification('AirBridge', 'Fetched synced clipboard text.');
        }
        return 0;
      }

      let text = parsed.text;
      if (parsed.readStdin) {
        text = await readStdinText(stdin);
      }
      if (typeof text !== 'string' || text.length === 0) {
        throw new Error('Clipboard text is required. Pass -t "<text>" or pipe stdin with -t -.');
      }

      const serverState = await ensureServerRunning({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        autoStart: parsed.autoStart,
        projectRoot,
        env,
      });

      const response = await pushClipboardText({
        baseUrl: parsed.baseUrl,
        text,
        sender: parsed.sender || undefined,
        pin: parsed.pin,
        fetchImpl: io.fetchImpl || undefined,
        headers: io.headers || undefined,
      });

      if (parsed.json) {
        stdout.write(`${JSON.stringify({ ...response, serverStarted: serverState.started }, null, 2)}\n`);
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        const preview = text.length > 80 ? `${text.slice(0, 77)}...` : text;
        stdout.write(`Clipboard synced (${Buffer.byteLength(text, 'utf8')} B): ${preview.replace(/\r?\n/g, ' ')}\n`);
      }

      if (parsed.notify) {
        await sendDesktopNotification('AirBridge', 'Clipboard text synced to connected devices.');
      }
      return 0;
    }

    if (parsed.command === 'send') {
      if (!Array.isArray(parsed.paths) || parsed.paths.length === 0) {
        throw new Error('At least one file or folder path is required.');
      }

      const serverState = await ensureServerRunning({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        autoStart: parsed.autoStart,
        projectRoot,
        env,
      });

      const resolvedPaths = parsed.paths.map((rawPath) => path.resolve(cwd, rawPath));
      const hostToken = isLoopbackHost(parsed.host)
        ? readHostRuntimeToken(parsed.port, env)
        : null;

      let response = null;
      let skippedHidden = [];

      if (hostToken) {
        try {
          response = await stageLocalPaths({
            baseUrl: parsed.baseUrl,
            paths: resolvedPaths,
            hostToken,
            recipients: parsed.recipients,
            sender: parsed.sender || undefined,
          });
          skippedHidden = Array.isArray(response && response.skippedHidden)
            ? response.skippedHidden
            : [];
        } catch (stageErr) {
          // Only fall back to multipart HTTP upload if the token file is stale (from a previous boot)
          if (stageErr && stageErr.statusCode === 403 && /verified host token/i.test(stageErr.message)) {
            response = null;
          } else {
            throw stageErr;
          }
        }
      }

      if (!response) {
        const collected = await collectUploadItems(parsed.paths, cwd);
        skippedHidden = collected.skippedHidden;
        response = await uploadItems({
          baseUrl: parsed.baseUrl,
          items: collected.items,
          recipients: parsed.recipients,
          sender: parsed.sender || undefined,
          pin: parsed.pin,
        });
      }

      const uploaded = Array.isArray(response && response.files) ? response.files : [];
      const totalBytes = uploaded.reduce((sum, file) => sum + (Number(file.size) || 0), 0);

      if (parsed.json) {
        stdout.write(`${JSON.stringify({
          ...response,
          skippedHidden,
          serverStarted: serverState.started,
        }, null, 2)}\n`);
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        const verb = response && response.staged ? 'Staged' : 'Uploaded';
        stdout.write(`${verb} ${uploaded.length} file(s) (${formatBytes(totalBytes)}) to ${parsed.baseUrl}:\n`);
        for (const file of uploaded) {
          stdout.write(`  - ${file.relativePath || file.name} (${formatBytes(file.size)})\n`);
        }
        if (skippedHidden.length > 0) {
          stdout.write(`Skipped ${skippedHidden.length} hidden dot-prefixed item(s).\n`);
        }
      }

      if (parsed.notify) {
        const msg = uploaded.length === 1
          ? `Sent ${uploaded[0].relativePath || uploaded[0].name} (${formatBytes(totalBytes)})`
          : `Sent ${uploaded.length} files (${formatBytes(totalBytes)})`;
        await sendDesktopNotification('AirBridge', msg);
      }
      return 0;
    }

    throw new Error(`Unsupported command: ${parsed.command}`);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    stderr.write(`Error: ${message}\n`);
    if (parsed && parsed.notify) {
      await sendDesktopNotification('AirBridge Error', message);
    }
    return 1;
  }
}

if (require.main === module) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}

module.exports = { runCli };
