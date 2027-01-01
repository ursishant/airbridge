import { getAuthHeaders } from './device.ts';
import {
  DEFAULT_FEATURE_UNAVAILABLE_MESSAGE,
  formatApiError,
  isFeatureUnavailableResponse,
} from './serverCapabilities.ts';
import { serverUrl } from './serverUrl.ts';

export const IOS_SHORTCUT_TOKEN_HEADER = 'X-AirBridge-Shortcut-Token';

export interface ShortcutTokenResult {
  token: string;
  expiresInMs?: number;
}

export interface MintShortcutTokenOptions {
  fetchImpl?: typeof fetch;
  fallbackMessage?: string;
  unavailableMessage?: string;
  headers?: Record<string, string>;
}

export class ShortcutTokenError extends Error {
  readonly status: number | null;
  readonly unavailable: boolean;

  constructor(
    message: string,
    options: { status?: number | null; unavailable?: boolean } = {},
  ) {
    super(message);
    this.name = 'ShortcutTokenError';
    this.status = options.status ?? null;
    this.unavailable = Boolean(options.unavailable);
  }
}

export function resolveShortcutEndpointUrl(shortcutEndpointUrl?: string): string {
  if (shortcutEndpointUrl) {
    return shortcutEndpointUrl;
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    return new URL(serverUrl('/api/shortcut-share'), window.location.origin).toString();
  }
  return '/api/shortcut-share';
}

export async function defaultMintShortcutToken(
  options: MintShortcutTokenOptions = {},
): Promise<ShortcutTokenResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const fallbackMessage = options.fallbackMessage ?? 'Could not mint shortcut token.';
  const unavailableMessage =
    options.unavailableMessage ?? DEFAULT_FEATURE_UNAVAILABLE_MESSAGE;

  const res = await fetchImpl(serverUrl('/api/shortcut-token'), {
    method: 'POST',
    headers: options.headers ?? getAuthHeaders({ 'Content-Type': 'application/json' }),
  });

  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    const unavailable = isFeatureUnavailableResponse(res.status, data);
    const message = formatApiError({
      status: res.status,
      data,
      fallback: fallbackMessage,
      unavailableMessage,
    });
    throw new ShortcutTokenError(message, {
      status: res.status,
      unavailable,
    });
  }

  const token =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as { token?: unknown }).token
      : undefined;
  const expiresInMs =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as { expiresInMs?: unknown }).expiresInMs
      : undefined;

  if (typeof token !== 'string' || !token) {
    throw new ShortcutTokenError(fallbackMessage, {
      status: res.status,
      unavailable: false,
    });
  }

  return {
    token,
    expiresInMs: typeof expiresInMs === 'number' ? expiresInMs : undefined,
  };
}
