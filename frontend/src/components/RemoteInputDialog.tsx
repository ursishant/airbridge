import React, { useId, useRef } from 'react';
import { X } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import type { FocusTargetResolver } from '../utils/focusManagement';
import { useTranslation } from '../i18n';

export interface RemoteInputDialogProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  description: string;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  fallbackReturnFocusTarget?: FocusTargetResolver;
  children: React.ReactNode;
}

export const RemoteInputDialog: React.FC<RemoteInputDialogProps> = ({
  isOpen,
  onClose,
  title,
  description,
  initialFocusRef,
  fallbackReturnFocusTarget,
  children,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const descId = useId();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      ariaDescribedBy={descId}
      dismissible={true}
      initialFocusRef={initialFocusRef ?? closeButtonRef}
      fallbackReturnFocusTarget={fallbackReturnFocusTarget}
      className="w-full max-w-4xl max-h-[90vh] flex flex-col p-5 sm:p-6 overflow-hidden"
    >
      <div
        className="flex flex-col flex-1 min-h-0"
        data-testid="remote-input-expanded-modal"
      >
        <div
          className="flex items-start justify-between gap-3 pb-4 border-b shrink-0"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="min-w-0">
            <h2
              id={titleId}
              className="font-display text-lg font-bold tracking-tight truncate"
              style={{ color: 'var(--text-primary)' }}
            >
              {title}
            </h2>
            <p
              id={descId}
              className="text-xs truncate mt-0.5"
              style={{ color: 'var(--text-secondary)' }}
            >
              {description}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span
              className="hidden sm:inline-flex items-center px-3 py-1 rounded-full text-xs font-medium"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
              }}
            >
              {t('tools.inputEscapeToClose')}
            </span>
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onClose}
              aria-label={t('common.close')}
              data-testid="remote-input-expanded-close"
              className="ab-btn ab-btn-ghost h-9 w-9 p-0 justify-center shrink-0"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto pt-4">
          {children}
        </div>
      </div>
    </AccessibleModal>
  );
};

export default RemoteInputDialog;
