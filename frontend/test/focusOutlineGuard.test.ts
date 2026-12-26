import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../src');

/**
 * Matches any Tailwind `outline-none` utility token, including variant-prefixed
 * forms such as `focus:outline-none` or `focus-visible:outline-none`.
 */
const OUTLINE_NONE_PATTERN = /(?<![A-Za-z0-9_-])(?:[a-z0-9-]+:)*outline-none(?![A-Za-z0-9_-])/;

/**
 * Companion focus indicator utilities that legitimately replace a suppressed
 * native outline on the same class expression.
 */
const FOCUS_RING_REPLACEMENT_PATTERN =
  /(?<![A-Za-z0-9_-])(?:(?:(?:dark:)?(?:focus-visible|focus):)?ring-(?:[1248]|\[)|ab-focus-inset|INTERACTIVE_FOCUS_RING_CLASS|INTERACTIVE_FOCUS_RING_INSET_CLASS)(?![A-Za-z0-9_-])/;

interface AllowlistEntry {
  file: string;
  linePattern: RegExp;
  reason: string;
}

/**
 * Narrowly scoped allowlist for intentional programmatic focus containers
 * (`tabIndex={-1}` modal shells and `<main>` landmarks) and inline-styled
 * edit-mode inputs that supply an explicit high-contrast border/shadow ring.
 *
 * Each entry matches a specific pattern so any newly introduced bare
 * `outline-none` elsewhere in the same file is still caught.
 */
const ALLOWLIST: ReadonlyArray<AllowlistEntry> = [
  {
    file: 'components/AccessibleModal.tsx',
    linePattern: /(?:relative z-10 outline-none|ab-modal outline-none)/,
    reason: 'Programmatic tabIndex=-1 dialog shell container',
  },
  {
    file: 'components/LoadingShells.tsx',
    linePattern: /(?:flex flex-col outline-none shadow-2xl|ab-modal outline-none)/,
    reason: 'Programmatic tabIndex=-1 modal/drawer loading shell container',
  },
  {
    file: 'RoomDashboardApp.tsx',
    linePattern: /ab-main-container.*focus:outline-none/,
    reason: 'Programmatic tabIndex=-1 main landmark skip-link target',
  },
  {
    file: 'components/VaultInlineRenameForm.tsx',
    linePattern: /rounded-(?:md|lg) text-xs.*font-medium outline-none w-full/,
    reason: 'Auto-focused inline rename input with explicit inline accent border and box-shadow ring',
  },
];

interface Violation {
  file: string;
  line: number;
  snippet: string;
}

function listSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listSourceFiles(fullPath));
    } else if (/\.(ts|tsx|css|js|jsx|html)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function isAllowlisted(relativeFile: string, lineText: string): boolean {
  const normalized = relativeFile.split(path.sep).join('/');
  return ALLOWLIST.some(
    (entry) => entry.file === normalized && entry.linePattern.test(lineText)
  );
}

function findUnapprovedOutlineNoneUsages(content: string, relativeFile: string): Violation[] {
  const violations: Violation[] = [];
  const lines = content.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index];
    if (!OUTLINE_NONE_PATTERN.test(lineText)) {
      continue;
    }
    if (FOCUS_RING_REPLACEMENT_PATTERN.test(lineText)) {
      continue;
    }
    if (isAllowlisted(relativeFile, lineText)) {
      continue;
    }
    violations.push({
      file: relativeFile.split(path.sep).join('/'),
      line: index + 1,
      snippet: lineText.trim(),
    });
  }

  return violations;
}

