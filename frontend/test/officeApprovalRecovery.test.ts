import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyDeviceApprovalResolved,
  parseApprovalResolution,
} from '../src/utils/approvalResolution.ts';

describe('approvalResolution helpers for useWebSocket state clearing', () => {
  it('parses expired payloads as expired and denial payloads as denied', () => {
    assert.equal(parseApprovalResolution({ approved: false, status: 'expired' }), 'expired');
    assert.equal(parseApprovalResolution({ approved: false, expired: true }), 'expired');
    assert.equal(
      parseApprovalResolution({ approved: false, status: 'expired', expired: true }),
      'expired'
    );
    assert.equal(parseApprovalResolution({ approved: false, status: 'denied' }), 'denied');
    assert.equal(parseApprovalResolution({ approved: false, denied: true }), 'denied');
    assert.equal(parseApprovalResolution({ approved: false }), 'denied');
    assert.equal(parseApprovalResolution(null), 'denied');
  });

  it('clears officeSecurity.isPendingApproval and removes device from pendingApprovalRequests on denial or expiry for my device', () => {
    const initial = {
      pendingApprovalRequests: [
        { id: 'dev_me' },
        { id: 'dev_other' },
      ],
      approvedDevices: ['dev_me', 'dev_existing'],
      officeSecurity: {
        enabled: true,
        requireApproval: true,
        isPendingApproval: true,
      },
    };

    const next = applyDeviceApprovalResolved(initial, 'dev_me', false, true);
    assert.ok(next);
    assert.deepEqual(next.pendingApprovalRequests, [{ id: 'dev_other' }]);
    assert.deepEqual(next.approvedDevices, ['dev_existing']);
    assert.equal(next.officeSecurity?.isPendingApproval, false);
    assert.equal(next.officeSecurity?.enabled, true);
  });

  it('adds device to approvedDevices and clears isPendingApproval when approved for my device', () => {
    const initial = {
      pendingApprovalRequests: [{ id: 'dev_me' }],
      approvedDevices: ['dev_existing'],
      officeSecurity: {
        enabled: true,
        requireApproval: true,
        isPendingApproval: true,
      },
    };

    const next = applyDeviceApprovalResolved(initial, 'dev_me', true, true);
    assert.ok(next);
    assert.deepEqual(next.pendingApprovalRequests, []);
    assert.deepEqual(next.approvedDevices, ['dev_existing', 'dev_me']);
    assert.equal(next.officeSecurity?.isPendingApproval, false);
  });

  it('preserves my officeSecurity.isPendingApproval when another device is resolved', () => {
    const initial = {
      pendingApprovalRequests: [{ id: 'dev_me' }, { id: 'dev_other' }],
      approvedDevices: [],
      officeSecurity: {
        enabled: true,
        requireApproval: true,
        isPendingApproval: true,
      },
    };

    const next = applyDeviceApprovalResolved(initial, 'dev_other', false, false);
    assert.ok(next);
    assert.deepEqual(next.pendingApprovalRequests, [{ id: 'dev_me' }]);
    assert.equal(next.officeSecurity?.isPendingApproval, true);
  });

  it('handles null serverInfo safely', () => {
    assert.equal(applyDeviceApprovalResolved(null, 'dev_me', false, true), null);
  });
});
