#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'),
  );
  const options = {
    binary: '',
    version: pkg.version,
    arch: 'amd64',
    outDir: path.join(ROOT_DIR, 'dist', 'standalone'),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--binary' && i + 1 < argv.length) {
      options.binary = path.resolve(argv[++i]);
    } else if (arg === '--version' && i + 1 < argv.length) {
      options.version = argv[++i].trim().replace(/^v/, '');
    } else if (arg === '--arch' && i + 1 < argv.length) {
      options.arch = argv[++i].trim();
    } else if (arg === '--out-dir' && i + 1 < argv.length) {
      options.outDir = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/build-deb.mjs --binary <path> [--version <X.Y.Z>] [--arch <amd64>] [--out-dir <dir>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!options.binary) {
    throw new Error('Missing required --binary <path> argument.');
  }
  if (!fs.existsSync(options.binary)) {
    throw new Error(`Binary not found at ${options.binary}`);
  }
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(options.version)) {
    throw new Error(`Invalid Debian package version: "${options.version}"`);
  }
  if (!/^[a-z0-9-]+$/.test(options.arch)) {
    throw new Error(`Invalid Debian architecture: "${options.arch}"`);
  }
  return options;
}

export function buildDebPackage({ binary, version, arch = 'amd64', outDir }) {
  const resolvedBinary = path.resolve(binary);
  const resolvedOutDir = path.resolve(outDir);
  fs.mkdirSync(resolvedOutDir, { recursive: true });

  const debName = `airbridge_${version}_${arch}.deb`;
  const debPath = path.join(resolvedOutDir, debName);
  const stageDir = path.join(resolvedOutDir, `work-deb-${arch}`);
  fs.rmSync(stageDir, { recursive: true, force: true });

  const debianDir = path.join(stageDir, 'DEBIAN');
  const usrBinDir = path.join(stageDir, 'usr', 'bin');
  fs.mkdirSync(debianDir, { recursive: true });
  fs.mkdirSync(usrBinDir, { recursive: true });

  const installedBin = path.join(usrBinDir, 'airbridge');
  fs.copyFileSync(resolvedBinary, installedBin);
  fs.chmodSync(installedBin, 0o755);

  const installedSizeKb = Math.max(
    1,
    Math.ceil(fs.statSync(installedBin).size / 1024),
  );
  const controlContent = [
    'Package: airbridge',
    `Version: ${version}`,
    'Section: net',
    'Priority: optional',
    `Architecture: ${arch}`,
    `Installed-Size: ${installedSizeKb}`,
    'Maintainer: Ishant Sharma <https://github.com/ursishant/airbridge>',
    'Homepage: https://github.com/ursishant/airbridge',
    'Description: Open-source local Wi-Fi file transfer, folder beaming, and clipboard sync',
    ' AirBridge runs a local network file transfer host and unified CLI without',
    ' requiring Node.js. Devices on the same Wi-Fi connect in any browser or via',
    ' the airbridge command-line interface.',
    '',
  ].join('\n');

  fs.writeFileSync(path.join(debianDir, 'control'), controlContent, 'utf8');
  fs.chmodSync(debianDir, 0o755);

  execFileSync(
    'dpkg-deb',
    ['--build', '--root-owner-group', stageDir, debPath],
    {
      stdio: 'inherit',
    },
  );

  const debBytes = fs.readFileSync(debPath);
  const sha256 = crypto.createHash('sha256').update(debBytes).digest('hex');
  const sumsPath = path.join(resolvedOutDir, 'SHA256SUMS-linux-deb.txt');
  fs.writeFileSync(sumsPath, `${sha256}  ${debName}\n`, 'utf8');

  fs.rmSync(stageDir, { recursive: true, force: true });

  return {
    debName,
    debPath,
    sumsPath,
    sha256,
    size: debBytes.length,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const options = parseArgs(process.argv.slice(2));
  const result = buildDebPackage(options);
  console.log(
    `Built ${result.debName} (${(result.size / 1048576).toFixed(1)} MB), SHA-256: ${result.sha256}`,
  );
}
