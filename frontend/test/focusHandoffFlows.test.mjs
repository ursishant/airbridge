import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Focus Handoff Flows Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@focus-handoff-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { SystemAboutTabPanel } from '/src/components/SystemAboutTabPanel.tsx';
import { NetworkTabPanel } from '/src/components/NetworkTabPanel.tsx';
import { PeerChat } from '/src/components/PeerChat.tsx';
import { FileTransfer } from '/src/components/FileTransfer.tsx';
import { FilePreviewModal } from '/src/components/FilePreviewModal.tsx';
import { SendUrlToDeviceButton } from '/src/components/SendUrlToDeviceButton.tsx';
import { SecurityTabPanel } from '/src/components/SecurityTabPanel.tsx';
import { AccessibleModal } from '/src/components/AccessibleModal.tsx';
import { DeviceRemoteTools } from '/src/components/DeviceRemoteTools.tsx';
import { TransferManagerProvider } from '/src/contexts/TransferManagerContext.tsx';

function RoomDirectoryHarness() {
  const [entries, setEntries] = useState([
    {
      deviceId: 'peer-1',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'iPhone 15',
      os: 'iOS',
      lastSeenAt: Date.now() - 1000,
      isOnline: true,
      battery: { level: 82, charging: false },
    },
    {
      deviceId: 'peer-2',
      roomAlias: 'Studio iPad',
      isPinned: false,
      lastKnownName: 'iPad Pro',
      os: 'iPadOS',
      lastSeenAt: Date.now() - 2000,
      isOnline: false,
      battery: null,
    },
    {
      deviceId: 'peer-3',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'Pixel 9',
      os: 'Android',
      lastSeenAt: Date.now() - 3000,
      isOnline: false,
      battery: null,
    },
  ]);

  const [peerPreferences, setPeerPreferences] = useState({
    'peer-1': {
      deviceId: 'peer-1',
      nickname: null,
      isFavorite: true,
      lastKnownName: 'iPhone 15',
      lastKnownOs: 'iOS',
      lastSeenAt: Date.now() - 1000,
    },
    'offline-fav': {
      deviceId: 'offline-fav',
      nickname: null,
      isFavorite: true,
      lastKnownName: 'Travel Laptop',
      lastKnownOs: 'macOS',
      lastSeenAt: Date.now() - 60000,
    },
  });

  const [pendingRemovals, setPendingRemovals] = useState([]);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'outside-btn',
        className: 'ab-btn ab-btn-ghost px-3 py-1.5 text-xs',
      },
      'Outside Control'
    ),
    React.createElement(RoomDirectoryCard, {
      entries,
      isHost: true,
      myDeviceId: 'host-self',
      isConnected: true,
      peerPreferences,
      pendingRemovals,
      onUpdateEntry: async (deviceId, updates) => {
        setEntries((prev) =>
          prev.map((item) => (item.deviceId === deviceId ? { ...item, ...updates } : item))
        );
        return true;
      },
      onRemoveEntry: async (deviceId) => {
        setEntries((prev) => {
          const removed = prev.find((item) => item.deviceId === deviceId);
          if (removed) {
            setPendingRemovals((curr) => [...curr, removed]);
          }
          return prev.filter((item) => item.deviceId !== deviceId);
        });
        return true;
      },
      onToggleFavoritePeer: async (peer) => {
        setPeerPreferences((prev) => {
          const existing = prev[peer.deviceId];
          const nextFav = !existing?.isFavorite;
          return {
            ...prev,
            [peer.deviceId]: {
              deviceId: peer.deviceId,
              nickname: existing?.nickname ?? null,
              isFavorite: nextFav,
              lastKnownName: peer.name,
              lastKnownOs: peer.os,
              lastSeenAt: peer.lastSeenAt,
            },
          };
        });
        return true;
      },
      onSetPeerNickname: async () => null,
    })
  );
}

function SystemAboutHarness() {
  const [confirmingStop, setConfirmingStop] = useState(false);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'mount-sentinel',
        autoFocus: true,
        className: 'ab-btn ab-btn-ghost px-3 py-1.5 text-xs',
      },
      'Mount Sentinel'
    ),
    React.createElement(SystemAboutTabPanel, {
      tabPanelProps: { id: 'sys-panel', role: 'tabpanel', 'aria-labelledby': 'sys-tab' },
      shouldReduceMotion: true,
      autostartEnabled: false,
      autostartSupported: true,
      autostartLoading: false,
      isTogglingAutostart: false,
      netActiveRuntime: { httpPort: 5050, httpsPort: 5443 },
      confirmingStop,
      isStoppingServer: false,
      isRestartingServer: false,
      systemError: '',
      installedVersionTag: 'v1.1.0',
      readyVersionTag: '',
      releaseNotesUrl: 'https://example.com',
      updateStatusBusy: false,
      updateStatusSummary: 'Up to date',
      lastCheckedLabel: 'Just now',
      isUpdateReady: false,
      updateCheckError: '',
      onToggleAutostart: () => {},
      onStartStopConfirm: () => setConfirmingStop(true),
      onCancelStopConfirm: () => setConfirmingStop(false),
      onConfirmStopServer: () => setConfirmingStop(false),
      onCheckForUpdates: () => {},
    })
  );
}

function NetworkTabHarness() {
  const [patterns, setPatterns] = useState(['eth0', 'wlan0', 'docker0']);
  const [patternInput, setPatternInput] = useState('');
  const customSpeedRef = useRef(null);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'mount-sentinel',
        autoFocus: true,
        className: 'ab-btn ab-btn-ghost px-3 py-1.5 text-xs',
      },
      'Mount Sentinel'
    ),
    React.createElement(NetworkTabPanel, {
      tabPanelProps: { id: 'net-panel', role: 'tabpanel', 'aria-labelledby': 'net-tab' },
      shouldReduceMotion: true,
      netHttpPort: '5050',
      netHttpsEnabled: true,
      netHttpsPort: '5443',
      netSpeedPreset: 'unlimited',
      netCustomSpeedMBs: '',
      customSpeedInputRef: customSpeedRef,
      netFilterMode: 'blocklist',
      netPatterns: patterns,
      netPatternInput: patternInput,
      netActiveRuntime: { httpPort: 5050, httpsPort: 5443 },
      adapterPreview: { adapters: [], primaryIp: '192.168.1.42', allIgnored: false },
      showRestartBanner: false,
      parsedPendingHttp: 5050,
      parsedPendingHttps: 5443,
      networkInputsDisabled: false,
      loadingNetwork: false,
      refreshingAdapters: false,
      netLoadFailed: false,
      netError: '',
      isRestartingServer: false,
      isSavingNetwork: false,
      isStoppingServer: false,
      onHttpPortChange: () => {},
      onHttpsEnabledChange: () => {},
      onHttpsPortChange: () => {},
      onSelectSpeedPreset: () => {},
      onCustomSpeedChange: () => {},
      onFilterModeChange: () => {},
      onPatternInputChange: setPatternInput,
      onAddPattern: () => {},
      onRemovePattern: (p) => setPatterns((prev) => prev.filter((item) => item !== p)),
      onRefreshAdapters: () => {},
      onRetryLoad: () => {},
      onApplyAndRestart: () => {},
    })
  );
}

