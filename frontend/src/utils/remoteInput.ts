import type { TranslationKey } from '../i18n/types';

export type PresenterAction =
  | 'next_slide'
  | 'prev_slide'
  | 'start_presentation'
  | 'exit_presentation'
  | 'blank_screen';

export type RemoteKeyId =
  | 'escape'
  | 'space'
  | 'enter'
  | 'tab'
  | 'backspace'
  | 'up'
  | 'down'
  | 'left'
  | 'right';

export interface RemoteInputCapabilities {
  presenter: boolean;
  keyboard: boolean;
  platform?: string;
  tool?: string | null;
}

export interface RemoteInputState {
  enabled: boolean;
  capabilities: RemoteInputCapabilities;
  updatedAt: number;
}

export interface RemoteInputErrorPayload {
  code?: unknown;
  reason?: unknown;
  message?: unknown;
}

export const VALID_PRESENTER_ACTIONS: ReadonlySet<PresenterAction> = new Set([
  'next_slide',
  'prev_slide',
  'start_presentation',
  'exit_presentation',
  'blank_screen',
]);

export const VALID_REMOTE_KEYS: ReadonlySet<RemoteKeyId> = new Set([
  'escape',
  'space',
  'enter',
  'tab',
  'backspace',
  'up',
  'down',
  'left',
  'right',
]);

export function normalizeRemoteInputState(raw: unknown): RemoteInputState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const rawCaps =
    obj.capabilities && typeof obj.capabilities === 'object' && !Array.isArray(obj.capabilities)
      ? (obj.capabilities as Record<string, unknown>)
      : {};

  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)
      ? obj.updatedAt
      : Date.now();

  return {
    enabled: Boolean(obj.enabled),
    capabilities: {
      presenter: Boolean(rawCaps.presenter),
      keyboard: Boolean(rawCaps.keyboard),
      ...(typeof rawCaps.platform === 'string' ? { platform: rawCaps.platform } : {}),
      ...(typeof rawCaps.tool === 'string' || rawCaps.tool === null
        ? { tool: rawCaps.tool }
        : {}),
    },
    updatedAt,
  };
}

export function resolveRemoteInputErrorTranslationKey(
  err: RemoteInputErrorPayload
): TranslationKey {
  const code = typeof err.code === 'string' ? err.code.trim().toUpperCase() : '';
  const reason = typeof err.reason === 'string' ? err.reason.trim().toLowerCase() : '';

  if (reason === 'accessibility_permission_required') {
    return 'ws.remoteInputErrorAccessibility';
  }
  if (code === 'PERMISSION_DENIED' || reason === 'disabled_by_host') {
    return 'ws.remoteInputErrorDisabled';
  }
  if (code === 'RATE_LIMITED' || reason === 'rate_limited') {
    return 'ws.remoteInputErrorRateLimited';
  }
  if (code === 'CAPABILITY_UNAVAILABLE' || reason === 'capability_unavailable') {
    return 'ws.remoteInputErrorUnavailable';
  }
  if (code === 'INVALID_ARGUMENT') {
    return 'ws.remoteInputErrorInvalid';
  }
  return 'ws.remoteInputErrorFailed';
}