describe('focus outline regression guard (WCAG 2.2 SC 2.4.7 / Failure F78)', () => {
  it('blocks unapproved outline-none usages without a focus ring replacement across frontend/src/', () => {
    const violations: Violation[] = [];

    for (const filePath of listSourceFiles(SRC_DIR)) {
      const relativeFile = path.relative(SRC_DIR, filePath);
      const content = fs.readFileSync(filePath, 'utf8');
      violations.push(...findUnapprovedOutlineNoneUsages(content, relativeFile));
    }

    assert.deepEqual(
      violations,
      [],
      [
        'Found unapproved outline-none usage(s) without a focus ring utility in frontend/src/:',
        ...violations.map(
          (v) =>
            `  - ${v.file}:${v.line}: ${v.snippet}\n` +
            '    -> Remove outline-none and use INTERACTIVE_FOCUS_RING_INSET_CLASS (ab-focus-inset) or pair with focus-visible:ring-*'
        ),
      ].join('\n')
    );
  });

  it('catches bare outline-none and border-only focus while allowing ring replacements and allowlisted containers', () => {
    const badSample = [
      '<input className="w-full h-8 rounded-xl border outline-none focus-visible:border-[var(--focus-ring)]" />',
      '<select className="appearance-none bg-transparent outline-none cursor-pointer" />',
      '<button className="px-3 py-1 focus:outline-none" />',
      '<button className="px-3 py-1 focus-visible:outline-none hover:bg-black/5" />',
    ].join('\n');

    const badMatches = findUnapprovedOutlineNoneUsages(badSample, 'components/Example.tsx');
    assert.deepEqual(
      badMatches.map((m) => m.line),
      [1, 2, 3, 4]
    );

    const goodSample = [
      '<button className="px-3 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]" />',
      '<a className="focus:outline-none focus:ring-2 focus:ring-[#3B82F6]" />',
      '<input className="ab-focus-inset rounded-xl border" />',
      '<button className={`w-full ${INTERACTIVE_FOCUS_RING_INSET_CLASS}`} />',
    ].join('\n');

    assert.deepEqual(findUnapprovedOutlineNoneUsages(goodSample, 'components/Example.tsx'), []);

    // Allowlist entry exempts only the matching programmatic container line, not arbitrary lines in the same file
    const modalSample = [
      'const resolvedPanelClass = `ab-modal outline-none ${className}`.trim();',
      '<button className="px-2 py-1 outline-none">Close</button>',
    ].join('\n');

    const modalMatches = findUnapprovedOutlineNoneUsages(
      modalSample,
      'components/AccessibleModal.tsx'
    );
    assert.deepEqual(
      modalMatches.map((m) => m.line),
      [2]
    );
  });

  it('preserves shared inset focus exports and native CSS outline in index.css for Forced Colors mode', () => {
    const interactiveSurfaceSource = fs.readFileSync(
      path.join(SRC_DIR, 'components/InteractiveSurface.tsx'),
      'utf8'
    );
    assert.match(
      interactiveSurfaceSource,
      /export const INTERACTIVE_FOCUS_RING_INSET_CLASS\s*=\s*'ab-focus-inset'/,
      'InteractiveSurface.tsx must export INTERACTIVE_FOCUS_RING_INSET_CLASS = "ab-focus-inset"'
    );
    assert.match(
      interactiveSurfaceSource,
      /insetFocus\?:\s*boolean/,
      'InteractiveSurfaceProps must support optional insetFocus prop'
    );

    const indexCss = fs.readFileSync(path.join(SRC_DIR, 'index.css'), 'utf8');
    const insetRuleMatch = indexCss.match(/\.ab-focus-inset:focus-visible\s*\{([^}]+)\}/);
    assert.ok(insetRuleMatch, 'index.css must define .ab-focus-inset:focus-visible');
    const ruleBody = insetRuleMatch[1];
    assert.match(
      ruleBody,
      /outline:\s*2px\s+solid\s+var\(--focus-ring\)/,
      '.ab-focus-inset:focus-visible must keep native CSS outline for Forced Colors mode'
    );
    assert.match(
      ruleBody,
      /outline-offset:\s*-2px/,
      '.ab-focus-inset:focus-visible must inset the outline by -2px'
    );
    assert.match(
      ruleBody,
      /box-shadow:\s*inset\s+0\s+0\s+0\s+4px\s+var\(--focus-ring-offset\)/,
      '.ab-focus-inset:focus-visible must keep the inset two-color box-shadow (Technique C40)'
    );
  });
});