function PeerChatHarness() {
  const mode = new URLSearchParams(window.location.search).get('uploadMode') || 'cancel';
  const [messages] = useState([
    {
      id: 'offline-hist-1',
      from: 'Studio iPad',
      fromId: 'peer-offline',
      targetId: 'host-self',
      targetName: 'MacBook Pro',
      text: 'Offline history message',
      timestamp: Date.now() - 20000,
    },
  ]);
  const [outboxMessages, setOutboxMessages] = useState([
    {
      id: 'outbox-1',
      text: 'First queued message',
      from: 'MacBook Pro',
      fromId: 'host-self',
      targetId: 'peer-offline',
      targetName: 'Studio iPad',
      timestamp: Date.now() - 5000,
      status: 'queued',
    },
    {
      id: 'outbox-2',
      text: 'Second queued message',
      from: 'MacBook Pro',
      fromId: 'host-self',
      targetId: 'peer-offline',
      targetName: 'Studio iPad',
      timestamp: Date.now() - 4000,
      status: 'queued',
    },
  ]);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'mount-sentinel',
        autoFocus: true,
        className: 'ab-btn ab-btn-ghost px-3 py-1.5 text-xs',
      },
      'Mount Sentinel'
    ),
    React.createElement(PeerChat, {
      devices: [
        {
          id: 'host-self',
          name: 'MacBook Pro',
          os: 'macOS',
          deviceType: 'desktop',
          ip: '192.168.1.42',
          connectedAt: Date.now(),
          lastSeen: Date.now(),
        },
        {
          id: 'peer-1',
          name: 'iPhone 15',
          os: 'iOS',
          deviceType: 'mobile',
          ip: '192.168.1.50',
          connectedAt: Date.now(),
          lastSeen: Date.now(),
        },
      ],
      myDeviceId: 'host-self',
      deviceName: 'MacBook Pro',
      chatMessages: messages,
      outboxMessages,
      onUpdateOutboxMessage: (id, text) => {
        setOutboxMessages((prev) => prev.map((m) => (m.id === id ? { ...m, text } : m)));
        return true;
      },
      onCancelOutboxMessage: (id) => {
        setOutboxMessages((prev) => prev.filter((m) => m.id !== id));
      },
      onSendMessage: () => (mode === 'fail-send' ? false : true),
      onUploadChatAttachments: async (files, _targetId, options) => {
        if (mode === 'cancel') {
          return await new Promise((resolve) => {
            options?.onProgress?.({
              loadedBytes: 512,
              totalBytes: 1024,
              percent: 50,
              fileCount: files.length,
              phase: 'uploading',
            });
            options?.signal?.addEventListener('abort', () => {
              setTimeout(() => resolve(null), 30);
            });
          });
        }
        return files.map((file, idx) => ({
          id: 'att-' + idx,
          name: file.name,
          size: file.size,
          mimeType: file.type || 'text/plain',
          downloadUrl: '/api/download/' + encodeURIComponent(file.name),
          isImage: false,
        }));
      },
      allowUploads: true,
      allowChat: true,
      isConnected: true,
      onRingDevice: () => {},
      isHost: true,
      showToast: () => {},
      isMac: true,
    })
  );
}

function SharedVaultHarness() {
  const theme = new URLSearchParams(window.location.search).get('theme') === 'dark' ? 'dark' : 'light';
  const [roomSettings, setRoomSettings] = useState({
    roomName: 'AirBridge Room',
    maxParticipants: 0,
    allowUploads: true,
    allowChat: true,
    allowClipboard: true,
    collisionPolicy: 'auto_suffix',
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6 max-w-4xl mx-auto',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement(
      TransferManagerProvider,
      null,
      React.createElement(FileTransfer, {
        isMac: true,
        serverInfo: {
          primaryIp: '192.168.1.42',
          port: 5050,
          httpsPort: 5443,
          mdnsActive: true,
          localHostname: 'airbridge.local',
          os: 'macOS',
          isMac: true,
          isWindows: false,
          isLinux: false,
          isHost: true,
          allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
        },
        files: [],
        vaultStatus: 'ready',
        vaultError: null,
        onOptimisticRemove: () => {},
        onRefreshFiles: () => {},
        autoReceiveDrops: false,
        onToggleAutoReceiveDrops: () => {},
        mobileTurboParallel: false,
        onToggleMobileTurboParallel: () => {},
        showToast: () => {},
        roomSettings,
        onUpdateRoomSettings: async (patch) => {
          setRoomSettings((prev) => ({ ...prev, ...patch }));
          return true;
        },
      })
    )
  );
}

function FilePreviewHarness() {
  const sampleFiles = [
    { name: 'alpha.png', path: '/api/files/alpha.png', size: 1024, uploadedAt: Date.now() - 3000 },
    { name: 'beta.png', path: '/api/files/beta.png', size: 2048, uploadedAt: Date.now() - 2000 },
    { name: 'gamma.png', path: '/api/files/gamma.png', size: 3072, uploadedAt: Date.now() - 1000 },
  ];
  const [selected, setSelected] = useState(sampleFiles[1]);
  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(FilePreviewModal, {
      file: selected,
      files: sampleFiles,
      onSelectFile: setSelected,
      onDownload: () => {},
      onClose: () => setSelected(null),
      showToast: () => {},
    })
  );
}

function SendUrlToDeviceHarness() {
  const devices = [
    { id: 'host-self', name: 'MacBook Pro', os: 'macOS', ip: '192.168.1.42', connectedAt: Date.now() - 5000 },
    { id: 'peer-1', name: 'iPhone 15', os: 'iOS', ip: '192.168.1.50', connectedAt: Date.now() - 4000 },
    { id: 'peer-2', roomAlias: 'Studio iPad', name: 'iPad Pro', os: 'iPadOS', ip: '192.168.1.51', connectedAt: Date.now() - 3000 },
    { id: 'peer-3', name: 'Pixel 9', os: 'Android', ip: '192.168.1.52', connectedAt: Date.now() - 2000 },
  ];

  useEffect(() => {
    window.__sentUrls = [];
  }, []);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-8 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(
      'div',
      { className: 'flex items-center gap-4' },
      React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'outside-btn',
          className: 'ab-btn ab-btn-ghost px-3 py-1.5 text-xs',
        },
        'Outside Control'
      ),
      React.createElement(SendUrlToDeviceButton, {
        url: 'https://airbridge.local/demo',
        devices,
        myDeviceId: 'host-self',
        isConnected: true,
        onSendUrlToDevice: (targetDeviceId, url, targetLabel) => {
          window.__sentUrls = [...(window.__sentUrls || []), { targetDeviceId, url, targetLabel }];
          return true;
        },
      })
    )
  );
}

