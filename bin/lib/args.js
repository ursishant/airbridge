'use strict';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 5050;

const COMMANDS = new Set([
  'send',
  'ls',
  'get',
  'pull',
  'peers',
  'devices',
  'clipboard',
  'paste',
  'context-menu',
  'install-context-menu',
  'uninstall-context-menu',
]);

const COMMAND_ALIASES = {
  pull: 'get',
  devices: 'peers',
};

function parsePort(value, flagName) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Invalid port for ${flagName}: ${value}`);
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

function getHelpText() {
  return [
    'Usage:',
    '  airbridge [send] [options] <file-or-folder...>',
    '  airbridge ls [options]',
    '  airbridge get|pull <path...> [options]',
    '  airbridge get|pull --all [options]',
    '  airbridge peers|devices [options]',
    '  airbridge -t <text|-> [options]',
    '  airbridge clipboard <text|-> [options]',
    '  airbridge clipboard [--get] [--all] [options]',
    '  airbridge paste [--all] [options]',
    '  airbridge context-menu <on|off|status> [--platform <darwin|win32|linux>]',
    '  airbridge install-context-menu [--platform <darwin|win32|linux>]',
    '  airbridge uninstall-context-menu [--platform <darwin|win32|linux>]',
    '',
    'Options:',
    '  -o, --out <dir|->           Destination directory for downloads (use "-" for stdout)',
    '  --stdout                    Write received file bytes directly to stdout',
    '  --zip                       Download folder or vault as a ZIP archive',
    '  --all                       Download all vault files or fetch full clipboard history',
    '  --overwrite                 Overwrite existing files when downloading',
    '  --get                       Read synced clipboard content instead of pushing',
    '  -t, --text <text|->         Push text (or "-" for stdin) to the live clipboard',
    '  --to, --target, --device <ids>',
    '                              Restrict upload to comma-separated device ID(s) (repeatable)',
    '  --host <host>               AirBridge server host (default: 127.0.0.1)',
    '  -p, --port <port>           AirBridge server port (default: PORT env or 5050)',
    '  --url <url>                 Full AirBridge server base URL (overrides --host/--port)',
    '  --pin <pin>                 Office Security Room PIN for remote hosts',
    '  --sender <name>             Sender display name (default: machine hostname)',
    '  --notify                    Show a native desktop notification when done',
    '  --no-autostart              Do not auto-start the local AirBridge server',
    '  --json                      Print JSON output',
    '  --platform <os>             Override platform for context-menu commands (darwin|win32|linux)',
    '  -h, --help                  Show this help message',
    '  -v, --version               Show CLI version',
  ].join('\n');
}

function parseArgs(argv, env = process.env) {
  const defaultPort = env && env.PORT && /^\d+$/.test(String(env.PORT).trim())
    ? parsePort(String(env.PORT).trim(), 'PORT')
    : DEFAULT_PORT;

  const parsed = {
    command: null,
    contextMenuAction: null,
    paths: [],
    text: null,
    readStdin: false,
    clipboardGet: false,
    outDir: null,
    stdout: false,
    zip: false,
    all: false,
    overwrite: false,
    recipients: [],
    host: DEFAULT_HOST,
    port: defaultPort,
    url: null,
    pin: null,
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

    if (arg === '--stdout') {
      parsed.stdout = true;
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

    if (arg === '--get') {
      parsed.clipboardGet = true;
      continue;
    }

    if (arg === '-o' || arg === '--out') {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      const nextOut = argv[++i];
      if (nextOut === '-') {
        parsed.stdout = true;
        parsed.outDir = null;
      } else {
        parsed.outDir = nextOut;
      }
      continue;
    }

    if (arg.startsWith('--out=')) {
      const nextOut = arg.slice('--out='.length);
      if (!nextOut) {
        throw new Error('Missing value for --out');
      }
      if (nextOut === '-') {
        parsed.stdout = true;
        parsed.outDir = null;
      } else {
        parsed.outDir = nextOut;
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

    if (arg.startsWith('--to=') || arg.startsWith('--target=') || arg.startsWith('--device=')) {
      appendRecipients(parsed.recipients, arg.slice(arg.indexOf('=') + 1));
      continue;
    }

    if (arg === '--host') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --host');
      }
      parsed.host = argv[++i];
      continue;
    }

    if (arg.startsWith('--host=')) {
      parsed.host = arg.slice('--host='.length);
      continue;
    }

    if (arg === '-p' || arg === '--port') {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      parsed.port = parsePort(argv[++i], arg);
      continue;
    }

    if (arg.startsWith('--port=')) {
      parsed.port = parsePort(arg.slice('--port='.length), '--port');
      continue;
    }

    if (arg === '--url') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --url');
      }
      parsed.url = argv[++i];
      continue;
    }

    if (arg.startsWith('--url=')) {
      parsed.url = arg.slice('--url='.length);
      continue;
    }

    if (arg === '--pin') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --pin');
      }
      parsed.pin = argv[++i];
      continue;
    }

    if (arg.startsWith('--pin=')) {
      parsed.pin = arg.slice('--pin='.length);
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
      if (arg === 'paste') {
        parsed.command = 'clipboard';
        parsed.clipboardGet = true;
      } else {
        parsed.command = COMMAND_ALIASES[arg] || arg;
      }
      continue;
    }

    if (parsed.command === 'context-menu' && parsed.contextMenuAction === null) {
      const normalized = String(arg).trim().toLowerCase();
      if (!['on', 'enable', 'install', 'off', 'disable', 'uninstall', 'status'].includes(normalized)) {
        throw new Error(`Invalid context-menu action "${arg}". Expected one of: on, off, status.`);
      }
      parsed.contextMenuAction = normalized;
      continue;
    }

    if (parsed.command === 'clipboard' && !parsed.clipboardGet && parsed.text === null && !parsed.readStdin) {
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
    if (parsed.text !== null || parsed.readStdin || parsed.clipboardGet) {
      parsed.command = 'clipboard';
    } else if (parsed.paths.length > 0) {
      parsed.command = 'send';
    }
  }

  if (parsed.command === 'clipboard') {
    if (parsed.clipboardGet && (parsed.text !== null || parsed.readStdin)) {
      throw new Error('Cannot combine --get with clipboard text input (-t/--text).');
    }
    if (parsed.text === null && !parsed.readStdin) {
      parsed.clipboardGet = true;
    }
  }

  if (parsed.url) {
    let urlObj;
    try {
      urlObj = new URL(parsed.url);
    } catch {
      throw new Error(`Invalid URL for --url: ${parsed.url}`);
    }
    if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
      throw new Error(`Unsupported protocol for --url: ${urlObj.protocol}`);
    }
    parsed.host = urlObj.hostname;
    parsed.port = urlObj.port
      ? parsePort(urlObj.port, '--url')
      : (urlObj.protocol === 'https:' ? 443 : 80);
    parsed.baseUrl = urlObj.origin;
  } else {
    const formattedHost = parsed.host.includes(':') && !parsed.host.startsWith('[')
      ? `[${parsed.host}]`
      : parsed.host;
    parsed.baseUrl = `http://${formattedHost}:${parsed.port}`;
  }

  return parsed;
}

module.exports = {
  DEFAULT_HOST,
  DEFAULT_PORT,
  parseArgs,
  getHelpText,
};
