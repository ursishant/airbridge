import React from 'react';
import { ConfirmModal } from './ConfirmModal';
import { initiateProtocolSwitch } from '../utils/sessionHandoff';

export interface ProtocolSwitchModalProps {
  mode: 'http' | 'https';
  targetUrl: string;
  onClose: () => void;
}

export const ProtocolSwitchModal: React.FC<ProtocolSwitchModalProps> = ({
  mode,
  targetUrl,
  onClose,
}) => {
  const isHttp = mode === 'http';

  return (
    <ConfirmModal
      isOpen
      isDestructive={false}
      title={isHttp ? 'Switch to HTTP fast mode?' : 'Return to HTTPS?'}
      message={
        isHttp
          ? 'Plain HTTP removes TLS encryption on this LAN and disables WebCrypto features such as end-to-end encryption and Screen Wake Lock. Your session, device identity, and auto-accept peers will be transferred automatically.'
          : 'Return to encrypted HTTPS to restore TLS encryption and WebCrypto features such as end-to-end encryption and Screen Wake Lock. Your session, device identity, and auto-accept peers will be transferred automatically.'
      }
      confirmLabel={isHttp ? 'Switch to HTTP' : 'Return to HTTPS'}
      pendingLabel="Switching..."
      onConfirm={async () => {
        await initiateProtocolSwitch(targetUrl);
        return true;
      }}
      onClose={onClose}
    />
  );
};