function SecurityClipboardHarness() {
  const [policy, setPolicy] = useState({ paused: false, excludePasswords: true });
  const [isUpdating, setIsUpdating] = useState(false);

  useEffect(() => {
    window.__clipboardPolicyUpdates = [];
    window.__resolveHostClipboardPolicy = null;
  }, []);

  const handleUpdatePolicy = (patch) => {
    window.__clipboardPolicyUpdates = [...(window.__clipboardPolicyUpdates || []), patch];
    setIsUpdating(true);
    return new Promise((resolve) => {
      window.__resolveHostClipboardPolicy = () => {
        setPolicy((prev) => {
          const next = { ...prev, ...patch };
          setIsUpdating(false);
          resolve({ ok: true, policy: next });
          return next;
        });
      };
    });
  };

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(
      AccessibleModal,
      {
        isOpen: true,
        onClose: () => {},
        ariaLabel: 'Security Settings Harness',
        className: 'w-full max-w-xl p-5',
      },
      React.createElement(
        'div',
        { className: 'flex items-center justify-between mb-4' },
        React.createElement('h2', { className: 'font-display text-base font-bold' }, 'Security Settings'),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'modal-top-close',
            className: 'ab-btn ab-btn-ghost px-3 py-1 text-xs',
          },
          'Close'
        )
      ),
      React.createElement(SecurityTabPanel, {
        shouldReduceMotion: true,
        isHost: true,
        serverInfo: {
          primaryIp: '192.168.1.42',
          port: 5050,
          httpsPort: 5443,
          mdnsActive: true,
          localHostname: 'airbridge.local',
          os: 'macOS',
          isMac: true,
          isWindows: false,
          isLinux: false,
          isHost: true,
          allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
        },
        officePin: '1234',
        customPin: '',
        localEnabled: false,
        localRequireApproval: false,
        localRequireReceiveReview: false,
        defaultFolderInput: '',
        isSavingDefaultFolder: false,
        defaultFolderError: '',
        customLimit: '0',
        approvingId: null,
        isGeneratingPin: false,
        copiedPin: false,
        copiedLink: false,
        copiedFingerprint: false,
        auditState: { events: [], loading: false, error: null, loaded: true, lastLoadedAt: Date.now() },
        auditViewState: { filtered: [], counts: { all: 0, approved: 0, denied: 0, locked: 0 } },
        expandedAuditIds: new Set(),
        installedVersionTag: 'v1.2.0',
        hasUpdateVaultDestination: false,
        hasUpdateRoomSettings: false,
        hasApproveDevice: false,
        hostClipboardPolicy: policy,
        isUpdatingHostClipboardPolicy: isUpdating,
        onUpdateHostClipboardPolicy: handleUpdatePolicy,
        onToggleProtection: () => {},
        onDefaultFolderInputChange: () => {},
        onSaveDefaultFolder: (e) => e.preventDefault(),
        onToggleReceiveReview: () => {},
        onCustomLimitChange: () => {},
        onCustomLimitBlur: () => {},
        onSelectRoomLimitPreset: () => {},
        onToggleRequireApproval: () => {},
        onApproveDeviceDecision: async () => {},
        onGenerateNewPin: () => {},
        onCopyPin: () => {},
        onCopyLink: () => {},
        onCopyFingerprint: () => {},
        onRefreshAuditEvents: () => {},
        onToggleExpandedAuditId: () => {},
      })
    )
  );
}

function DeviceRemoteToolsHarness() {
  useEffect(() => {
    window.__ringCalls = [];
  }, []);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(DeviceRemoteTools, {
      isConnected: true,
      myDeviceId: 'host-self',
      serverInfo: {
        primaryIp: '192.168.1.42',
        port: 5050,
        httpsPort: 5443,
        mdnsActive: true,
        localHostname: 'airbridge.local',
        os: 'macOS',
        isMac: true,
        isWindows: false,
        isLinux: false,
        isHost: true,
        allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
      },
      devices: [
        { id: 'host-self', name: 'MacBook Pro', os: 'macOS', ip: '192.168.1.42', connectedAt: Date.now() - 5000 },
        { id: 'peer-ios', name: 'iPhone 15', os: 'iOS', ip: '192.168.1.50', connectedAt: Date.now() - 3000 },
      ],
      onRingDevice: (target, targetDeviceId, targetLabel) => {
        window.__ringCalls = [...(window.__ringCalls || []), { target, targetDeviceId, targetLabel }];
      },
      onPingMac: () => {},
      showToast: () => {},
    })
  );
}

const params = new URLSearchParams(window.location.search);
const view = params.get('view') || 'directory';

function App() {
  let content = null;
  if (view === 'directory') content = React.createElement(RoomDirectoryHarness);
  else if (view === 'system') content = React.createElement(SystemAboutHarness);
  else if (view === 'network') content = React.createElement(NetworkTabHarness);
  else if (view === 'chat') content = React.createElement(PeerChatHarness);
  else if (view === 'vault') content = React.createElement(SharedVaultHarness);
  else if (view === 'preview') content = React.createElement(FilePreviewHarness);
  else if (view === 'send-url') content = React.createElement(SendUrlToDeviceHarness);
  else if (view === 'security-clipboard') content = React.createElement(SecurityClipboardHarness);
  else if (view === 'remote-tools') content = React.createElement(DeviceRemoteToolsHarness);

  return React.createElement(
    I18nProvider,
    null,
    React.createElement(LazyMotion, { features: domAnimation }, content)
  );
}

