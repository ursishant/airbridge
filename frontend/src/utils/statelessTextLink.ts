export const STATELESS_TEXT_MAX_BYTES = 4096;
export const STATELESS_TEXT_ROUTE_PATH = '/s/text';
export const STATELESS_TEXT_HASH_PARAM = 't';

export type StatelessTextEncodeResult =
  | {
      ok: true;
      encoded: string;
      byteLength: number;
    }
  | {
      ok: false;
      reason: 'empty' | 'too_long';
      byteLength: number;
      maxBytes: number;
    };

export type StatelessTextDecodeResult =
  | {
      ok: true;
      text: string;
      byteLength: number;
    }
  | {
      ok: false;
      reason: 'missing' | 'invalid' | 'too_long';
    };

export type StatelessTextUrlResult =
  | {
      ok: true;
      url: string;
      encoded: string;
      byteLength: number;
    }
  | {
      ok: false;
      reason: 'empty' | 'too_long';
      byteLength: number;
      maxBytes: number;
    };

const BASE64URL_RE = /^[A-Za-z0-9\-_]+$/;
const ALLOWED_OPEN_PROTOCOLS = new Set(['http:', 'https:']);
const LEADING_WRAPPERS = new Set(['(', '[', '{', '<', '"', "'"]);
const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', '"', "'", ')', ']', '}', '>']);

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(encoded: string): Uint8Array | null {
  if (!encoded || !BASE64URL_RE.test(encoded)) {
    return null;
  }
  const mod = encoded.length % 4;
  if (mod === 1) {
    return null;
  }
  const padded = encoded
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(encoded.length + ((4 - mod) % 4), '=');

  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function getUtf8ByteLength(text: string): number {
  if (!text) return 0;
  return new TextEncoder().encode(text).byteLength;
}

export function encodeStatelessTextPayload(text: string): StatelessTextEncodeResult {
  const bytes = new TextEncoder().encode(text);
  const byteLength = bytes.byteLength;
  if (!text.trim() || byteLength === 0) {
    return {
      ok: false,
      reason: 'empty',
      byteLength,
      maxBytes: STATELESS_TEXT_MAX_BYTES,
    };
  }
  if (byteLength > STATELESS_TEXT_MAX_BYTES) {
    return {
      ok: false,
      reason: 'too_long',
      byteLength,
      maxBytes: STATELESS_TEXT_MAX_BYTES,
    };
  }
  return {
    ok: true,
    encoded: bytesToBase64Url(bytes),
    byteLength,
  };
}

export function decodeStatelessTextPayload(encoded: string): StatelessTextDecodeResult {
  const trimmed = (encoded || '').trim();
  if (!trimmed) {
    return { ok: false, reason: 'missing' };
  }
  const bytes = base64UrlToBytes(trimmed);
  if (!bytes) {
    return { ok: false, reason: 'invalid' };
  }
  if (bytes.byteLength === 0) {
    return { ok: false, reason: 'missing' };
  }
  if (bytes.byteLength > STATELESS_TEXT_MAX_BYTES) {
    return { ok: false, reason: 'too_long' };
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return {
      ok: true,
      text,
      byteLength: bytes.byteLength,
    };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}

export function buildStatelessTextUrl(origin: string, text: string): StatelessTextUrlResult {
  const encodedResult = encodeStatelessTextPayload(text);
  if (!encodedResult.ok) {
    return encodedResult;
  }
  const cleanOrigin = origin.replace(/\/+$/, '');
  const url = `${cleanOrigin}${STATELESS_TEXT_ROUTE_PATH}#${STATELESS_TEXT_HASH_PARAM}=${encodedResult.encoded}`;
  return {
    ok: true,
    url,
    encoded: encodedResult.encoded,
    byteLength: encodedResult.byteLength,
  };
}

export function extractStatelessTextFromHash(hash: string): StatelessTextDecodeResult {
  const raw = (hash || '').replace(/^#/, '');
  if (!raw) {
    return { ok: false, reason: 'missing' };
  }
  const params = new URLSearchParams(raw);
  const payload = params.get(STATELESS_TEXT_HASH_PARAM);
  if (payload === null || !payload.trim()) {
    return { ok: false, reason: 'missing' };
  }
  return decodeStatelessTextPayload(payload);
}

function stripTokenWrappers(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && LEADING_WRAPPERS.has(token[start])) {
    start += 1;
  }
  while (end > start && TRAILING_PUNCTUATION.has(token[end - 1])) {
    end -= 1;
  }
  return token.slice(start, end);
}

function parseExplicitHttpUrl(candidate: string): string | null {
  if (!candidate) return null;
  const lower = candidate.toLowerCase();
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
    return null;
  }
  try {
    const parsed = new URL(candidate);
    if (!ALLOWED_OPEN_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Extracts the first explicit http:// or https:// URL from plain text.
 * Rejects non-HTTP(S) schemes such as javascript:, data:, file:, or ftp:.
 */
export function extractSafeOpenableUrl(text: string): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  const direct = parseExplicitHttpUrl(trimmed);
  if (direct) {
    return direct;
  }

  const tokens = trimmed.split(/\s+/);
  for (const token of tokens) {
    const core = stripTokenWrappers(token);
    const parsed = parseExplicitHttpUrl(core);
    if (parsed) {
      return parsed;
    }
  }
  return null;
}

/**
 * Formats a timestamped guest note filename: note-YYYYMMDD-HHmmss.txt
 */
export function formatGuestNoteFilename(date: Date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const min = pad2(date.getMinutes());
  const sec = pad2(date.getSeconds());
  return `note-${yyyy}${mm}${dd}-${hh}${min}${sec}.txt`;
}

/**
 * Packages guest text into a UTF-8 `.txt` File object ready for guest upload.
 */
export function createGuestNoteFile(
  text: string,
  date: Date = new Date()
): { file: File; filename: string; byteLength: number } {
  const filename = formatGuestNoteFilename(date);
  const bytes = new TextEncoder().encode(text);
  const file = new File([bytes], filename, {
    type: 'text/plain;charset=utf-8',
  });
  return {
    file,
    filename,
    byteLength: bytes.byteLength,
  };
}
