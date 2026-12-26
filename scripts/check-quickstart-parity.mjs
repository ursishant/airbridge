#!/usr/bin/env node
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');
const REQUIRED_OS_KEYS = [
  'macos-arm64',
  'macos-x64',
  'windows-x64',
  'linux-x64',
];

function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --root');
      }
      options.root = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/check-quickstart-parity.mjs [--root <dir>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function readRequiredFile(rootDir, relativePath) {
  const fullPath = path.join(rootDir, relativePath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Missing required file: ${relativePath}`);
  }
  return fs.readFileSync(fullPath, 'utf8');
}

export function parseDockerfileEnv(dockerfileText, key) {
  const logicalLines = [];
  let buffer = '';
  for (const rawLine of dockerfileText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!buffer && (!trimmed || trimmed.startsWith('#'))) {
      continue;
    }
    if (trimmed.endsWith('\\')) {
      buffer += `${trimmed.slice(0, -1).trim()} `;
    } else {
      buffer += trimmed;
      logicalLines.push(buffer.trim());
      buffer = '';
    }
  }
  if (buffer.trim()) {
    logicalLines.push(buffer.trim());
  }

  const keyPattern = new RegExp(
    `(?:^|\\s)${key}=(?:"([^"]+)"|'([^']+)'|(\\S+))`,
  );
  for (const line of logicalLines) {
    if (!/^ENV\s+/i.test(line)) {
      continue;
    }
    const envBody = line.replace(/^ENV\s+/i, '');
    const match = envBody.match(keyPattern);
    if (match) {
      return match[1] ?? match[2] ?? match[3];
    }
  }
  return null;
}

function isSingleShellCommand(code) {
  if (typeof code !== 'string' || code.trim() === '') {
    return false;
  }
  const lines = code.trim().split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) {
      return false;
    }
    if (i < lines.length - 1 && !line.endsWith('\\')) {
      return false;
    }
  }
  return true;
}

function loadQuickstartModule(rootDir) {
  const fullPath = path.join(rootDir, 'docs', 'quickstart-commands.js');
  if (!fs.existsSync(fullPath)) {
    throw new Error('Missing required file: docs/quickstart-commands.js');
  }
  const requireFromHere = createRequire(import.meta.url);
  const resolved = requireFromHere.resolve(fullPath);
  delete requireFromHere.cache[resolved];
  return requireFromHere(resolved);
}

