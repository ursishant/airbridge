import React, { useId } from 'react';
import { FolderOpen, Loader2 } from 'lucide-react';
import { LiveStatusRegion } from './LiveStatusRegion';
import { getFallbackLang, useTranslation } from '../i18n';
import {
  DEFAULT_SAVE_FOLDER_PRESETS,
  matchesSaveFolderPreset,
} from '../utils/saveFolderPresets';

export interface SaveFolderControlProps {
  value: string;
  onChange: (value: string) => void;
  onSelectPreset: (presetPath: string) => void;
  onBrowse?: () => void;
  canPickFolder?: boolean;
  isPicking?: boolean;
  isSaving?: boolean;
  error?: string;
  errorIsFallback?: boolean;
  variant?: 'compact' | 'modal';
  inputId?: string;
  inputLabel?: string;
  inputAriaLabel?: string;
  inputAutoFocus?: boolean;
  inputTestId?: string;
  browseTestId?: string;
  presetsTestId?: string;
  errorId?: string;
  errorTestId?: string;
  trailingAction?: React.ReactNode;
}

export const SaveFolderControl: React.FC<SaveFolderControlProps> = ({
  value,
  onChange,
  onSelectPreset,
  onBrowse,
  canPickFolder = false,
  isPicking = false,
  isSaving = false,
  error = '',
  errorIsFallback = false,
  variant = 'compact',
  inputId,
  inputLabel,
  inputAriaLabel,
  inputAutoFocus = false,
  inputTestId,
  browseTestId,
  presetsTestId,
  errorId,
  errorTestId,
  trailingAction,
}) => {
  const { t, locale } = useTranslation();
  const generatedErrorId = useId();
  const resolvedErrorId = errorId || generatedErrorId;
  const isBusy = isPicking || isSaving;
  const showBrowseButton = Boolean(canPickFolder && onBrowse);
  const errorLang = error ? getFallbackLang(locale, errorIsFallback) : undefined;
  const isModal = variant === 'modal';

  const inputRow = (
    <div className="flex items-center gap-2">
      <input
        id={inputId}
        data-testid={inputTestId}
        type="text"
        dir="ltr"
        aria-label={inputAriaLabel}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? resolvedErrorId : undefined}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="~/Downloads/AirBridge"
        autoFocus={inputAutoFocus}
        disabled={isBusy}
        className={
          isModal
            ? 'ab-input h-9 text-xs font-mono flex-1 min-w-0 text-start'
            : 'ab-input flex-1 min-w-0 py-1.5 px-2.5 text-xs font-mono text-start'
        }
      />
      {showBrowseButton && (
        <button
          type="button"
          onClick={onBrowse}
          disabled={isBusy}
          data-testid={browseTestId}
          aria-label={t('officeSecurity.browseFolderAria')}
          className={
            isModal
              ? 'ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0 inline-flex items-center gap-1.5 border border-black/[0.1] dark:border-white/[0.12] disabled:opacity-60 cursor-pointer'
              : 'ab-btn ab-btn-ghost px-2.5 py-1.5 rounded-xl text-xs shrink-0 inline-flex items-center gap-1.5 border border-black/[0.1] dark:border-white/[0.12] disabled:opacity-60 cursor-pointer'
          }
        >
          {isPicking ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
          ) : (
            <FolderOpen className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          )}
          <span>
            {isPicking
              ? t('officeSecurity.browsingFolder')
              : t('officeSecurity.browseFolder')}
          </span>
        </button>
      )}
      {trailingAction}
    </div>
  );

  const presetsGroup = (
    <div
      role="group"
      aria-label={t('officeSecurity.saveFolderPresetsAria')}
      data-testid={presetsTestId}
      className={
        isModal
          ? 'flex flex-wrap items-center gap-1.5 mt-2.5'
          : 'flex flex-wrap items-center gap-1.5'
      }
    >
      {DEFAULT_SAVE_FOLDER_PRESETS.map((presetPath) => {
        const active = matchesSaveFolderPreset(value, presetPath);
        return (
          <button
            key={presetPath}
            type="button"
            dir="ltr"
            aria-pressed={active}
            disabled={isBusy}
            onClick={() => onSelectPreset(presetPath)}
            className={`apple-press px-2.5 py-1 rounded-full text-[11px] font-mono border transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${
              active
                ? 'bg-[#111827] text-white dark:bg-[#FAFAFA] dark:text-[#111113] border-transparent font-semibold'
                : 'border-ab-inputBorder text-[var(--text-tertiary)] dark:text-[#94A3B8] hover:text-[#0F1115] dark:hover:text-white'
            }`}
          >
            {presetPath}
          </button>
        );
      })}
    </div>
  );

  if (isModal) {
    return (
      <>
        <div>
          {inputLabel && (
            <label
              htmlFor={inputId}
              className="block text-xs font-medium mb-1.5"
              style={{ color: 'var(--text-secondary)' }}
            >
              {inputLabel}
            </label>
          )}
          {inputRow}
          {presetsGroup}
        </div>

        <LiveStatusRegion
          id={resolvedErrorId}
          politeness="assertive"
          active={Boolean(error)}
          lang={errorLang}
          data-testid={errorTestId}
          className="text-xs text-ab-statusDanger font-medium"
        >
          {error}
        </LiveStatusRegion>
      </>
    );
  }

  return (
    <>
      {inputRow}
      {presetsGroup}
      <LiveStatusRegion
        id={resolvedErrorId}
        politeness="assertive"
        active={Boolean(error)}
        lang={errorLang}
        data-testid={errorTestId}
      >
        {error && (
          <p className="text-[11px] font-medium text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
      </LiveStatusRegion>
    </>
  );
};
