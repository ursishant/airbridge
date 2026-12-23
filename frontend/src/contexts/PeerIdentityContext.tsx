import React, { useMemo } from 'react';
import type { ConnectedDevice } from '../hooks/useWebSocket';
import type { RoomDirectoryEntry } from '../utils/roomDirectory';
import type { PeerPreference } from '../utils/peerPreferences';
import {
  PeerIdentityContext,
  createPeerIdentityResolver,
  type PeerIdentityContextValue,
} from '../hooks/usePeerIdentity';

interface PeerIdentityProviderProps {
  peerPreferences: Record<string, PeerPreference>;
  roomDirectory?: readonly RoomDirectoryEntry[];
  devices?: readonly ConnectedDevice[];
  children: React.ReactNode;
}

const EMPTY_DIRECTORY: readonly RoomDirectoryEntry[] = [];
const EMPTY_DEVICES: readonly ConnectedDevice[] = [];

export const PeerIdentityProvider: React.FC<PeerIdentityProviderProps> = ({
  peerPreferences,
  roomDirectory = EMPTY_DIRECTORY,
  devices = EMPTY_DEVICES,
  children,
}) => {
  const value = useMemo<PeerIdentityContextValue>(() => {
    const resolver = createPeerIdentityResolver({
      peerPreferences,
      roomDirectory,
      devices,
    });
    return {
      ...resolver,
      isProvided: true,
    };
  }, [peerPreferences, roomDirectory, devices]);

  return (
    <PeerIdentityContext.Provider value={value}>
      {children}
    </PeerIdentityContext.Provider>
  );
};
