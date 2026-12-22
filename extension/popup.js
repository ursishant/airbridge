const DISABLED_KEY = 'airbridge_server_enabled';
const API_BASE = 'http://localhost:5050';
const WS_URL = 'ws://localhost:5050';
const NATIVE_HOST_NAME = 'com.airbridge.host';
const MAX_CLIPBOARD_BYTES = 256 * 1024;
const MAX_CLIPBOARD_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_INBOX_ITEMS = 50;
const DEFAULT_SENDER_NAME = 'Chrome Extension';

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

function getUtf8ByteLength(text) {
  return new TextEncoder().encode(text).length;
}

function validateClipboardText(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { valid: false, error: 'Enter a link or note to send.' };
  }
  if (getUtf8ByteLength(text) > MAX_CLIPBOARD_BYTES) {
    return { valid: false, error: 'Text exceeds the 256 KiB limit.' };
  }
  return { valid: true, error: '' };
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

function formatRelativeTime(timestamp, now = Date.now()) {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || ts <= 0) return 'Just now';
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 45) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function formatFileSize(bytes) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size <= 0) return '0 B';
  if (size < 1024) return `${Math.round(size)} B`;
  const kb = size / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function resolveSafeImagePath(imageUrl, apiBase = API_BASE) {
  if (typeof imageUrl !== 'string') return '';
  const trimmed = imageUrl.trim();
  if (!trimmed.startsWith('/api/clipboard/image/')) return '';
  return `${apiBase}${trimmed}`;
}

function normalizeClipboardItem(raw, options = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const apiBase = options.apiBase || API_BASE;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
  const isImage = raw.kind === 'image';
  const text = typeof raw.text === 'string' ? raw.text : '';
  const trimmedText = text.trim();
  const isUrl = !isImage && (Boolean(raw.isUrl) || isShareableTabUrl(text));
  const from =
    typeof raw.from === 'string' && raw.from.trim() ? raw.from.trim() : 'Peer';
  const timestamp =
    typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp)
      ? raw.timestamp
      : Date.now();

  if (isImage) {
    const fullImageUrl = resolveSafeImagePath(raw.imageUrl, apiBase);
    if (!fullImageUrl) return null;
    const filename =
      typeof raw.filename === 'string' && raw.filename.trim()
        ? raw.filename.trim()
        : 'clipboard-image.png';
    const size =
      typeof raw.size === 'number' && Number.isFinite(raw.size) ? raw.size : 0;
    return {
      id: id || raw.imageId || `img_${timestamp}`,
      imageId:
        typeof raw.imageId === 'string' && raw.imageId.trim()
          ? raw.imageId.trim()
          : id,
      kind: 'image',
      from,
      timestamp,
      imageUrl: fullImageUrl,
      downloadUrl: `${fullImageUrl}?download=1`,
      filename,
      size,
      mimeType:
        typeof raw.mimeType === 'string' && raw.mimeType
          ? raw.mimeType
          : 'image/png',
      text: '',
      isUrl: false,
    };
  }

  if (!trimmedText) return null;
  return {
    id: id || `txt_${timestamp}`,
    kind: isUrl ? 'url' : 'text',
    from,
    timestamp,
    text,
    url: isUrl ? trimmedText : '',
    isUrl,
  };
}

function mergeClipboardItems(existing, incoming, limit = MAX_INBOX_ITEMS) {
  const list = Array.isArray(existing) ? existing : [];
  const additions = Array.isArray(incoming)
    ? incoming
    : incoming
      ? [incoming]
      : [];
  const byId = new Map();

  for (const item of [...additions, ...list]) {
    if (!item || typeof item !== 'object' || !item.id) continue;
    if (!byId.has(item.id)) {
      byId.set(item.id, item);
    }
  }

  return Array.from(byId.values())
    .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0))
    .slice(0, limit);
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

async function fetchClipboardItems(options = {}) {
  const apiBase = options.apiBase || API_BASE;
  const fetchImpl = options.fetchImpl || fetch;
  const response = await fetchImpl(`${apiBase}/api/clipboard`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    const err = new Error(`Unable to load clipboard (${response.status}).`);
    err.status = response.status;
    throw err;
  }
  const data = await response.json();
  const rawItems = Array.isArray(data?.items) ? data.items : [];
  return rawItems
    .map((item) => normalizeClipboardItem(item, { apiBase }))
    .filter(Boolean);
}

