export type TextSegment =
  | { type: 'text'; text: string }
  | { type: 'link'; text: string; href: string };

export interface SafeUrlMatch {
  href: string;
  text: string;
}

const BLOCKED_SCHEMES = new Set([
  'javascript',
  'data',
  'file',
  'vbscript',
  'ftp',
  'mailto',
  'blob',
]);

// Single-pass matcher:
// 1. Blocked non-HTTP(S) scheme tokens (consumed as plain text so substrings inside them are never linkified)
// 2. Explicit http:// or https:// URLs
// 3. www. URLs
// 4. Common bare-domain URLs
const URL_TOKEN_PATTERN =
  /(?:javascript|data|file|vbscript|ftp|mailto|blob):[^\s]+|https?:\/\/[^\s<>"'`]+|www\.[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?:[:/?#][^\s<>"'`]*)?|(?:[a-zA-Z0-9-]+\.)+(?:com|org|net|io|dev|app|edu|gov|co|ai|me|gg|tv|uk|de|fr|jp|ca|au|in|us|info|xyz|tech|cloud|page|site|link|to|ly|be|sh)(?::\d{1,5})?(?:[/?#][^\s<>"'`]*)?/gi;

const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', "'", '"', '>']);

const CLOSING_BRACKET_PAIRS: Record<string, string> = {
  ')': '(',
  ']': '[',
  '}': '{',
};

function countChar(str: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === ch) count++;
  }
  return count;
}

function trimTrailingPunctuation(raw: string): { candidate: string; trailing: string } {
  let end = raw.length;

  while (end > 0) {
    const lastChar = raw[end - 1];
    if (TRAILING_PUNCTUATION.has(lastChar)) {
      end--;
      continue;
    }

    const openChar = CLOSING_BRACKET_PAIRS[lastChar];
    if (openChar) {
      const slice = raw.slice(0, end);
      if (countChar(slice, lastChar) > countChar(slice, openChar)) {
        end--;
        continue;
      }
    }

    break;
  }

  return {
    candidate: raw.slice(0, end),
    trailing: raw.slice(end),
  };
}

function isBlockedSchemeToken(token: string): boolean {
  const colonIdx = token.indexOf(':');
  if (colonIdx <= 0) return false;
  const scheme = token.slice(0, colonIdx).toLowerCase();
  return BLOCKED_SCHEMES.has(scheme);
}

function hasInvalidLeadingBoundary(text: string, matchIndex: number, token: string): boolean {
  if (matchIndex === 0) return false;
  const prevChar = text[matchIndex - 1];

  if (/^https?:\/\//i.test(token)) {
    return /[a-zA-Z0-9_]/.test(prevChar);
  }

  // For www. and bare domains, reject email addresses, paths, schemes, and mid-word matches.
  return /[a-zA-Z0-9_@/:]/.test(prevChar);
}

/**
 * Validates and normalizes a raw URL candidate to an `http:` or `https:` URL string.
 * Bare `www.` or domain URLs without a scheme are normalized with `https://`.
 * Returns `null` for non-HTTP(S) schemes or malformed URLs.
 */
export function normalizeSafeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  const withScheme = hasExplicitScheme ? trimmed : `https://${trimmed}`;

  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname;
    if (!host || host === '.' || host === '..' || host.startsWith('.') || host.endsWith('.')) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function pushText(segments: TextSegment[], text: string) {
  if (!text) return;
  const last = segments[segments.length - 1];
  if (last && last.type === 'text') {
    last.text += text;
  } else {
    segments.push({ type: 'text', text });
  }
}

/**
 * Splits text into plain-text and safe `http:`/`https:` link segments.
 */
export function tokenizeTextWithLinks(text: string): TextSegment[] {
  if (!text) return [];

  const segments: TextSegment[] = [];
  let cursor = 0;
  URL_TOKEN_PATTERN.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = URL_TOKEN_PATTERN.exec(text)) !== null) {
    const rawMatch = match[0];
    const matchStart = match.index;

    if (matchStart > cursor) {
      pushText(segments, text.slice(cursor, matchStart));
    }

    if (isBlockedSchemeToken(rawMatch) || hasInvalidLeadingBoundary(text, matchStart, rawMatch)) {
      pushText(segments, rawMatch);
      cursor = matchStart + rawMatch.length;
      continue;
    }

    const { candidate, trailing } = trimTrailingPunctuation(rawMatch);
    const safeHref = candidate ? normalizeSafeUrl(candidate) : null;

    if (safeHref) {
      segments.push({
        type: 'link',
        text: candidate,
        href: safeHref,
      });
      pushText(segments, trailing);
    } else {
      pushText(segments, rawMatch);
    }

    cursor = matchStart + rawMatch.length;
  }

  if (cursor < text.length) {
    pushText(segments, text.slice(cursor));
  }

  return segments;
}

/**
 * Extracts the first validated `http:` or `https:` URL from text.
 */
export function extractFirstSafeUrl(text: string): SafeUrlMatch | null {
  const segments = tokenizeTextWithLinks(text);
  for (const segment of segments) {
    if (segment.type === 'link') {
      return {
        href: segment.href,
        text: segment.text,
      };
    }
  }
  return null;
}
