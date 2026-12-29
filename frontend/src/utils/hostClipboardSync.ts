import type { TranslationKey } from '../i18n/types.ts';
import { serverUrl } from './serverUrl.ts';

export interface HostClipboardSyncState {
  paused: boolean;
  excludePasswords: boolean;
}

export type HostClipboardSyncUpdateResult =
  | { ok: true; policy: HostClipboardSyncState }
  | { ok: false; error: string };

export function normalizeHostClipboardSyncPolicy(
  raw: unknown,
  fallback: Partial<HostClipboardSyncState> = {},
): HostClipboardSyncState {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const paused =
    obj && typeof obj.paused === 'boolean'
      ? obj.paused
      : Boolean(fallback.paused);
  const excludePasswords =
    obj && typeof obj.excludePasswords === 'boolean'
      ? obj.excludePasswords
      : fallback.excludePasswords !== false;
  return { paused, excludePasswords };
}

export function resolveHostClipboardSyncView(
  serverPolicy: HostClipboardSyncState | null | undefined,
  pending: Partial<HostClipboardSyncState> | null | undefined = null,
): HostClipboardSyncState {
  const base = normalizeHostClipboardSyncPolicy(serverPolicy);
  return {
    paused: typeof pending?.paused === 'boolean' ? pending.paused : base.paused,
    excludePasswords:
      typeof pending?.excludePasswords === 'boolean'
        ? pending.excludePasswords
        : base.excludePasswords,
  };
}

export async function patchHostClipboardSyncPolicy(
  patch: Partial<HostClipboardSyncState>,
  {
    fetchImpl = fetch,
    headers = {},
  }: {
    fetchImpl?: typeof fetch;
    headers?: Record<string, string>;
  } = {},
): Promise<HostClipboardSyncUpdateResult> {
  try {
    const res = await fetchImpl(serverUrl('/api/clipboard/host-sync'), {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(patch),
    });

    let payload: Record<string, unknown> | null = null;
    try {
      payload = (await res.json()) as Record<string, unknown>;
    } catch {
      payload = null;
    }

    if (!res.ok) {
      const errorMessage =
        payload && typeof payload.error === 'string' && payload.error.trim()
          ? payload.error.trim()
          : 'Failed to update host clipboard sync';
      return { ok: false, error: errorMessage };
    }

    const nested =
      payload &&
      payload.hostClipboardSync &&
      typeof payload.hostClipboardSync === 'object'
        ? (payload.hostClipboardSync as Record<string, unknown>)
        : payload;

    return {
      ok: true,
      policy: normalizeHostClipboardSyncPolicy(nested, patch),
    };
  } catch (err) {
    const errorMessage =
      err instanceof Error && err.message
        ? err.message
        : 'Failed to update host clipboard sync';
    return { ok: false, error: errorMessage };
  }
}

export async function toggleHostClipboardSyncField(
  field: 'paused' | 'excludePasswords',
  value: boolean,
  deps: {
    headers: Record<string, string>;
    onConfirmed: (policy: HostClipboardSyncState) => void;
    onToast: (message: string, type: 'info' | 'error', options?: { lang?: string }) => void;
    fallbackLang?: string;
    t: (key: TranslationKey) => string;
    fetchImpl?: typeof fetch;
  },
): Promise<void> {
  try {
    const result = await patchHostClipboardSyncPolicy(
      { [field]: value },
      { headers: deps.headers, fetchImpl: deps.fetchImpl },
    );
    if (!result.ok) {
      deps.onToast(result.error, 'error', { lang: deps.fallbackLang });
      return;
    }
    deps.onConfirmed(result.policy);
    deps.onToast(
      field === 'paused'
        ? result.policy.paused
          ? deps.t('app.autoClipSyncPaused')
          : deps.t('app.autoClipSyncOn')
        : result.policy.excludePasswords
          ? deps.t('app.excludePasswordsEnabled')
          : deps.t('app.excludePasswordsDisabled'),
      'info',
    );
  } catch {
    deps.onToast(deps.t('app.hostClipSyncUpdateFailed'), 'error');
  }
}
