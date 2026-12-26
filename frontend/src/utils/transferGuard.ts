/**
 * Reference-counted guard for active file transfers.
 *
 * While one or more transfers are running:
 * - Registers a `window` `beforeunload` listener to warn before accidental tab close/reload.
 * - Acquires a Screen Wake Lock (`navigator.wakeLock.request('screen')`) when supported and
 *   re-acquires it when the tab becomes visible again via `document` `visibilitychange`.
 * - Falls back to a hidden, muted, looping silent `<video>` element (`playsInline`) when the
 *   Screen Wake Lock API is unavailable or rejected (e.g., plain HTTP LAN origins or older iOS
 *   WebViews), retrying playback on the next user gesture if autoplay is blocked.
 *
 * When the active transfer count returns to zero, listeners are removed, any held
 * `WakeLockSentinel` is released, and any fallback video element is paused and cleaned up.
 */

// Minimal 645-byte 16x16 1-second H.264 Baseline Profile silent MP4 for mobile wake-lock fallback
const SILENT_VIDEO_DATA_URI =
  'data:video/mp4;base64,' +
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAJUbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAeB0cmFrAAAAWHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAEAAAABAAAAAAAYBtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAAPoAAAD6FXEAAAAAAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAAErbWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAA63N0YmwAAACDc3RzZAAAAAAAAAABAAAAc2F2YzEAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAEAAQAEgAAABIAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY//8AAAAdYXZjQwFCwAr/4QAGZ0LACt3EAQAEaM44gAAAABhzdHRzAAAAAAAAAAEAAAABAAAD6AAAABxzdHNjAAAAAAAAAAEAAAABAAAAAQAAAAEAAAAYc3RzegAAAAAAAAAAAAAAAQAAAAkAAAAUc3RjbwAAAAAAAAABAAACfAAAABFtZGF0AAAABWWIhJPA';

const GESTURE_RETRY_EVENTS = ['pointerdown', 'touchstart', 'click'] as const;

let activeTransferCount = 0;
let wakeLockSentinel: WakeLockSentinel | null = null;
let wakeLockRequestInFlight = false;
let fallbackVideo: HTMLVideoElement | null = null;
let gestureRetryRegistered = false;

function handleBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = '';
}

function handleVisibilityChange(): void {
  if (
    activeTransferCount > 0 &&
    typeof document !== 'undefined' &&
    document.visibilityState === 'visible'
  ) {
    void acquireWakeLock();
  }
}

function unregisterGestureRetryListeners(): void {
  if (!gestureRetryRegistered) return;
  gestureRetryRegistered = false;

  if (typeof document === 'undefined' || typeof document.removeEventListener !== 'function') {
    return;
  }
  for (const eventName of GESTURE_RETRY_EVENTS) {
    document.removeEventListener(eventName, handleGestureRetry);
  }
}

function registerGestureRetryListeners(): void {
  if (gestureRetryRegistered || activeTransferCount <= 0) return;
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
    return;
  }

  gestureRetryRegistered = true;
  for (const eventName of GESTURE_RETRY_EVENTS) {
    document.addEventListener(eventName, handleGestureRetry);
  }
}

function handleGestureRetry(): void {
  unregisterGestureRetryListeners();
  if (activeTransferCount <= 0) return;
  startVideoWakeLockFallback();
}

function createSilentFallbackVideo(): HTMLVideoElement | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return null;
  }

  const video = document.createElement('video');
  video.muted = true;
  video.loop = true;
  video.playsInline = true;
  video.tabIndex = -1;

  if (typeof video.setAttribute === 'function') {
    video.setAttribute('muted', '');
    video.setAttribute('loop', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.setAttribute('aria-hidden', 'true');
  }

  if (video.style) {
    video.style.position = 'fixed';
    video.style.width = '1px';
    video.style.height = '1px';
    video.style.opacity = '0';
    video.style.pointerEvents = 'none';
    video.style.top = '-9999px';
    video.style.left = '-9999px';
  }

  video.src = SILENT_VIDEO_DATA_URI;

  if (document.body && typeof document.body.appendChild === 'function') {
    document.body.appendChild(video);
  }

  return video;
}