createRoot(document.getElementById('root')).render(React.createElement(App));
`;

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) {
    return undefined;
  }
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function waitForRafs(page, count = 3) {
  await page.evaluate(
    (n) =>
      new Promise((resolve) => {
        let remaining = n;
        const tick = () => {
          remaining -= 1;
          if (remaining <= 0) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    count
  );
}

async function getActiveSummary(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return null;
    return {
      tag: el.tagName,
      role: el.getAttribute('role'),
      ariaLabel: el.getAttribute('aria-label'),
      text: (el.textContent || '').trim(),
      testId: el.getAttribute('data-testid'),
      isBody: el === document.body,
      className: typeof el.className === 'string' ? el.className : '',
    };
  });
}

async function testRoomDirectoryCard(browser, baseUrl, screenshotDir) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=directory`, { waitUntil: 'networkidle' });
    await page.waitForSelector('button[aria-haspopup="menu"]', { timeout: 10000 });

    const iphoneMoreBtn = page.locator('button[aria-haspopup="menu"][aria-label*="iPhone 15"]');
    await iphoneMoreBtn.focus();

    // ArrowDown opens menu and focuses first enabled menuitem
    await page.keyboard.press('ArrowDown');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await waitForRafs(page, 3);
    let active = await getActiveSummary(page);
    assert.equal(active?.role, 'menuitem', 'ArrowDown on More trigger must focus first enabled menuitem');
    assert.match(active?.text || '', /Edit personal nickname/i);

    // End jumps to last enabled menuitem; Home jumps back to first
    await page.keyboard.press('End');
    active = await getActiveSummary(page);
    assert.match(active?.text || '', /Edit shared alias/i);

    await page.keyboard.press('Home');
    active = await getActiveSummary(page);
    assert.match(active?.text || '', /Edit personal nickname/i);

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({ path: path.join(screenshotDir, 'focus-handoff-room-directory-menu.png') });
    }

    // Escape closes menu and restores focus to trigger
    await page.keyboard.press('Escape');
    await waitForRafs(page, 3);
    assert.equal(await page.locator('[role="menu"]').count(), 0);
    active = await getActiveSummary(page);
    assert.match(active?.ariaLabel || '', /iPhone 15/i, 'Escape must restore focus to More trigger');

    // ArrowUp opens menu and focuses last enabled menuitem
    await page.keyboard.press('ArrowUp');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await waitForRafs(page, 3);
    active = await getActiveSummary(page);
    assert.equal(active?.role, 'menuitem', 'ArrowUp on More trigger must focus last enabled menuitem');
    assert.match(active?.text || '', /Edit shared alias/i);

    // Clicking outside dismisses menu without stealing focus back to trigger
    await page.locator('[data-testid="outside-btn"]').click();
    await waitForRafs(page, 3);
    assert.equal(await page.locator('[role="menu"]').count(), 0);
    active = await getActiveSummary(page);
    assert.equal(active?.testId, 'outside-btn', 'Outside click should not steal focus from clicked control');

    // Pin in room restores focus to iPhone 15 More trigger even after moving to Pinned section
    await iphoneMoreBtn.focus();
    await page.keyboard.press('ArrowDown');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await page.locator('[role="menuitem"]:has-text("Pin in room")').click();
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Pinning must not drop focus to document.body');
    assert.match(active?.ariaLabel || '', /iPhone 15/i, 'Pinning must restore focus to row More trigger');

    // Edit shared alias -> Cancel via Escape restores focus to More trigger
    await page.keyboard.press('ArrowUp');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await page.locator('[role="menuitem"]:has-text("Edit shared alias")').click();
    await page.waitForSelector('input[aria-label*="iPhone 15"]', { timeout: 3000 });
    await page.keyboard.press('Escape');
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.match(active?.ariaLabel || '', /iPhone 15/i, 'Canceling alias edit must restore focus to More trigger');

    // Edit shared alias -> Save restores focus to More trigger
    await page.keyboard.press('ArrowUp');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await page.locator('[role="menuitem"]:has-text("Edit shared alias")').click();
    const aliasInput = page.locator('input[aria-label*="iPhone 15"]');
    await aliasInput.fill('Desk iPhone');
    await page.keyboard.press('Enter');
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Saving alias must not drop focus to document.body');
    assert.match(active?.ariaLabel || '', /Desk iPhone/i, 'Saving alias must restore focus to row More trigger');

    // Remove from favorites on server-backed row restores focus to trigger
    await page.keyboard.press('ArrowDown');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await page.locator('[role="menuitem"]:has-text("Remove from favorites")').click();
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Remove from favorites must not drop focus to document.body');
    assert.match(active?.ariaLabel || '', /Desk iPhone/i);

    // Remove offline row (Studio iPad) moves focus to next surviving row (Pixel 9)
    const ipadMoreBtn = page.locator('button[aria-haspopup="menu"][aria-label*="Studio iPad"]');
    await ipadMoreBtn.focus();
    await page.keyboard.press('ArrowUp');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await page.locator('[role="menuitem"]:has-text("Remove from room")').click();
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Removing row must not drop focus to document.body');
    assert.match(active?.ariaLabel || '', /Pixel 9/i, 'Removing row should focus next surviving row trigger');

    // Remove second offline row (Pixel 9) -> focus moves to surviving row or section fallback (never body)
    // and inline pending-removals undo strip is no longer rendered (undo is centralized in the global toast)
    await page.keyboard.press('ArrowUp');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await page.locator('[role="menuitem"]:has-text("Remove from room")').click();
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Removing second row must not drop focus to document.body');
    const inlineStripCount = await page.locator('[data-testid="room-directory-pending-removals-strip"]').count();
    assert.equal(inlineStripCount, 0, 'Inline pending-removals undo strip must not be rendered');

    console.log('  [PASS] RoomDirectoryCard: useMenuButton keyboard nav & action/removal focus handoff');
  } finally {
    await context.close();
  }
}

async function testSystemAboutTabPanel(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=system`, { waitUntil: 'networkidle' });
    await page.waitForSelector('button:has-text("Stop Server")', { timeout: 10000 });
    await waitForRafs(page, 3);

    // No mount-time focus steal
    let active = await getActiveSummary(page);
    assert.equal(active?.testId, 'mount-sentinel', 'SystemAboutTabPanel must not steal focus on mount');

    // Stop Server -> focuses Cancel
    const stopBtn = page.locator('button:has-text("Stop Server")');
    await stopBtn.focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('button:has-text("Cancel")', { timeout: 3000 });
    await waitForRafs(page, 3);

    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false);
    assert.equal(active?.text, 'Cancel', 'Activating Stop Server must focus Cancel');

    // Cancel -> restores focus to Stop Server
    await page.keyboard.press('Enter');
    await page.waitForSelector('button:has-text("Stop Server")', { timeout: 3000 });
    await waitForRafs(page, 3);

    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false);
    assert.match(active?.text || '', /Stop Server/i, 'Activating Cancel must restore focus to Stop Server');

    console.log('  [PASS] SystemAboutTabPanel: Stop Server <-> Cancel focus handoff without mount steal');
  } finally {
    await context.close();
  }
}

async function testNetworkTabPanel(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=network`, { waitUntil: 'networkidle' });
    await page.waitForSelector('button[aria-label*="eth0"]', { timeout: 10000 });
    await waitForRafs(page, 3);

    // No mount-time focus steal
    let active = await getActiveSummary(page);
    assert.equal(active?.testId, 'mount-sentinel', 'NetworkTabPanel must not steal focus on mount');

    // Remove first chip (eth0) -> focuses next chip (wlan0)
    await page.locator('button[aria-label*="eth0"]').focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 3);
    active = await getActiveSummary(page);
    assert.match(active?.ariaLabel || '', /wlan0/, 'Removing eth0 should focus next chip wlan0');

    // Remove last chip (docker0) -> focuses previous chip (wlan0)
    await page.locator('button[aria-label*="docker0"]').focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 3);
    active = await getActiveSummary(page);
    assert.match(active?.ariaLabel || '', /wlan0/, 'Removing docker0 should focus previous chip wlan0');

    // Remove final chip (wlan0) -> focuses pattern input
    await page.keyboard.press('Enter');
    await waitForRafs(page, 3);
    active = await getActiveSummary(page);
    assert.equal(active?.tag, 'INPUT', 'Removing final filter chip should focus pattern input');

    console.log('  [PASS] NetworkTabPanel: filter chip removal next/previous/input focus handoff');
  } finally {
    await context.close();
  }
}

