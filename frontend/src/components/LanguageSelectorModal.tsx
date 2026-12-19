import React, { useId, useMemo, useRef, useState } from 'react';
import { Check, Globe, Loader2, Search, Sparkles, X } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { ScrollableRegion } from './ScrollableRegion';
import {
  changeAppLanguage,
  detectSystemLocale,
  filterLocales,
  getLanguagePreference,
  getLocaleMeta,
  useTranslation,
  type LanguageSelection,
} from '../i18n';

interface LanguageSelectorModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const LanguageSelectorModal: React.FC<LanguageSelectorModalProps> = ({
  isOpen,
  onClose,
}) => {
  const { t, i18n } = useTranslation('common');
  const [query, setQuery] = useState('');
  const [preference, setPreference] = useState<LanguageSelection>(() => getLanguagePreference());
  const [loadingCode, setLoadingCode] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const idPrefix = useId();
  const titleId = `${idPrefix}-title`;
  const descId = `${idPrefix}-desc`;

  const [prevIsOpen, setPrevIsOpen] = useState(isOpen);
  if (isOpen !== prevIsOpen) {
    setPrevIsOpen(isOpen);
    if (isOpen) {
      setQuery('');
      setStatusMessage(null);
      setPreference(getLanguagePreference());
    }
  }

  const detectedSystemMeta = useMemo(
    () => getLocaleMeta(detectSystemLocale()),
    [],
  );

  const filteredLocales = useMemo(() => filterLocales(query), [query]);
  const activeLocaleCode = getLocaleMeta(i18n.resolvedLanguage || i18n.language).code;
  const isSystemActive = preference === 'system';

  const handleSelect = async (selection: LanguageSelection, labelForStatus: string) => {
    setLoadingCode(selection);
    setStatusMessage(null);
    const result = await changeAppLanguage(selection);
    setLoadingCode(null);
    setPreference(result.isSystem ? 'system' : result.locale);

    if (result.fallbackToEnglish) {
      setStatusMessage(t('languageModal.fallbackNotice', { language: labelForStatus }));
      return;
    }

    onClose();
  };

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      ariaLabelledBy={titleId}
      ariaDescribedBy={descId}
      initialFocusRef={searchInputRef}
      className="w-full max-w-lg rounded-2xl border shadow-2xl overflow-hidden"
    >
      <div
        className="flex flex-col max-h-[85vh]"
        style={{
          background: 'var(--surface)',
          color: 'var(--text-primary)',
          borderColor: 'var(--border)',
        }}
      >
        {/* Header */}
        <div
          className="flex items-start justify-between gap-3 px-5 pt-5 pb-3.5 border-b"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 border"
              style={{
                background: 'var(--accent-soft)',
                borderColor: 'var(--border)',
                color: 'var(--accent)',
              }}
            >
              <Globe className="w-4.5 h-4.5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id={titleId} className="text-base font-semibold leading-tight tracking-tight">
                {t('languageModal.title')}
              </h2>
              <p id={descId} className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                {t('languageModal.subtitle')}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label={t('languageModal.closeModal')}
            className="apple-press w-8 h-8 rounded-full flex items-center justify-center shrink-0 transition-colors hover:bg-black/5 dark:hover:bg-white/10"
            style={{ color: 'var(--text-secondary)' }}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Search + System Language */}
        <div className="px-5 pt-4 pb-3 space-y-3">
          <div className="relative">
            <Search
              className="w-4 h-4 absolute top-1/2 -translate-y-1/2 start-3.5 pointer-events-none"
              style={{ color: 'var(--text-tertiary)' }}
              aria-hidden="true"
            />
            <input
              ref={searchInputRef}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('languageModal.searchPlaceholder')}
              aria-label={t('languageModal.searchAriaLabel')}
              className="w-full h-10 ps-10 pe-9 rounded-xl text-sm border outline-none transition-colors"
              style={{
                background: 'var(--surface-alt)',
                borderColor: 'var(--border)',
                color: 'var(--text-primary)',
              }}
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label={t('languageModal.clearSearch')}
                className="w-6 h-6 rounded-full flex items-center justify-center absolute top-1/2 -translate-y-1/2 end-2.5 hover:bg-black/10 dark:hover:bg-white/10"
                style={{ color: 'var(--text-secondary)' }}
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
          </div>

          {/* System Language Auto-Detect Card */}
          <button
            type="button"
            onClick={() => void handleSelect('system', t('languageModal.systemLanguage'))}
            aria-pressed={isSystemActive}
            disabled={loadingCode !== null}
            className="apple-press w-full flex items-center justify-between gap-3 px-3.5 py-3 rounded-xl border text-start transition-all"
            style={{
              background: isSystemActive ? 'var(--accent-soft)' : 'var(--surface-alt)',
              borderColor: isSystemActive ? 'var(--accent)' : 'var(--border)',
            }}
          >
            <div className="flex items-center gap-3 min-w-0">
              <div
                className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                style={{
                  background: isSystemActive ? 'var(--accent)' : 'var(--surface)',
                  color: isSystemActive ? 'var(--btn-on-solid)' : 'var(--accent)',
                }}
              >
                <Sparkles className="w-4 h-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <div className="text-sm font-semibold truncate">
                  {t('languageModal.systemLanguage')}
                </div>
                <div className="text-xs truncate" style={{ color: 'var(--text-secondary)' }}>
                  {t('languageModal.systemLanguageDescription', {
                    detected: detectedSystemMeta.nativeName,
                  })}
                </div>
              </div>
            </div>

            <div className="shrink-0 flex items-center gap-1.5">
              {loadingCode === 'system' ? (
                <Loader2 className="w-4 h-4 animate-spin" style={{ color: 'var(--accent)' }} aria-hidden="true" />
              ) : isSystemActive ? (
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold"
                  style={{
                    background: 'var(--accent)',
                    color: 'var(--btn-on-solid)',
                  }}
                >
                  <Check className="w-3 h-3" aria-hidden="true" />
                  <span>{t('languageModal.active')}</span>
                </span>
              ) : null}
            </div>
          </button>

          {statusMessage && (
            <p
              role="status"
              aria-live="polite"
              className="text-xs px-3 py-2 rounded-lg border"
              style={{
                background: 'rgba(245, 158, 11, 0.1)',
                borderColor: 'rgba(245, 158, 11, 0.3)',
                color: 'var(--status-warning-text)',
              }}
            >
              {statusMessage}
            </p>
          )}
        </div>

        {/* Two-column scrollable grid of supported languages */}
        <ScrollableRegion
          aria-label={t('languageModal.availableLanguages')}
          className="px-5 pb-5 overflow-y-auto flex-1 min-h-0"
        >
          {filteredLocales.length === 0 ? (
            <div className="py-8 text-center text-sm" style={{ color: 'var(--text-secondary)' }}>
              {t('languageModal.noResults', { query: query.trim() })}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {filteredLocales.map((loc) => {
                const isSelected = !isSystemActive && activeLocaleCode === loc.code;
                const isLoading = loadingCode === loc.code;
                return (
                  <button
                    key={loc.code}
                    type="button"
                    lang={loc.code}
                    dir={loc.dir}
                    aria-pressed={isSelected}
                    disabled={loadingCode !== null}
                    onClick={() => void handleSelect(loc.code, loc.nativeName)}
                    className="apple-press flex items-center justify-between gap-2.5 px-3.5 py-2.5 rounded-xl border text-start transition-all hover:border-[var(--border-hover)]"
                    style={{
                      background: isSelected ? 'var(--accent-soft)' : 'var(--surface)',
                      borderColor: isSelected ? 'var(--accent)' : 'var(--border)',
                    }}
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-semibold truncate">{loc.nativeName}</div>
                      <div
                        className="text-[11px] truncate flex items-center gap-1.5"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <span>{loc.englishName}</span>
                        <span className="opacity-60">·</span>
                        <span className="uppercase font-mono text-[10px]">{loc.code}</span>
                      </div>
                    </div>

                    <div className="shrink-0">
                      {isLoading ? (
                        <Loader2
                          className="w-4 h-4 animate-spin"
                          style={{ color: 'var(--accent)' }}
                          aria-hidden="true"
                        />
                      ) : isSelected ? (
                        <span
                          className="w-5 h-5 rounded-full flex items-center justify-center"
                          style={{
                            background: 'var(--accent)',
                            color: 'var(--btn-on-solid)',
                          }}
                        >
                          <Check className="w-3 h-3" aria-hidden="true" />
                        </span>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </ScrollableRegion>
      </div>
    </AccessibleModal>
  );
};
