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

const CONNECTION_STATES = {
  CHECKING: 'checking',
  READY: 'ready',
  EXTERNAL_SERVER: 'external_server',
  SETUP_REQUIRED: 'setup_required',
};

const COMPOSER_PLACEHOLDER_READY = 'Type a link or note to share...';
const COMPOSER_PLACEHOLDER_DISABLED = 'Available once AirBridge is connected';

const POPUP_VALIDATION_MESSAGES = {
  emptyMessage: 'Enter a link or note to send.',
  tooLongMessage: 'Text exceeds the 256 KiB limit.',
};

function formatSetupCommand(extensionId) {
  const id = typeof extensionId === 'string' ? extensionId.trim() : '';
  return id
    ? `bash extension/install-host-macos.command ${id}`
    : 'bash extension/install-host-macos.command';
}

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

function initPopup(options = {}) {
  const doc =
    options.doc || (typeof document !== 'undefined' ? document : null);
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  const fetchImpl =
    options.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  const clipboardImpl =
    options.clipboard ||
    (typeof navigator !== 'undefined' && navigator.clipboard
      ? navigator.clipboard
      : null);
  const apiBase = options.apiBase || API_BASE;

  if (!doc) return;

  const statusCard = doc.getElementById('status-card');
  const toggleButton = doc.getElementById('toggle');
  const openButton = doc.getElementById('open-dashboard');
  const statusTitle = doc.getElementById('status-title');
  const statusDetail = doc.getElementById('status-detail');
  const statusDot = doc.getElementById('status-dot');
  const switchRow = doc.getElementById('switch-row');
  const switchState = doc.getElementById('switch-state');
  const switchNote = doc.getElementById('switch-note');
  const message = doc.getElementById('message');
  const quickSendCard = doc.getElementById('quick-send-card');
  const sendTabButton = doc.getElementById('send-tab-btn');
  const currentTabUrlEl = doc.getElementById('current-tab-url');
  const quickSendInput = doc.getElementById('quick-send-input');
  const sendNoteButton = doc.getElementById('send-note-btn');
  const quickSendStatus = doc.getElementById('quick-send-status');
  const quickSendStatusText = doc.getElementById('quick-send-status-text');
  const setupActions = doc.getElementById('setup-actions');
  const retryButton = doc.getElementById('retry-connection-btn');
  const detailsToggle = doc.getElementById('technical-details-toggle');
  const detailsPanel = doc.getElementById('technical-details-panel');
  const extensionIdValue = doc.getElementById('extension-id-value');
  const setupCommandValue = doc.getElementById('setup-command-value');
  const copySetupCmdButton = doc.getElementById('copy-setup-cmd-btn');

  if (!toggleButton || !openButton || !statusTitle || !statusDetail) {
    return;
  }

  let connectionState = CONNECTION_STATES.CHECKING;
  let serverRunning = false;
  let busy = false;
  let retrying = false;
  let sending = false;
  let activeTabUrl = '';
  let lastConnectedCount = null;
  let copyResetTimer = null;

  let feedbackAnnouncementFrame = 0;

  function canQuickSend() {
    return (
      connectionState === CONNECTION_STATES.READY ||
      connectionState === CONNECTION_STATES.EXTERNAL_SERVER
    );
  }

  function isConnectionOrSetupError(errorText) {
    const kind = clipboardClient.classifyAirBridgeError(errorText);
    return (
      kind === 'native_host_missing' ||
      kind === 'native_host_transport' ||
      kind === 'server_offline' ||
      errorText === clipboardClient.PLAIN_LANGUAGE_ERRORS.SETUP_REQUIRED_SEND ||
      errorText ===
        clipboardClient.PLAIN_LANGUAGE_ERRORS.SETUP_REQUIRED_CONTROL ||
      errorText ===
        clipboardClient.PLAIN_LANGUAGE_ERRORS.TRANSPORT_FAILURE_CONTROL ||
      errorText === clipboardClient.PLAIN_LANGUAGE_ERRORS.SERVER_OFFLINE_CONTROL
    );
  }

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

  function setStatusDetail(text, isMono = false) {
    statusDetail.textContent = text;
    statusDetail.classList.toggle('is-mono', Boolean(isMono));
    statusDetail.title = text;
  }

  function setTechnicalDetailsExpanded(expanded) {
    if (detailsToggle) {
      detailsToggle.setAttribute('aria-expanded', String(Boolean(expanded)));
    }
    if (detailsPanel) {
      detailsPanel.hidden = !expanded;
    }
  }

  function updateTechnicalDetailsContent() {
    const extensionId =
      chromeApi && chromeApi.runtime && typeof chromeApi.runtime.id === 'string'
        ? chromeApi.runtime.id.trim()
        : '';
    if (extensionIdValue) {
      extensionIdValue.textContent = extensionId || 'Unavailable';
    }
    if (setupCommandValue) {
      setupCommandValue.textContent = formatSetupCommand(extensionId);
    }
  }

  function updateQuickSendControls() {
    const quickSendEnabled = canQuickSend();
    const isDimmed = connectionState === CONNECTION_STATES.SETUP_REQUIRED;

    if (quickSendCard) {
      quickSendCard.classList.toggle('is-disabled', isDimmed);
    }
    if (quickSendInput) {
      quickSendInput.disabled = !quickSendEnabled || sending;
      quickSendInput.placeholder = quickSendEnabled
        ? COMPOSER_PLACEHOLDER_READY
        : COMPOSER_PLACEHOLDER_DISABLED;
    }
    if (sendTabButton) {
      sendTabButton.disabled = !quickSendEnabled || sending || !activeTabUrl;
    }
    if (sendNoteButton) {
      const hasNoteText = Boolean(
        quickSendInput && quickSendInput.value.trim().length > 0,
      );
      sendNoteButton.disabled = !quickSendEnabled || sending || !hasNoteText;
    }
  }

  function applyState() {
    const isSetupRequired =
      connectionState === CONNECTION_STATES.SETUP_REQUIRED;
    const isExternalServer =
      connectionState === CONNECTION_STATES.EXTERNAL_SERVER;
    const isReady = connectionState === CONNECTION_STATES.READY;
    const isChecking = connectionState === CONNECTION_STATES.CHECKING;

    if (statusCard) {
      statusCard.classList.toggle('is-setup-required', isSetupRequired);
    }
    if (setupActions) {
      setupActions.hidden = !isSetupRequired;
    }
    if (retryButton) {
      retryButton.disabled = retrying;
      retryButton.textContent = retrying ? 'Checking...' : 'Retry connection';
    }
    if (switchRow) {
      switchRow.classList.toggle('is-disabled', isSetupRequired);
    }

    if (isChecking) {
      statusTitle.textContent = 'Checking server';
      setStatusDetail('Connecting to this computer', false);
      statusDot.className = 'dot';
      switchState.textContent = 'CHECKING';
      switchState.classList.remove('is-on');
      switchState.classList.remove('is-badge');
      if (switchNote) {
        switchNote.textContent = '';
        switchNote.hidden = true;
      }
      toggleButton.setAttribute('aria-checked', 'false');
      toggleButton.classList.remove('is-on');
      toggleButton.classList.toggle('is-busy', true);
      toggleButton.disabled = true;
      openButton.hidden = true;
    } else if (isReady) {
      statusTitle.textContent = serverRunning
        ? 'AirBridge is on'
        : 'AirBridge is off';
      if (!serverRunning) {
        lastConnectedCount = null;
        setStatusDetail('Files are not being shared right now', false);
      } else if (lastConnectedCount === null) {
        setStatusDetail('Available to devices on your local network', false);
      }
      statusDot.className = `dot ${serverRunning ? 'online' : 'offline'}`;
      switchState.textContent = serverRunning ? 'ON' : 'OFF';
      switchState.classList.toggle('is-on', serverRunning);
      switchState.classList.remove('is-badge');
      if (switchNote) {
        switchNote.textContent = '';
        switchNote.hidden = true;
      }
      toggleButton.setAttribute('aria-checked', String(serverRunning));
      toggleButton.classList.toggle('is-on', serverRunning);
      toggleButton.classList.toggle('is-busy', busy);
      toggleButton.disabled = busy;
      openButton.hidden = !serverRunning;
    } else if (isExternalServer) {
      statusTitle.textContent = 'Connected to AirBridge app';
      if (lastConnectedCount === null) {
        setStatusDetail('Connected to local AirBridge desktop app', false);
      }
      statusDot.className = 'dot online';
      switchState.textContent = 'APP-MANAGED';
      switchState.classList.remove('is-on');
      switchState.classList.toggle('is-badge', true);
      if (switchNote) {
        switchNote.textContent =
          'Start and stop controls require one-time helper setup.';
        switchNote.hidden = false;
      }
      toggleButton.setAttribute('aria-checked', 'true');
      toggleButton.classList.toggle('is-on', true);
      toggleButton.classList.remove('is-busy');
      toggleButton.disabled = true;
      openButton.hidden = false;
    } else if (isSetupRequired) {
      statusTitle.textContent = 'Setup needed';
      setStatusDetail(
        clipboardClient.PLAIN_LANGUAGE_ERRORS.SETUP_REQUIRED_CONTROL,
        false,
      );
      statusDot.className = 'dot offline';
      switchState.textContent = 'SETUP NEEDED';
      switchState.classList.remove('is-on');
      switchState.classList.toggle('is-badge', true);
      if (switchNote) {
        switchNote.textContent = '';
        switchNote.hidden = true;
      }
      toggleButton.setAttribute('aria-checked', 'false');
      toggleButton.classList.remove('is-on');
      toggleButton.classList.remove('is-busy');
      toggleButton.disabled = true;
      openButton.hidden = true;
      updateTechnicalDetailsContent();
    }

    updateQuickSendControls();
  }

  function sendNativeMessage(action, context = 'control') {
    const unavailableMessage = clipboardClient.translateAirBridgeError(
      new Error('Native host unavailable.'),
      { context },
    );
    return clipboardClient.sendNativeHostMessage(action, {
      chromeApi,
      unavailableMessage,
      formatTransportError: (error) =>
        clipboardClient.translateAirBridgeError(error, { context }),
      fallbackErrorMessage: clipboardClient.PLAIN_LANGUAGE_ERRORS.FALLBACK,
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
      if (connectionState === CONNECTION_STATES.READY && serverRunning) {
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
        const translated = clipboardClient.translateAirBridgeError(
          entry.message.trim(),
          {
            context: 'send',
            fallbackMessage: 'Failed to send to AirBridge.',
          },
        );
        const shouldSuppressBanner =
          connectionState === CONNECTION_STATES.EXTERNAL_SERVER ||
          connectionState === CONNECTION_STATES.SETUP_REQUIRED ||
          (connectionState === CONNECTION_STATES.READY &&
            (serverRunning || isConnectionOrSetupError(translated)));
        const isStatusEmpty =
          !quickSendStatusText ||
          quickSendStatusText.textContent.trim().length === 0;
        if (
          !shouldSuppressBanner &&
          !sending &&
          quickSendStatus &&
          isStatusEmpty
        ) {
          setQuickSendFeedback('error', translated);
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
      const status = await sendNativeMessage('getStatus', 'control');
      connectionState = CONNECTION_STATES.READY;
      serverRunning = Boolean(status.running);
      message.textContent = '';
      setTechnicalDetailsExpanded(false);
      applyState();
      if (serverRunning) {
        await refreshLiveInfo();
        if (
          quickSendStatusText &&
          isConnectionOrSetupError(quickSendStatusText.textContent.trim())
        ) {
          setQuickSendFeedback('', '');
        }
        await clearContextMenuError(chromeApi);
      }
    } catch {
      // Fallback: if the server was started outside the native host, still show live peer info.
      const info = await refreshLiveInfo();
      if (info) {
        connectionState = CONNECTION_STATES.EXTERNAL_SERVER;
        serverRunning = true;
        message.textContent = '';
        setTechnicalDetailsExpanded(false);
        const formatted = formatPeerStatus(info);
        lastConnectedCount = formatted.connectedCount;
        applyState();
        setStatusDetail(formatted.text, formatted.isMono);
        if (
          quickSendStatusText &&
          isConnectionOrSetupError(quickSendStatusText.textContent.trim())
        ) {
          setQuickSendFeedback('', '');
        }
        await clearContextMenuError(chromeApi);
        return;
      }
      connectionState = CONNECTION_STATES.SETUP_REQUIRED;
      serverRunning = false;
      lastConnectedCount = null;
      message.textContent = '';
      setQuickSendFeedback('', '');
      applyState();
    }
  }

  async function handleRetryConnection() {
    if (retrying || busy) return;
    retrying = true;
    message.textContent = '';
    applyState();
    try {
      await refreshStatus();
    } finally {
      retrying = false;
      applyState();
    }
  }

  async function handleQuickSend(text, { clearInput = false } = {}) {
    if (sending || !canQuickSend()) return;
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
        ensureServer: async () => {
          await sendNativeMessage('ensureServer', 'send');
          setExtensionEnabled(true);
          connectionState = CONNECTION_STATES.READY;
          serverRunning = true;
          applyState();
        },
      });

      if (
        result.startedServer ||
        !serverRunning ||
        lastConnectedCount === null
      ) {
        if (connectionState === CONNECTION_STATES.READY) {
          serverRunning = true;
          applyState();
        }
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
      const translated = clipboardClient.translateAirBridgeError(error, {
        context: 'send',
        fallbackMessage: 'Could not send to AirBridge.',
      });
      setQuickSendFeedback('error', translated);
    } finally {
      sending = false;
      updateQuickSendControls();
    }
  }

  toggleButton.addEventListener('click', async () => {
    if (busy || connectionState !== CONNECTION_STATES.READY) return;
    busy = true;
    toggleButton.disabled = true;
    toggleButton.classList.toggle('is-busy', true);
    switchState.textContent = serverRunning ? 'TURNING OFF' : 'STARTING';
    message.textContent = '';

    try {
      if (serverRunning) {
        await sendNativeMessage('stopServer', 'control');
        setExtensionEnabled(false);
        serverRunning = false;
        applyState();
      } else {
        await sendNativeMessage('ensureServer', 'control');
        setExtensionEnabled(true);
        serverRunning = true;
        applyState();
        await refreshLiveInfo();
        await clearContextMenuError(chromeApi);
        await openOrFocusDashboard(chromeApi);
      }
    } catch (error) {
      message.textContent = clipboardClient.translateAirBridgeError(error, {
        context: 'control',
      });
      applyState();
    } finally {
      busy = false;
      applyState();
    }
  });

  if (retryButton) {
    retryButton.addEventListener('click', () => {
      void handleRetryConnection();
    });
  }

  if (detailsToggle && detailsPanel) {
    detailsToggle.addEventListener('click', () => {
      const expanded = detailsToggle.getAttribute('aria-expanded') === 'true';
      setTechnicalDetailsExpanded(!expanded);
    });
  }

  if (copySetupCmdButton && setupCommandValue) {
    copySetupCmdButton.addEventListener('click', async () => {
      const commandText = setupCommandValue.textContent.trim();
      if (!commandText) return;
      try {
        if (clipboardImpl && typeof clipboardImpl.writeText === 'function') {
          await clipboardImpl.writeText(commandText);
        }
        copySetupCmdButton.textContent = 'Copied';
        if (copyResetTimer !== null) {
          clearTimeout(copyResetTimer);
        }
        copyResetTimer = setTimeout(() => {
          copyResetTimer = null;
          copySetupCmdButton.textContent = 'Copy';
        }, 1800);
      } catch {
        copySetupCmdButton.textContent = 'Copy failed';
      }
    });
  }

  openButton.addEventListener('click', async () => {
    await openOrFocusDashboard(chromeApi);
  });

  if (sendTabButton) {
    sendTabButton.addEventListener('click', () => {
      if (!canQuickSend()) return;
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
      if (!canQuickSend()) return;
      void handleQuickSend(quickSendInput.value, { clearInput: true });
    });

    quickSendInput.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        if (!canQuickSend() || quickSendInput.value.trim().length === 0) {
          return;
        }
        void handleQuickSend(quickSendInput.value, { clearInput: true });
      }
    });
  }

  setTechnicalDetailsExpanded(false);
  applyState();
  void loadActiveTab();
  void (async () => {
    await refreshStatus();
    await loadPersistedContextMenuError();
  })();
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
    CONNECTION_STATES,
    formatSetupCommand,
    validateClipboardText,
    formatRoomAddress,
    formatPeerStatus,
    formatTabPreview,
    isShareableTabUrl,
    formatSentConfirmation,
    fetchServerInfo,
    postClipboardPayload,
    postClipboardWithAutoStart,
    openOrFocusDashboard,
    clearContextMenuError,
    initPopup,
  };
}