async function testPeerChat(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
  try {
    // 1. Staged file removal & upload cancel
    const page = await context.newPage();
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=chat&uploadMode=cancel`, { waitUntil: 'networkidle' });
    await page.waitForSelector('textarea', { timeout: 10000 });
    await waitForRafs(page, 3);

    let active = await getActiveSummary(page);
    assert.equal(active?.testId, 'mount-sentinel', 'PeerChat must not steal focus on mount');

    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles([
      { name: 'alpha.txt', mimeType: 'text/plain', buffer: Buffer.from('alpha') },
      { name: 'beta.txt', mimeType: 'text/plain', buffer: Buffer.from('beta') },
      { name: 'gamma.txt', mimeType: 'text/plain', buffer: Buffer.from('gamma') },
    ]);
    await page.waitForSelector('button[aria-label*="alpha.txt"]', { timeout: 3000 });

    // Remove first staged file -> focuses next sibling (beta.txt)
    await page.locator('button[aria-label*="alpha.txt"]').focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 3);
    active = await getActiveSummary(page);
    assert.match(active?.ariaLabel || '', /beta\.txt/, 'Removing alpha.txt should focus beta.txt remove button');

    // Remove last staged file (gamma.txt) -> focuses previous sibling (beta.txt)
    await page.locator('button[aria-label*="gamma.txt"]').focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 3);
    active = await getActiveSummary(page);
    assert.match(active?.ariaLabel || '', /beta\.txt/, 'Removing gamma.txt should focus beta.txt remove button');

    // Remove remaining staged file -> focuses composer textarea
    await page.keyboard.press('Enter');
    await waitForRafs(page, 3);
    active = await getActiveSummary(page);
    assert.equal(active?.tag, 'TEXTAREA', 'Removing last staged file must focus composer textarea');

    // Stage a file, start upload, cancel upload -> restores focus to composer textarea once re-enabled
    await fileInput.setInputFiles([
      { name: 'upload.txt', mimeType: 'text/plain', buffer: Buffer.from('upload-body') },
    ]);
    await page.locator('button[type="submit"]').click();
    const cancelUploadBtn = page.locator('button:has-text("Cancel")');
    await cancelUploadBtn.waitFor({ state: 'visible', timeout: 3000 });
    await cancelUploadBtn.focus();
    await page.keyboard.press('Enter');
    await cancelUploadBtn.waitFor({ state: 'hidden', timeout: 3000 });
    await page.waitForFunction(() => {
      const ta = document.querySelector('textarea');
      return Boolean(ta && !ta.disabled);
    }, { timeout: 3000 });
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.tag, 'TEXTAREA', 'Canceling upload must restore focus to composer textarea');

    // 2. Discard pending uploaded attachments -> restores focus to composer textarea
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=chat&uploadMode=fail-send`, { waitUntil: 'networkidle' });
    await page.waitForSelector('textarea', { timeout: 10000 });
    await page.locator('input[type="file"]').setInputFiles([
      { name: 'retry.txt', mimeType: 'text/plain', buffer: Buffer.from('retry-body') },
    ]);
    await page.locator('button[type="submit"]').click();
    const discardBtn = page.locator('button:has-text("Discard")');
    await discardBtn.waitFor({ state: 'visible', timeout: 3000 });
    await discardBtn.focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.tag, 'TEXTAREA', 'Discarding pending attachments must restore focus to composer textarea');

    // 3. Channel switcher uses zero CSS order interleaving, outbox edit/cancel & offline dismiss restore focus
    const tabOrderCheck = await page.evaluate(() => {
      const tablist = document.querySelector('[role="tablist"]');
      const tabs = Array.from(tablist?.querySelectorAll('[role="tab"]') || []);
      const orders = tabs.map((el) => window.getComputedStyle(el).order);
      const xs = tabs.map((el) => el.getBoundingClientRect().x);
      return {
        tablistDisplay: tablist ? window.getComputedStyle(tablist).display : null,
        orders,
        isMonotonicX: xs.every((x, i) => i === 0 || x >= xs[i - 1]),
      };
    });
    assert.notEqual(tabOrderCheck.tablistDisplay, 'contents', 'PeerChat tablist must not use display: contents');
    assert.equal(
      tabOrderCheck.orders.every((o) => o === '0'),
      true,
      `PeerChat tabs must not use CSS order interleaving, got: ${JSON.stringify(tabOrderCheck.orders)}`
    );
    assert.equal(tabOrderCheck.isMonotonicX, true, 'PeerChat tab DOM order must match visual horizontal order');

    // Switch to offline Studio iPad channel (has 2 queued outbox messages)
    await page.getByRole('tab', { name: /Studio iPad/i }).click();
    await waitForRafs(page, 2);

    // Edit first outbox message, then cancel editing -> restores focus to composer textarea
    await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
    await waitForRafs(page, 2);
    const cancelEditBtn = page.locator('div:has(> span:has-text("Editing queued message")) button:has-text("Cancel")');
    await cancelEditBtn.focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.tag, 'TEXTAREA', 'Canceling outbox edit must restore focus to composer textarea');

    // Cancel first outbox item -> restores focus to surviving second outbox item's Cancel button
    const outboxCancelBtns = page.locator('[role="log"] button:has-text("Cancel")');
    assert.equal(await outboxCancelBtns.count(), 2);
    await outboxCancelBtns.first().focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Canceling first outbox item must not drop focus to document.body');
    assert.equal(active?.text, 'Cancel', 'Canceling first outbox item should focus surviving outbox Cancel button');

    // Cancel last outbox item -> restores focus to composer textarea
    await page.keyboard.press('Enter');
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.tag, 'TEXTAREA', 'Canceling last outbox item must restore focus to composer textarea');

    // Dismiss offline Studio iPad channel from header -> restores focus to surviving Room Broadcast tab
    const dismissOfflineBtn = page.getByRole('button', { name: 'Dismiss Studio iPad channel' });
    await dismissOfflineBtn.focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Dismissing offline channel must not drop focus to document.body');
    assert.equal(active?.role, 'tab', 'Dismissing offline channel must focus surviving channel tab');

    console.log('  [PASS] PeerChat: staged removal, upload cancel, outbox cancel, DOM order, and offline dismiss focus handoff');
  } finally {
    await context.close();
  }
}

