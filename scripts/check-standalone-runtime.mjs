#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');
const MANIFEST_RELATIVE_PATH = path.join(
  'scripts',
  'standalone-node-runtime.json',
);

const NODE_20_VERSION_PATTERN = /^20\.\d+\.\d+$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const REQUIRED_ARCHIVE_KEYS = [
  'darwin-arm64.tar.xz',
  'darwin-x64.tar.xz',
  'linux-x64.tar.xz',
  'win-x64.zip',
];

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
    file: null,
    rootProvided: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --root');
      }
      options.root = path.resolve(argv[++i]);
      options.rootProvided = true;
    } else if (arg === '--file') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --file');
      }
      options.file = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/check-standalone-runtime.mjs [--root <dir> | --file <path>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.rootProvided && options.file !== null) {
    throw new Error('Specify either --root or --file, not both');
  }

  return options;
}

function readManifest(manifestPath) {
  let rawContent;
  try {
    rawContent = fs.readFileSync(manifestPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new Error(`Missing manifest: ${manifestPath}`);
    }
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawContent);
  } catch (error) {
    throw new Error(`Invalid JSON in ${manifestPath}: ${error.message}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Manifest root must be a JSON object: ${manifestPath}`);
  }

  return parsed;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const manifestPath =
    options.file ?? path.join(options.root, MANIFEST_RELATIVE_PATH);
  const manifest = readManifest(manifestPath);

  const errors = [];

  const version = manifest.version;
  const hasValidVersion =
    typeof version === 'string' && NODE_20_VERSION_PATTERN.test(version);
  if (!hasValidVersion) {
    errors.push(
      `Invalid "version": found ${JSON.stringify(version)}, expected a Node 20.x.y version (e.g. "20.20.2")`,
    );
  }

  const archives = manifest.archives;
  if (!isPlainObject(archives)) {
    errors.push('Missing or invalid "archives" object');
  }

  const results = [];
  if (isPlainObject(archives)) {
    for (const key of REQUIRED_ARCHIVE_KEYS) {
      const entryErrors = [];
      if (!Object.prototype.hasOwnProperty.call(archives, key)) {
        entryErrors.push(`missing archive entry "${key}"`);
      } else {
        const entry = archives[key];
        if (!isPlainObject(entry)) {
          entryErrors.push(`archive entry "${key}" must be an object`);
        } else {
          if (hasValidVersion) {
            const expectedFilename = `node-v${version}-${key}`;
            if (entry.filename !== expectedFilename) {
              entryErrors.push(
                `filename mismatch for "${key}": found ${JSON.stringify(entry.filename)}, expected "${expectedFilename}"`,
              );
            }
          } else if (
            typeof entry.filename !== 'string' ||
            entry.filename.length === 0
          ) {
            entryErrors.push(`missing or invalid "filename" for "${key}"`);
          }

          if (
            typeof entry.sha256 !== 'string' ||
            !SHA256_HEX_PATTERN.test(entry.sha256)
          ) {
            entryErrors.push(
              `invalid "sha256" for "${key}": must be a 64-character lowercase hexadecimal digest`,
            );
          }
        }
      }

      results.push({ key, ok: entryErrors.length === 0 });
      errors.push(...entryErrors);
    }

    const requiredSet = new Set(REQUIRED_ARCHIVE_KEYS);
    for (const key of Object.keys(archives)) {
      if (!requiredSet.has(key)) {
        errors.push(`Unexpected archive key "${key}"`);
      }
    }
  }

  console.log(
    `Checking standalone Node runtime manifest (${manifestPath}) for Node ${hasValidVersion ? version : '<invalid>'}:`,
  );
  for (const entry of results) {
    const status = entry.ok ? 'OK' : 'INVALID';
    console.log(`  [${status}] ${entry.key}`);
  }

  if (errors.length > 0) {
    console.error('\nStandalone Node runtime manifest validation failed:');
    for (const message of errors) {
      console.error(`  - ${message}`);
    }
    process.exit(1);
  }

  console.log(
    `\nStandalone Node runtime manifest is valid for Node v${version} (${REQUIRED_ARCHIVE_KEYS.length} targets).`,
  );
}

try {
  main();
} catch (error) {
  console.error(`Standalone runtime check error: ${error.message}`);
  process.exit(1);
}
