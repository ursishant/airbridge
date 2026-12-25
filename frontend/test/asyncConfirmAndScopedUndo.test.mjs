import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const CAPTURE_SCREENSHOTS = process.env.CAPTURE_SCREENSHOTS === '1';

const HARNESS_HTML = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Async Confirm & Scoped Undo Harness</title>
  </head>
  <body class="bg-[#0B0B0D] text-white">
    <div id="root"></div>
    <script type="module" src="/@async-confirm-undo-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider, loadLocaleCatalog } from '/src/i18n';
import { TransferManagerContext } from '/src/hooks/useTransferManager.ts';
import { ConfirmModal } from '/src/components/ConfirmModal.tsx';
import { FileTransfer } from '/src/components/FileTransfer.tsx';
import { PeerChat } from '/src/components/PeerChat.tsx';
import { UniversalClipboard } from '/src/components/UniversalClipboard.tsx';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { usePeerPreferences } from '/src/hooks/usePeerPreferences.ts';

function AsyncConfirmHarness() {
  const [open, setOpen] = useState(true);
  const [mode, setMode] = useState('succeed');
  const [errorMessage, setErrorMessage] = useState(null);
  const [completedCount, setCompletedCount] = useState(0);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-8 space-y-4' },
    React.createElement('div', { 'data-testid': 'modal-open' }, open ? 'open' : 'closed'),
    React.createElement('div', { 'data-testid': 'completed-count' }, String(completedCount)),
    React.createElement(
      'button',
      { type: 'button', 'data-testid': 'mode-fail', onClick: () => setMode('fail') },
      'Set fail mode'
    ),
    React.createElement(
      'button',
      { type: 'button', 'data-testid': 'mode-succeed', onClick: () => setMode('succeed') },
      'Set succeed mode'
    ),
    React.createElement(
      'button',
      { type: 'button', 'data-testid': 'reopen-modal', onClick: () => { setErrorMessage(null); setOpen(true); } },
      'Reopen'
    ),
    React.createElement(ConfirmModal, {
      isOpen: open,
      title: 'Delete 2 Items?',
      message: 'Permanently delete 2 selected item(s) from AirBridge storage?',
      itemName: '2 selected items',
      itemType: 'file',
      scopeNote: 'Vault · 2 files',
      confirmLabel: 'Delete 2',
      pendingConfirmLabel: 'Deleting...',
      errorMessage,
      onConfirm: async () => {
        setErrorMessage(null);
        await new Promise((resolve) => setTimeout(resolve, 220));
        if (mode === 'fail') {
          setErrorMessage('Disk is read-only');
          return false;
        }
        setCompletedCount((c) => c + 1);
        return true;
      },
      onClose: () => {
        setOpen(false);
        setErrorMessage(null);
      },
    })
  );
}

function FileTransferBulkHarness() {
  const [files, setFiles] = useState([
    {
      name: 'report.pdf',
      path: '/uploads/report.pdf',
      size: 2048,
      uploadedAt: Date.now() - 5000,
      mimetype: 'application/pdf',
      isDirectory: false,
    },
    {
      name: 'slides.pptx',
      path: '/uploads/slides.pptx',
      size: 4096,
      uploadedAt: Date.now() - 2000,
      mimetype: 'application/octet-stream',
      isDirectory: false,
    },
  ]);
  const [toasts, setToasts] = useState([]);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6' },
    React.createElement('div', { 'data-testid': 'toasts' }, JSON.stringify(toasts)),
    React.createElement(FileTransfer, {
      isMac: true,
      serverInfo: { isHost: true, isWindows: false, platform: 'darwin' },
      files,
      onOptimisticRemove: (names) => {
        const set = new Set(Array.isArray(names) ? names : [names]);
        setFiles((prev) => prev.filter((f) => !set.has(f.name)));
      },
      onRefreshFiles: () => {},
      autoReceiveDrops: true,
      onToggleAutoReceiveDrops: () => {},
      mobileTurboParallel: false,
      onToggleMobileTurboParallel: () => {},
      showToast: (msg) => setToasts((prev) => [...prev, msg]),
    })
  );
}