async function testJoinRoomNetworkError(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.route('**/api/office/redeem-code', async (route) => {
      await route.abort('failed');
    });

    await page.goto(`${baseUrl}/join`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.digit-input', { timeout: 10000 });

    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('123456');
    await page.locator('#join-submit').click();

    await page.waitForFunction(() => {
      const status = document.querySelector('[data-testid="join-status"]');
      const first = document.querySelector('.digit-input');
      return Boolean(
        status &&
          status.getAttribute('role') === 'alert' &&
          !status.classList.contains('sr-only') &&
          first &&
          !first.disabled
      );
    }, { timeout: 5000 });
    await waitForRafs(page, 4);

    const active = await page.evaluate(() => {
      const el = document.activeElement;
      return {
        isBody: el === document.body,
        dataIndex: el?.getAttribute?.('data-index') ?? null,
        isDigitInput: el?.classList?.contains('digit-input') ?? false,
      };
    });
    assert.equal(active.isBody, false, 'JoinRoomPage network error must not leave focus on document.body');
    assert.equal(active.isDigitInput, true, 'JoinRoomPage network error must focus a digit input');
    assert.equal(active.dataIndex, '0', 'JoinRoomPage network error must restore focus to first digit input');

    console.log('  [PASS] JoinRoomPage: network error restores focus to first digit input');
  } finally {
    await context.close();
  }
}

async function testFileTransferVaultOptionsEscape(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.route('**/api/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=vault`, { waitUntil: 'networkidle' });
    const trigger = page.locator('button[aria-expanded][aria-label="More vault options"]');
    await trigger.waitFor({ state: 'visible', timeout: 10000 });
    await trigger.click();
    assert.equal(await trigger.getAttribute('aria-expanded'), 'true', 'Vault Options popover must open');

    const receiveBtn = page.getByRole('button', { name: /Receive Link/i });
    await receiveBtn.waitFor({ state: 'visible', timeout: 3000 });
    await receiveBtn.focus();
    await page.keyboard.press('Escape');
    await waitForRafs(page, 4);

    assert.equal(await trigger.getAttribute('aria-expanded'), 'false', 'Escape must close Vault Options popover');
    const active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Escape in Vault Options must not drop focus to document.body');
    assert.equal(active?.ariaLabel, 'More vault options', 'Escape in Vault Options must restore focus to trigger button');

    console.log('  [PASS] FileTransfer: Vault Options popover Escape restores focus to trigger button');
  } finally {
    await context.close();
  }
}

async function testFilePreviewBoundaryChevrons(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=preview`, { waitUntil: 'networkidle' });

    // Start at middle file (beta.png): click Prev chevron -> reaches alpha.png (Prev unmounts) -> focuses Next chevron
    const prevBtn = page.locator('button[aria-label^="Previous:"]');
    await prevBtn.waitFor({ state: 'visible', timeout: 10000 });
    await prevBtn.focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 4);

    assert.equal(await page.locator('button[aria-label^="Previous:"]').count(), 0, 'Prev chevron must unmount at first file');
    let active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Reaching first file must not drop focus to document.body');
    assert.match(active?.ariaLabel || '', /^Next:/, 'Reaching first file must move focus to Next chevron');

    // Navigate forward twice to reach last file (gamma.png) -> Next unmounts -> focuses Prev chevron
    await page.keyboard.press('Enter');
    await waitForRafs(page, 3);
    const nextBtn = page.locator('button[aria-label^="Next:"]');
    await nextBtn.focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 4);

    assert.equal(await page.locator('button[aria-label^="Next:"]').count(), 0, 'Next chevron must unmount at last file');
    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Reaching last file must not drop focus to document.body');
    assert.match(active?.ariaLabel || '', /^Previous:/, 'Reaching last file must move focus to Previous chevron');

    console.log('  [PASS] FilePreviewModal: boundary chevron navigation moves focus to opposite chevron');
  } finally {
    await context.close();
  }
}

async function testSharedVaultCollisionPolicyFocus(browser, baseUrl, screenshotDir) {
  for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
    try {
      const page = await context.newPage();
      await page.route('**/api/**', async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });

      await page.goto(`${baseUrl}/__focus-handoff-harness?view=vault&theme=${theme}`, { waitUntil: 'networkidle' });
      const moreOptionsBtn = page.getByRole('button', { name: 'More vault options' });
      await moreOptionsBtn.waitFor({ state: 'visible', timeout: 10000 });
      await moreOptionsBtn.click();

      const policySelect = page.locator('[data-testid="collision-policy-select"]');
      await policySelect.waitFor({ state: 'visible', timeout: 5000 });

      // Focus the preceding popover button and press Tab so :focus-visible triggers on <select>
      const autoSaveBtn = page.locator('button[aria-pressed]').last();
      await autoSaveBtn.focus();
      await page.keyboard.press('Tab');
      await page.evaluate(async () => {
        const el = document.activeElement;
        if (el && typeof el.getAnimations === 'function') {
          await Promise.all(el.getAnimations().map((anim) => anim.finished.catch(() => {})));
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      const focusStyle = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el) return null;
        const style = window.getComputedStyle(el);
        return {
          tag: el.tagName,
          testId: el.getAttribute('data-testid'),
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          outlineOffset: style.outlineOffset,
          boxShadow: style.boxShadow,
          borderRadius: style.borderRadius,
        };
      });

      assert.ok(focusStyle, `[${theme}] Collision policy select must be focused`);
      assert.equal(focusStyle.tag, 'SELECT', `[${theme}] Tab from Auto-save toggle must focus collision policy select`);
      assert.equal(focusStyle.testId, 'collision-policy-select');
      assert.equal(focusStyle.outlineStyle, 'solid', `[${theme}] Collision policy select must have solid focus outline`);
      assert.equal(focusStyle.outlineWidth, '2px', `[${theme}] Collision policy select must have 2px focus outline`);
      assert.equal(focusStyle.outlineOffset, '2px', `[${theme}] Collision policy select must have 2px outline offset`);
      assert.notEqual(
        focusStyle.boxShadow,
        'none',
        `[${theme}] Collision policy select must keep two-color focus offset box-shadow`
      );
      assert.notEqual(
        focusStyle.borderRadius,
        '0px',
        `[${theme}] Collision policy select must have rounded corners for focus ring clarity`
      );

      if (screenshotDir) {
        fs.mkdirSync(screenshotDir, { recursive: true });
        await page.screenshot({ path: path.join(screenshotDir, `shared-vault-collision-policy-focus-${theme}.png`) });
      }
    } finally {
      await context.close();
    }
  }
  console.log('  [PASS] FileTransfer: Shared Vault collision policy select focus indicator (light & dark)');
}

async function testSendUrlToDeviceButton(browser, baseUrl, screenshotDir) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=send-url`, { waitUntil: 'networkidle' });

    const trigger = page.locator('[data-testid="send-url-to-device-btn"]');
    await trigger.waitFor({ state: 'visible', timeout: 10000 });
    await trigger.focus();

    // Opening the menu focuses the first device item
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="send-url-device-menu"]', { timeout: 3000 });
    await waitForRafs(page, 2);

    let active = await getActiveSummary(page);
    assert.equal(active?.role, 'menuitem', 'Opening SendUrlToDeviceButton must focus first menuitem');
    assert.equal(active?.testId, 'send-url-target-peer-1');

    // ArrowDown, End, wrap ArrowDown, wrap ArrowUp, Home navigation
    await page.keyboard.press('ArrowDown');
    active = await getActiveSummary(page);
    assert.equal(active?.testId, 'send-url-target-peer-2', 'ArrowDown must advance to second device');

    await page.keyboard.press('End');
    active = await getActiveSummary(page);
    assert.equal(active?.testId, 'send-url-target-peer-3', 'End must move to last device');

    await page.keyboard.press('ArrowDown');
    active = await getActiveSummary(page);
    assert.equal(active?.testId, 'send-url-target-peer-1', 'ArrowDown on last device must wrap to first');

    await page.keyboard.press('ArrowUp');
    active = await getActiveSummary(page);
    assert.equal(active?.testId, 'send-url-target-peer-3', 'ArrowUp on first device must wrap to last');

    await page.keyboard.press('Home');
    active = await getActiveSummary(page);
    assert.equal(active?.testId, 'send-url-target-peer-1', 'Home must move to first device');

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({ path: path.join(screenshotDir, 'focus-handoff-send-url-menu.png') });
    }

    // Escape closes menu and restores focus to send-url-to-device-btn
    await page.keyboard.press('Escape');
    await waitForRafs(page, 2);
    assert.equal(await page.locator('[data-testid="send-url-device-menu"]').count(), 0);
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Escape must not drop focus to document.body');
    assert.equal(active?.testId, 'send-url-to-device-btn', 'Escape must restore focus to trigger');

    // Reopen with ArrowDown, select second device with Enter -> restores focus to trigger
    await page.keyboard.press('ArrowDown');
    await page.waitForSelector('[data-testid="send-url-device-menu"]', { timeout: 3000 });
    await waitForRafs(page, 2);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await waitForRafs(page, 2);

    assert.equal(await page.locator('[data-testid="send-url-device-menu"]').count(), 0);
    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Selecting device must not drop focus to document.body');
    assert.equal(active?.testId, 'send-url-to-device-btn', 'Selecting device must restore focus to trigger');

    const sentUrls = await page.evaluate(() => window.__sentUrls || []);
    assert.equal(sentUrls.length, 1);
    assert.equal(sentUrls[0].targetDeviceId, 'peer-2');

    console.log('  [PASS] SendUrlToDeviceButton: menu focus-on-open, arrow/Home/End nav, and Escape/select focus restore');
  } finally {
    await context.close();
  }
}

