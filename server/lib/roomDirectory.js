const MAX_DEVICE_ID_LENGTH = 128;
const MAX_ROOM_DIRECTORY_ENTRIES = 100;
const MAX_ROOM_ALIAS_LENGTH = 40;
const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const normalizedRoomDirectoryEntries = new WeakSet();

function isSafeDeviceKey(deviceId) {
  if (typeof deviceId !== 'string') return false;
  const clean = deviceId.trim();
  return (
    clean.length > 0 &&
    clean.length <= MAX_DEVICE_ID_LENGTH &&
    !FORBIDDEN_MAP_KEYS.has(clean)
  );
}

function sanitizeRoomAlias(value) {
  if (typeof value !== 'string') return null;
  // Strip ASCII and C1 control characters before trimming and capping length
  let stripped = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    stripped += value[i];
  }
  const trimmed = stripped.trim().slice(0, MAX_ROOM_ALIAS_LENGTH).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isNormalizedRoomDirectoryEntry(entry) {
  return normalizedRoomDirectoryEntries.has(entry);
}

function normalizeRoomDirectoryEntry(raw, fallbackNow = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const rawId =
    typeof raw.deviceId === 'string' && raw.deviceId.trim()
      ? raw.deviceId.trim()
      : typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim()
        : '';
  if (!rawId || !isSafeDeviceKey(rawId)) return null;

  const rawName =
    typeof raw.lastKnownName === 'string' && raw.lastKnownName.trim()
      ? raw.lastKnownName.trim().slice(0, 80)
      : typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim().slice(0, 80)
        : 'Office Device';
  const rawOs =
    typeof raw.os === 'string' && raw.os.trim()
      ? raw.os.trim().slice(0, 40)
      : 'Browser';
  const rawLastSeen = Number.isFinite(Number(raw.lastSeenAt))
    ? Number(raw.lastSeenAt)
    : Number.isFinite(Number(raw.lastSeen))
      ? Number(raw.lastSeen)
      : fallbackNow;
  const roomAlias = sanitizeRoomAlias(raw.roomAlias);
  const isPinned = Boolean(raw.isPinned);

  const normalized = {
    ...raw,
    id: rawId,
    deviceId: rawId,
    name: rawName,
    lastKnownName: rawName,
    os: rawOs,
    lastSeen: rawLastSeen,
    lastSeenAt: rawLastSeen,
    roomAlias,
    isPinned,
  };
  normalizedRoomDirectoryEntries.add(normalized);
  return normalized;
}

function pruneRoomDirectoryEntries(
  entries,
  maxEntries = MAX_ROOM_DIRECTORY_ENTRIES,
) {
  if (!Array.isArray(entries) || entries.length <= maxEntries) return entries;
  // Evict oldest unpinned entries first; if still over cap, evict oldest pinned entries
  const indexed = entries.map((entry, idx) => ({
    entry,
    idx,
    isPinned: Boolean(entry && entry.isPinned),
    lastSeenAt: Number.isFinite(Number(entry?.lastSeenAt))
      ? Number(entry.lastSeenAt)
      : Number.isFinite(Number(entry?.lastSeen))
        ? Number(entry.lastSeen)
        : 0,
  }));
  const excess = entries.length - maxEntries;
  const evictionOrder = [...indexed].sort((a, b) => {
    if (a.isPinned !== b.isPinned) return a.isPinned ? 1 : -1;
    if (a.lastSeenAt !== b.lastSeenAt) return a.lastSeenAt - b.lastSeenAt;
    return a.idx - b.idx;
  });
  const toEvict = new Set(
    evictionOrder.slice(0, excess).map((item) => item.idx),
  );
  return entries.filter((_, idx) => !toEvict.has(idx));
}

function mergeRoomDirectoryMetadata(payload, existing) {
  const src = payload && typeof payload === 'object' ? payload : {};
  return {
    roomAlias: sanitizeRoomAlias(
      Object.hasOwn(src, 'roomAlias') ? src.roomAlias : existing?.roomAlias,
    ),
    isPinned: Object.hasOwn(src, 'isPinned')
      ? Boolean(src.isPinned)
      : Boolean(existing?.isPinned),
  };
}

function upsertRoomDirectoryEntry(
  entries,
  mergedRaw,
  existingIdx,
  maxEntries = MAX_ROOM_DIRECTORY_ENTRIES,
) {
  const normalized = normalizeRoomDirectoryEntry(mergedRaw);
  if (!normalized) return null;
  const next = Array.isArray(entries) ? [...entries] : [];
  if (existingIdx >= 0 && existingIdx < next.length) {
    next[existingIdx] = normalized;
  } else {
    next.push(normalized);
  }
  return next.length > maxEntries
    ? pruneRoomDirectoryEntries(next, maxEntries)
    : next;
}

module.exports = {
  MAX_DEVICE_ID_LENGTH,
  MAX_ROOM_DIRECTORY_ENTRIES,
  MAX_ROOM_ALIAS_LENGTH,
  isSafeDeviceKey,
  sanitizeRoomAlias,
  isNormalizedRoomDirectoryEntry,
  normalizeRoomDirectoryEntry,
  pruneRoomDirectoryEntries,
  mergeRoomDirectoryMetadata,
  upsertRoomDirectoryEntry,
};
