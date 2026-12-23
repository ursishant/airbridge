export type UpdateLifecycleStatus =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'error'
  | 'disabled'
  | 'unsupported';

export type UpdateRuntimeMode = 'auto_stage' | 'check_only';

export interface UpdateStatus {
  currentVersion: string;
  latestVersion: string | null;
  downloadedVersion: string | null;
  assetName?: string | null;
  status: UpdateLifecycleStatus;
  enabled: boolean;
  isStandalone?: boolean;
  mode: UpdateRuntimeMode;
  checkedAt: string | null;
  releaseUrl: string | null;
  releaseNotes: string | null;
  error: string | null;
}

const ALLOWED_RELEASE_HOSTS = new Set(['github.com']);

export function isSafeReleaseUrl(rawUrl: string | null | undefined): rawUrl is string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' && ALLOWED_RELEASE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Strip HTML tags linearly (no backtracking regexes) so raw HTML from GitHub
 * release notes can never execute or leak into the DOM.
 */
export function stripHtmlTagsLinear(input: string): string {
  let out = '';
  let inTag = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '<') {
      inTag = true;
      continue;
    }
    if (ch === '>') {
      inTag = false;
      continue;
    }
    if (!inTag) {
      out += ch;
    }
  }
  return out;
}

const BASIC_HTML_ENTITIES = new Map<string, string>([
  ['&amp;', '&'],
  ['&lt;', '<'],
  ['&gt;', '>'],
  ['&quot;', '"'],
  ['&#39;', "'"],
  ['&nbsp;', ' '],
]);

/**
 * Decode a safe subset of common HTML entities into plain text in a single pass
 * so entities like `&amp;lt;` are never double-unescaped.
 */
function decodeBasicEntities(input: string): string {
  return input.replace(
    /&(?:amp|lt|gt|quot|#39|nbsp);/g,
    (entity) => BASIC_HTML_ENTITIES.get(entity) ?? entity
  );
}

/**
 * Convert raw GitHub release notes (Markdown / HTML) into sanitized plain-text
 * bullet lines for safe rendering as React text nodes.
 */
export function sanitizeReleaseNotesToLines(
  rawNotes: string | null | undefined,
  maxLines = 24
): string[] {
  if (typeof rawNotes !== 'string' || !rawNotes.trim()) return [];
  const withoutHtml = decodeBasicEntities(stripHtmlTagsLinear(rawNotes));
  const rawLines = withoutHtml.split(/\r?\n/);
  const lines: string[] = [];

  for (const rawLine of rawLines) {
    let line = rawLine.trim();
    if (!line) continue;
    // Skip horizontal rules
    if (/^[-*_]{3,}$/.test(line)) continue;
    // Strip markdown heading markers and list prefixes
    line = line.replace(/^#{1,6}\s+/, '').replace(/^[-*+•]\s+/, '').replace(/^\d+\.\s+/, '');
    // Strip inline markdown link syntax [text](url) -> text (linearly via simple non-nested match)
    line = line.replace(/\[([^\]]{1,200})\]\([^)]{1,500}\)/g, '$1');
    // Strip bold/italic/code backticks
    line = line.replace(/[*_`~]/g, '').trim();
    if (!line) continue;
    lines.push(line);
    if (lines.length >= maxLines) break;
  }

  return lines;
}

export function getUpdateTargetVersion(update: UpdateStatus | null): string | null {
  if (!update) return null;
  return update.downloadedVersion || update.latestVersion || null;
}

export function shouldShowUpdateBanner(
  update: UpdateStatus | null,
  isHost: boolean,
  dismissedVersion: string | null
): boolean {
  if (!isHost || !update) return false;
  if (update.status !== 'ready' && update.status !== 'available') return false;
  const targetVersion = getUpdateTargetVersion(update);
  if (!targetVersion) return false;
  if (dismissedVersion && dismissedVersion === targetVersion) return false;
  return true;
}

export function canRestartToApplyUpdate(update: UpdateStatus | null): boolean {
  if (!update) return false;
  return Boolean(
    update.status === 'ready' &&
      update.mode === 'auto_stage' &&
      update.isStandalone !== false
  );
}

export function formatLastCheckedLabel(
  checkedAt: string | null | undefined,
  t: (key: any, params?: Record<string, string | number>) => string,
  nowMs: number = Date.now()
): string {
  if (!checkedAt) return t('updates.lastCheckedNever');
  const parsed = Date.parse(checkedAt);
  if (!Number.isFinite(parsed)) return t('updates.lastCheckedNever');
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return t('updates.lastCheckedJustNow');
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t('updates.lastCheckedMinutesAgo', { count: diffMin });
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return t('updates.lastCheckedHoursAgo', { count: diffHours });
  const diffDays = Math.floor(diffHours / 24);
  return t('updates.lastCheckedDaysAgo', { count: diffDays });
}
