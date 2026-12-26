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
  formatDurationLocalized,
  translatePreflightError,
  SECURITY_AUDIT_EVENT_KEY_MAP,
  translateSecurityAuditEventType,
  OFFICE_ERROR_KEY_MAP,
  OFFICE_STATUS_KEY_MAP,
  SHARE_ERROR_KEY_MAP,
  translateOfficeError,
  translateOfficeStatus,
  translateShareError,
  getFallbackLang,
  getDeferredEnglishLang,
} from '../src/i18n/locale.ts';
import type { SupportedLocale, TranslationCatalog, TranslationKey } from '../src/i18n/types.ts';
import type { UseTabListOptions } from '../src/hooks/useTabList.ts';
import { formatExternalOpenLinkLabel } from '../src/utils/urlLinks.ts';
import {
  formatShareRequestActionText,
  formatShareRequestAnnouncement,
} from '../src/utils/shareApprovalQueue.ts';
import { localizeClassificationLabel } from '../src/utils/fileClassification.ts';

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

  it('falls back safely when catalogs are not yet loaded and caches catalogs on loadLocaleCatalog', async () => {
    assert.equal(isLocaleCatalogLoaded('ja'), false);
    assert.equal(translate('ja', 'header.language'), 'header.language');

    const enCatalog = await loadLocaleCatalog('en');
    assert.equal(isLocaleCatalogLoaded('en'), true);
    assert.equal(translate('ja', 'header.language'), enCatalog['header.language']);

    const jaCatalog = await loadLocaleCatalog('ja');
    assert.equal(isLocaleCatalogLoaded('ja'), true);
    assert.equal(translate('ja', 'header.language'), jaCatalog['header.language']);
  });

  it('ensures every locale catalog has all English keys, non-empty strings, and matching placeholders', async () => {
    const loaded = Object.fromEntries(
      await Promise.all(
        SUPPORTED_LOCALES.map(async (locale) => [locale, await loadLocaleCatalog(locale)] as const)
      )
    ) as Record<SupportedLocale, TranslationCatalog>;

    const enKeys = Object.keys(loaded.en) as TranslationKey[];
    assert.ok(enKeys.length > 100);

    const extractTokens = (str: string) =>
      [...str.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();

    for (const locale of SUPPORTED_LOCALES) {
      const catalog = loaded[locale];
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
          extractTokens(loaded.en[key]),
          `Placeholder mismatch for ${locale}.${key}`
        );
      }
    }
  });

  it('interpolates parameters and formats durations via Intl', async () => {
    await Promise.all([
      loadLocaleCatalog('en'),
      loadLocaleCatalog('es'),
      loadLocaleCatalog('ar'),
      loadLocaleCatalog('ja'),
    ]);
    assert.equal(interpolate('Hello {name}, {count} files', { name: 'Ana', count: 3 }), 'Hello Ana, 3 files');
    assert.equal(translate('es', 'header.language'), 'Idioma');
    assert.equal(translate('ar', 'header.language'), 'اللغة');
    assert.equal(translate('ja', 'pairing.roomPin', { pin: '1234' }), 'ルーム PIN: 1234');
    assert.ok(formatDurationLocalized('en', 45).length > 0);
    assert.ok(formatDurationLocalized('es', 125).length > 0);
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

  it('maps all 22 server security audit event codes across all 8 locales and formats unknown codes cleanly', async () => {
    const expectedCodes = [
      'origin_rejected',
      'sec_fetch_blocked',
      'ws_rate_limited',
      'pin_failed',
      'ip_locked',
      'ticket_redeemed_pending',
      'ticket_redeemed',
      'ticket_rejected',
      'device_approved',
      'device_denied',
      'office_security_updated',
      'device_kicked',
      'share_link_rate_limited',
      'share_link_quota_exceeded',
      'share_link_capacity_reached',
      'share_link_created',
      'share_link_updated',
      'share_link_revoked',
      'symlink_blocked',
      'host_stage_denied',
      'network_settings_updated',
      'ws_device_reg_rate_limited',
    ] as const;

    assert.equal(Object.keys(SECURITY_AUDIT_EVENT_KEY_MAP).length, expectedCodes.length);
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    for (const code of expectedCodes) {
      assert.ok(code in SECURITY_AUDIT_EVENT_KEY_MAP, `Missing mapping for ${code}`);
      for (const locale of SUPPORTED_LOCALES) {
        const label = translateSecurityAuditEventType(locale, code);
        assert.ok(label.trim().length > 0, `Empty label for ${locale}.${code}`);
        assert.notEqual(label, code, `${locale}.${code} should not print raw snake_case code`);
      }
    }

    assert.equal(
      translateSecurityAuditEventType('en', 'custom_firewall_rule_triggered'),
      'Custom Firewall Rule Triggered'
    );
    assert.equal(translateSecurityAuditEventType('es', '  new_event_code  '), 'New Event Code');
    assert.equal(translateSecurityAuditEventType('ar', ''), 'Unknown Event');
    assert.equal(translateSecurityAuditEventType('ja', null), 'Unknown Event');
  });

  it('provides distinct semantic keys for previously miswired labels across all locales', async () => {
    for (const locale of SUPPORTED_LOCALES) {
      const catalog = await loadLocaleCatalog(locale);
      assert.ok(
        catalog['officeSecurity.noAuditEvents'].trim().length > 0,
        `${locale}: audit log empty state must be defined`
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

  it('keeps locale catalogs dynamically imported and preloads the active locale before mounting', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const catalogsSrc = fs.readFileSync(
      path.resolve(testDir, '../src/i18n/catalogs.ts'),
      'utf8'
    );
    assert.equal(
      /^\s*import\s+(?!type\b)[^;\n]*['"]\.\/locales\/[^'"]+\.json['"]/m.test(catalogsSrc),
      false,
      'catalogs.ts must not statically import any locales/*.json files'
    );
    for (const locale of SUPPORTED_LOCALES) {
      assert.ok(
        catalogsSrc.includes(`import('./locales/${locale}.json'`),
        `catalogs.ts must dynamically import ./locales/${locale}.json`
      );
    }

    const mainSrc = fs.readFileSync(path.resolve(testDir, '../src/main.tsx'), 'utf8');
    const preloadIdx = mainSrc.indexOf('loadLocaleCatalog(');
    const renderIdx = mainSrc.indexOf('createRoot(');
    assert.ok(preloadIdx !== -1, 'main.tsx must call loadLocaleCatalog() during bootstrap');
    assert.ok(renderIdx !== -1, 'main.tsx must call createRoot()');
    assert.ok(
      preloadIdx < renderIdx,
      'main.tsx must preload the active locale catalog before calling createRoot().render()'
    );
  });

  it('uses fixed semantic keys and logical RTL classes in updated components', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const componentsDir = path.resolve(testDir, '../src/components');

    const modalSrc = [
      'OfficeSecuritySettingsModal.tsx',
      'SecurityTabPanel.tsx',
      'NetworkTabPanel.tsx',
      'SystemAboutTabPanel.tsx',
    ]
      .map((file) => fs.readFileSync(path.join(componentsDir, file), 'utf8'))
      .join('\n');
    assert.ok(modalSrc.includes("t('officeSecurity.noAuditEvents')"));
    assert.ok(modalSrc.includes("t('officeSecurity.saveFolderDesc')"));
    assert.ok(modalSrc.includes('pe-8'));
    assert.ok(!modalSrc.includes('mb-4 pr-8'));
    assert.ok(modalSrc.includes('<AccessibleSwitch'));

    const switchSrc = fs.readFileSync(
      path.join(componentsDir, 'AccessibleSwitch.tsx'),
      'utf8'
    );
    assert.ok(switchSrc.includes('translate-x-5 rtl:-translate-x-5'));

    const traySrc = fs.readFileSync(path.join(componentsDir, 'TransferTray.tsx'), 'utf8');
    assert.ok(traySrc.includes("t('transferTray.queued')"));
    assert.ok(!traySrc.includes("case 'queued':\n      return {\n        label: t('transferTray.active')"));
    assert.ok(traySrc.includes('ps-8'));
    assert.ok(traySrc.includes('ps-5'));
    assert.ok(!traySrc.includes('pl-8'));
    assert.ok(!traySrc.includes('pl-5'));

    const headerSrc = ['Header.tsx', 'HeaderCustomizeTab.tsx']
      .map((file) => fs.readFileSync(path.join(componentsDir, file), 'utf8'))
      .join('\n');
    assert.ok(headerSrc.includes("t('header.desktopAlerts')"));
    assert.ok(headerSrc.includes("t('header.autoClearTray')"));
    assert.ok(!headerSrc.includes('border text-left transition-colors'));
    assert.ok(
      /lang=\{locale\}\s+dir=\{dir\}[\s\S]{0,800}t\('header\.languageRtlBadge'\)/.test(headerSrc),
      'Header.tsx RTL badge must restore active page lang={locale} and dir={dir}'
    );
  });

  it('prevents hardcoded English string literals in aria-label attributes across frontend/src', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const srcRoot = path.resolve(testDir, '../src');

    const collectSourceFiles = (dir: string): string[] => {
      const results: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          results.push(...collectSourceFiles(fullPath));
        } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
          results.push(fullPath);
        }
      }
      return results;
    };

    const stripTemplateExpressions = (tpl: string): string => {
      let out = '';
      for (let i = 0; i < tpl.length; i++) {
        if (tpl[i] === '$' && tpl[i + 1] === '{') {
          let depth = 1;
          i += 2;
          while (i < tpl.length && depth > 0) {
            if (tpl[i] === '{') depth++;
            else if (tpl[i] === '}') depth--;
            i++;
          }
          i--;
        } else {
          out += tpl[i];
        }
      }
      return out;
    };

    const extractBracedExpr = (src: string, openBraceIdx: number): string => {
      let depth = 0;
      let quote: string | null = null;
      for (let i = openBraceIdx; i < src.length; i++) {
        const ch = src[i];
        if (quote) {
          if (ch === '\\') {
            i++;
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            return src.slice(openBraceIdx + 1, i);
          }
        }
      }
      return '';
    };

    const hasHardcodedTextLiteral = (expr: string): boolean => {
      // Check template literals for hardcoded alphabetic text outside ${...}
      for (let i = 0; i < expr.length; i++) {
        const ch = expr[i];
        if (ch === '`') {
          let j = i + 1;
          let depth = 0;
          while (j < expr.length) {
            if (expr[j] === '\\') {
              j += 2;
              continue;
            }
            if (expr[j] === '$' && expr[j + 1] === '{') {
              depth++;
              j += 2;
              continue;
            }
            if (depth > 0) {
              if (expr[j] === '{') depth++;
              else if (expr[j] === '}') depth--;
              j++;
              continue;
            }
            if (expr[j] === '`') break;
            j++;
          }
          const tplBody = expr.slice(i + 1, j);
          const staticText = stripTemplateExpressions(tplBody);
          if (/[A-Za-z]{2,}/.test(staticText)) {
            return true;
          }
          i = j;
        } else if (ch === '"' || ch === "'") {
          // Allow string literals that are arguments to t(...) calls or equality comparison operands
          const before = expr.slice(Math.max(0, i - 10), i);
          const isTranslationKeyArg = /\bt\(\s*$/.test(before);
          const isComparisonOperand = /[!=]==?\s*$/.test(before);
          let j = i + 1;
          while (j < expr.length) {
            if (expr[j] === '\\') {
              j += 2;
              continue;
            }
            if (expr[j] === ch) break;
            j++;
          }
          const literal = expr.slice(i + 1, j);
          if (!isTranslationKeyArg && !isComparisonOperand && /[A-Za-z]{2,}/.test(literal)) {
            return true;
          }
          i = j;
        }
      }
      return false;
    };

    const violations: string[] = [];

    for (const filePath of collectSourceFiles(srcRoot)) {
      const content = fs.readFileSync(filePath, 'utf8');
      const relPath = path.relative(srcRoot, filePath);

      // 1. Direct JSX string attribute: aria-label="..." or aria-label='...'
      const directAttrRe = /\baria-label\s*=\s*(["'])([^"']*)\1/g;
      let match: RegExpExecArray | null;
      while ((match = directAttrRe.exec(content)) !== null) {
        const line = content.slice(0, match.index).split('\n').length;
        violations.push(`${relPath}:${line} -> aria-label=${match[1]}${match[2]}${match[1]}`);
      }

      // 2. JSX expression attribute: aria-label={...} containing raw English literals
      const exprAttrRe = /\baria-label\s*=\s*\{/g;
      while ((match = exprAttrRe.exec(content)) !== null) {
        const openBraceIdx = match.index + match[0].length - 1;
        const expr = extractBracedExpr(content, openBraceIdx);
        if (hasHardcodedTextLiteral(expr)) {
          const line = content.slice(0, match.index).split('\n').length;
          violations.push(`${relPath}:${line} -> aria-label={${expr.trim().replace(/\s+/g, ' ').slice(0, 80)}}`);
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Found hardcoded aria-label literals in frontend/src:\n${violations.join('\n')}`
    );
  });

  it('ensures ExternalOpenLink and ShareDownloadPage accessible names contain their visible labels across all 8 locales (WCAG SC 2.5.3)', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));
    for (const locale of SUPPORTED_LOCALES) {
      const visibleOpen = translate(locale, 'common.open');
      const hostAria = formatExternalOpenLinkLabel('https://example.com/docs', locale);
      const fallbackAria = formatExternalOpenLinkLabel('', locale);

      assert.ok(
        hostAria.includes(visibleOpen),
        `${locale}: ExternalOpenLink host aria-label "${hostAria}" must contain visible "${visibleOpen}"`
      );
      assert.ok(
        fallbackAria.includes(visibleOpen),
        `${locale}: ExternalOpenLink fallback aria-label "${fallbackAria}" must contain visible "${visibleOpen}"`
      );

      const visibleDownload = translate(locale, 'shareDownload.downloadNow');
      const downloadAria = translate(locale, 'shareDownload.downloadItemAria', { name: 'report.pdf' });

      assert.ok(
        downloadAria.includes(visibleDownload),
        `${locale}: ShareDownloadPage download aria-label "${downloadAria}" must contain visible "${visibleDownload}"`
      );

      const visibleUnlock = translate(locale, 'shareDownload.unlock');
      const unlockAria = translate(locale, 'shareDownload.unlockItemAria', { name: 'report.pdf' });

      assert.ok(
        unlockAria.includes(visibleUnlock),
        `${locale}: ShareDownloadPage unlock aria-label "${unlockAria}" must contain visible "${visibleUnlock}"`
      );
    }
  });

  it('ensures every key in en catalog is statically referenced in frontend/src or explicitly allowlisted', async () => {
    // Dynamic key prefixes resolved via template literals or lookup tables:
    // - accent.*: Header.tsx accent color selector (`accent.${key}`)
    // - preflight.error.*: locale.ts PREFLIGHT_ERROR_KEY_MAP and UNKNOWN fallback
    const DYNAMIC_KEY_PREFIXES = ['accent.', 'preflight.error.'] as const;

    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const srcDir = path.resolve(testDir, '../src');
    const localesDir = path.resolve(srcDir, 'i18n/locales');

    const collectSourceFiles = (dir: string, acc: string[] = []): string[] => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (fullPath === localesDir) continue;
          collectSourceFiles(fullPath, acc);
        } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
          acc.push(fullPath);
        }
      }
      return acc;
    };

    const sourceText = collectSourceFiles(srcDir)
      .map((filePath) => fs.readFileSync(filePath, 'utf8'))
      .join('\n');

    const enCatalog = await loadLocaleCatalog('en');
    const unreferencedKeys = (Object.keys(enCatalog) as TranslationKey[]).filter((key) => {
      if (DYNAMIC_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        return false;
      }
      return !(
        sourceText.includes(`'${key}'`) ||
        sourceText.includes(`"${key}"`) ||
        sourceText.includes(`\`${key}\``)
      );
    });

    assert.deepEqual(
      unreferencedKeys,
      [],
      `Found ${unreferencedKeys.length} unreferenced i18n key(s) in CATALOGS.en: ${unreferencedKeys.join(', ')}`
    );
  });

  it('enforces TranslationKey in useTabList and localizes shared hook, battery pill, live region, and tooltip copy across all 8 locales', async () => {
    const validTabListOptions: UseTabListOptions<'a' | 'b'> = {
      tabs: ['a', 'b'],
      activeTab: 'a',
      onChange: () => {},
      labelKey: 'fileTransfer.filterTabsAria',
    };
    assert.equal(validTabListOptions.labelKey, 'fileTransfer.filterTabsAria');

    const invalidTabListOptions: UseTabListOptions<'a' | 'b'> = {
      tabs: ['a', 'b'],
      activeTab: 'a',
      onChange: () => {},
      // @ts-expect-error raw string literals must be rejected by labelKey?: TranslationKey
      labelKey: 'Filter shared files',
    };
    assert.ok(invalidTabListOptions);

    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const requiredKeys: readonly TranslationKey[] = [
      'battery.charging',
      'fileTransfer.filterTabsAria',
      'fileTransfer.hostSaveFolderTitle',
      'fileTransfer.collisionPolicyTitle',
      'fileTransfer.autoSaveTitle',
      'fileTransfer.selectItem',
      'fileTransfer.deselectItem',
      'fileTransfer.activeShareLinkTitle',
      'fileTransfer.shareViaLinkTitle',
      'troubleshooter.hostOsAria',
      'troubleshooter.copyUrlTitle',
      'app.liveClipToggleTitle',
      'app.copyLatestClipboardTitle',
      'officeSecurity.approveAccessTitle',
    ];

    for (const locale of SUPPORTED_LOCALES) {
      for (const key of requiredKeys) {
        const value = translate(locale, key);
        assert.ok(value.trim().length > 0, `${locale}.${key} must be non-empty`);
        assert.notEqual(value, key, `${locale}.${key} must resolve to localized copy`);
      }

      assert.ok(
        translate(locale, 'fileTransfer.hostSaveFolderTitle', { folder: '~/Downloads' }).includes('~/Downloads'),
        `${locale}: hostSaveFolderTitle must interpolate {folder}`
      );
      assert.ok(
        translate(locale, 'app.copyLatestClipboardTitle', { from: 'Pixel' }).includes('Pixel'),
        `${locale}: copyLatestClipboardTitle must interpolate {from}`
      );
      assert.ok(
        translate(locale, 'troubleshooter.copyUrlTitle', { url: 'http://192.168.1.5:5050' }).includes(
          'http://192.168.1.5:5050'
        ),
        `${locale}: copyUrlTitle must interpolate {url}`
      );
    }

    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const useTabListSrc = fs.readFileSync(path.resolve(testDir, '../src/hooks/useTabList.ts'), 'utf8');
    assert.ok(useTabListSrc.includes('labelKey?: TranslationKey'));
    assert.ok(useTabListSrc.includes('useTranslation()'));
    assert.ok(useTabListSrc.includes('t(labelKey)'));

    const iconsSrc = fs.readFileSync(path.resolve(testDir, '../src/components/M3Icons.tsx'), 'utf8');
    assert.ok(iconsSrc.includes("t('battery.charging')"));
    assert.ok(!iconsSrc.includes('<span className="sr-only"> (charging)</span>'));
  });

  it('translates all office and share error/status codes across all 8 locales with fallback lang tagging', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const sampleParams = {
      waitSeconds: 42,
      maxLength: 64,
      currentCount: 20,
      maxParticipants: 20,
    };

    for (const locale of SUPPORTED_LOCALES) {
      for (const code of Object.keys(OFFICE_ERROR_KEY_MAP)) {
        const res = translateOfficeError(locale, code, sampleParams, 'Fallback English');
        assert.equal(res.isFallback, false, `${locale} office error ${code} must not be fallback`);
        assert.ok(res.text.trim().length > 0, `${locale} office error ${code} must be non-empty`);
        assert.notEqual(res.text, OFFICE_ERROR_KEY_MAP[code]);
      }

      for (const code of Object.keys(OFFICE_STATUS_KEY_MAP)) {
        const res = translateOfficeStatus(locale, code, 'Fallback English');
        assert.equal(res.isFallback, false, `${locale} office status ${code} must not be fallback`);
        assert.ok(res.text.trim().length > 0, `${locale} office status ${code} must be non-empty`);
        assert.notEqual(res.text, OFFICE_STATUS_KEY_MAP[code]);
      }

      for (const code of Object.keys(SHARE_ERROR_KEY_MAP)) {
        const res = translateShareError(locale, code, sampleParams, 'Fallback English');
        assert.equal(res.isFallback, false, `${locale} share error ${code} must not be fallback`);
        assert.ok(res.text.trim().length > 0, `${locale} share error ${code} must be non-empty`);
        assert.notEqual(res.text, SHARE_ERROR_KEY_MAP[code]);
      }

      // Interpolation verification
      assert.ok(
        translateOfficeError(locale, 'OFFICE_PIN_LOCKED', { waitSeconds: 42 }).text.includes('42'),
        `${locale}: OFFICE_PIN_LOCKED must interpolate waitSeconds`
      );
      assert.ok(
        translateOfficeError(locale, 'OFFICE_ROOM_FULL', { currentCount: 15, maxParticipants: 20 }).text.includes('15') &&
          translateOfficeError(locale, 'OFFICE_ROOM_FULL', { currentCount: 15, maxParticipants: 20 }).text.includes('20'),
        `${locale}: OFFICE_ROOM_FULL must interpolate currentCount and maxParticipants`
      );
      assert.ok(
        translateShareError(locale, 'SHARE_PIN_LOCKED', { waitSeconds: 30 }).text.includes('30'),
        `${locale}: SHARE_PIN_LOCKED must interpolate waitSeconds`
      );

      // Unknown errorCode with English fallback string
      const unknownFallback = translateOfficeError(locale, 'UNKNOWN_CODE', undefined, 'Raw server message');
      assert.equal(unknownFallback.text, 'Raw server message');
      assert.equal(unknownFallback.isFallback, true);
      assert.equal(
        getFallbackLang(locale, unknownFallback.isFallback),
        locale === 'en' ? undefined : 'en'
      );

      // Unknown errorCode without fallback string falls back to localized defaultKey
      const defaultLocalized = translateOfficeError(locale, 'UNKNOWN_CODE', undefined, '');
      assert.equal(defaultLocalized.isFallback, false);
      assert.equal(getFallbackLang(locale, defaultLocalized.isFallback), undefined);
      assert.ok(defaultLocalized.text.trim().length > 0);
    }

    // Verify LiveStatusRegion supports optional lang prop
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const liveRegionSrc = fs.readFileSync(
      path.resolve(testDir, '../src/components/LiveStatusRegion.tsx'),
      'utf8'
    );
    assert.ok(liveRegionSrc.includes('lang?: string'));
    assert.ok(liveRegionSrc.includes('lang={lang}'));
  });

  it('prevents hardcoded English literals in announcePolite, announceAssertive, and LazyBoundary label across frontend/src', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const srcRoot = path.resolve(testDir, '../src');

    const collectSourceFiles = (dir: string): string[] => {
      const results: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          results.push(...collectSourceFiles(fullPath));
        } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
          results.push(fullPath);
        }
      }
      return results;
    };

    const violations: string[] = [];

    for (const filePath of collectSourceFiles(srcRoot)) {
      const content = fs.readFileSync(filePath, 'utf8');
      const relPath = path.relative(srcRoot, filePath);

      // 1. Disallow raw string or template literals as the first argument to announcePolite / announceAssertive
      const announceRe = /\bannounce(?:Polite|Assertive)\s*\(\s*(['"`])/g;
      let match: RegExpExecArray | null;
      while ((match = announceRe.exec(content)) !== null) {
        const line = content.slice(0, match.index).split('\n').length;
        const snippet = content.slice(match.index, match.index + 80).replace(/\s+/g, ' ');
        violations.push(`${relPath}:${line} -> ${snippet}`);
      }

      // 2. Disallow raw string literal label="..." on <LazyBoundary>
      const lazyBoundaryLabelRe = /<LazyBoundary\b[^>]*\blabel\s*=\s*(["'])([^"']*)\1/g;
      while ((match = lazyBoundaryLabelRe.exec(content)) !== null) {
        const line = content.slice(0, match.index).split('\n').length;
        violations.push(`${relPath}:${line} -> <LazyBoundary label=${match[1]}${match[2]}${match[1]}>`);
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Found hardcoded English literals in announce calls or LazyBoundary labels:\n${violations.join('\n')}`
    );
  });

  it('enforces LazyBoundary labelKey, LiveAnnouncer lang propagation, and localized extracted copy across all 8 locales', async () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const srcRoot = path.resolve(testDir, '../src');

    // Verify LazyBoundary accepts typed labelKey and Header uses it
    const lazyBoundarySrc = fs.readFileSync(path.join(srcRoot, 'components/LazyBoundary.tsx'), 'utf8');
    assert.ok(lazyBoundarySrc.includes('labelKey: TranslationKey'));
    assert.ok(lazyBoundarySrc.includes('useTranslation()'));

    const headerSrc = fs.readFileSync(path.join(srcRoot, 'components/Header.tsx'), 'utf8');
    assert.ok(headerSrc.includes('labelKey="header.loadingPairingQr"'));

    // Verify LiveAnnouncer, useAnnouncer, and useStatusAnnouncement support optional lang
    const useAnnouncerSrc = fs.readFileSync(path.join(srcRoot, 'hooks/useAnnouncer.ts'), 'utf8');
    assert.ok(useAnnouncerSrc.includes('lang?: string'));

    const liveAnnouncerSrc = fs.readFileSync(path.join(srcRoot, 'components/LiveAnnouncer.tsx'), 'utf8');
    assert.ok(liveAnnouncerSrc.includes('lang={politeEntry.lang}'));
    assert.ok(liveAnnouncerSrc.includes('lang={assertiveEntry.lang}'));

    const useStatusAnnouncementSrc = fs.readFileSync(
      path.join(srcRoot, 'hooks/useStatusAnnouncement.ts'),
      'utf8'
    );
    assert.ok(useStatusAnnouncementSrc.includes('lang?: string'));

    // Verify RoomDashboardApp passes getFallbackLang for unmapped server fallbacks
    const roomDashboardSrc = fs.readFileSync(path.join(srcRoot, 'RoomDashboardApp.tsx'), 'utf8');
    assert.ok(roomDashboardSrc.includes('getFallbackLang('));

    // Regression guard: ensure previously hardcoded English strings do not reappear in the 9 target components
    const forbiddenSnippets: Array<[string, string]> = [
      ['RoomDashboardApp.tsx', 'Offline — Reconnecting'],
      ['RoomDashboardApp.tsx', 'Disconnected from AirBridge'],
      ['RoomDashboardApp.tsx', 'Unable to connect'],
      ['RoomDashboardApp.tsx', '(Code {code})'],
      ['FileTransfer.tsx', 'Failed to decrypt file.'],
      ['FileTransfer.tsx', 'HTTPS required on mobile'],
      ['FileTransfer.tsx', 'Loading folder browser'],
      ['FolderBrowser.tsx', 'No files match your search'],
      ['FolderBrowser.tsx', 'Clear Search'],
      ['Header.tsx', 'Loading pairing QR code...'],
      ['Header.tsx', 'Image copied to clipboard'],
      ['PeerChat.tsx', 'Hello from'],
      ['VaultItemActionBar.tsx', 'Decrypt & Save'],
      ['FilePreviewModal.tsx', 'Failed to load file preview.'],
      ['MediaPreviewSurface.tsx', 'Streaming over Wi-Fi'],
      ['ShareDownloadPage.tsx', 'Folder · '],
    ];
    for (const [relFile, snippet] of forbiddenSnippets) {
      const fullPath = relFile === 'RoomDashboardApp.tsx'
        ? path.join(srcRoot, relFile)
        : path.join(srcRoot, 'components', relFile);
      const src = fs.readFileSync(fullPath, 'utf8');
      assert.equal(
        src.includes(snippet),
        false,
        `${relFile} must not contain hardcoded English string "${snippet}"`
      );
    }

    // Verify extracted keys resolve across all 8 locales with proper interpolation
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const sampleKeys: readonly TranslationKey[] = [
      'header.loadingPairingQr',
      'header.clipboardImageLabel',
      'header.sendingFiles',
      'chat.starterHelloMessage',
      'vaultItem.decryptAndSave',
      'filePreview.streamingOverWifi',
      'shareDownload.previewLoadError',
      'shareDownload.folderItemsPrefix',
      'folderBrowser.noMatchingFilesTitle',
      'app.offlineBanner',
      'app.kickedTitle',
      'app.kickedDesc',
    ];

    for (const locale of SUPPORTED_LOCALES) {
      for (const key of sampleKeys) {
        const value = translate(locale, key);
        assert.ok(value.trim().length > 0, `${locale}.${key} must be non-empty`);
        assert.notEqual(value, key, `${locale}.${key} must resolve to localized copy`);
      }

      assert.ok(
        translate(locale, 'app.codeLabel', { code: 1006 }).includes('1006'),
        `${locale}: app.codeLabel must interpolate {code}`
      );
      assert.ok(
        translate(locale, 'folderBrowser.searchMatchesPlural', { count: 3, folder: 'Docs' }).includes('Docs'),
        `${locale}: folderBrowser.searchMatchesPlural must interpolate {folder}`
      );
      assert.ok(
        translate(locale, 'fileTransfer.pendingCount', { count: 2 }).includes('2'),
        `${locale}: fileTransfer.pendingCount must interpolate {count}`
      );
      assert.ok(
        translate(locale, 'fileTransfer.itemsCount', { count: 4 }).includes('4'),
        `${locale}: fileTransfer.itemsCount must interpolate {count}`
      );
    }
  });

  it('localizes all Tier 1 live regions and controls across all 8 locales and preserves H58 lang tagging', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const tier1Keys: TranslationKey[] = [
      'app.roomCapacityReached',
      'app.roomCapacityReachedFallback',
      'app.connectionRequestAnnouncement',
      'app.shareRequestDownloadAction',
      'app.shareRequestUploadAction',
      'app.shareRequestUploadWithSummaryAction',
      'app.shareRequestAnnouncement',
      'app.connectionRequestTitle',
      'app.connectionRequestVerifiedPin',
      'app.approve',
      'app.deny',
      'app.shareRequestTitle',
      'app.installBannerTitle',
      'app.installBannerSubtitle',
      'app.installAction',
      'folderBrowser.searchClearedSingle',
      'folderBrowser.searchClearedPlural',
      'folderBrowser.searchNoMatches',
      'folderBrowser.searchMatchesSingle',
      'folderBrowser.searchMatchesPlural',
      'fileTransfer.filterAll',
      'fileTransfer.filterFolders',
      'fileTransfer.filterMedia',
      'fileTransfer.filterDocs',
      'fileTransfer.deleteFolderTitle',
      'fileTransfer.deleteFileTitle',
      'fileTransfer.deleteFolderMessage',
      'fileTransfer.deleteFileMessage',
      'fileTransfer.deleteFolderConfirm',
      'fileTransfer.deleteFileConfirm',
      'fileTransfer.deleteBulkTitleSingle',
      'fileTransfer.deleteBulkTitlePlural',
      'fileTransfer.deleteBulkMessage',
      'fileTransfer.deleteBulkItemName',
      'fileTransfer.deleting',
      'fileTransfer.deleteBulkConfirm',
      'fileTransfer.unlockAndSaveTitle',
      'fileTransfer.changeHostSaveFolderTitle',
      'vaultItem.decryptAndSave',
      'vaultItem.decryptAndSaveTitle',
      'header.sendingFiles',
      'header.loadingPairingQr',
      'header.clipboardImageAlt',
      'header.clipboardImageLabel',
    ];

    const sampleParams = {
      currentCount: 10,
      maxParticipants: 10,
      detail: 'Retry',
      name: 'Alice iPhone',
      ip: '192.168.1.42',
      summary: '3 files',
      device: 'Guest Phone',
      action: 'requested to download report.pdf',
      count: 3,
      folder: 'ProjectDocs',
      query: 'budget',
      filename: 'clip.png',
    };

    const sampleShareEntry = {
      link: {
        id: 'link-1',
        token: 'tok',
        sharePath: '/s/tok',
        mode: 'send' as const,
        path: 'Q4-Report.pdf',
        items: [],
        isBundle: false,
        dropFolder: null,
        name: 'Q4-Report.pdf',
        isDirectory: false,
        size: 1024,
        fileCount: null,
        createdAt: 1000,
        expiresAt: 20000,
        expiresIn: '1h',
        requirePin: false,
        pin: null,
        singleUse: false,
        autoAccept: false,
        downloadCount: 0,
        uploadCount: 0,
        pendingRequests: [],
        revoked: false,
      },
      request: {
        id: 'req-1',
        deviceLabel: 'Guest Laptop',
        action: 'download' as const,
        itemIndex: null,
        summary: '',
        status: 'pending',
        createdAt: 1000,
        expiresAt: 60000,
      },
    };

    for (const locale of SUPPORTED_LOCALES) {
      // H58 helper: omit lang in English, emit lang="en" in all 7 non-English locales
      assert.equal(
        getDeferredEnglishLang(locale),
        locale === 'en' ? undefined : 'en',
        `getDeferredEnglishLang(${locale}) must ${locale === 'en' ? 'omit lang' : 'return "en"'}`
      );

      for (const key of tier1Keys) {
        const rendered = translate(locale, key, sampleParams);
        assert.ok(rendered.trim().length > 0, `${locale}.${key} must be non-empty`);
        assert.notEqual(rendered, key, `${locale}.${key} must resolve from catalog`);
        assert.ok(!/\{[a-zA-Z0-9_]+\}/.test(rendered), `${locale}.${key} has unresolved placeholder: ${rendered}`);
      }

      // Verify shareApprovalQueue localization integration
      const tForLocale = (key: TranslationKey, params?: Record<string, string | number>) =>
        translate(locale, key, params);
      const actionText = formatShareRequestActionText(sampleShareEntry, tForLocale);
      const announcement = formatShareRequestAnnouncement(sampleShareEntry, tForLocale);
      assert.ok(actionText.includes('Q4-Report.pdf'), `${locale}: share action must include link name`);
      assert.ok(announcement.includes('Guest Laptop'), `${locale}: share announcement must include device`);
      if (locale !== 'en') {
        assert.notEqual(
          translate(locale, 'fileTransfer.filterAll', { count: 4 }),
          translate('en', 'fileTransfer.filterAll', { count: 4 }),
          `${locale}: filterAll should be localized`
        );
        assert.notEqual(
          translate(locale, 'vaultItem.decryptAndSave'),
          translate('en', 'vaultItem.decryptAndSave'),
          `${locale}: decryptAndSave should be localized`
        );
      }
    }

    // Verify LiveAnnouncer, Header toast container, DeferredEnglishText, and core components
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const readSrc = (rel: string) => fs.readFileSync(path.resolve(testDir, rel), 'utf8');

    const liveAnnouncerSrc = readSrc('../src/components/LiveAnnouncer.tsx');
    assert.ok(liveAnnouncerSrc.includes('lang={politeEntry.lang}'));
    assert.ok(liveAnnouncerSrc.includes('lang={assertiveEntry.lang}'));

    const headerSrc = readSrc('../src/components/Header.tsx');
    assert.ok(headerSrc.includes('lang={toast.lang}'));
    assert.ok(headerSrc.includes("t('header.sendingFiles')"));
    assert.ok(headerSrc.includes('labelKey="header.loadingPairingQr"'));

    const deferredHelperSrc = readSrc('../src/components/DeferredEnglishText.tsx');
    assert.ok(deferredHelperSrc.includes('getDeferredEnglishLang(locale)'));
    assert.ok(deferredHelperSrc.includes('H58_DEFERRED_EN'));

    const roomSrc = readSrc('../src/RoomDashboardApp.tsx');
    assert.ok(roomSrc.includes("t('app.roomCapacityReached'"));
    assert.ok(roomSrc.includes("t('app.connectionRequestAnnouncement'"));
    assert.ok(roomSrc.includes('announce(toast.message, politeness, toast.lang)'));
    assert.ok(roomSrc.includes('DeferredEnglishText'));

    const folderSrc = readSrc('../src/components/FolderBrowser.tsx');
    assert.ok(folderSrc.includes("folderBrowser.searchClearedSingle"));
    assert.ok(folderSrc.includes("folderBrowser.searchNoMatches"));
    assert.ok(folderSrc.includes('localizeClassificationLabel'));

    const fileTransferSrc = readSrc('../src/components/FileTransfer.tsx');
    assert.ok(fileTransferSrc.includes("t('fileTransfer.filterAll'"));
    assert.ok(fileTransferSrc.includes("t('fileTransfer.deleteFolderTitle')"));
    assert.ok(fileTransferSrc.includes('localizeClassificationLabel'));

    for (const locale of SUPPORTED_LOCALES) {
      await loadLocaleCatalog(locale);
      const tLocale = (key: TranslationKey) => translate(locale, key);
      const folderLabel = localizeClassificationLabel('FOLDER', tLocale);
      const fileLabel = localizeClassificationLabel('FILE', tLocale);
      assert.ok(folderLabel.length > 0);
      assert.ok(fileLabel.length > 0);
      if (locale !== 'en') {
        assert.notEqual(folderLabel, 'FOLDER');
        assert.notEqual(fileLabel, 'FILE');
      }
      assert.equal(localizeClassificationLabel('PDF', tLocale), 'PDF');
      assert.equal(localizeClassificationLabel('PNG', tLocale), 'PNG');
    }

    const vaultActionSrc = readSrc('../src/components/VaultItemActionBar.tsx');
    assert.ok(vaultActionSrc.includes("t('vaultItem.decryptAndSave')"));
    assert.ok(vaultActionSrc.includes("t('vaultItem.decryptAndSaveTitle')"));

    assert.ok(readSrc('../src/components/PeerChat.tsx').includes("t('chat.starterHelloMessage'"));
    assert.ok(readSrc('../src/components/FilePreviewModal.tsx').includes('codeErrorLang'));
    assert.ok(readSrc('../src/components/MediaPreviewSurface.tsx').includes("t('filePreview.streamingOverWifi')"));
    assert.ok(readSrc('../src/components/ShareDownloadPage.tsx').includes("t('shareDownload.folderItemsPrefix'"));
  });
});
