#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

export const TRAY_TARGETS = {
  'macos-arm64': {
    os: 'darwin',
    arch: 'arm64',
    source: path.join(ROOT_DIR, 'native-tray', 'macos', 'tray_macos.m'),
    binName: 'airbridge-tray',
  },
  'macos-x64': {
    os: 'darwin',
    arch: 'x64',
    source: path.join(ROOT_DIR, 'native-tray', 'macos', 'tray_macos.m'),
    binName: 'airbridge-tray',
  },
  'linux-x64': {
    os: 'linux',
    arch: 'x64',
    source: path.join(ROOT_DIR, 'native-tray', 'linux', 'tray_linux.c'),
    binName: 'airbridge-tray',
  },
  'windows-x64': {
    os: 'win32',
    arch: 'x64',
    source: path.join(ROOT_DIR, 'native-tray', 'windows', 'tray_windows.c'),
    binName: 'airbridge-tray.exe',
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

export function buildTrayHelper({ target, outPath }) {
  const spec = TRAY_TARGETS[target];
  if (!spec) {
    throw new Error(
      `Invalid tray target "${target}". Expected one of: ${Object.keys(TRAY_TARGETS).join(', ')}`,
    );
  }
  if (!fs.existsSync(spec.source)) {
    throw new Error(`Tray helper source not found: ${spec.source}`);
  }

  const resolvedOut = path.resolve(
    outPath || path.join(ROOT_DIR, 'native-tray', 'bin', target, spec.binName),
  );
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });

  if (spec.os === 'darwin') {
    if (process.platform !== 'darwin') {
      throw new Error(
        `Cannot compile macOS tray helper on ${process.platform} (requires macOS clang + Cocoa SDK).`,
      );
    }
    const clangArch = spec.arch === 'arm64' ? 'arm64' : 'x86_64';
    execFileSync(
      'clang',
      [
        '-fobjc-arc',
        '-O2',
        '-Wall',
        '-Wextra',
        '-arch',
        clangArch,
        '-framework',
        'Cocoa',
        spec.source,
        '-o',
        resolvedOut,
      ],
      { stdio: 'inherit' },
    );
    fs.chmodSync(resolvedOut, 0o755);
    return resolvedOut;
  }

  if (spec.os === 'linux') {
    if (process.platform !== 'linux') {
      throw new Error(
        `Cannot compile Linux tray helper on ${process.platform} (requires Linux gcc/clang).`,
      );
    }
    const cc = hasCommand('gcc') ? 'gcc' : hasCommand('clang') ? 'clang' : '';
    if (!cc) {
      throw new Error(
        'No C compiler (gcc or clang) found to build Linux tray helper.',
      );
    }
    execFileSync(
      cc,
      [
        '-O2',
        '-Wall',
        '-Wextra',
        '-pthread',
        spec.source,
        '-ldl',
        '-o',
        resolvedOut,
      ],
      { stdio: 'inherit' },
    );
    fs.chmodSync(resolvedOut, 0o755);
    return resolvedOut;
  }

  if (spec.os === 'win32') {
    if (process.platform === 'win32') {
      if (hasCommand('gcc')) {
        execFileSync(
          'gcc',
          [
            '-O2',
            '-Wall',
            '-Wextra',
            '-mwindows',
            spec.source,
            '-lshell32',
            '-luser32',
            '-lgdi32',
            '-o',
            resolvedOut,
          ],
          { stdio: 'inherit' },
        );
        return resolvedOut;
      }
      if (hasCommand('cl', ['/?'])) {
        execFileSync(
          'cl',
          [
            '/nologo',
            '/O2',
            '/W3',
            '/DUNICODE',
            '/D_UNICODE',
            spec.source,
            `/Fe:${resolvedOut}`,
            'user32.lib',
            'shell32.lib',
            'gdi32.lib',
          ],
          { stdio: 'inherit' },
        );
        return resolvedOut;
      }
      throw new Error(
        'No C compiler (gcc or cl) found to build Windows tray helper.',
      );
    }

    if (hasCommand('x86_64-w64-mingw32-gcc')) {
      execFileSync(
        'x86_64-w64-mingw32-gcc',
        [
          '-O2',
          '-Wall',
          '-Wextra',
          '-mwindows',
          spec.source,
          '-lshell32',
          '-luser32',
          '-lgdi32',
          '-o',
          resolvedOut,
        ],
        { stdio: 'inherit' },
      );
      return resolvedOut;
    }

    throw new Error(
      `Cannot compile Windows tray helper on ${process.platform} without x86_64-w64-mingw32-gcc.`,
    );
  }

  throw new Error(`Unsupported target OS: ${spec.os}`);
}

function parseArgs(argv) {
  const options = { target: '', out: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target' && i + 1 < argv.length) {
      options.target = argv[++i];
    } else if (arg === '--out' && i + 1 < argv.length) {
      options.out = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/build-tray-helper.mjs --target <macos-arm64|macos-x64|linux-x64|windows-x64> [--out <path>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!options.target) {
    if (process.platform === 'darwin') {
      options.target = process.arch === 'arm64' ? 'macos-arm64' : 'macos-x64';
    } else if (process.platform === 'win32') {
      options.target = 'windows-x64';
    } else {
      options.target = 'linux-x64';
    }
  }
  return options;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const opts = parseArgs(process.argv.slice(2));
  const builtPath = buildTrayHelper({ target: opts.target, outPath: opts.out });
  const sizeKb = (fs.statSync(builtPath).size / 1024).toFixed(1);
  console.log(
    `Built tray helper (${opts.target}): ${builtPath} (${sizeKb} KB)`,
  );
}
