import { serverUrl } from '../utils/serverUrl';
import React, { useState, useRef, useEffect, useMemo } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Volume2, Bell, Globe, Trash2, Check, Copy, Lock, Users } from 'lucide-react';
import type { ConnectedDevice, ChatMessage, ServerInfo } from '../hooks/useWebSocket';
import { M3AirDropIcon, M3SendIcon } from './M3Icons';
import { DeviceOsIcon, getHostLabel } from './DeviceOsIcon';
import { ConfirmModal } from './ConfirmModal';
import { INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';
import { copyToClipboard } from '../utils/clipboard';
import { getAuthHeaders } from '../utils/device';

export const BROADCAST_CHANNEL_ID = 'broadcast';

interface PeerChatProps {
  devices: ConnectedDevice[];
  myDeviceId: string;
  deviceName: string;
  chatMessages: ChatMessage[];
  onSendMessage: (text: string, target?: { targetId?: string; targetName?: string }) => boolean;
  onPasteFiles?: (clipboardData: DataTransfer | null) => boolean;
  onRingDevice: (target: 'android' | 'mac') => void;
  onClearChat?: () => Promise<boolean> | void;
  isHost?: boolean;
  showToast: (msg: string) => void;
  isMac: boolean;
  isAndroid: boolean;
  isWindows?: boolean;
  serverInfo?: ServerInfo | null;
  initialDraft?: string;
  onConsumeDraft?: () => void;
  activeChannel?: string;
  onSelectChannel?: (channelId: string) => void;
  chatReadAtByChannel?: ReadonlyMap<string, number>;
  chatReadBaseline?: number;
}

interface ChannelPeer {
  id: string;
  name: string;
  os: ConnectedDevice['os'];
  online: boolean;
}

export const PeerChat: React.FC<PeerChatProps> = ({
  devices,
  myDeviceId,
  deviceName,
  chatMessages,
  onSendMessage,
  onPasteFiles,
  onRingDevice,
  onClearChat,
  isHost: isHostProp,
  showToast,
  isMac,
  isWindows = false,
  serverInfo,
  initialDraft,
  onConsumeDraft,
  activeChannel: controlledChannel,
  onSelectChannel,
  chatReadAtByChannel,
  chatReadBaseline,
}) => {
  const [inputText, setInputText] = useState(initialDraft || '');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [isClearConfirmOpen, setIsClearConfirmOpen] = useState(false);
  const [internalChannel, setInternalChannel] = useState<string>(BROADCAST_CHANNEL_ID);
  const [localReadAt, setLocalReadAt] = useState<Map<string, number>>(() => new Map());
  const [localBaseline] = useState<number>(() => Date.now());
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const activeChannel = controlledChannel ?? internalChannel;
  const effectiveReadAt = chatReadAtByChannel ?? localReadAt;
  const effectiveBaseline = chatReadBaseline ?? localBaseline;

  useEffect(() => {
    if (initialDraft) {
      setInputText(initialDraft);
      onConsumeDraft?.();
    }
  }, [initialDraft, onConsumeDraft]);

  const isHost = Boolean(isHostProp ?? serverInfo?.isHost);
  const canClearChat = isHost;
  const hostLabel = getHostLabel(serverInfo || { isMac, isWindows });

  useEffect(() => {
    if (!canClearChat && isClearConfirmOpen) {
      setIsClearConfirmOpen(false);
    }
  }, [canClearChat, isClearConfirmOpen]);

  const connectedPeers = useMemo(
    () => devices.filter((d) => d.id !== myDeviceId),
    [devices, myDeviceId]
  );

  // Combine currently connected peers with any offline peers that have local 1:1 history
  const channelPeers = useMemo<ChannelPeer[]>(() => {
    const map = new Map<string, ChannelPeer>();
    for (const dev of connectedPeers) {
      map.set(dev.id, {
        id: dev.id,
        name: dev.name,
        os: dev.os,
        online: true,
      });
    }
    for (const msg of chatMessages) {
      if (!msg.targetId) continue;
      const peerId = msg.fromId === myDeviceId ? msg.targetId : msg.fromId;
      if (!peerId || peerId === myDeviceId || map.has(peerId)) continue;
      const fallbackName =
        msg.fromId === myDeviceId
          ? msg.targetName || 'Peer Device'
          : msg.from || 'Peer Device';
      map.set(peerId, {
        id: peerId,
        name: fallbackName,
        os: 'Browser',
        online: false,
      });
    }
    return Array.from(map.values());
  }, [connectedPeers, chatMessages, myDeviceId]);

  const selectedPeer = useMemo(
    () =>
      activeChannel === BROADCAST_CHANNEL_ID
        ? null
        : channelPeers.find((p) => p.id === activeChannel) || null,
    [activeChannel, channelPeers]
  );

  const isBroadcast = !selectedPeer;

  const visibleMessages = useMemo(() => {
    if (isBroadcast) {
      return chatMessages.filter((msg) => !msg.targetId);
    }
    return chatMessages.filter(
      (msg) =>
        Boolean(msg.targetId) &&
        ((msg.fromId === myDeviceId && msg.targetId === selectedPeer.id) ||
          (msg.fromId === selectedPeer.id && msg.targetId === myDeviceId))
    );
  }, [chatMessages, isBroadcast, myDeviceId, selectedPeer]);

  const unreadByChannel = useMemo(() => {
    const counts = new Map<string, number>();
    for (const msg of chatMessages) {
      const isMine = msg.fromId
        ? msg.fromId === myDeviceId
        : msg.from.toLowerCase() === deviceName.toLowerCase();
      if (isMine) continue;
      const channelId = msg.targetId
        ? msg.fromId === myDeviceId
          ? msg.targetId
          : msg.fromId
        : BROADCAST_CHANNEL_ID;
      if (!channelId || channelId === activeChannel) continue;
      const cutoff = effectiveReadAt.get(channelId) ?? effectiveBaseline;
      if (msg.timestamp > cutoff) {
        counts.set(channelId, (counts.get(channelId) || 0) + 1);
      }
    }
    return counts;
  }, [chatMessages, myDeviceId, deviceName, activeChannel, effectiveReadAt, effectiveBaseline]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [visibleMessages.length, activeChannel]);

  const handleSelectChannel = (channelId: string) => {
    const now = Date.now();
    if (!chatReadAtByChannel) {
      setLocalReadAt((prev) => {
        const next = new Map(prev);
        next.set(activeChannel, now);
        next.set(channelId, now);
        return next;
      });
    }
    if (onSelectChannel) {
      onSelectChannel(channelId);
    } else {
      setInternalChannel(channelId);
    }
  };

  const isComposerDisabled = !isBroadcast && !selectedPeer.online;

  const handleSend = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!inputText.trim()) return;
    if (!isBroadcast && !selectedPeer.online) {
      showToast(`${selectedPeer.name} is offline`);
      return;
    }
    const target = isBroadcast
      ? undefined
      : { targetId: selectedPeer.id, targetName: selectedPeer.name };
    if (onSendMessage(inputText.trim(), target)) {
      setInputText('');
    }
  };

  const handleCopy = async (text: string, id: string) => {
    const success = await copyToClipboard(text);
    if (success) {
      setCopiedId(id);
      showToast('Copied');
      setTimeout(() => setCopiedId(null), 2000);
    } else {
      showToast('Copy failed');
    }
  };

  const handleOpenRemoteUrl = async (url: string) => {
    let formatted = url;
    if (!/^https?:\/\//i.test(formatted)) {
      formatted = 'https://' + formatted;
    }
    try {
      const res = await fetch(serverUrl('/api/open-url'), {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ url: formatted }),
      });
      if (res.ok) {
        showToast(`Opened on ${hostLabel}`);
      } else if (res.status === 403) {
        const data = await res.json().catch(() => null);
        showToast(data?.error || `Only ${hostLabel} can open URLs in the host browser`);
      } else {
        showToast(`Failed to open on ${hostLabel}`);
      }
    } catch {
      showToast('Network error');
    }
  };

  const extractUrl = (text: string) => {
    const match = text.match(/(https?:\/\/[^\s]+|www\.[^\s]+|[a-zA-Z0-9-]+\.(com|org|net|io|dev|app|edu|gov|co|ai)[^\s]*)/i);
    return match ? match[0] : null;
  };

  const broadcastUnread = unreadByChannel.get(BROADCAST_CHANNEL_ID) || 0;
  const connectedPeerCount = connectedPeers.length;

  return (
    <div className="max-w-3xl mx-auto w-full">
      <div className="ab-card overflow-hidden flex flex-col h-[calc(100dvh-185px)] sm:h-[68dvh] min-h-[360px] max-h-[680px]">
        {/* Channel Switcher Strip */}
        <div
          role="tablist"
          aria-label="Chat channels"
          className="px-4 sm:px-5 py-3 flex items-center gap-2 overflow-x-auto shrink-0 scrollbar-none"
          style={{ borderBottom: '1px solid var(--border)' }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={isBroadcast}
            onClick={() => handleSelectChannel(BROADCAST_CHANNEL_ID)}
            className={`apple-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium whitespace-nowrap transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
            style={{
              background: isBroadcast ? 'var(--accent-soft)' : 'var(--surface-alt)',
              border: `1px solid ${isBroadcast ? 'var(--accent)' : 'var(--border)'}`,
              color: isBroadcast ? 'var(--accent)' : 'var(--text-secondary)',
            }}
          >
            {broadcastUnread > 0 && !isBroadcast && (
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ background: 'var(--accent)' }}
                aria-hidden="true"
              />
            )}
            <span>
              {connectedPeerCount > 0 ? `Room Broadcast (${connectedPeerCount})` : 'Room Broadcast'}
            </span>
            {broadcastUnread > 0 && !isBroadcast && (
              <span
                className="text-[10px] font-mono tabular-nums px-1.5 py-0.2 rounded-full"
                style={{ background: 'var(--accent)', color: '#FFFFFF' }}
              >
                {broadcastUnread}
              </span>
            )}
          </button>

          {channelPeers.map((peer) => {
            const isSelected = !isBroadcast && selectedPeer.id === peer.id;
            const unreadCount = unreadByChannel.get(peer.id) || 0;
            return (
              <button
                key={peer.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => handleSelectChannel(peer.id)}
                className={`apple-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium whitespace-nowrap transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                style={{
                  background: isSelected ? 'var(--accent-soft)' : 'var(--surface-alt)',
                  border: `1px solid ${isSelected ? 'var(--accent)' : 'var(--border)'}`,
                  color: isSelected
                    ? 'var(--accent)'
                    : peer.online
                      ? 'var(--text-secondary)'
                      : 'var(--text-tertiary)',
                }}
              >
                {isSelected ? (
                  <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />
                ) : unreadCount > 0 ? (
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ background: 'var(--accent)' }}
                    aria-hidden="true"
                  />
                ) : !peer.online ? (
                  <span
                    className="w-1.5 h-1.5 rounded-full bg-zinc-400 shrink-0"
                    aria-hidden="true"
                  />
                ) : null}
                <span className="truncate max-w-[140px]">{peer.name}</span>
                {unreadCount > 0 && !isSelected && (
                  <span
                    className="text-[10px] font-mono tabular-nums px-1.5 py-0.2 rounded-full"
                    style={{ background: 'var(--accent)', color: '#FFFFFF' }}
                    aria-label={`${unreadCount} unread`}
                  >
                    {unreadCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Active Thread Header */}
        <div
          className="px-5 py-3.5 flex items-center justify-between gap-3 shrink-0"
          style={{ borderBottom: '1px solid var(--border)' }}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="relative">
              <div
                className="w-9 h-9 rounded-xl flex items-center justify-center"
                style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
              >
                {isBroadcast ? (
                  <Users
                    className="w-4 h-4"
                    style={{ color: connectedPeerCount > 0 ? 'var(--accent)' : 'var(--text-tertiary)' }}
                    aria-hidden="true"
                  />
                ) : (
                  <DeviceOsIcon os={selectedPeer.os} className="w-5 h-5" active={selectedPeer.online} />
                )}
              </div>
              <span
                className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 ${
                  isBroadcast
                    ? connectedPeerCount > 0
                      ? 'bg-emerald-500'
                      : 'bg-amber-400'
                    : selectedPeer.online
                      ? 'bg-emerald-500'
                      : 'bg-zinc-400'
                }`}
                style={{ borderColor: 'var(--surface)' }}
              />
            </div>

            <div className="min-w-0">
              <h1 className="font-display text-sm font-bold truncate" style={{ color: 'var(--text-primary)' }}>
                {isBroadcast ? 'Room Broadcast' : selectedPeer.name}
              </h1>
              <p className="text-[11px] font-mono truncate" style={{ color: 'var(--text-tertiary)' }}>
                {isBroadcast
                  ? connectedPeerCount > 0
                    ? `${connectedPeerCount} ${connectedPeerCount === 1 ? 'peer' : 'peers'} connected · Local Network`
                    : 'Waiting for peers · Local Network'
                  : selectedPeer.online
                    ? 'Private 1:1 · Direct LAN'
                    : 'Private 1:1 · Offline'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {isMac || isWindows ? (
              <button
                type="button"
                onClick={() => onRingDevice('android')}
                className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
                title="Ring paired phones"
              >
                <Volume2 className="w-3.5 h-3.5" style={{ color: 'var(--success)' }} />
                <span className="hidden sm:inline">Ring</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onRingDevice('mac')}
                className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
                title={`Ping ${hostLabel}`}
              >
                <Bell className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                <span className="hidden sm:inline">Ping</span>
              </button>
            )}

            {canClearChat && isBroadcast && visibleMessages.length > 0 && onClearChat && (
              <button
                type="button"
                onClick={() => setIsClearConfirmOpen(true)}
                className="apple-press p-2 rounded-lg text-[#9CA3AF] hover:text-rose-500 transition-colors"
                title="Clear room broadcast messages for everyone"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* Messages Stream */}
        <div
          role="log"
          aria-live="polite"
          aria-relevant="additions text"
          aria-label={isBroadcast ? 'Room broadcast chat messages' : `Private chat messages with ${selectedPeer.name}`}
          className="flex-1 p-4 sm:p-5 overflow-y-auto space-y-3"
        >
          {visibleMessages.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center px-4 max-w-sm mx-auto">
              {isBroadcast ? (
                <M3AirDropIcon className="w-7 h-7 mb-3" filled style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
              ) : (
                <Lock className="w-6 h-6 mb-3" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
              )}
              <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                {isBroadcast ? 'Room Broadcast' : `Private chat with ${selectedPeer.name}`}
              </p>
              <p className="text-xs mt-1" style={{ color: 'var(--text-tertiary)' }}>
                {isBroadcast
                  ? connectedPeerCount > 0
                    ? `Send notes, announcements, or links to all ${connectedPeerCount} connected ${connectedPeerCount === 1 ? 'peer' : 'peers'}.`
                    : 'Send notes, announcements, or links to every device connected to this room.'
                  : `Messages here are private 1:1 between you and ${selectedPeer.name}.`}
              </p>
              {!isComposerDisabled && (
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => setInputText('Hello from ' + deviceName)}
                    className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                  >
                    Say Hello
                  </button>
                  <button
                    type="button"
                    onClick={() => setInputText('https://')}
                    className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                  >
                    Share Link
                  </button>
                </div>
              )}
            </div>
          ) : (
            <AnimatePresence initial={false}>
              {visibleMessages.map((msg, idx) => {
                const isMine = msg.fromId
                  ? msg.fromId === myDeviceId
                  : msg.from.toLowerCase() === deviceName.toLowerCase();
                const detectedUrl = extractUrl(msg.text);
                const isCopied = copiedId === msg.id;
                const senderOs =
                  devices.find((d) => d.id === msg.fromId)?.os ||
                  selectedPeer?.os ||
                  msg.from ||
                  'Browser';

                return (
                  <motion.div
                    key={msg.id || idx}
                    initial={{ opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.14 }}
                    className={`flex items-end gap-2 ${isMine ? 'justify-end' : 'justify-start'}`}
                  >
                    {!isMine && (
                      <div
                        className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 mb-0.5"
                        style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                      >
                        <DeviceOsIcon os={senderOs} className="w-4 h-4" active />
                      </div>
                    )}

                    <div className="flex flex-col max-w-[82%] sm:max-w-[70%]">
                      {!isMine && (
                        <span className="text-[10px] font-medium mb-1 pl-1" style={{ color: 'var(--text-tertiary)' }}>
                          {msg.from}
                        </span>
                      )}

                      <div
                        className={`rounded-2xl px-3.5 py-2.5 ${isMine ? 'rounded-br-sm' : 'rounded-bl-sm'}`}
                        style={
                          isMine
                            ? { background: 'var(--text-primary)', color: 'var(--surface)' }
                            : { background: 'var(--surface-alt)', border: '1px solid var(--border)', color: 'var(--text-primary)' }
                        }
                      >
                        <p className="text-xs sm:text-sm leading-relaxed break-words whitespace-pre-wrap select-text">
                          {msg.text}
                        </p>

                        {detectedUrl && (
                          <div
                            className="mt-2 p-2 rounded-lg flex items-center justify-between gap-2 text-xs"
                            style={{
                              background: isMine ? 'rgba(255,255,255,0.12)' : 'var(--surface)',
                              border: isMine ? '1px solid rgba(255,255,255,0.18)' : '1px solid var(--border)',
                            }}
                          >
                            <div className="flex items-center gap-1.5 min-w-0">
                              <Globe className="w-3.5 h-3.5 shrink-0 opacity-75" />
                              <span className="text-[11px] font-mono truncate">
                                {detectedUrl.replace(/^https?:\/\//i, '')}
                              </span>
                            </div>

                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => handleCopy(detectedUrl, `url-${msg.id}`)}
                                className="apple-press px-2 py-0.5 rounded text-[10px] font-semibold bg-black/15 dark:bg-white/15"
                              >
                                {copiedId === `url-${msg.id}` ? 'Copied' : 'Copy'}
                              </button>
                              {isHost && (
                                <button
                                  type="button"
                                  onClick={() => handleOpenRemoteUrl(detectedUrl)}
                                  className="apple-press px-2 py-0.5 rounded text-[10px] font-semibold bg-blue-500 text-white"
                                >
                                  Open
                                </button>
                              )}
                            </div>
                          </div>
                        )}

                        <div className="mt-1 flex items-center justify-end gap-1.5 text-[10px] font-mono opacity-60">
                          <span>
                            {new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleCopy(msg.text, msg.id)}
                            className="apple-press min-w-6 min-h-6 p-1.5 inline-flex items-center justify-center shrink-0 rounded"
                            title="Copy"
                          >
                            {isCopied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                          </button>
                        </div>
                      </div>
                    </div>
                  </motion.div>
                );
              })}
            </AnimatePresence>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Composer */}
        <div className="p-3 sm:p-4 shrink-0" style={{ borderTop: '1px solid var(--border)' }}>
          <form onSubmit={handleSend} className="flex items-center gap-2">
            <input
              type="text"
              value={inputText}
              disabled={isComposerDisabled}
              onChange={(e) => setInputText(e.target.value)}
              onPaste={(e) => {
                if (onPasteFiles?.(e.clipboardData)) {
                  e.preventDefault();
                  e.stopPropagation();
                  e.nativeEvent.stopPropagation();
                }
              }}
              placeholder={
                isBroadcast
                  ? 'Message everyone in room, link, or paste a screenshot...'
                  : selectedPeer.online
                    ? `Private message to ${selectedPeer.name}...`
                    : `${selectedPeer.name} is offline`
              }
              className="ab-input flex-1 h-10 px-3.5 text-sm disabled:opacity-60"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSend();
                }
              }}
            />
            <button
              type="submit"
              disabled={!inputText.trim() || isComposerDisabled}
              className="ab-btn ab-btn-primary w-10 h-10 p-0 shrink-0"
              title={isBroadcast ? 'Send to Room Broadcast' : `Send private message to ${selectedPeer.name}`}
              aria-label={isBroadcast ? 'Send room message' : `Send private message to ${selectedPeer.name}`}
            >
              <M3SendIcon className="w-4 h-4" />
            </button>
          </form>
        </div>
      </div>

      <ConfirmModal
        isOpen={canClearChat && isClearConfirmOpen}
        title="Clear Room Broadcast?"
        message="This will permanently clear room broadcast messages for all connected devices. Private 1:1 threads are not affected."
        confirmLabel="Clear Room Chat"
        onConfirm={() => {
          setIsClearConfirmOpen(false);
          if (canClearChat && onClearChat) void onClearChat();
        }}
        onClose={() => setIsClearConfirmOpen(false)}
      />
    </div>
  );
};
