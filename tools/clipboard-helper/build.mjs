#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const CLIPBOARD_TARGETS = {
  'macos-arm64': {
    os: 'darwin',
    arch: 'arm64',
    binName: 'airbridge-clipboard',
    source: path.join(__dirname, 'macos', 'airbridge-clipboard.m'),
  },
  'macos-x64': {
    os: 'darwin',
    arch: 'x86_64',
    binName: 'airbridge-clipboard',
    source: path.join(__dirname, 'macos', 'airbridge-clipboard.m'),
  },
  'linux-arm64': {
    os: 'linux',
    arch: 'arm64',
    binName: 'airbridge-clipboard',
    source: path.join(__dirname, 'linux', 'airbridge-clipboard.c'),
  },
  'linux-x64': {
    os: 'linux',
    arch: 'x64',
    binName: 'airbridge-clipboard',
    source: path.join(__dirname, 'linux', 'airbridge-clipboard.c'),
  },
  'windows-x64': {
    os: 'win32',
    arch: 'x64',
    binName: 'airbridge-clipboard.exe',
    source: path.join(__dirname, 'windows', 'airbridge-clipboard.c'),
  },
};

function hasCommand(cmd, args = ['--version']) {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function resolveDefaultTarget(
  platform = process.platform,
  arch = process.arch,
) {
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'macos-arm64' : 'macos-x64';
  }
  if (platform === 'win32') {
    return 'windows-x64';
  }
  if (platform === 'linux') {
    return arch === 'arm64' ? 'linux-arm64' : 'linux-x64';
  }
  return '';
}

export function buildClipboardHelper({
  target,
  outPath,
  codesignIdentity = '-',
  verifySignature = true,
}) {
  const spec = CLIPBOARD_TARGETS[target];
  if (!spec) {
    throw new Error(
      `Unsupported clipboard helper target "${target}". Expected one of: ${Object.keys(CLIPBOARD_TARGETS).join(', ')}`,
    );
  }

  const finalOut = outPath || path.join(__dirname, 'bin', target, spec.binName);
  fs.mkdirSync(path.dirname(finalOut), { recursive: true });

  if (spec.os === 'darwin') {
    execFileSync(
      'clang',
      [
        '-fobjc-arc',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-arch',
        spec.arch,
        '-framework',
        'AppKit',
        '-framework',
        'Foundation',
        '-o',
        finalOut,
        spec.source,
      ],
      { stdio: 'inherit' },
    );
    fs.chmodSync(finalOut, 0o755);
    if (codesignIdentity) {
      execFileSync(
        'codesign',
        ['--sign', codesignIdentity, '--force', finalOut],
        {
          stdio: 'inherit',
        },
      );
    }
    if (verifySignature) {
      execFileSync('codesign', ['--verify', '--strict', finalOut], {
        stdio: 'inherit',
      });
    }
    return finalOut;
  }

  if (spec.os === 'linux') {
    const compiler = hasCommand('gcc') ? 'gcc' : 'clang';
    execFileSync(
      compiler,
      ['-O2', '-Wall', '-Wextra', '-Werror', '-o', finalOut, spec.source],
      { stdio: 'inherit' },
    );
    fs.chmodSync(finalOut, 0o755);
    return finalOut;
  }

  // Windows: prefer MinGW gcc (available on GitHub windows-latest), fall back to MSVC cl
  if (hasCommand('gcc')) {
    execFileSync(
      'gcc',
      [
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-o',
        finalOut,
        spec.source,
        '-luser32',
        '-lgdi32',
        '-lole32',
      ],
      { stdio: 'inherit' },
    );
    return finalOut;
  }

  execFileSync(
    'cl',
    [
      '/nologo',
      '/O2',
      '/W4',
      '/WX',
      `/Fe:${finalOut}`,
      spec.source,
      'user32.lib',
      'gdi32.lib',
      'ole32.lib',
    ],
    { stdio: 'inherit', cwd: path.dirname(finalOut) },
  );
  return finalOut;
}

function parseCliArgs(argv) {
  const options = {
    target: resolveDefaultTarget(),
    out: '',
    codesignIdentity: process.env.AIRBRIDGE_CODESIGN_IDENTITY || '-',
    verifySignature: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target' && i + 1 < argv.length) {
      options.target = argv[++i];
    } else if (arg === '--out' && i + 1 < argv.length) {
      options.out = path.resolve(argv[++i]);
    } else if (arg === '--codesign-identity' && i + 1 < argv.length) {
      options.codesignIdentity = argv[++i];
    } else if (arg === '--no-verify') {
      options.verifySignature = false;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node tools/clipboard-helper/build.mjs [--target <macos-arm64|macos-x64|linux-arm64|linux-x64|windows-x64>] [--out <path>] [--codesign-identity <id>] [--no-verify]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const options = parseCliArgs(process.argv.slice(2));
  const builtPath = buildClipboardHelper({
    target: options.target,
    outPath: options.out || undefined,
    codesignIdentity: options.codesignIdentity,
    verifySignature: options.verifySignature,
  });
  const sizeKb = (fs.statSync(builtPath).size / 1024).toFixed(1);
  console.log(
    `Built clipboard helper (${options.target}): ${builtPath} (${sizeKb} KB)`,
  );
}
