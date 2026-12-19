import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import i18next, { type Resource, type ResourceKey } from 'i18next';
import {
  SUPPORTED_LOCALES,
  DEFAULT_LOCALE,
  isRtlLocale,
  getLocaleMeta,
  normalizeLocaleCode,
  detectSystemLocale,
  filterLocales,
} from '../src/i18n/locales.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOCALES_DIR = path.resolve(__dirname, '../src/locales');
const NAMESPACES = ['common', 'onboarding', 'transfers', 'share', 'errors'] as const;

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, full));
    } else {
      keys.push(full);
    }
  }
  return keys;
}

function stripPluralSuffix(key: string): string {
  return key.replace(/_(zero|one|two|few|many|other)$/, '');
}

test('locale manifest includes 10 locales with Arabic marked as RTL', () => {
  assert.equal(SUPPORTED_LOCALES.length, 10);
  assert.equal(isRtlLocale('ar'), true);
  assert.equal(getLocaleMeta('ar').dir, 'rtl');
  assert.equal(isRtlLocale('en'), false);
  assert.equal(getLocaleMeta('en').dir, 'ltr');
  assert.equal(getLocaleMeta('ja').dir, 'ltr');
});

test('normalizeLocaleCode and detectSystemLocale handle regional tags and fallbacks', () => {
  assert.equal(normalizeLocaleCode('es-MX'), 'es');
  assert.equal(normalizeLocaleCode('pt'), 'pt-BR');
  assert.equal(normalizeLocaleCode('pt-PT'), 'pt-BR');
  assert.equal(normalizeLocaleCode('zh-Hans-CN'), 'zh-CN');
  assert.equal(normalizeLocaleCode('ar-EG'), 'ar');
  assert.equal(normalizeLocaleCode('xx-YY'), null);

  assert.equal(detectSystemLocale(['fr-CA', 'en-US']), 'fr');
  assert.equal(detectSystemLocale(['xx-YY', 'pl-PL']), 'pl');
  assert.equal(detectSystemLocale(['xx-YY']), DEFAULT_LOCALE);
});

test('filterLocales matches native names, English names, and locale codes case-insensitively', () => {
  const arabicByNative = filterLocales('العربية');
  assert.equal(arabicByNative.length, 1);
  assert.equal(arabicByNative[0].code, 'ar');

  const arabicByEnglish = filterLocales('arabic');
  assert.equal(arabicByEnglish.length, 1);
  assert.equal(arabicByEnglish[0].code, 'ar');

  const japaneseByNative = filterLocales('日本語');
  assert.equal(japaneseByNative.length, 1);
  assert.equal(japaneseByNative[0].code, 'ja');

  const portugueseByCode = filterLocales('pt-br');
  assert.equal(portugueseByCode.length, 1);
  assert.equal(portugueseByCode[0].code, 'pt-BR');

  assert.equal(filterLocales('   ').length, SUPPORTED_LOCALES.length);
  assert.equal(filterLocales('klingon').length, 0);
});

test('all 10 locales x 5 namespaces parse cleanly and cover every English base key', () => {
  const englishBaseKeysByNs = new Map<string, Set<string>>();

  for (const ns of NAMESPACES) {
    const enPath = path.join(LOCALES_DIR, 'en', `${ns}.json`);
    const enData = JSON.parse(fs.readFileSync(enPath, 'utf8')) as Record<string, unknown>;
    const baseKeys = new Set(collectLeafKeys(enData).map(stripPluralSuffix));
    assert.ok(baseKeys.size > 0, `English namespace ${ns} must not be empty`);
    englishBaseKeysByNs.set(ns, baseKeys);
  }

  for (const locale of SUPPORTED_LOCALES) {
    for (const ns of NAMESPACES) {
      const filePath = path.join(LOCALES_DIR, locale.code, `${ns}.json`);
      assert.ok(fs.existsSync(filePath), `Missing locale file: ${locale.code}/${ns}.json`);
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      const localeBaseKeys = new Set(collectLeafKeys(parsed).map(stripPluralSuffix));
      const expectedKeys = englishBaseKeysByNs.get(ns)!;

      for (const expectedKey of expectedKeys) {
        assert.ok(
          localeBaseKeys.has(expectedKey),
          `Locale ${locale.code}/${ns}.json is missing key "${expectedKey}"`
        );
      }
    }
  }
});

test('i18next resolves plural forms accurately for en, ar, pl, and ja and falls back to en', async () => {
  const instance = i18next.createInstance();
  const resources: Resource = {};

  for (const code of ['en', 'ar', 'pl', 'ja']) {
    resources[code] = {
      common: JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, code, 'common.json'), 'utf8')) as ResourceKey,
      transfers: JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, code, 'transfers.json'), 'utf8')) as ResourceKey,
    };
  }

  await instance.init({
    lng: 'en',
    fallbackLng: 'en',
    ns: ['common', 'transfers'],
    defaultNS: 'common',
    resources,
    interpolation: { escapeValue: false },
  });

  // English
  assert.equal(instance.t('header.devicesOnline', { count: 1 }), '1 device online');
  assert.equal(instance.t('header.devicesOnline', { count: 3 }), '3 devices online');

  // Arabic 6-form plurals
  await instance.changeLanguage('ar');
  const arZero = instance.t('header.devicesOnline', { count: 0 });
  const arOne = instance.t('header.devicesOnline', { count: 1 });
  const arTwo = instance.t('header.devicesOnline', { count: 2 });
  const arFew = instance.t('header.devicesOnline', { count: 5 });
  assert.notEqual(arOne, arTwo);
  assert.notEqual(arTwo, arFew);
  assert.ok(arZero.length > 0);

  // Polish 4-form plurals
  await instance.changeLanguage('pl');
  const plOne = instance.t('transfers:vault.fileCount', { count: 1 });
  const plFew = instance.t('transfers:vault.fileCount', { count: 3 });
  const plMany = instance.t('transfers:vault.fileCount', { count: 5 });
  assert.notEqual(plOne, plFew);
  assert.notEqual(plFew, plMany);

  // Japanese (_other form)
  await instance.changeLanguage('ja');
  assert.ok(instance.t('transfers:vault.fileCount', { count: 4 }).includes('4'));

  // Missing locale falls back cleanly to English
  await instance.changeLanguage('es');
  assert.equal(instance.t('languageModal.title'), 'Select Language');
});
