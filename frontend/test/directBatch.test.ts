import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyAcceptedFileIds,
  buildBatchRowsFromComposerItems,
  buildBatchStatusAnnouncement,
  buildIncomingBatchRows,
  detectCommonRootFolder,
  findNextQueuedRow,
  getBatchProgressMilestone,
  getDisplayFolderSubpath,
  markRowsForRetry,
  mergeComposerItems,
  sanitizeRelativeDisplayPath,
  summarizeBatchProgress,
  summarizeBatchSelection,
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

  it('buckets transfer progress to 25/50/75 milestones and throttles batch status announcements', () => {
    assert.equal(getBatchProgressMilestone(-5), 0);
    assert.equal(getBatchProgressMilestone(0), 0);
    assert.equal(getBatchProgressMilestone(24), 0);
    assert.equal(getBatchProgressMilestone(25), 25);
    assert.equal(getBatchProgressMilestone(49), 25);
    assert.equal(getBatchProgressMilestone(50), 50);
    assert.equal(getBatchProgressMilestone(74), 50);
    assert.equal(getBatchProgressMilestone(75), 75);
    assert.equal(getBatchProgressMilestone(99), 75);
    assert.equal(getBatchProgressMilestone(100), 75);
    assert.equal(getBatchProgressMilestone(Number.NaN), 0);

    const base = {
      isIncoming: false,
      isWaitingForAccept: false,
      batchPhase: 'transferring' as const,
      transferPhase: 'transferring_pipe',
      peerName: 'MacBook Pro',
      totalRows: 2,
      doneCount: 0,
      failedCount: 0,
      activeTotalCount: 2,
      overallPct: 0,
      formattedExpectedBytes: '10 MB',
    };

    assert.equal(
      buildBatchStatusAnnouncement({ ...base, isIncoming: true, batchPhase: 'awaiting_accept' }),
      'Direct Drop Session · 2 files'
    );
    assert.equal(
      buildBatchStatusAnnouncement({
        ...base,
        isWaitingForAccept: true,
        batchPhase: 'awaiting_accept',
        transferPhase: 'negotiating',
      }),
      'Waiting for MacBook Pro to accept · 2 files'
    );
    assert.equal(
      buildBatchStatusAnnouncement({ ...base, transferPhase: 'negotiating' }),
      'Connecting...'
    );

    // Non-milestone ticks keep the exact same announcement string
    assert.equal(buildBatchStatusAnnouncement({ ...base, overallPct: 0 }), 'Live Relay');
    assert.equal(buildBatchStatusAnnouncement({ ...base, overallPct: 12 }), 'Live Relay');
    assert.equal(buildBatchStatusAnnouncement({ ...base, overallPct: 24 }), 'Live Relay');
    assert.equal(buildBatchStatusAnnouncement({ ...base, overallPct: 25 }), 'Live Relay · 25%');
    assert.equal(buildBatchStatusAnnouncement({ ...base, overallPct: 48 }), 'Live Relay · 25%');
    assert.equal(buildBatchStatusAnnouncement({ ...base, overallPct: 50 }), 'Live Relay · 50%');
    assert.equal(buildBatchStatusAnnouncement({ ...base, overallPct: 74 }), 'Live Relay · 50%');
    assert.equal(buildBatchStatusAnnouncement({ ...base, overallPct: 75 }), 'Live Relay · 75%');
    assert.equal(buildBatchStatusAnnouncement({ ...base, overallPct: 98 }), 'Live Relay · 75%');

    assert.equal(
      buildBatchStatusAnnouncement({ ...base, transferPhase: 'transferring_p2p', overallPct: 50 }),
      'Direct LAN P2P · 50%'
    );
    assert.equal(
      buildBatchStatusAnnouncement({ ...base, batchPhase: 'completed', doneCount: 2 }),
      'Complete · 2 of 2 transferred · 10 MB'
    );
    assert.equal(
      buildBatchStatusAnnouncement({ ...base, batchPhase: 'partial_failure', failedCount: 1, doneCount: 1 }),
      'Failed · 1 failed · 1 done'
    );
    assert.equal(
      buildBatchStatusAnnouncement({ ...base, batchPhase: 'declined' }),
      'Failed'
    );
    assert.equal(
      buildBatchStatusAnnouncement({ ...base, batchPhase: 'timed_out' }),
      'Failed'
    );
  });
});
