const DISABLED_KEY = 'airbridge_server_enabled';
const API_BASE = 'http://localhost:5050';
const MAX_CLIPBOARD_BYTES = 256 * 1024;
const RUNTIME_MESSAGE_TIMEOUT_MS = 15000;
const RUNTIME_WAKE_RETRY_DELAY_MS = 100;

const MESSAGE_TYPES = {
  NATIVE_ACTION: 'airbridge:native-action',
  POST_CLIPBOARD: 'airbridge:post-clipboard',
  SEND_CLIPBOARD: 'airbridge:send-clipboard',
};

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

function isTransientRuntimeWakeError(error) {
  const msg = error instanceof Error ? error.message : String(error || '');
  return /could not establish connection|receiving end does not exist/i.test(
    msg,
  );
}

function sendMessageWithTimeout(runtime, message, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer =
      typeof timeoutMs === 'number' && timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            const err = new Error(
              'AirBridge background service timed out. Please try again.',
            );
            err.errorCode = 'RUNTIME_TIMEOUT';
            reject(err);
          }, timeoutMs)
        : null;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
      fn(value);
    };

    try {
      Promise.resolve(runtime.sendMessage(message)).then(
        (response) => finish(resolve, response),
        (error) => finish(reject, error),
      );
    } catch (error) {
      finish(reject, error);
    }
  });
}

async function sendBackgroundMessage(message, options = {}) {
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  if (
    !chromeApi ||
    !chromeApi.runtime ||
    typeof chromeApi.runtime.sendMessage !== 'function'
  ) {
    const err = new Error(
      'AirBridge background service is unavailable. Please try again.',
    );
    err.errorCode = 'RUNTIME_UNAVAILABLE';
    throw err;
  }

  const timeoutMs =
    typeof options.timeoutMs === 'number'
      ? options.timeoutMs
      : RUNTIME_MESSAGE_TIMEOUT_MS;
  const retryDelayMs =
    typeof options.retryDelayMs === 'number'
      ? options.retryDelayMs
      : RUNTIME_WAKE_RETRY_DELAY_MS;

  let response;
  try {
    response = await sendMessageWithTimeout(
      chromeApi.runtime,
      message,
      timeoutMs,
    );
  } catch (error) {
    if (error && error.errorCode === 'RUNTIME_TIMEOUT') {
      throw error;
    }
    if (isTransientRuntimeWakeError(error)) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      try {
        response = await sendMessageWithTimeout(
          chromeApi.runtime,
          message,
          timeoutMs,
        );
      } catch (retryError) {
        if (retryError && retryError.errorCode === 'RUNTIME_TIMEOUT') {
          throw retryError;
        }
        const err = new Error(
          'AirBridge background service is unavailable. Please try again.',
        );
        err.errorCode = 'RUNTIME_UNAVAILABLE';
        throw err;
      }
    } else {
      const err = new Error(
        'AirBridge background service did not respond. Please try again.',
      );
      err.errorCode = 'CHANNEL_CLOSED';
      throw err;
    }
  }

  if (!response || typeof response !== 'object') {
    const err = new Error(
      'AirBridge background service did not respond. Please try again.',
    );
    err.errorCode = 'CHANNEL_CLOSED';
    throw err;
  }

  if (response.ok !== true) {
    const err = new Error(
      response.error || 'AirBridge could not complete that action.',
    );
    if (typeof response.status === 'number') {
      err.status = response.status;
    }
    if (typeof response.errorCode === 'string') {
      err.errorCode = response.errorCode;
    }
    throw err;
  }

  return response;
}

async function sendNativeMessage(action, options = {}) {
  const response = await sendBackgroundMessage(
    { type: MESSAGE_TYPES.NATIVE_ACTION, action },
    options,
  );
  return response.data;
}

async function postClipboardPayload(text, options = {}) {
  const response = await sendBackgroundMessage(
    { type: MESSAGE_TYPES.POST_CLIPBOARD, text },
    options,
  );
  return response.data;
}

async function postClipboardWithAutoStart(text, options = {}) {
  const validation = validateClipboardText(text);
  if (!validation.valid) {
    throw new Error(validation.error);
  }

  const hasCustomAutoStartHooks =
    typeof options.onStartingServer === 'function' ||
    typeof options.ensureServer === 'function';

  if (!hasCustomAutoStartHooks) {
    const response = await sendBackgroundMessage(
      { type: MESSAGE_TYPES.SEND_CLIPBOARD, text },
      options,
    );
    return {
      data: response.data,
      startedServer: Boolean(response.startedServer),
    };
  }

  try {
    const data = await postClipboardPayload(text, options);
    return { data, startedServer: false };
  } catch (error) {
    if (
      error &&
      (typeof error.status === 'number' ||
        (error.errorCode && error.errorCode !== 'NETWORK_ERROR'))
    ) {
      throw error;
    }
    if (typeof options.onStartingServer === 'function') {
      options.onStartingServer();
    }
    if (typeof options.ensureServer === 'function') {
      await options.ensureServer();
    } else {
      await sendNativeMessage('ensureServer', options);
    }
    const data = await postClipboardPayload(text, options);
    return { data, startedServer: true };
  }
}

function initPopup() {
  const toggleButton = document.getElementById('toggle');
  const openButton = document.getElementById('open-dashboard');
  const statusTitle = document.getElementById('status-title');
  const statusDetail = document.getElementById('status-detail');
  const statusDot = document.getElementById('status-dot');
  const switchState = document.getElementById('switch-state');
  const message = document.getElementById('message');
  const sendTabButton = document.getElementById('send-tab-btn');
  const currentTabUrlEl = document.getElementById('current-tab-url');
  const quickSendInput = document.getElementById('quick-send-input');
  const sendNoteButton = document.getElementById('send-note-btn');
  const quickSendStatus = document.getElementById('quick-send-status');
  const quickSendStatusText = document.getElementById('quick-send-status-text');

  if (!toggleButton || !openButton || !statusTitle || !statusDetail) {
    return;
  }

  let running = false;
  let busy = false;
  let sending = false;
  let activeTabUrl = '';
  let lastConnectedCount = null;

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
  }

  function setRunning(value) {
    running = value;
    statusTitle.textContent = value ? 'AirBridge is on' : 'AirBridge is off';
    if (!value) {
      lastConnectedCount = null;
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
        await refreshLiveInfo();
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
    }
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
        ensureServer: async () => {
          await sendNativeMessage('ensureServer');
          setExtensionEnabled(true);
          setRunning(true);
        },
      });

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
        await refreshLiveInfo();
        await chrome.tabs.create({ url: chrome.runtime.getURL('index.html') });
      }
    } catch (error) {
      switchState.textContent = running ? 'ON' : 'OFF';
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
  }

  void loadActiveTab();
  void refreshStatus();
}

if (typeof document !== 'undefined') {
  initPopup();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    API_BASE,
    MAX_CLIPBOARD_BYTES,
    MESSAGE_TYPES,
    validateClipboardText,
    formatRoomAddress,
    formatPeerStatus,
    formatTabPreview,
    isShareableTabUrl,
    formatSentConfirmation,
    fetchServerInfo,
    sendBackgroundMessage,
    sendNativeMessage,
    postClipboardPayload,
    postClipboardWithAutoStart,
  };
}
