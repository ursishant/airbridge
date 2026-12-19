const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const ASCII_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const ASCII_CONTROL_CHARS_GLOBAL_RE = new RegExp(ASCII_CONTROL_CHARS_RE.source, 'g');

/**
 * Sanitizes a single untrusted filename or directory segment for safe
 * cross-platform storage inside the vault without filesystem I/O.
 */
function sanitizeFilenameSegment(rawSegment) {
  const seg = rawSegment === undefined || rawSegment === null ? '' : String(rawSegment);
  let cleanSeg = seg.replace(ASCII_CONTROL_CHARS_GLOBAL_RE, '_').trim().replace(/[. ]+$/, '');
  if (!cleanSeg || cleanSeg === '.' || cleanSeg === '..') return 'file';
  // Prevent peers from planting hidden config/hook dotfiles (.env, .htaccess, .git, .ssh)
  if (cleanSeg.startsWith('.')) {
    cleanSeg = `_${cleanSeg}`;
  }
  if (WINDOWS_RESERVED_NAME_RE.test(cleanSeg)) {
    cleanSeg = `_${cleanSeg}`;
  }
  return cleanSeg;
}

/**
 * Validates a single filename or directory segment, rejecting unsafe names
 * (path separators, control characters, dotfiles, trailing dots/spaces,
 * >255-character names, and Windows reserved device names).
 */
function validateFilenameSegment(rawName, options = {}) {
  const trim = options && options.trim !== undefined ? Boolean(options.trim) : true;
  if (typeof rawName !== 'string') {
    return { ok: false, error: 'New name is required' };
  }
  const value = trim ? rawName.trim() : rawName;
  if (!value) {
    return { ok: false, error: 'New name cannot be empty' };
  }
  if (value.length > 255) {
    return { ok: false, error: 'New name is too long' };
  }
  if (value.includes('/') || value.includes('\\') || value.includes('\0')) {
    return { ok: false, error: 'New name cannot contain path separators' };
  }
  if (ASCII_CONTROL_CHARS_RE.test(value)) {
    return { ok: false, error: 'New name contains invalid control characters' };
  }
  if (value === '.' || value === '..' || value.startsWith('.')) {
    return { ok: false, error: 'Hidden dot-prefixed names are not allowed' };
  }
  if (value.endsWith('.') || value.endsWith(' ')) {
    return { ok: false, error: 'Name cannot end with a dot or space' };
  }
  if (WINDOWS_RESERVED_NAME_RE.test(value)) {
    return { ok: false, error: 'Name is reserved by the operating system' };
  }
  return { ok: true, name: value };
}

module.exports = {
  WINDOWS_RESERVED_NAME_RE,
  ASCII_CONTROL_CHARS_RE,
  sanitizeFilenameSegment,
  validateFilenameSegment,
};
