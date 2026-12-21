import en from './locales/en.json' with { type: 'json' };
import type { SupportedLocale, TranslationCatalog } from './types.ts';

export const EN_CATALOG: TranslationCatalog = en;

export type NonEnglishLocale = Exclude<SupportedLocale, 'en'>;
type CatalogModule = { default: TranslationCatalog };

export const LOCALE_LOADERS: Readonly<Record<NonEnglishLocale, () => Promise<CatalogModule>>> = {
  es: () => import('./locales/es.json', { with: { type: 'json' } }),
  fr: () => import('./locales/fr.json', { with: { type: 'json' } }),
  de: () => import('./locales/de.json', { with: { type: 'json' } }),
  'zh-Hans': () => import('./locales/zh-Hans.json', { with: { type: 'json' } }),
  ja: () => import('./locales/ja.json', { with: { type: 'json' } }),
  hi: () => import('./locales/hi.json', { with: { type: 'json' } }),
  ar: () => import('./locales/ar.json', { with: { type: 'json' } }),
};
