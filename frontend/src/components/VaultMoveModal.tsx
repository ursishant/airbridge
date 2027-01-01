import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ChevronRight,
  Folder,
  FolderInput,
  Loader2,
  RotateCw,
  X,
} from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { LiveStatusRegion } from './LiveStatusRegion';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { useTranslation, getFallbackLang } from '../i18n';
import {
  getParentVaultDir,
  getVaultBreadcrumbs,
  getVaultItemRelPath,
  isSameOrDescendantPath,
  normalizeVaultDir,
} from '../utils/vaultExplorer';
import { fetchVaultDirectoryListing, moveVaultItemRequest } from '../utils/vaultExplorerActions';
import type { VaultFileItem } from '../hooks/useVaultFiles';

export interface VaultMoveTargetItem {
  relPath: string;
  name: string;
  isDirectory: boolean;
}

export interface VaultMoveModalProps {
  items: VaultMoveTargetItem[];
  currentDir: string;
  onMoved: (targetDir: string, movedCount: number) => void;
  onPartialMoved?: (targetDir: string, movedItems: VaultMoveTargetItem[]) => void;
  onClose: () => void;
}

export const VaultMoveModal: React.FC<VaultMoveModalProps> = ({
  items,
  currentDir,
  onMoved,
  onPartialMoved,
  onClose,
}) => {
  const { t, locale } = useTranslation();
  const [browseDir, setBrowseDir] = useState<string>(() => normalizeVaultDir(currentDir));
  const [folders, setFolders] = useState<VaultFileItem[]>([]);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [loadError, setLoadError] = useState('');
  const [loadErrorIsServer, setLoadErrorIsServer] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [hasNavigated, setHasNavigated] = useState(false);
  const [isMoving, setIsMoving] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [errorIsServer, setErrorIsServer] = useState(false);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const folderListRef = useRef<HTMLDivElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);
  const currentLoadKey = `${browseDir}::${loadAttempt}`;
  const isLoading = loadedKey !== currentLoadKey;

  const navigateToDir = useCallback(
    (nextDir: string) => {
      const normalized = normalizeVaultDir(nextDir);
      if (normalized === browseDir) return;
      setHasNavigated(true);
      setLoadError('');
      setLoadErrorIsServer(false);
      setErrorMsg('');
      setErrorIsServer(false);
      titleRef.current?.focus({ preventScroll: true });
      setBrowseDir(normalized);
    },
    [browseDir]
  );

  const handleRetryLoad = useCallback(() => {
    setHasNavigated(true);
    setLoadError('');
    setLoadErrorIsServer(false);
    setLoadAttempt((prev) => prev + 1);
  }, []);

  useFocusTransition({
    transitionKey: loadedKey,
    enabled: loadedKey !== null && hasNavigated && !isLoading,
    resolveTarget: () =>
      folderListRef.current?.querySelector<HTMLElement>('button:not([disabled])') ??
      titleRef.current,
    fallbackTarget: () => confirmBtnRef.current,
  });

  useEffect(() => {
    const controller = new AbortController();
    const targetDir = browseDir;
    const targetKey = `${targetDir}::${loadAttempt}`;
    const run = async () => {
      try {
        const result = await fetchVaultDirectoryListing(targetDir, controller.signal);
        if (controller.signal.aborted) return;
        if (!result.ok) {
          setFolders([]);
          setLoadError(result.error || t('fileTransfer.vaultLoadErrorTitle'));
          setLoadErrorIsServer(Boolean(result.error));
          setLoadedKey(targetKey);
          return;
        }
        setFolders(result.files.filter((entry) => Boolean(entry.isDirectory)));
        setLoadError('');
        setLoadErrorIsServer(false);
        setErrorMsg('');
        setErrorIsServer(false);
        setLoadedKey(targetKey);
      } catch {
        if (!controller.signal.aborted) {
          setFolders([]);
          setLoadError(t('fileTransfer.vaultLoadErrorTitle'));
          setLoadErrorIsServer(false);
          setLoadedKey(targetKey);
        }
      }
    };
    void run();
    return () => controller.abort();
  }, [browseDir, loadAttempt, t]);

  const isTargetForbidden = useCallback(
    (candidateDir: string): boolean => {
      const normCandidate = normalizeVaultDir(candidateDir);
      return items.some(
        (item) => item.isDirectory && isSameOrDescendantPath(item.relPath, normCandidate)
      );
    },
    [items]
  );

  const isNoOpDestination = normalizeVaultDir(browseDir) === normalizeVaultDir(currentDir);
  const canMoveHere = !isMoving && !loadError && !isNoOpDestination && !isTargetForbidden(browseDir);

  const handleConfirmMove = async () => {
    if (!canMoveHere) return;
    setIsMoving(true);
    setErrorMsg('');
    setErrorIsServer(false);
    const movedItems: VaultMoveTargetItem[] = [];
    try {
      for (const item of items) {
        const res = await moveVaultItemRequest(item.relPath, browseDir);
        if (!res.ok) {
          const rawError = res.error || t('fileTransfer.moveFailed');
          if (movedItems.length > 0) {
            setErrorMsg(
              t('fileTransfer.movePartialError', {
                count: movedItems.length,
                error: rawError,
              })
            );
            setErrorIsServer(false);
            onPartialMoved?.(browseDir, movedItems);
          } else {
            setErrorMsg(rawError);
            setErrorIsServer(Boolean(res.error));
          }
          return;
        }
        movedItems.push(item);
      }
      onMoved(browseDir, movedItems.length);
    } finally {
      setIsMoving(false);
    }
  };

  const breadcrumbs = getVaultBreadcrumbs(browseDir, t('fileTransfer.sharedVault'));
  const titleText =
    items.length === 1
      ? t('fileTransfer.moveModalTitleSingle', { name: items[0].name })
      : t('fileTransfer.moveModalTitleMany', { count: items.length });

  return (
    <AccessibleModal
      isOpen
      onClose={() => {
        if (!isMoving) onClose();
      }}
      ariaLabelledBy="vault-move-modal-title"
      className="w-full max-w-md rounded-2xl p-5 shadow-2xl space-y-4"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            <FolderInput className="w-4 h-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h3
              ref={titleRef}
              id="vault-move-modal-title"
              tabIndex={-1}
              className="font-display text-sm font-bold truncate focus:outline-none"
              style={{ color: 'var(--text-primary)' }}
            >
              {titleText}
            </h3>
            <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              {t('fileTransfer.moveModalHint')}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            if (!isMoving) onClose();
          }}
          disabled={isMoving}
          className="w-8 h-8 rounded-lg flex items-center justify-center transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.08]"
          style={{ color: 'var(--text-tertiary)' }}
          aria-label={t('common.close')}
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      {/* Breadcrumb bar inside Move picker */}
      <nav
        aria-label={t('fileTransfer.breadcrumbsAria')}
        className="flex items-center gap-1 flex-wrap px-2.5 py-2 rounded-xl text-xs"
        style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
      >
        {browseDir && (
          <button
            type="button"
            onClick={() => navigateToDir(getParentVaultDir(browseDir))}
            className="inline-flex items-center justify-center w-6 h-6 rounded-md hover:bg-black/[0.06] dark:hover:bg-white/[0.08] me-1"
            style={{ color: 'var(--text-secondary)' }}
            aria-label={t('fileTransfer.parentFolder')}
          >
            <ArrowLeft className="w-3.5 h-3.5 rtl:rotate-180" aria-hidden="true" />
          </button>
        )}
        <ol className="flex items-center gap-1 flex-wrap min-w-0">
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1;
            return (
              <li key={crumb.path || 'root'} className="flex items-center gap-1 min-w-0">
                {idx > 0 && (
                  <ChevronRight
                    className="w-3 h-3 shrink-0 rtl:rotate-180"
                    style={{ color: 'var(--text-tertiary)' }}
                    aria-hidden="true"
                  />
                )}
                {isLast ? (
                  <span
                    aria-current="page"
                    className="px-1.5 py-0.5 rounded-md truncate max-w-[140px] font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {crumb.label}
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => navigateToDir(crumb.path)}
                    className="px-1.5 py-0.5 rounded-md truncate max-w-[140px] font-medium transition-colors hover:underline"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {crumb.label}
                  </button>
                )}
              </li>
            );
          })}
        </ol>
      </nav>

      {/* Folder list */}
      <div
        ref={folderListRef}
        className="rounded-xl max-h-56 overflow-y-auto"
        style={{ border: '1px solid var(--border)' }}
        data-testid="vault-move-folder-list"
      >
        <LiveStatusRegion
          politeness="assertive"
          active={Boolean(loadError)}
          data-testid="vault-move-load-error"
          className="py-6 px-4 flex flex-col items-center justify-center gap-2.5 text-center"
        >
          {loadError ? (
            <>
              <div
                className="flex items-center gap-1.5 text-xs"
                style={{ color: 'var(--status-danger-text)' }}
              >
                <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span lang={loadErrorIsServer ? getFallbackLang(locale, true) : undefined}>
                  {loadError}
                </span>
              </div>
              <button
                type="button"
                data-testid="vault-move-retry-btn"
                onClick={handleRetryLoad}
                className="ab-btn ab-btn-ghost h-8 px-3 text-xs inline-flex items-center gap-1.5"
              >
                <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('common.retry')}</span>
              </button>
            </>
          ) : null}
        </LiveStatusRegion>
        <LiveStatusRegion
          politeness="polite"
          active={isLoading || (!loadError && folders.length === 0)}
          data-testid="vault-move-folder-status"
          className={
            isLoading
              ? 'py-8 flex items-center justify-center gap-2 text-xs'
              : 'py-8 text-center text-xs'
          }
          style={{ color: 'var(--text-tertiary)' }}
        >
          {isLoading ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              <span>{t('fileTransfer.vaultLoading')}</span>
            </>
          ) : folders.length === 0 ? (
            t('fileTransfer.noSubfoldersHere')
          ) : null}
        </LiveStatusRegion>
        {!isLoading && !loadError && folders.length > 0 && (
          <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
            {folders.map((folder) => {
              const relPath = getVaultItemRelPath(folder, browseDir);
              const disabled = isTargetForbidden(relPath);
              return (
                <button
                  key={relPath}
                  type="button"
                  disabled={disabled}
                  onClick={() => navigateToDir(relPath)}
                  className="w-full px-3 py-2.5 flex items-center justify-between gap-2 text-start text-xs transition-colors hover:bg-black/[0.03] dark:hover:bg-white/[0.04] disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <Folder className="w-4 h-4 text-amber-500 shrink-0" aria-hidden="true" />
                    <span className="font-medium truncate" style={{ color: 'var(--text-primary)' }}>
                      {folder.name}
                    </span>
                  </span>
                  <ChevronRight
                    className="w-3.5 h-3.5 shrink-0 rtl:rotate-180"
                    style={{ color: 'var(--text-tertiary)' }}
                    aria-hidden="true"
                  />
                </button>
              );
            })}
          </div>
        )}
      </div>

      <LiveStatusRegion
        politeness="assertive"
        active={Boolean(errorMsg)}
        lang={errorIsServer ? getFallbackLang(locale, true) : undefined}
        data-testid="vault-move-error"
        className="text-xs px-3 py-2 rounded-lg bg-rose-500/10"
        style={{ color: 'var(--status-danger-text)' }}
      >
        {errorMsg}
      </LiveStatusRegion>

      <div className="flex items-center justify-end gap-2 pt-1">
        <button
          type="button"
          onClick={onClose}
          disabled={isMoving}
          className="ab-btn ab-btn-ghost h-9 px-3.5 text-xs"
        >
          {t('common.cancel')}
        </button>
        <button
          ref={confirmBtnRef}
          type="button"
          data-testid="vault-move-confirm-btn"
          onClick={() => void handleConfirmMove()}
          disabled={!canMoveHere}
          className="ab-btn ab-btn-primary h-9 px-4 text-xs disabled:opacity-50"
        >
          {isMoving ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <FolderInput className="w-3.5 h-3.5" aria-hidden="true" />
          )}
          <span>{t('fileTransfer.moveHere')}</span>
        </button>
      </div>
    </AccessibleModal>
  );
};
