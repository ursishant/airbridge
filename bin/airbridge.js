#!/usr/bin/env node
'use strict';

const path = require('node:path');
const pkg = require('../package.json');
const { parseArgs, getHelpText } = require('./lib/args');
const {
  ensureServerRunning,
  isLoopbackHost,
  probeAirBridge,
  resolveConnectionTarget,
  getServerStatus,
  startServer,
  stopServer,
  restartServer,
} = require('./lib/serverControl');
const {
  deriveAliasFromBaseUrl,
  getDefaultHostProfile,
  getHostProfile,
  listHostProfiles,
  normalizeBaseUrl,
  redactHostProfile,
  removeHostProfile,
  setDefaultHostProfile,
  upsertHostProfile,
} = require('./lib/hostProfiles');
const {
  enableAutostart,
  disableAutostart,
  getAutostartStatus,
} = require('./lib/autostart');
const {
  collectUploadItems,
  uploadItems,
  uploadStdin,
} = require('./lib/upload');
const { readHostRuntimeToken, stageLocalPaths } = require('./lib/stage');
const { createProgressReporter, formatBytes } = require('./lib/progress');
const { createShareLinkForUpload } = require('./lib/qr');
const {
  validateExcludePatterns,
  loadExcludePatternsFromFile,
} = require('../server/lib/excludePatterns');
const {
  readStdinText,
  pushClipboardText,
  fetchClipboardHistory,
} = require('./lib/clipboard');
const { listRemoteFiles, downloadTargets } = require('./lib/receive');
const { fetchPeers } = require('./lib/wsPeers');
const { sendDesktopNotification } = require('./lib/notify');
const {
  installContextMenu,
  uninstallContextMenu,
  getContextMenuStatus,
} = require('./lib/contextMenu');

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

  const hostProfileOptions = {
    env,
    platform: parsed.platform || io.platform || undefined,
    homeDir: io.homeDir || undefined,
    appDataDir: io.appDataDir || undefined,
    xdgConfigHome: io.xdgConfigHome || undefined,
    configPath: io.hostsConfigPath || undefined,
  };

  const resolveActiveTarget = () =>
    resolveConnectionTarget({
      ...parsed,
      ...hostProfileOptions,
    });

  const rememberActiveTarget = (target) => {
    if (!parsed.remember) return null;
    const alias =
      parsed.rememberAlias ||
      target.alias ||
      deriveAliasFromBaseUrl(target.baseUrl);
    return upsertHostProfile(
      {
        alias,
        baseUrl: target.baseUrl,
        pin: target.pin,
      },
      hostProfileOptions,
    );
  };

  const lifecycleTargetOptions = {
    baseUrl: parsed.baseUrl,
    host: parsed.host,
    port: parsed.port,
    portExplicit: parsed.portExplicit,
    hostExplicit: parsed.hostExplicit,
    urlExplicit: parsed.urlExplicit,
    hostAliasExplicit: parsed.hostAliasExplicit,
    hostAlias: parsed.hostAlias,
    cliUrl: parsed.cliUrl,
    cliHost: parsed.cliHost,
    cliPort: parsed.cliPort,
    cliPin: parsed.cliPin,
    cliHostAlias: parsed.cliHostAlias,
    envUrl: parsed.envUrl,
    envHost: parsed.envHost,
    envPort: parsed.envPort,
    envPin: parsed.envPin,
    envHostAlias: parsed.envHostAlias,
    url: parsed.url,
    env,
    platform: parsed.platform || io.platform || undefined,
    appDataDir: io.appDataDir || undefined,
    homeDir: io.homeDir || undefined,
    xdgConfigHome: io.xdgConfigHome || undefined,
    configPath: io.hostsConfigPath || undefined,
  };

  try {
    if (parsed.command === 'hosts') {
      const action = parsed.hostsAction || 'list';

      if (action === 'list') {
        const result = listHostProfiles(hostProfileOptions);
        if (parsed.json) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else if (result.hosts.length === 0) {
          stdout.write(
            'No saved hosts. Add one with "airbridge hosts add <alias> --url <url>".\n',
          );
        } else {
          for (const entry of result.hosts) {
            const marker = entry.isDefault ? '*' : ' ';
            const pinBadge = entry.hasPin ? '\t[PIN saved]' : '';
            stdout.write(
              `${marker} ${entry.alias}\t${entry.baseUrl}${pinBadge}\n`,
            );
          }
        }
        return 0;
      }

      if (action === 'add') {
        const alias = parsed.paths[0];
        if (!alias) {
          throw new Error(
            'Usage: airbridge hosts add <alias> --url <url> [--pin <pin>] [--default]',
          );
        }
        let targetUrl = null;
        if (parsed.cliUrl) {
          targetUrl = parsed.cliUrl;
        } else if (parsed.paths[1]) {
          targetUrl = parsed.paths[1];
        } else if (parsed.cliHost) {
          const port = parsed.cliPort || parsed.envPort || 5050;
          const formattedHost =
            parsed.cliHost.includes(':') && !parsed.cliHost.startsWith('[')
              ? `[${parsed.cliHost}]`
              : parsed.cliHost;
          targetUrl = `http://${formattedHost}:${port}`;
        } else {
          throw new Error(
            'A target URL or host is required. Pass --url <url> or --host <host>.',
          );
        }
        normalizeBaseUrl(targetUrl);
        const pin = parsed.cliPin !== null ? parsed.cliPin : parsed.envPin;
        const saved = upsertHostProfile(
          {
            alias,
            baseUrl: targetUrl,
            pin,
            setDefault: parsed.setDefault,
          },
          hostProfileOptions,
        );
        if (parsed.json) {
          stdout.write(`${JSON.stringify(saved, null, 2)}\n`);
        } else {
          const extras = [];
          if (saved.profile.hasPin) extras.push('PIN saved');
          if (saved.profile.isDefault) extras.push('default');
          const suffix = extras.length > 0 ? ` (${extras.join(', ')})` : '';
          stdout.write(
            `Saved host "${saved.profile.alias}" -> ${saved.profile.baseUrl}${suffix}\n`,
          );
        }
        return 0;
      }

      if (action === 'remove') {
        const alias = parsed.paths[0];
        if (!alias) {
          throw new Error('Usage: airbridge hosts remove <alias>');
        }
        const removed = removeHostProfile(alias, hostProfileOptions);
        if (parsed.json) {
          stdout.write(`${JSON.stringify(removed, null, 2)}\n`);
        } else {
          stdout.write(
            `Removed host "${removed.removed.alias}" (${removed.removed.baseUrl}).\n`,
          );
        }
        return 0;
      }

      if (action === 'default') {
        if (parsed.clearDefault) {
          const cleared = setDefaultHostProfile(null, hostProfileOptions);
          if (parsed.json) {
            stdout.write(`${JSON.stringify(cleared, null, 2)}\n`);
          } else {
            stdout.write('Cleared default saved host.\n');
          }
          return 0;
        }
        const alias = parsed.paths[0];
        if (alias) {
          const updated = setDefaultHostProfile(alias, hostProfileOptions);
          if (parsed.json) {
            stdout.write(`${JSON.stringify(updated, null, 2)}\n`);
          } else {
            stdout.write(
              `Default host set to "${updated.defaultAlias}" (${updated.profile.baseUrl}).\n`,
            );
          }
          return 0;
        }
        const current = getDefaultHostProfile(hostProfileOptions);
        const redacted = current
          ? redactHostProfile(current, current.alias)
          : null;
        if (parsed.json) {
          stdout.write(
            `${JSON.stringify(
              {
                defaultAlias: redacted ? redacted.alias : null,
                profile: redacted,
              },
              null,
              2,
            )}\n`,
          );
        } else if (redacted) {
          stdout.write(
            `Default host: ${redacted.alias}\t${redacted.baseUrl}${redacted.hasPin ? '\t[PIN saved]' : ''}\n`,
          );
        } else {
          stdout.write(
            'No default host configured (falling back to local 127.0.0.1:5050).\n',
          );
        }
        return 0;
      }

      if (action === 'test') {
        const requestedAlias = parsed.paths[0] || null;
        const profile = requestedAlias
          ? getHostProfile(requestedAlias, hostProfileOptions)
          : getDefaultHostProfile(hostProfileOptions);
        if (!profile) {
          if (requestedAlias) {
            throw new Error(
              `Unknown host profile "${requestedAlias}". Run "airbridge hosts list" to view saved hosts.`,
            );
          }
          throw new Error(
            'Usage: airbridge hosts test <alias> (or configure a default host first).',
          );
        }

        const probeFn = io.probeAirBridgeImpl || probeAirBridge;
        const probe = await probeFn(profile.baseUrl, io.probeTimeoutMs || 2000);
        const reachable = probe.status === 'ready';
        const payload = {
          alias: profile.alias,
          baseUrl: profile.baseUrl,
          hasPin: Boolean(profile.pin),
          reachable,
          status: probe.status,
          ...(reachable && probe.info
            ? {
                info: {
                  hostname: probe.info.hostname,
                  primaryIp: probe.info.primaryIp,
                  platform: probe.info.platform,
                  roomName:
                    (probe.info.roomSettings &&
                      probe.info.roomSettings.roomName) ||
                    null,
                  officeSecurityEnabled: Boolean(
                    probe.info.officeSecurity &&
                    probe.info.officeSecurity.enabled,
                  ),
                },
              }
            : {}),
        };

        if (parsed.json) {
          stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        } else if (reachable) {
          const pinNote = payload.info.officeSecurityEnabled
            ? 'PIN required'
            : 'no PIN required';
          stdout.write(
            `Host "${profile.alias}" (${profile.baseUrl}) is reachable (${payload.info.hostname}, ${pinNote}).\n`,
          );
        } else {
          stderr.write(
            `Host "${profile.alias}" (${profile.baseUrl}) is not reachable (status: ${probe.status}).\n`,
          );
        }
        return reachable ? 0 : 1;
      }
    }

    if (parsed.command === 'autostart') {
      const action = parsed.autostartAction || 'status';
      const autostartOptions = {
        platform: parsed.platform || undefined,
        homeDir: io.homeDir || undefined,
        appDataDir: io.appDataDir || undefined,
        xdgConfigHome: io.xdgConfigHome || undefined,
        projectRoot,
        execFileImpl: io.execFileImpl || undefined,
      };
      if (action === 'on' || action === 'enable' || action === 'install') {
        const result = await enableAutostart(autostartOptions);
        if (parsed.json) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          stdout.write(
            `Enabled launch at startup (${result.label}):\n  ${result.path}\n`,
          );
        }
        return 0;
      }
      if (action === 'off' || action === 'disable' || action === 'uninstall') {
        const result = await disableAutostart(autostartOptions);
        if (parsed.json) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else if (result.removed) {
          stdout.write(`Disabled launch at startup:\n  ${result.path}\n`);
        } else {
          stdout.write(`Launch at startup was already disabled.\n`);
        }
        return 0;
      }
      const status = await getAutostartStatus(autostartOptions);
      if (parsed.json) {
        stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      } else {
        stdout.write(
          `Launch at startup (${status.platform}/${status.method || 'none'}): ${status.enabled ? 'enabled' : 'disabled'}\n${status.path ? `  ${status.path}\n` : ''}`,
        );
      }
      return 0;
    }

    if (parsed.command === 'status') {
      const status = await getServerStatus(lifecycleTargetOptions);
      if (parsed.json) {
        stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      } else if (status.running) {
        stdout.write('AirBridge server: running\n');
        if (status.pid) {
          stdout.write(`  PID:        ${status.pid}\n`);
        }
        stdout.write(`  HTTP Port:  ${status.httpPort}\n`);
        stdout.write(
          `  HTTPS Port: ${status.httpsPort ? status.httpsPort : 'disabled'}\n`,
        );
        stdout.write(`  Local URL:  ${status.localUrl}\n`);
        stdout.write(`  LAN URL:    ${status.url}\n`);
        if (status.httpsUrl) {
          stdout.write(`  HTTPS URL:  ${status.httpsUrl}\n`);
        }
      } else {
        stdout.write(
          `AirBridge server: stopped (configured HTTP port ${status.httpPort})\n`,
        );
      }
      return 0;
    }

    if (parsed.command === 'start') {
      const result = await startServer({
        ...lifecycleTargetOptions,
        projectRoot,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        const prefix = result.alreadyRunning
          ? 'AirBridge server is already running'
          : 'Started AirBridge server';
        stdout.write(`${prefix} at ${result.localUrl}\n`);
        if (result.pid) {
          stdout.write(`  PID:        ${result.pid}\n`);
        }
        stdout.write(`  LAN URL:    ${result.url}\n`);
        if (result.httpsUrl) {
          stdout.write(`  HTTPS URL:  ${result.httpsUrl}\n`);
        }
      }
      return 0;
    }

    if (parsed.command === 'stop') {
      const result = await stopServer({
        ...lifecycleTargetOptions,
        fetchImpl: io.fetchImpl || undefined,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.stopped) {
        stdout.write(
          `Stopped AirBridge server (HTTP port ${result.httpPort}${result.pid ? `, PID ${result.pid}` : ''}).\n`,
        );
      } else {
        stdout.write(
          `AirBridge server is not running on HTTP port ${result.httpPort}.\n`,
        );
      }
      return 0;
    }

    if (parsed.command === 'restart') {
      const result = await restartServer({
        ...lifecycleTargetOptions,
        projectRoot,
        fetchImpl: io.fetchImpl || undefined,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        stdout.write(`Restarted AirBridge server at ${result.localUrl}\n`);
        if (result.pid) {
          stdout.write(`  PID:        ${result.pid}\n`);
        }
        stdout.write(`  HTTP Port:  ${result.httpPort}\n`);
        stdout.write(
          `  HTTPS Port: ${result.httpsPort ? result.httpsPort : 'disabled'}\n`,
        );
        stdout.write(`  LAN URL:    ${result.url}\n`);
      }
      return 0;
    }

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
      const target = resolveActiveTarget();
      const serverState = await ensureServerRunning({
        baseUrl: target.baseUrl,
        host: target.host,
        port: target.port,
        autoStart: parsed.autoStart,
        isRemoteTarget: target.isRemoteTarget,
        projectRoot,
        env,
      });

      const { files } = await listRemoteFiles({
        baseUrl: target.baseUrl,
        pin: target.pin,
        fetchImpl: io.fetchImpl || undefined,
      });

      const remembered = rememberActiveTarget(target);

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              files,
              serverStarted: serverState.started,
              ...(remembered ? { rememberedHost: remembered.profile } : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${target.baseUrl}\n`);
        }
        if (files.length === 0) {
          stdout.write(`No shared files found at ${target.baseUrl}.\n`);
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
        if (remembered) {
          stdout.write(
            `Saved host profile "${remembered.profile.alias}" (${remembered.profile.baseUrl}).\n`,
          );
        }
      }
      return 0;
    }

    if (parsed.command === 'get') {
      const target = resolveActiveTarget();
      const serverState = await ensureServerRunning({
        baseUrl: target.baseUrl,
        host: target.host,
        port: target.port,
        autoStart: parsed.autoStart,
        isRemoteTarget: target.isRemoteTarget,
        projectRoot,
        env,
      });

      const outDir = parsed.out ? path.resolve(cwd, parsed.out) : cwd;
      const progress = createProgressReporter({
        stderr,
        enabled: parsed.progress && !parsed.json && !parsed.stdout,
        ...io.progressOptions,
      });
      const result = await downloadTargets({
        baseUrl: target.baseUrl,
        targets: parsed.paths,
        outDir,
        toStdout: parsed.stdout,
        zip: parsed.zip,
        all: parsed.all,
        overwrite: parsed.overwrite,
        resume: parsed.resume,
        concurrency: parsed.concurrency,
        archiveStream: parsed.archiveStream,
        pin: target.pin,
        stdout,
        fetchImpl: io.fetchImpl || undefined,
        progress,
      });

      const remembered = rememberActiveTarget(target);

      if (parsed.stdout) {
        return 0;
      }

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              ...result,
              serverStarted: serverState.started,
              ...(remembered ? { rememberedHost: remembered.profile } : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${target.baseUrl}\n`);
        }
        if (result.files.length === 0) {
          stdout.write(`No shared files to download from ${target.baseUrl}.\n`);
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
        if (remembered) {
          stdout.write(
            `Saved host profile "${remembered.profile.alias}" (${remembered.profile.baseUrl}).\n`,
          );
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
      const target = resolveActiveTarget();
      const serverState = await ensureServerRunning({
        baseUrl: target.baseUrl,
        host: target.host,
        port: target.port,
        autoStart: parsed.autoStart,
        isRemoteTarget: target.isRemoteTarget,
        projectRoot,
        env,
      });

      const result = await fetchPeers({
        baseUrl: target.baseUrl,
        pin: target.pin,
        timeoutMs: io.wsTimeoutMs || undefined,
        WebSocketImpl: io.WebSocketImpl || undefined,
      });

      const remembered = rememberActiveTarget(target);

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              peers: result.peers,
              clientId: result.clientId,
              serverStarted: serverState.started,
              ...(remembered ? { rememberedHost: remembered.profile } : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${target.baseUrl}\n`);
        }
        if (result.peers.length === 0) {
          stdout.write(
            `No other peers currently connected to ${target.baseUrl}.\n`,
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
        if (remembered) {
          stdout.write(
            `Saved host profile "${remembered.profile.alias}" (${remembered.profile.baseUrl}).\n`,
          );
        }
      }
      return 0;
    }

    if (parsed.command === 'clipboard') {
      if (parsed.get) {
        const target = resolveActiveTarget();
        const serverState = await ensureServerRunning({
          baseUrl: target.baseUrl,
          host: target.host,
          port: target.port,
          autoStart: parsed.autoStart,
          isRemoteTarget: target.isRemoteTarget,
          projectRoot,
          env,
        });

        const { items, latest } = await fetchClipboardHistory({
          baseUrl: target.baseUrl,
          pin: target.pin,
          fetchImpl: io.fetchImpl || undefined,
        });

        if (parsed.json) {
          const remembered = rememberActiveTarget(target);
          stdout.write(
            `${JSON.stringify(
              {
                items,
                latest,
                serverStarted: serverState.started,
                ...(remembered ? { rememberedHost: remembered.profile } : {}),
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

        rememberActiveTarget(target);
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

      const target = resolveActiveTarget();
      const serverState = await ensureServerRunning({
        baseUrl: target.baseUrl,
        host: target.host,
        port: target.port,
        autoStart: parsed.autoStart,
        isRemoteTarget: target.isRemoteTarget,
        projectRoot,
        env,
      });

      const response = await pushClipboardText({
        baseUrl: target.baseUrl,
        text,
        sender: parsed.sender || undefined,
        pin: target.pin,
        fetchImpl: io.fetchImpl || undefined,
      });

      const remembered = rememberActiveTarget(target);

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              ...response,
              serverStarted: serverState.started,
              ...(remembered ? { rememberedHost: remembered.profile } : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${target.baseUrl}\n`);
        }
        const preview = text.length > 80 ? `${text.slice(0, 77)}...` : text;
        stdout.write(
          `Clipboard synced (${Buffer.byteLength(text, 'utf8')} B): ${preview.replace(/\r?\n/g, ' ')}\n`,
        );
        if (remembered) {
          stdout.write(
            `Saved host profile "${remembered.profile.alias}" (${remembered.profile.baseUrl}).\n`,
          );
        }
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
      const hasDashTarget =
        Array.isArray(parsed.paths) && parsed.paths.includes('-');
      const isImplicitStdin =
        (!Array.isArray(parsed.paths) || parsed.paths.length === 0) &&
        Boolean(stdin && !stdin.isTTY);
      const isStdinMode = hasDashTarget || isImplicitStdin;

      if (hasDashTarget && parsed.paths.length > 1) {
        throw new Error(
          'Cannot combine "-" (stdin) with file or folder paths.',
        );
      }

      if (
        !isStdinMode &&
        (!Array.isArray(parsed.paths) || parsed.paths.length === 0)
      ) {
        throw new Error('At least one file or folder path is required.');
      }

      const combinedExcludePatterns = [...(parsed.exclude || [])];
      for (const excludeFile of parsed.excludeFiles || []) {
        const resolvedExcludeFile = path.resolve(cwd, excludeFile);
        const filePatterns =
          await loadExcludePatternsFromFile(resolvedExcludeFile);
        combinedExcludePatterns.push(...filePatterns);
      }

      const excludeValidation = validateExcludePatterns(
        combinedExcludePatterns,
      );
      if (!excludeValidation.ok) {
        throw new Error(excludeValidation.error);
      }
      const excludePatterns = excludeValidation.patterns;

      const target = resolveActiveTarget();
      const serverState = await ensureServerRunning({
        baseUrl: target.baseUrl,
        host: target.host,
        port: target.port,
        autoStart: parsed.autoStart,
        isRemoteTarget: target.isRemoteTarget,
        projectRoot,
        env,
      });

      const progress = createProgressReporter({
        stderr,
        enabled: parsed.progress && !parsed.json && !parsed.stdout,
        ...io.progressOptions,
      });

      const abortController = new AbortController();
      const onSigInt = () => {
        abortController.abort();
      };
      const onExternalAbort = () => {
        abortController.abort();
      };
      if (io.signal) {
        if (io.signal.aborted) {
          abortController.abort();
        } else {
          io.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      process.on('SIGINT', onSigInt);

      let response = null;
      let skippedHidden = [];

      try {
        if (isStdinMode) {
          response = await uploadStdin({
            baseUrl: target.baseUrl,
            stdin,
            filename: parsed.name,
            recipients: parsed.recipients,
            sender: parsed.sender || undefined,
            pin: target.pin,
            fetchImpl: io.fetchImpl || undefined,
            signal: abortController.signal,
            progress,
            parallelThresholdBytes: io.parallelThresholdBytes,
            chunkSizeBytes: io.chunkSizeBytes,
            concurrency: parsed.concurrency,
          });
        } else {
          const resolvedPaths = parsed.paths.map((rawPath) =>
            path.resolve(cwd, rawPath),
          );
          const hostToken =
            !io.disableLocalStage &&
            !target.isRemoteTarget &&
            isLoopbackHost(target.host)
              ? readHostRuntimeToken(target.port, env)
              : null;

          if (hostToken) {
            try {
              response = await stageLocalPaths({
                baseUrl: target.baseUrl,
                paths: resolvedPaths,
                hostToken,
                recipients: parsed.recipients,
                excludePatterns,
                sender: parsed.sender || undefined,
                fetchImpl: io.fetchImpl || undefined,
              });
              skippedHidden = Array.isArray(response && response.skippedHidden)
                ? response.skippedHidden
                : [];
            } catch (stageErr) {
              // Fall back to CLI-filtered HTTP upload if the host token is stale
              // or if an older server does not recognize excludePatterns.
              if (
                (stageErr &&
                  stageErr.statusCode === 403 &&
                  /verified host token/i.test(stageErr.message)) ||
                (stageErr && stageErr.excludeUnsupported === true)
              ) {
                response = null;
              } else {
                throw stageErr;
              }
            }
          }

          if (!response) {
            const collected = await collectUploadItems(parsed.paths, cwd, {
              excludePatterns,
            });
            skippedHidden = collected.skippedHidden;
            response = await uploadItems({
              baseUrl: target.baseUrl,
              items: collected.items,
              recipients: parsed.recipients,
              sender: parsed.sender || undefined,
              pin: target.pin,
              fetchImpl: io.fetchImpl || undefined,
              signal: abortController.signal,
              progress,
              parallelThresholdBytes: io.parallelThresholdBytes,
              chunkSizeBytes: io.chunkSizeBytes,
              concurrency: parsed.concurrency,
            });
          }
        }
      } finally {
        process.off('SIGINT', onSigInt);
        if (io.signal) {
          io.signal.removeEventListener('abort', onExternalAbort);
        }
        progress.finish();
      }

      const uploaded = Array.isArray(response && response.files)
        ? response.files
        : [];
      const totalBytes = uploaded.reduce(
        (sum, file) => sum + (Number(file.size) || 0),
        0,
      );

      let shareLink = null;
      if (parsed.qr && uploaded.length > 0) {
        const qrOptions = {
          baseUrl: target.baseUrl,
          uploadedFiles: uploaded,
          pin: target.pin,
          qrPin: parsed.qrPin,
          qrExpire: parsed.qrExpire,
          fetchImpl: io.fetchImpl || undefined,
        };
        if (Object.prototype.hasOwnProperty.call(io, 'qrModule')) {
          qrOptions.qrModule = io.qrModule;
        }
        shareLink = await createShareLinkForUpload(qrOptions);
      }

      const remembered = rememberActiveTarget(target);

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              ...response,
              skippedHidden,
              serverStarted: serverState.started,
              ...(remembered ? { rememberedHost: remembered.profile } : {}),
              ...(shareLink
                ? {
                    shareLink: {
                      id: shareLink.id,
                      token: shareLink.token,
                      url: shareLink.shareUrl,
                      sharePath: shareLink.sharePath,
                      expiresIn: shareLink.expiresIn,
                      expiresAt: shareLink.expiresAt,
                      requirePin: shareLink.requirePin,
                      pin: shareLink.pin,
                    },
                  }
                : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${target.baseUrl}\n`);
        }
        const verb = response && response.staged ? 'Staged' : 'Uploaded';
        stdout.write(
          `${verb} ${uploaded.length} file(s) (${formatBytes(totalBytes)}) to ${target.baseUrl}:\n`,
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
        if (shareLink) {
          stdout.write(`\nShare link: ${shareLink.shareUrl}\n`);
          if (shareLink.requirePin && shareLink.pin) {
            stdout.write(`Share PIN:  ${shareLink.pin}\n`);
          }
          if (shareLink.qrText) {
            stdout.write(`\n${shareLink.qrText}\n`);
          }
        }
        if (remembered) {
          stdout.write(
            `Saved host profile "${remembered.profile.alias}" (${remembered.profile.baseUrl}).\n`,
          );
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
