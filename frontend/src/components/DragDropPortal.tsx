import React from 'react';
import { m, AnimatePresence } from 'framer-motion';
import { Upload } from 'lucide-react';
import { useTranslation } from '../i18n';

interface DragDropPortalProps {
  isDragging: boolean;
  targetCount?: number;
}

export const DragDropPortal: React.FC<DragDropPortalProps> = ({ isDragging, targetCount = 0 }) => {
  const { t } = useTranslation();

  return (
    <AnimatePresence>
      {isDragging && (
        <m.div
          data-testid="drag-drop-portal"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
          className="fixed inset-0 z-50 pointer-events-none"
        >
          {/* Non-occluding inset viewport accent frame */}
          <div
            data-testid="drag-drop-frame"
            aria-hidden="true"
            className="fixed inset-2 rounded-xl border-2 pointer-events-none"
            style={{ borderColor: 'color-mix(in srgb, var(--accent) 60%, transparent)' }}
          />

          {/* Compact floating bottom status pill */}
          <div className="fixed bottom-6 left-1/2 -translate-x-1/2 pointer-events-none max-w-[calc(100vw-2rem)]">
            <m.div
              data-testid="drag-drop-pill"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.15 }}
              className="inline-flex items-center gap-2.5 px-4 py-2 rounded-full shadow-md"
              style={{
                background: 'var(--surface)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
            >
              <Upload className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span className="text-xs sm:text-sm font-medium whitespace-nowrap">
                {t('fileTransfer.dragOverlayTitle')}
              </span>
              {targetCount > 0 && (
                <span
                  className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold whitespace-nowrap"
                  style={{
                    background: 'var(--accent-soft)',
                    color: 'var(--accent)',
                  }}
                >
                  {t('fileTransfer.selectedCount', { count: targetCount })}
                </span>
              )}
            </m.div>
          </div>
        </m.div>
      )}
    </AnimatePresence>
  );
};
