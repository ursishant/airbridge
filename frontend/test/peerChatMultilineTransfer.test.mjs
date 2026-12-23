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
    <title>AirBridge Multiline Chat &amp; DM Transfer Routing Test Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@peerchat-multiline-transfer-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useRef, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider, useTranslation } from '/src/i18n/index.ts';
import { Header } from '/src/components/Header.tsx';
import { PeerChat } from '/src/components/PeerChat.tsx';
import { ROOM_BROADCAST_CHANNEL } from '/src/utils/chatChannels.ts';
import { resolveChatTransferRouting, formatChatStagedToastMessage } from '/src/utils/chatTransferRouting.ts';
import { extractFilesFromClipboardData } from '/src/utils/clipboard.ts';
import { useStagingQueue } from '/src/hooks/useStagingQueue.ts';
import { partitionHiddenFiles } from '/src/utils/folderUpload.ts';

const MOCK_SERVER_INFO = {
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
  tlsFingerprint: 'AA:BB:CC:DD:EE:FF:11:22:33:44:55:66',
  allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
};

const DEVICES = [
  { id: 'dev-host', name: 'MacBook Pro', os: 'macOS', ip: '192.168.1.42', connectedAt: Date.now() - 120000 },
  { id: 'peer-iphone', name: 'iPhone 15 Pro', os: 'iOS', ip: '192.168.1.51', connectedAt: Date.now() - 90000 },
  { id: 'peer-mac', name: 'MacBook Air', os: 'macOS', ip: '192.168.1.64', connectedAt: Date.now() - 60000 },
];

const INITIAL_MESSAGES = [
  {
    id: 'msg-1',
    from: 'iPhone 15 Pro',
    fromId: 'peer-iphone',
    targetId: 'dev-host',
    targetName: 'MacBook Pro',
    text: 'Can you send the updated screenshot and checklist?',
    timestamp: Date.now() - 60000,
  },
];

const ROOM_SETTINGS = {
  roomName: 'AirBridge Room',
  maxParticipants: 0,
  allowUploads: true,
  allowChat: true,
  allowClipboard: true,
};

