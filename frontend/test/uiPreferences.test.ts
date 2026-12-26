import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_APPEARANCE_PREFS,
  getAppearancePreferencesSnapshot,
  type UiPreferences,
} from '../src/utils/uiPreferences.ts';

describe('DEFAULT_APPEARANCE_PREFS', () => {
  it('contains only the 14 visual appearance keys and excludes behavioral, language, and notification prefs', () => {
    const expectedKeys = [
      'accentColor',
      'layoutWidth',
      'themeMode',
      'surfaceStyle',
      'cornerRadius',
      'fontFamily',
      'fontScale',
      'reducedMotion',
      'showKeyboardHints',
      'compactHeader',
      'chatBubbleStyle',
      'chatDensity',
      'showChatTimestamps',
      'showSenderAvatars',
    ].sort();

    assert.deepEqual(Object.keys(DEFAULT_APPEARANCE_PREFS).sort(), expectedKeys);

    const excludedKeys = [
      'confettiEnabled',
      'soundEnabled',
      'compactStage',
      'autoClearCompletedTransfers',
      'defaultFileView',
      'sendWithCtrlEnter',
      'language',
      'desktopNotificationsEnabled',
    ];
    for (const key of excludedKeys) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(DEFAULT_APPEARANCE_PREFS, key),
        false,
        `DEFAULT_APPEARANCE_PREFS must not include ${key}`
      );
    }
  });

  it('snapshots all 14 visual appearance preferences for undo without touching behavioral keys', () => {
    const customPrefs: UiPreferences = {
      accentColor: 'rose',
      confettiEnabled: false,
      soundEnabled: false,
      compactStage: true,
      language: 'ja',
      desktopNotificationsEnabled: true,
      autoClearCompletedTransfers: true,
      themeMode: 'light',
      surfaceStyle: 'crisp',
      cornerRadius: 'rounded',
      fontFamily: 'mono',
      layoutWidth: 'wide',
      defaultFileView: 'grid',
      chatBubbleStyle: 'outlined',
      showSenderAvatars: false,
      showKeyboardHints: false,
      compactHeader: true,
      fontScale: 'large',
      chatDensity: 'compact',
      showChatTimestamps: false,
      reducedMotion: true,
      sendWithCtrlEnter: true,
    };

    const snapshot = getAppearancePreferencesSnapshot(customPrefs);
    assert.deepEqual(snapshot, {
      accentColor: 'rose',
      layoutWidth: 'wide',
      themeMode: 'light',
      surfaceStyle: 'crisp',
      cornerRadius: 'rounded',
      fontFamily: 'mono',
      fontScale: 'large',
      reducedMotion: true,
      showKeyboardHints: false,
      compactHeader: true,
      chatBubbleStyle: 'outlined',
      chatDensity: 'compact',
      showChatTimestamps: false,
      showSenderAvatars: false,
    });

    const resetPrefs: UiPreferences = { ...customPrefs, ...DEFAULT_APPEARANCE_PREFS };
    assert.equal(resetPrefs.confettiEnabled, false);
    assert.equal(resetPrefs.soundEnabled, false);
    assert.equal(resetPrefs.compactStage, true);
    assert.equal(resetPrefs.autoClearCompletedTransfers, true);
    assert.equal(resetPrefs.defaultFileView, 'grid');
    assert.equal(resetPrefs.sendWithCtrlEnter, true);
    assert.equal(resetPrefs.language, 'ja');
    assert.equal(resetPrefs.desktopNotificationsEnabled, true);
    assert.equal(resetPrefs.accentColor, 'blue');
    assert.equal(resetPrefs.chatDensity, 'comfortable');

    const restoredPrefs: UiPreferences = { ...resetPrefs, ...snapshot };
    assert.deepEqual(restoredPrefs, customPrefs);
  });

  it('uses fallbackThemeMode when uiPrefs.themeMode is undefined', () => {
    const prefsWithoutThemeMode: UiPreferences = {
      accentColor: 'teal',
      confettiEnabled: true,
      soundEnabled: true,
      compactStage: false,
      language: 'auto',
      desktopNotificationsEnabled: false,
      autoClearCompletedTransfers: false,
    };

    const snapshot = getAppearancePreferencesSnapshot(prefsWithoutThemeMode, 'light');
    assert.equal(snapshot.themeMode, 'light');
    assert.equal(snapshot.accentColor, 'teal');
    assert.equal(snapshot.chatBubbleStyle, 'soft');
    assert.equal(snapshot.showChatTimestamps, true);
    assert.equal(snapshot.showSenderAvatars, true);
  });
});
