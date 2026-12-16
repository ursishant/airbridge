const fs = require('fs');
const path = require('path');
const { collectArchiveEntriesAsync } = require('./fastZip');

const TOP_LEVEL_CONCURRENCY = 4;
const SUBDIR_STAT_CONCURRENCY = 32;
const DEFAULT_RECONCILE_DEBOUNCE_MS = 100;
const DEFAULT_RECONCILE_INTERVAL_MS = 2000;

function normalizeRelPath(relPath) {
  const str = String(relPath || '').replaceAll('\\', '/');
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === 47) start++;
  while (end > start && str.charCodeAt(end - 1) === 47) end--;
  return str.slice(start, end);
}

class VaultIndex {
  constructor(rootDir, options = {}) {
    this.rootDir = path.resolve(rootDir);
    this.reconcileDebounceMs =
      typeof options.reconcileDebounceMs === 'number'
        ? options.reconcileDebounceMs
        : DEFAULT_RECONCILE_DEBOUNCE_MS;
    this.reconcileIntervalMs =
      typeof options.reconcileIntervalMs === 'number'
        ? options.reconcileIntervalMs
        : DEFAULT_RECONCILE_INTERVAL_MS;

    this.topLevelFiles = new Map();
    this.topLevelFolders = new Map();

    this.initialized = false;
    this.buildPromise = null;
    this.reconcilePromise = null;
    this.lastRootMtimeNs = null;
    this.lastReconcileCheckAt = 0;

    this.dirtyTopLevel = new Set();
    this.fullRescanNeeded = false;
    this.reconcileNeeded = false;
    this.mutationGeneration = 0;
    this.debounceTimer = null;
    this.watcher = null;
    this.closed = false;

    if (options.watch !== false) {
      this.startWatcher();
    }
  }

  startWatcher() {
    if (this.closed || this.watcher) return;
    try {
      this.watcher = fs.watch(this.rootDir, { persistent: false }, (_eventType, filename) => {
        if (this.closed || !this.initialized) return;
        if (filename) {
          const clean = normalizeRelPath(String(filename));
          const topName = clean.split('/')[0];
          if (!topName || topName.startsWith('.')) return;
          this.dirtyTopLevel.add(topName);
        } else {
          this.fullRescanNeeded = true;
        }
        this.scheduleReconcile();
      });
      this.watcher.on('error', () => {
        this.fullRescanNeeded = true;
      });
    } catch (_) {
      this.watcher = null;
    }
  }