export function verifyQuickstartParity(rootDir = DEFAULT_ROOT) {
  const checks = [];
  const addCheck = (name, ok, detail) => {
    checks.push({ name, ok: Boolean(ok), detail });
  };

  const pkg = JSON.parse(readRequiredFile(rootDir, 'package.json'));
  const version = typeof pkg.version === 'string' ? pkg.version.trim() : '';
  addCheck(
    'package.json metadata',
    Boolean(
      version && pkg.scripts?.setup && pkg.scripts?.start && pkg.bin?.airbridge,
    ),
    version
      ? `version=${version}, setup/start scripts and bin.airbridge present`
      : 'missing version, setup/start scripts, or bin.airbridge',
  );

  const dockerfileText = readRequiredFile(rootDir, 'Dockerfile');
  const uploadsDir = parseDockerfileEnv(
    dockerfileText,
    'AIRBRIDGE_UPLOADS_DIR',
  );
  addCheck(
    'Dockerfile AIRBRIDGE_UPLOADS_DIR',
    Boolean(uploadsDir),
    uploadsDir
      ? `parsed AIRBRIDGE_UPLOADS_DIR=${uploadsDir}`
      : 'could not find AIRBRIDGE_UPLOADS_DIR in Dockerfile',
  );

  const quickstart = loadQuickstartModule(rootDir);
  addCheck(
    'quickstart module exports',
    typeof quickstart?.buildQuickstartCommands === 'function' &&
      Array.isArray(quickstart?.STANDALONE_OS_KEYS),
    'docs/quickstart-commands.js exports buildQuickstartCommands and STANDALONE_OS_KEYS',
  );

  if (
    typeof quickstart?.buildQuickstartCommands !== 'function' ||
    !Array.isArray(quickstart?.STANDALONE_OS_KEYS)
  ) {
    const failures = checks.filter((c) => !c.ok);
    return { ok: false, checks, failures };
  }

  addCheck(
    'quickstart version parity',
    quickstart.QUICKSTART_VERSION === version,
    `quickstart=${quickstart.QUICKSTART_VERSION}, package.json=${version}`,
  );

  const hasAllOsKeys = REQUIRED_OS_KEYS.every((k) =>
    quickstart.STANDALONE_OS_KEYS.includes(k),
  );
  addCheck(
    'standalone OS coverage',
    hasAllOsKeys,
    `found [${quickstart.STANDALONE_OS_KEYS.join(', ')}]`,
  );

  for (const osKey of REQUIRED_OS_KEYS) {
    const cmds = quickstart.buildQuickstartCommands({
      ip: '192.168.1.10',
      port: '5050',
      pin: '4829',
      os: osKey,
    });
    const entry = cmds?.standalone;
    const code = entry?.code || '';
    const note = entry?.note || '';
    const ext = osKey === 'windows-x64' ? 'zip' : 'tar.xz';
    const expectedArchive = `AirBridge-v${version}-${osKey}.${ext}`;
    const otherOsKeys = REQUIRED_OS_KEYS.filter((other) => other !== osKey);
    const mixedOs = otherOsKeys.find((other) => code.includes(other));

    addCheck(
      `standalone (${osKey}) single-OS archive`,
      isSingleShellCommand(code) && code.includes(expectedArchive) && !mixedOs,
      mixedOs
        ? `mixed OS reference "${mixedOs}" found in ${osKey} command`
        : !isSingleShellCommand(code)
          ? 'must be a single copyable command without blank lines or comment headers'
          : code.includes(expectedArchive)
            ? `matches ${expectedArchive}`
            : `expected archive ${expectedArchive} in command`,
    );

    if (osKey === 'linux-x64') {
      const chmodIdx = code.indexOf('chmod +x');
      const runIdx = code.indexOf('./AirBridge-linux-x64');
      addCheck(
        'standalone (linux-x64) chmod +x',
        chmodIdx !== -1 && runIdx !== -1 && chmodIdx < runIdx,
        chmodIdx !== -1 && runIdx !== -1 && chmodIdx < runIdx
          ? 'chmod +x precedes ./AirBridge-linux-x64'
          : 'linux-x64 launcher must run chmod +x before ./AirBridge-linux-x64',
      );
    }

    if (osKey.startsWith('macos-')) {
      addCheck(
        `standalone (${osKey}) Gatekeeper note`,
        /gatekeeper/i.test(note),
        /gatekeeper/i.test(note)
          ? 'mentions macOS Gatekeeper approval'
          : 'missing macOS Gatekeeper note for unsigned binary',
      );
    }

    if (osKey === 'windows-x64') {
      addCheck(
        'standalone (windows-x64) SmartScreen note',
        /smartscreen/i.test(note),
        /smartscreen/i.test(note)
          ? 'mentions Windows SmartScreen approval'
          : 'missing Windows SmartScreen note for unsigned binary',
      );
    }
  }

  const sample = quickstart.buildQuickstartCommands({
    ip: '192.168.1.10',
    port: '5050',
    pin: '4829',
    os: 'macos-arm64',
  });

  const sourceCode = sample?.source?.code || '';
  const setupIdx = sourceCode.indexOf('npm run setup');
  const startIdx = sourceCode.indexOf('npm start');
  addCheck(
    'source launcher setup + start',
    isSingleShellCommand(sourceCode) &&
      setupIdx !== -1 &&
      startIdx !== -1 &&
      setupIdx < startIdx,
    isSingleShellCommand(sourceCode) &&
      setupIdx !== -1 &&
      startIdx !== -1 &&
      setupIdx < startIdx
      ? 'single command runs npm run setup before npm start'
      : 'source launcher must be a single command running npm run setup before npm start',
  );

  const dockerCode = sample?.docker?.code || '';
  const mountsUploadsDir = Boolean(
    uploadsDir && dockerCode.includes(`:${uploadsDir}`),
  );
  const usesLegacyAppUploads = dockerCode.includes('/app/uploads');
  const usesHostNetwork = /--network(?:=|\s+)host\b/.test(dockerCode);
  const mapsPort5050 = /-p\s+5050:5050\b/.test(dockerCode);
  addCheck(
    'docker launcher uploads volume & cross-platform ports',
    isSingleShellCommand(dockerCode) &&
      mountsUploadsDir &&
      !usesLegacyAppUploads &&
      !usesHostNetwork &&
      mapsPort5050,
    !isSingleShellCommand(dockerCode)
      ? 'docker launcher must be a single command'
      : usesLegacyAppUploads
        ? `docker launcher mounts legacy /app/uploads instead of ${uploadsDir}`
        : !mountsUploadsDir
          ? `docker launcher does not mount Dockerfile AIRBRIDGE_UPLOADS_DIR (${uploadsDir})`
          : usesHostNetwork
            ? 'docker launcher must not default to Linux-only --network host'
            : !mapsPort5050
              ? 'docker launcher must map port 5050:5050'
              : `mounts :${uploadsDir} with cross-platform port mapping`,
  );

  const cliCode = sample?.cli?.code || '';
  const installMatch = cliCode.match(
    /\b(npm link|npx\s+|node\s+bin\/airbridge\.js)\b/,
  );
  const airbridgeCmdIdx = cliCode.search(/\bairbridge\s+\w+/);
  const cliHasPrerequisite =
    Boolean(installMatch) &&
    (airbridgeCmdIdx === -1 || installMatch.index < airbridgeCmdIdx);
  addCheck(
    'cli launcher install prerequisite',
    isSingleShellCommand(cliCode) && cliHasPrerequisite,
    !isSingleShellCommand(cliCode)
      ? 'cli launcher must be a single command'
      : cliHasPrerequisite
        ? `includes "${installMatch[0].trim()}" prerequisite`
        : 'cli launcher must include npm link, npx, or node bin/airbridge.js before running airbridge',
  );

  const composeText = readRequiredFile(rootDir, 'docker-compose.yml');
  addCheck(
    'docker-compose.yml uploads volume parity',
    Boolean(uploadsDir && composeText.includes(`:${uploadsDir}`)),
    uploadsDir && composeText.includes(`:${uploadsDir}`)
      ? `docker-compose.yml mounts :${uploadsDir}`
      : `docker-compose.yml missing :${uploadsDir} volume mount`,
  );

  const readmeText = readRequiredFile(rootDir, 'README.md');
  addCheck(
    'README.md quickstart contract parity',
    Boolean(
      uploadsDir &&
      readmeText.includes('npm run setup') &&
      readmeText.includes(uploadsDir),
    ),
    uploadsDir &&
      readmeText.includes('npm run setup') &&
      readmeText.includes(uploadsDir)
      ? `README.md references npm run setup and ${uploadsDir}`
      : `README.md must reference npm run setup and ${uploadsDir}`,
  );

  const failures = checks.filter((c) => !c.ok);
  return {
    ok: failures.length === 0,
    checks,
    failures,
  };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = verifyQuickstartParity(options.root);

  console.log('Checking landing-page quickstart parity:');
  for (const check of result.checks) {
    const status = check.ok ? 'OK' : 'FAIL';
    console.log(`  [${status}] ${check.name}: ${check.detail}`);
  }

  if (!result.ok) {
    console.error(
      `\nQuickstart parity check failed (${result.failures.length} issue(s)).`,
    );
    process.exit(1);
  }

  console.log(`\nAll ${result.checks.length} quickstart parity checks passed.`);
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  try {
    main();
  } catch (error) {
    console.error(`Quickstart parity check error: ${error.message}`);
    process.exit(1);
  }
}
