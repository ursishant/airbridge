import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  resolveApprovedDevices,
  revokeOfflineApprovedDevices,
  truncateDeviceId,
} from '../src/utils/approvedDevices.ts';
import type { ConnectedDevice } from '../src/hooks/useWebSocket.ts';
import type { RoomDirectoryEntry } from '../src/utils/roomDirectory.ts';

describe('approvedDevices helper', () => {
  it('truncates long device IDs while preserving short IDs', () => {
    assert.equal(truncateDeviceId('dev-short'), 'dev-short');
    assert.equal(truncateDeviceId('12345678901234'), '12345678901234');
    assert.equal(truncateDeviceId('dev-abcdef1234567890'), 'dev-abcd…7890');
  });

  it('joins approved device IDs against live peers and roomDirectory with alias priority and sorting', () => {
    const devices: ConnectedDevice[] = [
      {
        id: 'dev-online-mac',
        name: 'MacBook Pro',
        os: 'macOS',
        ip: '192.168.1.21',
        connectedAt: 1000,
        lastSeenAt: 5000,
      },
    ];

    const roomDirectory: RoomDirectoryEntry[] = [
      {
        deviceId: 'dev-online-mac',
        roomAlias: 'Design MacBook',
        isPinned: false,
        lastKnownName: 'MacBook Pro',
        os: 'macOS',
        lastSeenAt: 4500,
        isOnline: true,
      },
      {
        deviceId: 'dev-offline-pixel',
        roomAlias: null,
        isPinned: false,
        lastKnownName: 'Pixel 9 Pro',
        os: 'Android',
        lastSeenAt: 3000,
        isOnline: false,
      },
      {
        deviceId: 'dev-offline-older',
        roomAlias: 'QA Laptop',
        isPinned: false,
        lastKnownName: 'ThinkPad X1',
        os: 'Linux',
        lastSeenAt: 1500,
        isOnline: false,
      },
    ];

    const resolved = resolveApprovedDevices(
      [
        'dev-offline-older',
        'dev-missing-metadata-abcdef123456',
        'dev-online-mac',
        'dev-offline-pixel',
        'dev-online-mac', // duplicate
      ],
      devices,
      roomDirectory
    );

    assert.equal(resolved.length, 4);

    // Online devices come first
    assert.equal(resolved[0].deviceId, 'dev-online-mac');
    assert.equal(resolved[0].displayName, 'Design MacBook');
    assert.equal(resolved[0].os, 'macOS');
    assert.equal(resolved[0].isOnline, true);
    assert.equal(resolved[0].lastSeenAt, 5000);
    assert.equal(resolved[0].isFallbackId, false);

    // Offline devices sorted by lastSeenAt descending
    assert.equal(resolved[1].deviceId, 'dev-offline-pixel');
    assert.equal(resolved[1].displayName, 'Pixel 9 Pro');
    assert.equal(resolved[1].os, 'Android');
    assert.equal(resolved[1].isOnline, false);
    assert.equal(resolved[1].lastSeenAt, 3000);

    assert.equal(resolved[2].deviceId, 'dev-offline-older');
    assert.equal(resolved[2].displayName, 'QA Laptop');
    assert.equal(resolved[2].os, 'Linux');
    assert.equal(resolved[2].isOnline, false);
    assert.equal(resolved[2].lastSeenAt, 1500);

    // Fallback device with no peer or roomDirectory record
    assert.equal(resolved[3].deviceId, 'dev-missing-metadata-abcdef123456');
    assert.equal(resolved[3].displayName, 'dev-miss…3456');
    assert.equal(resolved[3].os, null);
    assert.equal(resolved[3].isOnline, false);
    assert.equal(resolved[3].lastSeenAt, null);
    assert.equal(resolved[3].hasMetadata, false);
    assert.equal(resolved[3].isFallbackId, true);
  });

  it('gracefully handles legacy object fixtures in approvedDevices', () => {
    const resolved = resolveApprovedDevices([{ id: 'dev-ipad', name: 'iPad Pro' }]);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].deviceId, 'dev-ipad');
    assert.equal(resolved[0].displayName, 'iPad Pro');
    assert.equal(resolved[0].isOnline, false);
    assert.equal(resolved[0].isFallbackId, false);
  });

  it('revokes offline devices and reports partial failures and thrown errors', async () => {
    const calls: string[] = [];
    const result = await revokeOfflineApprovedDevices(
      ['dev-1', 'dev-2', 'dev-3', 'dev-1'],
      async (id) => {
        calls.push(id);
        if (id === 'dev-2') return false;
        if (id === 'dev-3') throw new Error('network error');
        return true;
      }
    );

    assert.deepEqual(calls, ['dev-1', 'dev-2', 'dev-3']);
    assert.deepEqual(result.revokedIds, ['dev-1']);
    assert.deepEqual(result.failedIds, ['dev-2', 'dev-3']);
  });
});
