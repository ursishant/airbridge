import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatTruncatedDeviceId,
  removeApprovedDeviceId,
  resolveApprovedDeviceEntries,
} from '../src/utils/approvedDevices.ts';

describe('approvedDevices helpers', () => {
  it('preserves short device IDs and truncates long device IDs cleanly', () => {
    assert.equal(formatTruncatedDeviceId('dev_abc1234567'), 'dev_abc1234567');
    assert.equal(
      formatTruncatedDeviceId('550e8400-e29b-41d4-a716-446655440000'),
      '550e8400-e29…5440000'
    );
    assert.equal(formatTruncatedDeviceId('  dev_short  '), 'dev_short');
  });

  it('resolves live peer names from liveDevices and serverInfo while falling back to truncated IDs', () => {
    const entries = resolveApprovedDeviceEntries(
      {
        approvedDevices: [
          'dev_online_peer',
          'dev_serverinfo_peer',
          '550e8400-e29b-41d4-a716-446655440000',
          'dev_online_peer', // duplicate
          '   ', // blank
        ],
        devices: [{ id: 'dev_serverinfo_peer', name: 'Studio iPad' }],
      },
      [{ id: 'dev_online_peer', name: 'Pixel 9 Pro' }]
    );

    assert.deepEqual(entries, [
      {
        id: 'dev_online_peer',
        displayName: 'Pixel 9 Pro',
        truncatedId: 'dev_online_peer',
        hasPeerName: true,
      },
      {
        id: 'dev_serverinfo_peer',
        displayName: 'Studio iPad',
        truncatedId: 'dev_serverinfo_peer',
        hasPeerName: true,
      },
      {
        id: '550e8400-e29b-41d4-a716-446655440000',
        displayName: '550e8400-e29…5440000',
        truncatedId: '550e8400-e29…5440000',
        hasPeerName: false,
      },
    ]);
  });

  it('supports object-shaped approved device entries defensively', () => {
    const entries = resolveApprovedDeviceEntries({
      approvedDevices: [{ id: 'dev-ipad', name: 'iPad Pro' }],
    });

    assert.deepEqual(entries, [
      {
        id: 'dev-ipad',
        displayName: 'iPad Pro',
        truncatedId: 'dev-ipad',
        hasPeerName: true,
      },
    ]);
  });

  it('returns an empty list when serverInfo or approvedDevices is missing', () => {
    assert.deepEqual(resolveApprovedDeviceEntries(null), []);
    assert.deepEqual(resolveApprovedDeviceEntries({}), []);
    assert.deepEqual(resolveApprovedDeviceEntries({ approvedDevices: [] }), []);
  });

  it('removes only the revoked deviceId from approvedDevices', () => {
    assert.deepEqual(
      removeApprovedDeviceId(['dev_a', 'dev_b', 'dev_c'], 'dev_b'),
      ['dev_a', 'dev_c']
    );
    assert.deepEqual(removeApprovedDeviceId(undefined, 'dev_b'), []);
  });
});
