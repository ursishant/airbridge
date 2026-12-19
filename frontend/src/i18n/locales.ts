export type LocaleDirection = 'ltr' | 'rtl';

export interface LocaleMeta {
  code: string;
  nativeName: string;
  englishName: string;
  dir: LocaleDirection;
}

export const LANGUAGE_STORAGE_KEY = 'airbridge_language';

export const I18N_NAMESPACES = [
  'common',
  'onboarding',
  'transfers',
  'share',
  'errors',
] as const;

export type I18nNamespace = (typeof I18N_NAMESPACES)[number];

export const DEFAULT_LOCALE = 'en';

export const SUPPORTED_LOCALES: readonly LocaleMeta[] = [
  { code: 'en', nativeName: 'English', englishName: 'English', dir: 'ltr' },
  { code: 'es', nativeName: 'Español', englishName: 'Spanish', dir: 'ltr' },
  { code: 'fr', nativeName: 'Français', englishName: 'French', dir: 'ltr' },
  { code: 'de', nativeName: 'Deutsch', englishName: 'German', dir: 'ltr' },
  { code: 'pt-BR', nativeName: 'Português (Brasil)', englishName: 'Portuguese (Brazil)', dir: 'ltr' },
  { code: 'pl', nativeName: 'Polski', englishName: 'Polish', dir: 'ltr' },
  { code: 'ar', nativeName: 'العربية', englishName: 'Arabic', dir: 'rtl' },
  { code: 'ja', nativeName: '日本語', englishName: 'Japanese', dir: 'ltr' },
  { code: 'zh-CN', nativeName: '简体中文', englishName: 'Chinese (Simplified)', dir: 'ltr' },
  { code: 'hi', nativeName: 'हिन्दी', englishName: 'Hindi', dir: 'ltr' },
] as const;

const SUPPORTED_BY_LOWER = new Map<string, LocaleMeta>(
  SUPPORTED_LOCALES.map((loc) => [loc.code.toLowerCase(), loc]),
);

const BASE_LOCALE_FALLBACK = new Map<string, LocaleMeta>();
for (const loc of SUPPORTED_LOCALES) {
  const base = loc.code.split('-')[0].toLowerCase();
  if (!BASE_LOCALE_FALLBACK.has(base)) {
    BASE_LOCALE_FALLBACK.set(base, loc);
  }
}

export function normalizeLocaleCode(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/_/g, '-').toLowerCase();
  if (!cleaned) return null;
  const exact = SUPPORTED_BY_LOWER.get(cleaned);
  if (exact) return exact.code;
  const base = cleaned.split('-')[0];
  const byBase = BASE_LOCALE_FALLBACK.get(base);
  return byBase ? byBase.code : null;
}

export function getLocaleMeta(code: string | null | undefined): LocaleMeta {
  const normalized = normalizeLocaleCode(code);
  if (normalized) {
    const found = SUPPORTED_BY_LOWER.get(normalized.toLowerCase());
    if (found) return found;
  }
  return SUPPORTED_LOCALES[0];
}

export function isRtlLocale(code: string | null | undefined): boolean {
  return getLocaleMeta(code).dir === 'rtl';
}

export function detectSystemLocale(navigatorLanguages?: readonly string[] | null): string {
  const candidates: string[] = [];
  if (Array.isArray(navigatorLanguages)) {
    for (const lang of navigatorLanguages) {
      if (typeof lang === 'string' && lang.trim()) candidates.push(lang);
    }
  } else if (typeof navigator !== 'undefined') {
    if (Array.isArray(navigator.languages)) {
      candidates.push(...navigator.languages);
    }
    if (typeof navigator.language === 'string' && navigator.language) {
      candidates.push(navigator.language);
    }
  }

  for (const candidate of candidates) {
    const match = normalizeLocaleCode(candidate);
    if (match) return match;
  }
  return DEFAULT_LOCALE;
}

export function filterLocales(query: string): readonly LocaleMeta[] {
  const q = query.trim().toLowerCase();
  if (!q) return SUPPORTED_LOCALES;
  return SUPPORTED_LOCALES.filter(
    (loc) =>
      loc.nativeName.toLowerCase().includes(q) ||
      loc.englishName.toLowerCase().includes(q) ||
      loc.code.toLowerCase().includes(q),
  );
}
