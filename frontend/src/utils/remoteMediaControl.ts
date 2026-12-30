import { translate } from '../i18n/locale.ts';
import type { SupportedLocale } from '../i18n/types.ts';
import { getHostLabel } from './deviceOs.ts';
import { isCapabilitySupported, type ServerCapabilities } from './serverCapabilities.ts';

export const HOST_MEDIA_ACTIONS = [
  'play_pause',
  'next',
  'previous',
  'volume_up',
  'volume_down',
  'volume_mute',
] as const;

export type HostMediaAction = (typeof HOST_MEDIA_ACTIONS)[number];

const HOST_MEDIA_ACTION_SET = new Set<string>(HOST_MEDIA_ACTIONS);

export function isValidHostMediaAction(raw: unknown): raw is HostMediaAction {
  return typeof raw === 'string' && HOST_MEDIA_ACTION_SET.has(raw.trim().toLowerCase());
}

export function normalizeHostMediaAction(raw: unknown): HostMediaAction | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return HOST_MEDIA_ACTION_SET.has(trimmed) ? (trimmed as HostMediaAction) : null;
}

export type HostMediaActionLabelKey =
  | 'tools.mediaActionPlayPause'
  | 'tools.mediaActionNext'
  | 'tools.mediaActionPrevious'
  | 'tools.mediaActionVolumeUp'
  | 'tools.mediaActionVolumeDown'
  | 'tools.mediaActionMute';

export function getHostMediaActionLabelKey(action: HostMediaAction): HostMediaActionLabelKey {
  switch (action) {
    case 'play_pause':
      return 'tools.mediaActionPlayPause';
    case 'next':
      return 'tools.mediaActionNext';
    case 'previous':
      return 'tools.mediaActionPrevious';
    case 'volume_up':
      return 'tools.mediaActionVolumeUp';
    case 'volume_down':
      return 'tools.mediaActionVolumeDown';
    case 'volume_mute':
      return 'tools.mediaActionMute';
  }
}

export interface HostMediaControlAvailability {
  enabled: boolean;
  disabledReason: 'offline' | 'unsupported' | 'disabled_by_host' | null;
}

export function getHostMediaControlAvailability(options: {
  isConnected: boolean;
  allowRemoteMediaControl?: boolean;
  capabilities?: ServerCapabilities | null;
}): HostMediaControlAvailability {
  if (!isCapabilitySupported(options.capabilities, 'remoteMediaControl')) {
    return { enabled: false, disabledReason: 'unsupported' };
  }
  if (!options.isConnected) {
    return { enabled: false, disabledReason: 'offline' };
  }
  if (options.allowRemoteMediaControl !== true) {
    return { enabled: false, disabledReason: 'disabled_by_host' };
  }
  return { enabled: true, disabledReason: null };
}

type ShowToastFn = (
  msg: string,
  type?: 'info' | 'success' | 'error' | 'warning'
) => void;

export function handleHostMediaActionResult(
  data: Record<string, unknown>,
  serverInfo: { platform?: string; isWindows?: boolean; isMac?: boolean; isLinux?: boolean } | null | undefined,
  activeLocale: SupportedLocale,
  showToast: ShowToastFn
): void {
  const hostLabel = getHostLabel(serverInfo);
  const action = normalizeHostMediaAction(data.action);

  if (data.ok === true) {
    const actionLabel = action
      ? translate(activeLocale, getHostMediaActionLabelKey(action))
      : translate(activeLocale, 'tools.mediaControlTitle');
    showToast(
      translate(activeLocale, 'ws.mediaActionSent', {
        action: actionLabel,
        host: hostLabel,
      }),
      'success'
    );
    return;
  }

  const reason = typeof data.reason === 'string' ? data.reason : '';
  let errorKey:
    | 'ws.mediaErrorForbidden'
    | 'ws.mediaErrorRateLimited'
    | 'ws.mediaErrorInvalidAction'
    | 'ws.mediaErrorUnsupportedPlatform'
    | 'ws.mediaErrorCommandFailed';

  switch (reason) {
    case 'forbidden':
      errorKey = 'ws.mediaErrorForbidden';
      break;
    case 'rate_limited':
      errorKey = 'ws.mediaErrorRateLimited';
      break;
    case 'invalid_action':
      errorKey = 'ws.mediaErrorInvalidAction';
      break;
    case 'unsupported_platform':
      errorKey = 'ws.mediaErrorUnsupportedPlatform';
      break;
    case 'command_failed':
    default:
      errorKey = 'ws.mediaErrorCommandFailed';
      break;
  }

  showToast(translate(activeLocale, errorKey), 'error');
}
