#!/usr/bin/env node
'use strict';

const path = require('node:path');
const pkg = require('../package.json');
const { parseArgs, getHelpText } = require('./lib/args');
const { ensureServerRunning, isLoopbackHost } = require('./lib/serverControl');
const {
  collectUploadItems,
  sanitizeStdinFilename,
  uploadItems,
} = require('./lib/upload');
const { readHostRuntimeToken, stageLocalPaths } = require('./lib/stage');
const {
  readStdinText,
  pushClipboardText,
  fetchClipboardHistory,
} = require('./lib/clipboard');
const { listRemoteFiles, downloadTargets } = require('./lib/receive');
const { fetchPeers } = require('./lib/wsPeers');
const { sendDesktopNotification } = require('./lib/notify');
const { createProgressReporter } = require('./lib/progress');
const {
  createShareLinkForUpload,
  extractSharePathsFromUpload,
  renderQrCode,
} = require('./lib/qr');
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
          `Context menu (${status.platform}): ${status.installed ? 'enabled' : 'disabled'}\n  ${status.path}\n`,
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
      });

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify({ files, serverStarted: serverState.started }, null, 2)}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        if (files.length === 0) {
          stdout.write(`No shared files found at ${parsed.baseUrl}.\n`);
        } else {
          for (const item of files) {
            if (item.isDirectory) {
              const countLabel = Number.isFinite(item.fileCount)
                ? `${item.fileCount} file(s), `
                : '';
              stdout.write(
                `dir   ${item.name}/  (${countLabel}${formatBytes(item.size)})\n`,
              );
            } else {
              stdout.write(`file  ${item.name}  (${formatBytes(item.size)})\n`);
            }
          }
        }
      }
      return 0;
    }

    if (parsed.command === 'get') {
      const serverState = await ensureServerRunning({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        autoStart: parsed.autoStart,
        projectRoot,
        env,
      });

      const outDir = parsed.out ? path.resolve(cwd, parsed.out) : cwd;
      const progress = createProgressReporter({
        stream: stderr,
        enabled: parsed.progress,
        label: 'Downloading',
      });
      let result;
      try {
        result = await downloadTargets({
          baseUrl: parsed.baseUrl,
          targets: parsed.paths,
          outDir,
          toStdout: parsed.stdout,
          zip: parsed.zip,
          all: parsed.all,
          overwrite: parsed.overwrite,
          concurrency: parsed.concurrency,
          archiveStream: parsed.archiveStream,
          pin: parsed.pin,
          stdout,
          fetchImpl: io.fetchImpl || undefined,
          progress,
        });
      } finally {
        progress.clear();
      }

      if (parsed.stdout) {
        return 0;
      }

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify({ ...result, serverStarted: serverState.started }, null, 2)}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        if (result.files.length === 0) {
          stdout.write(`No shared files to download from ${parsed.baseUrl}.\n`);
        } else {
          stdout.write(
            `Downloaded ${result.files.length} file(s) (${formatBytes(result.totalBytes)}) to ${result.outDir}:\n`,
          );
          for (const file of result.files) {
            stdout.write(
              `  - ${file.remotePath} (${formatBytes(file.size)})\n`,
            );
          }
        }
      }

      if (parsed.notify && result.files.length > 0) {
        const msg =
          result.files.length === 1
            ? `Received ${result.files[0].remotePath} (${formatBytes(result.totalBytes)})`
            : `Received ${result.files.length} files (${formatBytes(result.totalBytes)})`;
        await sendDesktopNotification('AirBridge', msg);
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

      const result = await fetchPeers({
        baseUrl: parsed.baseUrl,
        pin: parsed.pin,
        timeoutMs: io.wsTimeoutMs || undefined,
        WebSocketImpl: io.WebSocketImpl || undefined,
      });

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              peers: result.peers,
              clientId: result.clientId,
              serverStarted: serverState.started,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        if (result.peers.length === 0) {
          stdout.write(
            `No other peers currently connected to ${parsed.baseUrl}.\n`,
          );
        } else {
          for (const peer of result.peers) {
            const parts = [
              peer.id || 'unknown',
              peer.name || 'Device',
              peer.os || 'Unknown',
            ];
            if (peer.ip) {
              parts.push(peer.ip);
            }
            stdout.write(`${parts.join('\t')}\n`);
          }
        }
      }
      return 0;
    }

    if (parsed.command === 'clipboard') {
      if (parsed.get) {
        const serverState = await ensureServerRunning({
          baseUrl: parsed.baseUrl,
          host: parsed.host,
          port: parsed.port,
          autoStart: parsed.autoStart,
          projectRoot,
          env,
        });

        const { items, latest } = await fetchClipboardHistory({
          baseUrl: parsed.baseUrl,
          pin: parsed.pin,
          fetchImpl: io.fetchImpl || undefined,
        });

        if (parsed.json) {
          stdout.write(
            `${JSON.stringify(
              {
                items,
                latest,
                serverStarted: serverState.started,
              },
              null,
              2,
            )}\n`,
          );
          return 0;
        }

        if (!latest) {
          throw new Error('No clipboard text available.');
        }

        stdout.write(latest.text);
        return 0;
      }

      let text = parsed.text;
      if (parsed.readStdin) {
        text = await readStdinText(stdin);
      }
      if (typeof text !== 'string' || text.length === 0) {
        throw new Error(
          'Clipboard text is required. Pass -t "<text>" or pipe stdin with -t -.',
        );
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
      });

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify({ ...response, serverStarted: serverState.started }, null, 2)}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        const preview = text.length > 80 ? `${text.slice(0, 77)}...` : text;
        stdout.write(
          `Clipboard synced (${Buffer.byteLength(text, 'utf8')} B): ${preview.replace(/\r?\n/g, ' ')}\n`,
        );
      }

      if (parsed.notify) {
        await sendDesktopNotification(
          'AirBridge',
          'Clipboard text synced to connected devices.',
        );
      }
      return 0;
    }

    if (parsed.command === 'send') {
      const inputPaths = Array.isArray(parsed.paths) ? parsed.paths : [];
      const hasExplicitStdin = inputPaths.includes('-');
      if (hasExplicitStdin && inputPaths.length > 1) {
        throw new Error(
          'Cannot combine stdin ("-") with local file or folder paths.',
        );
      }

      const isImplicitStdin =
        inputPaths.length === 0 && Boolean(stdin && !stdin.isTTY);
      const isStdinMode = hasExplicitStdin || isImplicitStdin;

      if (!isStdinMode && inputPaths.length === 0) {
        throw new Error('At least one file or folder path is required.');
      }

      const hasExcludes =
        (Array.isArray(parsed.exclude) && parsed.exclude.length > 0) ||
        (Array.isArray(parsed.excludeFiles) && parsed.excludeFiles.length > 0);

      const serverState = await ensureServerRunning({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        autoStart: parsed.autoStart,
        projectRoot,
        env,
      });

      const hostToken =
        !isStdinMode && !hasExcludes && isLoopbackHost(parsed.host)
          ? readHostRuntimeToken(parsed.port, env)
          : null;

      let response = null;
      let skippedHidden = [];

      if (hostToken) {
        const resolvedPaths = inputPaths.map((rawPath) =>
          path.resolve(cwd, rawPath),
        );
        try {
          response = await stageLocalPaths({
            baseUrl: parsed.baseUrl,
            paths: resolvedPaths,
            hostToken,
            recipients: parsed.recipients,
            sender: parsed.sender || undefined,
            fetchImpl: io.fetchImpl || undefined,
          });
          skippedHidden = Array.isArray(response && response.skippedHidden)
            ? response.skippedHidden
            : [];
        } catch (stageErr) {
          // Only fall back to multipart HTTP upload if the token file is stale (from a previous boot)
          if (
            stageErr &&
            stageErr.statusCode === 403 &&
            /verified host token/i.test(stageErr.message)
          ) {
            response = null;
          } else {
            throw stageErr;
          }
        }
      }

      if (!response) {
        const progress = createProgressReporter({
          stream: stderr,
          enabled: parsed.progress,
          label: 'Uploading',
        });
        try {
          let uploadList;
          if (isStdinMode) {
            const stdinFilename = sanitizeStdinFilename(parsed.name);
            uploadList = [
              {
                stream: stdin,
                relativePath: stdinFilename,
                filename: stdinFilename,
                size: null,
              },
            ];
          } else {
            const collected = await collectUploadItems(inputPaths, cwd, {
              exclude: parsed.exclude,
              excludeFiles: parsed.excludeFiles,
            });
            skippedHidden = collected.skippedHidden;
            uploadList = collected.items;
          }

          response = await uploadItems({
            baseUrl: parsed.baseUrl,
            items: uploadList,
            recipients: parsed.recipients,
            sender: parsed.sender || undefined,
            pin: parsed.pin,
            onProgress: (info) => {
              progress.update(info, Boolean(info && info.force));
            },
          });
        } finally {
          progress.clear();
        }
      }

      const uploaded = Array.isArray(response && response.files)
        ? response.files
        : [];
      const totalBytes = uploaded.reduce(
        (sum, file) => sum + (Number(file.size) || 0),
        0,
      );

      let shareLinkResult = null;
      if (parsed.qr) {
        const sharePaths = extractSharePathsFromUpload(uploaded);
        shareLinkResult = await createShareLinkForUpload({
          baseUrl: parsed.baseUrl,
          paths: sharePaths,
          pin: parsed.pin,
          qrPin: parsed.qrPin,
          qrExpire: parsed.qrExpire,
          fetchImpl: io.fetchImpl || undefined,
        });
      }

      if (parsed.json) {
        const jsonPayload = {
          ...response,
          skippedHidden,
          serverStarted: serverState.started,
        };
        if (shareLinkResult) {
          jsonPayload.shareLink = {
            url: shareLinkResult.url,
            id: shareLinkResult.id,
            expiresAt: shareLinkResult.expiresAt,
            requirePin: shareLinkResult.requirePin,
          };
        }
        stdout.write(`${JSON.stringify(jsonPayload, null, 2)}\n`);
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        const verb = response && response.staged ? 'Staged' : 'Uploaded';
        stdout.write(
          `${verb} ${uploaded.length} file(s) (${formatBytes(totalBytes)}) to ${parsed.baseUrl}:\n`,
        );
        for (const file of uploaded) {
          stdout.write(
            `  - ${file.relativePath || file.name} (${formatBytes(file.size)})\n`,
          );
        }
        if (skippedHidden.length > 0) {
          stdout.write(
            `Skipped ${skippedHidden.length} hidden dot-prefixed item(s).\n`,
          );
        }
        if (shareLinkResult) {
          stdout.write(`\nShare link: ${shareLinkResult.url}\n`);
          if (shareLinkResult.requirePin && shareLinkResult.pin) {
            stdout.write(`Share PIN:  ${shareLinkResult.pin}\n`);
          }
          const qrArt = renderQrCode(shareLinkResult.url, {
            qrModulePath: io.qrModulePath,
            requireFn: io.qrRequireFn,
          });
          if (qrArt) {
            stdout.write(`\n${qrArt}\n`);
          } else {
            stdout.write(
              'Note: Install server dependencies (cd server && npm install) to render terminal QR codes.\n',
            );
          }
        }
      }

      if (parsed.notify) {
        const msg =
          uploaded.length === 1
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
