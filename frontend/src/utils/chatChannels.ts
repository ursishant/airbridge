import type { ChatMessage, ConnectedDevice } from '../hooks/useWebSocket';
import type { RoomDirectoryEntry } from './roomDirectory';

export const ROOM_BROADCAST_CHANNEL = 'broadcast';

export interface DmChannelEntry {
  id: string;
  name: string;
  os?: string;
  isOnline: boolean;
  unreadCount: number;
  lastMessageTimestamp: number;
  hasHistory: boolean;
}

export interface BuildDmChannelListOptions {
  otherDevices: Array<Pick<ConnectedDevice, 'id' | 'name' | 'os'>>;
  chatMessages: ChatMessage[];
  unreadByChannel?: Record<string, number>;
  myDeviceId: string;
  activeChannelId?: string;
  dismissedChannelIds?: ReadonlySet<string> | readonly string[];
  roomDirectory?: Array<Pick<RoomDirectoryEntry, 'deviceId' | 'roomAlias' | 'lastKnownName' | 'os'>>;
}

export function isPrivateChatMessage(msg: Pick<ChatMessage, 'targetId'> | null | undefined): boolean {
  return Boolean(msg && typeof msg.targetId === 'string' && msg.targetId.trim().length > 0);
}

export function getMessageChannelId(
  msg: Pick<ChatMessage, 'fromId' | 'targetId'>,
  myDeviceId: string
): string {
  const targetId = typeof msg.targetId === 'string' ? msg.targetId.trim() : '';
  if (!targetId) {
    return ROOM_BROADCAST_CHANNEL;
  }
  if (msg.fromId === myDeviceId) {
    return targetId;
  }
  return msg.fromId || targetId;
}

export function filterMessagesForChannel(
  messages: ChatMessage[],
  channelId: string,
  myDeviceId: string
): ChatMessage[] {
  if (!Array.isArray(messages)) return [];
  if (!channelId || channelId === ROOM_BROADCAST_CHANNEL) {
    return messages.filter((msg) => !isPrivateChatMessage(msg));
  }
  return messages.filter((msg) => {
    if (!isPrivateChatMessage(msg)) return false;
    return getMessageChannelId(msg, myDeviceId) === channelId;
  });
}

export function isOwnChatMessage(
  msg: Pick<ChatMessage, 'fromId' | 'from'> | null | undefined,
  myDeviceId: string,
  deviceName: string
): boolean {
  if (!msg) return false;
  const senderId = typeof msg.fromId === 'string' ? msg.fromId.trim() : '';
  if (senderId.length > 0) {
    return senderId === myDeviceId;
  }
  const senderName = typeof msg.from === 'string' ? msg.from.trim().toLowerCase() : '';
  const localName = typeof deviceName === 'string' ? deviceName.trim().toLowerCase() : '';
  return senderName.length > 0 && senderName === localName;
}

export function shouldBlockChannelSend(options: {
  isBroadcastChannel: boolean;
  isSelectedPeerOnline: boolean;
  text: string;
}): boolean {
  if (!options.text || !options.text.trim()) return true;
  if (!options.isBroadcastChannel && !options.isSelectedPeerOnline) return true;
  return false;
}

export function collectDmPeerIds(
  chatMessages: ChatMessage[],
  myDeviceId: string,
  unreadByChannel?: Record<string, number>
): Set<string> {
  const peerIds = new Set<string>();
  if (Array.isArray(chatMessages)) {
    for (const msg of chatMessages) {
      if (!isPrivateChatMessage(msg)) continue;
      const channelId = getMessageChannelId(msg, myDeviceId);
      if (channelId && channelId !== ROOM_BROADCAST_CHANNEL && channelId !== myDeviceId) {
        peerIds.add(channelId);
      }
    }
  }
  if (unreadByChannel) {
    for (const [channelId, count] of Object.entries(unreadByChannel)) {
      if (channelId && channelId !== ROOM_BROADCAST_CHANNEL && channelId !== myDeviceId && count > 0) {
        peerIds.add(channelId);
      }
    }
  }
  return peerIds;
}

