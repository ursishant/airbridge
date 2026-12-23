const clipboardClient =
  typeof module !== 'undefined' &&
  module.exports &&
  typeof require === 'function'
    ? require('./clipboard-client.js')
    : globalThis.AirBridgeClipboardClient;

const DISABLED_KEY = 'airbridge_server_enabled';
const { API_BASE, MAX_CLIPBOARD_BYTES } = clipboardClient;
const LAST_CONTEXT_MENU_ERROR_KEY = 'airbridge_last_context_menu_error';
const DEFAULT_ACTION_TITLE = 'AirBridge controls';

const POPUP_VALIDATION_MESSAGES = {
  emptyMessage: 'Enter a link or note to send.',
  tooLongMessage: 'Text exceeds the 256 KiB limit.',
};

function formatPopupFallbackError(status) {
  return `Could not send (${status}).`;
}

function validateClipboardText(text) {
  return clipboardClient.validateClipboardText(text, POPUP_VALIDATION_MESSAGES);
}

function formatRoomAddress(info) {
  if (!info || typeof info !== 'object') return '';
  if (typeof info.url === 'string' && info.url.trim()) {
    return info.url.trim().replace(/^https?:\/\//i, '');
  }
  if (
    typeof info.primaryIp === 'string' &&
    info.primaryIp.trim() &&
    info.port
  ) {
    return `${info.primaryIp.trim()}:${info.port}`;
  }
  return '';
}

function formatPeerStatus(info) {
  if (!info || typeof info !== 'object') {
    return {
      text: 'Available to devices on your local network',
      isMono: false,
    };
  }
  const count = Number.isFinite(Number(info.connectedCount))
    ? Math.max(0, Math.floor(Number(info.connectedCount)))
    : 0;
  const deviceLabel =
    count === 1 ? '1 device connected' : `${count} devices connected`;
  const address = formatRoomAddress(info);
  return {
    text: address ? `${deviceLabel} · ${address}` : deviceLabel,
    isMono: true,
    connectedCount: count,
  };
}

function formatTabPreview(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  return url.trim().replace(/^https?:\/\//i, '');
}

function isShareableTabUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

function formatSentConfirmation(connectedCount) {
  if (
    typeof connectedCount === 'number' &&
    Number.isFinite(connectedCount) &&
    connectedCount > 0
  ) {
    return connectedCount === 1
      ? 'Sent to 1 device'
      : `Sent to ${connectedCount} devices`;
  }
  return 'Sent to AirBridge clipboard';
}

function formatUploadConfirmation(fileCount) {
  const count = Math.max(1, Number(fileCount) || 1);
  return count === 1 ? 'Uploaded 1 file' : `Uploaded ${count} files`;
}

function formatRelativeTime(timestamp, now = Date.now()) {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || ts <= 0) return 'Just now';
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 45) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function formatByteSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function parseHttpUrl(text) {
  if (typeof text !== 'string') return '';
  const trimmed = text.trim();
  if (!trimmed || /\s/.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.href;
  } catch {
    return '';
  }
}

function isHttpUrl(text) {
  return Boolean(parseHttpUrl(text));
}

function resolveClipboardImageUrl(item, apiBase = API_BASE, download = false) {
  if (!item || typeof item !== 'object') return '';
  const base = String(apiBase || API_BASE).replace(/\/+$/, '');
  const imageId =
    typeof item.imageId === 'string' && item.imageId.trim()
      ? item.imageId.trim()
      : '';
  const pathUrl =
    typeof item.imageUrl === 'string' &&
    item.imageUrl.startsWith('/api/clipboard/image/')
      ? item.imageUrl
      : imageId
        ? `/api/clipboard/image/${encodeURIComponent(imageId)}`
        : '';
  if (!pathUrl) return '';
  const full = `${base}${pathUrl}`;
  if (!download) return full;
  return full.includes('?') ? `${full}&download=1` : `${full}?download=1`;
}

function mergeClipboardItems(existing, incoming, maxItems = 50) {
  const list = Array.isArray(existing) ? existing.slice() : [];
  if (!incoming || typeof incoming !== 'object') return list.slice(0, maxItems);
  const incomingId = incoming.id || incoming.imageId || '';
  const filtered = incomingId
    ? list.filter((item) => item && (item.id || item.imageId) !== incomingId)
    : list;
  filtered.unshift(incoming);
  return filtered.slice(0, maxItems);
}

async function fetchServerInfo(options = {}) {
  const apiBase = options.apiBase || API_BASE;
  const fetchImpl = options.fetchImpl || fetch;
  const response = await fetchImpl(`${apiBase}/api/info`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    throw new Error(`Unable to read server info (${response.status}).`);
  }
  return response.json();
}

function fetchClipboardHistory(options = {}) {
  return clipboardClient.fetchClipboardItems(options);
}

function postClipboardPayload(text, options = {}) {
  return clipboardClient.postClipboardText(text, {
    ...options,
    formatFallbackError:
      options.formatFallbackError || formatPopupFallbackError,
  });
}

function postClipboardWithAutoStart(text, options = {}) {
  return clipboardClient.sendClipboardWithAutoStart(text, {
    ...options,
    ...POPUP_VALIDATION_MESSAGES,
    formatFallbackError:
      options.formatFallbackError || formatPopupFallbackError,
  });
}

function postClipboardImageWithAutoStart(bytes, options = {}) {
  return clipboardClient.sendClipboardImageWithAutoStart(bytes, {
    ...options,
    from: options.from || 'Chrome Extension',
    formatFallbackError:
      options.formatFallbackError || formatPopupFallbackError,
  });
}

function uploadFilesWithAutoStart(files, options = {}) {
  return clipboardClient.uploadFilesWithAutoStart(files, options);
}

async function convertBlobToPng(
  blob,
  doc = typeof document !== 'undefined' ? document : null,
) {
  if (!blob || blob.type === 'image/png') return blob;
  if (
    typeof createImageBitmap !== 'function' ||
    !doc ||
    typeof doc.createElement !== 'function'
  ) {
    return blob;
  }
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = doc.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return blob;
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise((resolve) => {
      canvas.toBlob((pngBlob) => resolve(pngBlob || blob), 'image/png');
    });
  } finally {
    if (typeof bitmap.close === 'function') {
      bitmap.close();
    }
  }
}

