import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(FRONTEND_ROOT, '..');
const TEST_DIR = path.join(FRONTEND_ROOT, 'test');
const PACKAGE_JSON_PATH = path.join(FRONTEND_ROOT, 'package.json');
const CI_WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml');

const SUITE_FILE_PATTERN = /\.(?:test|audit)\.mjs$/;
const MJS_REF_TEST_PATTERN = /\btest\/[A-Za-z0-9._-]+\.mjs\b/;
const MJS_REF_MATCH_PATTERN = /\btest\/[A-Za-z0-9._-]+\.mjs\b/g;

function listCommittedBrowserSuites(): string[] {
  return fs
    .readdirSync(TEST_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && SUITE_FILE_PATTERN.test(entry.name))
    .map((entry) => `test/${entry.name}`)
    .sort();
}

function readFrontendScripts(): Record<string, string> {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
    scripts?: Record<string, string>;
  };
  assert.ok(pkg.scripts && typeof pkg.scripts === 'object', 'Expected scripts block in frontend/package.json');
  return pkg.scripts;
}

function getPlaywrightTestScripts(scripts: Record<string, string>): Array<[string, string]> {
  return Object.entries(scripts)
    .filter(([name, command]) => name.startsWith('test:') && MJS_REF_TEST_PATTERN.test(command))
    .sort(([a], [b]) => a.localeCompare(b));
}

async function collectRegisteredSuitesFromScripts(
  playwrightScripts: Array<[string, string]>,
): Promise<Map<string, string[]>> {
  const suiteToSources = new Map<string, string[]>();

  const recordSuite = (suiteRelPath: string, source: string) => {
    const existing = suiteToSources.get(suiteRelPath) ?? [];
    existing.push(source);
    suiteToSources.set(suiteRelPath, existing);
  };

  for (const [scriptName, command] of playwrightScripts) {
    const refs = command.match(MJS_REF_MATCH_PATTERN) ?? [];
    for (const ref of refs) {
      if (SUITE_FILE_PATTERN.test(ref)) {
        recordSuite(ref, `frontend/package.json (${scriptName})`);
        continue;
      }

      const runnerAbsPath = path.join(FRONTEND_ROOT, ref);
      assert.ok(
        fs.existsSync(runnerAbsPath),
        `Playwright script "${scriptName}" in frontend/package.json references missing runner "${ref}".`,
      );

      const runnerModule = (await import(pathToFileURL(runnerAbsPath).href)) as Record<
        string,
        unknown
      >;
      for (const [exportName, exportValue] of Object.entries(runnerModule)) {
        if (!Array.isArray(exportValue)) {
          continue;
        }
        const suiteEntries = exportValue.filter(
          (item): item is string => typeof item === 'string' && SUITE_FILE_PATTERN.test(item),
        );
        for (const suite of suiteEntries) {
          recordSuite(suite, `${ref} (${exportName} via ${scriptName})`);
        }
      }
    }
  }

  return suiteToSources;
}