async function testSecurityTabHostClipboardFocus(browser, baseUrl, screenshotDir) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=security-clipboard`, { waitUntil: 'networkidle' });

    const section = page.locator('[data-testid="host-clipboard-privacy-section"]');
    await section.waitFor({ state: 'visible', timeout: 10000 });

    const switches = section.locator('button[role="switch"]');
    assert.equal(await switches.count(), 2, 'Host Clipboard Privacy section must render two ToggleCard switches');

    for (let idx = 0; idx < 2; idx += 1) {
      const targetSwitch = switches.nth(idx);
      const expectedAriaLabel = await targetSwitch.getAttribute('aria-label');
      await targetSwitch.focus();
      await page.keyboard.press('Enter');
      await waitForRafs(page, 4);

      assert.equal(
        await section.getAttribute('aria-busy'),
        'true',
        `Switch #${idx + 1} update must set aria-busy="true" on host-clipboard-privacy-section`
      );
      assert.equal(
        await targetSwitch.isDisabled(),
        false,
        `Switch #${idx + 1} must not toggle native disabled while updating`
      );

      let active = await getActiveSummary(page);
      assert.equal(active?.isBody, false, `Switch #${idx + 1} must not drop focus to document.body`);
      assert.notEqual(
        active?.testId,
        'modal-top-close',
        `Switch #${idx + 1} must not jump modal focus back to top close button`
      );
      assert.equal(
        active?.ariaLabel,
        expectedAriaLabel,
        `Switch #${idx + 1} must retain focus while PATCH is in flight`
      );

      if (idx === 0 && screenshotDir) {
        fs.mkdirSync(screenshotDir, { recursive: true });
        await page.screenshot({ path: path.join(screenshotDir, 'focus-handoff-security-clipboard-busy.png') });
      }

      // Duplicate activation while busy must be ignored
      const countBeforeDup = await page.evaluate(() => (window.__clipboardPolicyUpdates || []).length);
      await page.keyboard.press('Enter');
      await waitForRafs(page, 2);
      const countAfterDup = await page.evaluate(() => (window.__clipboardPolicyUpdates || []).length);
      assert.equal(countAfterDup, countBeforeDup, `Switch #${idx + 1} must ignore duplicate activations while busy`);

      // Resolve in-flight update and verify aria-busy clears while focus remains on switch
      await page.evaluate(() => {
        window.__resolveHostClipboardPolicy?.();
      });
      await waitForRafs(page, 3);
      assert.equal(
        await section.getAttribute('aria-busy'),
        null,
        `Switch #${idx + 1} completion must clear aria-busy on host-clipboard-privacy-section`
      );
      active = await getActiveSummary(page);
      assert.equal(active?.ariaLabel, expectedAriaLabel, `Switch #${idx + 1} must keep focus after completion`);
    }

    console.log('  [PASS] SecurityTabPanel: Host Clipboard Privacy ToggleCard switches keep modal focus & set section aria-busy');
  } finally {
    await context.close();
  }
}

