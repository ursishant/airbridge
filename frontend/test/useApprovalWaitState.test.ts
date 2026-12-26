import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  INITIAL_APPROVAL_WAIT_STATE,
  approvalWaitReducer,
  classifyApprovalResolution,
  computeClientDeadlineMs,
  formatApprovalCountdown,
} from '../src/hooks/useApprovalWaitState.ts';

describe('useApprovalWaitState pure helpers and state machine', () => {
  it('computes clock-skew-safe client deadlines preferring expiresInMs over raw expiresAt', () => {
    const clientNow = 1_700_000_000_000;
    // Simulate client clock 5 minutes ahead of server clock
    const skewedServerExpiresAt = clientNow - 5 * 60_000 + 15 * 60_000;
    const deadlineFromRelative = computeClientDeadlineMs({
      expiresAt: skewedServerExpiresAt,
      expiresInMs: 15 * 60_000,
      receivedAt: clientNow,
    });
    assert.equal(deadlineFromRelative, clientNow + 15 * 60_000);

    // When serverNow is provided alongside expiresAt without expiresInMs, adjust for skew
    const deadlineFromServerNow = computeClientDeadlineMs({
      expiresAt: 2_000_000 + 120_000,
      serverNow: 2_000_000,
      receivedAt: clientNow,
    });
    assert.equal(deadlineFromServerNow, clientNow + 120_000);

    // Fallback to absolute expiresAt when neither expiresInMs nor serverNow is present
    const deadlineAbsolute = computeClientDeadlineMs({
      expiresAt: clientNow + 60_000,
      receivedAt: clientNow,
    });
    assert.equal(deadlineAbsolute, clientNow + 60_000);

    // Negative expiresInMs clamps to 0 remaining
    assert.equal(
      computeClientDeadlineMs({ expiresInMs: -5000, receivedAt: clientNow }),
      clientNow
    );
    assert.equal(computeClientDeadlineMs(null), null);
    assert.equal(computeClientDeadlineMs({}), null);
  });

  it('formats countdown remaining milliseconds as MM:SS with ceiling seconds', () => {
    assert.equal(formatApprovalCountdown(null), null);
    assert.equal(formatApprovalCountdown(0), '00:00');
    assert.equal(formatApprovalCountdown(-1000), '00:00');
    assert.equal(formatApprovalCountdown(1), '00:01');
    assert.equal(formatApprovalCountdown(1000), '00:01');
    assert.equal(formatApprovalCountdown(59_001), '01:00');
    assert.equal(formatApprovalCountdown(15 * 60_000), '15:00');
    assert.equal(formatApprovalCountdown(14 * 60_000 + 5_100), '14:06');
  });

  it('classifies approval payloads consistently across HTTP, SSE, and WebSocket shapes', () => {
    assert.equal(classifyApprovalResolution(null), null);
    assert.equal(classifyApprovalResolution({ status: 'approved' }), 'approved');
    assert.equal(classifyApprovalResolution({ approved: true }), 'approved');
    assert.equal(classifyApprovalResolution({ status: 'denied' }), 'denied');
    assert.equal(classifyApprovalResolution({ denied: true }), 'denied');
    assert.equal(classifyApprovalResolution({ status: 'expired' }), 'expired');
    assert.equal(classifyApprovalResolution({ expired: true }), 'expired');
    assert.equal(classifyApprovalResolution({ status: 'pending', approved: false }), 'pending');
    assert.equal(classifyApprovalResolution({ pending: true, approved: false }), 'pending');
    // SSE explicit approved:false without pending/expired maps to denied
    assert.equal(
      classifyApprovalResolution({ approved: false }, { fromSse: true }),
      'denied'
    );
    // HTTP fallback approved:false without status/denied/expired does not falsely deny
    assert.equal(
      classifyApprovalResolution({ approved: false }, { fromSse: false }),
      null
    );
  });

  it('transitions cleanly through waiting, ticking, syncing, approved, denied, expired, and reset', () => {
    const t0 = 1_700_000_000_000;

    // START_WAITING
    const waiting = approvalWaitReducer(INITIAL_APPROVAL_WAIT_STATE, {
      type: 'START_WAITING',
      timing: { expiresInMs: 90_000, receivedAt: t0 },
      now: t0,
    });
    assert.equal(waiting.status, 'waiting');
    assert.equal(waiting.deadlineMs, t0 + 90_000);
    assert.equal(waiting.remainingMs, 90_000);
    assert.equal(waiting.generation, 1);

    // TICK updates remainingMs
    const ticked = approvalWaitReducer(waiting, { type: 'TICK', now: t0 + 30_000 });
    assert.equal(ticked.remainingMs, 60_000);

    // SYNC_EXPIRY adjusts deadline from server reconciliation without resetting generation
    const synced = approvalWaitReducer(ticked, {
      type: 'SYNC_EXPIRY',
      timing: { expiresInMs: 45_000, receivedAt: t0 + 30_000 },
      now: t0 + 30_000,
    });
    assert.equal(synced.deadlineMs, t0 + 75_000);
    assert.equal(synced.remainingMs, 45_000);
    assert.equal(synced.generation, 1);

    // RESOLVE -> approved
    const approved = approvalWaitReducer(synced, {
      type: 'RESOLVE',
      resolution: 'approved',
    });
    assert.equal(approved.status, 'approved');
    assert.equal(approved.deadlineMs, null);
    assert.equal(approved.remainingMs, null);

    // Stale RESOLVE after already resolved is ignored
    const staleAfterApproved = approvalWaitReducer(approved, {
      type: 'RESOLVE',
      resolution: 'denied',
    });
    assert.equal(staleAfterApproved, approved);

    // RESOLVE -> denied
    const denied = approvalWaitReducer(waiting, {
      type: 'RESOLVE',
      resolution: 'denied',
    });
    assert.equal(denied.status, 'denied');
    assert.equal(denied.remainingMs, null);

    // RESOLVE -> expired sets remainingMs to 0
    const expired = approvalWaitReducer(waiting, {
      type: 'RESOLVE',
      resolution: 'expired',
    });
    assert.equal(expired.status, 'expired');
    assert.equal(expired.remainingMs, 0);
    assert.equal(expired.deadlineMs, null);

    // RESET returns to idle and bumps generation
    const reset = approvalWaitReducer(expired, { type: 'RESET' });
    assert.equal(reset.status, 'idle');
    assert.equal(reset.deadlineMs, null);
    assert.equal(reset.remainingMs, null);
    assert.equal(reset.generation, 2);

    // RESOLVE while idle is ignored
    assert.equal(
      approvalWaitReducer(reset, { type: 'RESOLVE', resolution: 'expired' }),
      reset
    );
  });
});
