'use strict';

const DEFAULT_POLL_INTERVAL_MS = 4000;

function normalizeIpEntry(entry) {
  return {
    interface: typeof entry?.interface === 'string' ? entry.interface : '',
    address: typeof entry?.address === 'string' ? entry.address : '',
    isWifi: Boolean(entry?.isWifi),
    isEthernet: Boolean(entry?.isEthernet),
    isHotspot: Boolean(entry?.isHotspot),
    isVirtual: Boolean(entry?.isVirtual),
    isVpn: Boolean(entry?.isVpn),
    ignored: Boolean(entry?.ignored),
  };
}

function compareNormalizedEntries(a, b) {
  if (a.address !== b.address) return a.address < b.address ? -1 : 1;
  if (a.interface !== b.interface) return a.interface < b.interface ? -1 : 1;
  if (a.ignored !== b.ignored) return a.ignored ? 1 : -1;
  if (a.isWifi !== b.isWifi) return a.isWifi ? 1 : -1;
  if (a.isEthernet !== b.isEthernet) return a.isEthernet ? 1 : -1;
  if (a.isHotspot !== b.isHotspot) return a.isHotspot ? 1 : -1;
  if (a.isVirtual !== b.isVirtual) return a.isVirtual ? 1 : -1;
  if (a.isVpn !== b.isVpn) return a.isVpn ? 1 : -1;
  return 0;
}

function computeNetworkFingerprint(net) {
  const primaryIp =
    typeof net?.primaryIp === 'string' ? net.primaryIp.trim() : '';
  const rawAllIps = Array.isArray(net?.allIps) ? net.allIps : [];
  const normalizedEntries = rawAllIps
    .filter((entry) => entry && typeof entry === 'object')
    .map(normalizeIpEntry)
    .sort(compareNormalizedEntries);

  return JSON.stringify({
    primaryIp,
    allIps: normalizedEntries,
  });
}

function createNetworkMonitor(options = {}) {
  const {
    getNetworkIps = () => ({ primaryIp: '', allIps: [] }),
    getHttpPort = () => 5050,
    getHttpsPort = () => null,
    intervalMs = DEFAULT_POLL_INTERVAL_MS,
    onChange = null,
  } = options;

  let pollTimer = null;
  let running = false;
  let lastSnapshot = null;

  function resolveSnapshot() {
    let net;
    try {
      net = getNetworkIps();
    } catch {
      return null;
    }

    const primaryIp =
      typeof net?.primaryIp === 'string' ? net.primaryIp.trim() : '';
    const allIps = Array.isArray(net?.allIps) ? net.allIps : [];
    const httpPort =
      Number(typeof getHttpPort === 'function' ? getHttpPort() : 5050) || 5050;
    const rawHttps = typeof getHttpsPort === 'function' ? getHttpsPort() : null;
    const httpsPort =
      Number.isInteger(Number(rawHttps)) && Number(rawHttps) > 0
        ? Number(rawHttps)
        : null;

    const url = primaryIp ? `http://${primaryIp}:${httpPort}` : '';
    const httpsUrl =
      primaryIp && httpsPort ? `https://${primaryIp}:${httpsPort}` : undefined;

    return {
      primaryIp,
      allIps,
      allIgnored: Boolean(net?.allIgnored),
      httpPort,
      httpsPort,
      url,
      httpsUrl,
      fingerprint: computeNetworkFingerprint({ primaryIp, allIps }),
    };
  }

  function checkNow() {
    const next = resolveSnapshot();
    if (!next) return false;

    if (lastSnapshot === null) {
      lastSnapshot = next;
      return false;
    }

    if (next.fingerprint === lastSnapshot.fingerprint) {
      return false;
    }

    const previous = lastSnapshot;
    lastSnapshot = next;

    if (typeof onChange === 'function') {
      try {
        onChange(next, previous);
      } catch {}
    }

    return true;
  }

  function start() {
    if (running) return false;
    running = true;

    const baseline = resolveSnapshot();
    if (baseline) {
      lastSnapshot = baseline;
    }

    if (intervalMs > 0) {
      pollTimer = setInterval(() => {
        checkNow();
      }, intervalMs);
      pollTimer.unref?.();
    }

    return true;
  }

  function stop() {
    running = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  return {
    start,
    stop,
    checkNow,
    isRunning: () => running,
    getLastSnapshot: () => lastSnapshot,
  };
}

module.exports = {
  DEFAULT_POLL_INTERVAL_MS,
  computeNetworkFingerprint,
  createNetworkMonitor,
};
