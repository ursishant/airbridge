import { mintPairingCode, type PairingTicketStatus } from '../utils/pairing';
import {
  usePairingCredential,
  type PairingCredentialMintParams,
  type PairingCredentialMintResult,
} from './usePairingCredential';

export interface UsePairingCodeOptions {
  enabled: boolean;
  resetKey?: string;
  consumedVersion?: number;
}

export interface UsePairingCodeResult {
  pairingCode: string;
  loadingCode: boolean;
  status: PairingTicketStatus;
  expiresAt: number | null;
  remainingSeconds: number;
  error: string | null;
  autoRefreshCount: number;
  refreshPairingCode: () => Promise<void>;
}

async function mintCodeCredential({
  force,
  signal,
}: PairingCredentialMintParams): Promise<PairingCredentialMintResult> {
  const result = await mintPairingCode({ force, signal });
  return result.ok
    ? {
        ok: true,
        value: result.code,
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

export function usePairingCode(options: UsePairingCodeOptions): UsePairingCodeResult {
  const { value, loading, refresh, ...rest } = usePairingCredential({
    ...options,
    mint: mintCodeCredential,
  });

  return {
    pairingCode: value,
    loadingCode: loading,
    ...rest,
    refreshPairingCode: refresh,
  };
}