async function copyClipItem(item, options = {}) {
  if (!item || typeof item !== 'object') {
    throw new Error('Nothing to copy.');
  }
  const clipboardApi =
    options.clipboardApi ||
    (typeof navigator !== 'undefined' ? navigator.clipboard : null);
  const fetchImpl = options.fetchImpl || fetch;
  const apiBase = options.apiBase || API_BASE;
  const ClipboardItemCtor =
    options.ClipboardItemCtor ||
    (typeof ClipboardItem !== 'undefined' ? ClipboardItem : null);

  if (item.kind === 'image') {
    const imageUrl = resolveClipboardImageUrl(item, apiBase, false);
    if (!imageUrl) {
      throw new Error('Image unavailable.');
    }
    const response = await fetchImpl(imageUrl, { method: 'GET' });
    if (!response.ok) {
      throw new Error(`Could not load image (${response.status}).`);
    }
    const rawBlob = await response.blob();
    if (
      !clipboardApi ||
      typeof clipboardApi.write !== 'function' ||
      typeof ClipboardItemCtor !== 'function'
    ) {
      throw new Error('Image clipboard copy is not supported in this browser.');
    }
    const pngBlob = await convertBlobToPng(rawBlob, options.doc);
    const mimeType = pngBlob.type || 'image/png';
    await clipboardApi.write([new ClipboardItemCtor({ [mimeType]: pngBlob })]);
    return { kind: 'image' };
  }

  const text = typeof item.text === 'string' ? item.text : '';
  if (!text) {
    throw new Error('Nothing to copy.');
  }
  if (!clipboardApi || typeof clipboardApi.writeText !== 'function') {
    throw new Error('Clipboard write unavailable.');
  }
  await clipboardApi.writeText(text);
  return { kind: 'text' };
}

function extractPastedImageFile(clipboardData) {
  if (!clipboardData) return null;
  if (clipboardData.items && typeof clipboardData.items.length === 'number') {
    for (let i = 0; i < clipboardData.items.length; i += 1) {
      const item = clipboardData.items[i];
      if (
        item &&
        typeof item.type === 'string' &&
        item.type.toLowerCase().startsWith('image/') &&
        typeof item.getAsFile === 'function'
      ) {
        const file = item.getAsFile();
        if (file) return file;
      }
    }
  }
  if (clipboardData.files && typeof clipboardData.files.length === 'number') {
    for (let i = 0; i < clipboardData.files.length; i += 1) {
      const file = clipboardData.files[i];
      if (
        file &&
        typeof file.type === 'string' &&
        file.type.toLowerCase().startsWith('image/')
      ) {
        return file;
      }
    }
  }
  return null;
}

async function openOrFocusDashboard(
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
) {
  if (!chromeApi || !chromeApi.runtime || !chromeApi.tabs) return null;
  const dashboardUrl = chromeApi.runtime.getURL('index.html');
  if (typeof chromeApi.runtime.getContexts === 'function') {
    try {
      const contexts = await chromeApi.runtime.getContexts({
        contextTypes: ['TAB'],
        documentUrls: [dashboardUrl],
      });
      const dashboard = Array.isArray(contexts) ? contexts[0] : null;
      if (dashboard && typeof dashboard.tabId === 'number') {
        await chromeApi.tabs.update(dashboard.tabId, { active: true });
        if (
          typeof dashboard.windowId === 'number' &&
          chromeApi.windows &&
          typeof chromeApi.windows.update === 'function'
        ) {
          await chromeApi.windows.update(dashboard.windowId, { focused: true });
        }
        return { reused: true, tabId: dashboard.tabId };
      }
    } catch {
      // A tab or window can close between lookup and activation.
    }
  }
  const tab = await chromeApi.tabs.create({ url: dashboardUrl });
  return { reused: false, tab };
}

