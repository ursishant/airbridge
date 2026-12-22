import { serverUrl } from '../utils/serverUrl';
import React, { useState, useRef, useEffect, useMemo, useId } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import { Volume2, Bell, Globe, Trash2, Check, Copy, QrCode, Lock, Users, Clock, X } from 'lucide-react';
import type { ConnectedDevice, ChatMessage, ServerInfo, RoomDirectoryEntry } from '../hooks/useWebSocket';
import { M3AirDropIcon, M3SendIcon } from './M3Icons';
import { DeviceOsIcon } from './DeviceOsIcon';
import { INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';
import { getHostLabel } from '../utils/deviceOs';
import { ConfirmModal } from './ConfirmModal';
import { LinkifiedText } from './LinkifiedText';
import { ExternalOpenLink } from './ExternalOpenLink';
import { copyToClipboard } from '../utils/clipboard';
import { getAuthHeaders } from '../utils/device';
import { useTranslation } from '../i18n';
import { extractFirstSafeUrl } from '../utils/urlLinks';
import {
  ROOM_BROADCAST_CHANNEL,
  buildDmChannelList,
  filterMessagesForChannel,
  getMessageChannelId,
  isOwnChatMessage,
  isPrivateChatMessage,
  shouldBlockChannelSend,
} from '../utils/chatChannels';

interface PeerChatProps {
  devices: ConnectedDevice[];
  roomDirectory?: RoomDirectoryEntry[];
  myDeviceId: string;
  deviceName: string;
  chatMessages: ChatMessage[];
  onSendMessage: (text: string, targetId?: string | null, targetName?: string | null) => boolean;
  onPasteFiles?: (clipboardData: DataTransfer | null) => boolean;
  onRingDevice: (target: 'android' | 'mac') => void;
  onOpenPairing?: () => void;
  onClearChat?: () => Promise<boolean> | void;
  isHost?: boolean;
  showToast: (msg: string) => void;
  isMac: boolean;
  isWindows?: boolean;
  serverInfo?: ServerInfo | null;
  initialDraft?: string;
  onConsumeDraft?: () => void;
  activeChannelId?: string;
  onSelectChannel?: (channelId: string) => void;
  unreadByChannel?: Record<string, number>;
  dismissedChannelIds?: ReadonlySet<string> | readonly string[];
  onDismissOfflineChannel?: (channelId: string) => void;
}

export const PeerChat: React.FC<PeerChatProps> = ({
  devices,
  roomDirectory = [],
  myDeviceId,
  deviceName,
  chatMessages,
  onSendMessage,
  onPasteFiles,
  onRingDevice,
  onOpenPairing,
  onClearChat,
  isHost: isHostProp,
  showToast,
  isMac,
  isWindows = false,
  serverInfo,
  initialDraft,
  onConsumeDraft,
  activeChannelId: controlledChannelId,
  onSelectChannel,
  unreadByChannel = {},
  dismissedChannelIds: controlledDismissedChannelIds,
  onDismissOfflineChannel,
}) => {
  const { t, locale } = useTranslation();
  const tabIdPrefix = useId();
  const [inputText, setInputText] = useState(initialDraft || '');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [isClearConfirmOpen, setIsClearConfirmOpen] = useState(false);
  const [uncontrolledChannelId, setUncontrolledChannelId] = useState<string>(ROOM_BROADCAST_CHANNEL);
  const [uncontrolledDismissedMap, setUncontrolledDismissedMap] = useState<Record<string, number>>({});
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const activeChannelId = controlledChannelId ?? uncontrolledChannelId;
  const handleSelectChannel = (channelId: string) => {
    if (onSelectChannel) {
      onSelectChannel(channelId);
    } else {
      setUncontrolledChannelId(channelId);
    }
  };

  const [prevInitialDraft, setPrevInitialDraft] = useState(initialDraft);
  if (initialDraft !== prevInitialDraft) {
    setPrevInitialDraft(initialDraft);
    if (initialDraft) {
      setInputText(initialDraft);
    }
  }

  useEffect(() => {
    if (initialDraft) {
      onConsumeDraft?.();
    }
  }, [initialDraft, onConsumeDraft]);

  const isHost = Boolean(isHostProp ?? serverInfo?.isHost);
  const canClearChat = isHost;
  const hostLabel = getHostLabel(serverInfo || { isMac, isWindows });

  const [prevCanClearChat, setPrevCanClearChat] = useState(canClearChat);
  if (canClearChat !== prevCanClearChat) {
    setPrevCanClearChat(canClearChat);
    if (!canClearChat) {
      setIsClearConfirmOpen(false);
    }
  }

  const otherDevices = useMemo(
    () => devices.filter((d) => d.id !== myDeviceId),
    [devices, myDeviceId]
  );

  const onlinePeerIdSet = useMemo(
    () => new Set(otherDevices.map((d) => d.id)),
    [otherDevices]
  );

  const privateMessageCountsByChannel = useMemo(() => {
    const counts = new Map<string, number>();
    for (const msg of chatMessages) {
      if (!isPrivateChatMessage(msg)) continue;
      const channelId = getMessageChannelId(msg, myDeviceId);
      if (channelId && channelId !== ROOM_BROADCAST_CHANNEL && channelId !== myDeviceId) {
        counts.set(channelId, (counts.get(channelId) || 0) + 1);
      }
    }
    return counts;
  }, [chatMessages, myDeviceId]);

  // Restore uncontrolled dismissed offline channels automatically on reconnect, new message, or selection
  if (!controlledDismissedChannelIds && Object.keys(uncontrolledDismissedMap).length > 0) {
    const staleIds = Object.keys(uncontrolledDismissedMap).filter((id) => {
      const msgCount = privateMessageCountsByChannel.get(id) || 0;
      return (
        onlinePeerIdSet.has(id) ||
        (unreadByChannel[id] || 0) > 0 ||
        msgCount > uncontrolledDismissedMap[id] ||
        id === activeChannelId
      );
    });
    if (staleIds.length > 0) {
      const next = { ...uncontrolledDismissedMap };
      for (const id of staleIds) {
        delete next[id];
      }
      setUncontrolledDismissedMap(next);
    }
  }

  const effectiveDismissedChannelIds = useMemo(() => {
    if (controlledDismissedChannelIds) {
      return controlledDismissedChannelIds instanceof Set
        ? controlledDismissedChannelIds
        : new Set(controlledDismissedChannelIds);
    }
    return new Set(Object.keys(uncontrolledDismissedMap));
  }, [controlledDismissedChannelIds, uncontrolledDismissedMap]);

  const isBroadcastChannel = !activeChannelId || activeChannelId === ROOM_BROADCAST_CHANNEL;
  const selectedPeer = useMemo(
    () => (isBroadcastChannel ? null : otherDevices.find((d) => d.id === activeChannelId) || null),
    [isBroadcastChannel, otherDevices, activeChannelId]
  );

  const dmChannels = useMemo(
    () =>
      buildDmChannelList({
        otherDevices,
        chatMessages,
        unreadByChannel,
        myDeviceId,
        activeChannelId,
        dismissedChannelIds: effectiveDismissedChannelIds,
        roomDirectory,
      }),
    [
      otherDevices,
      chatMessages,
      unreadByChannel,
      myDeviceId,
      activeChannelId,
      effectiveDismissedChannelIds,
      roomDirectory,
    ]
  );

  const selectedDmChannel = useMemo(
    () => (isBroadcastChannel ? null : dmChannels.find((c) => c.id === activeChannelId) || null),
    [isBroadcastChannel, dmChannels, activeChannelId]
  );

  const handleDismissOfflineChannel = (channelId: string) => {
    if (onDismissOfflineChannel) {
      onDismissOfflineChannel(channelId);
    } else {
      const currentCount = privateMessageCountsByChannel.get(channelId) || 0;
      setUncontrolledDismissedMap((prev) => ({
        ...prev,
        [channelId]: currentCount,
      }));
    }
    if (activeChannelId === channelId) {
      handleSelectChannel(ROOM_BROADCAST_CHANNEL);
    }
  };

  const visibleMessages = useMemo(
    () => filterMessagesForChannel(chatMessages, activeChannelId, myDeviceId),
    [chatMessages, activeChannelId, myDeviceId]
  );

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [visibleMessages.length, activeChannelId]);

  const hasAnyPeerOnline = otherDevices.length > 0;
  const hasMobilePeer = otherDevices.some((d) => d.os === 'Android' || d.os === 'iOS');
  const isSelectedPeerOnline = isBroadcastChannel ? hasAnyPeerOnline : Boolean(selectedPeer);
  const isOfflineDmChannel = !isBroadcastChannel && !isSelectedPeerOnline;
  const selectedPeerName = selectedPeer?.name || selectedDmChannel?.name || activeChannelId;
  const selectedPeerOs = selectedPeer?.os || selectedDmChannel?.os || (isHost ? 'Android' : hostLabel);

  const headerTitle = isBroadcastChannel
    ? t('chat.roomBroadcast')
    : selectedPeerName;
  const headerSubtitle = isBroadcastChannel
    ? (hasAnyPeerOnline
        ? t('chat.roomSubtitle', { count: otherDevices.length })
        : t('header.noPeers'))
    : (isSelectedPeerOnline
        ? t('chat.privateSubtitle')
        : t('chat.privateOfflineSubtitle'));

  const composerPlaceholder = isBroadcastChannel
    ? t('chat.broadcastPlaceholder')
    : t('chat.privatePlaceholder', { name: selectedPeerName });

  const isSendBlocked = shouldBlockChannelSend({
    isBroadcastChannel,
    isSelectedPeerOnline,
    text: inputText,
  });

  const handleSend = (e?: React.SubmitEvent<HTMLFormElement>) => {
    if (e) e.preventDefault();
    if (
      shouldBlockChannelSend({
        isBroadcastChannel,
        isSelectedPeerOnline,
        text: inputText,
      })
    ) {
      return;
    }
    const trimmed = inputText.trim();
    const sent = isBroadcastChannel
      ? onSendMessage(trimmed)
      : onSendMessage(trimmed, activeChannelId, selectedPeerName);
    if (sent) setInputText('');
  };

  const handleCopy = async (text: string, id: string) => {
    const success = await copyToClipboard(text);
    if (success) {
      setCopiedId(id);
      showToast(t('common.copied'));
      setTimeout(() => setCopiedId(null), 2000);
    } else {
      showToast(t('pairing.linkCopyFailed'));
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

  const broadcastUnread = unreadByChannel[ROOM_BROADCAST_CHANNEL] || 0;
  const broadcastTabId = `${tabIdPrefix}-tab-broadcast`;
  const dmTabIds = dmChannels.map((_, idx) => `${tabIdPrefix}-tab-dm-${idx}`);
  const ownedTabIds = [broadcastTabId, ...dmTabIds].join(' ');

  return (
    <div className="max-w-3xl mx-auto w-full space-y-3">
      {!hasAnyPeerOnline && onOpenPairing && (
        <div
          className="ab-card-flush px-4 py-3 flex flex-wrap items-center justify-between gap-3"
          role="region"
          aria-label={t('chat.pairToChatAria')}
        >
          <p className="text-xs sm:text-sm" style={{ color: 'var(--text-secondary)' }}>
            {t('header.noPeers')}
          </p>
          <button
            type="button"
            onClick={onOpenPairing}
            className="ab-btn ab-btn-primary h-8 px-3 text-xs shrink-0"
          >
            <QrCode className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{t('header.pair')}</span>
          </button>
        </div>
      )}

      <div className="ab-card overflow-hidden flex flex-col h-[calc(100dvh-185px)] sm:h-[68dvh] min-h-[360px] max-h-[680px]">
        {/* Channel Switcher Bar */}
        <div
          className="px-4 sm:px-5 py-2.5 flex items-center gap-2 overflow-x-auto scrollbar-none shrink-0"
          style={{ borderBottom: '1px solid var(--border)' }}
        >
          <div
            role="tablist"
            aria-label={t('chat.channelsLabel')}
            aria-owns={ownedTabIds}
            className="sr-only"
          />
          <button
            id={broadcastTabId}
            type="button"
            role="tab"
            aria-selected={isBroadcastChannel}
            onClick={() => handleSelectChannel(ROOM_BROADCAST_CHANNEL)}
            className={`apple-press inline-flex items-center gap-1.5 min-h-[32px] px-3 py-1 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
            style={
              isBroadcastChannel
                ? {
                    background: 'var(--accent-soft)',
                    border: '1px solid var(--accent)',
                    color: 'var(--accent)',
                    fontWeight: 600,
                  }
                : {
                    background: 'var(--surface-alt)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-secondary)',
                  }
            }
          >
            {!isBroadcastChannel && broadcastUnread > 0 && (
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ background: 'var(--accent)' }}
                aria-label={t('chat.unreadLabel', { count: broadcastUnread })}
              />
            )}
            <span>
              {otherDevices.length > 0
                ? t('chat.roomBroadcastCount', { count: otherDevices.length })
                : t('chat.roomBroadcast')}
            </span>
          </button>

          {dmChannels.map((channel, idx) => {
            const isSelected = activeChannelId === channel.id;
            const unread = channel.unreadCount;
            const channelTabId = dmTabIds[idx];

            if (channel.isOnline) {
              return (
                <button
                  key={channel.id}
                  id={channelTabId}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => handleSelectChannel(channel.id)}
                  className={`apple-press inline-flex items-center gap-1.5 min-h-[32px] px-3 py-1 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                  style={
                    isSelected
                      ? {
                          background: 'var(--accent-soft)',
                          border: '1px solid var(--accent)',
                          color: 'var(--accent)',
                          fontWeight: 600,
                        }
                      : {
                          background: 'var(--surface-alt)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-secondary)',
                        }
                  }
                >
                  {isSelected && <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />}
                  {!isSelected && unread > 0 && (
                    <span
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{ background: 'var(--accent)' }}
                      aria-label={t('chat.unreadLabel', { count: unread })}
                    />
                  )}
                  <span className="truncate max-w-[140px]">{channel.name}</span>
                </button>
              );
            }

            return (
              <div
                key={channel.id}
                className="inline-flex items-center rounded-full shrink-0 transition-colors"
                style={
                  isSelected
                    ? {
                        background: 'var(--accent-soft)',
                        border: '1px solid var(--accent)',
                        color: 'var(--accent)',
                      }
                    : {
                        background: 'var(--surface-alt)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-secondary)',
                      }
                }
              >
                <button
                  id={channelTabId}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => handleSelectChannel(channel.id)}
                  className={`apple-press inline-flex items-center gap-1.5 min-h-[32px] ps-3 pe-1.5 py-1 rounded-s-full text-xs whitespace-nowrap transition-colors ${
                    isSelected ? 'font-semibold' : 'font-medium'
                  } ${INTERACTIVE_FOCUS_RING_CLASS}`}
                >
                  {isSelected && <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />}
                  {!isSelected && unread > 0 && (
                    <span
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{ background: 'var(--accent)' }}
                      aria-label={t('chat.unreadLabel', { count: unread })}
                    />
                  )}
                  <span className="truncate max-w-[120px]">{channel.name}</span>
                  <span
                    className="px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                    style={{
                      background: 'var(--surface)',
                      color: 'var(--text-secondary)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    {t('common.offline')}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => handleDismissOfflineChannel(channel.id)}
                  title={t('chat.dismissOfflineChannel', { name: channel.name })}
                  aria-label={t('chat.dismissOfflineChannel', { name: channel.name })}
                  className={`apple-press inline-flex items-center justify-center w-6 h-6 min-w-[24px] min-h-[24px] me-1 rounded-full transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                  style={{
                    color: isSelected ? 'var(--accent)' : 'var(--text-secondary)',
                  }}
                >
                  <X className="w-3 h-3" aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>

        {/* Clean Minimal Chat Header */}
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
                {isBroadcastChannel ? (
                  <Users
                    className="w-4 h-4"
                    style={{ color: hasAnyPeerOnline ? 'var(--accent)' : 'var(--text-tertiary)' }}
                    aria-hidden="true"
                  />
                ) : (
                  <DeviceOsIcon os={selectedPeerOs} className="w-5 h-5" active={isSelectedPeerOnline} />
                )}
              </div>
              <span
                className={`absolute -bottom-0.5 -end-0.5 w-2.5 h-2.5 rounded-full border-2 ${
                  isSelectedPeerOnline ? 'bg-emerald-500' : 'bg-amber-400'
                }`}
                style={{ borderColor: 'var(--surface)' }}
              />
            </div>

            <div className="min-w-0">
              <h1 className="font-display text-sm font-bold truncate" style={{ color: 'var(--text-primary)' }}>
                {headerTitle}
              </h1>
              <p className="text-[11px] font-mono truncate flex items-center gap-1" style={{ color: 'var(--text-tertiary)' }}>
                {!isBroadcastChannel && <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />}
                <span className="truncate">{headerSubtitle}</span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {isHost || isMac || isWindows ? (
              <button
                type="button"
                onClick={() => onRingDevice('android')}
                disabled={!hasMobilePeer}
                className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
                title={t('tools.findPhone')}
              >
                <Volume2 className="w-3.5 h-3.5" style={{ color: 'var(--success)' }} />
                <span className="hidden sm:inline">{t('tools.ringDevice')}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onRingDevice('mac')}
                disabled={!hasAnyPeerOnline}
                className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
                title={t('tools.pingHost')}
              >
                <Bell className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                <span className="hidden sm:inline">{t('tools.pingHost')}</span>
              </button>
            )}

            {canClearChat && isBroadcastChannel && visibleMessages.length > 0 && onClearChat && (
              <button
                type="button"
                onClick={() => setIsClearConfirmOpen(true)}
                className="apple-press p-2 rounded-lg ab-icon-btn-muted transition-colors"
                title={t('chat.clearConfirm')}
                aria-label={t('chat.clearConfirm')}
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
          aria-label={headerTitle}
          className="flex-1 p-4 sm:p-5 overflow-y-auto space-y-3"
        >
          {visibleMessages.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center px-4 max-w-sm mx-auto">
              {isBroadcastChannel ? (
                <M3AirDropIcon className="w-7 h-7 mb-3" filled style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
              ) : (
                <Lock className="w-6 h-6 mb-3" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
              )}
              <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                {isBroadcastChannel
                  ? t('chat.roomBroadcast')
                  : t('chat.privateEmptyTitle', { name: selectedPeerName })}
              </p>
              <p className="text-xs mt-1" style={{ color: 'var(--text-tertiary)' }}>
                {isBroadcastChannel
                  ? t('chat.broadcastEmptyHint')
                  : t('chat.privateEmptyHint', { name: selectedPeerName })}
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                {!hasAnyPeerOnline && onOpenPairing ? (
                  <button
                    type="button"
                    onClick={onOpenPairing}
                    className="ab-btn ab-btn-primary h-8 px-3.5 text-xs"
                  >
                    <QrCode className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{t('header.pair')}</span>
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setInputText('Hello from ' + deviceName)}
                      className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                    >
                      {t('chat.send')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setInputText('https://')}
                      className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                    >
                      {t('common.share')}
                    </button>
                  </>
                )}
              </div>
            </div>
          ) : (
            <AnimatePresence initial={false}>
              {visibleMessages.map((msg, idx) => {
                const isMine = isOwnChatMessage(msg, myDeviceId, deviceName);
                const detectedUrl = extractFirstSafeUrl(msg.text);
                const isCopied = copiedId === msg.id;

                return (
                  <m.div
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
                        <DeviceOsIcon os={msg.from || selectedPeerOs} className="w-4 h-4" active />
                      </div>
                    )}

                    <div className="flex flex-col max-w-[82%] sm:max-w-[70%]">
                      {!isMine && (
                        <span className="text-[10px] font-medium mb-1 ps-1" style={{ color: 'var(--text-tertiary)' }}>
                          {msg.from}
                        </span>
                      )}

                      <div
                        className={`rounded-2xl px-3.5 py-2.5 ${isMine ? 'rounded-ee-sm' : 'rounded-es-sm'}`}
                        style={
                          isMine
                            ? { background: 'var(--text-primary)', color: 'var(--surface)' }
                            : { background: 'var(--surface-alt)', border: '1px solid var(--border)', color: 'var(--text-primary)' }
                        }
                      >
                        <p className="text-xs sm:text-sm leading-relaxed break-words whitespace-pre-wrap select-text">
                          <LinkifiedText
                            text={msg.text}
                            linkClassName={
                              isMine
                                ? 'underline underline-offset-2 text-current hover:opacity-80 select-text'
                                : 'underline underline-offset-2 text-[var(--accent)] hover:opacity-80 select-text'
                            }
                          />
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
                                {detectedUrl.text.replace(/^https?:\/\//i, '')}
                              </span>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => handleCopy(detectedUrl.href, `url-${msg.id}`)}
                                className="apple-press ab-target-min px-2.5 py-1 rounded text-[11px] font-semibold bg-black/15 dark:bg-white/15"
                              >
                                {copiedId === `url-${msg.id}` ? t('common.copied') : t('common.copy')}
                              </button>
                              {isHost ? (
                                <button
                                  type="button"
                                  onClick={() => handleOpenRemoteUrl(detectedUrl.href)}
                                  className="apple-press ab-target-min px-2.5 py-1 rounded text-[11px] font-semibold ab-btn-accent transition-colors"
                                >
                                  {t('common.open')}
                                </button>
                              ) : (
                                <ExternalOpenLink
                                  href={detectedUrl.href}
                                  className="apple-press ab-target-min px-2.5 py-1 rounded text-[11px] font-semibold ab-btn-accent transition-colors inline-flex items-center"
                                >
                                  {t('common.open')}
                                </ExternalOpenLink>
                              )}
                            </div>
                          </div>
                        )}

                        <div className="mt-1 flex items-center justify-end gap-1.5 text-[10px] font-mono opacity-60">
                          <span>
                            {new Date(msg.timestamp).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleCopy(msg.text, msg.id)}
                            className="apple-press min-w-6 min-h-6 p-1.5 inline-flex items-center justify-center shrink-0 rounded"
                            title={t('common.copy')}
                            aria-label={t('common.copy')}
                          >
                            {isCopied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                          </button>
                        </div>
                      </div>
                    </div>
                  </m.div>
                );
              })}
            </AnimatePresence>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Composer */}
        <div className="p-3 sm:p-4 shrink-0" style={{ borderTop: '1px solid var(--border)' }}>
          {isOfflineDmChannel && (
            <div
              role="status"
              className="mb-2.5 flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs"
              style={{
                background: 'rgba(245, 158, 11, 0.14)',
                border: '1px solid rgba(245, 158, 11, 0.35)',
                color: 'var(--status-warning-text)',
              }}
            >
              <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{t('chat.offlineDraftNotice', { name: selectedPeerName })}</span>
            </div>
          )}
          <form onSubmit={handleSend} className="flex items-center gap-2">
            <input
              type="text"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onPaste={(e) => {
                if (onPasteFiles?.(e.clipboardData)) {
                  e.preventDefault();
                  e.stopPropagation();
                  e.nativeEvent.stopPropagation();
                }
              }}
              placeholder={composerPlaceholder}
              className="ab-input flex-1 h-10 px-3.5 text-sm"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (isOfflineDmChannel) return;
                  handleSend();
                }
              }}
            />
            <button
              type="submit"
              disabled={isSendBlocked}
              className="ab-btn ab-btn-primary w-10 h-10 p-0 shrink-0"
              title={t('chat.send')}
              aria-label={t('chat.send')}
            >
              <M3SendIcon className="w-4 h-4" />
            </button>
          </form>
        </div>
      </div>

      <ConfirmModal
        isOpen={canClearChat && isClearConfirmOpen}
        title={t('chat.clearConfirm')}
        message={t('chat.clearConfirm')}
        confirmLabel={t('common.clearAll')}
        onConfirm={() => {
          setIsClearConfirmOpen(false);
          if (canClearChat && onClearChat) void onClearChat();
        }}
        onClose={() => setIsClearConfirmOpen(false)}
      />
    </div>
  );
};
