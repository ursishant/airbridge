import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyAcceptedFileIds,
  buildBatchRowsFromComposerItems,
  buildIncomingBatchRows,
  completeActiveRecipient,
  createRecipientQueue,
  detectCommonRootFolder,
  findNextQueuedRow,
  getDisplayFolderSubpath,
  markRowsForRetry,
  mergeComposerItems,
  normalizeComposerRecipients,
  prepareRecipientQueueRetry,
  sanitizeRelativeDisplayPath,
  summarizeBatchProgress,
  summarizeBatchSelection,
  summarizeRecipientQueue,
  toggleAllRowSelections,
  toggleRowSelection,
} from '../src/utils/directBatch.ts';

function makeFile(name: string, size: number, type = 'application/octet-stream'): File {
  const bytes = new Uint8Array(size);
  return new File([bytes], name, { type });
}

describe('directBatch helpers', () => {
  it('sanitizes relative display paths and detects common root folders', () => {
    assert.equal(sanitizeRelativeDisplayPath('../design-kit\\sub\\hero.png'), 'design-kit/sub/hero.png');
    assert.equal(sanitizeRelativeDisplayPath('/../../', 'fallback.bin'), 'fallback.bin');

    assert.equal(
      detectCommonRootFolder(['design-kit/hero.png', 'design-kit/docs/slides.pdf']),
      'design-kit'
    );
    assert.equal(detectCommonRootFolder(['design-kit/hero.png', 'other/slides.pdf']), null);
    assert.equal(detectCommonRootFolder(['hero.png', 'slides.pdf']), null);

    assert.equal(getDisplayFolderSubpath('design-kit/assets/hero.png', 'design-kit'), 'assets');
    assert.equal(getDisplayFolderSubpath('design-kit/hero.png', 'design-kit'), '');
  });

  it('tracks selective pre-accept checkboxes and live totals', () => {
    const { rows, folderName, totalSize } = buildIncomingBatchRows([
      { fileId: 'f1', name: 'hero.png', relativePath: 'design-kit/hero.png', size: 4200, mime: 'image/png' },
      { fileId: 'f2', name: 'slides.pdf', relativePath: 'design-kit/slides.pdf', size: 12800, mime: 'application/pdf' },
      { fileId: 'f3', name: 'clip.mp4', relativePath: 'design-kit/clip.mp4', size: 10900, mime: 'video/mp4' },
    ]);

    assert.equal(folderName, 'design-kit');
    assert.equal(totalSize, 27900);

    const afterUncheck = toggleRowSelection(rows, 'f3');
    const summary = summarizeBatchSelection(afterUncheck);
    assert.equal(summary.selectedCount, 2);
    assert.equal(summary.totalCount, 3);
    assert.equal(summary.selectedBytes, 17000);
    assert.equal(summary.allSelected, false);
    assert.equal(afterUncheck[2].status, 'skipped');

    const reselected = toggleAllRowSelections(afterUncheck);
    assert.equal(summarizeBatchSelection(reselected).allSelected, true);

    const deselected = toggleAllRowSelections(reselected);
    assert.equal(summarizeBatchSelection(deselected).selectedCount, 0);
  });

  it('applies acceptedFileIds and supports single-file and batch-level retry without resetting done rows', () => {
    const built = buildBatchRowsFromComposerItems([
      { file: makeFile('a.txt', 100, 'text/plain'), relativePath: 'kit/a.txt' },
      { file: makeFile('b.txt', 200, 'text/plain'), relativePath: 'kit/b.txt' },
      { file: makeFile('c.txt', 300, 'text/plain'), relativePath: 'kit/c.txt' },
      { file: makeFile('d.txt', 400, 'text/plain'), relativePath: 'kit/d.txt' },
    ]);

    const accepted = applyAcceptedFileIds(built.rows, ['f_1', 'f_2', 'f_4']);
    assert.equal(accepted[2].status, 'skipped');
    assert.equal(accepted[0].status, 'queued');

    // Simulate f_1 done, f_2 failed, f_4 failed.
    const partial = accepted.map((r) => {
      if (r.fileId === 'f_1') return { ...r, status: 'done' as const, transferred: r.size };
      if (r.fileId === 'f_2') return { ...r, status: 'failed' as const, error: 'Network blip' };
      if (r.fileId === 'f_4') return { ...r, status: 'failed' as const, error: 'Timeout' };
      return r;
    });

    const prog = summarizeBatchProgress(partial);
    assert.equal(prog.doneCount, 1);
    assert.equal(prog.failedCount, 2);
    assert.equal(prog.skippedCount, 1);
    assert.equal(prog.transferredBytes, 100);
    assert.equal(prog.expectedBytes, 700);

    // Retry single file f_2 only
    const retrySingle = markRowsForRetry(partial, 'f_2');
    assert.equal(retrySingle[0].status, 'done');
    assert.equal(retrySingle[1].status, 'queued');
    assert.equal(retrySingle[1].error, undefined);
    assert.equal(retrySingle[3].status, 'failed');
    assert.equal(findNextQueuedRow(retrySingle)?.fileId, 'f_2');

    // Retry all failed files
    const retryAll = markRowsForRetry(partial);
    assert.equal(retryAll[0].status, 'done');
    assert.equal(retryAll[1].status, 'queued');
    assert.equal(retryAll[2].status, 'skipped');
    assert.equal(retryAll[3].status, 'queued');
  });

  it('deduplicates composer items by relative path and size', () => {
    const f1 = makeFile('hero.png', 100, 'image/png');
    const f2 = makeFile('notes.md', 50, 'text/markdown');
    const merged = mergeComposerItems(
      [{ file: f1, relativePath: 'kit/hero.png' }],
      [
        { file: makeFile('hero.png', 100, 'image/png'), relativePath: 'kit/hero.png' },
        { file: f2, relativePath: 'kit/notes.md' },
      ]
    );
    assert.equal(merged.length, 2);
    assert.equal(merged[1].relativePath, 'kit/notes.md');
  });

  it('normalizes single-peer and multi-recipient composer requests while deduplicating IDs', () => {
    const single = normalizeComposerRecipients({
      peerId: 'peer-1',
      peerName: 'Pixel 9',
    });
    assert.deepEqual(single, [{ peerId: 'peer-1', peerName: 'Pixel 9' }]);

    const multi = normalizeComposerRecipients({
      peerId: 'peer-1',
      peerName: 'Pixel 9',
      recipients: [
        { peerId: 'peer-1', peerName: 'Pixel 9' },
        { peerId: 'peer-2', peerName: 'MacBook Pro' },
        { peerId: 'peer-1', peerName: 'Duplicate Pixel' },
        { peerId: '   ', peerName: 'Blank ID' },
        { peerId: 'peer-3', peerName: '   ' },
      ],
    });
    assert.deepEqual(multi, [
      { peerId: 'peer-1', peerName: 'Pixel 9' },
      { peerId: 'peer-2', peerName: 'MacBook Pro' },
      { peerId: 'peer-3', peerName: 'peer-3' },
    ]);
  });

  it('advances sequentially through multi-recipient queues across done, declined, skipped, and failed outcomes', () => {
    const items = [
      { file: makeFile('deck.pdf', 512, 'application/pdf'), relativePath: 'deck.pdf' },
    ];
    const initial = createRecipientQueue(
      [
        { peerId: 'peer-a', peerName: 'Alpha' },
        { peerId: 'peer-b', peerName: 'Beta' },
        { peerId: 'peer-c', peerName: 'Gamma' },
        { peerId: 'peer-d', peerName: 'Delta' },
      ],
      items
    );

    assert.equal(initial.activeIndex, 0);
    assert.equal(initial.items.length, 1);
    assert.deepEqual(
      initial.recipients.map((entry) => entry.status),
      ['active', 'queued', 'queued', 'queued']
    );

    const startSummary = summarizeRecipientQueue(initial);
    assert.equal(startSummary.activeRecipient?.peerId, 'peer-a');
    assert.equal(startSummary.remainingCount, 3);
    assert.equal(startSummary.isFinished, false);

    // peer-a completes successfully -> peer-b becomes active
    const stepA = completeActiveRecipient(initial, 'done', { completedFiles: 1, totalFiles: 1 });
    assert.equal(stepA.nextRecipient?.peerId, 'peer-b');
    assert.equal(stepA.queue.activeIndex, 1);
    assert.equal(stepA.queue.recipients[0].status, 'done');
    assert.equal(stepA.queue.recipients[0].completedFiles, 1);
    assert.equal(stepA.queue.recipients[1].status, 'active');

    // peer-b declines -> peer-c becomes active
    const stepB = completeActiveRecipient(stepA.queue, 'declined', { error: 'Declined by recipient' });
    assert.equal(stepB.nextRecipient?.peerId, 'peer-c');
    assert.equal(stepB.queue.activeIndex, 2);
    assert.equal(stepB.queue.recipients[1].status, 'declined');
    assert.equal(stepB.queue.recipients[1].error, 'Declined by recipient');
    assert.equal(stepB.queue.recipients[2].status, 'active');

    // peer-c is skipped by user -> peer-d becomes active
    const stepC = completeActiveRecipient(stepB.queue, 'skipped');
    assert.equal(stepC.nextRecipient?.peerId, 'peer-d');
    assert.equal(stepC.queue.activeIndex, 3);
    assert.equal(stepC.queue.recipients[2].status, 'skipped');
    assert.equal(stepC.queue.recipients[2].error, undefined);
    assert.equal(stepC.queue.recipients[3].status, 'active');

    // peer-d times out / fails -> queue reaches finished state
    const stepD = completeActiveRecipient(stepC.queue, 'failed', {
      error: 'Timed out waiting for response',
    });
    assert.equal(stepD.nextRecipient, null);
    assert.equal(stepD.queue.activeIndex, -1);
    assert.equal(stepD.queue.recipients[3].status, 'failed');
    assert.equal(stepD.queue.recipients[3].error, 'Timed out waiting for response');

    const finalSummary = summarizeRecipientQueue(stepD.queue);
    assert.equal(finalSummary.totalCount, 4);
    assert.equal(finalSummary.completedCount, 1);
    assert.equal(finalSummary.declinedCount, 1);
    assert.equal(finalSummary.skippedCount, 1);
    assert.equal(finalSummary.failedCount, 1);
    assert.equal(finalSummary.remainingCount, 0);
    assert.equal(finalSummary.retryableCount, 2);
    assert.equal(finalSummary.isFinished, true);
    assert.equal(finalSummary.activeRecipient, null);
  });

  it('retries failed or declined recipients without resetting completed peers or losing held files', () => {
    const heldFile = makeFile('report.csv', 256, 'text/csv');
    const queue = createRecipientQueue(
      [
        { peerId: 'peer-1', peerName: 'One' },
        { peerId: 'peer-2', peerName: 'Two' },
        { peerId: 'peer-3', peerName: 'Three' },
      ],
      [{ file: heldFile, relativePath: 'report.csv' }]
    );

    const after1 = completeActiveRecipient(queue, 'done');
    const after2 = completeActiveRecipient(after1.queue, 'declined', { error: 'Declined' });
    const after3 = completeActiveRecipient(after2.queue, 'failed', { error: 'Connection dropped' });
    const finished = after3.queue;

    // Retry a single failed peer only
    const retrySingle = prepareRecipientQueueRetry(finished, 'peer-3');
    assert.equal(retrySingle.nextRecipient?.peerId, 'peer-3');
    assert.equal(retrySingle.queue.activeIndex, 2);
    assert.equal(retrySingle.queue.recipients[0].status, 'done');
    assert.equal(retrySingle.queue.recipients[1].status, 'declined');
    assert.equal(retrySingle.queue.recipients[2].status, 'active');
    assert.equal(retrySingle.queue.recipients[2].error, undefined);
    assert.equal(retrySingle.queue.items[0].file, heldFile);

    // Retry all retryable (declined + failed) peers
    const retryAll = prepareRecipientQueueRetry(finished);
    assert.equal(retryAll.nextRecipient?.peerId, 'peer-2');
    assert.equal(retryAll.queue.activeIndex, 1);
    assert.equal(retryAll.queue.recipients[0].status, 'done');
    assert.equal(retryAll.queue.recipients[1].status, 'active');
    assert.equal(retryAll.queue.recipients[1].error, undefined);
    assert.equal(retryAll.queue.recipients[2].status, 'queued');
    assert.equal(retryAll.queue.recipients[2].error, undefined);
    assert.equal(retryAll.queue.items[0].file, heldFile);

    // Advancing after retrying peer-2 moves to peer-3
    const afterPeer2 = completeActiveRecipient(retryAll.queue, 'done');
    assert.equal(afterPeer2.nextRecipient?.peerId, 'peer-3');
    assert.equal(afterPeer2.queue.activeIndex, 2);
    assert.equal(afterPeer2.queue.recipients[1].status, 'done');
    assert.equal(afterPeer2.queue.recipients[2].status, 'active');
  });
});
