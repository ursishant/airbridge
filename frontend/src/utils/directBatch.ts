export type DirectBatchFileStatus =
  | 'ready'
  | 'queued'
  | 'sending'
  | 'receiving'
  | 'done'
  | 'failed'
  | 'skipped';

export type DirectDeliveryMode = 'direct' | 'vault';

export interface DirectBatchManifestItem {
  fileId: string;
  name: string;
  relativePath: string;
  size: number;
  mime: string;
}

export interface DirectBatchRow extends DirectBatchManifestItem {
  file?: File;
  selected: boolean;
  status: DirectBatchFileStatus;
  transferred: number;
  error?: string;
}

export interface DirectBatchComposerItem {
  file: File;
  relativePath: string;
}

export interface DirectDropRecipient {
  peerId: string;
  peerName: string;
}

export interface DirectBatchComposerRequest {
  peerId: string;
  peerName: string;
  recipients?: DirectDropRecipient[];
  items: DirectBatchComposerItem[];
  initialPicker?: 'files' | 'folder';
  nonce: number;
}

export type RecipientQueueStatus =
  | 'queued'
  | 'active'
  | 'done'
  | 'declined'
  | 'skipped'
  | 'failed';

export interface RecipientQueueEntry extends DirectDropRecipient {
  status: RecipientQueueStatus;
  error?: string;
  errorLang?: 'en';
  completedFiles?: number;
  totalFiles?: number;
}

export interface RecipientQueueState {
  items: DirectBatchComposerItem[];
  recipients: RecipientQueueEntry[];
  activeIndex: number;
}

export interface RecipientQueueSummary {
  totalCount: number;
  completedCount: number;
  declinedCount: number;
  skippedCount: number;
  failedCount: number;
  remainingCount: number;
  retryableCount: number;
  activeRecipient: RecipientQueueEntry | null;
  isFinished: boolean;
}

export interface DirectBatchSelectionSummary {
  selectedCount: number;
  totalCount: number;
  selectedBytes: number;
  totalBytes: number;
  allSelected: boolean;
}

export interface DirectBatchProgressSummary {
  doneCount: number;
  failedCount: number;
  skippedCount: number;
  queuedCount: number;
  activeCount: number;
  activeTotalCount: number;
  transferredBytes: number;
  expectedBytes: number;
}

export function sanitizeRelativeDisplayPath(raw: string | null | undefined, fallbackName = 'file'): string {
  const normalized = String(raw || '')
    .replace(/\\/g, '/')
    .trim();
  const segments = normalized
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg !== '' && seg !== '.' && seg !== '..');
  if (segments.length === 0) {
    return fallbackName || 'file';
  }
  return segments.join('/');
}

export function detectCommonRootFolder(relativePaths: string[]): string | null {
  if (relativePaths.length === 0) return null;
  let root: string | null = null;
  for (const rel of relativePaths) {
    const clean = sanitizeRelativeDisplayPath(rel, '');
    const slashIdx = clean.indexOf('/');
    if (slashIdx <= 0) {
      return null;
    }
    const candidate = clean.slice(0, slashIdx);
    if (root === null) {
      root = candidate;
    } else if (root !== candidate) {
      return null;
    }
  }
  return root;
}

export function getDisplayFolderSubpath(relativePath: string, rootFolder: string | null): string {
  const clean = sanitizeRelativeDisplayPath(relativePath, '');
  const trimmed =
    rootFolder && clean.startsWith(`${rootFolder}/`) ? clean.slice(rootFolder.length + 1) : clean;
  const lastSlash = trimmed.lastIndexOf('/');
  if (lastSlash <= 0) return '';
  return trimmed.slice(0, lastSlash);
}

export function buildBatchRowsFromComposerItems(
  items: DirectBatchComposerItem[],
  idPrefix = 'f'
): { rows: DirectBatchRow[]; folderName: string | null; totalSize: number } {
  const rows: DirectBatchRow[] = [];
  let totalSize = 0;

  for (let i = 0; i < items.length; i += 1) {
    const entry = items[i];
    if (!entry?.file) continue;
    const name = entry.file.name || `file-${i + 1}`;
    const relativePath = sanitizeRelativeDisplayPath(entry.relativePath || name, name);
    const size = Math.max(0, Number(entry.file.size) || 0);
    totalSize += size;
    rows.push({
      fileId: `${idPrefix}_${i + 1}`,
      name,
      relativePath,
      size,
      mime: entry.file.type || 'application/octet-stream',
      file: entry.file,
      selected: true,
      status: 'queued',
      transferred: 0,
    });
  }

  const folderName = detectCommonRootFolder(rows.map((r) => r.relativePath));
  return { rows, folderName, totalSize };
}

