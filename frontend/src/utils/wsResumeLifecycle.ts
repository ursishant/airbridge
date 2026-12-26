export interface WsResumeWindowTarget {
  addEventListener: (type: 'focus', listener: () => void) => void;
  removeEventListener: (type: 'focus', listener: () => void) => void;
}

export interface WsResumeDocumentTarget {
  readonly visibilityState: DocumentVisibilityState | string;
  addEventListener: (type: 'visibilitychange', listener: () => void) => void;
  removeEventListener: (type: 'visibilitychange', listener: () => void) => void;
}

export interface NetworkConnectionTarget {
  addEventListener?: (type: 'change', listener: () => void) => void;
  removeEventListener?: (type: 'change', listener: () => void) => void;
}

export interface WsResumeNavigatorTarget {
  readonly onLine?: boolean;
  readonly connection?: NetworkConnectionTarget;
}

export interface WsResumeLifecycleOptions {
  windowTarget?: WsResumeWindowTarget | null;
  documentTarget?: WsResumeDocumentTarget | null;
  navigatorTarget?: WsResumeNavigatorTarget | null;
  isLockedOut: () => boolean;
  isPendingRestart: () => boolean;
  isWsActive: () => boolean;
  clearReconnectTimeout: () => void;
  resetReconnectAttempt: () => void;
  refreshInfo: () => void;
  connect: () => void;
}

export interface WsResumeLifecycleBinding {
  reconnectIfNeeded: () => boolean;
  cleanup: () => void;
}

/**
 * Binds resume and network-change listeners (`window` `focus`, `document` `visibilitychange`,
 * and `navigator.connection` `change`) to immediately reconnect disconnected WebSocket sessions
 * on mobile browsers when returning to the foreground or switching networks.
 */
export function bindWsResumeLifecycle(options: WsResumeLifecycleOptions): WsResumeLifecycleBinding {
  const {
    windowTarget = typeof window !== 'undefined' ? window : null,
    documentTarget = typeof document !== 'undefined' ? document : null,
    navigatorTarget = typeof navigator !== 'undefined'
      ? (navigator as Navigator & { connection?: NetworkConnectionTarget })
      : null,
    isLockedOut,
    isPendingRestart,
    isWsActive,
    clearReconnectTimeout,
    resetReconnectAttempt,
    refreshInfo,
    connect,
  } = options;

  const reconnectIfNeeded = (): boolean => {
    if (isLockedOut() || isPendingRestart()) return false;
    if (navigatorTarget && navigatorTarget.onLine === false) return false;
    if (isWsActive()) return false;

    clearReconnectTimeout();
    resetReconnectAttempt();
    refreshInfo();
    connect();
    return true;
  };

  const onFocus = () => {
    reconnectIfNeeded();
  };

  const onVisibilityChange = () => {
    if (documentTarget?.visibilityState === 'visible') {
      reconnectIfNeeded();
    }
  };

  const onConnectionChange = () => {
    reconnectIfNeeded();
  };

  if (windowTarget && typeof windowTarget.addEventListener === 'function') {
    windowTarget.addEventListener('focus', onFocus);
  }
  if (documentTarget && typeof documentTarget.addEventListener === 'function') {
    documentTarget.addEventListener('visibilitychange', onVisibilityChange);
  }

  const connection = navigatorTarget?.connection;
  const hasConnectionListener =
    Boolean(connection) && typeof connection?.addEventListener === 'function';
  if (hasConnectionListener) {
    connection!.addEventListener!('change', onConnectionChange);
  }

  const cleanup = () => {
    if (windowTarget && typeof windowTarget.removeEventListener === 'function') {
      windowTarget.removeEventListener('focus', onFocus);
    }
    if (documentTarget && typeof documentTarget.removeEventListener === 'function') {
      documentTarget.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (hasConnectionListener && typeof connection?.removeEventListener === 'function') {
      connection.removeEventListener('change', onConnectionChange);
    }
  };

  return { reconnectIfNeeded, cleanup };
}
