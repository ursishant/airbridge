import { serverUrl } from '../utils/serverUrl';
import React, { useState, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { RefreshCw, X, Sparkles } from 'lucide-react';
import confetti from 'canvas-confetti';
import { M3CameraIcon, M3SendIcon } from './M3Icons';
import { getAuthHeaders } from '../utils/device';

interface CameraRapidSnapProps {
  isOpen: boolean;
  onClose: () => void;
  deviceName: string;
  selectedTargetIds?: string[];
  recipientNames?: string[];
  hostLabel?: string;
  showToast: (msg: string) => void;
  confettiEnabled: boolean;
}

function formatRecipientList(names: string[]): string {
  if (names.length === 0) return '';
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
}

export const CameraRapidSnap: React.FC<CameraRapidSnapProps> = ({
  isOpen,
  onClose,
  deviceName,
  selectedTargetIds = [],
  recipientNames = [],
  hostLabel = 'Host',
  showToast,
  confettiEnabled,
}) => {
  const [photoData, setPhotoData] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [isSending, setIsSending] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const hasTargets = selectedTargetIds.length > 0;
  const recipientSummary = formatRecipientList(
    recipientNames.length > 0 ? recipientNames : selectedTargetIds.map(() => 'Selected peer')
  );

  const handleCapture = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = (uploadEvent) => {
        setPhotoData(uploadEvent.target?.result as string);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleSendSnap = async () => {
    if (!photoData) return;

    setIsSending(true);
    try {
      const blob = await (await fetch(photoData)).blob();
      const formData = new FormData();
      const filename = `Snap_${Date.now()}.jpg`;
      formData.append('file', blob, filename);
      formData.append('sender', deviceName);
      if (note) formData.append('note', note);
      if (hasTargets) {
        formData.append('recipients', JSON.stringify(selectedTargetIds));
      }

      const res = await fetch(serverUrl('/api/upload-snap'), {
        method: 'POST',
        headers: getAuthHeaders(),
        body: formData,
      });

      if (res.ok) {
        if (confettiEnabled) {
          confetti({
            particleCount: 40,
            spread: 60,
            origin: { y: 0.7 },
            colors: ['#10B981', '#3B82F6', '#60A5FA'],
          });
        }
        showToast(
          hasTargets
            ? `Photo beamed privately to ${recipientSummary}`
            : `Photo beamed straight to your ${hostLabel} Vault`
        );
        setPhotoData(null);
        setNote('');
        onClose();
      } else {
        showToast('Failed to send photo');
      }
    } catch (e) {
      showToast('Error sending photo');
    } finally {
      setIsSending(false);
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div 
          key="snap-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
          className="bento-modal-backdrop z-50 flex items-center justify-center p-4"
          onClick={onClose}
        >
          <motion.div 
            key="snap-modal"
            initial={{ opacity: 0, scale: 0.96, filter: 'blur(4px)', y: 6 }}
            animate={{ opacity: 1, scale: 1, filter: 'blur(0px)', y: 0 }}
            exit={{ opacity: 0, scale: 0.97, filter: 'blur(3px)', y: 4 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className="bento-modal max-w-md p-6 sm:p-7 transition-colors"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Close Button */}
            <button
              onClick={onClose}
              className="apple-press absolute top-4 right-4 w-8 h-8 rounded-full bg-black/[0.05] dark:bg-white/[0.08] hover:bg-black/[0.1] dark:hover:bg-white/[0.14] text-[#64748B] dark:text-[#94A3B8] flex items-center justify-center transition-colors"
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>

            <div className="text-center mb-5">
              <div className="inline-flex p-3.5 rounded-2xl bg-[#10B981]/15 text-[#10B981] border border-[#10B981]/25 mb-2.5 shadow-sm">
                <M3CameraIcon className="w-7 h-7" />
              </div>
              <h3 className="font-display text-xl font-extrabold tracking-tight text-[#0F1115] dark:text-[#F3F4F6]">
                Continuity Snap
              </h3>
              <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1">
                {hasTargets
                  ? `Snap documents, whiteboards, or receipts and send them privately to ${recipientSummary}.`
                  : `Snap documents, whiteboards, or receipts and beam them straight to your ${hostLabel} Vault.`}
              </p>
            </div>

            {/* Hidden Camera Input */}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={handleCapture}
            />

            {photoData ? (
              <div className="space-y-4">
                <div className="relative max-h-72 rounded-2xl overflow-hidden bg-black/[0.04] dark:bg-white/[0.04] border border-black/[0.08] dark:border-white/[0.08]">
                  <img
                    src={photoData}
                    alt="Snapped"
                    className="w-full h-auto max-h-72 object-contain mx-auto"
                  />
                  <button
                    onClick={() => setPhotoData(null)}
                    className="apple-press absolute top-2 right-2 p-2 rounded-full bg-black/60 text-white hover:bg-black/80 backdrop-blur-sm"
                  >
                    <RefreshCw className="w-4 h-4" />
                  </button>
                </div>

                <input
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Optional label (e.g. Receipt, Passport, Note)..."
                  className="bento-input text-xs px-4 py-2.5 font-sans"
                />

                <div className="flex items-center gap-3">
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    className="bento-btn-secondary flex-1 py-2.5 text-xs"
                  >
                    Retake
                  </button>

                  <button
                    onClick={handleSendSnap}
                    disabled={isSending}
                    className="bento-btn-primary flex-[2] py-2.5 px-5 text-xs sm:text-sm"
                  >
                    {isSending ? (
                      <Sparkles className="w-4 h-4 animate-spin" />
                    ) : (
                      <M3SendIcon className="w-4 h-4" />
                    )}
                    <span>
                      {hasTargets
                        ? `Send to ${selectedTargetIds.length === 1 ? recipientSummary : `${selectedTargetIds.length} peers`}`
                        : 'Beam to Vault'}
                    </span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="py-8 flex flex-col items-center justify-center">
                <button
                  onClick={() => fileInputRef.current?.click()}
                  className="apple-press w-24 h-24 rounded-2xl bg-[#F1F5F9] dark:bg-[#181C26] hover:bg-[#E2E8F0] dark:hover:bg-[#1F2430] border border-[#E2E8F0] dark:border-white/[0.1] flex flex-col items-center justify-center gap-2 text-[#10B981] transition-colors"
                >
                  <M3CameraIcon className="w-8 h-8" />
                  <span className="text-[11px] font-semibold">Snap Now</span>
                </button>
                <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-4 font-medium">
                  Tap to open camera and take picture
                </p>
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
