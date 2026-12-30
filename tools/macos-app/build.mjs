#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const MACOS_APP_TARGETS = {
  'macos-arm64': {
    os: 'darwin',
    arch: 'arm64',
    targetTriple: 'arm64-apple-macos12.0',
    binName: 'airbridge-macos-app',
    source: path.join(__dirname, 'AirBridgeApp.swift'),
  },
  'macos-x64': {
    os: 'darwin',
    arch: 'x86_64',
    targetTriple: 'x86_64-apple-macos12.0',
    binName: 'airbridge-macos-app',
    source: path.join(__dirname, 'AirBridgeApp.swift'),
  },
};

export function resolveDefaultTarget(
  platform = process.platform,
  arch = process.arch,
) {
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'macos-arm64' : 'macos-x64';
  }
  return '';
}

export function buildMacOSApp({ target, outPath }) {
  const spec = MACOS_APP_TARGETS[target];
  if (!spec) {
    throw new Error(
      `Unsupported macOS app target "${target}". Expected one of: ${Object.keys(MACOS_APP_TARGETS).join(', ')}`,
    );
  }

  const finalOut = outPath || path.join(__dirname, 'bin', target, spec.binName);
  fs.mkdirSync(path.dirname(finalOut), { recursive: true });

  execFileSync(
    'swiftc',
    [
      '-O',
      '-target',
      spec.targetTriple,
      '-framework',
      'Cocoa',
      '-framework',
      'WebKit',
      '-o',
      finalOut,
      spec.source,
    ],
    { stdio: 'inherit' },
  );
  fs.chmodSync(finalOut, 0o755);
  return finalOut;
}

function parseCliArgs(argv) {
  const options = {
    target: resolveDefaultTarget(),
    out: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target' && i + 1 < argv.length) {
      options.target = argv[++i];
    } else if (arg === '--out' && i + 1 < argv.length) {
      options.out = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node tools/macos-app/build.mjs [--target <macos-arm64|macos-x64>] [--out <path>]',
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
  const builtPath = buildMacOSApp({
    target: options.target,
    outPath: options.out || undefined,
  });
  const sizeKb = (fs.statSync(builtPath).size / 1024).toFixed(1);
  console.log(
    `Built macOS app wrapper (${options.target}): ${builtPath} (${sizeKb} KB)`,
  );
}