function extractContrastMatrixAudits(ciYaml: string): string[] {
  const lines = ciYaml.split(/\r?\n/);
  const contrastStart = lines.findIndex((line) => /^  contrast:\s*$/.test(line));
  assert.notEqual(
    contrastStart,
    -1,
    'Could not locate "contrast" job in .github/workflows/ci.yml.',
  );

  let contrastEnd = lines.length;
  for (let i = contrastStart + 1; i < lines.length; i += 1) {
    if (/^  [A-Za-z0-9_-]+:\s*$/.test(lines[i])) {
      contrastEnd = i;
      break;
    }
  }

  const contrastBlock = lines.slice(contrastStart, contrastEnd);
  for (let i = 0; i < contrastBlock.length; i += 1) {
    const line = contrastBlock[i].replace(/#.*$/, '');
    const inlineMatch = line.match(/^\s*audit:\s*\[([^\]]*)\]\s*$/);
    if (inlineMatch) {
      return inlineMatch[1]
        .split(',')
        .map((entry) => entry.trim().replace(/^['"]|['"]$/g, ''))
        .filter((entry) => entry.length > 0);
    }

    const blockMatch = line.match(/^(\s*)audit:\s*$/);
    if (blockMatch) {
      const baseIndent = blockMatch[1].length;
      const items: string[] = [];
      for (let j = i + 1; j < contrastBlock.length; j += 1) {
        const raw = contrastBlock[j].replace(/#.*$/, '');
        if (raw.trim() === '') {
          continue;
        }
        const itemMatch = raw.match(/^(\s*)-\s+(.+?)\s*$/);
        if (!itemMatch || itemMatch[1].length <= baseIndent) {
          break;
        }
        items.push(itemMatch[2].replace(/^['"]|['"]$/g, ''));
      }
      return items;
    }
  }

  assert.fail('Could not locate "matrix.audit" entries under the "contrast" job in .github/workflows/ci.yml.');
}

describe('Playwright browser suite CI registration guard', () => {
  it('registers every frontend/test/*.test.mjs and *.audit.mjs file in package.json or a registered runner', async () => {
    const committedSuites = listCommittedBrowserSuites();
    assert.ok(committedSuites.length > 0, 'Expected at least one Playwright suite under frontend/test/');

    const scripts = readFrontendScripts();
    const playwrightScripts = getPlaywrightTestScripts(scripts);
    const registeredSuites = await collectRegisteredSuitesFromScripts(playwrightScripts);

    const unregistered = committedSuites.filter((suite) => !registeredSuites.has(suite));
    assert.deepEqual(
      unregistered,
      [],
      `Found unregistered Playwright suite(s): ${unregistered.join(', ')}. ` +
        'Register each suite in a "test:*" script in frontend/package.json or in a registered runner array ' +
        '(such as frontend/test/run-browser-flows.mjs or frontend/test/run-a11y-flows.mjs).',
    );

    const missingOnDisk = [...registeredSuites.keys()]
      .filter((suite) => !fs.existsSync(path.join(FRONTEND_ROOT, suite)))
      .sort();
    assert.deepEqual(
      missingOnDisk,
      [],
      `Found registered Playwright suite(s) missing on disk: ${missingOnDisk.join(', ')}.`,
    );
  });

  it('includes every Playwright test:* script from frontend/package.json in the CI contrast matrix', () => {
    const scripts = readFrontendScripts();
    const playwrightScripts = getPlaywrightTestScripts(scripts);
    const ciYaml = fs.readFileSync(CI_WORKFLOW_PATH, 'utf8');
    const matrixAudits = extractContrastMatrixAudits(ciYaml);
    const matrixSet = new Set(matrixAudits);

    const missingFromCi = playwrightScripts
      .map(([name]) => name)
      .filter((scriptName) => !matrixSet.has(scriptName.slice('test:'.length)));

    assert.deepEqual(
      missingFromCi,
      [],
      `Playwright script(s) in frontend/package.json missing from .github/workflows/ci.yml contrast matrix: ` +
        `${missingFromCi.join(', ')}. Add the script suffix(es) to jobs.contrast.strategy.matrix.audit.`,
    );

    const missingFromPackageJson = matrixAudits
      .map((audit) => `test:${audit}`)
      .filter((scriptName) => !(scriptName in scripts));

    assert.deepEqual(
      missingFromPackageJson,
      [],
      `CI contrast matrix entry/entries in .github/workflows/ci.yml have no matching script in frontend/package.json: ` +
        `${missingFromPackageJson.join(', ')}.`,
    );
  });

  it('validates run-browser-flows.mjs concurrency parsing and suite exports', async () => {
    const runnerPath = path.join(TEST_DIR, 'run-browser-flows.mjs');
    const runner = (await import(pathToFileURL(runnerPath).href)) as {
      BROWSER_FLOW_SUITES: string[];
      DEFAULT_CONCURRENCY: number;
      parseConcurrency: (rawValue: unknown, suiteCount?: number) => number;
    };

    assert.deepEqual(runner.BROWSER_FLOW_SUITES, [
      'test/directDropBatchSession.test.mjs',
      'test/directDropRelayRace.test.mjs',
      'test/saveFolderPicker.test.mjs',
    ]);
    assert.equal(runner.parseConcurrency(undefined), Math.min(runner.DEFAULT_CONCURRENCY, 3));
    assert.equal(runner.parseConcurrency('1'), 1);
    assert.equal(runner.parseConcurrency('10', 3), 3);
    assert.throws(() => runner.parseConcurrency('0'), /Invalid BROWSER_FLOWS_CONCURRENCY/);
    assert.throws(() => runner.parseConcurrency('abc'), /Invalid BROWSER_FLOWS_CONCURRENCY/);
  });
});
