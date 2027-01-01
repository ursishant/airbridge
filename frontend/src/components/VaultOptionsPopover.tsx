import React, { useId, useMemo } from 'react';
import { m } from 'framer-motion';
import {
  Download,
  FolderOpen,
  Zap,
  ChevronDown,
  Check,
  Filter,
  AlertCircle,
} from 'lucide-react';
import type { CollisionPolicy, ServerInfo } from '../hooks/useWebSocket';
import type { FolderExcludeControl } from '../hooks/useFolderExcludePrefs';
import {
  EXCLUDE_PRESET_PATTERNS,
  MAX_EXCLUDE_PATTERNS,
  validateFolderExcludePrefs,
} from '../utils/excludePatterns';
import { LazyShareLinkModal, createPrefetchHandlers } from '../utils/lazyRegistry';
import { supportsServiceWorkerStream } from '../utils/downloadCapabilities';
import { useTranslation } from '../i18n';

const VAULT_MENU_ROW_CLASS =
  'w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs font-medium text-start transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.05]';
const VAULT_MENU_BETWEEN_CLASS =
  'w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs font-medium text-start transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.05]';

export interface VaultOptionsPopoverProps {
  serverInfo?: ServerInfo | null;
  isWindows: boolean;
  isMobile: boolean;
  isIos: boolean;
  canRevealInFileManager: boolean;
  canUpdateRoomSettings: boolean;
  hasUpdateRoomSettings: boolean;
  autoReceiveDrops: boolean;
  collisionPolicy: CollisionPolicy;
  isUpdatingPolicy: boolean;
  mobileTurboParallel: boolean;
  onClose: () => void;
  onOpenReceiveLink: () => void;
  onOpenInFinder: () => void;
  onToggleAutoReceiveDrops: () => void;
  onCollisionPolicyChange: (policy: CollisionPolicy) => void;
  onToggleMobileTurboParallel: () => void;
  folderExcludeControl?: FolderExcludeControl;
  children?: React.ReactNode;
}

