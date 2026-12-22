const path = require('path');
const { hasHiddenPathSegment } = require('./vaultPaths');

function stripLeadingAndTrailingSlashes(str) {
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === 47) start++;
  while (end > start && str.charCodeAt(end - 1) === 47) end--;
  return str.slice(start, end);
}

function normalizeManifestRelativePath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return '';
  const posixRaw = trimmed.replace(/\\/g, '/');
  if (posixRaw.startsWith('/') || /^[a-zA-Z]:/.test(posixRaw)) return '';
  const normalized = path.posix.normalize(posixRaw);
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    return '';
  }
  const stripped = stripLeadingAndTrailingSlashes(normalized);
  if (!stripped || hasHiddenPathSegment(stripped)) return '';
  return stripped;
}

module.exports = {
  normalizeManifestRelativePath,
};
