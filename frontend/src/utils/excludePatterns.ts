import {
  MAX_EXCLUDE_PATTERNS,
  MAX_EXCLUDE_PATTERN_LENGTH,
  compileExcludeMatcher,
  compileGitignoreLayer,
  isGitignored,
  matchPathSegments,
  matchSegmentGlob,
  normalizeRawPattern,
  parseGitignoreRules,
  validateExcludePatterns,
  type ExcludeMatcher,
  type ExcludeValidationResult,
  type GitignoreLayer,
  type GitignoreRule,
} from '../../../server/lib/excludePatternsCore.mjs';
import {
  DEFAULT_ACTIVE_EXCLUDE_PRESETS,
  EXCLUDE_PRESET_PATTERNS,
  FOLDER_EXCLUDE_PREFS_STORAGE_KEY,
  createDefaultFolderExcludePrefs,
  loadFolderExcludePrefs,
  normalizeFolderExcludePrefs,
  saveFolderExcludePrefs,
  type ExcludePresetPattern,
  type FolderExcludePrefs,
} from './folderExcludePrefs.ts';

export {
  MAX_EXCLUDE_PATTERNS,
  MAX_EXCLUDE_PATTERN_LENGTH,
  compileExcludeMatcher,
  compileGitignoreLayer,
  isGitignored,
  matchPathSegments,
  matchSegmentGlob,
  normalizeRawPattern,
  parseGitignoreRules,
  validateExcludePatterns,
  DEFAULT_ACTIVE_EXCLUDE_PRESETS,
  EXCLUDE_PRESET_PATTERNS,
  FOLDER_EXCLUDE_PREFS_STORAGE_KEY,
  createDefaultFolderExcludePrefs,
  loadFolderExcludePrefs,
  normalizeFolderExcludePrefs,
  saveFolderExcludePrefs,
  type ExcludeMatcher,
  type ExcludeValidationResult,
  type GitignoreLayer,
  type GitignoreRule,
  type ExcludePresetPattern,
  type FolderExcludePrefs,
};

export interface InvalidExcludePattern {
  raw: string;
  error: string;
}

export interface ExcludeFilterValidation {
  validCustomPatterns: string[];
  invalidCustomPatterns: InvalidExcludePattern[];
  activePatterns: string[];
  limitExceeded: boolean;
}

export interface FolderExcludeOptions {
  excludeMatcher?: ExcludeMatcher | null;
  excludePatterns?: string[];
  useGitignore?: boolean;
  prefs?: FolderExcludePrefs | null;
}

const PRESET_SET = new Set<string>(EXCLUDE_PRESET_PATTERNS);

/**
 * Splits a comma-separated or newline-separated custom glob string into trimmed tokens.
 */
export function splitCustomExcludeInput(rawInput: string): string[] {
  if (typeof rawInput !== 'string' || !rawInput.trim()) return [];
  return rawInput
    .split(/[\r\n,]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Validates active presets + custom input token-by-token so invalid custom patterns
 * produce inline errors without blocking valid patterns from running.
 */
export function validateFolderExcludePrefs(prefs: FolderExcludePrefs): ExcludeFilterValidation {
  const validPresets = prefs.presets.filter((p) => PRESET_SET.has(p));
  const rawTokens = splitCustomExcludeInput(prefs.customInput);

  const validCustomPatterns: string[] = [];
  const invalidCustomPatterns: InvalidExcludePattern[] = [];
  const activePatterns: string[] = [...validPresets];
  const seen = new Set<string>(validPresets);
  let limitExceeded = false;

  for (const token of rawTokens) {
    const res = validateExcludePatterns([token]);
    if (!res.ok) {
      invalidCustomPatterns.push({ raw: token, error: res.error });
      continue;
    }
    const normalized = res.patterns[0];
    if (!normalized) continue;
    if (seen.has(normalized)) {
      if (!validCustomPatterns.includes(normalized)) {
        validCustomPatterns.push(normalized);
      }
      continue;
    }
    if (activePatterns.length >= MAX_EXCLUDE_PATTERNS) {
      limitExceeded = true;
      continue;
    }
    seen.add(normalized);
    validCustomPatterns.push(normalized);
    activePatterns.push(normalized);
  }

  return {
    validCustomPatterns,
    invalidCustomPatterns,
    activePatterns,
    limitExceeded,
  };
}

export function compileFolderExcludeOptions(prefs: FolderExcludePrefs): {
  options: FolderExcludeOptions;
  validation: ExcludeFilterValidation;
} {
  const validation = validateFolderExcludePrefs(prefs);
  const excludeMatcher =
    validation.activePatterns.length > 0
      ? compileExcludeMatcher(validation.activePatterns)
      : compileExcludeMatcher([]);
  return {
    options: {
      excludeMatcher,
      useGitignore: prefs.useGitignore,
    },
    validation,
  };
}
