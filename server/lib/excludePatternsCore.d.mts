export declare const MAX_EXCLUDE_PATTERNS: number;
export declare const MAX_EXCLUDE_PATTERN_LENGTH: number;

export interface ExcludeValidationSuccess {
  ok: true;
  patterns: string[];
}

export interface ExcludeValidationFailure {
  ok: false;
  error: string;
}

export type ExcludeValidationResult =
  | ExcludeValidationSuccess
  | ExcludeValidationFailure;

export interface ExcludeMatcher {
  patterns: string[];
  isEmpty: boolean;
  isExcluded: (
    relPosix: string,
    entryName?: string,
    isDirectory?: boolean,
    relWithinRoot?: string | null,
  ) => boolean;
}

export interface GitignoreRule {
  raw: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  trailingDoubleStar: boolean;
  segments: string[];
}

export interface GitignoreLayer {
  baseRelPosix: string;
  baseSegments: string[];
  rules: GitignoreRule[];
}

export declare function hasControlChars(str: string): boolean;
export declare function normalizeRawPattern(raw: string): {
  pattern: string;
  dirOnly: boolean;
};
export declare function validateExcludePatterns(
  rawPatterns: unknown,
): ExcludeValidationResult;
export declare function matchSegmentGlob(pattern: string, text: string): boolean;
export declare function matchPathSegments(
  patternSegments: string[],
  pathSegments: string[],
): boolean;
export declare function compileExcludeMatcher(
  rawPatterns: string[] | null | undefined,
): ExcludeMatcher;
export declare function stripUnescapedTrailingSpaces(line: string): string;
export declare function unescapeGitignoreLine(str: string): string;
export declare function normalizeBaseRelPosix(baseRelPosix: string): {
  baseRelPosix: string;
  baseSegments: string[];
};
export declare function parseGitignoreRules(content: string): GitignoreRule[];
export declare function compileGitignoreLayer(
  content: string,
  baseRelPosix?: string,
): GitignoreLayer;
export declare function matchAnchoredGitignoreSegments(
  rule: GitignoreRule,
  relSegments: string[],
): boolean;
export declare function matchGitignoreRule(
  rule: GitignoreRule,
  relSegments: string[],
  isDirectory: boolean,
): boolean;
export declare function isGitignored(
  layers: readonly GitignoreLayer[],
  relWithinRoot: string,
  isDirectory?: boolean,
): boolean;