export const VaultOptionsPopover: React.FC<VaultOptionsPopoverProps> = ({
  serverInfo,
  isWindows,
  isMobile,
  isIos,
  canRevealInFileManager,
  canUpdateRoomSettings,
  hasUpdateRoomSettings,
  autoReceiveDrops,
  collisionPolicy,
  isUpdatingPolicy,
  mobileTurboParallel,
  onClose,
  onOpenReceiveLink,
  onOpenInFinder,
  onToggleAutoReceiveDrops,
  onCollisionPolicyChange,
  onToggleMobileTurboParallel,
  folderExcludeControl,
  children,
}) => {
  const { t } = useTranslation();
  const customExcludeInputId = useId();
  const customExcludeErrorId = useId();

  const excludeValidation = useMemo(
    () => (folderExcludeControl ? validateFolderExcludePrefs(folderExcludeControl.prefs) : null),
    [folderExcludeControl],
  );
  const activeFilterCount =
    (excludeValidation?.activePatterns.length ?? 0) +
    (folderExcludeControl?.prefs.useGitignore ? 1 : 0);
  const hasInvalidPatterns = Boolean(
    excludeValidation && excludeValidation.invalidCustomPatterns.length > 0,
  );
  const hasLimitExceeded = Boolean(excludeValidation?.limitExceeded);
  const hasExcludeValidationError = hasInvalidPatterns || hasLimitExceeded;

  return (
    <m.div
      initial={{ opacity: 0, y: 4, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 2, scale: 0.98 }}
      transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
      className="absolute end-0 mt-1.5 w-72 max-w-[calc(100vw-2rem)] rounded-xl border shadow-xl z-30 overflow-hidden"
      style={{
        background: 'var(--surface)',
        borderColor: 'var(--border)',
      }}
    >
      <div className="p-1 space-y-0.5">
        <button
          type="button"
          onClick={() => {
            onClose();
            onOpenReceiveLink();
          }}
          {...createPrefetchHandlers(LazyShareLinkModal.preload)}
          className={VAULT_MENU_ROW_CLASS}
          style={{ color: 'var(--text-primary)' }}
          title={t('shareLink.receiveTitle')}
        >
          <Download className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-tertiary)' }} />
          <span>{t('fileTransfer.receiveLink')}</span>
        </button>

        {canRevealInFileManager && (
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenInFinder();
            }}
            className={VAULT_MENU_ROW_CLASS}
            style={{ color: 'var(--text-primary)' }}
            title={
              isWindows || serverInfo?.isWindows
                ? t('fileTransfer.revealInExplorer')
                : t('fileTransfer.revealInFinder')
            }
          >
            <FolderOpen className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-tertiary)' }} />
            <span>
              {isWindows || serverInfo?.isWindows
                ? t('fileTransfer.explorer')
                : t('fileTransfer.finder')}
            </span>
          </button>
        )}
      </div>

      <div className="border-t p-1 space-y-0.5" style={{ borderColor: 'var(--border)' }}>
        <button
          type="button"
          onClick={onToggleAutoReceiveDrops}
          aria-pressed={autoReceiveDrops}
          className={VAULT_MENU_BETWEEN_CLASS}
          style={{ color: 'var(--text-primary)' }}
          title={t('fileTransfer.autoSaveTitle')}
        >
          <span className="inline-flex items-center gap-2.5 min-w-0">
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                autoReceiveDrops ? 'bg-emerald-500' : 'bg-zinc-400'
              }`}
            />
            <span className="truncate">
              {autoReceiveDrops ? t('fileTransfer.autoSaveOn') : t('fileTransfer.autoSaveOff')}
            </span>
          </span>
          {autoReceiveDrops && (
            <Check className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--success)' }} aria-hidden="true" />
          )}
        </button>

        {serverInfo?.isHost && hasUpdateRoomSettings && canUpdateRoomSettings && (
          <label
            data-testid="collision-policy-control"
            className="relative flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs cursor-pointer transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
            style={{ color: 'var(--text-secondary)' }}
            title={t('fileTransfer.collisionPolicyTitle')}
          >
            <span className="shrink-0" style={{ color: 'var(--text-tertiary)' }}>
              {t('fileTransfer.collisionsLabel')}
            </span>
            <span className="relative inline-flex items-center">
              <select
                aria-label={t('fileTransfer.collisionPolicyAria')}
                data-testid="collision-policy-select"
                value={collisionPolicy}
                disabled={isUpdatingPolicy}
                onChange={(e) => onCollisionPolicyChange(e.target.value as CollisionPolicy)}
                className="appearance-none bg-transparent pe-4 rounded-md font-semibold cursor-pointer text-end"
                style={{ color: 'var(--text-primary)' }}
              >
                <option value="auto_suffix">{t('fileTransfer.collisionAutoSuffix')}</option>
                <option value="overwrite">{t('fileTransfer.collisionOverwrite')}</option>
                <option value="skip">{t('fileTransfer.collisionSkip')}</option>
              </select>
              <ChevronDown
                className="pointer-events-none w-3.5 h-3.5 absolute end-0"
                style={{ color: 'var(--text-tertiary)' }}
              />
            </span>
          </label>
        )}

        {isMobile && !isIos && (() => {
          const canSwStream = supportsServiceWorkerStream();
          const modeTooltip = canSwStream
            ? t('fileTransfer.mobileDownloadModeSwTitle')
            : t('fileTransfer.mobileDownloadModeBlobTitle');
          return (
            <button
              type="button"
              onClick={onToggleMobileTurboParallel}
              aria-pressed={mobileTurboParallel}
              className={VAULT_MENU_BETWEEN_CLASS}
              style={{ color: mobileTurboParallel ? 'var(--accent)' : 'var(--text-primary)' }}
              title={modeTooltip}
            >
              <span className="inline-flex items-center gap-2.5">
                <Zap className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {mobileTurboParallel
                    ? t('fileTransfer.fastDownloads')
                    : t('fileTransfer.browserDownload')}
                </span>
              </span>
              {mobileTurboParallel && <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
            </button>
          );
        })()}

        {children}
      </div>

      {folderExcludeControl && (
        <div
          data-testid="folder-exclusions-section"
          className="border-t p-2.5 space-y-2"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <span
              className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide"
              style={{ color: 'var(--text-secondary)' }}
            >
              <Filter className="w-3 h-3 shrink-0" aria-hidden="true" />
              <span>{t('fileTransfer.folderExclusionsTitle')}</span>
            </span>
            {activeFilterCount > 0 && (
              <span
                className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-full"
                style={{
                  background: 'var(--surface-alt)',
                  color: 'var(--text-secondary)',
                }}
              >
                {activeFilterCount}
              </span>
            )}
          </div>

          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('fileTransfer.folderExclusionsTitle')}>
            {EXCLUDE_PRESET_PATTERNS.map((preset) => {
              const isActive = folderExcludeControl.prefs.presets.includes(preset);
              return (
                <button
                  key={preset}
                  type="button"
                  data-testid={`exclude-preset-${preset}`}
                  aria-pressed={isActive}
                  onClick={() => folderExcludeControl.onTogglePreset(preset)}
                  className="inline-flex items-center gap-1 min-h-[26px] px-2 py-0.5 rounded-md border text-[11px] font-mono transition-colors cursor-pointer"
                  style={
                    isActive
                      ? {
                          background: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                          borderColor: 'color-mix(in srgb, var(--accent) 45%, transparent)',
                          color: 'var(--text-primary)',
                        }
                      : {
                          background: 'var(--surface-alt)',
                          borderColor: 'var(--border)',
                          color: 'var(--text-secondary)',
                        }
                  }
                >
                  {isActive && (
                    <Check
                      className="w-2.5 h-2.5 shrink-0"
                      style={{ color: 'var(--accent)' }}
                      aria-hidden="true"
                    />
                  )}
                  <span>{preset}</span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            data-testid="exclude-gitignore-toggle"
            onClick={folderExcludeControl.onToggleUseGitignore}
            aria-pressed={folderExcludeControl.prefs.useGitignore}
            className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg text-xs font-medium text-start transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
            style={{ color: 'var(--text-primary)' }}
            title={t('fileTransfer.useGitignoreTitle')}
          >
            <span className="inline-flex items-center gap-2 min-w-0">
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  folderExcludeControl.prefs.useGitignore ? 'bg-emerald-500' : 'bg-zinc-400'
                }`}
              />
              <span className="truncate">{t('fileTransfer.useGitignoreLabel')}</span>
            </span>
            {folderExcludeControl.prefs.useGitignore && (
              <Check className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--success)' }} aria-hidden="true" />
            )}
          </button>

          <div className="space-y-1">
            <label
              htmlFor={customExcludeInputId}
              className="block text-[11px] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('fileTransfer.customExcludesLabel')}
            </label>
            <textarea
              id={customExcludeInputId}
              data-testid="exclude-custom-input"
              rows={2}
              value={folderExcludeControl.prefs.customInput}
              onChange={(e) => folderExcludeControl.onChangeCustomInput(e.target.value)}
              placeholder={t('fileTransfer.customExcludesPlaceholder')}
              aria-label={t('fileTransfer.customExcludesAria')}
              aria-invalid={hasExcludeValidationError || undefined}
              aria-describedby={hasExcludeValidationError ? customExcludeErrorId : undefined}
              spellCheck={false}
              className="w-full rounded-lg border px-2 py-1.5 text-[11px] font-mono resize-none leading-snug"
              style={{
                background: 'var(--surface-alt)',
                borderColor: hasExcludeValidationError ? 'var(--danger)' : 'var(--border)',
                color: 'var(--text-primary)',
              }}
            />
            {hasExcludeValidationError && excludeValidation && (
              <p
                id={customExcludeErrorId}
                data-testid="exclude-validation-error"
                role="alert"
                className="flex items-start gap-1 text-[11px] leading-snug"
                style={{ color: 'var(--danger)' }}
              >
                <AlertCircle className="w-3 h-3 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {hasInvalidPatterns
                    ? excludeValidation.invalidCustomPatterns.length === 1
                      ? t('fileTransfer.customExcludesInvalidOne', {
                          error: excludeValidation.invalidCustomPatterns[0].error,
                        })
                      : t('fileTransfer.customExcludesInvalidMany', {
                          count: excludeValidation.invalidCustomPatterns.length.toLocaleString(),
                          error: excludeValidation.invalidCustomPatterns[0].error,
                        })
                    : t('fileTransfer.customExcludesLimitExceeded', {
                        max: MAX_EXCLUDE_PATTERNS.toLocaleString(),
                      })}
                </span>
              </p>
            )}
          </div>
        </div>
      )}
    </m.div>
  );
};
