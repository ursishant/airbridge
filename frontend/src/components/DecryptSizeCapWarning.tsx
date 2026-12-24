import React from 'react';
import { Download } from 'lucide-react';
import { formatByteCount } from '../utils/formatDuration';

export interface DecryptSizeCapWarningProps {
  fileSize: number;
  limitBytes: number;
  onDownloadRaw: () => void;
  onCancel?: () => void;
  cancelLabel?: string;
  disabled?: boolean;
  variant: 'modal' | 'card';
  containerTestId?: string;
  buttonTestId?: string;
  children?: React.ReactNode;
}

export const DecryptSizeCapWarning: React.FC<DecryptSizeCapWarningProps> = ({
  fileSize,
  limitBytes,
  onDownloadRaw,
  onCancel,
  cancelLabel = 'Cancel',
  disabled = false,
  variant,
  containerTestId,
  buttonTestId,
  children,
}) => {
  const isModal = variant === 'modal';
  const cardBg = isModal ? 'var(--surface-alt)' : 'var(--surface)';

  return (
    <div
      className={isModal ? 'space-y-4' : 'flex flex-col gap-3 text-center'}
      data-testid={containerTestId}
    >
      <div
        className={`rounded-xl p-3.5 text-xs space-y-1.5${isModal ? '' : ' text-start'}`}
        style={{ background: cardBg, border: '1px solid var(--border)' }}
      >
        <p className="font-semibold" style={{ color: 'var(--text-primary)' }}>
          File exceeds browser memory limit for in-browser decryption
        </p>
        <p style={{ color: 'var(--text-secondary)' }}>
          This browser does not support streaming decrypted files directly to disk. Decrypting a{' '}
          {formatByteCount(fileSize)} file in memory exceeds the {formatByteCount(limitBytes)} safe
          cap and could crash the tab. Download the raw encrypted <code>.abenc</code> file instead,
          or open AirBridge in a Chromium browser.
        </p>
      </div>

      {isModal ? (
        <div className="flex items-center justify-end gap-2">
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              className="ab-btn ab-btn-ghost h-9 px-3 text-xs"
            >
              {cancelLabel}
            </button>
          )}
          <button
            type="button"
            disabled={disabled}
            onClick={onDownloadRaw}
            className="ab-btn ab-btn-success h-9 px-4 text-xs"
            data-testid={buttonTestId}
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download raw .abenc file</span>
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={disabled}
          onClick={onDownloadRaw}
          className="ab-btn ab-btn-success w-full h-11 text-sm disabled:opacity-50"
          data-testid={buttonTestId}
        >
          <Download className="w-4 h-4" />
          <span>Download raw .abenc file</span>
        </button>
      )}

      {children}
    </div>
  );
};
