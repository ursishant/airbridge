import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadLocaleCatalog, translate } from '../src/i18n/locale.ts';
import {
  ON_THE_GO_STORAGE_KEY,
  RELEASES_LATEST_URL,
  DESKTOP_OS_OPTIONS,
  MOBILE_OS_OPTIONS,
  MODE_OPTIONS,
  DESKTOP_BINARY_INFO,
  getArchOptionsForOs,
  getDesktopBinaryInfo,
  detectDevicePair,
  detectDesktopArch,
  detectDesktopArchHighEntropy,
  createDefaultWizardState,
  loadOnTheGoWizardState,
  saveOnTheGoWizardState,
  applyInitialMode,
  resetProgressForCurrentPair,
  resolvePwaInstallStatus,
  getPairChecklist,
  type DesktopOs,
  type MobileOs,
  type OnTheGoMode,
  type StorageLike,
} from '../src/hooks/useOnTheGoSetup.ts';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & {
  dump: () => Record<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

describe('useOnTheGoSetup state, persistence, and device-pair instructions', () => {
  it('auto-detects desktop and mobile OS platforms accurately', () => {
    assert.deepEqual(
      detectDevicePair({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36' }),
      { desktopOs: 'linux', mobileOs: 'android', detectedPlatform: 'desktop' }
    );
    assert.deepEqual(
      detectDevicePair({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }),
      { desktopOs: 'windows', mobileOs: 'android', detectedPlatform: 'desktop' }
    );
    assert.deepEqual(
      detectDevicePair({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)' }),
      { desktopOs: 'macos', mobileOs: 'ios', detectedPlatform: 'desktop' }
    );
    assert.deepEqual(
      detectDevicePair({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)' }),
      { desktopOs: 'macos', mobileOs: 'ios', detectedPlatform: 'mobile' }
    );
    assert.deepEqual(
      detectDevicePair({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' }),
      { desktopOs: 'windows', mobileOs: 'android', detectedPlatform: 'mobile' }
    );
  });

  it('persists wizard state to localStorage and auto-advances confirmed returning users to Step 2', () => {
    const storage = createMemoryStorage();
    const initial = createDefaultWizardState(
      { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' },
      'usb'
    );
    assert.equal(initial.step, 1);
    assert.equal(initial.hasConfirmedPair, false);

    const confirmed = {
      ...initial,
      desktopOs: 'linux' as const,
      mobileOs: 'android' as const,
      mode: 'usb' as const,
      step: 2 as const,
      hasConfirmedPair: true,
      checkedSteps: {
        'linux:android:usb:1': true,
        'linux:android:usb:2': true,
      },
    };
    assert.equal(saveOnTheGoWizardState(confirmed, storage), true);

    // Reload without initialMode: resumes exact saved pair, mode, step 2, and checked steps
    const reloaded = loadOnTheGoWizardState(storage, {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)',
    });
    assert.equal(reloaded.desktopOs, 'linux');
    assert.equal(reloaded.mobileOs, 'android');
    assert.equal(reloaded.mode, 'usb');
    assert.equal(reloaded.step, 2);
    assert.equal(reloaded.hasConfirmedPair, true);
    assert.deepEqual(reloaded.checkedSteps, {
      'linux:android:usb:1': true,
      'linux:android:usb:2': true,
    });
  });

  it('pre-selects initialTab mode without erasing previously checked steps', () => {
    const storage = createMemoryStorage();
    saveOnTheGoWizardState(
      {
        desktopOs: 'windows',
        mobileOs: 'ios',
        mode: 'install',
        step: 2,
        hasConfirmedPair: true,
        checkedSteps: {
          'windows:ios:install:1': true,
          'windows:ios:install:2': true,
        },
      },
      storage
    );

    const openedHotspot = loadOnTheGoWizardState(storage, undefined, 'hotspot');
    assert.equal(openedHotspot.mode, 'hotspot');
    assert.equal(openedHotspot.step, 2);
    assert.equal(openedHotspot.desktopOs, 'windows');
    assert.equal(openedHotspot.mobileOs, 'ios');
    assert.equal(openedHotspot.checkedSteps['windows:ios:install:1'], true);
    assert.equal(openedHotspot.checkedSteps['windows:ios:install:2'], true);

    const switchedUsb = applyInitialMode(openedHotspot, 'usb');
    assert.equal(switchedUsb.mode, 'usb');
    assert.equal(switchedUsb.checkedSteps['windows:ios:install:1'], true);
  });

  it('falls back gracefully to in-memory state when localStorage is unavailable or throws', () => {
    const throwingStorage: StorageLike = {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    };

    const loaded = loadOnTheGoWizardState(
      throwingStorage,
      { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      'hotspot'
    );
    assert.equal(loaded.desktopOs, 'windows');
    assert.equal(loaded.mode, 'hotspot');
    assert.equal(loaded.step, 1);

    assert.equal(saveOnTheGoWizardState(loaded, throwingStorage), false);
    assert.equal(saveOnTheGoWizardState(loaded, null), false);

    // Corrupted JSON payload in storage
    const corrupted = createMemoryStorage({ [ON_THE_GO_STORAGE_KEY]: '{not valid json' });
    const recovered = loadOnTheGoWizardState(corrupted, {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
    });
    assert.equal(recovered.desktopOs, 'linux');
    assert.equal(recovered.step, 1);
  });

  it('resets progress only for the active device pair and mode without resetting device selections', () => {
    const state = {
      desktopOs: 'windows' as const,
      mobileOs: 'ios' as const,
      mode: 'install' as const,
      step: 2 as const,
      hasConfirmedPair: true,
      checkedSteps: {
        'windows:ios:install:1': true,
        'windows:ios:install:2': true,
        'windows:ios:hotspot:1': true,
        'linux:android:usb:1': true,
      },
    };

    const reset = resetProgressForCurrentPair(state);
    assert.equal(reset.desktopOs, 'windows');
    assert.equal(reset.mobileOs, 'ios');
    assert.equal(reset.mode, 'install');
    assert.equal(reset.hasConfirmedPair, true);
    assert.equal(reset.checkedSteps['windows:ios:install:1'], undefined);
    assert.equal(reset.checkedSteps['windows:ios:install:2'], undefined);
    assert.equal(reset.checkedSteps['windows:ios:hotspot:1'], true);
    assert.equal(reset.checkedSteps['linux:android:usb:1'], true);
  });

  it('resolves verified PWA status accurately from deferredPrompt, installed state, and mobile OS', () => {
    assert.equal(
      resolvePwaInstallStatus({ deferredPrompt: null, isInstalled: true, mobileOs: 'android' }),
      'installed'
    );
    assert.equal(
      resolvePwaInstallStatus({ deferredPrompt: {}, isInstalled: true, mobileOs: 'ios' }),
      'installed'
    );
    assert.equal(
      resolvePwaInstallStatus({ deferredPrompt: {}, isInstalled: false, mobileOs: 'android' }),
      'installable'
    );
    assert.equal(
      resolvePwaInstallStatus({ deferredPrompt: null, isInstalled: false, mobileOs: 'ios' }),
      'manual-ios'
    );
    assert.equal(
      resolvePwaInstallStatus({ deferredPrompt: null, isInstalled: false, mobileOs: 'android' }),
      'manual-android'
    );
  });

  it('provides complete, contradiction-free checklists for all 18 desktop x mobile x mode combinations', async () => {
    await loadLocaleCatalog('en');
    const desktops: DesktopOs[] = DESKTOP_OS_OPTIONS.map((o) => o.id);
    const mobiles: MobileOs[] = MOBILE_OS_OPTIONS.map((o) => o.id);
    const modes: OnTheGoMode[] = MODE_OPTIONS.map((o) => o.id);

    assert.equal(desktops.length * mobiles.length * modes.length, 18);

    for (const desktopOs of desktops) {
      for (const mobileOs of mobiles) {
        for (const mode of modes) {
          const checklist = getPairChecklist(desktopOs, mobileOs, mode);
          assert.equal(checklist.steps.length, 4, `${desktopOs}/${mobileOs}/${mode} should have 4 steps`);
          assert.equal(checklist.binary.releaseUrl, RELEASES_LATEST_URL);

          const combinedText = checklist.steps
            .map((s) => translate('en', s.textKey, s.textParams))
            .join(' ')
            .toLowerCase();

          // No macOS contradictions on Windows/Linux
          if (desktopOs !== 'macos') {
            assert.equal(
              combinedText.includes('macos') || combinedText.includes('airbridge.app'),
              false,
              `Unexpected macOS reference in ${desktopOs}/${mobileOs}/${mode}: ${combinedText}`
            );
          }
          // No Windows contradictions on macOS/Linux
          if (desktopOs !== 'windows') {
            assert.equal(
              combinedText.includes('smartscreen') || combinedText.includes('windows'),
              false,
              `Unexpected Windows reference in ${desktopOs}/${mobileOs}/${mode}: ${combinedText}`
            );
          }
          // No Linux contradictions on macOS/Windows
          if (desktopOs !== 'linux') {
            assert.equal(
              combinedText.includes('chmod') || combinedText.includes('linux'),
              false,
              `Unexpected Linux reference in ${desktopOs}/${mobileOs}/${mode}: ${combinedText}`
            );
          }
          // No Android contradictions on iOS
          if (mobileOs === 'ios') {
            assert.equal(
              combinedText.includes('android') || combinedText.includes('samsung internet'),
              false,
              `Unexpected Android reference in ${desktopOs}/${mobileOs}/${mode}: ${combinedText}`
            );
            assert.ok(
              combinedText.includes('iphone') || combinedText.includes('safari'),
              `Missing iPhone/Safari guidance in ${desktopOs}/${mobileOs}/${mode}`
            );
          }
          // No iOS contradictions on Android
          if (mobileOs === 'android') {
            assert.equal(
              combinedText.includes('iphone') || combinedText.includes('safari'),
              false,
              `Unexpected iOS reference in ${desktopOs}/${mobileOs}/${mode}: ${combinedText}`
            );
            assert.ok(
              combinedText.includes('android'),
              `Missing Android guidance in ${desktopOs}/${mobileOs}/${mode}`
            );
          }
        }
      }
    }
  });

  it('derives all five platform targets from downloads/platforms.json and supports arch options for macOS and Linux', () => {
    assert.deepEqual(
      getArchOptionsForOs('macos').map((o) => o.id),
      ['arm64', 'x64']
    );
    assert.deepEqual(
      getArchOptionsForOs('linux').map((o) => o.id),
      ['x64', 'arm64']
    );
    assert.deepEqual(
      getArchOptionsForOs('windows').map((o) => o.id),
      ['x64']
    );

    assert.equal(DESKTOP_BINARY_INFO.macos.archiveName, 'AirBridge-v1.1.0-macos-arm64.tar.xz');
    assert.equal(getDesktopBinaryInfo('macos', 'x64').archiveName, 'AirBridge-v1.1.0-macos-x64.tar.xz');
    assert.equal(getDesktopBinaryInfo('macos', 'x64').sizeLabel, '~21 MB');
    assert.equal(getDesktopBinaryInfo('linux', 'arm64').archiveName, 'AirBridge-v1.1.0-linux-arm64.tar.xz');
    assert.equal(getDesktopBinaryInfo('linux', 'arm64').binaryName, 'AirBridge-linux-arm64');
    assert.equal(getDesktopBinaryInfo('linux', 'arm64').sizeLabel, '~22 MB');
    assert.equal(getDesktopBinaryInfo('windows', 'arm64').arch, 'x64');
  });

  it('detects CPU architecture with confidence and falls back to unknown when hidden by browser', async () => {
    assert.deepEqual(
      detectDesktopArch('linux', { userAgent: 'Mozilla/5.0 (X11; Linux aarch64)' }),
      { arch: 'arm64', confidence: 'detected' }
    );
    assert.deepEqual(
      detectDesktopArch('linux', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }),
      { arch: 'x64', confidence: 'detected' }
    );
    assert.deepEqual(
      detectDesktopArch('linux', { userAgent: 'Mozilla/5.0 (X11; Linux; rv:128.0) Gecko/20100101 Firefox/128.0' }),
      { arch: 'x64', confidence: 'unknown' }
    );
    assert.deepEqual(
      detectDesktopArch('macos', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)' }),
      { arch: 'arm64', confidence: 'unknown' }
    );
    assert.deepEqual(
      await detectDesktopArchHighEntropy('macos', {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)',
        userAgentData: {
          getHighEntropyValues: async () => ({ architecture: 'x86' }),
        },
      }),
      { arch: 'x64', confidence: 'detected' }
    );
    assert.deepEqual(
      await detectDesktopArchHighEntropy('linux', {
        userAgent: 'Mozilla/5.0 (X11; Linux)',
        userAgentData: {
          getHighEntropyValues: async () => ({ architecture: 'arm' }),
        },
      }),
      { arch: 'arm64', confidence: 'detected' }
    );
  });

  it('persists desktopArch in localStorage and migrates legacy stored state missing desktopArch safely', () => {
    const legacyStorage = createMemoryStorage({
      [ON_THE_GO_STORAGE_KEY]: JSON.stringify({
        desktopOs: 'macos',
        mobileOs: 'ios',
        mode: 'install',
        step: 2,
        hasConfirmedPair: true,
        checkedSteps: {},
      }),
    });

    const migrated = loadOnTheGoWizardState(legacyStorage, {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
    });
    assert.equal(migrated.desktopOs, 'macos');
    assert.equal(migrated.desktopArch, 'arm64');

    const storage = createMemoryStorage();
    saveOnTheGoWizardState(
      {
        desktopOs: 'linux',
        desktopArch: 'arm64',
        mobileOs: 'android',
        mode: 'install',
        step: 2,
        hasConfirmedPair: true,
        checkedSteps: {},
      },
      storage
    );
    const reloaded = loadOnTheGoWizardState(storage, {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
    });
    assert.equal(reloaded.desktopOs, 'linux');
    assert.equal(reloaded.desktopArch, 'arm64');
  });

  it('injects resolved linux-arm64 and macos-x64 archive names into Step 2 install instructions', async () => {
    await loadLocaleCatalog('en');

    const linuxArm = getPairChecklist('linux', 'android', 'install', 'arm64');
    assert.equal(linuxArm.desktopArch, 'arm64');
    assert.equal(linuxArm.binary.archiveName, 'AirBridge-v1.1.0-linux-arm64.tar.xz');
    const linuxStep1 = translate('en', linuxArm.steps[0].textKey, linuxArm.steps[0].textParams);
    const linuxStep2 = translate('en', linuxArm.steps[1].textKey, linuxArm.steps[1].textParams);
    assert.ok(linuxStep1.includes('AirBridge-v1.1.0-linux-arm64.tar.xz'), linuxStep1);
    assert.ok(linuxStep2.includes('AirBridge-linux-arm64'), linuxStep2);

    const macIntel = getPairChecklist('macos', 'ios', 'install', 'x64');
    assert.equal(macIntel.desktopArch, 'x64');
    assert.equal(macIntel.binary.archiveName, 'AirBridge-v1.1.0-macos-x64.tar.xz');
    const macStep1 = translate('en', macIntel.steps[0].textKey, macIntel.steps[0].textParams);
    assert.ok(macStep1.includes('AirBridge-v1.1.0-macos-x64.tar.xz'), macStep1);
  });
});
