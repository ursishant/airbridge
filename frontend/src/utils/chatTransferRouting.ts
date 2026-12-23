import type { ConnectedDevice, RoomDirectoryEntry } from '../hooks/useWebSocket';
import { ROOM_BROADCAST_CHANNEL } from './chatChannels.ts';

export interface ChatTransferRouting {
  explicitTargetIds: string[];
  isBroadcast: boolean;
  recipientName: string | null;
}

export function resolveChatTransferRouting(
  channelId: string | null | undefined,
  devices: Pick<ConnectedDevice, 'id' | 'name' | 'roomAlias'>[],
  roomDirectory: Pick<RoomDirectoryEntry, 'deviceId' | 'roomAlias' | 'lastKnownName'>[] = []
): ChatTransferRouting {
  const normalizedChannelId = typeof channelId === 'string' ? channelId.trim() : '';
  if (!normalizedChannelId || normalizedChannelId === ROOM_BROADCAST_CHANNEL) {
    return {
      explicitTargetIds: [],
      isBroadcast: true,
      recipientName: null,
    };
  }

  const onlinePeer = devices.find((device) => device.id === normalizedChannelId);
  const directoryPeer = roomDirectory.find((entry) => entry.deviceId === normalizedChannelId);
  const recipientName =
    onlinePeer?.roomAlias?.trim() ||
    onlinePeer?.name?.trim() ||
    directoryPeer?.roomAlias?.trim() ||
    directoryPeer?.lastKnownName?.trim() ||
    normalizedChannelId;

  return {
    explicitTargetIds: [normalizedChannelId],
    isBroadcast: false,
    recipientName,
  };
}

export interface ChatStagedToastParams {
  addedCount: number;
  duplicateCount: number;
  skippedHiddenCount: number;
  singleFileName?: string | null;
  recipientLabel: string;
}

export function formatChatStagedToastMessage({
  addedCount,
  duplicateCount,
  skippedHiddenCount,
  singleFileName,
  recipientLabel,
}: ChatStagedToastParams): string {
  if (addedCount === 0 && duplicateCount > 0) {
    return `Already staged in Transfer for ${recipientLabel} (${duplicateCount.toLocaleString()} duplicate ${duplicateCount === 1 ? 'file' : 'files'})`;
  }

  const fileDescriptor =
    addedCount === 1 && singleFileName && singleFileName.trim()
      ? singleFileName.trim()
      : `${addedCount.toLocaleString()} ${addedCount === 1 ? 'file' : 'files'}`;

  const notes: string[] = [];
  if (duplicateCount > 0) {
    notes.push(`skipped ${duplicateCount.toLocaleString()} duplicate${duplicateCount === 1 ? '' : 's'}`);
  }
  if (skippedHiddenCount > 0) {
    notes.push(`skipped ${skippedHiddenCount.toLocaleString()} hidden dotfile${skippedHiddenCount === 1 ? '' : 's'}`);
  }

  const suffix = notes.length > 0 ? ` (${notes.join(', ')})` : '';
  return `Staged ${fileDescriptor} for ${recipientLabel}${suffix}`;
}
