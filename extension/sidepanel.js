const api =
  (typeof globalThis !== 'undefined' && globalThis.AirBridgeApi) ||
  (typeof require === 'function' ? require('./api.js') : null);

const MAX_VISIBLE_CLIPS = 50;
const WS_RECONNECT_BASE_MS = 1000;
const WS_RECONNECT_MAX_MS = 15000;

function mergeClipboardItems(
  existingItems,
  incomingItems,
  limit = MAX_VISIBLE_CLIPS,
) {
  const byId = new Map();
  const combined = [
    ...(Array.isArray(incomingItems) ? incomingItems : []),
    ...(Array.isArray(existingItems) ? existingItems : []),
  ];

  for (const item of combined) {
    if (!item || typeof item !== 'object') continue;
    const key =
      typeof item.id === 'string' && item.id.trim()
        ? item.id.trim()
        : `${item.kind || 'text'}:${item.timestamp || 0}:${item.text || item.imageId || ''}`;
    if (!byId.has(key)) {
      byId.set(key, item);
    }
  }

  return [...byId.values()]
    .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0))
    .slice(0, limit);
}

function removeClipboardItem(existingItems, targetId) {
  if (!targetId || !Array.isArray(existingItems)) return existingItems || [];
  return existingItems.filter((item) => item && item.id !== targetId);
}

function getSafeClipImageUrl(item, apiBase = api.API_BASE) {
  if (!item || typeof item !== 'object') return '';
  const rawPath =
    typeof item.imageUrl === 'string' &&
    item.imageUrl.startsWith('/api/clipboard/image/')
      ? item.imageUrl
      : typeof item.imageId === 'string' && item.imageId.trim()
        ? `/api/clipboard/image/${encodeURIComponent(item.imageId.trim())}`
        : '';
  return rawPath ? api.resolveServerUrl(rawPath, apiBase) : '';
}

function createWsSubscriber({
  wsUrl = api.WS_URL,
  WebSocketImpl = typeof WebSocket !== 'undefined' ? WebSocket : null,
  onStateChange,
  onMessage,
} = {}) {
  let ws = null;
  let reconnectTimer = null;
  let attempt = 0;
  let stopped = false;

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function closeSocket() {
    clearReconnectTimer();
    if (!ws) return;
    const activeSocket = ws;
    ws = null;
    activeSocket.onopen = null;
    activeSocket.onmessage = null;
    activeSocket.onerror = null;
    activeSocket.onclose = null;
    try {
      if (activeSocket.readyState === 0 || activeSocket.readyState === 1) {
        activeSocket.close(1000, 'Side panel closed');
      }
    } catch {
      // Ignore close errors during unload.
    }
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer !== null) return;
    const delay = Math.min(
      WS_RECONNECT_MAX_MS,
      WS_RECONNECT_BASE_MS * Math.pow(2, attempt),
    );
    attempt += 1;
    if (typeof onStateChange === 'function') {
      onStateChange('reconnecting');
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function connect() {
    if (stopped || typeof WebSocketImpl !== 'function') return;
    closeSocket();
    try {
      const url = `${wsUrl}${wsUrl.includes('?') ? '&' : '?'}name=${encodeURIComponent('Chrome Side Panel')}`;
      ws = new WebSocketImpl(url);
    } catch {
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      attempt = 0;
      if (typeof onStateChange === 'function') {
        onStateChange('live');
      }
    };

    ws.onmessage = (event) => {
      if (typeof onMessage !== 'function') return;
      try {
        const msg = JSON.parse(String(event.data || ''));
        if (msg && typeof msg === 'object') {
          onMessage(msg);
        }
      } catch {
        // Ignore malformed frames.
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect.
    };

    ws.onclose = () => {
      ws = null;
      if (stopped) {
        if (typeof onStateChange === 'function') {
          onStateChange('offline');
        }
        return;
      }
      scheduleReconnect();
    };
  }

  function start() {
    stopped = false;
    attempt = 0;
    connect();
  }

  function stop() {
    stopped = true;
    closeSocket();
    if (typeof onStateChange === 'function') {
      onStateChange('offline');
    }
  }

  return {
    start,
    stop,
    isActive: () => Boolean(ws && ws.readyState === 1),
  };
}

function createSvgIcon(paths, className = 'icon-xs') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', className);
  for (const d of paths) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.4');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
  }
  return svg;
}

