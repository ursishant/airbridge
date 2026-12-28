#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const SUITE_FILE_PATTERN = /\.(?:test|audit)\.mjs$/;
const SCRIPT_SUITE_REF_PATTERN =
  /(?:\.\/)?test\/([A-Za-z0-9._-]+\.(?:test|audit)\.mjs)/g;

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
        'Usage: node scripts/check-playwright-wiring.mjs [--root <dir>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function getIndent(line) {
  let indent = 0;
  while (indent < line.length && line[indent] === ' ') {
    indent += 1;
  }
  return indent;
}

function findBlockRange(lines, startIndex, endIndex, parentIndent, key) {
  const keyPattern = new RegExp(`^${key}\\s*:(.*)$`);
  for (let i = startIndex; i < endIndex; i += 1) {
    const cleaned = stripYamlComment(lines[i]);
    if (cleaned.trim() === '') {
      continue;
    }
    const indent = getIndent(cleaned);
    if (indent <= parentIndent) {
      return null;
    }
    const trimmed = cleaned.trim();
    const match = trimmed.match(keyPattern);
    if (match) {
      let blockEnd = endIndex;
      for (let j = i + 1; j < endIndex; j += 1) {
        const nextCleaned = stripYamlComment(lines[j]);
        if (nextCleaned.trim() === '') {
          continue;
        }
        if (getIndent(nextCleaned) <= indent) {
          blockEnd = j;
          break;
        }
      }
      return {
        lineIndex: i,
        indent,
        inlineValue: match[1].trim(),
        endIndex: blockEnd,
      };
    }
  }
  return null;
}

function parseContrastAuditMatrix(workflowContent) {
  const lines = workflowContent.split(/\r?\n/);

  const jobsBlock = findBlockRange(lines, 0, lines.length, -1, 'jobs');
  if (!jobsBlock) {
    throw new Error('Could not locate "jobs:" in .github/workflows/ci.yml');
  }

  const contrastBlock = findBlockRange(
    lines,
    jobsBlock.lineIndex + 1,
    jobsBlock.endIndex,
    jobsBlock.indent,
    'contrast',
  );
  if (!contrastBlock) {
    throw new Error(
      'Could not locate "jobs.contrast" in .github/workflows/ci.yml',
    );
  }

  const strategyBlock = findBlockRange(
    lines,
    contrastBlock.lineIndex + 1,
    contrastBlock.endIndex,
    contrastBlock.indent,
    'strategy',
  );
  if (!strategyBlock) {
    throw new Error(
      'Could not locate "jobs.contrast.strategy" in .github/workflows/ci.yml',
    );
  }

  const matrixBlock = findBlockRange(
    lines,
    strategyBlock.lineIndex + 1,
    strategyBlock.endIndex,
    strategyBlock.indent,
    'matrix',
  );
  if (!matrixBlock) {
    throw new Error(
      'Could not locate "jobs.contrast.strategy.matrix" in .github/workflows/ci.yml',
    );
  }

  const auditBlock = findBlockRange(
    lines,
    matrixBlock.lineIndex + 1,
    matrixBlock.endIndex,
    matrixBlock.indent,
    'audit',
  );
  if (!auditBlock) {
    throw new Error(
      'Could not locate "jobs.contrast.strategy.matrix.audit" in .github/workflows/ci.yml',
    );
  }

  if (auditBlock.inlineValue.startsWith('[')) {
    const closeIdx = auditBlock.inlineValue.lastIndexOf(']');
    if (closeIdx === -1) {
      throw new Error(
        'Malformed inline sequence for "jobs.contrast.strategy.matrix.audit"',
      );
    }
    const inner = auditBlock.inlineValue.slice(1, closeIdx);
    return inner
      .split(',')
      .map((item) => unquoteYamlScalar(item))
      .filter(Boolean);
  }

  const entries = [];
  for (let i = auditBlock.lineIndex + 1; i < auditBlock.endIndex; i += 1) {
    const cleaned = stripYamlComment(lines[i]);
    if (cleaned.trim() === '') {
      continue;
    }
    if (getIndent(cleaned) <= auditBlock.indent) {
      break;
    }
    const match = cleaned.trim().match(/^-\s+(.+)$/);
    if (match) {
      const value = unquoteYamlScalar(match[1]);
      if (value) {
        entries.push(value);
      }
    }
  }

  return entries;
}

