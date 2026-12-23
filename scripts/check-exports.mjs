#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const DEFAULT_TARGETS = ['server/lib', 'server/routes'];
const CALLER_ROOTS = ['server', 'bin', 'scripts'];
const JS_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
const EXCLUDED_DIR_NAMES = new Set(['node_modules', '.git', 'dist']);
const EXCLUDED_RELATIVE_PREFIXES = ['frontend/dist', 'server/public'];

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

function isExcluded(rootDir, fullPath) {
  const rel = toPosix(path.relative(rootDir, fullPath));
  if (!rel || rel.startsWith('..')) {
    return false;
  }
  const segments = rel.split('/');
  if (segments.some((segment) => EXCLUDED_DIR_NAMES.has(segment))) {
    return true;
  }
  return EXCLUDED_RELATIVE_PREFIXES.some(
    (prefix) => rel === prefix || rel.startsWith(`${prefix}/`),
  );
}

function isExistingFile(candidatePath) {
  try {
    return fs.statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
    targets: [],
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
        'Usage: node scripts/check-exports.mjs [--root <dir>] [paths...]',
      );
      process.exit(0);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      options.targets.push(arg);
    }
  }

  return options;
}

function collectJsFiles(rootDir, targetPath, files, { required = true } = {}) {
  if (isExcluded(rootDir, targetPath)) {
    return;
  }

  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    if (required) {
      throw new Error(`Target path does not exist: ${targetPath}`);
    }
    return;
  }

  if (stat.isFile()) {
    const ext = path.extname(targetPath).toLowerCase();
    if (JS_EXTENSIONS.has(ext)) {
      files.add(path.resolve(targetPath));
    }
    return;
  }

  if (!stat.isDirectory()) {
    return;
  }

  const entries = fs.readdirSync(targetPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = path.join(targetPath, entry.name);
    if (isExcluded(rootDir, fullPath)) {
      continue;
    }
    if (entry.isDirectory()) {
      collectJsFiles(rootDir, fullPath, files, { required: false });
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (JS_EXTENSIONS.has(ext)) {
        files.add(path.resolve(fullPath));
      }
    }
  }
}

function canStartRegex(source, slashIndex) {
  let j = slashIndex - 1;
  while (j >= 0 && /\s/.test(source[j])) {
    j -= 1;
  }
  if (j < 0) {
    return true;
  }
  const ch = source[j];
  if ('([{:;,=!?&|+-*%^~<>'.includes(ch)) {
    return true;
  }
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let start = j;
    while (start > 0 && /[A-Za-z0-9_$]/.test(source[start - 1])) {
      start -= 1;
    }
    const word = source.slice(start, j + 1);
    return REGEX_PRECEDING_KEYWORDS.has(word);
  }
  return false;
}

/**
 * Strips line comments and block comments while preserving string literals,
 * template literals, regex literals, and newline characters.
 */
export function stripComments(source) {
  let out = '';
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    // Single-line comment
    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      while (i < len && source[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < len) {
        if (source[i] === '*' && i + 1 < len && source[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === '\\' && i < len) {
          out += source[i];
          i += 1;
          continue;
        }
        if (c === quote) {
          break;
        }
      }
      continue;
    }

    // Template literal
    if (ch === '`') {
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === '\\' && i < len) {
          out += source[i];
          i += 1;
          continue;
        }
        if (c === '`') {
          break;
        }
      }
      continue;
    }

    // Regex literal
    if (ch === '/' && canStartRegex(out, out.length)) {
      out += ch;
      i += 1;
      let inCharClass = false;
      while (i < len) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === '\\' && i < len) {
          out += source[i];
          i += 1;
          continue;
        }
        if (c === '[') {
          inCharClass = true;
        } else if (c === ']') {
          inCharClass = false;
        } else if (c === '/' && !inCharClass) {
          break;
        } else if (c === '\n') {
          break;
        }
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function findMatchingBrace(source, openBraceIndex) {
  let depth = 0;
  const len = source.length;
  let i = openBraceIndex;

  while (i < len) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }

  return -1;
}

function splitTopLevelCommas(body) {
  const parts = [];
  let start = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < body.length) {
        if (body[i] === '\\') {
          i += 2;
          continue;
        }
        if (body[i] === quote) {
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth -= 1;
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth -= 1;
    else if (
      ch === ',' &&
      braceDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0
    ) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }

  parts.push(body.slice(start));
  return parts;
}

/**
 * Extracts top-level property names from `module.exports = { ... }` in a JS file.
 */
