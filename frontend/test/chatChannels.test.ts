import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ROOM_BROADCAST_CHANNEL,
  isPrivateChatMessage,
  isOwnChatMessage,
  getMessageChannelId,
  filterMessagesForChannel,
  filterOutboxMessagesForChannel,
  getOfflineDmActivityIds,
  buildDmChannelList,
  type PendingOutboxMessage,
} from '../src/utils/chatChannels.ts';
import {
  OUTBOX_LIMIT_PER_PEER,
  sanitizeChatMessages,
  sanitizeOutboxMessages,
} from '../src/utils/historyStore.ts';
import type { ChatMessage, ConnectedDevice } from '../src/hooks/useWebSocket.ts';

describe('chatChannels & historyStore target metadata', () => {
  const myId = 'device-me';
  const peerA = 'device-pixel';
  const peerB = 'device-macbook';

  const sampleMessages: ChatMessage[] = [
    {
      id: 'm1',
      text: 'Welcome to the room',
      from: 'MacBook',
      fromId: peerB,
      timestamp: 1000,
    },
    {
      id: 'm2',
      text: 'Private password for Pixel',
      from: 'Me',
      fromId: myId,
      targetId: peerA,
      targetName: 'Pixel 9 Pro',
      timestamp: 2000,
    },
    {
      id: 'm3',
      text: 'Got it, thanks!',
      from: 'Pixel 9 Pro',
      fromId: peerA,
      targetId: myId,
      targetName: 'Me',
      timestamp: 3000,
    },
    {
      id: 'm4',
      text: 'Secret for MacBook only',
      from: 'Me',
      fromId: myId,
      targetId: peerB,
      targetName: 'MacBook',
      timestamp: 4000,
    },
  ];

  it('classifies broadcast vs private messages and resolves channel IDs', () => {
    assert.equal(isPrivateChatMessage(sampleMessages[0]), false);
    assert.equal(isPrivateChatMessage(sampleMessages[1]), true);
    assert.equal(getMessageChannelId(sampleMessages[0], myId), ROOM_BROADCAST_CHANNEL);
    assert.equal(getMessageChannelId(sampleMessages[1], myId), peerA);
    assert.equal(getMessageChannelId(sampleMessages[2], myId), peerA);
    assert.equal(getMessageChannelId(sampleMessages[3], myId), peerB);
  });

  it('filters messages strictly per active channel', () => {
    const broadcastMsgs = filterMessagesForChannel(sampleMessages, ROOM_BROADCAST_CHANNEL, myId);
    assert.deepEqual(broadcastMsgs.map((m) => m.id), ['m1']);

    const pixelThread = filterMessagesForChannel(sampleMessages, peerA, myId);
    assert.deepEqual(pixelThread.map((m) => m.id), ['m2', 'm3']);

    const macThread = filterMessagesForChannel(sampleMessages, peerB, myId);
    assert.deepEqual(macThread.map((m) => m.id), ['m4']);
  });

  it('preserves targetId and targetName in sanitizeChatMessages and strips blank target metadata', () => {
    const sanitized = sanitizeChatMessages([
      {
        id: 'dm-1',
        text: 'Private note',
        from: 'Me',
        fromId: myId,
        targetId: '  device-pixel  ',
        targetName: '  Pixel 9 Pro  ',
        timestamp: 200,
      },
      {
        id: 'room-1',
        text: 'Broadcast note',
        from: 'Me',
        fromId: myId,
        targetId: '   ',
        targetName: 'Ignored Name',
        timestamp: 100,
      },
    ]);

    assert.equal(sanitized.length, 2);
    assert.equal(sanitized[0].id, 'room-1');
    assert.equal('targetId' in sanitized[0], false);
    assert.equal('targetName' in sanitized[0], false);

    assert.equal(sanitized[1].id, 'dm-1');
    assert.equal(sanitized[1].targetId, 'device-pixel');
    assert.equal(sanitized[1].targetName, 'Pixel 9 Pro');
  });

  it('attributes ownership strictly by fromId when present, avoiding shared default name collisions', () => {
    // Two devices both named "MacBook"
    assert.equal(
      isOwnChatMessage({ fromId: 'peer-mac-2', from: 'MacBook' }, 'my-mac-1', 'MacBook'),
      false
    );
    assert.equal(
      isOwnChatMessage({ fromId: 'my-mac-1', from: 'MacBook' }, 'my-mac-1', 'MacBook'),
      true
    );
    // Legacy messages without fromId fall back to case-insensitive name match
    assert.equal(
      isOwnChatMessage({ fromId: '', from: 'android phone' }, 'my-phone-1', 'Android Phone'),
      true
    );
    assert.equal(
      isOwnChatMessage({ fromId: '', from: 'iPad' }, 'my-phone-1', 'Android Phone'),
      false
    );
  });

  it('builds DM channels from online peers, offline history, unread counts, and queued outbox items with dismiss support', () => {
    const onlineDevices: ConnectedDevice[] = [
      { id: 'peer-ipad', name: 'iPad', os: 'iOS', ip: '192.168.1.5', connectedAt: 500 },
    ];
    const outbox: PendingOutboxMessage[] = [
      {
        id: 'q1',
        text: 'Send raw export when back',
        from: 'MacBook',
        fromId: myId,
        targetId: peerB,
        targetName: 'MacBook',
        timestamp: 5000,
        status: 'queued',
      },
    ];

    const channels = buildDmChannelList({
      otherDevices: onlineDevices,
      chatMessages: sampleMessages,
      unreadByChannel: { 'peer-android': 2 },
      outboxMessages: outbox,
      myDeviceId: myId,
      activeChannelId: peerB,
      roomDirectory: [
        {
          deviceId: 'peer-android',
          lastKnownName: 'Android Phone',
          roomAlias: null,
          os: 'Android',
          isOnline: false,
          isPinned: false,
          lastSeenAt: 4500,
        },
      ],
    });

    assert.deepEqual(
      channels.map((c) => ({ id: c.id, isOnline: c.isOnline, name: c.name })),
      [
        { id: 'peer-ipad', isOnline: true, name: 'iPad' },
        { id: peerB, isOnline: false, name: 'MacBook' },
        { id: 'peer-android', isOnline: false, name: 'Android Phone' },
        { id: peerA, isOnline: false, name: 'Pixel 9 Pro' },
      ]
    );
    assert.equal(channels[1].queuedCount, 1);
    assert.equal(channels[2].unreadCount, 2);

    // Dismissing inactive offline peer hides it, but active offline peer & online peer stay visible
    const afterDismiss = buildDmChannelList({
      otherDevices: onlineDevices,
      chatMessages: sampleMessages,
      unreadByChannel: { 'peer-android': 2 },
      outboxMessages: outbox,
      myDeviceId: myId,
      activeChannelId: peerB,
      dismissedChannelIds: new Set([peerA, peerB, 'peer-ipad']),
    });
    assert.deepEqual(
      afterDismiss.map((c) => c.id),
      ['peer-ipad', peerB, 'peer-android']
    );

    const activityIds = getOfflineDmActivityIds({
      chatMessages: sampleMessages,
      unreadByChannel: { 'peer-android': 2 },
      outboxMessages: outbox,
      myDeviceId: myId,
    });
    assert.equal(activityIds.has(peerA), true);
    assert.equal(activityIds.has(peerB), true);
    assert.equal(activityIds.has('peer-android'), true);
    assert.equal(activityIds.has(myId), false);
    assert.equal(activityIds.has(ROOM_BROADCAST_CHANNEL), false);
  });

  it('sanitizes outbox messages, resets sending to queued, and enforces per-peer cap', () => {
    const rawItems: unknown[] = [];
    for (let i = 0; i < OUTBOX_LIMIT_PER_PEER + 10; i++) {
      rawItems.push({
        id: `a-${i}`,
        text: `Message ${i}`,
        from: 'Me',
        fromId: myId,
        targetId: peerA,
        targetName: 'Pixel',
        timestamp: 1000 + i,
        status: i === 0 ? 'sending' : 'queued',
      });
    }
    rawItems.push({
      id: 'b-1',
      text: 'Mid-flight rejected',
      from: 'Me',
      fromId: myId,
      targetId: peerB,
      targetName: 'MacBook',
      timestamp: 500,
      status: 'rejected',
      errorReason: 'peer_offline',
    });

    const sanitized = sanitizeOutboxMessages(rawItems);
    const peerAItems = filterOutboxMessagesForChannel(sanitized, peerA);
    const peerBItems = filterOutboxMessagesForChannel(sanitized, peerB);

    assert.equal(peerAItems.length, OUTBOX_LIMIT_PER_PEER);
    assert.equal(peerAItems[0].status, 'queued');
    assert.equal(peerBItems.length, 1);
    assert.equal(peerBItems[0].status, 'rejected');
    assert.equal(peerBItems[0].errorReason, 'peer_offline');
  });

  it('resolves local nicknames and room aliases in buildDmChannelList and sorts favorited online peers first', () => {
    const onlineDevices: ConnectedDevice[] = [
      { id: 'peer-z', name: 'Zebra Laptop', os: 'Linux', ip: '192.168.1.10', connectedAt: 100 },
      { id: 'peer-a', name: 'iPhone', os: 'iOS', ip: '192.168.1.11', connectedAt: 200 },
      { id: 'peer-b', name: 'Pixel 9', os: 'Android', ip: '192.168.1.12', connectedAt: 300, isPinned: true },
    ];

    const channels = buildDmChannelList({
      otherDevices: onlineDevices,
      chatMessages: [
        {
          id: 'm-offline',
          text: 'Ping me later',
          from: 'iPhone',
          fromId: 'peer-offline-nick',
          targetId: myId,
          targetName: 'Me',
          timestamp: 4000,
        },
      ],
      unreadByChannel: {},
      outboxMessages: [],
      myDeviceId: myId,
      roomDirectory: [
        {
          deviceId: 'peer-z',
          lastKnownName: 'Zebra Laptop',
          roomAlias: 'Studio Linux',
          os: 'Linux',
          isOnline: true,
          isPinned: false,
          lastSeenAt: 1000,
        },
      ],
      peerPreferences: {
        'peer-a': {
          deviceId: 'peer-a',
          isFavorite: true,
          nickname: "Maya's Phone",
          lastKnownName: 'iPhone',
          lastKnownOs: 'iOS',
          pinnedAt: 100,
          lastSeenAt: 2000,
        },
        'peer-offline-nick': {
          deviceId: 'peer-offline-nick',
          isFavorite: false,
          nickname: 'Travel iPhone',
          lastKnownName: 'iPhone',
          lastKnownOs: 'iOS',
          pinnedAt: null,
          lastSeenAt: 1500,
        },
      },
    });

    // Favorited online peer first, then host-pinned peer, then room-aliased peer, then offline channel with nickname
    assert.deepEqual(
      channels.map((c) => ({ id: c.id, name: c.name, isOnline: c.isOnline })),
      [
        { id: 'peer-a', name: "Maya's Phone", isOnline: true },
        { id: 'peer-b', name: 'Pixel 9', isOnline: true },
        { id: 'peer-z', name: 'Studio Linux', isOnline: true },
        { id: 'peer-offline-nick', name: 'Travel iPhone', isOnline: false },
      ]
    );
  });
});
