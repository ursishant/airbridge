import { useState, type Dispatch, type SetStateAction } from 'react';
import {
  buildPairingBaseUrl,
  formatPairingQrLabel,
  formatTicketCountdown,
  resolveActiveIp,
  resolveDefaultAddressMode,
  resolvePairingUrl,
  type PairingAddressMode,
  type PairingProtocol,
  type PairingServerInfo,
  type PairingTicketStatus,
} from '../utils/pairing';
import { usePairingTicket } from './usePairingTicket';
import { useTranslation } from '../i18n';

export interface UsePairingStateOptions {
  serverInfo: PairingServerInfo | null;
  requiresTicket: boolean;
  resetKey?: string;
}

export interface UsePairingStateResult {
  selectedIp: string;
  setSelectedIp: Dispatch<SetStateAction<string>>;
  protocol: PairingProtocol;
  setProtocol: Dispatch<SetStateAction<PairingProtocol>>;
  setAddressModeOverride: Dispatch<SetStateAction<PairingAddressMode | null>>;
  joinTicket: string;
  loadingTicket: boolean;
  ticketStatus: PairingTicketStatus;
  expiresAt: number | null;
  remainingSeconds: number;
  ticketError: string | null;
  refreshJoinTicket: () => Promise<void>;
  hasHttps: boolean;
  useHttps: boolean;
  hasMdns: boolean;
  addressMode: PairingAddressMode;
  useMdns: boolean;
  activeIp: string;
  fallbackIpPort: string;
  baseUrl: string;
  hasValidTicket: boolean;
  currentUrl: string;
  qrLabel: string;
  countdownText: string;
  ticketButtonLabel: string;
}

export function usePairingState({
  serverInfo,
  requiresTicket,
  resetKey = '',
}: UsePairingStateOptions): UsePairingStateResult {
  const { t } = useTranslation();
  const [selectedIp, setSelectedIp] = useState<string>('');
  const [protocol, setProtocol] = useState<PairingProtocol>('http');
  const [addressModeOverride, setAddressModeOverride] = useState<PairingAddressMode | null>(null);

  const {
    joinTicket,
    loadingTicket,
    status: ticketStatus,
    expiresAt,
    remainingSeconds,
    error: ticketError,
    refreshJoinTicket,
  } = usePairingTicket({
    enabled: requiresTicket,
    resetKey,
  });

  const hasHttps = Boolean(serverInfo?.httpsPort);
  const useHttps = hasHttps && protocol === 'https';
  const hasMdns = Boolean(serverInfo?.mdnsActive && serverInfo?.localHostname);
  const defaultAddressMode = resolveDefaultAddressMode(serverInfo);
  const addressMode: PairingAddressMode = hasMdns
    ? (addressModeOverride ?? defaultAddressMode)
    : 'ip';
  const useMdns = hasMdns && addressMode === 'mdns';

  const activeIp = resolveActiveIp(serverInfo, selectedIp);
  const activePort = useHttps ? serverInfo?.httpsPort : serverInfo?.port;
  const fallbackIpPort = activeIp && activePort ? `${activeIp}:${activePort}` : '';
  const baseUrl = buildPairingBaseUrl(serverInfo, { selectedIp, protocol, addressMode });
  const hasValidTicket = Boolean(joinTicket) && ticketStatus !== 'expired' && !ticketError;
  const currentUrl = resolvePairingUrl(baseUrl, {
    requiresTicket,
    ticket: hasValidTicket ? joinTicket : '',
  });
  const qrLabel = formatPairingQrLabel(currentUrl);
  const countdownText = formatTicketCountdown(remainingSeconds);

  const ticketButtonLabel =
    ticketStatus === 'error'
      ? t('pairing.ticketRetry')
      : ticketStatus === 'expired'
        ? t('pairing.ticketExpired')
        : hasValidTicket
          ? t('pairing.expiresIn', { time: countdownText })
          : t('pairing.ticketRefreshing');

  return {
    selectedIp,
    setSelectedIp,
    protocol,
    setProtocol,
    setAddressModeOverride,
    joinTicket,
    loadingTicket,
    ticketStatus,
    expiresAt,
    remainingSeconds,
    ticketError,
    refreshJoinTicket,
    hasHttps,
    useHttps,
    hasMdns,
    addressMode,
    useMdns,
    activeIp,
    fallbackIpPort,
    baseUrl,
    hasValidTicket,
    currentUrl,
    qrLabel,
    countdownText,
    ticketButtonLabel,
  };
}
