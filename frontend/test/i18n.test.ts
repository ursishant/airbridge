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

  it('prevents hardcoded English string literals in aria-label, title, useTabList label, and sr-only/status elements across frontend/src', () => {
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

    const findTagEnd = (src: string, startIdx: number): number => {
      let quote: string | null = null;
      let braceDepth = 0;
      for (let i = startIdx; i < src.length; i++) {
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
          braceDepth++;
        } else if (ch === '}') {
          if (braceDepth > 0) braceDepth--;
        } else if (ch === '>' && braceDepth === 0) {
          return i;
        }
      }
      return -1;
    };

    const scanSourceForA11yViolations = (content: string, relPath: string): string[] => {
      const fileViolations: string[] = [];

      // 1. Direct JSX string attributes: aria-label="..." and title="..."
      const directAriaRe = /\baria-label\s*=\s*(["'])([^"']*)\1/g;
      let match: RegExpExecArray | null;
      while ((match = directAriaRe.exec(content)) !== null) {
        const line = content.slice(0, match.index).split('\n').length;
        fileViolations.push(`${relPath}:${line} -> aria-label=${match[1]}${match[2]}${match[1]}`);
      }

      const directTitleRe = /(?:^|[\s<])title\s*=\s*(["'])([^"']*)\1/g;
      while ((match = directTitleRe.exec(content)) !== null) {
        if (/[A-Za-z]{2,}/.test(match[2])) {
          const line = content.slice(0, match.index).split('\n').length;
          fileViolations.push(`${relPath}:${line} -> title=${match[1]}${match[2]}${match[1]}`);
        }
      }

      // 2. JSX expression attributes: aria-label={...} and title={...} containing raw English literals
      const exprAriaRe = /\baria-label\s*=\s*\{/g;
      while ((match = exprAriaRe.exec(content)) !== null) {
        const openBraceIdx = match.index + match[0].length - 1;
        const expr = extractBracedExpr(content, openBraceIdx);
        if (hasHardcodedTextLiteral(expr)) {
          const line = content.slice(0, match.index).split('\n').length;
          fileViolations.push(`${relPath}:${line} -> aria-label={${expr.trim().replace(/\s+/g, ' ').slice(0, 80)}}`);
        }
      }

      const exprTitleRe = /(?:^|[\s<])title\s*=\s*\{/g;
      while ((match = exprTitleRe.exec(content)) !== null) {
        const openBraceIdx = match.index + match[0].length - 1;
        const expr = extractBracedExpr(content, openBraceIdx);
        if (hasHardcodedTextLiteral(expr)) {
          const line = content.slice(0, match.index).split('\n').length;
          fileViolations.push(`${relPath}:${line} -> title={${expr.trim().replace(/\s+/g, ' ').slice(0, 80)}}`);
        }
      }

      // 3. useTabList({ ... label: ... }) calls with hardcoded alphabetic literals
      const tabListRe = /\buseTabList\b/g;
      while ((match = tabListRe.exec(content)) !== null) {
        let idx = match.index + match[0].length;
        while (idx < content.length && /\s/.test(content[idx])) idx++;
        if (content[idx] === '<') {
          let angleDepth = 1;
          idx++;
          while (idx < content.length && angleDepth > 0) {
            if (content[idx] === '<') angleDepth++;
            else if (content[idx] === '>') angleDepth--;
            idx++;
          }
          while (idx < content.length && /\s/.test(content[idx])) idx++;
        }
        if (content[idx] !== '(') continue;
        idx++;
        while (idx < content.length && /\s/.test(content[idx])) idx++;
        if (content[idx] !== '{') continue;
        const optionsBody = extractBracedExpr(content, idx);
        const labelPropRe = /(?:^|[,{\s])label\s*:/g;
        let labelMatch: RegExpExecArray | null;
        while ((labelMatch = labelPropRe.exec(optionsBody)) !== null) {
          let valIdx = labelMatch.index + labelMatch[0].length;
          while (valIdx < optionsBody.length && /\s/.test(optionsBody[valIdx])) valIdx++;
          let endIdx = valIdx;
          let depth = 0;
          let quote: string | null = null;
          while (endIdx < optionsBody.length) {
            const ch = optionsBody[endIdx];
            if (quote) {
              if (ch === '\\') {
                endIdx += 2;
                continue;
              }
              if (ch === quote) quote = null;
              endIdx++;
              continue;
            }
            if (ch === '"' || ch === "'" || ch === '`') {
              quote = ch;
            } else if (ch === '(' || ch === '{' || ch === '[') {
              depth++;
            } else if (ch === ')' || ch === '}' || ch === ']') {
              if (depth === 0) break;
              depth--;
            } else if (ch === ',' && depth === 0) {
              break;
            }
            endIdx++;
          }
          const valueExpr = optionsBody.slice(valIdx, endIdx).trim();
          if (hasHardcodedTextLiteral(valueExpr)) {
            const line = content.slice(0, idx + labelMatch.index).split('\n').length;
            fileViolations.push(`${relPath}:${line} -> useTabList label: ${valueExpr.slice(0, 80)}`);
          }
        }
      }

      // 4. Direct text or JSX expression children inside sr-only or role="status" elements
      const openTagRe = /<([a-zA-Z][a-zA-Z0-9]*)\b/g;
      while ((match = openTagRe.exec(content)) !== null) {
        const tagName = match[1];
        const tagEndIdx = findTagEnd(content, match.index + match[0].length);
        if (tagEndIdx === -1) continue;
        if (content[tagEndIdx - 1] === '/') continue;

        const openTagAttrs = content.slice(match.index + match[0].length, tagEndIdx);
        const isSrOnly = /\bsr-only\b/.test(openTagAttrs);
        const isStatusRole = /\brole\s*=\s*(?:["']status["']|\{\s*["']status["']\s*\})/.test(openTagAttrs);
        if (!isSrOnly && !isStatusRole) continue;

        const line = content.slice(0, match.index).split('\n').length;
        const closeTagToken = `</${tagName}>`;
        let cursor = tagEndIdx + 1;
        let nestedDepth = 0;
        let textBuffer = '';

        const flushText = () => {
          const trimmed = textBuffer.trim();
          textBuffer = '';
          if (/[A-Za-z]{2,}/.test(trimmed)) {
            fileViolations.push(
              `${relPath}:${line} -> <${tagName} ${isSrOnly ? 'sr-only' : 'role="status"'}> text: ${trimmed.slice(0, 80)}`
            );
          }
        };

        while (cursor < content.length) {
          if (nestedDepth === 0 && content.startsWith(closeTagToken, cursor)) {
            flushText();
            break;
          }
          const ch = content[cursor];
          if (ch === '{') {
            if (nestedDepth === 0) {
              flushText();
              const expr = extractBracedExpr(content, cursor);
              if (!/<[A-Za-z>]/.test(expr) && hasHardcodedTextLiteral(expr)) {
                fileViolations.push(
                  `${relPath}:${line} -> <${tagName} ${isSrOnly ? 'sr-only' : 'role="status"'}> {${expr.trim().replace(/\s+/g, ' ').slice(0, 80)}}`
                );
              }
              cursor += expr.length + 2;
              continue;
            }
            const expr = extractBracedExpr(content, cursor);
            cursor += expr.length + 2;
            continue;
          }
          if (ch === '<') {
            if (content[cursor + 1] === '/') {
              const endClose = content.indexOf('>', cursor + 2);
              if (endClose === -1) break;
              if (nestedDepth > 0) nestedDepth--;
              cursor = endClose + 1;
              continue;
            }
            if (content[cursor + 1] === '>') {
              nestedDepth++;
              cursor += 2;
              continue;
            }
            const childEnd = findTagEnd(content, cursor + 1);
            if (childEnd === -1) break;
            if (nestedDepth === 0) flushText();
            if (content[childEnd - 1] !== '/') {
              nestedDepth++;
            }
            cursor = childEnd + 1;
            continue;
          }
          if (nestedDepth === 0) {
            textBuffer += ch;
          }
          cursor++;
        }
      }

      return fileViolations;
    };

    const violations: string[] = [];

    for (const filePath of collectSourceFiles(srcRoot)) {
      const content = fs.readFileSync(filePath, 'utf8');
      const relPath = path.relative(srcRoot, filePath);
      violations.push(...scanSourceForA11yViolations(content, relPath));
    }

    assert.deepEqual(
      violations,
      [],
      `Found hardcoded accessibility string literals in frontend/src:\n${violations.join('\n')}`
    );

    // Verify that the static scanner catches new regressions across all guarded patterns
    const syntheticRegressionSample = `
      useTabList<Mode>({ tabs, activeTab, onChange, label: 'Hardcoded tabs' });
      <button title="Hardcoded tooltip" />;
      <button title={\`Copy \${url}\`} />;
      <span className="sr-only"> (charging)</span>;
      <span role="status">{ok ? 'Copied command' : ''}</span>;
    `;
    const detected = scanSourceForA11yViolations(syntheticRegressionSample, 'synthetic.tsx');
    assert.equal(detected.length, 5, `Expected 5 synthetic violations, got: ${detected.join('\n')}`);
    assert.ok(detected.some((v) => v.includes('useTabList label')));
    assert.ok(detected.some((v) => v.includes('title="Hardcoded tooltip"')));
    assert.ok(detected.some((v) => v.includes('title={`Copy ${url}`}')));
    assert.ok(detected.some((v) => v.includes('sr-only')));
    assert.ok(detected.some((v) => v.includes('role="status"')));
  });

  it('localizes M3BatteryPill charging text without English words across all non-English locales', async () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const m3IconsSrc = fs.readFileSync(path.resolve(testDir, '../src/components/M3Icons.tsx'), 'utf8');
    assert.ok(
      m3IconsSrc.includes("t('common.batteryCharging')"),
      'M3Icons.tsx must localize the M3BatteryPill charging indicator via common.batteryCharging'
    );
    assert.ok(!m3IconsSrc.includes('(charging)'), 'M3Icons.tsx must not hardcode English (charging)');

    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));
    for (const locale of SUPPORTED_LOCALES) {
      const value = translate(locale, 'common.batteryCharging');
      assert.ok(value.trim().length > 0, `${locale}: common.batteryCharging must be non-empty`);
      if (locale !== 'en') {
        assert.equal(
          /charging/i.test(value),
          false,
          `${locale}: common.batteryCharging "${value}" must not contain English word "charging"`
        );
      }
    }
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
});
