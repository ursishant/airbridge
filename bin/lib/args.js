'use strict';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 5050;
const DEFAULT_CONCURRENCY = 6;
const MAX_CONCURRENCY = 64;
const VALID_QR_EXPIRE_PRESETS = new Set(['15m', '1h', '24h']);

const COMMAND_ALIASES = new Map([
  ['send', 'send'],
  ['ls', 'ls'],
  ['get', 'get'],
  ['pull', 'get'],
  ['peers', 'peers'],
  ['devices', 'peers'],
  ['clipboard', 'clipboard'],
  ['paste', 'paste'],
  ['start', 'start'],
  ['stop', 'stop'],
  ['restart', 'restart'],
  ['status', 'status'],
  ['hosts', 'hosts'],
  ['autostart', 'autostart'],
  ['context-menu', 'context-menu'],
  ['install-context-menu', 'install-context-menu'],
  ['uninstall-context-menu', 'uninstall-context-menu'],
]);

const COMMANDS = new Set(COMMAND_ALIASES.keys());

function parsePort(value, flagName) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Invalid port for ${flagName}: ${value}`);
  }
  return num;
}

function parseConcurrency(value, flagName) {
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid concurrency for ${flagName}: ${value} (expected integer 1-${MAX_CONCURRENCY})`,
    );
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 1 || num > MAX_CONCURRENCY) {
    throw new Error(
      `Invalid concurrency for ${flagName}: ${value} (expected integer 1-${MAX_CONCURRENCY})`,
    );
  }
  return num;
}

function appendRecipients(targetList, rawValue) {
  const parts = String(rawValue)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const part of parts) {
    if (!targetList.includes(part)) {
      targetList.push(part);
    }
  }
}

function parseQrPin(value, flagName) {
  const trimmed = String(value).trim();
  if (!/^\d{4}$/.test(trimmed)) {
    throw new Error(
      `Invalid PIN for ${flagName}: expected exactly 4 digits (e.g. 1234)`,
    );
  }
  return trimmed;
}

function parseQrExpire(value, flagName) {
  const trimmed = String(value).trim().toLowerCase();
  if (!VALID_QR_EXPIRE_PRESETS.has(trimmed)) {
    throw new Error(
      `Invalid expiry for ${flagName}: ${value} (expected one of: 15m, 1h, 24h)`,
    );
  }
  return trimmed;
}

