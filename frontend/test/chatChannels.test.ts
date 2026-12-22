import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ROOM_BROADCAST_CHANNEL,
  buildDmChannelList,
  collectDmPeerIds,
  isPrivateChatMessage,
  getMessageChannelId,
  filterMessagesForChannel,
  isOwnChatMessage,
  shouldBlockChannelSend,
} from '../src/utils/chatChannels.ts';
import { sanitizeChatMessages } from '../src/utils/historyStore.ts';
import type { ChatMessage } from '../src/hooks/useWebSocket.ts';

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

  it('builds DM channel list from union of online peers, DM history, and unread entries', () => {
    const channels = buildDmChannelList({
      otherDevices: [{ id: 'device-ipad', name: 'iPad', os: 'iOS' }],
      chatMessages: sampleMessages,
      unreadByChannel: {
        [ROOM_BROADCAST_CHANNEL]: 1,
        [peerA]: 2,
        'device-unread-only': 1,
      },
      myDeviceId: myId,
      activeChannelId: ROOM_BROADCAST_CHANNEL,
      roomDirectory: [
        {
          deviceId: 'device-unread-only',
          lastKnownName: 'Android Phone',
          roomAlias: null,
          os: 'Android',
        },
      ],
    });

    assert.deepEqual(
      channels.map((c) => ({
        id: c.id,
        name: c.name,
        isOnline: c.isOnline,
        unreadCount: c.unreadCount,
      })),
      [
        { id: 'device-ipad', name: 'iPad', isOnline: true, unreadCount: 0 },
        { id: peerB, name: 'MacBook', isOnline: false, unreadCount: 0 },
        { id: peerA, name: 'Pixel 9 Pro', isOnline: false, unreadCount: 2 },
        { id: 'device-unread-only', name: 'Android Phone', isOnline: false, unreadCount: 1 },
      ]
    );
  });

  it('hides dismissed offline channels and restores them on reconnect or new unread message', () => {
    const dismissed = new Set<string>([peerB, peerA]);

    // peerB has no unread -> hidden; peerA has unread -> restored automatically
    const afterDismiss = buildDmChannelList({
      otherDevices: [],
      chatMessages: sampleMessages,
      unreadByChannel: { [peerA]: 1 },
      myDeviceId: myId,
      activeChannelId: ROOM_BROADCAST_CHANNEL,
      dismissedChannelIds: dismissed,
    });
    assert.deepEqual(
      afterDismiss.map((c) => c.id),
      [peerA]
    );

    // When peerB reconnects, it reappears as online even if still in dismissed set
    const afterReconnect = buildDmChannelList({
      otherDevices: [{ id: peerB, name: 'MacBook', os: 'macOS' }],
      chatMessages: sampleMessages,
      unreadByChannel: {},
      myDeviceId: myId,
      activeChannelId: ROOM_BROADCAST_CHANNEL,
      dismissedChannelIds: new Set([peerB]),
    });
    assert.equal(afterReconnect.length, 2);
    assert.equal(afterReconnect[0].id, peerB);
    assert.equal(afterReconnect[0].isOnline, true);
  });

  it('collects DM peer IDs from private history and unread counts for offline directory shortcuts', () => {
    const peerIds = collectDmPeerIds(sampleMessages, myId, {
      [ROOM_BROADCAST_CHANNEL]: 3,
      'device-android-offline': 1,
    });
    assert.deepEqual([...peerIds].sort(), ['device-android-offline', peerB, peerA].sort());
  });

  it('blocks sending on offline 1:1 DM channels while allowing online DMs and room broadcast', () => {
    // Offline 1:1 DM channel with a typed draft -> blocked so inputText is preserved
    assert.equal(
      shouldBlockChannelSend({
        isBroadcastChannel: false,
        isSelectedPeerOnline: false,
        text: "Yes please, send the raw export when you're back",
      }),
      true
    );

    // Online 1:1 DM channel with non-empty text -> allowed
    assert.equal(
      shouldBlockChannelSend({
        isBroadcastChannel: false,
        isSelectedPeerOnline: true,
        text: 'Hello there',
      }),
      false
    );

    // Room broadcast with non-empty text -> allowed
    assert.equal(
      shouldBlockChannelSend({
        isBroadcastChannel: true,
        isSelectedPeerOnline: false,
        text: 'Hello room',
      }),
      false
    );

    // Blank / whitespace draft -> blocked
    assert.equal(
      shouldBlockChannelSend({
        isBroadcastChannel: true,
        isSelectedPeerOnline: true,
        text: '   ',
      }),
      true
    );
  });

  it('attributes messages by device ID when fromId is present, even when peers share default names', () => {
    const incomingSameName: ChatMessage = {
      id: 'same-name-1',
      text: 'Sent the updated deck link before heading into the meeting.',
      from: 'MacBook',
      fromId: peerB,
      targetId: myId,
      targetName: 'MacBook',
      timestamp: 5000,
    };
    const outgoingSameName: ChatMessage = {
      id: 'same-name-2',
      text: 'Got it, reviewing now.',
      from: 'MacBook',
      fromId: myId,
      targetId: peerB,
      targetName: 'MacBook',
      timestamp: 5001,
    };
    const legacyNoFromId: ChatMessage = {
      id: 'legacy-1',
      text: 'Legacy message without fromId',
      from: 'macbook',
      fromId: '',
      timestamp: 5002,
    };
    const legacyOtherNoFromId: ChatMessage = {
      id: 'legacy-2',
      text: 'Legacy peer message',
      from: 'Android Phone',
      fromId: '',
      timestamp: 5003,
    };

    assert.equal(isOwnChatMessage(incomingSameName, myId, 'MacBook'), false);
    assert.equal(isOwnChatMessage(outgoingSameName, myId, 'MacBook'), true);
    assert.equal(isOwnChatMessage(legacyNoFromId, myId, 'MacBook'), true);
    assert.equal(isOwnChatMessage(legacyOtherNoFromId, myId, 'MacBook'), false);
  });
});
