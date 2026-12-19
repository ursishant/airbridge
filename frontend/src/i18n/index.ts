import i18n from 'i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import { initReactI18next, useTranslation } from 'react-i18next';
import enCommon from '../locales/en/common.json';
import enOnboarding from '../locales/en/onboarding.json';
import enTransfers from '../locales/en/transfers.json';
import enShare from '../locales/en/share.json';
import enErrors from '../locales/en/errors.json';
import {
  DEFAULT_LOCALE,
  I18N_NAMESPACES,
  LANGUAGE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  detectSystemLocale,
  getLocaleMeta,
  normalizeLocaleCode,
  type I18nNamespace,
} from './locales';

export type LanguageSelection = 'system' | string;

type JsonModule = { default?: Record<string, unknown> } & Record<string, unknown>;
type LocaleChunkLoader = () => Promise<JsonModule>;

const localeGlobLoaders = import.meta.glob([
  '../locales/*/*.json',
  '!../locales/en/*.json',
]) as Record<string, LocaleChunkLoader>;

const loadedLocales = new Set<string>([DEFAULT_LOCALE]);
const inflightLocaleLoads = new Map<string, Promise<boolean>>();

function syncDocumentLanguage(rawLang: string): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const meta = getLocaleMeta(rawLang);
  document.documentElement.lang = meta.code;
  document.documentElement.dir = meta.dir;
}

export async function loadLocaleResources(rawLocale: string): Promise<boolean> {
  const code = normalizeLocaleCode(rawLocale) ?? DEFAULT_LOCALE;
  if (code === DEFAULT_LOCALE || loadedLocales.has(code)) {
    return true;
  }

  const existingPromise = inflightLocaleLoads.get(code);
  if (existingPromise) {
    return existingPromise;
  }

  const loadPromise = (async () => {
    try {
      const results = await Promise.all(
        I18N_NAMESPACES.map(async (ns: I18nNamespace) => {
          const key = `../locales/${code}/${ns}.json`;
          const loader = localeGlobLoaders[key];
          if (!loader) {
            throw new Error(`Missing locale chunk loader for ${key}`);
          }
          const mod = await loader();
          const bundle = (mod && typeof mod.default === 'object' ? mod.default : mod) as Record<string, unknown>;
          return { ns, bundle };
        }),
      );

      for (const { ns, bundle } of results) {
        i18n.addResourceBundle(code, ns, bundle, true, true);
      }
      loadedLocales.add(code);
      return true;
    } catch {
      return false;
    } finally {
      inflightLocaleLoads.delete(code);
    }
  })();

  inflightLocaleLoads.set(code, loadPromise);
  return loadPromise;
}

export function getLanguagePreference(): LanguageSelection {
  try {
    const saved = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (!saved) return 'system';
    const normalized = normalizeLocaleCode(saved);
    return normalized ?? 'system';
  } catch {
    return 'system';
  }
}

export interface ChangeLanguageResult {
  ok: boolean;
  locale: string;
  isSystem: boolean;
  fallbackToEnglish: boolean;
}

export async function changeAppLanguage(selection: LanguageSelection): Promise<ChangeLanguageResult> {
  const isSystem = selection === 'system';
  const targetLocale = isSystem
    ? detectSystemLocale()
    : (normalizeLocaleCode(selection) ?? DEFAULT_LOCALE);

  if (isSystem) {
    try {
      localStorage.removeItem(LANGUAGE_STORAGE_KEY);
    } catch {}
  }

  const loaded = await loadLocaleResources(targetLocale);
  if (!loaded && targetLocale !== DEFAULT_LOCALE) {
    await i18n.changeLanguage(DEFAULT_LOCALE);
    syncDocumentLanguage(DEFAULT_LOCALE);
    return {
      ok: false,
      locale: DEFAULT_LOCALE,
      isSystem,
      fallbackToEnglish: true,
    };
  }

  if (!isSystem) {
    try {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, targetLocale);
    } catch {}
  }

  await i18n.changeLanguage(targetLocale);
  syncDocumentLanguage(targetLocale);
  return {
    ok: true,
    locale: targetLocale,
    isSystem,
    fallbackToEnglish: false,
  };
}

export function translatePreflightError(
  errorCode: string | undefined,
  errorParams: Record<string, unknown> | undefined,
  fallbackMessage: string,
): string {
  if (!errorCode) return fallbackMessage;
  const key = `errors:preflight.${errorCode}`;
  if (i18n.exists(key)) {
    return i18n.t(key, {
      ...(errorParams || {}),
      defaultValue: fallbackMessage,
    });
  }
  return fallbackMessage;
}

let initialized = false;

export function initI18n(): typeof i18n {
  if (initialized) {
    return i18n;
  }
  initialized = true;

  const savedPreference = getLanguagePreference();
  const initialTarget =
    savedPreference === 'system' ? detectSystemLocale() : savedPreference;

  i18n
    .use(LanguageDetector)
    .use(initReactI18next)
    .init({
      resources: {
        en: {
          common: enCommon,
          onboarding: enOnboarding,
          transfers: enTransfers,
          share: enShare,
          errors: enErrors,
        },
      },
      lng: DEFAULT_LOCALE,
      fallbackLng: DEFAULT_LOCALE,
      supportedLngs: SUPPORTED_LOCALES.map((loc) => loc.code),
      ns: [...I18N_NAMESPACES],
      defaultNS: 'common',
      load: 'currentOnly',
      detection: {
        order: ['localStorage', 'navigator'],
        lookupLocalStorage: LANGUAGE_STORAGE_KEY,
        caches: [],
      },
      interpolation: {
        escapeValue: false,
      },
      react: {
        useSuspense: false,
      },
      initAsync: false,
    });

  i18n.on('languageChanged', (lng) => {
    syncDocumentLanguage(lng);
  });

  syncDocumentLanguage(initialTarget);

  if (initialTarget !== DEFAULT_LOCALE) {
    void loadLocaleResources(initialTarget).then((loaded) => {
      if (loaded) {
        void i18n.changeLanguage(initialTarget);
      } else {
        syncDocumentLanguage(DEFAULT_LOCALE);
      }
    });
  }

  return i18n;
}

initI18n();

export { i18n, useTranslation };
export * from './locales';
