import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ROOM_BROADCAST_CHANNEL } from '../src/utils/chatChannels.ts';
import {
  resolveChatTransferRouting,
  formatChatStagedToastMessage,
} from '../src/utils/chatTransferRouting.ts';

describe('chatTransferRouting', () => {
  const devices = [
    { id: 'peer-iphone', name: 'iPhone 15 Pro' },
    { id: 'peer-mac', name: 'MacBook Air', roomAlias: 'Work Mac' },
  ];
  const roomDirectory = [
    { deviceId: 'peer-offline', roomAlias: null, lastKnownName: 'Pixel 9 Pro' },
    { deviceId: 'peer-offline-alias', roomAlias: 'Studio iPad', lastKnownName: 'iPad Pro' },
  ];

  it('locks explicitTargetIds to the active DM peer and resolves roomAlias or device name', () => {
    const iphoneRouting = resolveChatTransferRouting('peer-iphone', devices, roomDirectory);
    assert.deepEqual(iphoneRouting, {
      explicitTargetIds: ['peer-iphone'],
      isBroadcast: false,
      recipientName: 'iPhone 15 Pro',
    });

    const macRouting = resolveChatTransferRouting('peer-mac', devices, roomDirectory);
    assert.deepEqual(macRouting, {
      explicitTargetIds: ['peer-mac'],
      isBroadcast: false,
      recipientName: 'Work Mac',
    });
  });

  it('resolves offline DM peer names from roomDirectory and falls back to channelId', () => {
    const offlineRouting = resolveChatTransferRouting('peer-offline', devices, roomDirectory);
    assert.deepEqual(offlineRouting, {
      explicitTargetIds: ['peer-offline'],
      isBroadcast: false,
      recipientName: 'Pixel 9 Pro',
    });

    const unknownRouting = resolveChatTransferRouting('peer-unknown', devices, roomDirectory);
    assert.deepEqual(unknownRouting, {
      explicitTargetIds: ['peer-unknown'],
      isBroadcast: false,
      recipientName: 'peer-unknown',
    });
  });

  it('clears stale single-peer targets by returning empty explicitTargetIds for Room Broadcast', () => {
    assert.deepEqual(resolveChatTransferRouting(ROOM_BROADCAST_CHANNEL, devices, roomDirectory), {
      explicitTargetIds: [],
      isBroadcast: true,
      recipientName: null,
    });
    assert.deepEqual(resolveChatTransferRouting('', devices, roomDirectory), {
      explicitTargetIds: [],
      isBroadcast: true,
      recipientName: null,
    });
    assert.deepEqual(resolveChatTransferRouting(undefined, devices, roomDirectory), {
      explicitTargetIds: [],
      isBroadcast: true,
      recipientName: null,
    });
  });

  it('formats confirmation toast messages for single file, multiple files, duplicates, and hidden files', () => {
    assert.equal(
      formatChatStagedToastMessage({
        addedCount: 1,
        duplicateCount: 0,
        skippedHiddenCount: 0,
        singleFileName: 'screenshot-checkout.png',
        recipientLabel: 'iPhone 15 Pro',
      }),
      'Staged screenshot-checkout.png for iPhone 15 Pro'
    );

    assert.equal(
      formatChatStagedToastMessage({
        addedCount: 3,
        duplicateCount: 0,
        skippedHiddenCount: 0,
        singleFileName: 'a.png',
        recipientLabel: 'Room Broadcast',
      }),
      'Staged 3 files for Room Broadcast'
    );

    assert.equal(
      formatChatStagedToastMessage({
        addedCount: 1,
        duplicateCount: 1,
        skippedHiddenCount: 2,
        singleFileName: 'notes.pdf',
        recipientLabel: 'iPhone 15 Pro',
      }),
      'Staged notes.pdf for iPhone 15 Pro (skipped 1 duplicate, skipped 2 hidden dotfiles)'
    );

    assert.equal(
      formatChatStagedToastMessage({
        addedCount: 0,
        duplicateCount: 1,
        skippedHiddenCount: 0,
        singleFileName: 'screenshot-checkout.png',
        recipientLabel: 'iPhone 15 Pro',
      }),
      'Already staged in Transfer for iPhone 15 Pro (1 duplicate file)'
    );
  });
});
