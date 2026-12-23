import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ON_THE_GO_STORAGE_KEY,
  countCompletedSteps,
  detectDefaultDesktopOs,
  detectDefaultMobileOs,
  getDesktopStepKeys,
  getHotspotStepKeys,
  getMobilePwaStepKeys,
  getUsbStepKeys,
  isStandaloneDisplayMode,
  loadOnTheGoState,
  resetStepKeys,
  saveOnTheGoState,
  type StorageLike,
} from '../src/utils/onTheGoState.ts';

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

describe('onTheGoState OS detection and persistence', () => {
  it('detects desktop OS from navigator platform and userAgent', () => {
    assert.equal(
      detectDefaultDesktopOs({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }),
      'windows'
    );
    assert.equal(
      detectDefaultDesktopOs({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)' }),
      'macos'
    );
    assert.equal(
      detectDefaultDesktopOs({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0' }),
      'linux'
    );
    assert.equal(
      detectDefaultDesktopOs({ userAgentData: { platform: 'Windows' }, userAgent: '' }),
      'windows'
    );
    // Mobile user agents fall back cleanly to macos for desktop host selector
    assert.equal(
      detectDefaultDesktopOs({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' }),
      'macos'
    );
    assert.equal(
      detectDefaultDesktopOs({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
      }),
      'macos'
    );
  });

  it('detects mobile OS for iOS, iPadOS, and Android/desktop fallback', () => {
    assert.equal(
      detectDefaultMobileOs({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)',
      }),
      'ios'
    );
    assert.equal(
      detectDefaultMobileOs({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
        platform: 'MacIntel',
        maxTouchPoints: 5,
      }),
      'ios'
    );
    assert.equal(
      detectDefaultMobileOs({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 9)' }),
      'android'
    );
    assert.equal(
      detectDefaultMobileOs({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }),
      'android'
    );
  });

  it('persists and restores checkedSteps and selected platforms under airbridge_on_the_go_state', () => {
    const storage = createMemoryStorage();
    const saved = saveOnTheGoState(
      {
        desktopOs: 'windows',
        mobileOs: 'ios',
        checkedSteps: {
          'pwa-ios-1': true,
          'desktop-windows-1': true,
          'desktop-windows-2': false,
        },
      },
      storage
    );
    assert.equal(saved, true);
    assert.ok(storage.store.has(ON_THE_GO_STORAGE_KEY));

    const loaded = loadOnTheGoState(storage, {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
    });
    assert.equal(loaded.desktopOs, 'windows');
    assert.equal(loaded.mobileOs, 'ios');
    assert.deepEqual(loaded.checkedSteps, {
      'pwa-ios-1': true,
      'desktop-windows-1': true,
    });
  });

  it('falls back safely when storage throws (private browsing) or contains corrupted JSON', () => {
    const throwingStorage: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    const loadedFromError = loadOnTheGoState(throwingStorage, {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    });
    assert.equal(loadedFromError.desktopOs, 'windows');
    assert.equal(loadedFromError.mobileOs, 'android');
    assert.deepEqual(loadedFromError.checkedSteps, {});
    assert.equal(saveOnTheGoState(loadedFromError, throwingStorage), false);

    const corruptStorage = createMemoryStorage();
    corruptStorage.store.set(ON_THE_GO_STORAGE_KEY, '{not-valid-json');
    const loadedFromCorrupt = loadOnTheGoState(corruptStorage, {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
    });
    assert.equal(loadedFromCorrupt.desktopOs, 'linux');
    assert.equal(loadedFromCorrupt.mobileOs, 'android');
    assert.deepEqual(loadedFromCorrupt.checkedSteps, {});
  });

  it('counts completed steps and resets only the targeted checklist section', () => {
    const iosPwaKeys = getMobilePwaStepKeys('ios');
    const winDesktopKeys = getDesktopStepKeys('windows');
    const hotspotKeys = getHotspotStepKeys('ios', 'windows');
    const usbKeys = getUsbStepKeys('ios', 'windows');

    const checkedSteps: Record<string, boolean> = {
      [iosPwaKeys[0]]: true,
      [iosPwaKeys[2]]: true,
      [winDesktopKeys[0]]: true,
      [hotspotKeys[1]]: true,
      [usbKeys[0]]: true,
    };

    assert.equal(countCompletedSteps(checkedSteps, iosPwaKeys), 2);
    assert.equal(countCompletedSteps(checkedSteps, winDesktopKeys), 1);
    assert.equal(countCompletedSteps(checkedSteps, hotspotKeys), 1);
    assert.equal(countCompletedSteps(checkedSteps, usbKeys), 1);

    const afterResetPwa = resetStepKeys(checkedSteps, iosPwaKeys);
    assert.equal(countCompletedSteps(afterResetPwa, iosPwaKeys), 0);
    assert.equal(countCompletedSteps(afterResetPwa, winDesktopKeys), 1);
    assert.equal(countCompletedSteps(afterResetPwa, hotspotKeys), 1);
    assert.equal(countCompletedSteps(afterResetPwa, usbKeys), 1);
  });

  it('detects standalone PWA display mode via matchMedia and iOS navigator.standalone', () => {
    assert.equal(
      isStandaloneDisplayMode({
        matchMedia: (query) => ({ matches: query === '(display-mode: standalone)' }),
      }),
      true
    );
    assert.equal(
      isStandaloneDisplayMode({
        matchMedia: () => ({ matches: false }),
        navigator: { standalone: true },
      }),
      true
    );
    assert.equal(
      isStandaloneDisplayMode({
        matchMedia: () => ({ matches: false }),
        navigator: { standalone: false },
      }),
      false
    );
    assert.equal(isStandaloneDisplayMode(null), false);
  });
});
