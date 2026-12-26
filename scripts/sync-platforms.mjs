#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
    check: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      options.check = true;
    } else if (arg === '--root') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --root');
      }
      options.root = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/sync-platforms.mjs [--check] [--root <dir>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

export function syncPlatformsManifest(
  rootDir = DEFAULT_ROOT,
  { check = false } = {},
) {
  const sourcePath = path.join(rootDir, 'downloads', 'platforms.json');
  const destPath = path.join(rootDir, 'docs', 'platforms.json');

  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Missing source manifest: ${sourcePath}`);
  }

  const sourceContent = fs.readFileSync(sourcePath, 'utf8');
  // Validate JSON syntax before syncing
  JSON.parse(sourceContent);

  if (check) {
    if (!fs.existsSync(destPath)) {
      return { inSync: false, reason: 'docs/platforms.json does not exist' };
    }
    const destContent = fs.readFileSync(destPath, 'utf8');
    if (destContent !== sourceContent) {
      return {
        inSync: false,
        reason:
          'docs/platforms.json is out of sync with downloads/platforms.json',
      };
    }
    return { inSync: true, reason: null };
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, sourceContent, 'utf8');
  return { inSync: true, reason: null };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const result = syncPlatformsManifest(options.root, {
      check: options.check,
    });
    if (!result.inSync) {
      console.error(`Platform manifest check failed: ${result.reason}`);
      console.error(
        'Run "npm run sync:platforms" to update docs/platforms.json.',
      );
      process.exit(1);
    }
    console.log(
      options.check
        ? 'docs/platforms.json is in sync with downloads/platforms.json.'
        : 'Synced downloads/platforms.json -> docs/platforms.json.',
    );
  } catch (error) {
    console.error(`Platform manifest sync error: ${error.message}`);
    process.exit(1);
  }
}
