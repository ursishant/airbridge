import React, { useCallback, useEffect, useId, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Copy, RefreshCw, Sparkles } from 'lucide-react';
import { useTranslation } from '../i18n/index.ts';
import {
  IOS_SHORTCUT_TOKEN_HEADER,
  ShortcutTokenError,
  defaultMintShortcutToken,
  resolveShortcutEndpointUrl,
  type ShortcutTokenResult,
} from '../utils/iosShortcut.ts';

export interface IosShortcutGuideCardProps {
  variant?: 'inline' | 'tools';
  shortcutEndpointUrl?: string;
  onMintShortcutToken?: () => Promise<ShortcutTokenResult>;
  isConnected?: boolean;
}

export const IosShortcutGuideCard: React.FC<IosShortcutGuideCardProps> = ({
  variant = 'tools',
  shortcutEndpointUrl,
  onMintShortcutToken,
  isConnected = true,
}) => {
  const { t } = useTranslation();
  const panelId = useId();
  const [isOpen, setIsOpen] = useState(variant === 'inline');
  const [shortcutToken, setShortcutToken] = useState<string>('');
  const [isMintingToken, setIsMintingToken] = useState(variant === 'inline');
  const [tokenErrorMessage, setTokenErrorMessage] = useState<string | null>(null);
  const [isFeatureUnavailable, setIsFeatureUnavailable] = useState(false);
  const [copiedField, setCopiedField] = useState<'url' | 'header' | 'token' | null>(null);

  const fetchToken = useCallback(async () => {
    return onMintShortcutToken
      ? onMintShortcutToken()
      : defaultMintShortcutToken({
          fallbackMessage: t('app.iosShortcutTokenError'),
          unavailableMessage: t('errors.featureUnavailable'),
        });
  }, [onMintShortcutToken, t]);

  const mintToken = useCallback(async () => {
    if (isFeatureUnavailable) return;
    setIsMintingToken(true);
    setTokenErrorMessage(null);
    try {
      const result = await fetchToken();
      if (result?.token) {
        setShortcutToken(result.token);
      } else {
        setTokenErrorMessage(t('app.iosShortcutTokenError'));
      }
    } catch (err) {
      if (err instanceof ShortcutTokenError) {
        setTokenErrorMessage(err.message);
        if (err.unavailable) {
          setIsFeatureUnavailable(true);
        }
      } else {
        setTokenErrorMessage(t('app.iosShortcutTokenError'));
      }
    } finally {
      setIsMintingToken(false);
    }
  }, [fetchToken, isFeatureUnavailable, t]);

  useEffect(() => {
    if (variant !== 'inline') return;
    let cancelled = false;
    void fetchToken()
      .then((result) => {
        if (cancelled) return;
        if (result?.token) {
          setShortcutToken(result.token);
        } else {
          setTokenErrorMessage(t('app.iosShortcutTokenError'));
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ShortcutTokenError) {
          setTokenErrorMessage(err.message);
          if (err.unavailable) {
            setIsFeatureUnavailable(true);
          }
        } else {
          setTokenErrorMessage(t('app.iosShortcutTokenError'));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsMintingToken(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [variant, fetchToken, t]);

  const handleToggleOpen = useCallback(() => {
    setIsOpen((prev) => {
      const next = !prev;
      if (next && !shortcutToken && !isMintingToken && !isFeatureUnavailable) {
        void mintToken();
      }
      return next;
    });
  }, [shortcutToken, isMintingToken, isFeatureUnavailable, mintToken]);

  const handleCopyText = useCallback(
    async (field: 'url' | 'header' | 'token', value: string) => {
      if (!value) return;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(value);
        } else {
          const textarea = document.createElement('textarea');
          textarea.value = value;
          textarea.setAttribute('readonly', '');
          textarea.style.position = 'fixed';
          textarea.style.opacity = '0';
          document.body.appendChild(textarea);
          textarea.select();
          document.execCommand('copy');
          document.body.removeChild(textarea);
        }
        setCopiedField(field);
        window.setTimeout(() => {
          setCopiedField((current) => (current === field ? null : current));
        }, 2000);
      } catch {
        // Ignore clipboard failures in restricted environments
      }
    },
    [],
  );

  const resolvedEndpointUrl = resolveShortcutEndpointUrl(shortcutEndpointUrl);

  const guideBody = (
    <div className="space-y-2.5 text-xs">
      {variant === 'inline' && (
        <div>
          <h3 className="font-display font-bold text-xs" style={{ color: 'var(--text-primary)' }}>
            {t('app.iosShortcutGuideTitle')}
          </h3>
          <p className="text-[11px] leading-snug mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            {t('app.iosShortcutGuideSubtitle')}
          </p>
        </div>
      )}

      <div className="space-y-2">
        <div
          className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 border"
          style={{
            borderColor: 'var(--border-subtle)',
            backgroundColor: 'var(--surface-sunken, rgba(0,0,0,0.03))',
          }}
        >
          <div className="min-w-0">
            <div
              className="text-[10px] font-semibold uppercase tracking-wide"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {t('app.iosShortcutUrlLabel')}
            </div>
            <code
              className="block text-[11px] font-mono truncate"
              style={{ color: 'var(--text-primary)' }}
            >
              {resolvedEndpointUrl}
            </code>
          </div>
          <button
            type="button"
            data-ios-shortcut-copy="url"
            onClick={() => void handleCopyText('url', resolvedEndpointUrl)}
            className="ab-btn ab-btn-secondary text-[11px] h-8 px-2.5 shrink-0 inline-flex items-center gap-1"
          >
            {copiedField === 'url' ? (
              <Check className="w-3.5 h-3.5 text-emerald-500" aria-hidden="true" />
            ) : (
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{t(copiedField === 'url' ? 'common.copied' : 'common.copy')}</span>
          </button>
        </div>

        <div
          className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 border"
          style={{
            borderColor: 'var(--border-subtle)',
            backgroundColor: 'var(--surface-sunken, rgba(0,0,0,0.03))',
          }}
        >
          <div className="min-w-0">
            <div
              className="text-[10px] font-semibold uppercase tracking-wide"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {t('app.iosShortcutHeaderLabel')}
            </div>
            <code
              className="block text-[11px] font-mono truncate"
              style={{ color: 'var(--text-primary)' }}
            >
              {IOS_SHORTCUT_TOKEN_HEADER}
            </code>
          </div>
          <button
            type="button"
            data-ios-shortcut-copy="header"
            onClick={() => void handleCopyText('header', IOS_SHORTCUT_TOKEN_HEADER)}
            className="ab-btn ab-btn-secondary text-[11px] h-8 px-2.5 shrink-0 inline-flex items-center gap-1"
          >
            {copiedField === 'header' ? (
              <Check className="w-3.5 h-3.5 text-emerald-500" aria-hidden="true" />
            ) : (
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{t(copiedField === 'header' ? 'common.copied' : 'common.copy')}</span>
          </button>
        </div>

        <div
          className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 border"
          style={{
            borderColor: 'var(--border-subtle)',
            backgroundColor: 'var(--surface-sunken, rgba(0,0,0,0.03))',
          }}
        >
          <div className="min-w-0">
            <div
              className="text-[10px] font-semibold uppercase tracking-wide"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {t('app.iosShortcutTokenLabel')}
            </div>
            <code
              data-ios-shortcut-token-status={
                isFeatureUnavailable ? 'unavailable' : tokenErrorMessage ? 'error' : 'ready'
              }
              className="block text-[11px] font-mono truncate"
              style={{
                color: tokenErrorMessage
                  ? 'var(--text-danger, #dc2626)'
                  : 'var(--text-primary)',
              }}
            >
              {isMintingToken
                ? t('app.iosShortcutTokenLoading')
                : tokenErrorMessage
                  ? tokenErrorMessage
                  : shortcutToken}
            </code>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {isFeatureUnavailable ? null : tokenErrorMessage ? (
              <button
                type="button"
                data-ios-shortcut-retry="true"
                onClick={() => void mintToken()}
                disabled={isMintingToken}
                className="ab-btn ab-btn-secondary text-[11px] h-8 px-2.5 shrink-0"
              >
                {t('common.retry')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  data-ios-shortcut-copy="token"
                  onClick={() => void handleCopyText('token', shortcutToken)}
                  disabled={!shortcutToken || isMintingToken}
                  className="ab-btn ab-btn-secondary text-[11px] h-8 px-2.5 shrink-0 inline-flex items-center gap-1"
                >
                  {copiedField === 'token' ? (
                    <Check className="w-3.5 h-3.5 text-emerald-500" aria-hidden="true" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>{t(copiedField === 'token' ? 'common.copied' : 'common.copy')}</span>
                </button>
                <button
                  type="button"
                  data-ios-shortcut-refresh="true"
                  onClick={() => void mintToken()}
                  disabled={isMintingToken}
                  aria-label={t('common.refresh')}
                  title={t('common.refresh')}
                  className="w-8 h-8 rounded-lg flex items-center justify-center transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${isMintingToken ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      <ol
        className="list-decimal list-inside space-y-1 text-[11px] leading-snug"
        style={{ color: 'var(--text-secondary)' }}
      >
        <li>{t('app.iosShortcutStep1')}</li>
        <li>{t('app.iosShortcutStep2')}</li>
        <li>{t('app.iosShortcutStep3')}</li>
      </ol>

      <details
        data-ios-shortcut-advanced="true"
        className="rounded-lg border px-2.5 py-2 text-[11px]"
        style={{
          borderColor: 'var(--border-subtle)',
          backgroundColor: 'var(--surface-sunken, rgba(0,0,0,0.03))',
        }}
      >
        <summary
          className="cursor-pointer font-medium select-none"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t('app.iosShortcutAdvancedSummary')}
        </summary>
        <p className="mt-1.5 leading-snug" style={{ color: 'var(--text-tertiary)' }}>
          {t('app.iosShortcutAdvancedBody')}
        </p>
      </details>
    </div>
  );

  if (variant === 'inline') {
    return guideBody;
  }

  return (
    <div
      className="p-4 space-y-3"
      style={{ borderColor: 'var(--border)' }}
      data-testid="ios-shortcut-tools-card"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Sparkles
            className="w-5 h-5 shrink-0"
            style={{ color: isConnected ? 'var(--accent)' : 'var(--text-tertiary)' }}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <p
              className="font-display text-sm font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('app.iosShortcutGuideTitle')}
            </p>
            <p className="text-xs truncate" style={{ color: 'var(--text-tertiary)' }}>
              {t('app.iosShortcutGuideSubtitle')}
            </p>
          </div>
        </div>

        <button
          type="button"
          data-ios-shortcut-toggle="true"
          aria-expanded={isOpen}
          aria-controls={panelId}
          onClick={handleToggleOpen}
          className="ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0 inline-flex items-center gap-1.5"
        >
          <span>{t('app.iosShortcutSetupAction')}</span>
          {isOpen ? (
            <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
          ) : (
            <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
          )}
        </button>
      </div>

      {isOpen && (
        <div
          id={panelId}
          data-ios-shortcut-guide="true"
          className="pt-3 border-t"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          {guideBody}
        </div>
      )}
    </div>
  );
};
