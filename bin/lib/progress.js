'use strict';

const DEFAULT_INTERVAL_MS = 80;
const BAR_WIDTH = 20;

function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num < 0) return '0 B';
  if (num < 1024) return `${Math.round(num)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = num / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(1)} ${units[idx]}`;
}

function formatSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return '0 B/s';
  }
  return `${formatBytes(bytesPerSec)}/s`;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '--';
  }
  const rounded = Math.ceil(seconds);
  if (rounded < 60) {
    return `${rounded}s`;
  }
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins < 60) {
    return `${mins}m${String(secs).padStart(2, '0')}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h${String(remMins).padStart(2, '0')}m`;
}

function truncateLine(text, maxWidth) {
  if (!Number.isFinite(maxWidth) || maxWidth <= 0 || text.length <= maxWidth) {
    return text;
  }
  if (maxWidth <= 3) {
    return text.slice(0, maxWidth);
  }
  return `${text.slice(0, maxWidth - 3)}...`;
}

function renderProgressLine(state, options = {}) {
  const {
    label = 'Transferring',
    transferredBytes = 0,
    totalBytes = null,
    completedFiles = 0,
    totalFiles = null,
    bytesPerSec = 0,
    currentFile = null,
  } = state;
  const maxWidth =
    Number.isFinite(options.columns) && options.columns > 0
      ? options.columns - 1
      : 0;

  const hasKnownTotal = Number.isFinite(totalBytes) && totalBytes > 0;
  const parts = [];

  if (label) {
    parts.push(label);
  }

  if (hasKnownTotal) {
    const clampedTransferred = Math.max(
      0,
      Math.min(transferredBytes, totalBytes),
    );
    const ratio = clampedTransferred / totalBytes;
    const filled = Math.round(ratio * BAR_WIDTH);
    const bar = `${'#'.repeat(filled)}${'-'.repeat(BAR_WIDTH - filled)}`;
    const pct = `${(ratio * 100).toFixed(1)}%`;
    parts.push(`[${bar}] ${pct}`);
    parts.push(`${formatBytes(transferredBytes)} / ${formatBytes(totalBytes)}`);
  } else {
    parts.push(formatBytes(transferredBytes));
  }

  parts.push(formatSpeed(bytesPerSec));

  if (hasKnownTotal) {
    const remaining = Math.max(0, totalBytes - transferredBytes);
    const etaSec =
      remaining === 0
        ? 0
        : bytesPerSec > 0
          ? remaining / bytesPerSec
          : Infinity;
    parts.push(`ETA ${formatEta(etaSec)}`);
  }

  if (Number.isFinite(totalFiles) && totalFiles > 0) {
    const shownDone = Math.max(0, Math.min(completedFiles, totalFiles));
    parts.push(`${shownDone}/${totalFiles} files`);
  } else if (completedFiles > 0) {
    parts.push(`${completedFiles} files`);
  }

  if (currentFile) {
    parts.push(String(currentFile));
  }

  return truncateLine(parts.join(' | '), maxWidth);
}

function createProgressReporter(options = {}) {
  const {
    stream = process.stderr,
    enabled = true,
    label = 'Transferring',
    totalBytes = null,
    totalFiles = null,
    intervalMs = DEFAULT_INTERVAL_MS,
    now = () => Date.now(),
  } = options;

  const isActive = Boolean(enabled && stream && stream.isTTY);
  const startTime = now();
  let lastRenderTime = 0;
  let hasRendered = false;

  const state = {
    label,
    transferredBytes: 0,
    totalBytes:
      Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : null,
    completedFiles: 0,
    totalFiles:
      Number.isFinite(totalFiles) && totalFiles > 0 ? totalFiles : null,
    currentFile: null,
  };

  function computeBytesPerSec(currentNow) {
    const elapsedSec = (currentNow - startTime) / 1000;
    if (elapsedSec <= 0) return 0;
    return state.transferredBytes / elapsedSec;
  }

  function render(force = false) {
    if (!isActive) return false;
    const currentNow = now();
    if (!force && hasRendered && currentNow - lastRenderTime < intervalMs) {
      return false;
    }
    lastRenderTime = currentNow;
    hasRendered = true;
    const line = renderProgressLine(
      {
        ...state,
        bytesPerSec: computeBytesPerSec(currentNow),
      },
      { columns: stream.columns },
    );
    stream.write(`\r\x1b[2K${line}`);
    return true;
  }

  function update(patch = {}, force = false) {
    if (
      patch.transferredBytes !== undefined &&
      Number.isFinite(patch.transferredBytes)
    ) {
      state.transferredBytes = Math.max(0, patch.transferredBytes);
    }
    if (patch.totalBytes !== undefined) {
      state.totalBytes =
        Number.isFinite(patch.totalBytes) && patch.totalBytes > 0
          ? patch.totalBytes
          : null;
    }
    if (
      patch.completedFiles !== undefined &&
      Number.isFinite(patch.completedFiles)
    ) {
      state.completedFiles = Math.max(0, patch.completedFiles);
    }
    if (patch.totalFiles !== undefined) {
      state.totalFiles =
        Number.isFinite(patch.totalFiles) && patch.totalFiles > 0
          ? patch.totalFiles
          : null;
    }
    if (patch.currentFile !== undefined) {
      state.currentFile = patch.currentFile;
    }
    if (patch.label !== undefined) {
      state.label = patch.label;
    }
    return render(force);
  }

  function addBytes(delta, force = false) {
    if (!Number.isFinite(delta) || delta <= 0) return false;
    state.transferredBytes += delta;
    return render(force);
  }

  function addTotals({
    totalBytes: bytesDelta = 0,
    totalFiles: filesDelta = 0,
  }) {
    if (Number.isFinite(bytesDelta) && bytesDelta > 0) {
      state.totalBytes = (state.totalBytes || 0) + bytesDelta;
    }
    if (Number.isFinite(filesDelta) && filesDelta > 0) {
      state.totalFiles = (state.totalFiles || 0) + filesDelta;
    }
  }

  function incrementFiles(delta = 1, currentFile = undefined, force = false) {
    if (Number.isFinite(delta) && delta > 0) {
      state.completedFiles += delta;
    }
    if (currentFile !== undefined) {
      state.currentFile = currentFile;
    }
    return render(force);
  }

  function clear() {
    if (!isActive || !hasRendered) return;
    stream.write('\r\x1b[2K');
    hasRendered = false;
  }

  return {
    isActive,
    getState: () => ({ ...state }),
    update,
    addBytes,
    addTotals,
    incrementFiles,
    render,
    clear,
  };
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  formatBytes,
  formatSpeed,
  formatEta,
  renderProgressLine,
  createProgressReporter,
};