const COPY_ICON_PATHS = [
  'M5.5 5.5v-2A1.5 1.5 0 0 1 7 2h5.5A1.5 1.5 0 0 1 14 3.5V9a1.5 1.5 0 0 1-1.5 1.5h-2',
  'M3.5 5.5H9A1.5 1.5 0 0 1 10.5 7v5.5A1.5 1.5 0 0 1 9 14H3.5A1.5 1.5 0 0 1 2 12.5V7A1.5 1.5 0 0 1 3.5 5.5Z',
];

const CHECK_ICON_PATHS = ['M3.5 8.5 6.5 11.5 12.5 4.5'];

async function convertBlobToPng(blob) {
  if (blob.type === 'image/png') return blob;
  if (
    typeof createImageBitmap !== 'function' ||
    typeof document === 'undefined'
  ) {
    return blob;
  }
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return blob;
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise((resolve) => {
      canvas.toBlob((pngBlob) => resolve(pngBlob || blob), 'image/png');
    });
  } finally {
    bitmap.close?.();
  }
}

async function copyClipToClipboard(item) {
  if (!item || typeof navigator === 'undefined' || !navigator.clipboard) {
    throw new Error('Clipboard API unavailable.');
  }

  if (item.kind === 'image') {
    const imageUrl = getSafeClipImageUrl(item);
    if (!imageUrl) {
      throw new Error('Image URL unavailable.');
    }
    const response = await fetch(imageUrl);
    if (!response.ok) {
      throw new Error('Could not fetch image to copy.');
    }
    const blob = await response.blob();
    if (
      typeof ClipboardItem !== 'undefined' &&
      typeof navigator.clipboard.write === 'function'
    ) {
      try {
        const pngBlob = await convertBlobToPng(blob);
        await navigator.clipboard.write([
          new ClipboardItem({ [pngBlob.type || 'image/png']: pngBlob }),
        ]);
        return;
      } catch {
        // Fall through to URL text copy if image clipboard write is restricted.
      }
    }
    await navigator.clipboard.writeText(imageUrl);
    return;
  }

  const text = typeof item.text === 'string' ? item.text : '';
  if (!text) {
    throw new Error('Nothing to copy.');
  }
  await navigator.clipboard.writeText(text);
}

