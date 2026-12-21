const DISABLED_KEY = 'airbridge_server_enabled';
const LAST_SHARE_STORAGE_KEY = 'airbridge_last_share';
const LAST_SHARE_DB_NAME = 'airbridge_extension';
const LAST_SHARE_STORE_NAME = 'kv';
const LAST_SHARE_DB_KEY = 'last_share';

const toggleButton = document.getElementById('toggle');
const openButton = document.getElementById('open-dashboard');
const statusTitle = document.getElementById('status-title');
const statusDetail = document.getElementById('status-detail');
const statusDot = document.getElementById('status-dot');
const switchState = document.getElementById('switch-state');
const lastShared = document.getElementById('last-shared');
const message = document.getElementById('message');

let running = false;
let busy = false;

function formatRelativeTime(timestamp, now = Date.now()) {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
    return '';
  }
  const diffSeconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (diffSeconds < 2) {
    return 'just now';
  }
  if (diffSeconds < 60) {
    return `${diffSeconds}s ago`;
  }
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) {
    return `${diffMinutes}m ago`;
  }
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) {
    return `${diffHours}h ago`;
  }
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays}d ago`;
}

function formatLastShareSummary(record, now = Date.now()) {
  if (!record || typeof record !== 'object') {
    return '';
  }

  if (record.status === 'error') {
    const detail = typeof record.message === 'string' && record.message.trim()
      ? record.message.trim()
      : 'Could not send to AirBridge.';
    return `Last share failed: ${detail}`;
  }

  const baseMessage = typeof record.message === 'string' && record.message.trim()
    ? record.message.trim()
    : `${typeof record.label === 'string' && record.label.trim() ? record.label.trim() : 'Item'} sent`;
  const relative = formatRelativeTime(record.timestamp, now);
  return relative ? `Last shared: ${baseMessage} ${relative}` : `Last shared: ${baseMessage}`;
}

function cacheLastShareLocally(record) {
  try {
    if (record) {
      localStorage.setItem(LAST_SHARE_STORAGE_KEY, JSON.stringify(record));
    }
  } catch {}
}

function readCachedLastShare() {
  try {
    const raw = localStorage.getItem(LAST_SHARE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readLastShareFromDb() {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(LAST_SHARE_DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(LAST_SHARE_STORE_NAME)) {
          db.createObjectStore(LAST_SHARE_STORE_NAME);
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        try {
          const tx = db.transaction(LAST_SHARE_STORE_NAME, 'readonly');
          const getReq = tx.objectStore(LAST_SHARE_STORE_NAME).get(LAST_SHARE_DB_KEY);
          getReq.onsuccess = () => {
            const result = getReq.result || null;
            db.close();
            resolve(result);
          };
          getReq.onerror = () => {
            db.close();
            resolve(null);
          };
        } catch {
          try {
            db.close();
          } catch {}
          resolve(null);
        }
      };
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function renderLastShare(record, now = Date.now()) {
  if (!lastShared) return;
  const text = formatLastShareSummary(record, now);
  if (!text) {
    lastShared.textContent = '';
    lastShared.hidden = true;
    lastShared.classList.remove('is-error');
    return;
  }
  lastShared.textContent = text;
  lastShared.classList.toggle('is-error', record.status === 'error');
  lastShared.hidden = false;
}

async function refreshLastShare() {
  const cached = readCachedLastShare();
  if (cached) {
    renderLastShare(cached);
  }

  let latest = null;
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
    try {
      const stored = await chrome.storage.session.get(LAST_SHARE_DB_KEY);
      if (stored && stored[LAST_SHARE_DB_KEY]) {
        latest = stored[LAST_SHARE_DB_KEY];
      }
    } catch {}
  }

  if (!latest && typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'getLastShare' });
      if (response && response.record) {
        latest = response.record;
      }
    } catch {}
  }

  if (!latest) {
    latest = await readLastShareFromDb();
  }

  if (latest) {
    cacheLastShareLocally(latest);
    renderLastShare(latest);
  }
}

function setRunning(value) {
  running = value;
  statusTitle.textContent = value ? 'AirBridge is on' : 'AirBridge is off';
  statusDetail.textContent = value ? 'Available to devices on your local network' : 'Files are not being shared right now';
  statusDot.className = `dot ${value ? 'online' : 'offline'}`;
  switchState.textContent = value ? 'ON' : 'OFF';
  switchState.classList.toggle('is-on', value);
  toggleButton.setAttribute('aria-checked', String(value));
  toggleButton.classList.toggle('is-on', value);
  toggleButton.disabled = busy;
  openButton.hidden = !value;
}

async function sendNativeMessage(action) {
  let response;
  try {
    response = await chrome.runtime.sendNativeMessage('com.airbridge.host', { action });
  } catch {
    throw new Error(`Host setup required. Run node native-host/install.cjs ${chrome.runtime.id} from the AirBridge folder.`);
  }
  if (!response || response.ok !== true) {
    throw new Error(response?.error || 'AirBridge could not complete that action.');
  }
  return response;
}

function setExtensionEnabled(value) {
  try { localStorage.setItem(DISABLED_KEY, value ? 'true' : 'false'); } catch {}
}

async function refreshStatus() {
  try {
    const status = await sendNativeMessage('getStatus');
    setRunning(Boolean(status.running));
  } catch (error) {
    statusTitle.textContent = 'AirBridge status unavailable';
    statusDetail.textContent = 'Check the one-time extension host setup';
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

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'lastShareUpdated' && msg.record) {
      cacheLastShareLocally(msg.record);
      renderLastShare(msg.record);
    }
  });
}

refreshStatus();
refreshLastShare();