async function postClipboardPayload(text, options = {}) {
  const apiBase = options.apiBase || API_BASE;
  const fetchImpl = options.fetchImpl || fetch;
  const response = await fetchImpl(`${apiBase}/api/clipboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });

  if (!response.ok) {
    let errorMessage = `Could not send (${response.status}).`;
    try {
      const data = await response.json();
      if (data && typeof data.error === 'string' && data.error) {
        errorMessage = data.error;
      }
    } catch {
      // Ignore non-JSON error responses.
    }
    const err = new Error(errorMessage);
    err.status = response.status;
    throw err;
  }

  return response.json();
}

async function postClipboardWithAutoStart(text, options = {}) {
  const validation = validateClipboardText(text);
  if (!validation.valid) {
    throw new Error(validation.error);
  }

  try {
    const data = await postClipboardPayload(text, options);
    return { data, startedServer: false };
  } catch (error) {
    if (error && typeof error.status === 'number') {
      throw error;
    }
    if (typeof options.onStartingServer === 'function') {
      options.onStartingServer();
    }
    if (typeof options.ensureServer !== 'function') {
      throw new Error(
        'AirBridge server is offline. Turn on Local network sharing and try again.',
      );
    }
    await options.ensureServer();
    const data = await postClipboardPayload(text, options);
    return { data, startedServer: true };
  }
}

async function postClipboardImagePayload(bytes, options = {}) {
  const apiBase = options.apiBase || API_BASE;
  const fetchImpl = options.fetchImpl || fetch;
  const rawMime =
    typeof options.contentType === 'string'
      ? options.contentType.split(';')[0].trim().toLowerCase()
      : '';
  const contentType = SUPPORTED_IMAGE_MIME_TYPES.has(rawMime)
    ? rawMime
    : 'application/octet-stream';
  const filename = options.filename || 'pasted-image.png';
  const from = options.from || DEFAULT_SENDER_NAME;

  const response = await fetchImpl(`${apiBase}/api/clipboard/image`, {
    method: 'POST',
    headers: {
      'Content-Type': contentType,
      'x-clipboard-filename': encodeURIComponent(filename),
      'x-clipboard-from': encodeURIComponent(from),
    },
    body: bytes,
  });

  if (!response.ok) {
    let errorMessage = `Could not send image (${response.status}).`;
    try {
      const data = await response.json();
      if (data && typeof data.error === 'string' && data.error) {
        errorMessage = data.error;
      }
    } catch {
      // Ignore non-JSON error responses.
    }
    const err = new Error(errorMessage);
    err.status = response.status;
    throw err;
  }

  return response.json();
}

async function postClipboardImageWithAutoStart(bytes, options = {}) {
  const byteLength =
    bytes instanceof ArrayBuffer
      ? bytes.byteLength
      : ArrayBuffer.isView(bytes)
        ? bytes.byteLength
        : typeof bytes?.size === 'number'
          ? bytes.size
          : 0;

  if (byteLength === 0) {
    throw new Error('Paste an image to send.');
  }
  if (byteLength > MAX_CLIPBOARD_IMAGE_BYTES) {
    throw new Error('Image exceeds the 10 MiB limit.');
  }

  try {
    const data = await postClipboardImagePayload(bytes, options);
    return { data, startedServer: false };
  } catch (error) {
    if (error && typeof error.status === 'number') {
      throw error;
    }
    if (typeof options.onStartingServer === 'function') {
      options.onStartingServer();
    }
    if (typeof options.ensureServer !== 'function') {
      throw new Error(
        'AirBridge server is offline. Turn on Local network sharing and try again.',
      );
    }
    await options.ensureServer();
    const data = await postClipboardImagePayload(bytes, options);
    return { data, startedServer: true };
  }
}

function buildUploadFormData(files) {
  const formData = new FormData();
  for (const file of files) {
    if (!file) continue;
    const fileName =
      typeof file.name === 'string' && file.name ? file.name : 'file';
    formData.append('files', file, fileName);
  }
  return formData;
}

async function uploadFilesPayload(files, options = {}) {
  const fileList = Array.from(files || []).filter(Boolean);
  if (fileList.length === 0) {
    throw new Error('Choose at least one file to upload.');
  }

  const apiBase = options.apiBase || API_BASE;
  const formData = buildUploadFormData(fileList);

  if (
    !options.fetchImpl &&
    typeof XMLHttpRequest !== 'undefined' &&
    typeof options.onProgress === 'function'
  ) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${apiBase}/api/upload`);
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          const percent = Math.min(
            100,
            Math.round((event.loaded / event.total) * 100),
          );
          options.onProgress(percent);
        }
      };
      xhr.onload = () => {
        let parsed = null;
        try {
          parsed = JSON.parse(xhr.responseText || '{}');
        } catch {
          parsed = null;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          options.onProgress(100);
          resolve(parsed || { success: true });
          return;
        }
        const err = new Error(
          (parsed && typeof parsed.error === 'string' && parsed.error) ||
            `Upload failed (${xhr.status}).`,
        );
        err.status = xhr.status;
        reject(err);
      };
      xhr.onerror = () => {
        reject(new TypeError('Upload network error'));
      };
      xhr.send(formData);
    });
  }

  const fetchImpl = options.fetchImpl || fetch;
  const response = await fetchImpl(`${apiBase}/api/upload`, {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    let errorMessage = `Upload failed (${response.status}).`;
    try {
      const data = await response.json();
      if (data && typeof data.error === 'string' && data.error) {
        errorMessage = data.error;
      }
    } catch {
      // Ignore non-JSON error responses.
    }
    const err = new Error(errorMessage);
    err.status = response.status;
    throw err;
  }

  if (typeof options.onProgress === 'function') {
    options.onProgress(100);
  }
  return response.json();
}

