import { createContext, useContext } from 'react';
import type { ConnectedDevice } from './useWebSocket';
import type { RoomDirectoryEntry } from '../utils/roomDirectory';
import {
  resolvePeerLabel,
  sortPeersWithFavorites,
  type PeerLabelInput,
  type PeerPreference,
  type ResolvedPeerLabel,
} from '../utils/peerPreferences.ts';

export interface PeerIdentityResolver {
  peerPreferences: Record<string, PeerPreference>;
  roomDirectoryById: ReadonlyMap<string, RoomDirectoryEntry>;
  resolvePeer: (peer: PeerLabelInput) => ResolvedPeerLabel;
  resolvePeerById: (
    deviceId: string | null | undefined,
    fallbackName?: string | null
  ) => ResolvedPeerLabel;
  sortPeers: <T extends PeerLabelInput & { isPinned?: boolean }>(peers: T[]) => T[];
}

export interface PeerIdentityContextValue extends PeerIdentityResolver {
  isProvided: boolean;
}

export interface CreatePeerIdentityResolverParams {
  peerPreferences: Record<string, PeerPreference>;
  roomDirectory?: readonly RoomDirectoryEntry[];
  devices?: readonly Pick<ConnectedDevice, 'id' | 'name' | 'roomAlias' | 'isPinned'>[];
}

const EMPTY_PREFERENCES: Record<string, PeerPreference> = {};
const EMPTY_DIRECTORY_MAP: ReadonlyMap<string, RoomDirectoryEntry> = new Map();

export function createPeerIdentityResolver(
  params: CreatePeerIdentityResolverParams
): PeerIdentityResolver {
  const { peerPreferences, roomDirectory = [], devices = [] } = params;

  const roomDirectoryById = new Map<string, RoomDirectoryEntry>();
  for (const entry of roomDirectory) {
    const id = entry?.deviceId?.trim();
    if (id) {
      roomDirectoryById.set(id, entry);
    }
  }

  const onlineDevicesById = new Map<
    string,
    Pick<ConnectedDevice, 'id' | 'name' | 'roomAlias' | 'isPinned'>
  >();
  for (const dev of devices) {
    const id = dev?.id?.trim();
    if (id) {
      onlineDevicesById.set(id, dev);
    }
  }

  const resolvePeer = (peer: PeerLabelInput): ResolvedPeerLabel => {
    const id = (peer.id ?? peer.deviceId ?? '').trim();
    const pref = id ? peerPreferences[id] : undefined;
    const dirEntry = id ? roomDirectoryById.get(id) : undefined;
    const onlineDev = id ? onlineDevicesById.get(id) : undefined;

    const explicitName = typeof peer.name === 'string' && peer.name.trim() ? peer.name : null;
    const explicitRoomAlias =
      typeof peer.roomAlias === 'string' && peer.roomAlias.trim() ? peer.roomAlias : null;
    const explicitLastKnown =
      typeof peer.lastKnownName === 'string' && peer.lastKnownName.trim()
        ? peer.lastKnownName
        : null;

    return resolvePeerLabel(
      {
        id: id || undefined,
        deviceId: peer.deviceId,
        name: explicitName ?? onlineDev?.name ?? null,
        roomAlias: explicitRoomAlias ?? onlineDev?.roomAlias ?? dirEntry?.roomAlias ?? null,
        lastKnownName: explicitLastKnown ?? dirEntry?.lastKnownName ?? null,
      },
      pref
    );
  };

  const resolvePeerById = (
    deviceId: string | null | undefined,
    fallbackName?: string | null
  ): ResolvedPeerLabel => {
    const id = typeof deviceId === 'string' ? deviceId.trim() : '';
    const trimmedFallback =
      typeof fallbackName === 'string' && fallbackName.trim() ? fallbackName.trim() : null;
    if (!id) {
      return resolvePeerLabel({ name: trimmedFallback }, undefined);
    }
    return resolvePeer({
      id,
      name: trimmedFallback,
    });
  };

  const sortPeers = <T extends PeerLabelInput & { isPinned?: boolean }>(peers: T[]): T[] => {
    if (peers.length <= 1) return [...peers];
    const wrapped = peers.map((peer) => {
      const id = (peer.id ?? peer.deviceId ?? '').trim();
      const dirEntry = id ? roomDirectoryById.get(id) : undefined;
      const onlineDev = id ? onlineDevicesById.get(id) : undefined;
      return {
        peer,
        id: id || undefined,
        deviceId: peer.deviceId,
        name: peer.name ?? onlineDev?.name ?? null,
        roomAlias: peer.roomAlias ?? onlineDev?.roomAlias ?? dirEntry?.roomAlias ?? null,
        lastKnownName: peer.lastKnownName ?? dirEntry?.lastKnownName ?? null,
        isPinned: peer.isPinned ?? onlineDev?.isPinned ?? dirEntry?.isPinned ?? false,
      };
    });
    return sortPeersWithFavorites(wrapped, peerPreferences).map((item) => item.peer);
  };

  return {
    peerPreferences,
    roomDirectoryById,
    resolvePeer,
    resolvePeerById,
    sortPeers,
  };
}

const DEFAULT_PEER_IDENTITY_CONTEXT: PeerIdentityContextValue = {
  peerPreferences: EMPTY_PREFERENCES,
  roomDirectoryById: EMPTY_DIRECTORY_MAP,
  resolvePeer: (peer) => resolvePeerLabel(peer, undefined),
  resolvePeerById: (_deviceId, fallbackName) =>
    resolvePeerLabel(
      { name: typeof fallbackName === 'string' && fallbackName.trim() ? fallbackName.trim() : null },
      undefined
    ),
  sortPeers: (peers) => sortPeersWithFavorites(peers, EMPTY_PREFERENCES),
  isProvided: false,
};

export const PeerIdentityContext = createContext<PeerIdentityContextValue>(
  DEFAULT_PEER_IDENTITY_CONTEXT
);

export function usePeerIdentity(): PeerIdentityContextValue {
  return useContext(PeerIdentityContext);
}
