/**
 * Path-keyed Map wrapper encapsulating key normalization and hierarchical
 * slash-delimited prefix delete/rename mutations.
 */
class HierarchicalPathMap {
  constructor(normalizeKeyOrOptions) {
    const normalizeKey =
      typeof normalizeKeyOrOptions === 'function'
        ? normalizeKeyOrOptions
        : normalizeKeyOrOptions &&
            typeof normalizeKeyOrOptions.normalizeKey === 'function'
          ? normalizeKeyOrOptions.normalizeKey
          : null;
    if (typeof normalizeKey !== 'function') {
      throw new TypeError(
        'HierarchicalPathMap requires a normalizeKey function',
      );
    }
    this._normalizeKey = normalizeKey;
    this._map = new Map();
  }

  get size() {
    return this._map.size;
  }

  get(key) {
    return this._map.get(key);
  }

  set(key, value) {
    this._map.set(key, value);
    return this;
  }

  has(key) {
    return this._map.has(key);
  }

  delete(key) {
    return this._map.delete(key);
  }

  clear() {
    this._map.clear();
  }

  keys() {
    return this._map.keys();
  }

  values() {
    return this._map.values();
  }

  entries() {
    return this._map.entries();
  }

  [Symbol.iterator]() {
    return this._map[Symbol.iterator]();
  }

  /**
   * Delete exact normalized keys and any slash-delimited descendants.
   * Returns true if at least one entry was removed.
   */
  deletePaths(rawPaths, options = {}) {
    if (
      !rawPaths ||
      typeof rawPaths === 'string' ||
      typeof rawPaths[Symbol.iterator] !== 'function' ||
      this._map.size === 0
    ) {
      return false;
    }

    const keysToRemove = new Set();
    for (const rawPath of rawPaths) {
      const key = this._normalizeKey(rawPath);
      if (key) keysToRemove.add(key);
    }
    if (keysToRemove.size === 0) return false;

    const onDelete =
      options && typeof options.onDelete === 'function'
        ? options.onDelete
        : null;

    let removed = false;
    for (const key of keysToRemove) {
      if (this._map.has(key)) {
        const existing = this._map.get(key);
        this._map.delete(key);
        if (onDelete) onDelete(key, existing);
        removed = true;
      }
    }

    if (this._map.size > 0) {
      for (const [existingKey, existingValue] of Array.from(
        this._map.entries(),
      )) {
        let slashIdx = existingKey.indexOf('/');
        while (slashIdx !== -1) {
          if (keysToRemove.has(existingKey.slice(0, slashIdx))) {
            this._map.delete(existingKey);
            if (onDelete) onDelete(existingKey, existingValue);
            removed = true;
            break;
          }
          slashIdx = existingKey.indexOf('/', slashIdx + 1);
        }
      }
    }

    return removed;
  }

  /**
   * Migrate an exact normalized key and all `${oldKey}/` descendants to
   * `newKey` / `${newKey}/...`. Returns true if at least one entry migrated.
   */
  renamePrefix(oldPath, newPath, options = {}) {
    const oldKey = this._normalizeKey(oldPath);
    const newKey = this._normalizeKey(newPath);
    if (!oldKey || !newKey || oldKey === newKey || this._map.size === 0) {
      return false;
    }

    const writeEntry =
      options && typeof options.writeEntry === 'function'
        ? options.writeEntry
        : null;

    const applyEntry = (targetKey, value) => {
      const existingTarget = this._map.get(targetKey);
      if (writeEntry) {
        writeEntry(targetKey, value, existingTarget);
      } else {
        this._map.delete(targetKey);
        this._map.set(targetKey, value);
      }
    };

    let migrated = false;
    if (this._map.has(oldKey)) {
      const direct = this._map.get(oldKey);
      this._map.delete(oldKey);
      applyEntry(newKey, direct);
      migrated = true;
    }

    const oldPrefix = `${oldKey}/`;
    const newPrefix = `${newKey}/`;
    for (const [existingKey, existingValue] of Array.from(
      this._map.entries(),
    )) {
      if (existingKey.startsWith(oldPrefix)) {
        const migratedKey = `${newPrefix}${existingKey.slice(oldPrefix.length)}`;
        this._map.delete(existingKey);
        applyEntry(migratedKey, existingValue);
        migrated = true;
      }
    }

    return migrated;
  }
}

module.exports = { HierarchicalPathMap };
