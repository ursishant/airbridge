import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  X,
  Smartphone,
  Laptop,
  Cable,
  Download,
  Plane,
  Radio,
  Wrench,
  Wifi,
  ShieldAlert,
  GlobeLock,
  ArrowRight,
  RefreshCw,
} from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';

export type OnTheGoTab = 'troubleshoot' | 'install' | 'hotspot' | 'usb';

interface OnTheGoModalProps {
  isOpen: boolean;
  onClose: () => void;
  deferredPrompt: any;
  onInstallPwa: () => void;
  isAndroid: boolean;
  isMac: boolean;
  initialTab?: OnTheGoTab;
  serverInfo?: ServerInfo | null;
  onRetryConnection?: () => void;
}

export const OnTheGoModal: React.FC<OnTheGoModalProps> = ({
  isOpen,
  onClose,
  deferredPrompt,
  onInstallPwa,
  initialTab = 'troubleshoot',
  serverInfo,
  onRetryConnection,
}) => {
  const [activeSubTab, setActiveSubTab] = useState<OnTheGoTab>(initialTab);

  useEffect(() => {
    if (isOpen) {
      setActiveSubTab(initialTab);
    }
  }, [isOpen, initialTab]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose]);

  const hostPort =
    serverInfo?.port ||
    (typeof window !== 'undefined' && window.location.port ? Number(window.location.port) : 3000);
  const httpsPort = serverInfo?.httpsPort || null;
  const hostIp =
    serverInfo?.primaryIp || (typeof window !== 'undefined' ? window.location.hostname : 'localhost');
  const hostAddress = `http://${hostIp}:${hostPort}`;
  const isTroubleshoot = activeSubTab === 'troubleshoot';

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          key="onthego-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
          className="bento-modal-backdrop z-50 flex items-center justify-center p-4"
          onClick={onClose}
        >
          <motion.div
            key="onthego-modal"
            role="dialog"
            aria-modal="true"
            aria-label={isTroubleshoot ? 'Connection Troubleshooter' : 'AirBridge On The Go'}
            initial={{ opacity: 0, scale: 0.96, filter: 'blur(4px)', y: 6 }}
            animate={{ opacity: 1, scale: 1, filter: 'blur(0px)', y: 0 }}
            exit={{ opacity: 0, scale: 0.97, filter: 'blur(3px)', y: 4 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className="bento-modal max-w-xl p-6 sm:p-7 max-h-[90vh] overflow-y-auto transition-colors"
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

            {/* Modal Header */}
            <div className="text-center mb-4">
              <div className="inline-flex p-2.5 rounded-2xl bg-[#0071E3]/15 text-[#0071E3] dark:text-[#38BDF8] mb-1.5 shadow-sm">
                {isTroubleshoot ? <Wrench className="w-5 h-5" /> : <Plane className="w-5 h-5" />}
              </div>
              <h2 className="font-display text-lg sm:text-xl font-extrabold tracking-tight text-[#0F1115] dark:text-[#F3F4F6]">
                {isTroubleshoot ? 'Connection Troubleshooter' : 'AirBridge "On The Go"'}
              </h2>
              <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5">
                {isTroubleshoot
                  ? 'Fix local Wi-Fi or firewall blocks, or switch to Hotspot / USB mode.'
                  : 'Install as native apps and connect anywhere without home Wi-Fi.'}
              </p>
            </div>

            {/* Segmented Control */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1 bg-[#EEF1F5] dark:bg-[#141821] p-1 rounded-xl mb-4 text-xs font-medium border border-[#E2E8F0] dark:border-white/[0.08]">
              <button
                type="button"
                onClick={() => setActiveSubTab('troubleshoot')}
                className={`apple-press relative py-2 px-2.5 rounded-lg transition-colors flex items-center justify-center gap-1.5 ${
                  activeSubTab === 'troubleshoot'
                    ? 'bg-[#111827] text-white dark:bg-[#F8FAFC] dark:text-[#0B0D11] font-semibold'
                    : 'text-[#64748B] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-white'
                }`}
              >
                <Wrench className="w-3.5 h-3.5 shrink-0" />
                <span className="font-display">Troubleshoot</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveSubTab('hotspot')}
                className={`apple-press relative py-2 px-2.5 rounded-lg transition-colors flex items-center justify-center gap-1.5 ${
                  activeSubTab === 'hotspot'
                    ? 'bg-[#111827] text-white dark:bg-[#F8FAFC] dark:text-[#0B0D11] font-semibold'
                    : 'text-[#64748B] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-white'
                }`}
              >
                <Radio className="w-3.5 h-3.5 shrink-0" />
                <span className="font-display">Hotspot Mode</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveSubTab('usb')}
                className={`apple-press relative py-2 px-2.5 rounded-lg transition-colors flex items-center justify-center gap-1.5 ${
                  activeSubTab === 'usb'
                    ? 'bg-[#111827] text-white dark:bg-[#F8FAFC] dark:text-[#0B0D11] font-semibold'
                    : 'text-[#64748B] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-white'
                }`}
              >
                <Cable className="w-3.5 h-3.5 shrink-0" />
                <span className="font-display">USB Cable</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveSubTab('install')}
                className={`apple-press relative py-2 px-2.5 rounded-lg transition-colors flex items-center justify-center gap-1.5 ${
                  activeSubTab === 'install'
                    ? 'bg-[#111827] text-white dark:bg-[#F8FAFC] dark:text-[#0B0D11] font-semibold'
                    : 'text-[#64748B] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-white'
                }`}
              >
                <Download className="w-3.5 h-3.5 shrink-0" />
                <span className="font-display">Install Apps</span>
              </button>
            </div>

            {/* Sub Tab Views */}
            <AnimatePresence mode="wait">
              {activeSubTab === 'troubleshoot' && (
                <motion.div
                  key="troubleshoot-view"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.18 }}
                  className="space-y-3"
                >
                  {/* 1. Same Wi-Fi Check */}
                  <div className="p-3.5 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] space-y-2 text-xs text-[#0F1115] dark:text-[#F3F4F6]">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-bold text-sm">
                        <Wifi className="w-4 h-4 text-[#0071E3] dark:text-[#38BDF8] shrink-0" />
                        <span>1. Confirm Same Wi-Fi Network</span>
                      </div>
                      <span className="text-[11px] font-mono px-2 py-0.5 rounded-md bg-black/[0.05] dark:bg-white/[0.08] text-[#64748B] dark:text-[#94A3B8]">
                        {hostAddress.replace(/^https?:\/\//, '')}
                      </span>
                    </div>
                    <p className="text-[#64748B] dark:text-[#94A3B8]">
                      Make sure both devices are joined to the exact same Wi-Fi network (not Guest Wi-Fi or cellular data) and can open{' '}
                      <span className="font-mono text-[#0F1115] dark:text-[#F3F4F6]">{hostAddress}</span>.
                    </p>
                  </div>

                  {/* 2. Firewall & Port Rules */}
                  <div className="p-3.5 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] space-y-2.5 text-xs text-[#0F1115] dark:text-[#F3F4F6]">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 font-bold text-sm">
                        <ShieldAlert className="w-4 h-4 text-amber-500 shrink-0" />
                        <span>2. Allow AirBridge Through Host Firewall</span>
                      </div>
                      <span className="text-[11px] font-mono px-2 py-0.5 rounded-md bg-amber-500/10 text-amber-600 dark:text-amber-400">
                        TCP {hostPort}{httpsPort ? ` · ${httpsPort}` : ''}
                      </span>
                    </div>

                    <div className="space-y-1.5 bg-white dark:bg-[#181A22] p-3 rounded-xl border border-black/[0.05] dark:border-white/[0.06]">
                      <p>
                        <strong>Windows:</strong> Open <em>Windows Defender Firewall → Allow an app</em> and allow <strong>Node.js</strong> on Private networks, or allow inbound TCP port{' '}
                        <code className="font-mono font-semibold">{hostPort}</code>
                        {httpsPort ? (
                          <>
                            {' '}and <code className="font-mono font-semibold">{httpsPort}</code>
                          </>
                        ) : null}
                        .
                      </p>
                      <p>
                        <strong>macOS:</strong> Open <em>System Settings → Network → Firewall → Options</em> and allow incoming connections for <strong>AirBridge / node</strong>.
                      </p>
                      <p>
                        <strong>Linux:</strong> Run{' '}
                        <code className="font-mono px-1.5 py-0.5 rounded bg-black/[0.05] dark:bg-white/[0.08]">
                          sudo ufw allow {hostPort}/tcp
                        </code>
                        {httpsPort ? (
                          <>
                            {' '}and{' '}
                            <code className="font-mono px-1.5 py-0.5 rounded bg-black/[0.05] dark:bg-white/[0.08]">
                              sudo ufw allow {httpsPort}/tcp
                            </code>
                          </>
                        ) : null}
                        .
                      </p>
                    </div>
                  </div>

                  {/* 3. VPN & AP Isolation */}
                  <div className="p-3.5 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] space-y-1.5 text-xs text-[#0F1115] dark:text-[#F3F4F6]">
                    <div className="flex items-center gap-2 font-bold text-sm">
                      <GlobeLock className="w-4 h-4 text-rose-500 shrink-0" />
                      <span>3. Check VPN &amp; Router AP Isolation</span>
                    </div>
                    <ul className="list-disc pl-4 space-y-1 text-[#64748B] dark:text-[#94A3B8]">
                      <li>
                        Temporarily pause active <strong>VPNs</strong> or enable &ldquo;Allow LAN traffic&rdquo; so local IP packets are not tunneled away.
                      </li>
                      <li>
                        Hotel, campus, and office routers often enable <strong>AP / Client Isolation</strong>, blocking direct device-to-device connections.
                      </li>
                    </ul>
                  </div>

                  {/* 4. Quick Fallback Mode Links */}
                  <div className="p-3.5 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] space-y-2.5 text-xs">
                    <p className="font-semibold text-[#0F1115] dark:text-[#F3F4F6]">
                      Still blocked by your router? Switch to a direct fallback:
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setActiveSubTab('hotspot')}
                        className="apple-press flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-white dark:bg-[#181A22] border border-black/[0.07] dark:border-white/[0.08] hover:border-[#0071E3]/50 transition-colors text-left"
                      >
                        <span className="flex items-center gap-2 font-semibold text-[#0F1115] dark:text-[#F3F4F6]">
                          <Radio className="w-4 h-4 text-[#0071E3] dark:text-[#38BDF8] shrink-0" />
                          <span>Hotspot Mode</span>
                        </span>
                        <ArrowRight className="w-3.5 h-3.5 text-[#64748B] dark:text-[#94A3B8] shrink-0" />
                      </button>

                      <button
                        type="button"
                        onClick={() => setActiveSubTab('usb')}
                        className="apple-press flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-white dark:bg-[#181A22] border border-black/[0.07] dark:border-white/[0.08] hover:border-[#8B5CF6]/50 transition-colors text-left"
                      >
                        <span className="flex items-center gap-2 font-semibold text-[#0F1115] dark:text-[#F3F4F6]">
                          <Cable className="w-4 h-4 text-[#8B5CF6] dark:text-[#A78BFA] shrink-0" />
                          <span>USB Cable Mode</span>
                        </span>
                        <ArrowRight className="w-3.5 h-3.5 text-[#64748B] dark:text-[#94A3B8] shrink-0" />
                      </button>
                    </div>
                  </div>
                </motion.div>
              )}

              {activeSubTab === 'install' && (
                <motion.div 
                  key="install-view"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.18 }}
                  className="space-y-4"
                >
                  {/* Android Card */}
                  <div className="p-4 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2.5">
                        <div className="p-2 rounded-xl bg-[#10B981]/15 text-[#10B981]">
                          <Smartphone className="w-5 h-5" />
                        </div>
                        <div>
                          <h4 className="font-display text-sm font-bold text-[#0F1115] dark:text-[#F3F4F6]">Android App (PWA)</h4>
                          <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">Add to home screen & Share Sheet</p>
                        </div>
                      </div>

                      {deferredPrompt ? (
                        <button
                          onClick={onInstallPwa}
                          className="apple-press flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-[#10B981] text-white shadow-sm"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span>Install</span>
                        </button>
                      ) : (
                        <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-[#10B981]/10 text-[#10B981]">
                          Ready
                        </span>
                      )}
                    </div>

                    <div className="text-xs text-[#0F1115] dark:text-[#F3F4F6] space-y-1.5 bg-white dark:bg-[#181A22] p-3.5 rounded-xl border border-black/[0.05] dark:border-white/[0.06] shadow-sm">
                      <p className="font-semibold text-[#10B981]">How to install on Android:</p>
                      <p>1. Open Chrome or Samsung Internet on Android.</p>
                      <p>2. Tap the <strong>⋮ (three dots menu)</strong>.</p>
                      <p>3. Tap <strong>"Install app"</strong> or <strong>"Add to Home screen"</strong>.</p>
                      <p className="text-[#64748B] dark:text-[#94A3B8] text-[11px] mt-1">
                        Automatically appears in your Android <strong>Share Sheet</strong>! Beam photos directly from Gallery.
                      </p>
                    </div>
                  </div>

                  {/* Mac Card */}
                  <div className="p-4 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2.5">
                        <div className="p-2 rounded-xl bg-[#0071E3]/15 dark:bg-[#38BDF8]/15 text-[#0071E3] dark:text-[#38BDF8]">
                          <Laptop className="w-5 h-5" />
                        </div>
                        <div>
                          <h4 className="font-display text-sm font-bold text-[#0F1115] dark:text-[#F3F4F6]">macOS Desktop App</h4>
                          <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">AirBridge.app bundle in your folder</p>
                        </div>
                      </div>

                      <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-[#0071E3]/10 dark:bg-[#38BDF8]/10 text-[#0071E3] dark:text-[#38BDF8]">
                        Ready
                      </span>
                    </div>

                    <div className="text-xs text-[#0F1115] dark:text-[#F3F4F6] space-y-1.5 bg-white dark:bg-[#181A22] p-3.5 rounded-xl border border-black/[0.05] dark:border-white/[0.06] shadow-sm">
                      <p className="font-semibold text-[#0071E3] dark:text-[#38BDF8]">How to use on Mac:</p>
                      <p>1. Double-click <strong>AirBridge.app</strong> in your project directory.</p>
                      <p>2. Drag it into your <strong>/Applications</strong> folder or Dock for 1-click launch anytime.</p>
                    </div>
                  </div>
                </motion.div>
              )}

              {activeSubTab === 'hotspot' && (
                <motion.div 
                  key="hotspot-view"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.18 }}
                  className="space-y-4"
                >
                  <div className="p-4 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] space-y-3 text-xs text-[#0F1115] dark:text-[#F3F4F6]">
                    <div className="flex items-center gap-2 font-bold text-sm text-[#0F1115] dark:text-[#F3F4F6]">
                      <Radio className="w-4 h-4 text-[#0071E3] dark:text-[#38BDF8]" />
                      <span>Connect Anywhere (Trains, Flights, Parks, Cafes)</span>
                    </div>
                    <p className="text-[#64748B] dark:text-[#94A3B8]">
                      You don't need a Wi-Fi router or home internet to connect Mac & Android.
                    </p>

                    <div className="space-y-2 mt-2">
                      <div className="p-4 rounded-xl bg-white dark:bg-[#181A22] border border-black/[0.05] dark:border-white/[0.06] shadow-sm space-y-1.5">
                        <p className="font-semibold text-[#10B981]">Android Personal Hotspot (Recommended)</p>
                        <p>1. On your Android phone, turn on <strong>Personal Hotspot</strong>.</p>
                        <p>2. Connect your Mac to your phone's Wi-Fi network.</p>
                        <p>3. Open AirBridge: everything works at full speed, even with zero cellular data!</p>
                      </div>
                    </div>
                  </div>
                </motion.div>
              )}

              {activeSubTab === 'usb' && (
                <motion.div 
                  key="usb-view"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.18 }}
                  className="space-y-4"
                >
                  <div className="p-4 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] space-y-3 text-xs text-[#0F1115] dark:text-[#F3F4F6]">
                    <div className="flex items-center gap-2 font-bold text-sm text-[#8B5CF6] dark:text-[#A78BFA]">
                      <Cable className="w-4 h-4 text-[#8B5CF6] dark:text-[#A78BFA]" />
                      <span>Zero Wi-Fi USB-C Cable Mode</span>
                    </div>
                    <p className="text-[#64748B] dark:text-[#94A3B8]">
                      When Wi-Fi is disabled (e.g., inside an airplane cabin):
                    </p>

                    <div className="p-4 rounded-xl bg-white dark:bg-[#181A22] border border-black/[0.05] dark:border-white/[0.06] shadow-sm space-y-1.5">
                      <p className="font-semibold text-[#8B5CF6] dark:text-[#A78BFA]">1-Toggle USB Tethering:</p>
                      <p>1. Connect your Android phone to your Mac with a USB-C cable.</p>
                      <p>2. On Android, go to <strong>Settings → Network → Hotspot &amp; tethering → USB tethering</strong> (toggle ON).</p>
                      <p>3. macOS instantly establishes a direct hardware network link at up to 10 Gbps speeds!</p>
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Footer Actions */}
            <div className="mt-6 flex items-center gap-2">
              {isTroubleshoot && onRetryConnection && (
                <button
                  type="button"
                  onClick={() => {
                    onRetryConnection();
                    onClose();
                  }}
                  className="bento-btn-secondary flex-1 py-3 px-4 text-xs sm:text-sm"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Reconnect</span>
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className="bento-btn-primary flex-1 py-3 px-4 text-xs sm:text-sm"
              >
                Got it
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