function PeerChatHarness() {
  const [messages, setMessages] = useState([
    { id: 'm1', text: 'Welcome everyone', from: 'Host', fromDeviceId: 'dev_host', timestamp: Date.now() - 3000 },
    { id: 'm2', text: 'Shared link in room', from: 'iPhone', fromDeviceId: 'dev_phone', timestamp: Date.now() - 2000 },
    { id: 'm3', text: 'Private note', from: 'iPhone', fromDeviceId: 'dev_phone', targetId: 'dev_host', timestamp: Date.now() - 1000 },
  ]);
  const [cleared, setCleared] = useState(false);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6' },
    React.createElement('div', { 'data-testid': 'chat-cleared' }, cleared ? 'yes' : 'no'),
    React.createElement(PeerChat, {
      devices: [
        { id: 'dev_host', name: 'Studio Mac', os: 'macOS', connectedAt: Date.now() },
        { id: 'dev_phone', name: 'iPhone 15 Pro', os: 'iOS', connectedAt: Date.now() },
      ],
      myDeviceId: 'dev_host',
      deviceName: 'Studio Mac',
      chatMessages: messages,
      onSendMessage: () => true,
      onClearChat: async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
        setMessages((prev) => prev.filter((m) => Boolean(m.targetId)));
        setCleared(true);
        return true;
      },
      isHost: true,
      isConnected: true,
      showToast: () => {},
    })
  );
}

function ClipboardHarness() {
  const [items, setItems] = useState([
    { id: 'c1', kind: 'text', text: 'Pinned API key', from: 'Studio Mac', timestamp: Date.now() - 5000, pinned: true },
    { id: 'c2', kind: 'text', text: 'https://airbridge.local/docs', from: 'Studio Mac', timestamp: Date.now() - 4000 },
    { id: 'c3', kind: 'text', text: 'Release checklist item', from: 'iPhone', timestamp: Date.now() - 3000 },
    { id: 'c4', kind: 'text', text: 'Meeting notes summary', from: 'iPhone', timestamp: Date.now() - 2000 },
  ]);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6' },
    React.createElement(UniversalClipboard, {
      items,
      onSendClipboard: () => true,
      onClearClipboard: async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        setItems((prev) => prev.filter((i) => i.pinned === true));
        return true;
      },
      myDeviceId: 'dev_host',
      isMac: true,
      isHost: true,
      showToast: () => {},
    })
  );
}

function RoomDirectoryUndoHarness() {
  const params = new URLSearchParams(window.location.search);
  const showModalOverlay = params.get('modal') === '1';
  const [serverEntries, setServerEntries] = useState([
    {
      deviceId: 'dev_online_1',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'Studio Workstation',
      os: 'macOS',
      lastSeenAt: Date.now(),
      isOnline: true,
    },
    {
      deviceId: 'dev_offline_server',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'Pixel 9 Pro',
      os: 'Android',
      lastSeenAt: Date.now() - 120000,
      isOnline: false,
    },
  ]);
  const [pendingServerRemovals, setPendingServerRemovals] = useState(
    showModalOverlay
      ? [
          {
            deviceId: 'dev_offline_server',
            roomAlias: null,
            isPinned: false,
            lastKnownName: 'Pixel 9 Pro',
            os: 'Android',
            lastSeenAt: Date.now() - 120000,
            isOnline: false,
          },
        ]
      : []
  );

  const hydratedPrefs = [
    {
      deviceId: 'dev_local_fav',
      isFavorite: true,
      nickname: null,
      lastKnownName: 'MacBook Air',
      lastKnownOs: 'macOS',
      pinnedAt: Date.now() - 50000,
      lastSeenAt: Date.now() - 300000,
    },
  ];

  const {
    peerPreferences,
    pendingFavoriteRemovals,
    toggleFavoritePeer,
    undoFavoriteRemoval,
    undoAllFavoriteRemovals,
  } = usePeerPreferences([], {
    hydratedPeerPreferences: hydratedPrefs,
    undoWindowMs: 5000,
  });

  const combinedPending = [
    ...pendingServerRemovals,
    ...pendingFavoriteRemovals.map((pref) => ({
      deviceId: pref.deviceId,
      roomAlias: null,
      isPinned: false,
      lastKnownName: pref.lastKnownName,
      os: pref.lastKnownOs,
      lastSeenAt: pref.lastSeenAt,
      isOnline: false,
      battery: null,
      removalKind: 'offline-favorite',
    })),
  ];

  const [demoModalOpen, setDemoModalOpen] = useState(showModalOverlay);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-8 max-w-4xl mx-auto' },
    React.createElement(RoomDirectoryCard, {
      entries: showModalOverlay ? serverEntries.filter((e) => e.deviceId !== 'dev_offline_server') : serverEntries,
      isHost: true,
      myDeviceId: 'dev_host',
      isConnected: true,
      peerPreferences,
      onToggleFavoritePeer: toggleFavoritePeer,
      onRemoveEntry: async (deviceId) => {
        const found = serverEntries.find((e) => e.deviceId === deviceId);
        if (!found) return false;
        setServerEntries((prev) => prev.filter((e) => e.deviceId !== deviceId));
        setPendingServerRemovals((prev) => [...prev, found]);
        return true;
      },
      pendingRemovals: combinedPending,
      onUndoRemoveEntry: (deviceId) => {
        const found = pendingServerRemovals.find((e) => e.deviceId === deviceId);
        if (found) {
          setPendingServerRemovals((prev) => prev.filter((e) => e.deviceId !== deviceId));
          setServerEntries((prev) => [...prev, found]);
          return true;
        }
        return undoFavoriteRemoval(deviceId);
      },
      onUndoAllRemovals: () => {
        const sCount = pendingServerRemovals.length;
        if (sCount > 0) {
          setServerEntries((prev) => [...prev, ...pendingServerRemovals]);
          setPendingServerRemovals([]);
        }
        return sCount + undoAllFavoriteRemovals();
      },
    }),
    showModalOverlay &&
      React.createElement(ConfirmModal, {
        isOpen: demoModalOpen,
        title: 'Clear Room Broadcast?',
        message: 'This clears Room Broadcast messages for everyone in the room. Private direct messages stay intact.',
        scopeNote: 'Room Broadcast · 14 messages',
        itemType: 'history',
        confirmLabel: 'Clear All',
        pendingConfirmLabel: 'Clearing...',
        onConfirm: () => new Promise(() => {}),
        onClose: () => setDemoModalOpen(false),
      })
  );
}