async function clearContextMenuError(
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
) {
  if (!chromeApi) return;
  if (
    chromeApi.storage &&
    chromeApi.storage.local &&
    typeof chromeApi.storage.local.remove === 'function'
  ) {
    try {
      await chromeApi.storage.local.remove(LAST_CONTEXT_MENU_ERROR_KEY);
    } catch {
      // Best-effort error cleanup.
    }
  }
  if (chromeApi.action && typeof chromeApi.action.setTitle === 'function') {
    try {
      await chromeApi.action.setTitle({ title: DEFAULT_ACTION_TITLE });
    } catch {
      // Best-effort tooltip reset.
    }
  }
}

function createSvgElement(doc, viewBox, className, pathDefs) {
  if (typeof doc.createElementNS === 'function') {
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', className);
    for (const def of pathDefs) {
      const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', def);
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '1.5');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
    }
    return svg;
  }
  const fallback = doc.createElement('span');
  fallback.className = className;
  fallback.setAttribute('aria-hidden', 'true');
  return fallback;
}

function buildInboxItemElement(doc, item, options = {}) {
  const apiBase = options.apiBase || API_BASE;
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const onCopy = typeof options.onCopy === 'function' ? options.onCopy : null;
  const onOpenUrl =
    typeof options.onOpenUrl === 'function' ? options.onOpenUrl : null;

  const isImage = item && item.kind === 'image';
  const text = typeof item?.text === 'string' ? item.text : '';
  const isUrl = !isImage && (Boolean(item?.isUrl) || isHttpUrl(text));
  const sender =
    typeof item?.from === 'string' && item.from.trim()
      ? item.from.trim()
      : 'Device';
  const relTime = formatRelativeTime(item?.timestamp, now);

  const row = doc.createElement('div');
  row.className = 'clip-item';
  row.setAttribute('role', 'listitem');

  const meta = doc.createElement('div');
  meta.className = 'clip-meta';
  if (isUrl) {
    meta.appendChild(
      createSvgElement(doc, '0 0 16 16', 'clip-kind-icon', [
        'M6.67 8.67a3.33 3.33 0 0 0 5.02.36l2-2a3.33 3.33 0 1 0-4.71-4.71L7.83 3.46',
        'M9.33 7.33a3.33 3.33 0 0 0-5.02-.36l-2 2a3.33 3.33 0 0 0 4.71 4.71l1.14-1.14',
      ]),
    );
  } else if (!isImage) {
    meta.appendChild(
      createSvgElement(doc, '0 0 16 16', 'clip-kind-icon is-muted', [
        'M3.5 2.5h9a1 1 0 0 1 1 1v6.29a1 1 0 0 1-.29.71l-2.71 2.71a1 1 0 0 1-.71.29H3.5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z',
        'M9.5 13.5v-3a1 1 0 0 1 1-1h3',
      ]),
    );
  }
  const metaText = doc.createElement('span');
  metaText.textContent = `${sender} · ${relTime}`;
  meta.appendChild(metaText);
  row.appendChild(meta);

  const bodyRow = doc.createElement('div');
  bodyRow.className = 'clip-body-row';

  const content = doc.createElement('div');
  content.className = 'clip-content';

  if (isImage) {
    const imgWrap = doc.createElement('div');
    imgWrap.className = 'clip-image-preview';
    const imageUrl = resolveClipboardImageUrl(item, apiBase, false);
    if (imageUrl) {
      const thumb = doc.createElement('img');
      thumb.className = 'clip-thumb';
      thumb.src = imageUrl;
      thumb.alt =
        typeof item.filename === 'string' && item.filename.trim()
          ? item.filename.trim()
          : 'Clipboard image';
      imgWrap.appendChild(thumb);
    }
    const imgInfo = doc.createElement('div');
    imgInfo.className = 'clip-image-info';
    const imgName = doc.createElement('p');
    imgName.className = 'clip-image-name';
    const filename =
      typeof item.filename === 'string' && item.filename.trim()
        ? item.filename.trim()
        : 'image.png';
    imgName.textContent = filename;
    imgName.title = filename;
    imgInfo.appendChild(imgName);
    const sizeText = formatByteSize(item.size);
    if (sizeText) {
      const imgSize = doc.createElement('p');
      imgSize.className = 'clip-image-size';
      imgSize.textContent = sizeText;
      imgInfo.appendChild(imgSize);
    }
    imgWrap.appendChild(imgInfo);
    content.appendChild(imgWrap);
  } else if (isUrl) {
    const urlPreview = doc.createElement('p');
    urlPreview.className = 'clip-url-preview';
    urlPreview.textContent = text.trim();
    urlPreview.title = text.trim();
    content.appendChild(urlPreview);
  } else {
    const textPreview = doc.createElement('p');
    textPreview.className = 'clip-text-preview';
    textPreview.textContent = text;
    textPreview.title = text;
    content.appendChild(textPreview);
  }

  bodyRow.appendChild(content);

  const actions = doc.createElement('div');
  actions.className = 'clip-actions';

  const copyBtn = doc.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'clip-action-btn';
  copyBtn.textContent = 'Copy';
  copyBtn.setAttribute('aria-label', isImage ? 'Copy image' : 'Copy clip');
  if (onCopy) {
    copyBtn.addEventListener('click', () => {
      void onCopy(item, copyBtn);
    });
  }
  actions.appendChild(copyBtn);

  const safeUrl = isUrl ? parseHttpUrl(text) : '';
  if (safeUrl) {
    const openBtn = doc.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'clip-action-btn is-primary';
    openBtn.textContent = 'Open';
    openBtn.setAttribute('aria-label', 'Open link');
    if (onOpenUrl) {
      openBtn.addEventListener('click', () => {
        void onOpenUrl(safeUrl);
      });
    }
    actions.appendChild(openBtn);
  } else if (isImage) {
    const saveUrl = resolveClipboardImageUrl(item, apiBase, true);
    if (saveUrl) {
      const saveLink = doc.createElement('a');
      saveLink.className = 'clip-action-btn';
      saveLink.textContent = 'Save';
      saveLink.href = saveUrl;
      saveLink.download =
        typeof item.filename === 'string' && item.filename.trim()
          ? item.filename.trim()
          : 'clipboard-image.png';
      saveLink.target = '_blank';
      saveLink.rel = 'noopener noreferrer';
      actions.appendChild(saveLink);
    }
  }

  bodyRow.appendChild(actions);
  row.appendChild(bodyRow);
  return row;
}