async function testRoomDashboardHostClipboardSyncFocus(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();

    const mockServerInfo = {
      primaryIp: '192.168.1.42',
      port: 5050,
      httpsPort: 5443,
      mdnsActive: true,
      localHostname: 'airbridge.local',
      os: 'macOS',
      isMac: true,
      isWindows: false,
      isLinux: false,
      isHost: true,
      allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
      officeSecurity: { enabled: false, locked: false, requireApproval: false },
      hostClipboardSync: { paused: false, excludePasswords: true },
    };

    await page.addInitScript((info) => {
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        constructor(url) {
          this.url = url;
          this.readyState = MockWebSocket.CONNECTING;
          this.listeners = new Map();
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            const openEvent = new Event('open');
            this.onopen?.(openEvent);
            this._emit('open', openEvent);
            const initMsg = new MessageEvent('message', {
              data: JSON.stringify({
                type: 'init',
                deviceId: 'host-self',
                devices: [
                  { id: 'host-self', name: 'MacBook Pro', os: 'macOS', ip: '192.168.1.42', connectedAt: Date.now() },
                ],
                serverInfo: info,
                roomSettings: {
                  roomName: 'AirBridge Room',
                  maxParticipants: 0,
                  allowUploads: true,
                  allowChat: true,
                  allowClipboard: true,
                },
                clipboard: [],
                chat: [],
                files: [],
              }),
            });
            this.onmessage?.(initMsg);
            this._emit('message', initMsg);
          }, 10);
        }
        addEventListener(type, fn) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type).add(fn);
        }
        removeEventListener(type, fn) {
          this.listeners.get(type)?.delete(fn);
        }
        _emit(type, ev) {
          for (const fn of this.listeners.get(type) || []) fn(ev);
        }
        send() {}
        close() {
          this.readyState = MockWebSocket.CLOSED;
        }
      }
      window.WebSocket = MockWebSocket;
    }, mockServerInfo);

    let patchCount = 0;
    let resolvePatchRoute = null;
    const patchStarted = new Promise((resolve) => {
      resolvePatchRoute = { notifyStarted: resolve, release: null };
    });

    await page.route('**/api/**', async (route) => {
      const urlObj = new URL(route.request().url());
      const pathname = urlObj.pathname;
      const method = route.request().method();

      if (pathname === '/api/info') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockServerInfo) });
        return;
      }
      if (pathname === '/api/files') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ files: [] }) });
        return;
      }
      if (pathname === '/api/clipboard/host-sync' && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, hostClipboardSync: { paused: false, excludePasswords: true } }),
        });
        return;
      }
      if (pathname === '/api/clipboard/host-sync' && method === 'PATCH') {
        patchCount += 1;
        resolvePatchRoute.notifyStarted();
        await new Promise((resolve) => {
          resolvePatchRoute.release = resolve;
        });
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, hostClipboardSync: { paused: true, excludePasswords: true } }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    const liveSwitch = page.locator('button[role="switch"][aria-checked]').first();
    await liveSwitch.waitFor({ state: 'visible', timeout: 15000 });
    // Ensure host clipboard privacy indicator is visible so we know serverInfo.isHost is loaded
    await page.locator('[data-testid="host-clipboard-privacy-indicator"]').waitFor({ state: 'visible', timeout: 10000 });

    await liveSwitch.focus();
    await page.keyboard.press('Enter');
    await patchStarted;
    await waitForRafs(page, 4);

    assert.equal(
      await liveSwitch.evaluate((el) => el.hasAttribute('disabled')),
      false,
      'Host Live Clipboard Sync switch must not set native disabled while updating'
    );
    assert.equal(await liveSwitch.getAttribute('aria-disabled'), 'true', 'Switch must set aria-disabled="true" during PATCH');
    assert.equal(await liveSwitch.getAttribute('aria-busy'), 'true', 'Switch must set aria-busy="true" during PATCH');

    let active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Host Live Clipboard Sync switch must not drop focus to document.body');
    assert.equal(active?.role, 'switch', 'Focus must remain on the Host Live Clipboard Sync switch during PATCH');

    // Duplicate activation during PATCH must be ignored
    await page.keyboard.press('Enter');
    await waitForRafs(page, 2);
    assert.equal(patchCount, 1, 'Duplicate activation during in-flight PATCH must be ignored');

    // Complete PATCH and verify busy/disabled attributes clear while focus stays on switch
    resolvePatchRoute.release?.();
    await page.waitForFunction(() => {
      const sw = document.querySelector('button[role="switch"][aria-checked]');
      return Boolean(sw && sw.getAttribute('aria-busy') === null && sw.getAttribute('aria-checked') === 'false');
    }, { timeout: 5000 });
    await waitForRafs(page, 2);

    assert.equal(await liveSwitch.getAttribute('aria-disabled'), null, 'aria-disabled must clear after PATCH completes');
    active = await getActiveSummary(page);
    assert.equal(active?.role, 'switch', 'Focus must remain on switch after PATCH completes');

    console.log('  [PASS] RoomDashboardApp: Host Live Clipboard Sync switch retains focus with aria-disabled & aria-busy');
  } finally {
    await context.close();
  }
}

async function testDeviceRemoteToolsRingFocus(browser, baseUrl, screenshotDir) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=remote-tools`, { waitUntil: 'networkidle' });

    const ringBtn = page.getByRole('button', { name: /^(Ring Device|Ringing\.\.\.)$/ });
    await ringBtn.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await ringBtn.textContent(), 'Ring Device', 'Initial button label should be Ring Device');
    await ringBtn.focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 4);

    assert.equal(
      await ringBtn.evaluate((el) => el.hasAttribute('disabled')),
      false,
      'Ring Device button must not set native disabled during cooldown'
    );
    assert.equal(await ringBtn.getAttribute('aria-disabled'), 'true', 'Ring Device button must set aria-disabled="true" during cooldown');
    assert.equal(await ringBtn.getAttribute('aria-busy'), 'true', 'Ring Device button must set aria-busy="true" during cooldown');

    const active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Ring Device activation must not drop focus to document.body');
    assert.equal(active?.text, 'Ringing...', 'Ring Device button must keep focus during 5000 ms cooldown');

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({ path: path.join(screenshotDir, 'focus-handoff-ring-device-cooldown.png') });
    }

    // Re-activating during cooldown must be ignored
    await page.keyboard.press('Enter');
    await waitForRafs(page, 2);
    const ringCalls = await page.evaluate(() => window.__ringCalls || []);
    assert.equal(ringCalls.length, 1, 'Ring Device must ignore duplicate activations during cooldown');

    console.log('  [PASS] DeviceRemoteTools: Ring Device button retains focus with aria-disabled & aria-busy during cooldown');
  } finally {
    await context.close();
  }
}

async function main() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
    },
    plugins: [
      {
        name: 'focus-handoff-harness',
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/__focus-handoff-harness') {
              const transformed = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@focus-handoff-harness') return '\0focus-handoff-harness';
          return null;
        },
        load(id) {
          if (id === '\0focus-handoff-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer?.address();
  const port = typeof address === 'object' && address ? address.port : 5173;
  const baseUrl = `http://127.0.0.1:${port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  const screenshotDir = process.env.FOCUS_SCREENSHOT_DIR || '';

  try {
    console.log('\nRunning focus handoff & menu button accessibility flow tests:');
    await testRoomDirectoryCard(browser, baseUrl, screenshotDir);
    await testSystemAboutTabPanel(browser, baseUrl);
    await testNetworkTabPanel(browser, baseUrl);
    await testPeerChat(browser, baseUrl);
    await testFileTransferVaultOptionsEscape(browser, baseUrl);
    await testFilePreviewBoundaryChevrons(browser, baseUrl);
    await testSharedVaultCollisionPolicyFocus(browser, baseUrl, screenshotDir);
    await testJoinRoomNetworkError(browser, baseUrl);
    await testSendUrlToDeviceButton(browser, baseUrl, screenshotDir);
    await testSecurityTabHostClipboardFocus(browser, baseUrl, screenshotDir);
    await testRoomDashboardHostClipboardSyncFocus(browser, baseUrl);
    await testDeviceRemoteToolsRingFocus(browser, baseUrl, screenshotDir);
    console.log('\nAll focus handoff and menu button flow tests passed.');
  } finally {
    await browser.close();
    await server.close();
  }
}

main().catch((err) => {
  console.error('focusHandoffFlows test failed:', err);
  process.exit(1);
});