function HarnessApp() {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState('chat');
  const [activeChannelId, setActiveChannelId] = useState('peer-iphone');
  const [messages, setMessages] = useState(INITIAL_MESSAGES);
  const [selectedTargetIds, setSelectedTargetIds] = useState([]);
  const [activeToast, setActiveToast] = useState(null);
  const { stagedItems, stageFiles } = useStagingQueue();
  const msgCounterRef = useRef(2);

  const showToast = useCallback((message, type = 'info', options = undefined) => {
    setActiveToast({
      id: Date.now(),
      message,
      type,
      ...(options?.actionLabel ? { actionLabel: options.actionLabel } : {}),
      ...(options?.onAction
        ? {
            onAction: () => {
              setActiveToast(null);
              options.onAction();
            },
          }
        : {}),
    });
  }, []);

  const stageFromChat = useCallback((files, channelId) => {
    const normalized = Array.from(files).map((file) => ({
      file,
      relativePath: file.name,
    }));
    const { shareable, skippedHidden } = partitionHiddenFiles(normalized);
    if (shareable.length === 0) {
      showToast('Hidden dotfiles blocked', 'error');
      return;
    }
    const routing = resolveChatTransferRouting(channelId, DEVICES, []);
    setSelectedTargetIds(routing.explicitTargetIds);
    const { addedCount, duplicateCount } = stageFiles(shareable);
    const recipientLabel = routing.isBroadcast
      ? t('chat.roomBroadcast')
      : (routing.recipientName || t('chat.roomBroadcast'));
    const singleFileName = shareable.length === 1 ? shareable[0].file.name : undefined;
    const message = formatChatStagedToastMessage({
      addedCount,
      duplicateCount,
      skippedHiddenCount: skippedHidden.length,
      singleFileName,
      recipientLabel,
    });
    showToast(message, addedCount > 0 ? 'success' : 'info', {
      actionLabel: t('chat.viewInTransfer'),
      onAction: () => setActiveTab('files'),
    });
  }, [stageFiles, showToast, t]);

  const handlePasteFiles = useCallback((clipboardData, channelId) => {
    const pasted = extractFilesFromClipboardData(clipboardData);
    if (pasted.length === 0) return false;
    stageFromChat(pasted, channelId);
    return true;
  }, [stageFromChat]);

  const handleAttachFiles = useCallback((files, channelId) => {
    stageFromChat(files, channelId);
  }, [stageFromChat]);

  const handleSendMessage = useCallback((text, targetId, targetName) => {
    const id = 'msg-' + (msgCounterRef.current++);
    setMessages((prev) => [
      ...prev,
      {
        id,
        from: 'MacBook Pro',
        fromId: 'dev-host',
        ...(targetId ? { targetId, targetName } : {}),
        text,
        timestamp: Date.now(),
      },
    ]);
    return true;
  }, []);

  window.__harnessState = {
    activeTab,
    activeChannelId,
    selectedTargetIds,
    stagedNames: stagedItems.map((item) => item.file.name),
    messages,
  };

  return React.createElement(
    'div',
    {
      className: 'min-h-screen flex flex-col font-sans',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement(Header, {
      isConnected: true,
      connectionState: 'connected',
      devices: DEVICES,
      myDeviceId: 'dev-host',
      serverInfo: MOCK_SERVER_INFO,
      deviceName: 'MacBook Pro',
      roomSettings: ROOM_SETTINGS,
      uiPrefs: {
        accentColor: 'blue',
        confettiEnabled: false,
        soundEnabled: false,
        compactStage: false,
        language: 'en',
        desktopNotificationsEnabled: false,
        autoClearCompletedTransfers: false,
      },
      onUpdateUiPrefs: () => {},
      onUpdateRoomSettings: async () => true,
      theme: 'light',
      activeTab,
      onTabChange: setActiveTab,
      transferCount: stagedItems.length,
      chatCount: messages.length,
      activeToast,
      onToggleTheme: () => {},
      onOpenQR: () => {},
      onOpenOnTheGo: () => {},
      onUpdateName: () => {},
      onRingPhone: () => {},
      onPingMac: () => {},
    }),
    React.createElement(
      'main',
      { className: 'flex-1 max-w-5xl w-full mx-auto px-6 pt-16 sm:pt-24 pb-12' },
      activeTab === 'chat'
        ? React.createElement(PeerChat, {
            devices: DEVICES,
            myDeviceId: 'dev-host',
            deviceName: 'MacBook Pro',
            chatMessages: messages,
            onSendMessage: handleSendMessage,
            onPasteFiles: handlePasteFiles,
            onAttachFiles: handleAttachFiles,
            onRingDevice: () => {},
            isHost: true,
            showToast: (msg) => showToast(msg, 'info'),
            isMac: true,
            serverInfo: MOCK_SERVER_INFO,
            activeChannelId,
            onSelectChannel: setActiveChannelId,
          })
        : React.createElement(
            'section',
            { className: 'ab-card p-6 space-y-3', 'data-testid': 'transfer-view' },
            React.createElement('h1', { className: 'text-base font-bold' }, 'Transfer Queue'),
            React.createElement(
              'p',
              { className: 'text-sm', 'data-testid': 'transfer-targets' },
              selectedTargetIds.length > 0
                ? 'Recipients: ' + selectedTargetIds.join(', ')
                : 'Recipients: Room Broadcast'
            ),
            React.createElement(
              'ul',
              { className: 'list-disc pl-5 text-sm', 'data-testid': 'staged-files-list' },
              stagedItems.map((item) => React.createElement('li', { key: item.id }, item.file.name))
            )
          )
    )
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(
    LazyMotion,
    { features: domAnimation, strict: true },
    React.createElement(I18nProvider, null, React.createElement(HarnessApp))
  )
);
`;

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) return bundled;
  } catch {
    // fallback below
  }
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

const server = await createServer({
  root: frontendRoot,
  server: { port: 0, host: '127.0.0.1' },
  logLevel: 'silent',
  plugins: [
    {
      name: 'peerchat-multiline-transfer-harness',
      configureServer(srv) {
        srv.middlewares.use('/peerchat-multiline-transfer.html', async (req, res) => {
          const transformed = await srv.transformIndexHtml(req.originalUrl || '/peerchat-multiline-transfer.html', HARNESS_HTML);
          res.setHeader('Content-Type', 'text/html');
          res.end(transformed);
        });
      },
      resolveId(id) {
        if (id === '/@peerchat-multiline-transfer-harness') return '\0peerchat-multiline-transfer-harness';
        return null;
      },
      load(id) {
        if (id === '\0peerchat-multiline-transfer-harness') return HARNESS_ENTRY;
        return null;
      },
    },
  ],
});

await server.listen();
const address = server.httpServer.address();
const baseUrl = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({
  headless: true,
  executablePath: resolveChromiumExecutable(),
  args: ['--no-sandbox', '--disable-setuid-sandbox'],
});

try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  const page = await context.newPage();
  page.on('pageerror', (err) => console.error('PAGEERROR:', err));
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.error('CONSOLE ERROR:', msg.text());
  });
  await page.goto(`${baseUrl}/peerchat-multiline-transfer.html`);

  const composer = page.locator('textarea');
  await composer.waitFor({ state: 'visible', timeout: 5000 });

  // 1. Multiline composition with Shift+Enter, auto-grow up to 5 lines, internal scroll past 5 lines
  const initialHeight = await composer.evaluate((el) => el.getBoundingClientRect().height);
  assert.ok(initialHeight >= 38 && initialHeight <= 44, `Expected initial 1-line height ~40px, got ${initialHeight}`);

  await composer.click();
  await page.keyboard.type('1. Updated header spacing');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('2. Fixed mobile wrap');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('3. Ready for review');

  const threeLineHeight = await composer.evaluate((el) => el.getBoundingClientRect().height);
  assert.ok(threeLineHeight > initialHeight + 25, `Expected textarea to grow for 3 lines (${initialHeight} -> ${threeLineHeight})`);

  // Submit multiline message with Enter
  await page.keyboard.press('Enter');
  await page.waitForFunction(
    () => window.__harnessState.messages.length === 2,
    null,
    { timeout: 3000 }
  );
  const sentMsg = await page.evaluate(() => window.__harnessState.messages[1]);
  assert.equal(
    sentMsg.text,
    '1. Updated header spacing\n2. Fixed mobile wrap\n3. Ready for review',
    'Multiline message must preserve line breaks'
  );
  assert.equal(sentMsg.targetId, 'peer-iphone', 'Message must remain scoped to active DM peer');

  // Verify textarea resets to 1-line height after send
  const resetHeight = await composer.evaluate((el) => el.getBoundingClientRect().height);
  assert.ok(Math.abs(resetHeight - initialHeight) <= 2, `Expected height reset to ~${initialHeight}, got ${resetHeight}`);

  // Verify 5-line cap and internal scrolling when typing 7 lines
  await composer.fill('L1\nL2\nL3\nL4\nL5\nL6\nL7');
  const cappedMetrics = await composer.evaluate((el) => ({
    height: el.getBoundingClientRect().height,
    scrollHeight: el.scrollHeight,
    overflowY: getComputedStyle(el).overflowY,
  }));
  assert.ok(cappedMetrics.height <= 125, `Expected height bounded to ~5 lines (<=125px), got ${cappedMetrics.height}`);
  assert.ok(cappedMetrics.scrollHeight > cappedMetrics.height, '7 lines should overflow internally');
  assert.equal(cappedMetrics.overflowY, 'auto', 'Overflowing textarea must enable internal scrolling');

  // Type 2-line draft matching mockup for screenshot
  await composer.fill('Just pasted the screenshot for you.\nCheck Transfer when ready.');

  // 2. Paste screenshot inside iPhone 15 Pro DM -> stays on chat, locks selectedTargetIds, shows toast
  await composer.evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['fake-png-bytes'], 'screenshot-checkout.png', { type: 'image/png' }));
    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    el.dispatchEvent(pasteEvent);
  });

  await page.getByRole('button', { name: 'View in Transfer' }).waitFor({ state: 'visible', timeout: 3000 });
  await page.waitForTimeout(260);
  const afterDmPaste = await page.evaluate(() => window.__harnessState);
  assert.equal(afterDmPaste.activeTab, 'chat', 'Must remain on Chat tab after DM file paste');
  assert.deepEqual(afterDmPaste.selectedTargetIds, ['peer-iphone'], 'Must lock recipient exclusively to active DM peer');
  assert.deepEqual(afterDmPaste.stagedNames, ['screenshot-checkout.png'], 'Must stage pasted screenshot');

  if (process.env.CAPTURE_SCREENSHOTS) {
    await page.screenshot({ path: '/tmp/peerchat-multiline-toast-desktop.png' });
  }

  // 3. Attach file button inside iPhone 15 Pro DM -> stages file for active peer, stays on chat
  const attachBtn = page.getByRole('button', { name: 'Send file to iPhone 15 Pro' });
  assert.equal(await attachBtn.count(), 1, 'Attach button must expose localized peer aria-label');
  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles({
    name: 'design-notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Checklist notes'),
  });

  const afterDmAttach = await page.evaluate(() => window.__harnessState);
  assert.equal(afterDmAttach.activeTab, 'chat', 'Must remain on Chat tab after attaching file');
  assert.deepEqual(afterDmAttach.selectedTargetIds, ['peer-iphone'], 'Attach in DM must target active DM peer');
  assert.deepEqual(afterDmAttach.stagedNames, ['screenshot-checkout.png', 'design-notes.txt']);

  // 4. Switch to Room Broadcast and paste a file -> clears stale single-peer selectedTargetIds
  await page.getByRole('tab', { name: /Room Broadcast/ }).click();
  const broadcastAttachBtn = page.getByRole('button', { name: 'Send file to room' });
  assert.equal(await broadcastAttachBtn.count(), 1, 'Attach button in broadcast must say "Send file to room"');

  await composer.evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['room-image'], 'team-whiteboard.png', { type: 'image/png' }));
    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    el.dispatchEvent(pasteEvent);
  });

  const afterBroadcastPaste = await page.evaluate(() => window.__harnessState);
  assert.equal(afterBroadcastPaste.activeTab, 'chat', 'Must remain on Chat tab after broadcast paste');
  assert.deepEqual(afterBroadcastPaste.selectedTargetIds, [], 'Broadcast paste must clear stale single-peer selectedTargetIds');

  // 5. Switch back to iPhone 15 Pro DM, paste another file, and click "View in Transfer" toast action
  await page.getByRole('tab', { name: /iPhone 15 Pro/ }).click();
  await composer.evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['final-png'], 'final-check.png', { type: 'image/png' }));
    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    el.dispatchEvent(pasteEvent);
  });

  await page.getByRole('button', { name: 'View in Transfer' }).click();
  await page.getByTestId('transfer-view').waitFor({ state: 'visible', timeout: 3000 });
  const afterViewTransfer = await page.evaluate(() => window.__harnessState);
  assert.equal(afterViewTransfer.activeTab, 'files', 'Clicking View in Transfer must switch to Transfer tab');
  assert.deepEqual(afterViewTransfer.selectedTargetIds, ['peer-iphone'], 'Transfer tab must retain locked DM peer target');

  if (process.env.CAPTURE_SCREENSHOTS) {
    await page.screenshot({ path: '/tmp/peerchat-transfer-after-action.png' });
  }

  console.log('[PASS] Multiline chat composer and DM-scoped Transfer routing E2E checks passed.');
  await context.close();
} finally {
  await browser.close();
  await server.close();
}
