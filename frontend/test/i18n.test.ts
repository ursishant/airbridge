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
} from '../src/i18n/locale.ts';
import type { SupportedLocale, TranslationCatalog, TranslationKey } from '../src/i18n/types.ts';
import type { UseTabListOptions } from '../src/hooks/useTabList.ts';
import { formatExternalOpenLinkLabel } from '../src/utils/urlLinks.ts';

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

    const modalSrc = fs.readFileSync(
      path.join(componentsDir, 'OfficeSecuritySettingsModal.tsx'),
      'utf8'
    );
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

    const headerSrc = fs.readFileSync(path.join(componentsDir, 'Header.tsx'), 'utf8');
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

  // Documented allowlist for brand names, technical protocol/unit/CLI/shortcut tokens,
  // and default filename fallbacks that are intentionally untranslated.
  // Punctuation-only and numeric-only tokens are automatically ignored by /[A-Za-z]{2,}/.
  const ALLOWED_STATIC_UI_LITERALS = new Set([
    'AirBridge',
    'HTTP',
    'HTTPS',
    'MB/s',
    'airbridge restart',
    '⌘ / Ctrl + Enter',
    'clipboard-image.png',
  ]);

  const AUDITED_I18N_COMPONENTS = [
    'OfficeSecuritySettingsModal.tsx',
    'ActiveLinksDrawer.tsx',
    'PeerChat.tsx',
    'ShareLinkModal.tsx',
    'ShareDownloadPage.tsx',
    'UniversalClipboard.tsx',
  ] as const;

  const findUnlocalizedUiCopy = (src: string, fileLabel: string): string[] => {
    const violations: string[] = [];
    const lineAt = (idx: number): number => src.slice(0, idx).split('\n').length;

    const extractBalanced = (openIdx: number, openCh: string, closeCh: string): number => {
      let depth = 0;
      let quote: string | null = null;
      for (let i = openIdx; i < src.length; i++) {
        const ch = src[i];
        if (quote) {
          if (ch === '\\') {
            i++;
            continue;
          }
          if (quote === '`' && ch === '$' && src[i + 1] === '{') {
            const end = extractBalanced(i + 1, '{', '}');
            if (end === -1) return -1;
            i = end;
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === '/' && src[i + 1] === '/') {
          while (i < src.length && src[i] !== '\n') i++;
          continue;
        }
        if (ch === '/' && src[i + 1] === '*') {
          i += 2;
          while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch;
        } else if (ch === openCh) {
          depth++;
        } else if (ch === closeCh) {
          depth--;
          if (depth === 0) return i;
        }
      }
      return -1;
    };

    const stripTemplateExprs = (tpl: string): string => {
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

    const isAllowedLiteral = (raw: string): boolean => {
      const normalized = raw.replace(/\s+/g, ' ').trim();
      return !/[A-Za-z]{2,}/.test(normalized) || ALLOWED_STATIC_UI_LITERALS.has(normalized);
    };

    const findHardcodedLiteralsInExpr = (
      expr: string,
      baseOffset: number
    ): Array<{ offset: number; text: string }> => {
      const found: Array<{ offset: number; text: string }> = [];
      for (let i = 0; i < expr.length; i++) {
        const ch = expr[i];
        if (ch === '/' && expr[i + 1] === '/') {
          while (i < expr.length && expr[i] !== '\n') i++;
          continue;
        }
        if (ch === '/' && expr[i + 1] === '*') {
          i += 2;
          while (i < expr.length && !(expr[i] === '*' && expr[i + 1] === '/')) i++;
          i++;
          continue;
        }
        // Skip t(...) and toLocaleTimeString(...) / toLocaleDateString(...) calls
        const rest = expr.slice(i);
        const skipCallMatch =
          (i === 0 || !/[A-Za-z0-9_$]/.test(expr[i - 1]))
            ? rest.match(/^(?:t|tRef\.current|toLocaleTimeString|toLocaleDateString)\s*\(/)
            : null;
        if (skipCallMatch) {
          const parenIdx = i + skipCallMatch[0].length - 1;
          let depth = 0;
          let quote: string | null = null;
          let j = parenIdx;
          for (; j < expr.length; j++) {
            const c = expr[j];
            if (quote) {
              if (c === '\\') {
                j++;
                continue;
              }
              if (c === quote) quote = null;
              continue;
            }
            if (c === '"' || c === "'" || c === '`') quote = c;
            else if (c === '(') depth++;
            else if (c === ')') {
              depth--;
              if (depth === 0) break;
            }
          }
          i = j;
          continue;
        }

        if (ch === '`') {
          const before = expr.slice(Math.max(0, i - 25), i);
          const isComparison = /[!=]==?\s*$/.test(before);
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
          const body = expr.slice(i + 1, j);
          const staticText = stripTemplateExprs(body);
          if (!isComparison && !isAllowedLiteral(staticText)) {
            found.push({ offset: baseOffset + i, text: `\`${body}\`` });
          }
          i = j;
        } else if (ch === '"' || ch === "'") {
          const before = expr.slice(Math.max(0, i - 30), i);
          const isComparison = /[!=]==?\s*$/.test(before);
          const isMethodCheck = /\.(includes|startsWith|endsWith|split|join|replace)\(\s*$/.test(before);
          const isDomQuery = /(?:getElementById|querySelector)\(\s*$/.test(before);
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
          const after = expr.slice(j + 1, j + 10);
          const isObjectKey = /[{,]\s*$/.test(before) && /^\s*:/.test(after);
          if (
            !isComparison &&
            !isMethodCheck &&
            !isDomQuery &&
            !isObjectKey &&
            !isAllowedLiteral(literal)
          ) {
            found.push({ offset: baseOffset + i, text: `${ch}${literal}${ch}` });
          }
          i = j;
        }
      }
      return found;
    };

    // 1. Scan showToast(firstArg, ...) calls
    const toastRe = /\bshowToast\s*\(/g;
    let match: RegExpExecArray | null;
    while ((match = toastRe.exec(src)) !== null) {
      const openParen = match.index + match[0].length - 1;
      const closeParen = extractBalanced(openParen, '(', ')');
      if (closeParen === -1) continue;
      let depth = 0;
      let quote: string | null = null;
      let firstArgEnd = closeParen;
      for (let i = openParen + 1; i < closeParen; i++) {
        const ch = src[i];
        if (quote) {
          if (ch === '\\') {
            i++;
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') quote = ch;
        else if (ch === '(' || ch === '{' || ch === '[') depth++;
        else if (ch === ')' || ch === '}' || ch === ']') depth--;
        else if (ch === ',' && depth === 0) {
          firstArgEnd = i;
          break;
        }
      }
      const arg0 = src.slice(openParen + 1, firstArgEnd);
      for (const lit of findHardcodedLiteralsInExpr(arg0, openParen + 1)) {
        violations.push(`${fileLabel}:${lineAt(lit.offset)} [showToast] -> ${lit.text}`);
      }
    }

    // 2. Scan visible JSX text nodes and JSX child expressions
    const jsxContainerTags = new Set([
      'div', 'span', 'p', 'button', 'a', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'label', 'li', 'ul', 'ol', 'option', 'strong', 'em', 'code', 'small',
      'dt', 'dd', 'th', 'td', 'summary', 'header', 'footer', 'main', 'section',
      'article', 'aside', 'nav', 'form', 'pre', 'b', 'i', 'u', 'mark', 'time',
      'LiveStatusRegion', 'ScrollableRegion', 'AccessibleModal', 'ExternalOpenLink',
    ]);
    const tagStartRe = /<([A-Za-z][A-Za-z0-9_.]*)\b(?=[\s>/])/g;
    while ((match = tagStartRe.exec(src)) !== null) {
      const tagName = match[1];
      if (!jsxContainerTags.has(tagName)) continue;
      const before = src.slice(Math.max(0, match.index - 20), match.index).trimEnd();
      if (/[A-Za-z0-9_\])]$/.test(before) && !/(?:return|case|else)$/.test(before)) {
        continue;
      }

      let i = match.index + match[0].length;
      let quote: string | null = null;
      let selfClosing = false;
      while (i < src.length) {
        const ch = src[i];
        if (quote) {
          if (ch === '\\') {
            i++;
            continue;
          }
          if (ch === quote) quote = null;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch;
          i++;
          continue;
        }
        if (ch === '{') {
          const end = extractBalanced(i, '{', '}');
          if (end === -1) break;
          i = end + 1;
          continue;
        }
        if (ch === '/' && src[i + 1] === '>') {
          selfClosing = true;
          i += 2;
          break;
        }
        if (ch === '>') {
          i++;
          break;
        }
        i++;
      }
      if (selfClosing || i >= src.length) continue;

      let childStart = i;
      while (i < src.length && src[i] !== '<') {
        if (src[i] === '{') {
          const textChunk = src.slice(childStart, i).trim();
          if (textChunk && !isAllowedLiteral(textChunk)) {
            violations.push(
              `${fileLabel}:${lineAt(childStart)} [jsx-text] -> ${JSON.stringify(textChunk.replace(/\s+/g, ' '))}`
            );
          }
          const exprEnd = extractBalanced(i, '{', '}');
          if (exprEnd === -1) break;
          const expr = src.slice(i + 1, exprEnd);
          if (!expr.includes('<') && !/^\s*\/\*/.test(expr)) {
            for (const lit of findHardcodedLiteralsInExpr(expr, i + 1)) {
              violations.push(`${fileLabel}:${lineAt(lit.offset)} [jsx-expr] -> ${lit.text}`);
            }
          }
          i = exprEnd + 1;
          childStart = i;
        } else {
          i++;
        }
      }
      const trailingText = src.slice(childStart, i).trim();
      if (trailingText && !isAllowedLiteral(trailingText)) {
        violations.push(
          `${fileLabel}:${lineAt(childStart)} [jsx-text] -> ${JSON.stringify(trailingText.replace(/\s+/g, ' '))}`
        );
      }
    }

    return violations;
  };

  it('prevents hardcoded English showToast calls and visible JSX copy in the six audited components', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const componentsDir = path.resolve(testDir, '../src/components');
    const violations: string[] = [];

    for (const fileName of AUDITED_I18N_COMPONENTS) {
      const fullPath = path.join(componentsDir, fileName);
      const source = fs.readFileSync(fullPath, 'utf8');
      violations.push(...findUnlocalizedUiCopy(source, `components/${fileName}`));
    }

    assert.deepEqual(
      violations,
      [],
      `Found unlocalized UI copy in audited components:\n${violations.join('\n')}`
    );
  });

  it('flags raw English showToast calls and JSX text literals in static i18n guard fixtures', () => {
    const failingFixture = [
      'function Fixture({ ok, t }: { ok: boolean; t: (k: string) => string }) {',
      "  showToast('Hardcoded toast error', 'error');",
      '  showToast(t("common.copied"));',
      '  return (',
      '    <div>',
      '      <p>Public Local Network Mode</p>',
      "      <span>{ok ? 'Single-Use Link Copied' : t('common.copy')}</span>",
      '      <span>AirBridge</span>',
      '      <span>HTTPS</span>',
      '      <span>42</span>',
      '    </div>',
      '  );',
      '}',
    ].join('\n');

    const violations = findUnlocalizedUiCopy(failingFixture, 'Fixture.tsx');
    assert.equal(violations.length, 3, `Expected 3 violations, got:\n${violations.join('\n')}`);
    assert.ok(violations.some((v) => v.includes('Fixture.tsx:2 [showToast]') && v.includes('Hardcoded toast error')));
    assert.ok(violations.some((v) => v.includes('Fixture.tsx:6 [jsx-text]') && v.includes('Public Local Network Mode')));
    assert.ok(violations.some((v) => v.includes('Fixture.tsx:7 [jsx-expr]') && v.includes('Single-Use Link Copied')));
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
      'onTheGo.tabsLabel',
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
});