export function buildIncomingBatchRows(manifest: DirectBatchManifestItem[]): {
  rows: DirectBatchRow[];
  folderName: string | null;
  totalSize: number;
} {
  const rows: DirectBatchRow[] = [];
  let totalSize = 0;

  for (let i = 0; i < manifest.length; i += 1) {
    const item = manifest[i];
    if (!item) continue;
    const name = String(item.name || `file-${i + 1}`);
    const relativePath = sanitizeRelativeDisplayPath(item.relativePath || name, name);
    const size = Math.max(0, Number(item.size) || 0);
    totalSize += size;
    rows.push({
      fileId: String(item.fileId || `f_${i + 1}`),
      name,
      relativePath,
      size,
      mime: String(item.mime || 'application/octet-stream'),
      selected: true,
      status: 'ready',
      transferred: 0,
    });
  }

  const folderName = detectCommonRootFolder(rows.map((r) => r.relativePath));
  return { rows, folderName, totalSize };
}

export function toBatchManifest(rows: DirectBatchRow[]): DirectBatchManifestItem[] {
  return rows.map((r) => ({
    fileId: r.fileId,
    name: r.name,
    relativePath: r.relativePath,
    size: r.size,
    mime: r.mime,
  }));
}

export function summarizeBatchSelection(rows: DirectBatchRow[]): DirectBatchSelectionSummary {
  let selectedCount = 0;
  let selectedBytes = 0;
  let totalBytes = 0;

  for (const row of rows) {
    totalBytes += row.size;
    if (row.selected) {
      selectedCount += 1;
      selectedBytes += row.size;
    }
  }

  return {
    selectedCount,
    totalCount: rows.length,
    selectedBytes,
    totalBytes,
    allSelected: rows.length > 0 && selectedCount === rows.length,
  };
}

export function summarizeBatchProgress(rows: DirectBatchRow[]): DirectBatchProgressSummary {
  let doneCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let queuedCount = 0;
  let activeCount = 0;
  let transferredBytes = 0;
  let expectedBytes = 0;

  for (const row of rows) {
    if (row.status === 'skipped') {
      skippedCount += 1;
      continue;
    }
    expectedBytes += row.size;
    if (row.status === 'done') {
      doneCount += 1;
      transferredBytes += row.size;
    } else if (row.status === 'failed') {
      failedCount += 1;
    } else if (row.status === 'sending' || row.status === 'receiving') {
      activeCount += 1;
      transferredBytes += Math.min(row.size, Math.max(0, row.transferred));
    } else {
      queuedCount += 1;
    }
  }

  return {
    doneCount,
    failedCount,
    skippedCount,
    queuedCount,
    activeCount,
    activeTotalCount: rows.length - skippedCount,
    transferredBytes,
    expectedBytes,
  };
}

export function applyAcceptedFileIds(rows: DirectBatchRow[], acceptedFileIds: readonly string[]): DirectBatchRow[] {
  const acceptedSet = new Set(acceptedFileIds);
  return rows.map((row) => {
    const accepted = acceptedSet.has(row.fileId);
    return {
      ...row,
      selected: accepted,
      status: accepted ? 'queued' : 'skipped',
      transferred: 0,
      error: undefined,
    };
  });
}

export function toggleRowSelection(rows: DirectBatchRow[], fileId: string): DirectBatchRow[] {
  return rows.map((row) => {
    if (row.fileId !== fileId) return row;
    const nextSelected = !row.selected;
    return {
      ...row,
      selected: nextSelected,
      status: nextSelected ? 'ready' : 'skipped',
    };
  });
}

export function toggleAllRowSelections(rows: DirectBatchRow[]): DirectBatchRow[] {
  const allSelected = rows.length > 0 && rows.every((r) => r.selected);
  const nextSelected = !allSelected;
  return rows.map((row) => ({
    ...row,
    selected: nextSelected,
    status: nextSelected ? 'ready' : 'skipped',
  }));
}

export function markRowsForRetry(rows: DirectBatchRow[], targetFileId?: string): DirectBatchRow[] {
  return rows.map((row) => {
    if (row.status !== 'failed') return row;
    if (targetFileId && row.fileId !== targetFileId) return row;
    return {
      ...row,
      status: 'queued',
      transferred: 0,
      error: undefined,
    };
  });
}

export function findNextQueuedRow(rows: DirectBatchRow[]): DirectBatchRow | null {
  return rows.find((r) => r.status === 'queued') ?? null;
}

export function mergeComposerItems(
  existing: DirectBatchComposerItem[],
  incoming: DirectBatchComposerItem[]
): DirectBatchComposerItem[] {
  const seen = new Set(
    existing.map((item) => `${sanitizeRelativeDisplayPath(item.relativePath, item.file.name)}::${item.file.size}`)
  );
  const next = [...existing];
  for (const item of incoming) {
    if (!item?.file) continue;
    const rel = sanitizeRelativeDisplayPath(item.relativePath || item.file.name, item.file.name);
    const key = `${rel}::${item.file.size}`;
    if (seen.has(key)) continue;
    seen.add(key);
    next.push({ file: item.file, relativePath: rel });
  }
  return next;
}

