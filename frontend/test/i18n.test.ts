import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SUPPORTED_LOCALES,
  LOCALE_METADATA,
  getLocaleDirection,
  interpolate,
  isLocaleCatalogLoaded,
  loadLocaleCatalog,
  matchBrowserLocale,
  matchLocaleTag,
  normalizeLanguagePreference,
  resolveLocale,
  translate,
  formatNumber,
  selectPlural,
  formatDurationLocalized,
  translatePreflightError,
} from '../src/i18n/locale.ts';
import type { SupportedLocale, TranslationCatalog, TranslationKey } from '../src/i18n/types.ts';

describe('i18n core locale resolution & typed catalogs', () => {
  it('ships all 8 core locales with matching metadata', () => {
    assert.deepEqual(
      [...SUPPORTED_LOCALES],
      ['en', 'es', 'fr', 'de', 'zh-Hans', 'ja', 'hi', 'ar']
    );
    assert.equal(LOCALE_METADATA.length, SUPPORTED_LOCALES.length);
  });

  it('auto-detects supported locales from navigator.languages with BCP-47 base fallback', () => {
    assert.equal(matchBrowserLocale(['es-MX', 'en-US']), 'es');
    assert.equal(matchBrowserLocale(['fr-CA']), 'fr');
    assert.equal(matchBrowserLocale(['de-AT']), 'de');
    assert.equal(matchBrowserLocale(['zh-CN']), 'zh-Hans');
    assert.equal(matchBrowserLocale(['zh-SG']), 'zh-Hans');
    assert.equal(matchBrowserLocale(['zh-Hans-CN']), 'zh-Hans');
    assert.equal(matchBrowserLocale(['ja-JP']), 'ja');
    assert.equal(matchBrowserLocale(['hi-IN']), 'hi');
    assert.equal(matchBrowserLocale(['ar-SA']), 'ar');
    assert.equal(matchBrowserLocale(['pt-BR', 'it-IT']), 'en');
    assert.equal(matchBrowserLocale(['ko-KR', 'es-ES']), 'es');
    assert.equal(matchBrowserLocale([]), 'en');
    assert.equal(matchLocaleTag('zh_CN'), 'zh-Hans');
  });

  it('resolves explicit preference or falls back to browser languages when set to auto', () => {
    assert.equal(resolveLocale('auto', ['ja-JP']), 'ja');
    assert.equal(resolveLocale('fr', ['ja-JP']), 'fr');
    assert.equal(resolveLocale('ar', ['en-US']), 'ar');
    assert.equal(normalizeLanguagePreference('auto'), 'auto');
    assert.equal(normalizeLanguagePreference('zh-hans'), 'zh-Hans');
    assert.equal(normalizeLanguagePreference('invalid-xx'), 'auto');
  });

  it('returns rtl direction for Arabic and ltr for all other core locales', () => {
    assert.equal(getLocaleDirection('ar'), 'rtl');
    for (const locale of SUPPORTED_LOCALES) {
      if (locale !== 'ar') {
        assert.equal(getLocaleDirection(locale), 'ltr');
      }
    }
  });

  it('keeps English eager, falls back before load, and deduplicates concurrent locale loads', async () => {
    assert.equal(isLocaleCatalogLoaded('en'), true);
    assert.equal(translate('en', 'header.language'), 'Language');

    // Before 'hi' is loaded, synchronous translate falls back cleanly to English
    assert.equal(isLocaleCatalogLoaded('hi'), false);
    assert.equal(translate('hi', 'header.language'), 'Language');

    // Concurrent calls for the same locale share the same in-flight promise
    const first = loadLocaleCatalog('hi');
    const second = loadLocaleCatalog('hi');
    assert.strictEqual(first, second);

    const hiCatalog = await first;
    assert.equal(isLocaleCatalogLoaded('hi'), true);
    assert.equal(translate('hi', 'header.language'), hiCatalog['header.language']);
  });

  it('does not statically import non-English locale JSON files in catalogs.ts or locale.ts', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const i18nDir = path.resolve(testDir, '../src/i18n');

    const catalogsSrc = fs.readFileSync(path.join(i18nDir, 'catalogs.ts'), 'utf8');
    const localeSrc = fs.readFileSync(path.join(i18nDir, 'locale.ts'), 'utf8');
    const indexSrc = fs.readFileSync(path.join(i18nDir, 'index.ts'), 'utf8');

    const nonEnglishLocales = SUPPORTED_LOCALES.filter((l) => l !== 'en');
    for (const locale of nonEnglishLocales) {
      const staticImportPattern = new RegExp(
        `^\\s*import\\s+(?!type\\b)[^\\n]*['"]\\./locales/${locale}\\.json['"]`,
        'm'
      );
      assert.doesNotMatch(
        catalogsSrc,
        staticImportPattern,
        `catalogs.ts must not statically import ${locale}.json`
      );
      assert.doesNotMatch(
        localeSrc,
        staticImportPattern,
        `locale.ts must not statically import ${locale}.json`
      );
    }

    assert.doesNotMatch(
      indexSrc,
      /\bCATALOGS\b/,
      'i18n/index.ts must not re-export eager CATALOGS'
    );
  });

  it('ensures every locale catalog has all English keys, non-empty strings, and matching placeholders', async () => {
    const entries = await Promise.all(
      SUPPORTED_LOCALES.map(async (locale): Promise<[SupportedLocale, TranslationCatalog]> => [
        locale,
        await loadLocaleCatalog(locale),
      ])
    );
    const catalogs = Object.fromEntries(entries) as Record<SupportedLocale, TranslationCatalog>;
    const enKeys = Object.keys(catalogs.en) as TranslationKey[];
    assert.ok(enKeys.length > 100);

    const extractTokens = (str: string) =>
      [...str.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();

    for (const locale of SUPPORTED_LOCALES) {
      const catalog = catalogs[locale];
      const localeKeys = Object.keys(catalog);
      assert.equal(
        localeKeys.length,
        enKeys.length,
        `Locale ${locale} key count mismatch (${localeKeys.length} vs ${enKeys.length})`
      );

      for (const key of enKeys) {
        const val = catalog[key];
        assert.equal(typeof val, 'string', `${locale}.${key} must be a string`);
        assert.ok(val.trim().length > 0, `${locale}.${key} must be non-empty`);
        assert.deepEqual(
          extractTokens(val),
          extractTokens(catalogs.en[key]),
          `Placeholder mismatch for ${locale}.${key}`
        );
      }
    }
  });

  it('interpolates parameters and formats numbers, durations, and plurals via Intl', async () => {
    await Promise.all([
      loadLocaleCatalog('es'),
      loadLocaleCatalog('ar'),
      loadLocaleCatalog('ja'),
    ]);
    assert.equal(interpolate('Hello {name}, {count} files', { name: 'Ana', count: 3 }), 'Hello Ana, 3 files');
    assert.equal(translate('es', 'header.language'), 'Idioma');
    assert.equal(translate('ar', 'header.language'), 'اللغة');
    assert.equal(translate('ja', 'pairing.roomPin', { pin: '1234' }), 'ルーム PIN: 1234');
    assert.ok(formatNumber('en', 1234).includes('1,234'));
    assert.ok(formatDurationLocalized('en', 45).length > 0);
    assert.ok(formatDurationLocalized('es', 125).length > 0);
    assert.equal(selectPlural('en', 1, { one: '{count} file', other: '{count} files' }), '1 file');
    assert.equal(selectPlural('en', 3, { one: '{count} file', other: '{count} files' }), '3 files');
  });

  it('maps server preflight error codes to localized messages', async () => {
    const [esCatalog, arCatalog] = await Promise.all([
      loadLocaleCatalog('es'),
      loadLocaleCatalog('ar'),
      loadLocaleCatalog('ja'),
    ]);
    assert.equal(
      translatePreflightError('es', 'PREFLIGHT_RENAME_EMPTY'),
      esCatalog['preflight.error.PREFLIGHT_RENAME_EMPTY']
    );
    assert.equal(
      translatePreflightError('ar', 'PREFLIGHT_TRANSFER_DECLINED'),
      arCatalog['preflight.error.PREFLIGHT_TRANSFER_DECLINED']
    );
    assert.equal(
      translatePreflightError('ja', 'UNKNOWN_CODE', 'Custom fallback'),
      'Custom fallback'
    );
  });

  it('provides distinct semantic keys for previously miswired labels across all locales', async () => {
    for (const locale of SUPPORTED_LOCALES) {
      const catalog = await loadLocaleCatalog(locale);
      assert.notEqual(
        catalog['officeSecurity.noAuditEvents'],
        catalog['officeSecurity.noApprovedDevices'],
        `${locale}: audit log empty state must not reuse noApprovedDevices`
      );
      assert.notEqual(
        catalog['officeSecurity.saveFolderDesc'],
        catalog['incomingTransfer.destinationPlaceholder'],
        `${locale}: save folder helper must not reuse destinationPlaceholder`
      );
      assert.notEqual(
        catalog['transferTray.queued'],
        catalog['transferTray.active'],
        `${locale}: queued badge must not reuse active`
      );
    }
    assert.equal(translate('ar', 'hostSettings.title'), 'إعدادات المضيف');
    assert.equal(translate('de', 'hostSettings.title'), 'Host-Einstellungen');
    assert.equal(translate('ar', 'transferTray.queued'), 'في الانتظار');
    assert.equal(translate('de', 'transferTray.queued'), 'In Warteschlange');
  });

  it('uses fixed semantic keys and logical RTL classes in updated components', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const componentsDir = path.resolve(testDir, '../src/components');

    const modalSrc = fs.readFileSync(
      path.join(componentsDir, 'OfficeSecuritySettingsModal.tsx'),
      'utf8'
    );
    assert.ok(modalSrc.includes("t('officeSecurity.noAuditEvents')"));
    assert.ok(modalSrc.includes("t('officeSecurity.saveFolderDesc')"));
    assert.ok(modalSrc.includes('pe-8'));
    assert.ok(!modalSrc.includes('mb-4 pr-8'));
    assert.ok(modalSrc.includes('translate-x-5 rtl:-translate-x-5'));

    const traySrc = fs.readFileSync(path.join(componentsDir, 'TransferTray.tsx'), 'utf8');
    assert.ok(traySrc.includes("t('transferTray.queued')"));
    assert.ok(!traySrc.includes("case 'queued':\n      return {\n        label: t('transferTray.active')"));
    assert.ok(traySrc.includes('ps-8'));
    assert.ok(traySrc.includes('ps-5'));
    assert.ok(!traySrc.includes('pl-8'));
    assert.ok(!traySrc.includes('pl-5'));

    const headerSrc = fs.readFileSync(path.join(componentsDir, 'Header.tsx'), 'utf8');
    assert.ok(headerSrc.includes("t('header.desktopAlerts')"));
    assert.ok(headerSrc.includes("t('header.autoClearTray')"));
    assert.ok(!headerSrc.includes('border text-left transition-colors'));
  });
});
