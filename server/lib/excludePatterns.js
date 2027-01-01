'use strict';

const fs = require('node:fs');
const {
  MAX_EXCLUDE_PATTERNS,
  MAX_EXCLUDE_PATTERN_LENGTH,
  validateExcludePatterns,
  compileExcludeMatcher,
  parseGitignoreRules,
  compileGitignoreLayer,
  isGitignored,
} = require('./excludePatternsCore.mjs');

async function loadExcludePatternsFromFile(filePath) {
  let content;
  try {
    content = await fs.promises.readFile(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`Exclude file not found: ${filePath}`);
    }
    throw new Error(
      `Unable to read exclude file "${filePath}": ${err.message}`,
    );
  }

  const patterns = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    patterns.push(trimmed);
  }
  return patterns;
}

module.exports = {
  MAX_EXCLUDE_PATTERNS,
  MAX_EXCLUDE_PATTERN_LENGTH,
  validateExcludePatterns,
  compileExcludeMatcher,
  loadExcludePatternsFromFile,
  parseGitignoreRules,
  compileGitignoreLayer,
  isGitignored,
};