function initSidePanel() {
  const statusDot = document.getElementById('status-dot');
  const statusDetail = document.getElementById('status-detail');
  const powerToggle = document.getElementById('power-toggle');
  const powerLabel = document.getElementById('power-label');
  const sendTabBtn = document.getElementById('send-tab-btn');
  const currentTabUrlEl = document.getElementById('current-tab-url');
  const dropzone = document.getElementById('dropzone');
  const chooseFilesBtn = document.getElementById('choose-files-btn');
  const fileInput = document.getElementById('file-input');
  const uploadProgressWrap = document.getElementById('upload-progress-wrap');
  const uploadProgressBar = document.getElementById('upload-progress-bar');
  const uploadProgressText = document.getElementById('upload-progress-text');
  const quickNoteForm = document.getElementById('quick-note-form');
  const quickNoteInput = document.getElementById('quick-note-input');
  const sendNoteBtn = document.getElementById('send-note-btn');
  const sendStatus = document.getElementById('send-status');
  const sendStatusText = document.getElementById('send-status-text');
  const liveIndicator = document.getElementById('live-indicator');
  const liveLabel = document.getElementById('live-label');
  const inboxList = document.getElementById('inbox-list');
  const openDashboardBtn = document.getElementById('open-dashboard-btn');

  if (!powerToggle || !inboxList || !dropzone) {
    return;
  }

  let running = false;
  let busyPower = false;
  let busySend = false;
  let activeTabUrl = '';
  let lastConnectedCount = null;
  let clips = [];
  let statusClearTimer = null;

  function setSendFeedback(kind, text, autoClearMs = 0) {
    if (statusClearTimer !== null) {
      clearTimeout(statusClearTimer);
      statusClearTimer = null;
    }
    if (!text) {
      sendStatus.hidden = true;
      sendStatus.className = 'send-status';
      sendStatusText.textContent = '';
      return;
    }
    sendStatus.hidden = false;
    sendStatus.className = `send-status is-${kind}`;
    sendStatusText.textContent = text;
    if (autoClearMs > 0) {
      statusClearTimer = setTimeout(() => {
        statusClearTimer = null;
        setSendFeedback('', '');
      }, autoClearMs);
    }
  }

  function setUploadProgress(visible, percent = 0, label = '') {
    uploadProgressWrap.hidden = !visible;
    uploadProgressBar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    uploadProgressText.textContent = label || `${percent}%`;
  }

  function setLiveState(state) {
    liveIndicator.className = `live-indicator is-${state}`;
    if (state === 'live') {
      liveLabel.textContent = 'Live';
    } else if (state === 'reconnecting') {
      liveLabel.textContent = 'Reconnecting';
    } else {
      liveLabel.textContent = 'Offline';
    }
  }

  function updateControls() {
    sendTabBtn.disabled = busySend || !activeTabUrl;
    sendNoteBtn.disabled = busySend;
    chooseFilesBtn.disabled = busySend;
    powerToggle.disabled = busyPower;
  }

  function setRunning(value) {
    running = Boolean(value);
    statusDot.className = `status-dot ${running ? 'is-online' : 'is-offline'}`;
    powerToggle.classList.toggle('is-on', running);
    powerToggle.setAttribute('aria-pressed', String(running));
    powerLabel.textContent = running ? 'ON' : 'OFF';
    if (!running) {
      lastConnectedCount = null;
      statusDetail.textContent = 'AirBridge is off';
      statusDetail.title = 'AirBridge is off';
    } else if (lastConnectedCount === null) {
      statusDetail.textContent = 'Available on local Wi-Fi';
      statusDetail.title = 'Available on local Wi-Fi';
    }
    updateControls();
  }

  function setExtensionEnabled(value) {
    try {
      localStorage.setItem(api.DISABLED_KEY, value ? 'true' : 'false');
    } catch {
      // Ignore storage failures.
    }
  }

  function applyServerInfo(info) {
    if (!info || typeof info !== 'object') return;
    const formatted = api.formatPeerStatus(info);
    lastConnectedCount = formatted.connectedCount;
    statusDetail.textContent = formatted.text;
    statusDetail.title = formatted.text;
  }

  function renderInbox() {
    inboxList.textContent = '';

    if (!clips.length) {
      const empty = document.createElement('div');
      empty.className = 'inbox-empty';
      empty.textContent = running
        ? 'No clips yet. Incoming text, links, and images appear here live.'
        : 'Turn on AirBridge to stream incoming clips live.';
      inboxList.appendChild(empty);
      return;
    }

    for (const item of clips) {
      const card = document.createElement('article');
      card.className = 'clip-card';

      const header = document.createElement('div');
      header.className = 'clip-header';

      const sender =
        typeof item.from === 'string' && item.from.trim()
          ? item.from.trim()
          : 'Device';
      const meta = document.createElement('span');
      meta.className = 'clip-meta';
      meta.textContent = `${sender} · ${api.formatRelativeTime(item.timestamp)}`;
      header.appendChild(meta);

      const actions = document.createElement('div');
      actions.className = 'clip-actions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'clip-action-btn';
      copyBtn.appendChild(createSvgIcon(COPY_ICON_PATHS));
      const copySpan = document.createElement('span');
      copySpan.textContent = 'Copy';
      copyBtn.appendChild(copySpan);

      copyBtn.addEventListener('click', async () => {
        try {
          await copyClipToClipboard(item);
          copyBtn.textContent = '';
          copyBtn.classList.add('is-copied');
          copyBtn.appendChild(createSvgIcon(CHECK_ICON_PATHS));
          const doneSpan = document.createElement('span');
          doneSpan.textContent = 'Copied';
          copyBtn.appendChild(doneSpan);
          setTimeout(() => {
            copyBtn.textContent = '';
            copyBtn.classList.remove('is-copied');
            copyBtn.appendChild(createSvgIcon(COPY_ICON_PATHS));
            const resetSpan = document.createElement('span');
            resetSpan.textContent = 'Copy';
            copyBtn.appendChild(resetSpan);
          }, 1500);
        } catch (error) {
          setSendFeedback(
            'error',
            error instanceof Error ? error.message : 'Could not copy clip.',
            3000,
          );
        }
      });
      actions.appendChild(copyBtn);

      const isImage = item.kind === 'image';
      const trimmedText = typeof item.text === 'string' ? item.text.trim() : '';
      const isLink =
        !isImage &&
        (Boolean(item.isUrl) || api.isShareableTabUrl(trimmedText)) &&
        api.isShareableTabUrl(trimmedText);

      if (isLink) {
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'clip-action-btn is-accent';
        openBtn.textContent = 'Open';
        openBtn.addEventListener('click', () => {
          if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
            void chrome.tabs.create({ url: trimmedText });
          } else {
            window.open(trimmedText, '_blank', 'noopener,noreferrer');
          }
        });
        actions.appendChild(openBtn);
      } else if (isImage) {
        const imageUrl = getSafeClipImageUrl(item);
        if (imageUrl) {
          const saveLink = document.createElement('a');
          saveLink.className = 'clip-action-btn is-accent';
          saveLink.href = `${imageUrl}?download=1`;
          saveLink.download =
            typeof item.filename === 'string' && item.filename.trim()
              ? item.filename.trim()
              : 'airbridge-image.png';
          saveLink.textContent = 'Save';
          actions.appendChild(saveLink);
        }
      }

      header.appendChild(actions);
      card.appendChild(header);

      if (isImage) {
        const row = document.createElement('div');
        row.className = 'clip-image-row';
        const imageUrl = getSafeClipImageUrl(item);
        if (imageUrl) {
          const img = document.createElement('img');
          img.className = 'clip-thumb';
          img.src = imageUrl;
          img.alt =
            typeof item.filename === 'string' && item.filename.trim()
              ? item.filename.trim()
              : 'Shared image';
          img.loading = 'lazy';
          row.appendChild(img);
        }
        const infoBox = document.createElement('div');
        infoBox.className = 'clip-image-info';
        const nameEl = document.createElement('p');
        nameEl.className = 'clip-filename';
        nameEl.textContent =
          typeof item.filename === 'string' && item.filename.trim()
            ? item.filename.trim()
            : 'clipboard-image.png';
        nameEl.title = nameEl.textContent;
        const sizeEl = document.createElement('p');
        sizeEl.className = 'clip-filesize';
        sizeEl.textContent = api.formatBytes(item.size || 0);
        infoBox.appendChild(nameEl);
        infoBox.appendChild(sizeEl);
        row.appendChild(infoBox);
        card.appendChild(row);
      } else if (isLink) {
        const linkBox = document.createElement('div');
        linkBox.className = 'clip-link-box';
        const linkText = document.createElement('p');
        linkText.className = 'clip-link-text';
        linkText.textContent = api.formatTabPreview(trimmedText);
        linkText.title = trimmedText;
        linkBox.appendChild(linkText);
        card.appendChild(linkBox);
      } else {
        const textBody = document.createElement('p');
        textBody.className = 'clip-text-body';
        textBody.textContent = typeof item.text === 'string' ? item.text : '';
        card.appendChild(textBody);
      }

      inboxList.appendChild(card);
    }
  }

  const wsSubscriber = createWsSubscriber({
    onStateChange: (state) => {
      setLiveState(state);
    },
    onMessage: (msg) => {
      if (msg.type === 'init') {
        if (msg.serverInfo) {
          setRunning(true);
          applyServerInfo(msg.serverInfo);
        }
        if (Array.isArray(msg.clipboardHistory)) {
          clips = mergeClipboardItems(clips, msg.clipboardHistory);
          renderInbox();
        }
      } else if (msg.type === 'clipboard_sync' && msg.payload) {
        clips = mergeClipboardItems(clips, [msg.payload]);
        renderInbox();
      } else if (msg.type === 'clipboard_deleted') {
        const deletedId = msg.id || msg.payload?.id;
        if (deletedId) {
          clips = removeClipboardItem(clips, deletedId);
          renderInbox();
        }
      } else if (msg.type === 'clipboard_cleared') {
        clips = [];
        renderInbox();
      } else if (msg.type === 'device_list' || msg.type === 'devices_updated') {
        void refreshLiveInfo();
      }
    },
  });

  async function refreshLiveInfo() {
    try {
      const info = await api.fetchServerInfo();
      applyServerInfo(info);
      return info;
    } catch {
      lastConnectedCount = null;
      return null;
    }
  }

  async function refreshClipboard() {
    try {
      const items = await api.fetchClipboardItems();
      clips = mergeClipboardItems([], items);
      renderInbox();
    } catch {
      // Ignore fetch errors when server is offline.
    }
  }

  async function loadActiveTab() {
    if (typeof chrome === 'undefined' || !chrome.tabs?.query) {
      activeTabUrl = '';
      currentTabUrlEl.textContent = 'Open a webpage to send its URL';
      currentTabUrlEl.title = '';
      updateControls();
      return;
    }
    try {
      const [tab] = await chrome.tabs.query({
        active: true,
        lastFocusedWindow: true,
      });
      const url = tab && typeof tab.url === 'string' ? tab.url.trim() : '';
      if (api.isShareableTabUrl(url)) {
        activeTabUrl = url;
        currentTabUrlEl.textContent = api.formatTabPreview(url);
        currentTabUrlEl.title = url;
      } else {
        activeTabUrl = '';
        currentTabUrlEl.textContent = 'Open a webpage to send its URL';
        currentTabUrlEl.title = '';
      }
    } catch {
      activeTabUrl = '';
      currentTabUrlEl.textContent = 'Active tab URL unavailable';
      currentTabUrlEl.title = '';
    }
    updateControls();
  }

  async function ensureServer() {
    await api.ensureServerRunning();
    setExtensionEnabled(true);
    setRunning(true);
    wsSubscriber.start();
  }

  async function refreshStatus() {
    try {
      const status = await api.sendNativeMessage('getStatus');
      const isRunning = Boolean(status.running);
      setRunning(isRunning);
      if (isRunning) {
        await Promise.all([refreshLiveInfo(), refreshClipboard()]);
        wsSubscriber.start();
      } else {
        wsSubscriber.stop();
        renderInbox();
      }
    } catch {
      const info = await refreshLiveInfo();
      if (info) {
        setRunning(true);
        await refreshClipboard();
        wsSubscriber.start();
        return;
      }
      setRunning(false);
      wsSubscriber.stop();
      statusDetail.textContent = 'Server offline · Check host setup';
      statusDetail.title = 'Server offline · Check host setup';
      renderInbox();
    }
  }

  async function handleSendText(text, { clearInput = false } = {}) {
    if (busySend) return;
    const validation = api.validateClipboardText(text);
    if (!validation.valid) {
      setSendFeedback('error', validation.error, 3500);
      return;
    }
    busySend = true;
    updateControls();
    setSendFeedback('pending', 'Sending...');
    try {
      const result = await api.postClipboardWithAutoStart(text, {
        onStartingServer: () => {
          setSendFeedback('pending', 'Starting AirBridge...');
        },
        ensureServer,
      });
      if (result.data?.item) {
        clips = mergeClipboardItems(clips, [result.data.item]);
        renderInbox();
      }
      if (result.startedServer || !running || lastConnectedCount === null) {
        setRunning(true);
        await refreshLiveInfo();
        wsSubscriber.start();
      }
      if (clearInput) {
        quickNoteInput.value = '';
      }
      setSendFeedback(
        'success',
        api.formatSentConfirmation(lastConnectedCount),
        2500,
      );
    } catch (error) {
      setSendFeedback(
        'error',
        error instanceof Error ? error.message : 'Could not send to AirBridge.',
        4500,
      );
    } finally {
      busySend = false;
      updateControls();
    }
  }

  async function handleUploadFiles(files) {
    const fileList = Array.from(files || []).filter(Boolean);
    if (!fileList.length || busySend) return;
    busySend = true;
    updateControls();
    const label =
      fileList.length === 1
        ? `Uploading ${fileList[0].name}...`
        : `Uploading ${fileList.length} files...`;
    setUploadProgress(true, 5, label);
    setSendFeedback('pending', label);

    try {
      const result = await api.uploadFilesWithAutoStart(fileList, {
        onStartingServer: () => {
          setSendFeedback('pending', 'Starting AirBridge...');
        },
        onProgress: ({ percent }) => {
          setUploadProgress(true, percent, `${label} ${percent}%`);
        },
        ensureServer,
      });

      if (result.startedServer || !running || lastConnectedCount === null) {
        setRunning(true);
        await refreshLiveInfo();
        wsSubscriber.start();
      }
      setUploadProgress(false, 0, '');
      const countText =
        fileList.length === 1
          ? `Uploaded ${fileList[0].name}`
          : `Uploaded ${fileList.length} files`;
      setSendFeedback('success', countText, 3000);
    } catch (error) {
      setUploadProgress(false, 0, '');
      setSendFeedback(
        'error',
        error instanceof Error ? error.message : 'File upload failed.',
        4500,
      );
    } finally {
      busySend = false;
      fileInput.value = '';
      updateControls();
    }
  }

  async function handleSendImageBlob(blob, filename = 'pasted-image.png') {
    if (!blob || busySend) return;
    busySend = true;
    updateControls();
    setSendFeedback('pending', `Sending ${filename}...`);
    try {
      const bytes = await blob.arrayBuffer();
      const result = await api.postClipboardImageWithAutoStart(bytes, {
        contentType: blob.type || 'image/png',
        filename,
        onStartingServer: () => {
          setSendFeedback('pending', 'Starting AirBridge...');
        },
        ensureServer,
      });
      if (result.data?.item) {
        clips = mergeClipboardItems(clips, [result.data.item]);
        renderInbox();
      }
      if (result.startedServer || !running || lastConnectedCount === null) {
        setRunning(true);
        await refreshLiveInfo();
        wsSubscriber.start();
      }
      setSendFeedback('success', `Sent ${filename}`, 2500);
    } catch (error) {
      setSendFeedback(
        'error',
        error instanceof Error ? error.message : 'Could not send image.',
        4500,
      );
    } finally {
      busySend = false;
      updateControls();
    }
  }

  async function handleDroppedUri(uri) {
    const trimmed = String(uri || '').trim();
    if (!api.isShareableTabUrl(trimmed)) return;
    try {
      const response = await fetch(trimmed);
      const mime = api.normalizeMimeType(
        response.headers.get('content-type') || '',
      );
      if (response.ok && api.SUPPORTED_IMAGE_MIME_TYPES.has(mime)) {
        const blob = await response.blob();
        const filename = api.extractFilenameFromUrl(
          trimmed,
          'dropped-image.png',
        );
        await handleSendImageBlob(blob, filename);
        return;
      }
    } catch {
      // Fall back to sending URL as text if cross-origin image fetch fails.
    }
    await handleSendText(trimmed);
  }

  // Event listeners
  powerToggle.addEventListener('click', async () => {
    if (busyPower) return;
    busyPower = true;
    updateControls();
    powerLabel.textContent = running ? '...' : '...';
    try {
      if (running) {
        await api.sendNativeMessage('stopServer');
        setExtensionEnabled(false);
        wsSubscriber.stop();
        setRunning(false);
        renderInbox();
      } else {
        await api.ensureServerRunning();
        setExtensionEnabled(true);
        setRunning(true);
        await Promise.all([refreshLiveInfo(), refreshClipboard()]);
        wsSubscriber.start();
      }
    } catch (error) {
      setSendFeedback(
        'error',
        error instanceof Error ? error.message : 'Could not toggle AirBridge.',
        4500,
      );
      setRunning(running);
    } finally {
      busyPower = false;
      updateControls();
    }
  });

  sendTabBtn.addEventListener('click', () => {
    if (!activeTabUrl) return;
    void handleSendText(activeTabUrl);
  });

  quickNoteForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void handleSendText(quickNoteInput.value, { clearInput: true });
  });

  chooseFilesBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    fileInput.click();
  });

  dropzone.addEventListener('click', () => {
    fileInput.click();
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files.length > 0) {
      void handleUploadFiles(fileInput.files);
    }
  });

  // Prevent browser navigation when dropping anywhere on the side panel
  window.addEventListener('dragover', (event) => {
    event.preventDefault();
  });
  window.addEventListener('drop', (event) => {
    event.preventDefault();
  });

  ['dragenter', 'dragover'].forEach((evtName) => {
    dropzone.addEventListener(evtName, (event) => {
      event.preventDefault();
      dropzone.classList.add('is-dragover');
    });
  });

  ['dragleave', 'drop'].forEach((evtName) => {
    dropzone.addEventListener(evtName, (event) => {
      event.preventDefault();
      dropzone.classList.remove('is-dragover');
    });
  });

  dropzone.addEventListener('drop', (event) => {
    const dt = event.dataTransfer;
    if (!dt) return;
    if (dt.files && dt.files.length > 0) {
      void handleUploadFiles(dt.files);
      return;
    }
    const uriList = dt.getData('text/uri-list') || dt.getData('text/plain');
    if (uriList) {
      const firstLine = uriList
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line && !line.startsWith('#'));
      if (firstLine) {
        void handleDroppedUri(firstLine);
      }
    }
  });

  // Paste image anywhere in the side panel
  window.addEventListener('paste', (event) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          event.preventDefault();
          const filename =
            file.name && file.name !== 'image.png'
              ? file.name
              : `pasted-${Date.now()}.png`;
          void handleSendImageBlob(file, filename);
          return;
        }
      }
    }
  });

  openDashboardBtn.addEventListener('click', async () => {
    if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
      try {
        const [dashboard] =
          (await chrome.runtime.getContexts?.({ contextTypes: ['TAB'] })) || [];
        if (dashboard) {
          await chrome.tabs.update(dashboard.tabId, { active: true });
          await chrome.windows.update(dashboard.windowId, { focused: true });
          return;
        }
      } catch {
        // Fallback to creating a new dashboard tab.
      }
      await chrome.tabs.create({ url: chrome.runtime.getURL('index.html') });
    }
  });

  // Keep active tab preview synchronized while docked side panel stays open
  if (typeof chrome !== 'undefined' && chrome.tabs) {
    chrome.tabs.onActivated?.addListener(() => {
      void loadActiveTab();
    });
    chrome.tabs.onUpdated?.addListener((_tabId, changeInfo, tab) => {
      if (tab?.active && (changeInfo.url || changeInfo.status === 'complete')) {
        void loadActiveTab();
      }
    });
    chrome.windows?.onFocusChanged?.addListener(() => {
      void loadActiveTab();
    });
  }

  // Cleanly close WebSocket on side panel unload to avoid leaking local sockets
  const cleanup = () => {
    wsSubscriber.stop();
    if (statusClearTimer !== null) {
      clearTimeout(statusClearTimer);
      statusClearTimer = null;
    }
  };
  window.addEventListener('pagehide', cleanup);
  window.addEventListener('beforeunload', cleanup);

  void loadActiveTab();
  void refreshStatus();
}

if (typeof document !== 'undefined') {
  initSidePanel();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    MAX_VISIBLE_CLIPS,
    mergeClipboardItems,
    removeClipboardItem,
    getSafeClipImageUrl,
    createWsSubscriber,
  };
}