  scheduleReconcile() {
    if (this.closed || this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.reconcile().catch(() => {});
    }, this.reconcileDebounceMs);
    this.debounceTimer.unref?.();
  }

  async _statRootMtimeNs() {
    try {
      const st = await fs.promises.stat(this.rootDir, { bigint: true });
      return st.mtimeNs;
    } catch (_) {
      return null;
    }
  }

  async _buildFolderEntry(folderName, folderPath, folderStat) {
    const entries = await collectArchiveEntriesAsync(folderPath, '');
    const files = new Map();
    const nestedSubDirs = new Set();
    let totalBytes = 0;

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const relPath = `${folderName}/${entry.archiveName}`;
      const filename = path.basename(relPath);
      const size = Number(entry.size) || 0;
      const mtimeMs = Number(entry.mtimeMs) || 0;
      files.set(relPath, { relPath, filename, size, mtimeMs });
      totalBytes += size;

      // Track nested subdirectories so reconciliation can detect deep external drift
      let dirRel = path.posix.dirname(entry.archiveName);
      while (dirRel && dirRel !== '.') {
        const fullRelDir = `${folderName}/${dirRel}`;
        if (nestedSubDirs.has(fullRelDir)) break;
        nestedSubDirs.add(fullRelDir);
        dirRel = path.posix.dirname(dirRel);
      }
    }

    const subDirMtimes = new Map();
    if (nestedSubDirs.size > 0) {
      const dirList = Array.from(nestedSubDirs);
      for (let i = 0; i < dirList.length; i += SUBDIR_STAT_CONCURRENCY) {
        const chunk = dirList.slice(i, i + SUBDIR_STAT_CONCURRENCY);
        await Promise.all(
          chunk.map(async (relDir) => {
            try {
              const st = await fs.promises.lstat(path.join(this.rootDir, relDir));
              if (st.isDirectory() && !st.isSymbolicLink()) {
                subDirMtimes.set(relDir, st.mtimeMs);
              }
            } catch (_) {}
          })
        );
      }
    }

    return {
      name: folderName,
      mtimeMs: folderStat.mtimeMs,
      totalBytes,
      fileCount: files.size,
      files,
      subDirMtimes,
    };
  }

  async _haveSubDirsDrifted(folderEntry) {
    if (!folderEntry || !folderEntry.subDirMtimes || folderEntry.subDirMtimes.size === 0) {
      return false;
    }
    const pairs = Array.from(folderEntry.subDirMtimes.entries());
    for (let i = 0; i < pairs.length; i += SUBDIR_STAT_CONCURRENCY) {
      const chunk = pairs.slice(i, i + SUBDIR_STAT_CONCURRENCY);
      const results = await Promise.all(
        chunk.map(async ([relDir, prevMtimeMs]) => {
          try {
            const st = await fs.promises.lstat(path.join(this.rootDir, relDir));
            if (!st.isDirectory() || st.isSymbolicLink()) return true;
            return st.mtimeMs !== prevMtimeMs;
          } catch (_) {
            return true;
          }
        })
      );
      if (results.some(Boolean)) return true;
    }
    return false;
  }

  async buildFullIndex() {
    if (this.buildPromise) return this.buildPromise;

    this.buildPromise = (async () => {
      const startGen = this.mutationGeneration;
      const nextFiles = new Map();
      const nextFolders = new Map();
      const rootMtimeNs = await this._statRootMtimeNs();

      let dirents = [];
      try {
        dirents = await fs.promises.readdir(this.rootDir, { withFileTypes: true });
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          dirents = [];
        } else {
          throw err;
        }
      }

      for (let i = 0; i < dirents.length; i += TOP_LEVEL_CONCURRENCY) {
        const batch = dirents.slice(i, i + TOP_LEVEL_CONCURRENCY);
        await Promise.all(
          batch.map(async (dirent) => {
            const name = dirent.name;
            if (!name || name.startsWith('.') || dirent.isSymbolicLink()) return;
            const fullPath = path.join(this.rootDir, name);
            let st;
            try {
              st = await fs.promises.lstat(fullPath);
            } catch (_) {
              return;
            }
            if (st.isSymbolicLink()) return;
            if (st.isDirectory()) {
              const folderEntry = await this._buildFolderEntry(name, fullPath, st);
              nextFolders.set(name, folderEntry);
            } else if (st.isFile()) {
              nextFiles.set(name, {
                name,
                relPath: name,
                size: st.size,
                mtimeMs: st.mtimeMs,
              });
            }
          })
        );
      }

      if (this.mutationGeneration === startGen) {
        this.topLevelFiles = nextFiles;
        this.topLevelFolders = nextFolders;
        this.lastRootMtimeNs = rootMtimeNs;
        this.lastReconcileCheckAt = Date.now();
        this.dirtyTopLevel.clear();
        this.fullRescanNeeded = false;
        this.reconcileNeeded = false;
        this.initialized = true;
      } else {
        this.topLevelFiles = nextFiles;
        this.topLevelFolders = nextFolders;
        this.lastRootMtimeNs = rootMtimeNs;
        this.lastReconcileCheckAt = Date.now();
        this.initialized = true;
        this.reconcileNeeded = true;
      }
    })();

    try {
      await this.buildPromise;
    } finally {
      this.buildPromise = null;
    }
  }

  async ensureInitialized() {
    if (this.initialized) return;
    await this.buildFullIndex();
  }

  warmUp() {
    return this.ensureInitialized().catch(() => {});
  }

  async reconcile({ force = false } = {}) {
    if (!this.initialized) {
      await this.buildFullIndex();
      return;
    }
    if (this.reconcilePromise) {
      return this.reconcilePromise;
    }

    this.reconcilePromise = (async () => {
      const startGen = this.mutationGeneration;
      const dirtySet = new Set(this.dirtyTopLevel);
      this.dirtyTopLevel.clear();
      const forceFull = Boolean(force || this.fullRescanNeeded);
      const wasReconcileNeeded = this.reconcileNeeded;
      this.fullRescanNeeded = false;
      this.reconcileNeeded = false;

      const rootMtimeNs = await this._statRootMtimeNs();
      let dirents = [];
      try {
        dirents = await fs.promises.readdir(this.rootDir, { withFileTypes: true });
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          dirents = [];
        } else {
          if (forceFull) this.fullRescanNeeded = true;
          if (wasReconcileNeeded) this.reconcileNeeded = true;
          for (const name of dirtySet) this.dirtyTopLevel.add(name);
          throw err;
        }
      }

      const seenNames = new Set();

      for (let i = 0; i < dirents.length; i += TOP_LEVEL_CONCURRENCY) {
        const batch = dirents.slice(i, i + TOP_LEVEL_CONCURRENCY);
        await Promise.all(
          batch.map(async (dirent) => {
            const name = dirent.name;
            if (!name || name.startsWith('.') || dirent.isSymbolicLink()) return;
            const fullPath = path.join(this.rootDir, name);
            let st;
            try {
              st = await fs.promises.lstat(fullPath);
            } catch (_) {
              return;
            }
            if (st.isSymbolicLink()) return;

            seenNames.add(name);

            if (st.isFile()) {
              this.topLevelFolders.delete(name);
              this.topLevelFiles.set(name, {
                name,
                relPath: name,
                size: st.size,
                mtimeMs: st.mtimeMs,
              });
            } else if (st.isDirectory()) {
              this.topLevelFiles.delete(name);
              const existing = this.topLevelFolders.get(name);
              let needsRebuild =
                !existing ||
                forceFull ||
                existing.mtimeMs !== st.mtimeMs;

              if (!needsRebuild && existing.subDirMtimes.size > 0) {
                needsRebuild = await this._haveSubDirsDrifted(existing);
              }

              if (needsRebuild) {
                const rebuilt = await this._buildFolderEntry(name, fullPath, st);
                this.topLevelFolders.set(name, rebuilt);
              }
            }
          })
        );
      }

      if (this.mutationGeneration !== startGen) {
        this.reconcileNeeded = true;
        return;
      }

      for (const name of Array.from(this.topLevelFiles.keys())) {
        if (!seenNames.has(name)) {
          this.topLevelFiles.delete(name);
        }
      }
      for (const name of Array.from(this.topLevelFolders.keys())) {
        if (!seenNames.has(name)) {
          this.topLevelFolders.delete(name);
        }
      }

      this.lastRootMtimeNs = rootMtimeNs;
      this.lastReconcileCheckAt = Date.now();
    })();

    try {
      await this.reconcilePromise;
    } finally {
      this.reconcilePromise = null;
    }
  }

  async ensureReady() {
    if (!this.initialized) {
      await this.ensureInitialized();
      return;
    }

    if (this.fullRescanNeeded || this.reconcileNeeded || this.dirtyTopLevel.size > 0) {
      await this.reconcile();
      return;
    }

    const currentRootMtimeNs = await this._statRootMtimeNs();
    if (currentRootMtimeNs !== null && currentRootMtimeNs !== this.lastRootMtimeNs) {
      await this.reconcile();
      return;
    }

    const now = Date.now();
    if (now - this.lastReconcileCheckAt >= this.reconcileIntervalMs) {
      this.lastReconcileCheckAt = now;
      this.scheduleReconcile();
    }
  }

  recordFile(relPath, meta = {}) {
    const cleanRel = normalizeRelPath(relPath);
    if (!cleanRel) return;
    const segments = cleanRel.split('/');
    if (segments.some((seg) => !seg || seg.startsWith('.'))) return;

    this.mutationGeneration++;

    const size = Math.max(0, Number(meta.size) || 0);
    const mtimeMs = Number(meta.mtimeMs) || Date.now();

    if (segments.length === 1) {
      const name = segments[0];
      this.topLevelFolders.delete(name);
      this.topLevelFiles.set(name, {
        name,
        relPath: name,
        size,
        mtimeMs,
      });
      this.dirtyTopLevel.delete(name);
    } else {
      const topFolder = segments[0];
      const filename = segments[segments.length - 1];
      if (filename === 'Thumbs.db') return;

      this.topLevelFiles.delete(topFolder);
      let folder = this.topLevelFolders.get(topFolder);
      if (!folder) {
        folder = {
          name: topFolder,
          mtimeMs,
          totalBytes: 0,
          fileCount: 0,
          files: new Map(),
          subDirMtimes: new Map(),
        };
        this.topLevelFolders.set(topFolder, folder);
      }

      const prev = folder.files.get(cleanRel);
      if (prev) {
        folder.totalBytes = Math.max(0, folder.totalBytes - prev.size + size);
      } else {
        folder.totalBytes += size;
        folder.fileCount += 1;
      }
      folder.files.set(cleanRel, {
        relPath: cleanRel,
        filename,
        size,
        mtimeMs,
      });
      if (mtimeMs > folder.mtimeMs) {
        folder.mtimeMs = mtimeMs;
      }
      this.dirtyTopLevel.delete(topFolder);
    }

    if (this.dirtyTopLevel.size === 0 && !this.fullRescanNeeded && this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  removePath(relPath) {
    const cleanRel = normalizeRelPath(relPath);
    if (!cleanRel) return;

    this.mutationGeneration++;

    const slashIdx = cleanRel.indexOf('/');
    if (slashIdx === -1) {
      this.topLevelFiles.delete(cleanRel);
      this.topLevelFolders.delete(cleanRel);
      this.dirtyTopLevel.delete(cleanRel);
    } else {
      const topFolder = cleanRel.slice(0, slashIdx);
      const folder = this.topLevelFolders.get(topFolder);
      if (folder) {
        const directFile = folder.files.get(cleanRel);
        if (directFile) {
          folder.files.delete(cleanRel);
          folder.totalBytes = Math.max(0, folder.totalBytes - directFile.size);
          folder.fileCount = folder.files.size;
        } else {
          const prefix = `${cleanRel}/`;
          for (const [entryRel, entry] of Array.from(folder.files.entries())) {
            if (entryRel.startsWith(prefix)) {
              folder.files.delete(entryRel);
              folder.totalBytes = Math.max(0, folder.totalBytes - entry.size);
            }
          }
          folder.fileCount = folder.files.size;
          folder.subDirMtimes.delete(cleanRel);
          for (const subDir of Array.from(folder.subDirMtimes.keys())) {
            if (subDir.startsWith(prefix)) {
              folder.subDirMtimes.delete(subDir);
            }
          }
        }
      }
      this.dirtyTopLevel.delete(topFolder);
    }

    if (this.dirtyTopLevel.size === 0 && !this.fullRescanNeeded && this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  async syncMtimesForPath(relPath) {
    const rootMtimeNs = await this._statRootMtimeNs();
    if (rootMtimeNs !== null) {
      this.lastRootMtimeNs = rootMtimeNs;
    }

    const cleanRel = normalizeRelPath(relPath);
    if (!cleanRel) return;

    const segments = cleanRel.split('/');
    const topFolder = segments[0];
    const folder = this.topLevelFolders.get(topFolder);
    if (!folder) return;

    try {
      const folderStat = await fs.promises.lstat(path.join(this.rootDir, topFolder));
      if (folderStat.isDirectory() && !folderStat.isSymbolicLink()) {
        folder.mtimeMs = folderStat.mtimeMs;
      }
    } catch (_) {}

    if (segments.length > 2) {
      let currentRel = topFolder;
      for (let i = 1; i < segments.length - 1; i++) {
        currentRel = `${currentRel}/${segments[i]}`;
        try {
          const subStat = await fs.promises.lstat(path.join(this.rootDir, currentRel));
          if (subStat.isDirectory() && !subStat.isSymbolicLink()) {
            folder.subDirMtimes.set(currentRel, subStat.mtimeMs);
          }
        } catch (_) {}
      }
    }
  }

  isFolderFresh(relFolderPath, currentMtimeMs) {
    if (!this.initialized || this.fullRescanNeeded) return false;
    const cleanRel = normalizeRelPath(relFolderPath);
    if (!cleanRel) return false;
    const slashIdx = cleanRel.indexOf('/');
    const topFolder = slashIdx === -1 ? cleanRel : cleanRel.slice(0, slashIdx);
    if (this.dirtyTopLevel.has(topFolder)) return false;

    const folder = this.topLevelFolders.get(topFolder);
    if (!folder) return false;
    if (slashIdx === -1) {
      return folder.mtimeMs === currentMtimeMs;
    }
    return folder.subDirMtimes.get(cleanRel) === currentMtimeMs;
  }

  getFolderEntries(relFolderPath) {
    const cleanRel = normalizeRelPath(relFolderPath);
    if (!cleanRel) return null;
    const slashIdx = cleanRel.indexOf('/');
    const topFolder = slashIdx === -1 ? cleanRel : cleanRel.slice(0, slashIdx);
    const folder = this.topLevelFolders.get(topFolder);
    if (!folder) return null;
    if (slashIdx === -1) {
      return folder.files.values();
    }
    const prefix = `${cleanRel}/`;
    const matched = [];
    for (const entry of folder.files.values()) {
      if (entry.relPath.startsWith(prefix)) {
        matched.push(entry);
      }
    }
    return matched;
  }

  resetForBenchmark() {
    this.initialized = false;
    this.buildPromise = null;
    this.reconcilePromise = null;
    this.lastRootMtimeNs = null;
    this.lastReconcileCheckAt = 0;
    this.dirtyTopLevel.clear();
    this.fullRescanNeeded = false;
    this.reconcileNeeded = false;
    this.topLevelFiles.clear();
    this.topLevelFolders.clear();
  }

  close() {
    this.closed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch (_) {}
      this.watcher = null;
    }
  }
}

module.exports = {
  VaultIndex,
  normalizeRelPath,
};