function cleanupVideoElement(video: HTMLVideoElement): void {
  try {
    if (typeof video.pause === 'function') {
      video.pause();
    }
  } catch {
    // Ignore pause errors during teardown.
  }

  try {
    if (typeof video.removeAttribute === 'function') {
      video.removeAttribute('src');
    } else {
      video.src = '';
    }
    if (typeof video.load === 'function') {
      video.load();
    }
  } catch {
    // Ignore media teardown errors in minimal DOM or test environments.
  }

  try {
    if (typeof video.remove === 'function') {
      video.remove();
    } else if (video.parentNode && typeof video.parentNode.removeChild === 'function') {
      video.parentNode.removeChild(video);
    }
  } catch {
    // Ignore DOM removal errors.
  }
}

function stopVideoWakeLockFallback(): void {
  unregisterGestureRetryListeners();
  const video = fallbackVideo;
  fallbackVideo = null;
  if (!video) return;
  cleanupVideoElement(video);
}

function startVideoWakeLockFallback(): void {
  if (activeTransferCount <= 0) return;

  if (!fallbackVideo) {
    fallbackVideo = createSilentFallbackVideo();
  }
  const video = fallbackVideo;
  if (!video || typeof video.play !== 'function') return;
  if (video.paused === false) return;

  try {
    const playResult = video.play();
    if (playResult && typeof playResult.then === 'function') {
      playResult.then(
        () => {
          if (activeTransferCount <= 0 || fallbackVideo !== video) {
            cleanupVideoElement(video);
            return;
          }
          unregisterGestureRetryListeners();
        },
        () => {
          if (activeTransferCount > 0 && fallbackVideo === video) {
            registerGestureRetryListeners();
          }
        }
      );
    } else {
      unregisterGestureRetryListeners();
    }
  } catch {
    if (activeTransferCount > 0 && fallbackVideo === video) {
      registerGestureRetryListeners();
    }
  }
}

async function acquireWakeLock(): Promise<void> {
  if (activeTransferCount <= 0) return;
  if (wakeLockRequestInFlight) return;
  if (wakeLockSentinel && !wakeLockSentinel.released) return;
  if (
    typeof navigator === 'undefined' ||
    !('wakeLock' in navigator) ||
    typeof navigator.wakeLock?.request !== 'function'
  ) {
    startVideoWakeLockFallback();
    return;
  }

  wakeLockRequestInFlight = true;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    if (activeTransferCount <= 0) {
      await sentinel.release().catch(() => {});
      return;
    }

    stopVideoWakeLockFallback();
    wakeLockSentinel = sentinel;
    if (typeof sentinel.addEventListener === 'function') {
      sentinel.addEventListener('release', () => {
        if (wakeLockSentinel === sentinel) {
          wakeLockSentinel = null;
        }
      });
    }
  } catch {
    // Plain HTTP LAN origins, denied permissions, or background tabs may reject wake lock requests.
    if (activeTransferCount > 0) {
      startVideoWakeLockFallback();
    }
  } finally {
    wakeLockRequestInFlight = false;
  }
}

function releaseWakeLock(): void {
  stopVideoWakeLockFallback();

  const sentinel = wakeLockSentinel;
  wakeLockSentinel = null;
  if (!sentinel) return;

  try {
    const result = sentinel.release();
    if (result && typeof result.catch === 'function') {
      result.catch(() => {});
    }
  } catch {
    // Ignore release errors when the sentinel was already released by the browser.
  }
}

function beginTransferGuard(): void {
  activeTransferCount += 1;
  if (activeTransferCount !== 1) return;

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeunload', handleBeforeUnload);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }
  void acquireWakeLock();
}

function endTransferGuard(): void {
  if (activeTransferCount <= 0) return;
  activeTransferCount -= 1;
  if (activeTransferCount !== 0) return;

  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('beforeunload', handleBeforeUnload);
  }
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
  }
  releaseWakeLock();
}

export function getActiveTransferCount(): number {
  return activeTransferCount;
}

export async function withTransferGuard<T>(task: () => Promise<T>): Promise<T> {
  beginTransferGuard();
  try {
    return await task();
  } finally {
    endTransferGuard();
  }
}