function initPopup(options = {}) {
  const doc =
    options.doc || (typeof document !== 'undefined' ? document : null);
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  const fetchImpl =
    options.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  const apiBase = options.apiBase || API_BASE;
  const clipboardApi =
    options.clipboardApi ||
    (typeof navigator !== 'undefined' ? navigator.clipboard : null);
  const WebSocketCtor =
    options.wsImpl !== undefined
      ? options.wsImpl
      : typeof window !== 'undefined' && typeof WebSocket === 'function'
        ? WebSocket
        : null;

  if (!doc) return;

  const toggleButton = doc.getElementById('toggle');
  const openButton = doc.getElementById('open-dashboard');
  const statusTitle = doc.getElementById('status-title');
  const statusDetail = doc.getElementById('status-detail');
  const statusDot = doc.getElementById('status-dot');
  const switchState = doc.getElementById('switch-state');
  const message = doc.getElementById('message');
  const sendTabButton = doc.getElementById('send-tab-btn');
  const currentTabUrlEl = doc.getElementById('current-tab-url');
  const quickSendInput = doc.getElementById('quick-send-input');
  const sendNoteButton = doc.getElementById('send-note-btn');
  const quickSendStatus = doc.getElementById('quick-send-status');
  const quickSendStatusText = doc.getElementById('quick-send-status-text');
  const tabSendButton = doc.getElementById('tab-send');
  const tabInboxButton = doc.getElementById('tab-inbox');
  const panelSend = doc.getElementById('panel-send');
  const panelInbox = doc.getElementById('panel-inbox');
  const inboxListEl = doc.getElementById('inbox-list');
  const inboxEmptyEl = doc.getElementById('inbox-empty');
  const inboxStatusEl = doc.getElementById('inbox-status');
  const inboxQuickUploadButton = doc.getElementById('inbox-quick-upload-btn');
  const fileDropzone = doc.getElementById('file-dropzone');
  const chooseFilesButton = doc.getElementById('choose-files-btn');
  const fileUploadInput = doc.getElementById('file-upload-input');
  const uploadProgressEl = doc.getElementById('upload-progress');
  const uploadProgressBar = doc.getElementById('upload-progress-bar');

  if (!toggleButton || !openButton || !statusTitle || !statusDetail) {
    return;
  }

  let running = false;
  let busy = false;
  let sending = false;
  let activeTabUrl = '';
  let lastConnectedCount = null;
  let activeTabName = 'send';
  let inboxItems = [];
  let inboxSocket = null;

  let feedbackAnnouncementFrame = 0;

  function setQuickSendFeedback(kind, text) {
    if (!quickSendStatus || !quickSendStatusText) return;
    if (feedbackAnnouncementFrame) {
      cancelAnimationFrame(feedbackAnnouncementFrame);
      feedbackAnnouncementFrame = 0;
    }
    if (!text) {
      quickSendStatus.className = 'quick-send-status is-empty';
      quickSendStatusText.textContent = '';
      return;
    }
    const nextClassName = `quick-send-status is-${kind}`;
    if (quickSendStatusText.textContent === text) {
      quickSendStatus.className = nextClassName;
      quickSendStatusText.textContent = '';
      feedbackAnnouncementFrame = requestAnimationFrame(() => {
        feedbackAnnouncementFrame = 0;
        quickSendStatusText.textContent = text;
      });
      return;
    }
    quickSendStatus.className = nextClassName;
    quickSendStatusText.textContent = text;
  }

  function setInboxFeedback(kind, text) {
    if (!inboxStatusEl) return;
    if (!text) {
      inboxStatusEl.className = 'inbox-status is-empty';
      inboxStatusEl.textContent = '';
      return;
    }
    inboxStatusEl.className = `inbox-status is-${kind}`;
    inboxStatusEl.textContent = text;
  }

  function setTransferFeedback(kind, text) {
    setQuickSendFeedback(kind, text);
    if (activeTabName === 'inbox') {
      setInboxFeedback(kind, text);
    }
  }

  function setUploadProgress(percent) {
    if (!uploadProgressEl || !uploadProgressBar) return;
    if (percent === null || percent === undefined) {
      uploadProgressEl.hidden = true;
      if (uploadProgressBar.style) {
        uploadProgressBar.style.width = '0%';
      }
      return;
    }
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    uploadProgressEl.hidden = false;
    if (uploadProgressBar.style) {
      uploadProgressBar.style.width = `${clamped}%`;
    }
  }

  function setStatusDetail(text, isMono = false) {
    statusDetail.textContent = text;
    statusDetail.classList.toggle('is-mono', Boolean(isMono));
    statusDetail.title = text;
  }

  function updateQuickSendControls() {
    if (sendTabButton) {
      sendTabButton.disabled = sending || !activeTabUrl;
    }
    if (sendNoteButton) {
      const hasNoteText = Boolean(
        quickSendInput && quickSendInput.value.trim().length > 0,
      );
      sendNoteButton.disabled = sending || !hasNoteText;
    }
    if (chooseFilesButton) {
      chooseFilesButton.disabled = sending;
    }
    if (inboxQuickUploadButton) {
      inboxQuickUploadButton.disabled = sending;
    }
  }

  function updateInboxTabLabel() {
    if (!tabInboxButton) return;
    tabInboxButton.textContent =
      inboxItems.length > 0 ? `Inbox (${inboxItems.length})` : 'Inbox';
  }

  function setActiveTab(tabName) {
    const nextTab = tabName === 'inbox' ? 'inbox' : 'send';
    activeTabName = nextTab;
    const isSend = nextTab === 'send';

    if (tabSendButton) {
      tabSendButton.setAttribute('aria-selected', String(isSend));
      tabSendButton.setAttribute('tabindex', isSend ? '0' : '-1');
      tabSendButton.classList.toggle('is-active', isSend);
    }
    if (tabInboxButton) {
      tabInboxButton.setAttribute('aria-selected', String(!isSend));
      tabInboxButton.setAttribute('tabindex', isSend ? '-1' : '0');
      tabInboxButton.classList.toggle('is-active', !isSend);
    }
    if (panelSend) {
      panelSend.hidden = !isSend;
    }
    if (panelInbox) {
      panelInbox.hidden = isSend;
    }
    if (!isSend && running && inboxItems.length === 0) {
      void refreshInboxItems();
    }
  }

  function renderInboxList() {
    updateInboxTabLabel();
    if (!inboxListEl || typeof doc.createElement !== 'function') return;

    while (inboxListEl.firstChild) {
      inboxListEl.removeChild(inboxListEl.firstChild);
    }

    if (inboxItems.length === 0) {
      if (inboxEmptyEl) {
        inboxEmptyEl.hidden = false;
        inboxEmptyEl.textContent = running
          ? 'No recent clipboard items yet.'
          : 'Turn on Local network sharing to view recent clips.';
      }
      return;
    }

    if (inboxEmptyEl) {
      inboxEmptyEl.hidden = true;
    }

    for (const item of inboxItems) {
      const element = buildInboxItemElement(doc, item, {
        apiBase,
        onCopy: handleCopyClipItem,
        onOpenUrl: async (url) => {
          const safeUrl = parseHttpUrl(url);
          if (!safeUrl) return;
          if (
            chromeApi &&
            chromeApi.tabs &&
            typeof chromeApi.tabs.create === 'function'
          ) {
            await chromeApi.tabs.create({ url: safeUrl });
          } else if (
            typeof window !== 'undefined' &&
            typeof window.open === 'function'
          ) {
            window.open(safeUrl, '_blank', 'noopener,noreferrer');
          }
        },
      });
      inboxListEl.appendChild(element);
    }
  }

  async function handleCopyClipItem(item, buttonEl) {
    try {
      await copyClipItem(item, {
        apiBase,
        fetchImpl,
        clipboardApi,
        doc,
      });
      setInboxFeedback(
        'success',
        item.kind === 'image'
          ? 'Image copied to clipboard'
          : 'Copied to clipboard',
      );
      if (buttonEl) {
        buttonEl.textContent = '✓ Copied';
        buttonEl.classList.toggle('is-copied', true);
        buttonEl.setAttribute('data-copied', 'true');
        setTimeout(() => {
          buttonEl.textContent = 'Copy';
          buttonEl.classList.toggle('is-copied', false);
          buttonEl.setAttribute('data-copied', 'false');
        }, 1500);
      }
    } catch (error) {
      setInboxFeedback(
        'error',
        error instanceof Error ? error.message : 'Could not copy item.',
      );
    }
  }

  async function refreshInboxItems() {
    if (!fetchImpl) return [];
    try {
      const items = await fetchClipboardHistory({ apiBase, fetchImpl });
      inboxItems = items;
      renderInboxList();
      return items;
    } catch {
      renderInboxList();
      return [];
    }
  }

  function disconnectInboxSocket() {
    if (!inboxSocket) return;
    const sock = inboxSocket;
    inboxSocket = null;
    try {
      sock.close();
    } catch {
      // Ignore close errors.
    }
  }

  function connectInboxSocket() {
    if (!WebSocketCtor || !running) return;
    if (
      inboxSocket &&
      (inboxSocket.readyState === 0 || inboxSocket.readyState === 1)
    ) {
      return;
    }
    disconnectInboxSocket();
    try {
      const wsUrl = clipboardClient.toWebSocketUrl(apiBase, 'Chrome Extension');
      const ws = new WebSocketCtor(wsUrl);
      inboxSocket = ws;
      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data || ''));
          if (msg && msg.type === 'clipboard_sync' && msg.payload) {
            inboxItems = mergeClipboardItems(inboxItems, msg.payload);
            renderInboxList();
          }
        } catch {
          // Ignore malformed WS frames.
        }
      };
      ws.onerror = () => {
        // Silent fallback; inbox still works via REST polling.
      };
      ws.onclose = () => {
        if (inboxSocket === ws) {
          inboxSocket = null;
        }
      };
    } catch {
      inboxSocket = null;
    }
  }

  function setRunning(value) {
    running = value;
    statusTitle.textContent = value ? 'AirBridge is on' : 'AirBridge is off';
    if (!value) {
      lastConnectedCount = null;
      disconnectInboxSocket();
      setStatusDetail('Files are not being shared right now', false);
    } else if (lastConnectedCount === null) {
      setStatusDetail('Available to devices on your local network', false);
    }
    statusDot.className = `dot ${value ? 'online' : 'offline'}`;
    switchState.textContent = value ? 'ON' : 'OFF';
    switchState.classList.toggle('is-on', value);
    toggleButton.setAttribute('aria-checked', String(value));
    toggleButton.classList.toggle('is-on', value);
    toggleButton.disabled = busy;
    openButton.hidden = !value;
    if (value) {
      connectInboxSocket();
    } else {
      renderInboxList();
    }
  }

  function sendNativeMessage(action) {
    const setupErrorMessage =
      chromeApi && chromeApi.runtime
        ? `Host setup required. Run node native-host/install.cjs ${chromeApi.runtime.id || ''} from the AirBridge folder.`
        : 'Native host unavailable.';
    return clipboardClient.sendNativeHostMessage(action, {
      chromeApi,
      unavailableMessage: setupErrorMessage,
      transportErrorMessage: setupErrorMessage,
      fallbackErrorMessage: 'AirBridge could not complete that action.',
    });
  }

  function setExtensionEnabled(value) {
    try {
      localStorage.setItem(DISABLED_KEY, value ? 'true' : 'false');
    } catch {}
  }

  async function refreshLiveInfo() {
    try {
      const info = await fetchServerInfo({ apiBase, fetchImpl });
      const formatted = formatPeerStatus(info);
      lastConnectedCount = formatted.connectedCount;
      setStatusDetail(formatted.text, formatted.isMono);
      return info;
    } catch {
      lastConnectedCount = null;
      if (running) {
        setStatusDetail('Available to devices on your local network', false);
      }
      return null;
    }
  }

  async function loadPersistedContextMenuError() {
    if (
      !chromeApi ||
      !chromeApi.storage ||
      !chromeApi.storage.local ||
      typeof chromeApi.storage.local.get !== 'function'
    ) {
      return;
    }
    try {
      const stored = await chromeApi.storage.local.get(
        LAST_CONTEXT_MENU_ERROR_KEY,
      );
      const entry = stored ? stored[LAST_CONTEXT_MENU_ERROR_KEY] : null;
      if (entry && typeof entry.message === 'string' && entry.message.trim()) {
        const isStatusEmpty =
          !quickSendStatusText ||
          quickSendStatusText.textContent.trim().length === 0;
        if (!sending && quickSendStatus && isStatusEmpty) {
          setQuickSendFeedback('error', entry.message.trim());
        }
        await clearContextMenuError(chromeApi);
      }
    } catch {
      // Best-effort read of persisted context-menu errors.
    }
  }

  async function loadActiveTab() {
    if (!currentTabUrlEl) return;
    try {
      const [tab] = await chromeApi.tabs.query({
        active: true,
        currentWindow: true,
      });
      const url = tab && typeof tab.url === 'string' ? tab.url.trim() : '';
      if (isShareableTabUrl(url)) {
        activeTabUrl = url;
        const preview = formatTabPreview(url);
        currentTabUrlEl.textContent = preview;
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
    updateQuickSendControls();
  }

  async function refreshStatus() {
    try {
      const status = await sendNativeMessage('getStatus');
      const isRunning = Boolean(status.running);
      setRunning(isRunning);
      if (isRunning) {
        await Promise.all([refreshLiveInfo(), refreshInboxItems()]);
      }
    } catch (error) {
      // Fallback: if the server was started outside the native host, still show live peer info.
      const info = await refreshLiveInfo();
      if (info) {
        setRunning(true);
        const formatted = formatPeerStatus(info);
        lastConnectedCount = formatted.connectedCount;
        setStatusDetail(formatted.text, formatted.isMono);
        message.textContent = '';
        await refreshInboxItems();
        return;
      }
      statusTitle.textContent = 'AirBridge status unavailable';
      setStatusDetail('Check the one-time extension host setup', false);
      statusDot.className = 'dot offline';
      switchState.textContent = 'CHECK SETUP';
      switchState.classList.remove('is-on');
      toggleButton.setAttribute('aria-checked', 'false');
      toggleButton.classList.remove('is-on');
      toggleButton.disabled = false;
      openButton.hidden = true;
      message.textContent = error.message;
      renderInboxList();
    }
  }

  async function ensureServerFromPopup() {
    await sendNativeMessage('ensureServer');
    setExtensionEnabled(true);
    setRunning(true);
  }

  async function handleQuickSend(text, { clearInput = false } = {}) {
    if (sending) return;
    const validation = validateClipboardText(text);
    if (!validation.valid) {
      setQuickSendFeedback('error', validation.error);
      return;
    }

    sending = true;
    updateQuickSendControls();
    setQuickSendFeedback('pending', 'Sending...');
    void clearContextMenuError(chromeApi);

    try {
      const result = await postClipboardWithAutoStart(text, {
        apiBase,
        fetchImpl,
        onStartingServer: () => {
          setQuickSendFeedback('pending', 'Starting AirBridge...');
        },
        ensureServer: ensureServerFromPopup,
      });

      if (result.data && result.data.item) {
        inboxItems = mergeClipboardItems(inboxItems, result.data.item);
        renderInboxList();
      }
      if (result.startedServer || !running || lastConnectedCount === null) {
        setRunning(true);
        await refreshLiveInfo();
      }

      if (clearInput && quickSendInput) {
        quickSendInput.value = '';
      }
      setQuickSendFeedback(
        'success',
        formatSentConfirmation(lastConnectedCount),
      );
    } catch (error) {
      setQuickSendFeedback(
        'error',
        error instanceof Error ? error.message : 'Could not send to AirBridge.',
      );
    } finally {
      sending = false;
      updateQuickSendControls();
    }
  }

  async function handlePastedImageFile(file) {
    if (sending || !file) return;
    sending = true;
    updateQuickSendControls();
    setQuickSendFeedback('pending', 'Sending image...');
    void clearContextMenuError(chromeApi);

    try {
      const bytes =
        typeof file.arrayBuffer === 'function'
          ? await file.arrayBuffer()
          : file;
      const filename =
        typeof file.name === 'string' && file.name.trim()
          ? file.name.trim()
          : 'pasted-image.png';
      const result = await postClipboardImageWithAutoStart(bytes, {
        apiBase,
        fetchImpl,
        mimeType: file.type || 'image/png',
        filename,
        from: 'Chrome Extension',
        onStartingServer: () => {
          setQuickSendFeedback('pending', 'Starting AirBridge...');
        },
        ensureServer: ensureServerFromPopup,
      });

      if (result.data && result.data.item) {
        inboxItems = mergeClipboardItems(inboxItems, result.data.item);
        renderInboxList();
      }
      if (result.startedServer || !running || lastConnectedCount === null) {
        setRunning(true);
        await refreshLiveInfo();
      }
      setQuickSendFeedback(
        'success',
        formatSentConfirmation(lastConnectedCount),
      );
    } catch (error) {
      setQuickSendFeedback(
        'error',
        error instanceof Error ? error.message : 'Could not send pasted image.',
      );
    } finally {
      sending = false;
      updateQuickSendControls();
    }
  }

  async function handleFileUpload(files) {
    const fileList = Array.from(files || []).filter(Boolean);
    if (sending || fileList.length === 0) return;

    sending = true;
    updateQuickSendControls();
    setUploadProgress(5);
    setTransferFeedback(
      'pending',
      fileList.length === 1
        ? `Uploading ${fileList[0].name || '1 file'}...`
        : `Uploading ${fileList.length} files...`,
    );
    void clearContextMenuError(chromeApi);

    try {
      const uploadOptions = {
        apiBase,
        onProgress: (percent) => {
          setUploadProgress(percent);
          setTransferFeedback(
            'pending',
            fileList.length === 1
              ? `Uploading... ${percent}%`
              : `Uploading ${fileList.length} files... ${percent}%`,
          );
        },
        onStartingServer: () => {
          setTransferFeedback('pending', 'Starting AirBridge...');
        },
        ensureServer: ensureServerFromPopup,
      };
      if (options.fetchImpl) {
        uploadOptions.fetchImpl = options.fetchImpl;
      }

      const result = await uploadFilesWithAutoStart(fileList, uploadOptions);
      if (result.startedServer || !running || lastConnectedCount === null) {
        setRunning(true);
        await refreshLiveInfo();
      }
      setUploadProgress(100);
      setTransferFeedback('success', formatUploadConfirmation(fileList.length));
    } catch (error) {
      setUploadProgress(null);
      setTransferFeedback(
        'error',
        error instanceof Error ? error.message : 'Could not upload files.',
      );
    } finally {
      sending = false;
      updateQuickSendControls();
      if (fileUploadInput) {
        fileUploadInput.value = '';
      }
      setTimeout(() => {
        if (!sending) {
          setUploadProgress(null);
        }
      }, 900);
    }
  }

  toggleButton.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    toggleButton.disabled = true;
    switchState.textContent = running ? 'TURNING OFF' : 'STARTING';
    message.textContent = '';

    try {
      if (running) {
        await sendNativeMessage('stopServer');
        setExtensionEnabled(false);
        setRunning(false);
      } else {
        await sendNativeMessage('ensureServer');
        setExtensionEnabled(true);
        setRunning(true);
        await Promise.all([refreshLiveInfo(), refreshInboxItems()]);
        await openOrFocusDashboard(chromeApi);
      }
    } catch (error) {
      message.textContent = error.message;
      setRunning(running);
    } finally {
      busy = false;
      toggleButton.disabled = false;
    }
  });

  openButton.addEventListener('click', async () => {
    await openOrFocusDashboard(chromeApi);
  });

  if (tabSendButton && tabInboxButton) {
    const handleTabKeydown = (event) => {
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        const nextTab = activeTabName === 'send' ? 'inbox' : 'send';
        setActiveTab(nextTab);
        const focusTarget = nextTab === 'send' ? tabSendButton : tabInboxButton;
        if (typeof focusTarget.focus === 'function') {
          focusTarget.focus();
        }
      } else if (event.key === 'Home') {
        event.preventDefault();
        setActiveTab('send');
        if (typeof tabSendButton.focus === 'function') tabSendButton.focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        setActiveTab('inbox');
        if (typeof tabInboxButton.focus === 'function') tabInboxButton.focus();
      }
    };

    tabSendButton.addEventListener('click', () => setActiveTab('send'));
    tabInboxButton.addEventListener('click', () => setActiveTab('inbox'));
    tabSendButton.addEventListener('keydown', handleTabKeydown);
    tabInboxButton.addEventListener('keydown', handleTabKeydown);
  }

  if (sendTabButton) {
    sendTabButton.addEventListener('click', () => {
      if (!activeTabUrl) {
        setQuickSendFeedback('error', 'No active webpage URL to send.');
        return;
      }
      void handleQuickSend(activeTabUrl, { clearInput: false });
    });
  }

  if (sendNoteButton && quickSendInput) {
    quickSendInput.addEventListener('input', () => {
      updateQuickSendControls();
    });

    sendNoteButton.addEventListener('click', () => {
      void handleQuickSend(quickSendInput.value, { clearInput: true });
    });

    quickSendInput.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        if (quickSendInput.value.trim().length === 0) {
          return;
        }
        void handleQuickSend(quickSendInput.value, { clearInput: true });
      }
    });

    quickSendInput.addEventListener('paste', (event) => {
      const imageFile = extractPastedImageFile(event.clipboardData);
      if (imageFile) {
        if (typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
        void handlePastedImageFile(imageFile);
      }
    });
  }

  if (fileDropzone) {
    fileDropzone.addEventListener('dragover', (event) => {
      if (typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      fileDropzone.classList.toggle('is-dragover', true);
    });

    fileDropzone.addEventListener('dragleave', () => {
      fileDropzone.classList.toggle('is-dragover', false);
    });

    fileDropzone.addEventListener('drop', (event) => {
      if (typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      fileDropzone.classList.toggle('is-dragover', false);
      const droppedFiles = event.dataTransfer && event.dataTransfer.files;
      if (droppedFiles && droppedFiles.length > 0) {
        void handleFileUpload(droppedFiles);
      }
    });

    fileDropzone.addEventListener('paste', (event) => {
      const imageFile = extractPastedImageFile(event.clipboardData);
      if (imageFile) {
        if (typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
        void handlePastedImageFile(imageFile);
      }
    });
  }

  if (chooseFilesButton && fileUploadInput) {
    chooseFilesButton.addEventListener('click', () => {
      if (typeof fileUploadInput.click === 'function') {
        fileUploadInput.click();
      }
    });
  }

  if (inboxQuickUploadButton && fileUploadInput) {
    inboxQuickUploadButton.addEventListener('click', () => {
      if (typeof fileUploadInput.click === 'function') {
        fileUploadInput.click();
      }
    });
  }

  if (fileUploadInput) {
    fileUploadInput.addEventListener('change', () => {
      if (fileUploadInput.files && fileUploadInput.files.length > 0) {
        void handleFileUpload(fileUploadInput.files);
      }
    });
  }

  if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    window.addEventListener('pagehide', disconnectInboxSocket);
  }

  updateQuickSendControls();
  renderInboxList();
  void loadPersistedContextMenuError();
  void loadActiveTab();
  void refreshStatus();

  return {
    setActiveTab,
    refreshInboxItems,
    disconnectInboxSocket,
  };
}

if (typeof document !== 'undefined') {
  initPopup();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    API_BASE,
    MAX_CLIPBOARD_BYTES,
    LAST_CONTEXT_MENU_ERROR_KEY,
    DEFAULT_ACTION_TITLE,
    validateClipboardText,
    formatRoomAddress,
    formatPeerStatus,
    formatTabPreview,
    isShareableTabUrl,
    formatSentConfirmation,
    formatUploadConfirmation,
    formatRelativeTime,
    formatByteSize,
    isHttpUrl,
    resolveClipboardImageUrl,
    mergeClipboardItems,
    fetchServerInfo,
    fetchClipboardHistory,
    postClipboardPayload,
    postClipboardWithAutoStart,
    postClipboardImageWithAutoStart,
    uploadFilesWithAutoStart,
    copyClipItem,
    extractPastedImageFile,
    buildInboxItemElement,
    openOrFocusDashboard,
    clearContextMenuError,
    initPopup,
  };
}