async function uploadFilesWithAutoStart(files, options = {}) {
  const fileList = Array.from(files || []).filter(Boolean);
  if (fileList.length === 0) {
    throw new Error('Choose at least one file to upload.');
  }

  try {
    const data = await uploadFilesPayload(fileList, options);
    return { data, startedServer: false };
  } catch (error) {
    if (error && typeof error.status === 'number') {
      throw error;
    }
    if (typeof options.onStartingServer === 'function') {
      options.onStartingServer();
    }
    if (typeof options.ensureServer !== 'function') {
      throw new Error(
        'AirBridge server is offline. Turn on Local network sharing and try again.',
      );
    }
    await options.ensureServer();
    const data = await uploadFilesPayload(fileList, options);
    return { data, startedServer: true };
  }
}

async function convertBlobToPng(blob) {
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  if (typeof bitmap.close === 'function') bitmap.close();
  return new Promise((resolve, reject) => {
    canvas.toBlob((pngBlob) => {
      if (pngBlob) resolve(pngBlob);
      else reject(new Error('Could not convert image to PNG.'));
    }, 'image/png');
  });
}

function createSvgIcon(kind) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute(
    'class',
    kind === 'link' ? 'inbox-type-icon is-link' : 'inbox-type-icon',
  );

  if (kind === 'link') {
    const p1 = document.createElementNS(ns, 'path');
    p1.setAttribute(
      'd',
      'M6.67 8.67a3.33 3.33 0 0 0 5.02.36l2-2a3.33 3.33 0 0 0-4.71-4.71L7.83 3.46',
    );
    p1.setAttribute('stroke', 'currentColor');
    p1.setAttribute('stroke-width', '1.4');
    p1.setAttribute('stroke-linecap', 'round');
    p1.setAttribute('stroke-linejoin', 'round');
    const p2 = document.createElementNS(ns, 'path');
    p2.setAttribute(
      'd',
      'M9.33 7.33a3.33 3.33 0 0 0-5.02-.36l-2 2a3.33 3.33 0 0 0 4.71 4.71l1.14-1.14',
    );
    p2.setAttribute('stroke', 'currentColor');
    p2.setAttribute('stroke-width', '1.4');
    p2.setAttribute('stroke-linecap', 'round');
    p2.setAttribute('stroke-linejoin', 'round');
    svg.append(p1, p2);
  } else {
    const rect = document.createElementNS(ns, 'rect');
    rect.setAttribute('x', '2.5');
    rect.setAttribute('y', '2.5');
    rect.setAttribute('width', '11');
    rect.setAttribute('height', '11');
    rect.setAttribute('rx', '2');
    rect.setAttribute('stroke', 'currentColor');
    rect.setAttribute('stroke-width', '1.35');
    const line1 = document.createElementNS(ns, 'path');
    line1.setAttribute('d', 'M5 6h6M5 9h4');
    line1.setAttribute('stroke', 'currentColor');
    line1.setAttribute('stroke-width', '1.35');
    line1.setAttribute('stroke-linecap', 'round');
    svg.append(rect, line1);
  }
  return svg;
}