export function buildDmChannelList({
  otherDevices,
  chatMessages,
  unreadByChannel = {},
  myDeviceId,
  activeChannelId,
  dismissedChannelIds,
  roomDirectory = [],
}: BuildDmChannelListOptions): DmChannelEntry[] {
  const directoryById = new Map<
    string,
    Pick<RoomDirectoryEntry, 'deviceId' | 'roomAlias' | 'lastKnownName' | 'os'>
  >();
  for (const entry of roomDirectory) {
    if (entry && entry.deviceId) {
      directoryById.set(entry.deviceId, entry);
    }
  }

  const msgMetaByChannel = new Map<
    string,
    { lastMessageTimestamp: number; messageCount: number; inferredName: string }
  >();

  if (Array.isArray(chatMessages)) {
    for (const msg of chatMessages) {
      if (!isPrivateChatMessage(msg)) continue;
      const channelId = getMessageChannelId(msg, myDeviceId);
      if (!channelId || channelId === ROOM_BROADCAST_CHANNEL || channelId === myDeviceId) {
        continue;
      }
      const existing = msgMetaByChannel.get(channelId) || {
        lastMessageTimestamp: 0,
        messageCount: 0,
        inferredName: '',
      };
      const ts = typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp) ? msg.timestamp : 0;
      let candidateName = '';
      if (msg.fromId === channelId && typeof msg.from === 'string' && msg.from.trim()) {
        candidateName = msg.from.trim();
      } else if (msg.targetId === channelId && typeof msg.targetName === 'string' && msg.targetName.trim()) {
        candidateName = msg.targetName.trim();
      }
      if (candidateName && (!existing.inferredName || ts >= existing.lastMessageTimestamp)) {
        existing.inferredName = candidateName;
      }
      existing.lastMessageTimestamp = Math.max(existing.lastMessageTimestamp, ts);
      existing.messageCount += 1;
      msgMetaByChannel.set(channelId, existing);
    }
  }

  const dismissedSet =
    dismissedChannelIds instanceof Set
      ? dismissedChannelIds
      : new Set(Array.isArray(dismissedChannelIds) ? dismissedChannelIds : []);

  const onlineEntries: DmChannelEntry[] = [];
  const onlineIds = new Set<string>();

  if (Array.isArray(otherDevices)) {
    for (const dev of otherDevices) {
      if (!dev || !dev.id || dev.id === myDeviceId || dev.id === ROOM_BROADCAST_CHANNEL) {
        continue;
      }
      if (onlineIds.has(dev.id)) continue;
      onlineIds.add(dev.id);
      const dirEntry = directoryById.get(dev.id);
      const msgMeta = msgMetaByChannel.get(dev.id);
      const resolvedName =
        (typeof dev.name === 'string' && dev.name.trim()) ||
        (dirEntry?.roomAlias && dirEntry.roomAlias.trim()) ||
        (dirEntry?.lastKnownName && dirEntry.lastKnownName.trim()) ||
        msgMeta?.inferredName ||
        dev.id;

      onlineEntries.push({
        id: dev.id,
        name: resolvedName,
        os: dev.os || dirEntry?.os,
        isOnline: true,
        unreadCount: Math.max(0, unreadByChannel[dev.id] || 0),
        lastMessageTimestamp: msgMeta?.lastMessageTimestamp || 0,
        hasHistory: Boolean(msgMeta && msgMeta.messageCount > 0),
      });
    }
  }

  const offlineCandidateIds = new Set<string>();
  for (const channelId of msgMetaByChannel.keys()) {
    if (!onlineIds.has(channelId)) {
      offlineCandidateIds.add(channelId);
    }
  }
  for (const [channelId, count] of Object.entries(unreadByChannel)) {
    if (
      channelId &&
      channelId !== ROOM_BROADCAST_CHANNEL &&
      channelId !== myDeviceId &&
      count > 0 &&
      !onlineIds.has(channelId)
    ) {
      offlineCandidateIds.add(channelId);
    }
  }
  if (
    activeChannelId &&
    activeChannelId !== ROOM_BROADCAST_CHANNEL &&
    activeChannelId !== myDeviceId &&
    !onlineIds.has(activeChannelId)
  ) {
    offlineCandidateIds.add(activeChannelId);
  }

  const offlineEntries: DmChannelEntry[] = [];
  for (const channelId of offlineCandidateIds) {
    const unreadCount = Math.max(0, unreadByChannel[channelId] || 0);
    const isActive = channelId === activeChannelId;
    if (dismissedSet.has(channelId) && unreadCount === 0 && !isActive) {
      continue;
    }
    const dirEntry = directoryById.get(channelId);
    const msgMeta = msgMetaByChannel.get(channelId);
    const resolvedName =
      (dirEntry?.roomAlias && dirEntry.roomAlias.trim()) ||
      (dirEntry?.lastKnownName && dirEntry.lastKnownName.trim()) ||
      msgMeta?.inferredName ||
      channelId;

    offlineEntries.push({
      id: channelId,
      name: resolvedName,
      os: dirEntry?.os,
      isOnline: false,
      unreadCount,
      lastMessageTimestamp: msgMeta?.lastMessageTimestamp || 0,
      hasHistory: Boolean(msgMeta && msgMeta.messageCount > 0),
    });
  }

  offlineEntries.sort((a, b) => {
    if (b.lastMessageTimestamp !== a.lastMessageTimestamp) {
      return b.lastMessageTimestamp - a.lastMessageTimestamp;
    }
    const aUnread = a.unreadCount > 0 ? 1 : 0;
    const bUnread = b.unreadCount > 0 ? 1 : 0;
    if (bUnread !== aUnread) {
      return bUnread - aUnread;
    }
    return a.id.localeCompare(b.id);
  });

  return [...onlineEntries, ...offlineEntries];
}
