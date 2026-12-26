import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_APPEARANCE_PREFS,
  PREFERENCE_KEYS,
  PREFERENCE_REGISTRY,
  filterPreferences,
  getDefaultsByDomain,
  getPreferenceKeysByDomain,
  getPreferenceKeysBySection,
  snapshotPreferencesByDomain,
  type PreferenceSection,
  type UiPreferenceKey,
  type UiPreferences,
} from '../src/utils/uiPreferences.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const enCatalog = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../src/i18n/locales/en.json'), 'utf8')
) as Record<string, string>;

const SECTION_LABELS: Record<PreferenceSection, string> = {
  top: enCatalog['header.tab.customize'],
  general: enCatalog['header.customTabGeneral'],
  style: enCatalog['header.customTabStyle'],
  chat: enCatalog['header.customTabChat'],
};

describe('PREFERENCE_REGISTRY and domain-scoped helpers', () => {
  it('registers every UiPreferences key with valid domain, section, labelKey, defaultValue, and keywords', () => {
    const expectedKeys: UiPreferenceKey[] = [
      'accentColor',
      'confettiEnabled',
      'soundEnabled',
      'compactStage',
      'language',
      'desktopNotificationsEnabled',
      'autoClearCompletedTransfers',
      'themeMode',
      'surfaceStyle',
      'cornerRadius',
      'fontFamily',
      'layoutWidth',
      'defaultFileView',
      'chatBubbleStyle',
      'showSenderAvatars',
      'showKeyboardHints',
      'compactHeader',
      'fontScale',
      'chatDensity',
      'showChatTimestamps',
      'reducedMotion',
      'sendWithCtrlEnter',
    ];

    assert.deepEqual(
      [...PREFERENCE_KEYS].sort(),
      [...expectedKeys].sort(),
      'PREFERENCE_KEYS must cover every UiPreferences key'
    );

    const validDomains = new Set(['appearance', 'behavior', 'locale', 'permissions']);
    const validSections = new Set(['top', 'general', 'style', 'chat']);

    for (const key of PREFERENCE_KEYS) {
      const entry = PREFERENCE_REGISTRY[key];
      assert.ok(validDomains.has(entry.domain), `Invalid domain for ${key}: ${entry.domain}`);
      assert.ok(validSections.has(entry.section), `Invalid section for ${key}: ${entry.section}`);
      assert.notEqual(entry.defaultValue, undefined, `Missing defaultValue for ${key}`);
      assert.ok(
        typeof enCatalog[entry.labelKey] === 'string' && enCatalog[entry.labelKey].length > 0,
        `labelKey "${entry.labelKey}" for ${key} must exist in en.json`
      );
      assert.ok(entry.keywords.trim().length > 0, `keywords for ${key} must be non-empty`);
    }
  });

  it('derives DEFAULT_APPEARANCE_PREFS strictly from appearance-domain entries', () => {
    const appearanceKeys = getPreferenceKeysByDomain('appearance');
    assert.deepEqual(
      Object.keys(DEFAULT_APPEARANCE_PREFS).sort(),
      [...appearanceKeys].sort(),
      'DEFAULT_APPEARANCE_PREFS must match domain === "appearance" keys'
    );

    const excludedKeys: UiPreferenceKey[] = [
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
        `DEFAULT_APPEARANCE_PREFS must not include non-appearance key "${key}"`
      );
      assert.notEqual(
        PREFERENCE_REGISTRY[key].domain,
        'appearance',
        `"${key}" must not be assigned to appearance domain`
      );
    }

    assert.deepEqual(DEFAULT_APPEARANCE_PREFS, getDefaultsByDomain('appearance'));
  });

  it('partitions all preferences cleanly across sections without duplicates', () => {
    const sections: PreferenceSection[] = ['top', 'general', 'style', 'chat'];
    const collected = sections.flatMap((section) => getPreferenceKeysBySection(section));

    assert.equal(collected.length, PREFERENCE_KEYS.length);
    assert.equal(new Set(collected).size, PREFERENCE_KEYS.length);
    assert.deepEqual(getPreferenceKeysBySection('top'), ['accentColor', 'language']);
  });

  it('snapshots only appearance-domain preferences and applies overrides for Undo recovery', () => {
    const customPrefs: UiPreferences = {
      accentColor: 'rose',
      confettiEnabled: false,
      soundEnabled: false,
      compactStage: true,
      language: 'ja',
      desktopNotificationsEnabled: true,
      autoClearCompletedTransfers: true,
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

    const snapshot = snapshotPreferencesByDomain(customPrefs, 'appearance', {
      themeMode: 'light',
    });

    assert.equal(snapshot.accentColor, 'rose');
    assert.equal(snapshot.themeMode, 'light');
    assert.equal(snapshot.surfaceStyle, 'crisp');
    assert.equal(snapshot.cornerRadius, 'rounded');
    assert.equal(snapshot.fontFamily, 'mono');
    assert.equal(snapshot.layoutWidth, 'wide');
    assert.equal(snapshot.chatBubbleStyle, 'outlined');
    assert.equal(snapshot.showSenderAvatars, false);
    assert.equal(snapshot.showKeyboardHints, false);
    assert.equal(snapshot.compactHeader, true);
    assert.equal(snapshot.fontScale, 'large');
    assert.equal(snapshot.chatDensity, 'compact');
    assert.equal(snapshot.showChatTimestamps, false);
    assert.equal(snapshot.reducedMotion, true);

    assert.equal('confettiEnabled' in snapshot, false);
    assert.equal('soundEnabled' in snapshot, false);
    assert.equal('compactStage' in snapshot, false);
    assert.equal('autoClearCompletedTransfers' in snapshot, false);
    assert.equal('defaultFileView' in snapshot, false);
    assert.equal('sendWithCtrlEnter' in snapshot, false);
    assert.equal('language' in snapshot, false);
    assert.equal('desktopNotificationsEnabled' in snapshot, false);

    // Resetting appearance and then restoring the snapshot preserves behavior/locale/permissions
    const afterReset: UiPreferences = { ...customPrefs, ...DEFAULT_APPEARANCE_PREFS };
    assert.equal(afterReset.accentColor, 'blue');
    assert.equal(afterReset.chatBubbleStyle, 'soft');
    assert.equal(afterReset.confettiEnabled, false);
    assert.equal(afterReset.soundEnabled, false);
    assert.equal(afterReset.compactStage, true);
    assert.equal(afterReset.autoClearCompletedTransfers, true);
    assert.equal(afterReset.defaultFileView, 'grid');
    assert.equal(afterReset.sendWithCtrlEnter, true);
    assert.equal(afterReset.language, 'ja');
    assert.equal(afterReset.desktopNotificationsEnabled, true);

    const afterUndo: UiPreferences = { ...afterReset, ...snapshot };
    assert.deepEqual(afterUndo, { ...customPrefs, themeMode: 'light' });
  });

  it('indexes top-pinned and tabbed controls in filterPreferences', () => {
    const resolveLabel = (labelKey: string) => enCatalog[labelKey] ?? labelKey;
    const resolveSection = (section: PreferenceSection) => SECTION_LABELS[section];

    assert.deepEqual(filterPreferences('', resolveLabel, resolveSection), []);
    assert.ok(filterPreferences('accent', resolveLabel, resolveSection).includes('accentColor'));
    assert.ok(filterPreferences('language', resolveLabel, resolveSection).includes('language'));
    assert.ok(filterPreferences('locale', resolveLabel, resolveSection).includes('language'));
    assert.ok(filterPreferences('timestamps', resolveLabel, resolveSection).includes('showChatTimestamps'));
    assert.ok(filterPreferences('send key', resolveLabel, resolveSection).includes('sendWithCtrlEnter'));
    assert.ok(filterPreferences('avatars', resolveLabel, resolveSection).includes('showSenderAvatars'));
    assert.ok(filterPreferences('chat', resolveLabel, resolveSection).includes('chatDensity'));
  });
});
