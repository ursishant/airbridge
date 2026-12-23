import { mintJoinTicket, type PairingTicketStatus } from '../utils/pairing';
import {
  usePairingCredential,
  type PairingCredentialMintParams,
  type PairingCredentialMintResult,
} from './usePairingCredential';

export interface UsePairingTicketOptions {
  enabled: boolean;
  resetKey?: string;
  consumedVersion?: number;
}

export interface UsePairingTicketResult {
  joinTicket: string;
  loadingTicket: boolean;
  status: PairingTicketStatus;
  expiresAt: number | null;
  remainingSeconds: number;
  error: string | null;
  autoRefreshCount: number;
  refreshJoinTicket: () => Promise<void>;
}

async function mintTicketCredential({
  signal,
}: PairingCredentialMintParams): Promise<PairingCredentialMintResult> {
  const result = await mintJoinTicket(signal);
  return result.ok
    ? {
        ok: true,
        value: result.ticket,
        expiresInMs: result.expiresInMs,
        expiresAt: result.expiresAt,
      }
    : {
        ok: false,
        value: '',
        expiresInMs: 0,
        expiresAt: null,
        error: result.error,
        ...(result.aborted ? { aborted: true } : {}),
      };
}

export function usePairingTicket(options: UsePairingTicketOptions): UsePairingTicketResult {
  const { value, loading, refresh, ...rest } = usePairingCredential({
    ...options,
    mint: mintTicketCredential,
  });

  return {
    joinTicket: value,
    loadingTicket: loading,
    ...rest,
    refreshJoinTicket: refresh,
  };
}