function App() {
  const mode = new URLSearchParams(window.location.search).get('suite') || 'confirm';
  let child;
  if (mode === 'bulk') child = React.createElement(FileTransferBulkHarness);
  else if (mode === 'chat') child = React.createElement(PeerChatHarness);
  else if (mode === 'clipboard') child = React.createElement(ClipboardHarness);
  else if (mode === 'directory') child = React.createElement(RoomDirectoryUndoHarness);
  else child = React.createElement(AsyncConfirmHarness);

  const transferCtx = {
    jobs: [],
    activeCount: 0,
    enqueueUpload: () => '',
    enqueueDownload: () => '',
    enqueueBatchZipDownload: () => '',
    recordCompletedDownload: () => '',
    pauseTransfer: () => {},
    resumeTransfer: () => {},
    cancelTransfer: () => {},
    retryTransfer: () => {},
    retryTransferFile: () => {},
    skipTransferFile: () => {},
    redownloadTransfer: () => {},
    dismissTransfer: () => {},
    clearCompleted: () => {},
    setCallbacks: () => {},
    getActiveDownloadForKey: () => undefined,
  };

  return React.createElement(
    LazyMotion,
    { features: domAnimation, strict: true },
    React.createElement(
      TransferManagerContext.Provider,
      { value: transferCtx },
      React.createElement(I18nProvider, null, child)
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(React.createElement(App));
});
`;

async function main() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: { port: 0, strictPort: false },
    plugins: [
      {
        name: 'async-confirm-undo-harness',
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/harness')) {
              const html = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@async-confirm-undo-harness') return id;
          return null;
        },
        load(id) {
          if (id === '/@async-confirm-undo-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}/harness`;

  const browser = await chromium.launch({
    headless: true,
    executablePath: '/usr/bin/google-chrome',
    args: ['--no-sandbox'],
  });

  try {
    // 1. Async ConfirmModal: pending state, disabled cancel/Escape/backdrop, inline error, close on success
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      await page.goto(`${baseUrl}?suite=confirm`, { waitUntil: 'networkidle' });

      const dialog = page.locator('[role="alertdialog"]');
      await dialog.waitFor({ state: 'visible' });
      assert.equal(await dialog.locator('[data-testid="confirm-modal-scope-note"]').textContent(), 'Vault · 2 files');

      // Switch to fail mode first
      await page.evaluate(() => {
        document.querySelector('[data-testid="mode-fail"]')?.click();
      });

      const confirmBtn = dialog.getByRole('button', { name: 'Delete 2' });
      const cancelBtn = dialog.getByRole('button', { name: 'Cancel' });
      await confirmBtn.click();

      // Immediately after click, modal stays open with Deleting... and disabled cancel
      await dialog.getByRole('button', { name: 'Deleting...' }).waitFor({ state: 'visible' });
      assert.equal(await cancelBtn.isDisabled(), true, 'Cancel must be disabled while async confirm is pending');

      // Attempt Escape while pending -> must stay open
      await page.keyboard.press('Escape');
      assert.equal(await dialog.isVisible(), true, 'Escape must not dismiss ConfirmModal while pending');

      // Wait for failure -> modal stays open and renders inline error
      const errorBanner = dialog.locator('[data-testid="confirm-modal-error"]');
      await errorBanner.waitFor({ state: 'visible' });
      assert.match(await errorBanner.textContent(), /Disk is read-only/);
      assert.equal(await cancelBtn.isDisabled(), false, 'Cancel re-enables after failure');

      // Switch to succeed mode and retry -> closes cleanly
      await page.evaluate(() => {
        document.querySelector('[data-testid="mode-succeed"]')?.click();
      });
      await dialog.getByRole('button', { name: 'Delete 2' }).click();
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('[data-testid="completed-count"]').textContent(), '1');
      await ctx.close();
      console.log('  [PASS] ConfirmModal async pending, dismiss lock, inline error, and success close');
    }

    // 2. FileTransfer bulk delete: stays open with Deleting... and surfaces API failure inline
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      page.on('pageerror', (err) => console.error('PAGEERROR:', err));
      let bulkAttempt = 0;
      await page.route('**/api/files/bulk-delete', async (route) => {
        bulkAttempt += 1;
        await new Promise((resolve) => setTimeout(resolve, 220));
        if (bulkAttempt === 1) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Vault storage locked' }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ deleted: ['report.pdf', 'slides.pptx'], deletedCount: 2 }),
        });
      });

      await page.goto(`${baseUrl}?suite=bulk`, { waitUntil: 'networkidle' });
      await page.getByText('report.pdf').waitFor({ state: 'visible' });
      // Select both files via the item select buttons
      const selectBtns = page.locator('button[title="Select"]');
      const count = await selectBtns.count();
      assert.ok(count >= 2, 'Expected file selection buttons');
      await selectBtns.nth(0).click();
      await page.locator('button[title="Select"]').first().click();

      // Click bulk delete trigger
      await page.getByRole('button', { name: /Delete \(2\)/i }).click();
      const dialog = page.locator('[role="alertdialog"]');
      await dialog.waitFor({ state: 'visible' });

      // Confirm bulk delete -> stays open with Deleting...
      await dialog.getByRole('button', { name: /Delete \d+/i }).click();
      await dialog.getByRole('button', { name: 'Deleting...' }).waitFor({ state: 'visible' });
      assert.equal(await dialog.getByRole('button', { name: 'Cancel' }).isDisabled(), true);

      // First attempt fails -> inline error shown in place
      const errorBanner = dialog.locator('[data-testid="confirm-modal-error"]');
      await errorBanner.waitFor({ state: 'visible' });
      assert.match(await errorBanner.textContent(), /Vault storage locked/);

      // Retry succeeds -> modal closes
      await dialog.getByRole('button', { name: /Delete \d+/i }).click();
      await dialog.waitFor({ state: 'hidden' });
      await ctx.close();
      console.log('  [PASS] FileTransfer bulk delete keeps modal open with Deleting... and shows inline error');
    }

    // 3. PeerChat clear dialog: distinct broadcast-only title, message, and scope pill
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      await page.goto(`${baseUrl}?suite=chat`, { waitUntil: 'networkidle' });

      await page.getByRole('button', { name: 'Clear Room Broadcast?' }).click();
      const dialog = page.locator('[role="alertdialog"]');
      await dialog.waitFor({ state: 'visible' });

      const text = await dialog.textContent();
      assert.match(text, /Clear Room Broadcast\?/);
      assert.match(text, /Private direct messages stay intact/i);
      assert.match(text, /Room Broadcast · 2 messages/);

      await dialog.getByRole('button', { name: 'Clear All' }).click();
      await dialog.getByRole('button', { name: 'Clearing...' }).waitFor({ state: 'visible' });
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('[data-testid="chat-cleared"]').textContent(), 'yes');
      await ctx.close();
      console.log('  [PASS] PeerChat clear modal shows broadcast-only title, message, scope pill, and Clearing...');
    }

    // 4. UniversalClipboard: Clear All disabled during search with hint; enabled with count when cleared
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      await page.goto(`${baseUrl}?suite=clipboard`, { waitUntil: 'networkidle' });

      const searchInput = page.getByRole('textbox', { name: 'Search clipboard history' });
      await searchInput.fill('Release');

      const disabledClearBtn = page.getByRole('button', {
        name: 'Clear search filter first to clear all unpinned clips',
      });
      await disabledClearBtn.waitFor({ state: 'visible' });
      assert.equal(await disabledClearBtn.isDisabled(), true, 'Clear All must be disabled while searching');

      if (CAPTURE_SCREENSHOTS) {
        await page.screenshot({ path: '/tmp/airbridge-clipboard-search-guard.png' });
      }

      // Clear search -> Clear All re-enables and modal shows count of 3 unpinned items
      await page.getByRole('button', { name: 'Clear clipboard search' }).click();
      const clearBtn = page.getByRole('button', { name: 'Clear All' });
      assert.equal(await clearBtn.isDisabled(), false, 'Clear All must re-enable after clearing search');
      await clearBtn.click();

      const dialog = page.locator('[role="alertdialog"]');
      await dialog.waitFor({ state: 'visible' });
      const dialogText = await dialog.textContent();
      assert.match(dialogText, /Clear 3 unpinned clipboard item\(s\)\?/);
      assert.match(dialogText, /3 unpinned clips/);
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await dialog.waitFor({ state: 'hidden' });
      await ctx.close();
      console.log('  [PASS] UniversalClipboard disables Clear All during search and shows unpinned count when unfiltered');
    }

    // 5. RoomDirectoryCard: local-only offline favorite unfavorite moves to unified inline undo strip & restores on Undo
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      await page.goto(`${baseUrl}?suite=directory`, { waitUntil: 'networkidle' });

      // Verify MacBook Air (local-only offline favorite) is visible initially
      await page.getByText('MacBook Air').waitFor({ state: 'visible' });

      // Unfavorite MacBook Air via Star button -> moves into inline Pending removals (5s) strip
      await page.getByRole('button', { name: 'Remove MacBook Air from favorites' }).click();

      const undoStrip = page.locator('[role="region"][aria-label*="Pending removals"]');
      await undoStrip.waitFor({ state: 'visible' });
      assert.match(await undoStrip.textContent(), /Removed MacBook Air \(Offline favorite\)/);

      // Also remove server-backed Pixel 9 Pro via menu so both appear in ONE strip
      await page.getByRole('button', { name: 'More options for Pixel 9 Pro' }).click();
      await page.getByRole('menuitem', { name: 'Remove from room' }).click();
      assert.match(await undoStrip.textContent(), /Removed Pixel 9 Pro from room directory/);
      assert.match(await undoStrip.textContent(), /Removed MacBook Air \(Offline favorite\)/);

      if (CAPTURE_SCREENSHOTS) {
        await page.screenshot({ path: '/tmp/airbridge-room-directory-undo-strip.png' });
      }

      // Click Undo for MacBook Air -> restored cleanly to My Favorites
      await undoStrip.getByRole('button', { name: 'Undo removing MacBook Air' }).click();
      await page.getByRole('button', { name: 'Remove MacBook Air from favorites' }).waitFor({ state: 'visible' });
      await ctx.close();
      console.log('  [PASS] RoomDirectoryCard buffers local-only offline favorite in unified inline undo strip and restores on Undo');
    }

    // Optional visual verification screenshot matching the approved mockup
    if (CAPTURE_SCREENSHOTS) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      await page.goto(`${baseUrl}?suite=directory&modal=1`, { waitUntil: 'networkidle' });
      // Trigger unfavorite on MacBook Air in background then click Clear All on modal to enter Clearing... state
      const dialog = page.locator('[role="alertdialog"]');
      await dialog.waitFor({ state: 'visible' });
      await dialog.getByRole('button', { name: 'Clear All' }).click();
      await dialog.getByRole('button', { name: 'Clearing...' }).waitFor({ state: 'visible' });
      await page.screenshot({ path: '/tmp/airbridge-confirm-modal-clearing.png' });
      await ctx.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