export function extractModuleExports(source) {
  const stripped = stripComments(source);
  const exportsRe = /\bmodule\s*\.\s*exports\s*=\s*\{/g;
  const keys = [];
  const seen = new Set();

  let match;
  while ((match = exportsRe.exec(stripped)) !== null) {
    const openBraceIndex = match.index + match[0].length - 1;
    const closeBraceIndex = findMatchingBrace(stripped, openBraceIndex);
    if (closeBraceIndex === -1) {
      continue;
    }

    const body = stripped.slice(openBraceIndex + 1, closeBraceIndex);
    for (const rawEntry of splitTopLevelCommas(body)) {
      const entry = rawEntry.trim();
      if (!entry || entry.startsWith('...')) {
        continue;
      }

      let key = null;
      const quotedMatch = /^(['"])([^'"]+)\1\s*:/.exec(entry);
      if (quotedMatch) {
        key = quotedMatch[2];
      } else {
        const methodMatch = /^(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(entry);
        if (methodMatch) {
          key = methodMatch[1];
        } else {
          const propMatch = /^([A-Za-z_$][\w$]*)(?:\s*:|$)/.exec(entry);
          if (propMatch) {
            key = propMatch[1];
          }
        }
      }

      if (key && !seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
  }

  return keys;
}

function parseDestructuredKeys(body) {
  const keys = [];
  let hasRest = false;

  for (const rawEntry of splitTopLevelCommas(body)) {
    const entry = rawEntry.trim();
    if (!entry) {
      continue;
    }
    if (entry.startsWith('...')) {
      hasRest = true;
      continue;
    }

    const quotedMatch = /^(['"])([^'"]+)\1\s*:/.exec(entry);
    if (quotedMatch) {
      keys.push(quotedMatch[2]);
      continue;
    }

    const identMatch = /^([A-Za-z_$][\w$]*)/.exec(entry);
    if (identMatch) {
      keys.push(identMatch[1]);
    }
  }

  return { keys, hasRest };
}

function resolveRequireTarget(fromFile, specifier) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    return null;
  }
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.cjs`,
    path.join(base, 'index.js'),
    path.join(base, 'index.cjs'),
  ];
  for (const candidate of candidates) {
    if (isExistingFile(candidate)) {
      return path.resolve(candidate);
    }
  }
  return null;
}

function escapeForRegex(ident) {
  return ident.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function recordNamespaceUsages(stripped, nsName, usedSet) {
  const escaped = escapeForRegex(nsName);

  // ns.prop
  const dotRe = new RegExp(`\\b${escaped}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, 'g');
  let match;
  while ((match = dotRe.exec(stripped)) !== null) {
    usedSet.add(match[1]);
  }

  // ns['prop'] or ns["prop"]
  const bracketRe = new RegExp(
    `\\b${escaped}\\s*\\[\\s*(['"])([^'"]+)\\1\\s*\\]`,
    'g',
  );
  while ((match = bracketRe.exec(stripped)) !== null) {
    usedSet.add(match[2]);
  }

  // const/let/var { ... } = ns
  const destrVarRe = new RegExp(`(?:const|let|var)\\s*\\{`, 'g');
  while ((match = destrVarRe.exec(stripped)) !== null) {
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = findMatchingBrace(stripped, openIdx);
    if (closeIdx === -1) {
      continue;
    }
    const after = stripped.slice(closeIdx + 1);
    const assignRe = new RegExp(`^\\s*=\\s*${escaped}\\b`);
    if (assignRe.test(after)) {
      const { keys, hasRest } = parseDestructuredKeys(
        stripped.slice(openIdx + 1, closeIdx),
      );
      if (hasRest) {
        usedSet.add('*');
      }
      for (const key of keys) {
        usedSet.add(key);
      }
    }
  }

  // Whole-namespace enumeration or re-export: Object.entries(ns), ...ns, Object.assign(..., ns), module.exports = ns
  const wholeRe = new RegExp(
    `(?:Object\\.(?:entries|keys|values)\\s*\\(\\s*${escaped}\\s*\\)|\\.\\.\\.${escaped}\\b|Object\\.assign\\s*\\([^)]*\\b${escaped}\\b|module\\s*\\.\\s*exports\\s*=\\s*${escaped}\\b)`,
  );
  if (wholeRe.test(stripped)) {
    usedSet.add('*');
  }
}

function collectExternalReferences(callerFiles, targetFileSet) {
  const refsByTarget = new Map();

  function getSet(targetFile) {
    let set = refsByTarget.get(targetFile);
    if (!set) {
      set = new Set();
      refsByTarget.set(targetFile, set);
    }
    return set;
  }

  for (const callerFile of callerFiles) {
    const raw = fs.readFileSync(callerFile, 'utf8');
    const stripped = stripComments(raw);

    // 1. Destructured require: const/let/var { ... } = require('...')
    const destrStartRe = /(?:const|let|var)\s*\{/g;
    let match;
    while ((match = destrStartRe.exec(stripped)) !== null) {
      const openIdx = match.index + match[0].length - 1;
      const closeIdx = findMatchingBrace(stripped, openIdx);
      if (closeIdx === -1) {
        continue;
      }
      const after = stripped.slice(closeIdx + 1);
      const reqMatch = /^\s*=\s*require\s*\(\s*(['"])([^'"]+)\1\s*\)/.exec(
        after,
      );
      if (!reqMatch) {
        continue;
      }
      const target = resolveRequireTarget(callerFile, reqMatch[2]);
      if (!target || target === callerFile || !targetFileSet.has(target)) {
        continue;
      }
      const usedSet = getSet(target);
      const { keys, hasRest } = parseDestructuredKeys(
        stripped.slice(openIdx + 1, closeIdx),
      );
      if (hasRest) {
        usedSet.add('*');
      }
      for (const key of keys) {
        usedSet.add(key);
      }
    }

    // 2. Namespace require: const/let/var mod = require('...')
    const nsRe =
      /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*(['"])([^'"]+)\2\s*\)/g;
    while ((match = nsRe.exec(stripped)) !== null) {
      const nsName = match[1];
      const target = resolveRequireTarget(callerFile, match[3]);
      if (!target || target === callerFile || !targetFileSet.has(target)) {
        continue;
      }
      recordNamespaceUsages(stripped, nsName, getSet(target));
    }

    // 3. Direct member access: require('...').prop or require('...')['prop']
    const directMemberRe =
      /require\s*\(\s*(['"])([^'"]+)\1\s*\)\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*(['"])([^'"]+)\4\s*\])/g;
    while ((match = directMemberRe.exec(stripped)) !== null) {
      const target = resolveRequireTarget(callerFile, match[2]);
      if (!target || target === callerFile || !targetFileSet.has(target)) {
        continue;
      }
      const prop = match[3] || match[5];
      if (prop) {
        getSet(target).add(prop);
      }
    }

    // 4. Whole-module re-export or spread: module.exports = require('...') or ...require('...')
    const wholeReqRe =
      /(?:module\s*\.\s*exports\s*=\s*|\.\.\.)require\s*\(\s*(['"])([^'"]+)\1\s*\)/g;
    while ((match = wholeReqRe.exec(stripped)) !== null) {
      const target = resolveRequireTarget(callerFile, match[2]);
      if (!target || target === callerFile || !targetFileSet.has(target)) {
        continue;
      }
      getSet(target).add('*');
    }
  }

  return refsByTarget;
}

export function checkExports({ root = DEFAULT_ROOT, targets = [] } = {}) {
  const rootDir = path.resolve(root);
  const useDefaults = targets.length === 0;
  const resolvedTargets = useDefaults
    ? DEFAULT_TARGETS.map((target) => path.join(rootDir, target))
    : targets.map((target) =>
        path.isAbsolute(target)
          ? target
          : path.resolve(
              rootDir === DEFAULT_ROOT ? process.cwd() : rootDir,
              target,
            ),
      );

  const targetFiles = new Set();
  for (const targetPath of resolvedTargets) {
    collectJsFiles(rootDir, targetPath, targetFiles, { required: true });
  }

  const callerFiles = new Set();
  for (const callerRoot of CALLER_ROOTS) {
    collectJsFiles(rootDir, path.join(rootDir, callerRoot), callerFiles, {
      required: false,
    });
  }

  const sortedTargets = [...targetFiles].sort();
  const refsByTarget = collectExternalReferences(
    [...callerFiles].sort(),
    targetFiles,
  );

  const unused = [];
  let totalExports = 0;

  for (const filePath of sortedTargets) {
    const source = fs.readFileSync(filePath, 'utf8');
    const exportedKeys = extractModuleExports(source);
    totalExports += exportedKeys.length;
    const used = refsByTarget.get(filePath);
    if (used && used.has('*')) {
      continue;
    }
    const rel = toPosix(path.relative(rootDir, filePath));
    for (const key of exportedKeys) {
      if (!used || !used.has(key)) {
        unused.push({ file: rel, symbol: key });
      }
    }
  }

  return {
    checkedFiles: sortedTargets.length,
    checkedExports: totalExports,
    unused,
  };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = checkExports(options);

  if (result.unused.length > 0) {
    console.error(
      `Export check failed (${result.unused.length} unreferenced export(s)):`,
    );
    for (const item of result.unused) {
      console.error(`[FAIL] ${item.file}: ${item.symbol}`);
    }
    process.exit(1);
  }

  console.log(
    `Export check passed: ${result.checkedExports} export(s) across ${result.checkedFiles} module(s).`,
  );
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  try {
    main();
  } catch (error) {
    console.error(`Export check error: ${error.message}`);
    process.exit(1);
  }
}