function collectSuiteFiles(rootDir) {
  const testDir = path.join(rootDir, 'frontend', 'test');
  if (!fs.existsSync(testDir)) {
    throw new Error('Missing directory: frontend/test');
  }
  return fs
    .readdirSync(testDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && SUITE_FILE_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function readFrontendScripts(rootDir) {
  const pkgPath = path.join(rootDir, 'frontend', 'package.json');
  if (!fs.existsSync(pkgPath)) {
    throw new Error('Missing manifest: frontend/package.json');
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (!pkg.scripts || typeof pkg.scripts !== 'object') {
    throw new Error('Missing "scripts" object in frontend/package.json');
  }
  return pkg.scripts;
}

function checkPlaywrightWiring(rootDir) {
  const suiteFiles = collectSuiteFiles(rootDir);
  const suiteSet = new Set(suiteFiles);
  const scripts = readFrontendScripts(rootDir);

  const workflowPath = path.join(rootDir, '.github', 'workflows', 'ci.yml');
  if (!fs.existsSync(workflowPath)) {
    throw new Error('Missing workflow: .github/workflows/ci.yml');
  }
  const workflowContent = fs.readFileSync(workflowPath, 'utf8');
  const matrixEntries = parseContrastAuditMatrix(workflowContent);
  const matrixSet = new Set(matrixEntries);

  const referencedSuites = new Set();
  const playwrightScripts = [];
  const missingSuiteRefs = [];

  for (const [scriptName, command] of Object.entries(scripts)) {
    if (!scriptName.startsWith('test:') || typeof command !== 'string') {
      continue;
    }
    const refs = [...command.matchAll(SCRIPT_SUITE_REF_PATTERN)].map(
      (match) => match[1],
    );
    if (refs.length === 0) {
      continue;
    }
    playwrightScripts.push(scriptName);
    for (const ref of refs) {
      referencedSuites.add(ref);
      if (!suiteSet.has(ref)) {
        missingSuiteRefs.push({ scriptName, file: ref });
      }
    }
  }

  const unwiredSuites = suiteFiles.filter(
    (file) => !referencedSuites.has(file),
  );
  const missingMatrixLegs = playwrightScripts
    .map((scriptName) => ({
      scriptName,
      auditKey: scriptName.slice('test:'.length),
    }))
    .filter(({ auditKey }) => !matrixSet.has(auditKey));

  const playwrightAuditKeys = new Set(
    playwrightScripts.map((scriptName) => scriptName.slice('test:'.length)),
  );
  const unmatchedMatrixLegs = matrixEntries.filter(
    (auditKey) => !playwrightAuditKeys.has(auditKey),
  );

  return {
    suiteCount: suiteFiles.length,
    playwrightScriptCount: playwrightScripts.length,
    matrixCount: matrixEntries.length,
    unwiredSuites,
    missingSuiteRefs,
    missingMatrixLegs,
    unmatchedMatrixLegs,
  };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = checkPlaywrightWiring(options.root);

  const errors = [];
  if (result.unwiredSuites.length > 0) {
    errors.push(
      `Unwired Playwright suite(s) in frontend/test/ not referenced by any "test:*" script in frontend/package.json:\n${result.unwiredSuites
        .map((file) => `  - frontend/test/${file}`)
        .join('\n')}`,
    );
  }

  if (result.missingSuiteRefs.length > 0) {
    errors.push(
      `Missing suite file(s) referenced in frontend/package.json:\n${result.missingSuiteRefs
        .map(
          ({ scriptName, file }) =>
            `  - "${scriptName}" references missing frontend/test/${file}`,
        )
        .join('\n')}`,
    );
  }

  if (result.missingMatrixLegs.length > 0) {
    errors.push(
      `Playwright script(s) in frontend/package.json missing from jobs.contrast.strategy.matrix.audit in .github/workflows/ci.yml:\n${result.missingMatrixLegs
        .map(
          ({ scriptName, auditKey }) =>
            `  - "${scriptName}" (expected matrix entry "${auditKey}")`,
        )
        .join('\n')}`,
    );
  }

  if (result.unmatchedMatrixLegs.length > 0) {
    errors.push(
      `Matrix entry/entries in .github/workflows/ci.yml without a matching Playwright "test:*" script in frontend/package.json:\n${result.unmatchedMatrixLegs
        .map((auditKey) => `  - "${auditKey}" (expected "test:${auditKey}")`)
        .join('\n')}`,
    );
  }

  if (errors.length > 0) {
    console.error('Playwright wiring check failed:\n');
    console.error(errors.join('\n\n'));
    process.exit(1);
  }

  console.log(
    `Playwright wiring check passed: ${result.suiteCount} suite(s) wired across ${result.playwrightScriptCount} frontend script(s) and ${result.matrixCount} CI contrast matrix leg(s).`,
  );
}

try {
  main();
} catch (error) {
  console.error(`Playwright wiring check error: ${error.message}`);
  process.exit(1);
}
