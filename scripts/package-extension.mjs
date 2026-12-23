#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const EXCLUDED_NAMES = new Set([
  'install-host-macos.command',
  '.DS_Store',
  '.AppleDouble',
  '.LSOverride',
]);

const VALID_TARGETS = new Set(['chrome', 'firefox', 'all']);
const FIREFOX_GECKO_ID = 'airbridge@airbridge.local';
const FIREFOX_STRICT_MIN_VERSION = '109.0';

function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
    outDir: null,
    version: null,
    target: 'chrome',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--version') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --version');
      }
      options.version = argv[++i];
    } else if (arg === '--out-dir') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --out-dir');
      }
      options.outDir = path.resolve(argv[++i]);
    } else if (arg === '--root') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --root');
      }
      options.root = path.resolve(argv[++i]);
    } else if (arg === '--target') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --target');
      }
      options.target = argv[++i].toLowerCase();
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/package-extension.mjs [--target chrome|firefox|all] [--version X.Y.Z] [--out-dir <dir>] [--root <dir>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!VALID_TARGETS.has(options.target)) {
    throw new Error(
      `Invalid --target value "${options.target}". Expected chrome, firefox, or all.`,
    );
  }

  if (!options.outDir) {
    options.outDir = path.join(options.root, 'dist');
  }

  return options;
}

function buildFirefoxManifest(chromeManifest) {
  const manifest = structuredClone(chromeManifest);
  delete manifest.key;
  delete manifest.minimum_chrome_version;
  manifest.background = {
    scripts: ['clipboard-client.js', 'background.js'],
  };
  manifest.browser_specific_settings = {
    gecko: {
      id: FIREFOX_GECKO_ID,
      strict_min_version: FIREFOX_STRICT_MIN_VERSION,
    },
  };
  return manifest;
}

function resolveVersion(options) {
  if (options.version) {
    return options.version.replace(/^v/, '');
  }
  if (
    process.env.GITHUB_REF_NAME &&
    process.env.GITHUB_REF_NAME.startsWith('v')
  ) {
    return process.env.GITHUB_REF_NAME.slice(1);
  }
  const manifestPath = path.join(options.root, 'extension', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (typeof manifest.version !== 'string' || manifest.version.trim() === '') {
    throw new Error('Missing version in extension/manifest.json');
  }
  return manifest.version.trim();
}

function copyExtensionFiles(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs
    .readdirSync(srcDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (EXCLUDED_NAMES.has(entry.name) || entry.name.startsWith('._')) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyExtensionFiles(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function packageTarget({
  target,
  version,
  extensionDir,
  templatePath,
  outDir,
  chromeManifest,
}) {
  const folderName =
    target === 'firefox'
      ? `AirBridge-Extension-v${version}-firefox`
      : `AirBridge-Extension-v${version}`;
  const archiveName = `${folderName}.zip`;
  const zipPath = path.join(outDir, archiveName);

  fs.rmSync(zipPath, { force: true });

  const stagingRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), `airbridge-ext-${target}-`),
  );
  try {
    const stagedFolder = path.join(stagingRoot, folderName);
    copyExtensionFiles(extensionDir, stagedFolder);

    if (target === 'firefox') {
      const firefoxManifest = buildFirefoxManifest(chromeManifest);
      fs.writeFileSync(
        path.join(stagedFolder, 'manifest.json'),
        JSON.stringify(firefoxManifest, null, 2) + '\n',
        'utf8',
      );
    }

    const template = fs.readFileSync(templatePath, 'utf8');
    const installText = template.replaceAll('{{VERSION}}', version);
    fs.writeFileSync(
      path.join(stagedFolder, 'INSTALL.txt'),
      installText,
      'utf8',
    );

    execFileSync('zip', ['-r', '-q', zipPath, folderName], {
      cwd: stagingRoot,
      stdio: 'inherit',
    });
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }

  const zipBytes = fs.readFileSync(zipPath);
  const sha256 = crypto.createHash('sha256').update(zipBytes).digest('hex');

  console.log(`Packaged ${archiveName} (${zipBytes.length} bytes)`);
  console.log(`  Archive:   ${zipPath}`);
  console.log(`  SHA-256:   ${sha256}`);

  return { archiveName, zipPath, sha256 };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const version = resolveVersion(options);

  const extensionDir = path.join(options.root, 'extension');
  const manifestPath = path.join(extensionDir, 'manifest.json');
  const dashboardJs = path.join(extensionDir, 'assets', 'dashboard.js');
  const dashboardCss = path.join(extensionDir, 'assets', 'dashboard.css');
  const templatePath = path.join(
    options.root,
    'scripts',
    'INSTALL.txt.template',
  );

  for (const requiredFile of [
    manifestPath,
    dashboardJs,
    dashboardCss,
    templatePath,
  ]) {
    if (!fs.existsSync(requiredFile)) {
      throw new Error(
        `Required file not found: ${path.relative(options.root, requiredFile)}. Run "npm run build:extension" first.`,
      );
    }
  }

  const chromeManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const targets =
    options.target === 'all' ? ['chrome', 'firefox'] : [options.target];

  fs.mkdirSync(options.outDir, { recursive: true });
  const results = targets.map((target) =>
    packageTarget({
      target,
      version,
      extensionDir,
      templatePath,
      outDir: options.outDir,
      chromeManifest,
    }),
  );

  const checksumsPath = path.join(options.outDir, 'SHA256SUMS.txt');
  const checksumLines = results
    .map((entry) => `${entry.sha256}  ${entry.archiveName}\n`)
    .join('');
  fs.writeFileSync(checksumsPath, checksumLines, 'utf8');
  console.log(`  Checksums: ${checksumsPath}`);
}

try {
  main();
} catch (error) {
  console.error(`Extension packaging failed: ${error.message}`);
  process.exit(1);
}