function trimEnvValue(env, key) {
  if (!env || typeof env[key] !== 'string') return null;
  const trimmed = env[key].trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseUrlValue(rawUrl, sourceName) {
  let urlObj;
  try {
    urlObj = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL for ${sourceName}: ${rawUrl}`);
  }
  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
    throw new Error(
      `Unsupported protocol for ${sourceName}: ${urlObj.protocol}`,
    );
  }
  const port = urlObj.port
    ? parsePort(urlObj.port, sourceName)
    : urlObj.protocol === 'https:'
      ? 443
      : 80;
  return {
    host: urlObj.hostname,
    port,
    baseUrl: urlObj.origin,
  };
}

function formatHttpBaseUrl(host, port) {
  const formattedHost =
    host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${formattedHost}:${port}`;
}

function getHelpText() {
  return [
    'Usage:',
    '  airbridge [send] [options] <file-or-folder...>',
    '  airbridge ls [options]',
    '  airbridge get|pull [options] <remote-path...>',
    '  airbridge get|pull --all [--zip] [--out <dir>] [options]',
    '  airbridge peers|devices [options]',
    '  airbridge -t <text|-> [options]',
    '  airbridge clipboard <text|-> [options]',
    '  airbridge clipboard [--get] [options]',
    '  airbridge paste [options]',
    '  airbridge hosts [list] [--json]',
    '  airbridge hosts add <alias> --url <url> [--pin <pin>] [--default] [--json]',
    '  airbridge hosts remove <alias> [--json]',
    '  airbridge hosts default [alias | --clear] [--json]',
    '  airbridge hosts test [alias] [--json]',
    '  airbridge start [options]',
    '  airbridge stop [options]',
    '  airbridge restart [options]',
    '  airbridge status [options]',
    '  airbridge autostart <on|off|status> [--platform <darwin|win32|linux>]',
    '  airbridge context-menu <on|off|status> [--platform <darwin|win32|linux>]',
    '  airbridge install-context-menu [--platform <darwin|win32|linux>]',
    '  airbridge uninstall-context-menu [--platform <darwin|win32|linux>]',
    '',
    'Options:',
    '  -t, --text <text|->         Push text (or "-" for stdin) to the live clipboard',
    '  --get                       Read latest synced clipboard text (with "clipboard")',
    '  -o, --out <dir|->           Output directory for "get" (use "-" to write to stdout)',
    '  --stdout                    Write downloaded bytes directly to stdout (same as -o -)',
    '  --zip                       Download folder or --all as a ZIP archive',
    '  --all                       Download all shared files/folders (with "get")',
    '  --overwrite                 Overwrite existing local files when downloading',
    '  --resume                    Resume partially downloaded files when possible',
    `  --concurrency <n>           Max parallel downloads for multi-file pulls (default: ${DEFAULT_CONCURRENCY})`,
    '  --no-archive-stream         Disable streaming ZIP extraction for folder/--all pulls',
    '  --to, --target, --device <ids>',
    '                              Restrict upload to comma-separated device ID(s) (repeatable)',
    '  --name <filename>           Filename for piped stdin uploads (use "-" or pipe stdin)',
    '  --exclude <pattern>         Exclude files/folders matching glob pattern (repeatable)',
    '  --exclude-file <path>       Read exclude glob patterns from file (repeatable)',
    '  --qr                        Create a share link and print a LAN QR code after sending',
    '  --qr-pin <4-digit-pin>      Protect the --qr share link with a 4-digit PIN',
    '  --qr-expire <15m|1h|24h>    Expiry preset for --qr share link (default: 1h)',
    '  --no-progress               Disable live progress bars on stderr',
    '  --host <host>               AirBridge server host (default: AIRBRIDGE_HOST or 127.0.0.1)',
    '  -p, --port <port>           AirBridge server port (default: AIRBRIDGE_PORT, PORT, or 5050)',
    '  --url <url>                 Full AirBridge server base URL (overrides --host/--port)',
    '  --host-alias <name>         Target a saved host profile from hosts.json',
    '  --remember [alias]          Save the active remote host profile after a successful command',
    '  --default                   Mark a newly added host profile as default (with "hosts add")',
    '  --clear                     Clear the configured default host (with "hosts default")',
    '  --pin <pin>                 Office Security Room PIN (prefer AIRBRIDGE_PIN env var)',
    '  --sender <name>             Sender display name (default: machine hostname)',
    '  --notify                    Show a native desktop notification when done',
    '  --no-autostart              Do not auto-start the local AirBridge server',
    '  --json                      Print JSON output',
    '  --platform <os>             Override platform for context-menu commands (darwin|win32|linux)',
    '  -h, --help                  Show this help message',
    '  -v, --version               Show CLI version',
    '',
    'Environment Variables:',
    '  AIRBRIDGE_URL               Full remote AirBridge server base URL',
    '  AIRBRIDGE_HOST              AirBridge server hostname or IP',
    '  AIRBRIDGE_PORT              AirBridge server port (overrides PORT)',
    '  AIRBRIDGE_PIN               Office Security Room PIN (avoids exposing PIN in process lists)',
    '  AIRBRIDGE_HOST_ALIAS        Saved host profile alias to target',
    '',
    'Notes:',
    '  "airbridge peers" opens a short-lived WebSocket connection to read connected device IDs.',
    '  This briefly appears as a room join and requires Node.js 22+ or installed server/node_modules/ws.',
  ].join('\n');
}

function parseArgs(argv, env = process.env) {
  const hasLegacyEnvPort = Boolean(
    env && env.PORT && /^\d+$/.test(String(env.PORT).trim()),
  );
  const legacyEnvPort = hasLegacyEnvPort
    ? parsePort(String(env.PORT).trim(), 'PORT')
    : null;

  const envUrl = trimEnvValue(env, 'AIRBRIDGE_URL');
  const envHost = trimEnvValue(env, 'AIRBRIDGE_HOST');
  const envPortRaw = trimEnvValue(env, 'AIRBRIDGE_PORT');
  const envPort = envPortRaw ? parsePort(envPortRaw, 'AIRBRIDGE_PORT') : null;
  const envPin = trimEnvValue(env, 'AIRBRIDGE_PIN');
  const envHostAlias = trimEnvValue(env, 'AIRBRIDGE_HOST_ALIAS');

  if (envUrl) {
    parseUrlValue(envUrl, 'AIRBRIDGE_URL');
  }

  let cliUrl = null;
  let cliHost = null;
  let cliPort = null;
  let cliPin = null;
  let cliHostAlias = null;

  const parsed = {
    command: null,
    contextMenuAction: null,
    autostartAction: null,
    hostsAction: null,
    paths: [],
    text: null,
    readStdin: false,
    get: false,
    out: null,
    stdout: false,
    zip: false,
    all: false,
    overwrite: false,
    resume: false,
    concurrency: DEFAULT_CONCURRENCY,
    archiveStream: true,
    progress: true,
    name: null,
    exclude: [],
    excludeFiles: [],
    qr: false,
    qrPin: null,
    qrExpire: '1h',
    recipients: [],
    host: DEFAULT_HOST,
    port: legacyEnvPort || DEFAULT_PORT,
    hostExplicit: false,
    portExplicit: hasLegacyEnvPort,
    urlExplicit: false,
    pinExplicit: false,
    url: null,
    hostAlias: null,
    hostAliasExplicit: false,
    remember: false,
    rememberAlias: null,
    setDefault: false,
    clearDefault: false,
    pin: null,
    envUrl,
    envHost,
    envPort,
    envPin,
    envHostAlias,
    sender: null,
    notify: false,
    autoStart: true,
    json: false,
    platform: null,
    help: false,
    version: false,
  };

  let positionalOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (positionalOnly) {
      parsed.paths.push(arg);
      continue;
    }

    if (arg === '--') {
      positionalOnly = true;
      continue;
    }

    if (arg === '-h' || arg === '--help') {
      parsed.help = true;
      continue;
    }

    if (arg === '-v' || arg === '--version') {
      parsed.version = true;
      continue;
    }

    if (arg === '--notify') {
      parsed.notify = true;
      continue;
    }

    if (arg === '--no-autostart') {
      parsed.autoStart = false;
      continue;
    }

    if (arg === '--json') {
      parsed.json = true;
      continue;
    }

    if (arg === '--get') {
      parsed.get = true;
      continue;
    }

    if (arg === '--stdout') {
      parsed.stdout = true;
      parsed.out = null;
      continue;
    }

    if (arg === '--zip') {
      parsed.zip = true;
      continue;
    }

    if (arg === '--all') {
      parsed.all = true;
      continue;
    }

    if (arg === '--overwrite') {
      parsed.overwrite = true;
      continue;
    }

    if (arg === '--resume') {
      parsed.resume = true;
      continue;
    }

    if (arg === '--no-archive-stream') {
      parsed.archiveStream = false;
      continue;
    }

    if (arg === '--no-progress') {
      parsed.progress = false;
      continue;
    }

    if (arg === '--qr') {
      parsed.qr = true;
      continue;
    }

    if (arg === '--qr-pin') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --qr-pin');
      }
      parsed.qrPin = parseQrPin(argv[++i], '--qr-pin');
      parsed.qr = true;
      continue;
    }

    if (arg.startsWith('--qr-pin=')) {
      parsed.qrPin = parseQrPin(arg.slice('--qr-pin='.length), '--qr-pin');
      parsed.qr = true;
      continue;
    }

    if (arg === '--qr-expire') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --qr-expire');
      }
      parsed.qrExpire = parseQrExpire(argv[++i], '--qr-expire');
      parsed.qr = true;
      continue;
    }

    if (arg.startsWith('--qr-expire=')) {
      parsed.qrExpire = parseQrExpire(
        arg.slice('--qr-expire='.length),
        '--qr-expire',
      );
      parsed.qr = true;
      continue;
    }

    if (arg === '--name') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --name');
      }
      const nameVal = argv[++i];
      if (!nameVal || !nameVal.trim()) {
        throw new Error('Missing value for --name');
      }
      parsed.name = nameVal.trim();
      continue;
    }

    if (arg.startsWith('--name=')) {
      const nameVal = arg.slice('--name='.length).trim();
      if (!nameVal) {
        throw new Error('Missing value for --name');
      }
      parsed.name = nameVal;
      continue;
    }

    if (arg === '--exclude') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --exclude');
      }
      parsed.exclude.push(argv[++i]);
      continue;
    }

    if (arg.startsWith('--exclude=')) {
      parsed.exclude.push(arg.slice('--exclude='.length));
      continue;
    }

    if (arg === '--exclude-file') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --exclude-file');
      }
      const fileVal = argv[++i];
      if (!fileVal || !fileVal.trim()) {
        throw new Error('Missing value for --exclude-file');
      }
      parsed.excludeFiles.push(fileVal);
      continue;
    }

    if (arg.startsWith('--exclude-file=')) {
      const fileVal = arg.slice('--exclude-file='.length);
      if (!fileVal.trim()) {
        throw new Error('Missing value for --exclude-file');
      }
      parsed.excludeFiles.push(fileVal);
      continue;
    }

    if (arg === '--concurrency') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --concurrency');
      }
      parsed.concurrency = parseConcurrency(argv[++i], '--concurrency');
      continue;
    }

    if (arg.startsWith('--concurrency=')) {
      parsed.concurrency = parseConcurrency(
        arg.slice('--concurrency='.length),
        '--concurrency',
      );
      continue;
    }

    if (arg === '-o' || arg === '--out') {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      const outVal = argv[++i];
      if (outVal === '-') {
        parsed.stdout = true;
        parsed.out = null;
      } else {
        parsed.out = outVal;
      }
      continue;
    }

    if (arg.startsWith('--out=')) {
      const outVal = arg.slice('--out='.length);
      if (outVal.length === 0) {
        throw new Error('Missing value for --out');
      }
      if (outVal === '-') {
        parsed.stdout = true;
        parsed.out = null;
      } else {
        parsed.out = outVal;
      }
      continue;
    }

    if (arg === '-t' || arg === '--text') {
      const next = argv[i + 1];
      if (next === undefined) {
        parsed.readStdin = true;
        parsed.command = parsed.command || 'clipboard';
        continue;
      }
      i += 1;
      if (next === '-') {
        parsed.readStdin = true;
      } else {
        parsed.text = next;
      }
      parsed.command = parsed.command || 'clipboard';
      continue;
    }

    if (arg.startsWith('--text=')) {
      const val = arg.slice('--text='.length);
      if (val === '-') {
        parsed.readStdin = true;
      } else {
        parsed.text = val;
      }
      parsed.command = parsed.command || 'clipboard';
      continue;
    }

    if (arg === '--to' || arg === '--target' || arg === '--device') {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      appendRecipients(parsed.recipients, argv[++i]);
      continue;
    }

    if (
      arg.startsWith('--to=') ||
      arg.startsWith('--target=') ||
      arg.startsWith('--device=')
    ) {
      appendRecipients(parsed.recipients, arg.slice(arg.indexOf('=') + 1));
      continue;
    }

    if (arg === '--host') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --host');
      }
      cliHost = argv[++i].trim();
      if (!cliHost) {
        throw new Error('Missing value for --host');
      }
      continue;
    }

    if (arg.startsWith('--host=')) {
      cliHost = arg.slice('--host='.length).trim();
      if (!cliHost) {
        throw new Error('Missing value for --host');
      }
      continue;
    }

    if (arg === '-p' || arg === '--port') {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      cliPort = parsePort(argv[++i], arg);
      continue;
    }

    if (arg.startsWith('--port=')) {
      cliPort = parsePort(arg.slice('--port='.length), '--port');
      continue;
    }

    if (arg === '--url') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --url');
      }
      cliUrl = argv[++i].trim();
      if (!cliUrl) {
        throw new Error('Missing value for --url');
      }
      continue;
    }

    if (arg.startsWith('--url=')) {
      cliUrl = arg.slice('--url='.length).trim();
      if (!cliUrl) {
        throw new Error('Missing value for --url');
      }
      continue;
    }

    if (arg === '--host-alias') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --host-alias');
      }
      cliHostAlias = argv[++i].trim();
      if (!cliHostAlias) {
        throw new Error('Missing value for --host-alias');
      }
      continue;
    }

    if (arg.startsWith('--host-alias=')) {
      cliHostAlias = arg.slice('--host-alias='.length).trim();
      if (!cliHostAlias) {
        throw new Error('Missing value for --host-alias');
      }
      continue;
    }

    if (arg === '--remember') {
      parsed.remember = true;
      const next = argv[i + 1];
      if (
        next !== undefined &&
        !next.startsWith('-') &&
        !next.includes('/') &&
        !next.includes('\\') &&
        (parsed.command || !COMMANDS.has(next))
      ) {
        parsed.rememberAlias = argv[++i].trim();
      }
      continue;
    }

    if (arg.startsWith('--remember=')) {
      const val = arg.slice('--remember='.length).trim();
      if (!val) {
        throw new Error('Missing value for --remember');
      }
      parsed.remember = true;
      parsed.rememberAlias = val;
      continue;
    }

    if (arg === '--default') {
      parsed.setDefault = true;
      continue;
    }

    if (arg === '--clear') {
      parsed.clearDefault = true;
      continue;
    }

    if (arg === '--pin') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --pin');
      }
      cliPin = argv[++i];
      continue;
    }

    if (arg.startsWith('--pin=')) {
      cliPin = arg.slice('--pin='.length);
      continue;
    }

    if (arg === '--sender') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --sender');
      }
      parsed.sender = argv[++i];
      continue;
    }

    if (arg.startsWith('--sender=')) {
      parsed.sender = arg.slice('--sender='.length);
      continue;
    }

    if (arg === '--platform') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --platform');
      }
      parsed.platform = argv[++i];
      continue;
    }

    if (arg.startsWith('--platform=')) {
      parsed.platform = arg.slice('--platform='.length);
      continue;
    }

    if (arg.startsWith('-') && arg !== '-') {
      throw new Error(`Unknown option: ${arg}`);
    }

    if (!parsed.command && parsed.paths.length === 0 && COMMANDS.has(arg)) {
      const normalizedCommand = COMMAND_ALIASES.get(arg);
      if (normalizedCommand === 'paste') {
        parsed.command = 'clipboard';
        parsed.get = true;
      } else {
        parsed.command = normalizedCommand;
      }
      continue;
    }

    if (
      parsed.command === 'context-menu' &&
      parsed.contextMenuAction === null
    ) {
      const normalized = String(arg).trim().toLowerCase();
      if (
        ![
          'on',
          'enable',
          'install',
          'off',
          'disable',
          'uninstall',
          'status',
        ].includes(normalized)
      ) {
        throw new Error(
          `Invalid context-menu action "${arg}". Expected one of: on, off, status.`,
        );
      }
      parsed.contextMenuAction = normalized;
      continue;
    }

    if (parsed.command === 'autostart' && parsed.autostartAction === null) {
      const normalized = String(arg).trim().toLowerCase();
      if (
        ![
          'on',
          'enable',
          'install',
          'off',
          'disable',
          'uninstall',
          'status',
        ].includes(normalized)
      ) {
        throw new Error(
          `Invalid autostart action "${arg}". Expected one of: on, off, status.`,
        );
      }
      parsed.autostartAction = normalized;
      continue;
    }

    if (parsed.command === 'hosts' && parsed.hostsAction === null) {
      const normalized = String(arg).trim().toLowerCase();
      const actionMap = {
        list: 'list',
        ls: 'list',
        add: 'add',
        remove: 'remove',
        rm: 'remove',
        delete: 'remove',
        default: 'default',
        test: 'test',
      };
      if (!Object.prototype.hasOwnProperty.call(actionMap, normalized)) {
        throw new Error(
          `Invalid hosts action "${arg}". Expected one of: list, add, remove, default, test.`,
        );
      }
      parsed.hostsAction = actionMap[normalized];
      continue;
    }

    if (
      parsed.command === 'clipboard' &&
      !parsed.get &&
      parsed.text === null &&
      !parsed.readStdin
    ) {
      if (arg === '-') {
        parsed.readStdin = true;
      } else {
        parsed.text = arg;
      }
      continue;
    }

    parsed.paths.push(arg);
  }

  if (!parsed.command) {
    if (parsed.text !== null || parsed.readStdin) {
      parsed.command = 'clipboard';
    } else if (parsed.get && parsed.paths.length === 0) {
      parsed.command = 'clipboard';
    } else if (parsed.paths.length > 0 || parsed.name !== null) {
      parsed.command = 'send';
    }
  }

  if (parsed.command === 'clipboard') {
    if (
      !parsed.get &&
      parsed.text === null &&
      !parsed.readStdin &&
      parsed.paths.length === 0
    ) {
      parsed.get = true;
    }
    if (
      parsed.get &&
      (parsed.text !== null || parsed.readStdin || parsed.paths.length > 0)
    ) {
      throw new Error(
        'Cannot combine clipboard read mode (--get/paste) with clipboard text input.',
      );
    }
  }

  if (parsed.command === 'get' && parsed.stdout && parsed.json) {
    throw new Error('Cannot combine --stdout with --json.');
  }

  parsed.cliUrl = cliUrl;
  parsed.cliHost = cliHost;
  parsed.cliPort = cliPort;
  parsed.cliPin = cliPin;
  parsed.cliHostAlias = cliHostAlias;

  parsed.urlExplicit = Boolean(cliUrl);
  parsed.hostExplicit = Boolean(cliHost);
  parsed.pinExplicit = cliPin !== null;
  parsed.hostAliasExplicit = Boolean(cliHostAlias);
  parsed.hostAlias = cliHostAlias || envHostAlias || null;
  parsed.pin = cliPin !== null ? cliPin : envPin;

  if (cliUrl) {
    const resolvedUrl = parseUrlValue(cliUrl, '--url');
    parsed.url = cliUrl;
    parsed.host = resolvedUrl.host;
    parsed.port = resolvedUrl.port;
    parsed.baseUrl = resolvedUrl.baseUrl;
    parsed.portExplicit = true;
  } else if (cliHost || cliPort !== null) {
    parsed.host = cliHost || envHost || DEFAULT_HOST;
    parsed.port =
      cliPort !== null ? cliPort : envPort || legacyEnvPort || DEFAULT_PORT;
    parsed.portExplicit = Boolean(
      cliPort !== null || envPort !== null || hasLegacyEnvPort,
    );
    parsed.baseUrl = formatHttpBaseUrl(parsed.host, parsed.port);
  } else if (cliHostAlias) {
    parsed.host = DEFAULT_HOST;
    parsed.port = legacyEnvPort || DEFAULT_PORT;
    parsed.portExplicit = hasLegacyEnvPort;
    parsed.baseUrl = formatHttpBaseUrl(parsed.host, parsed.port);
  } else if (envUrl) {
    const resolvedUrl = parseUrlValue(envUrl, 'AIRBRIDGE_URL');
    parsed.url = envUrl;
    parsed.host = resolvedUrl.host;
    parsed.port = resolvedUrl.port;
    parsed.baseUrl = resolvedUrl.baseUrl;
    parsed.portExplicit = true;
  } else if (envHost || envPort !== null) {
    parsed.host = envHost || DEFAULT_HOST;
    parsed.port = envPort !== null ? envPort : legacyEnvPort || DEFAULT_PORT;
    parsed.portExplicit = Boolean(envPort !== null || hasLegacyEnvPort);
    parsed.baseUrl = formatHttpBaseUrl(parsed.host, parsed.port);
  } else {
    parsed.host = DEFAULT_HOST;
    parsed.port = legacyEnvPort || DEFAULT_PORT;
    parsed.portExplicit = hasLegacyEnvPort;
    parsed.baseUrl = formatHttpBaseUrl(parsed.host, parsed.port);
  }

  return parsed;
}

module.exports = {
  parseArgs,
  getHelpText,
};
