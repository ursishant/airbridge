import React, {
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  formatDurationLocalized,
  formatNumber as formatNumberForLocale,
  getBrowserLanguages,
  getCachedCatalog,
  getLocaleDirection,
  isLocaleCatalogLoaded,
  loadLocaleCatalog,
  normalizeLanguagePreference,
  resolveLocale,
  selectPlural as selectPluralForLocale,
  translateFromCatalog,
  translatePreflightErrorFromCatalog,
} from './locale.ts';
import { I18nContext, type I18nContextValue } from './useTranslation.ts';
import type {
  LanguagePreference,
  PluralForms,
  SupportedLocale,
  TextDirection,
  TranslationCatalog,
  TranslationKey,
  TranslationParams,
} from './types.ts';

function readSavedLanguagePreference(): LanguagePreference {
  try {
    const raw = localStorage.getItem('airbridge_ui_prefs');
    if (raw) {
      const parsed = JSON.parse(raw);
      return normalizeLanguagePreference(parsed?.language);
    }
  } catch {}
  return 'auto';
}

function applyDocumentLocale(locale: SupportedLocale, dir: TextDirection): void {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = locale;
  document.documentElement.dir = dir;
}

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [languagePreference, setLanguagePreferenceState] = useState<LanguagePreference>(
    readSavedLanguagePreference
  );
  const [browserLanguages, setBrowserLanguages] = useState<readonly string[]>(getBrowserLanguages);
  const [loadedCatalogs, setLoadedCatalogs] = useState<
    Partial<Record<SupportedLocale, TranslationCatalog>>
  >({});

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleLanguageChange = () => {
      setBrowserLanguages(getBrowserLanguages());
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === 'airbridge_ui_prefs') {
        setLanguagePreferenceState(readSavedLanguagePreference());
      }
    };
    window.addEventListener('languagechange', handleLanguageChange);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener('languagechange', handleLanguageChange);
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  const locale = useMemo(
    () => resolveLocale(languagePreference, browserLanguages),
    [languagePreference, browserLanguages]
  );

  const dir = useMemo(() => getLocaleDirection(locale), [locale]);

  useEffect(() => {
    applyDocumentLocale(locale, dir);
  }, [locale, dir]);

  useEffect(() => {
    if (isLocaleCatalogLoaded(locale)) return;
    let cancelled = false;
    void loadLocaleCatalog(locale).then((loaded) => {
      if (!cancelled && isLocaleCatalogLoaded(locale)) {
        setLoadedCatalogs((prev) =>
          prev[locale] === loaded ? prev : { ...prev, [locale]: loaded }
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [locale]);

  const activeCatalog = loadedCatalogs[locale] ?? getCachedCatalog(locale);

  const setLanguagePreference = useCallback((next: LanguagePreference) => {
    const normalized = normalizeLanguagePreference(next);
    setLanguagePreferenceState(normalized);
    try {
      const raw = localStorage.getItem('airbridge_ui_prefs');
      const existing = raw ? JSON.parse(raw) : {};
      localStorage.setItem(
        'airbridge_ui_prefs',
        JSON.stringify({ ...existing, language: normalized })
      );
    } catch {}
  }, []);

  const t = useCallback(
    (key: TranslationKey, params?: TranslationParams) =>
      translateFromCatalog(activeCatalog, key, params),
    [activeCatalog]
  );

  const formatNumber = useCallback(
    (value: number, options?: Intl.NumberFormatOptions) =>
      formatNumberForLocale(locale, value, options),
    [locale]
  );

  const formatDuration = useCallback(
    (totalSeconds: number) => formatDurationLocalized(locale, totalSeconds),
    [locale]
  );

  const selectPlural = useCallback(
    (count: number, forms: PluralForms) => selectPluralForLocale(locale, count, forms),
    [locale]
  );

  const translatePreflightError = useCallback(
    (errorCode?: string | null, fallbackMessage?: string | null) =>
      translatePreflightErrorFromCatalog(activeCatalog, errorCode, fallbackMessage),
    [activeCatalog]
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      dir,
      languagePreference,
      setLanguagePreference,
      t,
      formatNumber,
      formatDuration,
      selectPlural,
      translatePreflightError,
    }),
    [
      locale,
      dir,
      languagePreference,
      setLanguagePreference,
      t,
      formatNumber,
      formatDuration,
      selectPlural,
      translatePreflightError,
    ]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};