function initPopup() {
  const toggleButton = document.getElementById('toggle');
  const openButton = document.getElementById('open-dashboard');
  const statusTitle = document.getElementById('status-title');
  const statusDetail = document.getElementById('status-detail');
  const statusDot = document.getElementById('status-dot');
  const switchState = document.getElementById('switch-state');
  const message = document.getElementById('message');
  const tabSendButton = document.getElementById('tab-send');
  const tabInboxButton = document.getElementById('tab-inbox');
  const panelSend = document.getElementById('panel-send');
  const panelInbox = document.getElementById('panel-inbox');
  const sendTabButton = document.getElementById('send-tab-btn');
  const currentTabUrlEl = document.getElementById('current-tab-url');
  const quickSendInput = document.getElementById('quick-send-input');
  const sendNoteButton = document.getElementById('send-note-btn');
  const fileDropzone = document.getElementById('file-dropzone');
  const chooseFilesButton = document.getElementById('choose-files-btn');
  const fileUploadInput = document.getElementById('file-upload-input');
  const uploadProgress = document.getElementById('upload-progress');
  const uploadProgressBar = document.getElementById('upload-progress-bar');
  const quickSendStatus = document.getElementById('quick-send-status');
  const quickSendStatusText = document.getElementById('quick-send-status-text');
  const inboxQuickUploadBtn = document.getElementById('inbox-quick-upload-btn');
  const inboxListEl = document.getElementById('inbox-list');
  const inboxStatusEl = document.getElementById('inbox-status');

  if (!toggleButton || !openButton || !statusTitle || !statusDetail) {
    return;
  }

  let running = false;
  let busy = false;
  let sending = false;
  let activeTabUrl = '';
  let lastConnectedCount = null;
  let activeTab = 'send';
  let inboxItems = [];
  let inboxWs = null;
  let inboxReconnectTimer = null;
  let inboxStatusTimer = null;
  let destroyed = false;

  function setActiveTab(tabName) {
    activeTab = tabName === 'inbox' ? 'inbox' : 'send';
    const isSend = activeTab === 'send';
    if (tabSendButton) {
      tabSendButton.classList.toggle('is-active', isSend);
      tabSendButton.setAttribute('aria-selected', String(isSend));
    }
    if (tabInboxButton) {
      tabInboxButton.classList.toggle('is-active', !isSend);
      tabInboxButton.setAttribute('aria-selected', String(!isSend));
    }
    if (panelSend) panelSend.hidden = !isSend;
    if (panelInbox) panelInbox.hidden = isSend;
  }

  function updateInboxTabLabel() {
    if (!tabInboxButton) return;
    tabInboxButton.textContent =
      inboxItems.length > 0 ? `Inbox (${inboxItems.length})` : 'Inbox';
  }

  function setInboxFeedback(text, isError = false) {
    if (!inboxStatusEl) return;
    if (inboxStatusTimer !== null) {
      clearTimeout(inboxStatusTimer);
      inboxStatusTimer = null;
    }
    if (!text) {
      inboxStatusEl.hidden = true;
      inboxStatusEl.textContent = '';
      inboxStatusEl.classList.remove('is-error');
      return;
    }
    inboxStatusEl.hidden = false;
    inboxStatusEl.textContent = text;
    inboxStatusEl.classList.toggle('is-error', isError);
    inboxStatusTimer = setTimeout(() => {
      inboxStatusEl.hidden = true;
      inboxStatusEl.textContent = '';
      inboxStatusTimer = null;
    }, 2200);
  }

  function setUploadProgress(percent) {
    if (!uploadProgress || !uploadProgressBar) return;
    if (percent === null || percent === undefined) {
      uploadProgress.hidden = true;
      uploadProgress.setAttribute('aria-valuenow', '0');
      uploadProgressBar.style.width = '0%';
      return;
    }
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    uploadProgress.hidden = false;
    uploadProgress.setAttribute('aria-valuenow', String(clamped));
    uploadProgressBar.style.width = `${clamped}%`;
  }

  function setQuickSendFeedback(kind, text) {
    if (!quickSendStatus || !quickSendStatusText) return;
    if (!text) {
      quickSendStatus.hidden = true;
      quickSendStatus.className = 'quick-send-status';
      quickSendStatusText.textContent = '';
      return;
    }
    quickSendStatus.hidden = false;
    quickSendStatus.className = `quick-send-status is-${kind}`;
    quickSendStatusText.textContent = text;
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
      sendNoteButton.disabled = sending;
    }
    if (chooseFilesButton) {
      chooseFilesButton.disabled = sending;
    }
  }

  function markCopyButtonCopied(button) {
    if (!button) return;
    const prevText = button.dataset.originalLabel || button.textContent;
    button.dataset.originalLabel = prevText;
    button.textContent = '✓ Copied';
    button.classList.add('is-copied');
    if (button._copiedTimer) {
      clearTimeout(button._copiedTimer);
    }
    button._copiedTimer = setTimeout(() => {
      button.textContent = prevText;
      button.classList.remove('is-copied');
      button._copiedTimer = null;
    }, 1500);
  }

  async function handleCopyItem(item, button) {
    try {
      if (item.kind === 'image') {
        let copied = false;
        try {
          const response = await fetch(item.imageUrl);
          if (!response.ok) throw new Error('Image fetch failed');
          const blob = await response.blob();
          const pngBlob = await convertBlobToPng(blob);
          if (
            navigator.clipboard &&
            typeof navigator.clipboard.write === 'function' &&
            typeof ClipboardItem !== 'undefined'
          ) {
            await navigator.clipboard.write([
              new ClipboardItem({ 'image/png': pngBlob }),
            ]);
            copied = true;
          }
        } catch {
          // Fall back to host OS clipboard copy endpoint below.
        }

        if (!copied) {
          const copyRes = await fetch(
            `${API_BASE}/api/clipboard/image/${encodeURIComponent(item.imageId || item.id)}/copy-host`,
            { method: 'POST' },
          );
          if (!copyRes.ok) {
            throw new Error('Could not copy image to clipboard.');
          }
        }
        markCopyButtonCopied(button);
        setInboxFeedback('Image copied to clipboard');
        return;
      }

      await navigator.clipboard.writeText(item.text);
      markCopyButtonCopied(button);
      setInboxFeedback('Copied to clipboard');
    } catch (error) {
      setInboxFeedback(
        error instanceof Error ? error.message : 'Could not copy item.',
        true,
      );
    }
  }

  function renderInbox() {
    updateInboxTabLabel();
    if (!inboxListEl) return;
    inboxListEl.textContent = '';

    if (!running && inboxItems.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'inbox-empty';
      empty.textContent = 'Turn on AirBridge to receive incoming clips.';
      inboxListEl.appendChild(empty);
      return;
    }

    if (inboxItems.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'inbox-empty';
      empty.textContent =
        'No recent clips yet. Copy text, links, or images on a connected device to see them here.';
      inboxListEl.appendChild(empty);
      return;
    }

    const now = Date.now();
    for (const item of inboxItems) {
      const row = document.createElement('div');
      row.className = `inbox-item is-${item.kind === 'image' ? 'image' : item.kind === 'url' ? 'url' : 'note'}`;

      const metaText = `${item.from} · ${formatRelativeTime(item.timestamp, now)}`;

      if (item.kind === 'image') {
        const left = document.createElement('div');
        left.className = 'inbox-item-image-row';

        const thumb = document.createElement('img');
        thumb.className = 'inbox-thumb';
        thumb.src = item.imageUrl;
        thumb.alt = item.filename;
        thumb.loading = 'lazy';

        const textWrap = document.createElement('div');
        textWrap.className = 'inbox-item-main';

        const meta = document.createElement('div');
        meta.className = 'inbox-meta';
        meta.textContent = metaText;

        const caption = document.createElement('p');
        caption.className = 'inbox-image-caption';
        caption.textContent =
          item.size > 0
            ? `${item.filename} · ${formatFileSize(item.size)}`
            : item.filename;
        caption.title = caption.textContent;

        textWrap.append(meta, caption);
        left.append(thumb, textWrap);

        const actions = document.createElement('div');
        actions.className = 'inbox-actions';

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'inbox-btn';
        copyBtn.textContent = 'Copy';
        copyBtn.addEventListener('click', () => {
          void handleCopyItem(item, copyBtn);
        });

        const saveLink = document.createElement('a');
        saveLink.className = 'inbox-btn';
        saveLink.href = item.downloadUrl;
        saveLink.download = item.filename;
        saveLink.target = '_blank';
        saveLink.rel = 'noopener noreferrer';
        saveLink.textContent = 'Save';

        actions.append(copyBtn, saveLink);
        row.append(left, actions);
      } else {
        const main = document.createElement('div');
        main.className = 'inbox-item-main';

        const meta = document.createElement('div');
        meta.className = 'inbox-meta';
        meta.append(
          createSvgIcon(item.kind === 'url' ? 'link' : 'note'),
          document.createTextNode(metaText),
        );

        main.appendChild(meta);

        const actions = document.createElement('div');
        actions.className = 'inbox-actions';

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'inbox-btn';
        copyBtn.textContent = 'Copy';
        copyBtn.addEventListener('click', () => {
          void handleCopyItem(item, copyBtn);
        });
        actions.appendChild(copyBtn);

        if (item.kind === 'url') {
          const urlPreview = document.createElement('a');
          urlPreview.className = 'inbox-url-preview';
          urlPreview.href = item.url;
          urlPreview.target = '_blank';
          urlPreview.rel = 'noopener noreferrer';
          urlPreview.textContent = item.url;
          urlPreview.title = item.url;
          main.appendChild(urlPreview);

          const openLink = document.createElement('a');
          openLink.className = 'inbox-btn is-primary';
          openLink.href = item.url;
          openLink.target = '_blank';
          openLink.rel = 'noopener noreferrer';
          openLink.textContent = 'Open';
          actions.appendChild(openLink);
        } else {
          const textPreview = document.createElement('p');
          textPreview.className = 'inbox-text-preview';
          textPreview.textContent = item.text;
          textPreview.title = item.text;
          main.appendChild(textPreview);
        }

        row.append(main, actions);
      }

      inboxListEl.appendChild(row);
    }
  }

  function disconnectInboxWs() {
    if (inboxReconnectTimer !== null) {
      clearTimeout(inboxReconnectTimer);
      inboxReconnectTimer = null;
    }
    if (inboxWs) {
      const socket = inboxWs;
      inboxWs = null;
      try {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        socket.close();
      } catch {}
    }
  }

  function connectInboxWs() {
    if (destroyed || !running || typeof WebSocket === 'undefined') return;
    if (
      inboxWs &&
      (inboxWs.readyState === WebSocket.OPEN ||
        inboxWs.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    try {
      const ws = new WebSocket(WS_URL);
      inboxWs = ws;

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'clipboard_sync' && msg.payload) {
            const normalized = normalizeClipboardItem(msg.payload);
            if (normalized) {
              inboxItems = mergeClipboardItems(inboxItems, normalized);
              renderInbox();
            }
          } else if (msg.type === 'clipboard_delete' && msg.id) {
            inboxItems = inboxItems.filter((item) => item.id !== msg.id);
            renderInbox();
          } else if (msg.type === 'clipboard_cleared') {
            inboxItems = [];
            renderInbox();
          }
        } catch {
          // Ignore malformed WS frames.
        }
      };

      ws.onclose = () => {
        if (inboxWs === ws) {
          inboxWs = null;
        }
        if (!destroyed && running && inboxReconnectTimer === null) {
          inboxReconnectTimer = setTimeout(() => {
            inboxReconnectTimer = null;
            connectInboxWs();
          }, 2500);
        }
      };

      ws.onerror = () => {
        // onclose handles cleanup/reconnect.
      };
    } catch {
      // Ignore WebSocket construction errors.
    }
  }

  async function refreshInbox() {
    try {
      const items = await fetchClipboardItems();
      inboxItems = mergeClipboardItems([], items);
      renderInbox();
    } catch {
      renderInbox();
    }
  }

  function setRunning(value) {
    running = value;
    statusTitle.textContent = value ? 'AirBridge is on' : 'AirBridge is off';
    if (!value) {
      lastConnectedCount = null;
      setStatusDetail('Files are not being shared right now', false);
      disconnectInboxWs();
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
      connectInboxWs();
    } else {
      renderInbox();
    }
  }

  async function sendNativeMessage(action) {
    let response;
    try {
      response = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
        action,
      });
    } catch {
      throw new Error(
        `Host setup required. Run node native-host/install.cjs ${chrome.runtime.id} from the AirBridge folder.`,
      );
    }
    if (!response || response.ok !== true) {
      throw new Error(
        response?.error || 'AirBridge could not complete that action.',
      );
    }
    return response;
  }

  function setExtensionEnabled(value) {
    try {
      localStorage.setItem(DISABLED_KEY, value ? 'true' : 'false');
    } catch {}
  }

  async function refreshLiveInfo() {
    try {
      const info = await fetchServerInfo();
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

  async function loadActiveTab() {
    if (!currentTabUrlEl) return;
    try {
      const [tab] = await chrome.tabs.query({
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
        await Promise.all([refreshLiveInfo(), refreshInbox()]);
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
        await refreshInbox();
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
      renderInbox();
    }
  }

  async function ensureServerForAction() {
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

    try {
      const result = await postClipboardWithAutoStart(text, {
        onStartingServer: () => {
          setQuickSendFeedback('pending', 'Starting AirBridge...');
        },
        ensureServer: ensureServerForAction,
      });

      if (result.startedServer || !running || lastConnectedCount === null) {
        setRunning(true);
        await refreshLiveInfo();
      }
      if (result.data && result.data.item) {
        const normalized = normalizeClipboardItem(result.data.item);
        if (normalized) {
          inboxItems = mergeClipboardItems(inboxItems, normalized);
          renderInbox();
        }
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

  async function handleImagePaste(file) {
    if (sending || !file) return;
    sending = true;
    updateQuickSendControls();
    setQuickSendFeedback('pending', 'Sending image...');

    try {
      const buffer = await file.arrayBuffer();
      const result = await postClipboardImageWithAutoStart(
        new Uint8Array(buffer),
        {
          contentType: file.type || 'image/png',
          filename: file.name || 'pasted-image.png',
          from: DEFAULT_SENDER_NAME,
          onStartingServer: () => {
            setQuickSendFeedback('pending', 'Starting AirBridge...');
          },
          ensureServer: ensureServerForAction,
        },
      );

      if (result.startedServer || !running || lastConnectedCount === null) {
        setRunning(true);
        await refreshLiveInfo();
      }
      if (result.data && result.data.item) {
        const normalized = normalizeClipboardItem(result.data.item);
        if (normalized) {
          inboxItems = mergeClipboardItems(inboxItems, normalized);
          renderInbox();
        }
      }
      setQuickSendFeedback(
        'success',
        formatSentConfirmation(lastConnectedCount),
      );
    } catch (error) {
      setQuickSendFeedback(
        'error',
        error instanceof Error ? error.message : 'Could not send image.',
      );
    } finally {
      sending = false;
      updateQuickSendControls();
    }
  }

  async function handleFileUpload(files) {
    const fileList = Array.from(files || []).filter(Boolean);
    if (sending || fileList.length === 0) return;

    setActiveTab('send');
    sending = true;
    updateQuickSendControls();
    const label =
      fileList.length === 1
        ? `Uploading ${fileList[0].name}...`
        : `Uploading ${fileList.length} files...`;
    setQuickSendFeedback('pending', label);
    setUploadProgress(5);

    try {
      const result = await uploadFilesWithAutoStart(fileList, {
        onStartingServer: () => {
          setQuickSendFeedback('pending', 'Starting AirBridge...');
        },
        onProgress: (percent) => {
          setUploadProgress(percent);
          setQuickSendFeedback(
            'pending',
            fileList.length === 1
              ? `Uploading ${fileList[0].name} (${percent}%)...`
              : `Uploading ${fileList.length} files (${percent}%)...`,
          );
        },
        ensureServer: ensureServerForAction,
      });

      if (result.startedServer || !running || lastConnectedCount === null) {
        setRunning(true);
        await refreshLiveInfo();
      }

      const uploadedCount = Array.isArray(result.data?.files)
        ? result.data.files.length
        : fileList.length;
      setQuickSendFeedback(
        'success',
        uploadedCount === 1
          ? `Uploaded ${fileList[0].name}`
          : `Uploaded ${uploadedCount} files`,
      );
    } catch (error) {
      setQuickSendFeedback(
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
        if (!sending) setUploadProgress(null);
      }, 900);
    }
  }

  function extractPastedImageFile(event) {
    const clipboardData = event.clipboardData;
    if (!clipboardData) return null;
    if (clipboardData.items) {
      for (const item of Array.from(clipboardData.items)) {
        if (
          item &&
          item.kind === 'file' &&
          typeof item.type === 'string' &&
          item.type.startsWith('image/')
        ) {
          const file = item.getAsFile();
          if (file) return file;
        }
      }
    }
    if (clipboardData.files) {
      for (const file of Array.from(clipboardData.files)) {
        if (
          file &&
          typeof file.type === 'string' &&
          file.type.startsWith('image/')
        ) {
          return file;
        }
      }
    }
    return null;
  }

  if (tabSendButton && tabInboxButton) {
    tabSendButton.addEventListener('click', () => setActiveTab('send'));
    tabInboxButton.addEventListener('click', () => {
      setActiveTab('inbox');
      if (running) {
        void refreshInbox();
      }
    });
    const handleTabKeydown = (event) => {
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        const nextTab = activeTab === 'send' ? 'inbox' : 'send';
        setActiveTab(nextTab);
        (nextTab === 'send' ? tabSendButton : tabInboxButton).focus();
        if (nextTab === 'inbox' && running) {
          void refreshInbox();
        }
      }
    };
    tabSendButton.addEventListener('keydown', handleTabKeydown);
    tabInboxButton.addEventListener('keydown', handleTabKeydown);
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
        await Promise.all([refreshLiveInfo(), refreshInbox()]);
        await chrome.tabs.create({ url: chrome.runtime.getURL('index.html') });
      }
    } catch (error) {
      message.textContent = error.message;
    } finally {
      busy = false;
      toggleButton.disabled = false;
    }
  });

  openButton.addEventListener('click', async () => {
    await chrome.tabs.create({ url: chrome.runtime.getURL('index.html') });
  });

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
    sendNoteButton.addEventListener('click', () => {
      void handleQuickSend(quickSendInput.value, { clearInput: true });
    });

    quickSendInput.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        void handleQuickSend(quickSendInput.value, { clearInput: true });
      }
    });

    quickSendInput.addEventListener('paste', (event) => {
      const imageFile = extractPastedImageFile(event);
      if (imageFile) {
        event.preventDefault();
        void handleImagePaste(imageFile);
      }
    });
  }

  if (chooseFilesButton && fileUploadInput) {
    chooseFilesButton.addEventListener('click', () => {
      fileUploadInput.click();
    });
    fileUploadInput.addEventListener('change', () => {
      if (fileUploadInput.files && fileUploadInput.files.length > 0) {
        void handleFileUpload(fileUploadInput.files);
      }
    });
  }

  if (inboxQuickUploadBtn && fileUploadInput) {
    inboxQuickUploadBtn.addEventListener('click', () => {
      fileUploadInput.click();
    });
  }

  if (fileDropzone) {
    fileDropzone.addEventListener('dragover', (event) => {
      event.preventDefault();
      fileDropzone.classList.add('is-dragover');
    });
    fileDropzone.addEventListener('dragleave', (event) => {
      if (!fileDropzone.contains(event.relatedTarget)) {
        fileDropzone.classList.remove('is-dragover');
      }
    });
    fileDropzone.addEventListener('drop', (event) => {
      event.preventDefault();
      fileDropzone.classList.remove('is-dragover');
      if (event.dataTransfer && event.dataTransfer.files.length > 0) {
        void handleFileUpload(event.dataTransfer.files);
      }
    });
    fileDropzone.addEventListener('paste', (event) => {
      const imageFile = extractPastedImageFile(event);
      if (imageFile) {
        event.preventDefault();
        void handleImagePaste(imageFile);
      }
    });
  }

  window.addEventListener('pagehide', () => {
    destroyed = true;
    disconnectInboxWs();
  });

  renderInbox();
  void loadActiveTab();
  void refreshStatus();
}

if (typeof document !== 'undefined') {
  initPopup();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    API_BASE,
    WS_URL,
    MAX_CLIPBOARD_BYTES,
    MAX_CLIPBOARD_IMAGE_BYTES,
    validateClipboardText,
    formatRoomAddress,
    formatPeerStatus,
    formatTabPreview,
    isShareableTabUrl,
    formatSentConfirmation,
    formatRelativeTime,
    formatFileSize,
    normalizeClipboardItem,
    mergeClipboardItems,
    fetchServerInfo,
    fetchClipboardItems,
    postClipboardPayload,
    postClipboardWithAutoStart,
    postClipboardImagePayload,
    postClipboardImageWithAutoStart,
    uploadFilesPayload,
    uploadFilesWithAutoStart,
  };
}
