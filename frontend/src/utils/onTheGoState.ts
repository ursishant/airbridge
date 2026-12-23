export type DesktopOs = 'macos' | 'windows' | 'linux';
export type MobileOs = 'android' | 'ios';

export const DESKTOP_OS_OPTIONS: readonly DesktopOs[] = ['macos', 'windows', 'linux'];
export const MOBILE_OS_OPTIONS: readonly MobileOs[] = ['android', 'ios'];
export const ON_THE_GO_STORAGE_KEY = 'airbridge_on_the_go_state';

export interface OnTheGoPersistedState {
  desktopOs: DesktopOs;
  mobileOs: MobileOs;
  checkedSteps: Record<string, boolean>;
}

export interface NavigatorOsLike {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  userAgentData?: {
    platform?: string;
  };
}

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

function isDesktopOs(value: unknown): value is DesktopOs {
  return value === 'macos' || value === 'windows' || value === 'linux';
}

function isMobileOs(value: unknown): value is MobileOs {
  return value === 'android' || value === 'ios';
}

function sanitizeCheckedSteps(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const result: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key === 'string' && value === true) {
      result[key] = true;
    }
  }
  return result;
}

export function detectDefaultDesktopOs(nav?: NavigatorOsLike | null): DesktopOs {
  const source =
    nav === undefined
      ? typeof navigator !== 'undefined'
        ? (navigator as NavigatorOsLike)
        : null
      : nav;
  if (!source) return 'macos';

  const ua = source.userAgent || '';
  const platform = source.userAgentData?.platform || source.platform || '';
  const combined = `${platform} ${ua}`.toLowerCase();

  const isIOS =
    /iphone|ipad|ipod/i.test(ua) ||
    (/macintel/i.test(platform) && (source.maxTouchPoints ?? 0) > 1);
  const isAndroid = /android/i.test(ua);

  if (/windows|win32|win64/i.test(ua) || platform.toLowerCase().includes('win')) {
    return 'windows';
  }
  if (!isIOS && (/macintosh|mac os x|darwin/i.test(combined) || platform.toLowerCase().includes('mac'))) {
    return 'macos';
  }
  if (!isAndroid && /linux|x11|cros/i.test(combined)) {
    return 'linux';
  }
  return 'macos';
}

export function detectDefaultMobileOs(nav?: NavigatorOsLike | null): MobileOs {
  const source =
    nav === undefined
      ? typeof navigator !== 'undefined'
        ? (navigator as NavigatorOsLike)
        : null
      : nav;
  if (!source) return 'android';

  const ua = source.userAgent || '';
  const platform = source.userAgentData?.platform || source.platform || '';
  if (
    /iphone|ipad|ipod/i.test(ua) ||
    (/macintel/i.test(platform) && (source.maxTouchPoints ?? 0) > 1)
  ) {
    return 'ios';
  }
  return 'android';
}

export function loadOnTheGoState(
  storage?: StorageLike | null,
  nav?: NavigatorOsLike | null
): OnTheGoPersistedState {
  const defaults: OnTheGoPersistedState = {
    desktopOs: detectDefaultDesktopOs(nav),
    mobileOs: detectDefaultMobileOs(nav),
    checkedSteps: {},
  };

  const store =
    storage === undefined
      ? typeof localStorage !== 'undefined'
        ? localStorage
        : null
      : storage;
  if (!store) return defaults;

  try {
    const saved = store.getItem(ON_THE_GO_STORAGE_KEY);
    if (!saved) return defaults;
    const parsed = JSON.parse(saved) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return defaults;
    }
    return {
      desktopOs: isDesktopOs(parsed.desktopOs) ? parsed.desktopOs : defaults.desktopOs,
      mobileOs: isMobileOs(parsed.mobileOs) ? parsed.mobileOs : defaults.mobileOs,
      checkedSteps: sanitizeCheckedSteps(parsed.checkedSteps),
    };
  } catch {
    return defaults;
  }
}

export function saveOnTheGoState(
  state: OnTheGoPersistedState,
  storage?: StorageLike | null
): boolean {
  const store =
    storage === undefined
      ? typeof localStorage !== 'undefined'
        ? localStorage
        : null
      : storage;
  if (!store) return false;

  try {
    store.setItem(
      ON_THE_GO_STORAGE_KEY,
      JSON.stringify({
        desktopOs: state.desktopOs,
        mobileOs: state.mobileOs,
        checkedSteps: sanitizeCheckedSteps(state.checkedSteps),
      })
    );
    return true;
  } catch {
    return false;
  }
}

export function getMobilePwaStepKeys(mobileOs: MobileOs): readonly string[] {
  return [`pwa-${mobileOs}-1`, `pwa-${mobileOs}-2`, `pwa-${mobileOs}-3`];
}

export function getDesktopStepKeys(desktopOs: DesktopOs): readonly string[] {
  return [`desktop-${desktopOs}-1`, `desktop-${desktopOs}-2`];
}

export function getHotspotStepKeys(mobileOs: MobileOs, desktopOs: DesktopOs): readonly string[] {
  return [
    `hotspot-${mobileOs}-${desktopOs}-1`,
    `hotspot-${mobileOs}-${desktopOs}-2`,
    `hotspot-${mobileOs}-${desktopOs}-3`,
  ];
}

export function getUsbStepKeys(mobileOs: MobileOs, desktopOs: DesktopOs): readonly string[] {
  return [
    `usb-${mobileOs}-${desktopOs}-1`,
    `usb-${mobileOs}-${desktopOs}-2`,
    `usb-${mobileOs}-${desktopOs}-3`,
  ];
}

export function countCompletedSteps(
  checkedSteps: Record<string, boolean>,
  stepKeys: readonly string[]
): number {
  let count = 0;
  for (const key of stepKeys) {
    if (checkedSteps[key]) count += 1;
  }
  return count;
}

export function resetStepKeys(
  checkedSteps: Record<string, boolean>,
  stepKeys: readonly string[]
): Record<string, boolean> {
  const next = { ...checkedSteps };
  for (const key of stepKeys) {
    delete next[key];
  }
  return next;
}

export function isStandaloneDisplayMode(
  win?: {
    matchMedia?: (query: string) => { matches: boolean };
    navigator?: { standalone?: boolean };
  } | null
): boolean {
  const target =
    win === undefined ? (typeof window !== 'undefined' ? window : null) : win;
  if (!target) return false;

  try {
    if (target.matchMedia?.('(display-mode: standalone)').matches) {
      return true;
    }
  } catch {
    // Ignore matchMedia errors in restricted environments
  }

  const nav = target.navigator as ({ standalone?: boolean } | undefined);
  return nav?.standalone === true;
}
