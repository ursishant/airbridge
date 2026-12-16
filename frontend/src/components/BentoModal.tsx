import React from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X } from 'lucide-react';

export interface BentoModalProps {
  isOpen: boolean;
  onClose: () => void;
  children: React.ReactNode;
  panelClassName?: string;
  modalKey?: string;
}

export const BentoModal: React.FC<BentoModalProps> = ({
  isOpen,
  onClose,
  children,
  panelClassName = 'max-w-md p-6 sm:p-7 transition-colors',
  modalKey = 'bento',
}) => {
  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          key={`${modalKey}-backdrop`}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
          className="bento-modal-backdrop z-50 flex items-center justify-center p-4"
          onClick={onClose}
        >
          <motion.div
            key={`${modalKey}-modal`}
            initial={{ opacity: 0, scale: 0.96, filter: 'blur(4px)', y: 6 }}
            animate={{ opacity: 1, scale: 1, filter: 'blur(0px)', y: 0 }}
            exit={{ opacity: 0, scale: 0.97, filter: 'blur(3px)', y: 4 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className={`bento-modal ${panelClassName}`.trim()}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Close Button */}
            <button
              type="button"
              onClick={onClose}
              className="apple-press absolute top-4 right-4 w-8 h-8 rounded-full bg-black/[0.05] dark:bg-white/[0.08] hover:bg-black/[0.1] dark:hover:bg-white/[0.14] text-[#64748B] dark:text-[#94A3B8] flex items-center justify-center transition-colors"
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>

            {children}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