export function normalizeComposerRecipients(
  request: Pick<DirectBatchComposerRequest, 'peerId' | 'peerName' | 'recipients'>
): DirectDropRecipient[] {
  const source: DirectDropRecipient[] =
    Array.isArray(request.recipients) && request.recipients.length > 0
      ? request.recipients
      : request.peerId
        ? [{ peerId: request.peerId, peerName: request.peerName }]
        : [];
  const seen = new Set<string>();
  const normalized: DirectDropRecipient[] = [];
  for (const entry of source) {
    const peerId = String(entry?.peerId || '').trim();
    if (!peerId || seen.has(peerId)) continue;
    seen.add(peerId);
    const peerName = String(entry?.peerName || '').trim() || peerId;
    normalized.push({ peerId, peerName });
  }
  return normalized;
}

export function createRecipientQueue(
  recipients: readonly DirectDropRecipient[],
  items: readonly DirectBatchComposerItem[]
): RecipientQueueState {
  const normalized = normalizeComposerRecipients({
    peerId: '',
    peerName: '',
    recipients: [...recipients],
  });
  const validItems = items.filter((item) => Boolean(item?.file));
  const entries: RecipientQueueEntry[] = normalized.map((recipient, idx) => ({
    peerId: recipient.peerId,
    peerName: recipient.peerName,
    status: idx === 0 ? 'active' : 'queued',
  }));
  return {
    items: validItems,
    recipients: entries,
    activeIndex: entries.length > 0 ? 0 : -1,
  };
}

export function completeActiveRecipient(
  queue: RecipientQueueState,
  outcome: 'done' | 'declined' | 'skipped' | 'failed',
  details?: {
    error?: string;
    errorLang?: 'en';
    completedFiles?: number;
    totalFiles?: number;
  }
): { queue: RecipientQueueState; nextRecipient: RecipientQueueEntry | null } {
  if (queue.activeIndex < 0 || queue.activeIndex >= queue.recipients.length) {
    return { queue, nextRecipient: null };
  }
  const updated: RecipientQueueEntry[] = queue.recipients.map((entry, idx) => {
    if (idx !== queue.activeIndex) return entry;
    return {
      ...entry,
      status: outcome,
      error: outcome === 'done' || outcome === 'skipped' ? undefined : details?.error,
      errorLang: outcome === 'done' || outcome === 'skipped' ? undefined : details?.errorLang,
      completedFiles: details?.completedFiles ?? entry.completedFiles,
      totalFiles: details?.totalFiles ?? entry.totalFiles,
    };
  });

  let nextIndex = -1;
  for (let i = queue.activeIndex + 1; i < updated.length; i += 1) {
    if (updated[i].status === 'queued') {
      nextIndex = i;
      break;
    }
  }
  if (nextIndex === -1) {
    nextIndex = updated.findIndex((entry) => entry.status === 'queued');
  }

  if (nextIndex >= 0) {
    updated[nextIndex] = {
      ...updated[nextIndex],
      status: 'active',
      error: undefined,
      errorLang: undefined,
    };
    return {
      queue: {
        ...queue,
        recipients: updated,
        activeIndex: nextIndex,
      },
      nextRecipient: updated[nextIndex],
    };
  }

  return {
    queue: {
      ...queue,
      recipients: updated,
      activeIndex: -1,
    },
    nextRecipient: null,
  };
}

export function summarizeRecipientQueue(queue: RecipientQueueState): RecipientQueueSummary {
  let completedCount = 0;
  let declinedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let remainingCount = 0;

  for (const entry of queue.recipients) {
    switch (entry.status) {
      case 'done':
        completedCount += 1;
        break;
      case 'declined':
        declinedCount += 1;
        break;
      case 'skipped':
        skippedCount += 1;
        break;
      case 'failed':
        failedCount += 1;
        break;
      case 'queued':
        remainingCount += 1;
        break;
      default:
        break;
    }
  }

  const activeRecipient =
    queue.activeIndex >= 0 && queue.activeIndex < queue.recipients.length
      ? queue.recipients[queue.activeIndex]
      : null;

  return {
    totalCount: queue.recipients.length,
    completedCount,
    declinedCount,
    skippedCount,
    failedCount,
    remainingCount,
    retryableCount: failedCount + declinedCount,
    activeRecipient,
    isFinished: activeRecipient === null && remainingCount === 0,
  };
}

export function prepareRecipientQueueRetry(
  queue: RecipientQueueState,
  targetPeerId?: string
): { queue: RecipientQueueState; nextRecipient: RecipientQueueEntry | null } {
  const updated: RecipientQueueEntry[] = queue.recipients.map((entry) => {
    const isRetryable = entry.status === 'failed' || entry.status === 'declined';
    if (!isRetryable) return entry;
    if (targetPeerId && entry.peerId !== targetPeerId) return entry;
    return {
      ...entry,
      status: 'queued',
      error: undefined,
      errorLang: undefined,
      completedFiles: undefined,
      totalFiles: undefined,
    };
  });

  const nextIndex = updated.findIndex((entry) => entry.status === 'queued');
  if (nextIndex === -1) {
    return { queue, nextRecipient: null };
  }

  updated[nextIndex] = {
    ...updated[nextIndex],
    status: 'active',
  };

  return {
    queue: {
      ...queue,
      recipients: updated,
      activeIndex: nextIndex,
    },
    nextRecipient: updated[nextIndex],
  };
}
