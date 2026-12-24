import React from 'react';
import { m, AnimatePresence } from 'framer-motion';
import type { ToastInfo } from '../hooks/useWebSocket';

interface HeaderToastStackProps {
  visibleToasts: readonly ToastInfo[];
  isDark: boolean;
  ariaLabel: string;
  toastIcon: Record<ToastInfo['type'], React.ReactNode>;
}

export const HeaderToastStack: React.FC<HeaderToastStackProps> = ({
  visibleToasts,
  isDark,
  ariaLabel,
  toastIcon,
}) => (
  <div
    role="region"
    aria-label={ariaLabel}
    data-testid="header-toast-stack"
    className="mt-2 flex flex-col items-center gap-1.5 w-full max-w-md pointer-events-none"
  >
    <AnimatePresence initial={false}>
      {visibleToasts.map((item, idx) => (
        <m.div
          key={item.id ?? `${item.type}-${idx}-${item.message}`}
          initial={{ opacity: 0, y: -6, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: -4, scale: 0.97 }}
          transition={{ duration: 0.16, ease: 'easeOut' }}
          data-testid="toast-stack-pill"
          className={`pointer-events-auto max-w-full rounded-full px-3.5 py-1.5 shadow-lg flex items-center gap-2.5 text-xs border ${
            isDark
              ? 'bg-[#18181B]/95 text-[#FAFAFA] border-white/15'
              : 'bg-[#111827]/95 text-[#FAFAFA] border-black/15'
          }`}
        >
          {toastIcon[item.type]}
          <span className="font-medium truncate min-w-0">{item.message}</span>
          {item.actionLabel && item.onAction && (
            <button
              type="button"
              onClick={item.onAction}
              className="apple-press ab-focus-inset shrink-0 min-h-[28px] px-3 py-1 rounded-full text-[11px] font-semibold transition-opacity hover:opacity-90 bg-white text-[#111827]"
            >
              {item.actionLabel}
            </button>
          )}
        </m.div>
      ))}
    </AnimatePresence>
  </div>
);
