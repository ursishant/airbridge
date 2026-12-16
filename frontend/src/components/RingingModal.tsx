import React from 'react';
import { Volume2, CheckCircle } from 'lucide-react';

interface RingingModalProps {
  isOpen: boolean;
  ringSource: string;
  onDismiss: () => void;
}

export const RingingModal: React.FC<RingingModalProps> = ({
  isOpen,
  ringSource,
  onDismiss,
}) => {
  if (!isOpen) return null;

  return (
    <div
      key="ringing-backdrop"
      className="ab-fade-in fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#090C12]/65 backdrop-blur-xl"
    >
      <div
        key="ringing-modal"
        className="ab-modal-in bento-modal max-w-sm border-2 border-red-500/45 p-7 text-center"
      >
        {/* Pulsing Alert Icon */}
        <div
          className="ab-ring-pulse w-20 h-20 mx-auto rounded-3xl bg-red-500/15 text-red-500 flex items-center justify-center mb-4 shadow-sm"
        >
          <Volume2 className="w-10 h-10" />
        </div>

        <h3 className="font-display text-2xl font-extrabold tracking-tight text-[#0F1115] dark:text-[#F3F4F6]">
          Device Alert!
        </h3>
        <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1.5">
          Triggered by <span className="font-semibold text-red-500">{ringSource || 'Remote Device'}</span>
        </p>

        <button
          onClick={onDismiss}
          className="apple-press mt-6 w-full py-3 px-6 rounded-2xl font-bold text-sm bg-red-500 hover:bg-red-600 text-white shadow-lg transition-colors flex items-center justify-center gap-2"
        >
          <CheckCircle className="w-4 h-4" />
          <span>I Found It! (Stop Sound)</span>
        </button>
      </div>
    </div>
  );
};
