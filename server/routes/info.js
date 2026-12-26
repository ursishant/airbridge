const express = require('express');
const os = require('os');
const { execFile, spawn } = require('child_process');
const { rateLimit } = require('express-rate-limit');
const {
  isHostRequest,
  isHostAddress,
  isAllowedBrowserOrigin,
  isAuthorizedRequest,
  createRequireOfficeAuth,
  getClientDeviceId,
  extractVerifiedSession,
  extractVerifiedDeviceToken,
  generateDeviceId,
  issueDeviceToken,
  setDeviceIdentityCookie,
  isCurrentSession,
  BOOT_HOST_SECRET,
  getHostAddresses,
  getPublicUrlInfo,
} = require('../middleware/auth');
const { getLocalCertInfo, getTlsStatus } = require('../security');
const { getLocalHostname } = require('../lib/mdnsResponder');
const {
  discoverAirBridgeHosts,
  isPrivateLanIpv4,
  normalizeDnsName,
  parseLanProbeTarget,
  probeLanAirBridgeHost,
} = require('../lib/mdnsDiscovery');

function normalizeTlsStatus(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    status: typeof src.status === 'string' ? src.status : 'uninitialized',
    generator: typeof src.generator === 'string' ? src.generator : null,
    fallbackReason:
      typeof src.fallbackReason === 'string' ? src.fallbackReason : null,
    errorCode: typeof src.errorCode === 'string' ? src.errorCode : null,
    errorMessage:
      typeof src.errorMessage === 'string' ? src.errorMessage : null,
  };
}

function normalizePort(value, fallback = null) {
  const num = Number(value);
  return Number.isInteger(num) && num > 0 && num <= 65535 ? num : fallback;
}

function buildFirewallCommands(httpPort, httpsPort) {
  const safeHttp = normalizePort(httpPort, 5050);
  const safeHttps = normalizePort(httpsPort, null);

  const macos = [
    {
      label: 'Allow Node.js through macOS Application Firewall',
      command:
        'sudo /usr/libexec/ApplicationFirewall/socketfilterfw --add "$(which node)" && sudo /usr/libexec/ApplicationFirewall/socketfilterfw --unblockapp "$(which node)"',
    },
    {
      label: `Verify AirBridge is listening on port ${safeHttp}`,
      command: safeHttps
        ? `lsof -nP -iTCP:${safeHttp},${safeHttps} -sTCP:LISTEN`
        : `lsof -nP -iTCP:${safeHttp} -sTCP:LISTEN`,
    },
    {
      label: 'Verify mDNS (.local discovery) on UDP port 5353',
      command: 'lsof -nP -iUDP:5353',
    },
  ];

  const windows = [
    {
      label: `Allow inbound HTTP port ${safeHttp} (PowerShell Admin)`,
      command: `New-NetFirewallRule -DisplayName "AirBridge HTTP (${safeHttp})" -Direction Inbound -Protocol TCP -LocalPort ${safeHttp} -Action Allow`,
    },
  ];
  if (safeHttps) {
    windows.push({
      label: `Allow inbound HTTPS port ${safeHttps} (PowerShell Admin)`,
      command: `New-NetFirewallRule -DisplayName "AirBridge HTTPS (${safeHttps})" -Direction Inbound -Protocol TCP -LocalPort ${safeHttps} -Action Allow`,
    });
  }
  windows.push({
    label:
      'Allow inbound mDNS (.local discovery) UDP port 5353 (PowerShell Admin)',
    command:
      'New-NetFirewallRule -DisplayName "AirBridge mDNS (5353)" -Direction Inbound -Protocol UDP -LocalPort 5353 -Action Allow',
  });

  const linux = [
    {
      label: safeHttps
        ? `Allow ports ${safeHttp}, ${safeHttps}, and mDNS (5353/udp) with UFW`
        : `Allow port ${safeHttp} and mDNS (5353/udp) with UFW`,
      command: safeHttps
        ? `sudo ufw allow ${safeHttp}/tcp comment "AirBridge HTTP" && sudo ufw allow ${safeHttps}/tcp comment "AirBridge HTTPS" && sudo ufw allow 5353/udp comment "AirBridge mDNS"`
        : `sudo ufw allow ${safeHttp}/tcp comment "AirBridge HTTP" && sudo ufw allow 5353/udp comment "AirBridge mDNS"`,
    },
    {
      label: safeHttps
        ? `Allow ports ${safeHttp}, ${safeHttps}, and mDNS (5353/udp) with firewalld`
        : `Allow port ${safeHttp} and mDNS (5353/udp) with firewalld`,
      command: safeHttps
        ? `sudo firewall-cmd --add-port=${safeHttp}/tcp --add-port=${safeHttps}/tcp --add-port=5353/udp --permanent && sudo firewall-cmd --reload`
        : `sudo firewall-cmd --add-port=${safeHttp}/tcp --add-port=5353/udp --permanent && sudo firewall-cmd --reload`,
    },
  ];

  return { macos, windows, linux };
}

const DEFAULT_ROOM_SETTINGS = {
  roomName: 'AirBridge Room',
  maxParticipants: 0,
  allowUploads: true,
  allowChat: true,
  allowClipboard: true,
  collisionPolicy: 'auto_suffix',
  requireReceiveReview: false,
};

function getOsDisplayForPlatform({ isWindows, isLinux }) {
  if (isWindows) {
    return 'Windows ' + (os.release().startsWith('10.0.2') ? '11' : '10');
  }
  if (isLinux) {
    return 'Linux ' + os.release();
  }
  return 'macOS ' + os.release();
}

function createServerInfoBuilder(options) {
  const {
    getNetworkIps,
    PORT,
    getHttpPort,
    getHttpsPort,
    getCertInfo,
    getTlsStatus: getTlsStatusOpt,
    getMdnsInfo,
    getSanitizedHostname,
    isWindows,
    isMac,
    isLinux,
    getSanitizedDownloadsDir,
    getUniqueDevices,
    getPublicUrlInfo: getPublicUrlInfoOpt,
  } = options;

  return function buildServerInfo({
    req,
    state,
    isHost = false,
    isAuthed = false,
    assignedDeviceId = null,
    deviceTokenToReturn = null,
    isPendingApproval = false,
    diskSpace = null,
    connectedCount = null,
  }) {
    const net = getNetworkIps();
    const safeState = state && typeof state === 'object' ? state : {};
    const isSecEnabled = Boolean(safeState.officeSecurity?.enabled);

    let pendingRequests = safeState.pendingApprovalRequests || [];
    if (Array.isArray(pendingRequests)) {
      const hostIps = getHostAddresses();
      pendingRequests = pendingRequests.filter(
        (r) => !hostIps.has(r.ip?.toLowerCase()) && !isHostAddress(r.ip),
      );
      safeState.pendingApprovalRequests = pendingRequests;
    }

    const configuredHttpPort =
      typeof getHttpPort === 'function' ? getHttpPort() : PORT;
    const httpsPort =
      typeof getHttpsPort === 'function' ? getHttpsPort() : null;
    const isEncrypted = Boolean(req?.socket && req.socket.encrypted);
    const localPort =
      req?.socket && req.socket.localPort ? req.socket.localPort : null;
    const activeHttpPort =
      !isEncrypted && localPort ? localPort : configuredHttpPort;
    const activeHttpsPort = isEncrypted && localPort ? localPort : httpsPort;
    const certInfo = activeHttpsPort
      ? typeof getCertInfo === 'function'
        ? getCertInfo()
        : getLocalCertInfo()
      : null;
    const tlsStatus = normalizeTlsStatus(
      typeof getTlsStatusOpt === 'function'
        ? getTlsStatusOpt()
        : getTlsStatus(),
    );
    const isAllowedOrigin = isAllowedBrowserOrigin(req, {
      httpPort: activeHttpPort,
      httpsPort: activeHttpsPort,
    });

    const hasDiskSpace = Boolean(
      diskSpace &&
      Number.isFinite(diskSpace.freeDiskBytes) &&
      Number.isFinite(diskSpace.availableUploadBytes),
    );

    const mdnsInfo = typeof getMdnsInfo === 'function' ? getMdnsInfo() : null;
    const localHostname =
      mdnsInfo &&
      typeof mdnsInfo.localHostname === 'string' &&
      mdnsInfo.localHostname
        ? mdnsInfo.localHostname
        : getLocalHostname();
    const mdnsActive = Boolean(mdnsInfo && mdnsInfo.active);
    const mdnsUrl = `http://${localHostname}:${activeHttpPort}`;
    const mdnsHttpsUrl = activeHttpsPort
      ? `https://${localHostname}:${activeHttpsPort}`
      : undefined;

    const publicUrlInfo =
      typeof getPublicUrlInfoOpt === 'function'
        ? getPublicUrlInfoOpt()
        : getPublicUrlInfo();
    let url = `http://${net.primaryIp}:${activeHttpPort}`;
    let httpsUrl = activeHttpsPort
      ? `https://${net.primaryIp}:${activeHttpsPort}`
      : undefined;
    if (publicUrlInfo) {
      url = publicUrlInfo.origin;
      if (publicUrlInfo.protocol === 'https:') {
        httpsUrl = publicUrlInfo.origin;
      } else if (activeHttpsPort) {
        httpsUrl =
          Number(activeHttpsPort) === 443
            ? `https://${publicUrlInfo.hostname}`
            : `https://${publicUrlInfo.hostname}:${activeHttpsPort}`;
      } else {
        httpsUrl = undefined;
      }
    }

    return {
      primaryIp: net.primaryIp,
      allIps: net.allIps,
      port: activeHttpPort,
      httpsPort: activeHttpsPort,
      tlsFingerprint: certInfo?.fingerprint256 || undefined,
      tls: tlsStatus,
      url,
      httpsUrl,
      localHostname,
      mdnsUrl,
      mdnsHttpsUrl,
      mdnsActive,
      hostname: getSanitizedHostname(),
      platform: process.platform,
      os: getOsDisplayForPlatform({ isWindows, isLinux }),
      isWindows,
      isMac,
      isLinux,
      isHost,
      deviceId: assignedDeviceId,
      deviceToken:
        isAllowedOrigin && deviceTokenToReturn
          ? deviceTokenToReturn
          : undefined,
      hostToken: isHost && isAllowedOrigin ? BOOT_HOST_SECRET : undefined,
      downloadsDir: getSanitizedDownloadsDir(),
      ...(hasDiskSpace
        ? {
            freeDiskBytes: diskSpace.freeDiskBytes,
            availableUploadBytes: diskSpace.availableUploadBytes,
          }
        : {}),
      connectedCount: Number.isInteger(connectedCount)
        ? connectedCount
        : getUniqueDevices().length,
      roomSettings: safeState.roomSettings || { ...DEFAULT_ROOM_SETTINGS },
      officeSecurity: {
        enabled: isSecEnabled,
        requiresAuth: isSecEnabled && !isAuthed,
        requireApproval:
          isSecEnabled && Boolean(safeState.officeSecurity?.requireApproval),
        isPendingApproval: Boolean(isPendingApproval),
        pin:
          isAuthed && isSecEnabled ? safeState.officeSecurity?.pin : undefined,
      },
      approvedDevices:
        isHost && isSecEnabled ? safeState.approvedDevices || [] : undefined,
      pendingApprovalRequests:
        isHost && isSecEnabled ? pendingRequests : undefined,
    };
  };
}

function createInfoRouter(options) {
  const router = express.Router();
  const {
    getNetworkIps,
    PORT,
    getHttpPort,
    getHttpsPort,
    getCertInfo,
    getTlsStatus: getTlsStatusOpt,
    getMdnsInfo,
    getSanitizedHostname,
    isWindows,
    isMac,
    isLinux,
    getUniqueDevices,
    getWsClientCount,
    maxWsClients,
    stateStore,
    getHostBattery,
    getUpdateStatus,
    checkForUpdates,
    updateCheckCooldownMs = 60000,
    now = () => Date.now(),
    getDiskSpaceInfo,
    execFileImpl = execFile,
    serverLifecycle,
    spawnImpl = spawn,
    execPath = process.execPath,
    relaunchArgs = process.argv.slice(2),
    discoverHostsImpl = discoverAirBridgeHosts,
    probeLanHostImpl = probeLanAirBridgeHost,
    nearbyScanTimeoutMs = 1500,
    nearbyProbeTimeoutMs = 1500,
    nearbyScanCooldownMs = 3000,
    nearbyScanRateLimitMax = 20,
    nearbyProbeRateLimitMax = 30,
  } = options;

  let updateCheckInFlight = null;
  let lastUpdateCheckAt = 0;
  let updateRestartScheduled = false;
  let nearbyScanInFlight = null;
  let lastNearbyScanAt = 0;
  let lastNearbyScanResult = null;

  const nearbyScanLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: nearbyScanRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    message: {
      ok: false,
      code: 'NEARBY_SCAN_RATE_LIMITED',
      error:
        'Too many network scan requests. Please wait a moment and try again.',
    },
  });

  const nearbyProbeLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: nearbyProbeRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    message: {
      ok: false,
      code: 'NEARBY_PROBE_RATE_LIMITED',
      error:
        'Too many host connection checks. Please wait a moment and try again.',
    },
  });

  const requireOfficeAuth = createRequireOfficeAuth(() =>
    stateStore.getState(),
  );
  const buildServerInfo = createServerInfoBuilder(options);

  function getActiveServerPorts(req) {
    const configuredHttpPort =
      typeof getHttpPort === 'function' ? getHttpPort() : PORT;
    const httpsPort =
      typeof getHttpsPort === 'function' ? getHttpsPort() : null;
    const isEncrypted = Boolean(req?.socket && req.socket.encrypted);
    const localPort =
      req?.socket && req.socket.localPort ? req.socket.localPort : null;
    const activeHttpPort = normalizePort(
      !isEncrypted && localPort ? localPort : configuredHttpPort,
      5050,
    );
    const activeHttpsPort = normalizePort(
      isEncrypted && localPort ? localPort : httpsPort,
      null,
    );
    return { activeHttpPort, activeHttpsPort };
  }

  function isLocalSelfHost(host, req) {
    if (!host || typeof host !== 'object') return false;
    const net = getNetworkIps();
    const localIps = new Set();
    if (typeof net?.primaryIp === 'string' && net.primaryIp) {
      localIps.add(net.primaryIp.toLowerCase());
    }
    if (Array.isArray(net?.allIps)) {
      for (const entry of net.allIps) {
        if (typeof entry?.address === 'string' && entry.address) {
          localIps.add(entry.address.toLowerCase());
        }
      }
    }
    const mdnsInfo = typeof getMdnsInfo === 'function' ? getMdnsInfo() : null;
    const localHostname = normalizeDnsName(
      mdnsInfo &&
        typeof mdnsInfo.localHostname === 'string' &&
        mdnsInfo.localHostname
        ? mdnsInfo.localHostname
        : getLocalHostname(),
    ).toLowerCase();

    const { activeHttpPort, activeHttpsPort } = getActiveServerPorts(req);
    const hostIp = typeof host.ip === 'string' ? host.ip.toLowerCase() : null;
    const hostName =
      typeof host.hostname === 'string'
        ? normalizeDnsName(host.hostname).toLowerCase()
        : null;

    const matchesAddress = Boolean(
      (hostIp && localIps.has(hostIp)) ||
      (hostName && localHostname && hostName === localHostname),
    );
    if (!matchesAddress) return false;

    const hostHttpPort = normalizePort(host.httpPort, 5050);
    const hostHttpsPort = normalizePort(host.httpsPort, null);
    return Boolean(
      hostHttpPort === activeHttpPort ||
      (activeHttpsPort && hostHttpsPort === activeHttpsPort),
    );
  }

  function formatNearbyHost(host) {
    const ip = typeof host.ip === 'string' && host.ip ? host.ip : null;
    const hostname =
      typeof host.hostname === 'string' && host.hostname
        ? normalizeDnsName(host.hostname)
        : null;
    const httpPort = normalizePort(host.httpPort, 5050);
    const httpsPort = normalizePort(host.httpsPort, null);
    const hostForUrl = ip || hostname;
    const url =
      typeof host.baseUrl === 'string' && host.baseUrl
        ? host.baseUrl
        : hostForUrl
          ? `http://${hostForUrl}:${httpPort}`
          : null;
    const mdnsUrl = hostname ? `http://${hostname}:${httpPort}` : null;
    const httpsUrl =
      typeof host.httpsUrl === 'string' && host.httpsUrl
        ? host.httpsUrl
        : httpsPort && hostForUrl
          ? `https://${hostForUrl}:${httpsPort}`
          : null;
    const fallbackName = hostname || ip || 'AirBridge';
    const roomName =
      typeof host.roomName === 'string' && host.roomName.trim()
        ? host.roomName.trim()
        : typeof host.displayName === 'string' && host.displayName.trim()
          ? host.displayName.trim()
          : fallbackName;
    const displayName =
      typeof host.displayName === 'string' && host.displayName.trim()
        ? host.displayName.trim()
        : roomName;

    return {
      displayName,
      roomName,
      hostname,
      ip,
      httpPort,
      httpsPort,
      url,
      mdnsUrl,
      httpsUrl,
      platform: typeof host.platform === 'string' ? host.platform : null,
      os: typeof host.os === 'string' ? host.os : null,
      reachable: Boolean(host.reachable),
    };
  }

  function getOsDisplay() {
    return getOsDisplayForPlatform({ isWindows, isLinux });
  }

  router.get('/info', async (req, res) => {
    const isHost = isHostRequest(req);
    const state = stateStore.getState();
    const isSecEnabled = Boolean(state.officeSecurity?.enabled);
    const isAuthed = !isSecEnabled || isHost || isAuthorizedRequest(req, state);
    const devId = getClientDeviceId(req);
    const session = extractVerifiedSession(req);
    const verifiedDevice = extractVerifiedDeviceToken(req);

    // Ensure every connecting peer receives a server-assigned, signed device identity cookie
    let assignedDeviceId = verifiedDevice?.deviceId || devId || null;
    let deviceTokenToReturn = null;
    if (!verifiedDevice) {
      assignedDeviceId = assignedDeviceId || generateDeviceId();
      const mintedToken = issueDeviceToken(assignedDeviceId);
      setDeviceIdentityCookie(res, mintedToken);
      deviceTokenToReturn = mintedToken;
    } else {
      deviceTokenToReturn = issueDeviceToken(verifiedDevice.deviceId);
    }

    const isPendingApproval = Boolean(
      isSecEnabled &&
      state.officeSecurity?.requireApproval &&
      !isHost &&
      !isAuthed &&
      isCurrentSession(session) &&
      (state.pendingApprovalRequests || []).some(
        (r) => r.id === devId && r.sessionId === session.sessionId,
      ),
    );

    let diskSpace = null;
    if (isAuthed && typeof getDiskSpaceInfo === 'function') {
      try {
        diskSpace = await getDiskSpaceInfo();
      } catch {
        diskSpace = null;
      }
    }

    res.json(
      buildServerInfo({
        req,
        state,
        isHost,
        isAuthed,
        assignedDeviceId,
        deviceTokenToReturn,
        isPendingApproval,
        diskSpace,
      }),
    );
  });

  router.get('/diagnostics', requireOfficeAuth, (req, res) => {
    const net = getNetworkIps();
    const state = stateStore.getState();
    const isSimulatedPeer = Boolean(
      req.headers && req.headers['x-airbridge-simulated-peer'],
    );
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const isSecEnabled = Boolean(state.officeSecurity?.enabled);

    const configuredHttpPort =
      typeof getHttpPort === 'function' ? getHttpPort() : PORT;
    const httpsPort =
      typeof getHttpsPort === 'function' ? getHttpsPort() : null;
    const isEncrypted = Boolean(req.socket && req.socket.encrypted);
    const localPort =
      req.socket && req.socket.localPort ? req.socket.localPort : null;
    const activeHttpPort = normalizePort(
      !isEncrypted && localPort ? localPort : configuredHttpPort,
      5050,
    );
    const activeHttpsPort = normalizePort(
      isEncrypted && localPort ? localPort : httpsPort,
      null,
    );
    const certInfo = activeHttpsPort
      ? typeof getCertInfo === 'function'
        ? getCertInfo()
        : getLocalCertInfo()
      : null;
    const tlsStatus = normalizeTlsStatus(
      typeof getTlsStatusOpt === 'function'
        ? getTlsStatusOpt()
        : getTlsStatus(),
    );

    const uniqueDevices = getUniqueDevices();
    const wsClientCount =
      typeof getWsClientCount === 'function'
        ? Number(getWsClientCount()) || 0
        : uniqueDevices.length;

    const hostOs = isWindows ? 'windows' : isMac ? 'macos' : 'linux';
    const interfaces = Array.isArray(net.allIps)
      ? net.allIps.map((entry) => ({
          interface: entry.interface,
          address: entry.address,
          isWifi: Boolean(entry.isWifi),
          isEthernet: Boolean(entry.isEthernet),
          isHotspot: Boolean(entry.isHotspot),
          isVirtual: Boolean(entry.isVirtual),
          isVpn: Boolean(entry.isVpn),
          ignored: Boolean(entry.ignored),
          isPrimary: entry.address === net.primaryIp,
        }))
      : [];

    res.json({
      ok: true,
      timestamp: Date.now(),
      hostname: getSanitizedHostname(),
      platform: process.platform,
      os: getOsDisplay(),
      isHost,
      ports: {
        http: activeHttpPort,
        https: activeHttpsPort,
      },
      tls: {
        enabled: Boolean(activeHttpsPort),
        ...tlsStatus,
        fingerprint256: certInfo?.fingerprint256 || null,
        validTo: certInfo?.validTo || null,
      },
      primaryIp: net.primaryIp,
      interfaces,
      websocket: {
        activeClients: wsClientCount,
        uniqueDevices: uniqueDevices.length,
        maxClients: Number(maxWsClients) || 100,
      },
      officeSecurity: {
        enabled: isSecEnabled,
        requireApproval: Boolean(
          isSecEnabled && state.officeSecurity?.requireApproval,
        ),
      },
      roomSettings: {
        maxParticipants: Number(state.roomSettings?.maxParticipants) || 0,
      },
      firewall: {
        hostOs,
        commands: buildFirewallCommands(activeHttpPort, activeHttpsPort),
      },
    });
  });

  router.post('/diagnostics/open-firewall', (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can open firewall settings' });
    }

    if (isMac) {
      return execFileImpl(
        'open',
        ['x-apple.systempreferences:com.apple.preference.security?Firewall'],
        (err) => {
          if (err) {
            return res.status(500).json({
              ok: false,
              supported: true,
              platform: 'macos',
              error: 'Failed to open macOS Firewall settings',
            });
          }
          return res.json({ ok: true, supported: true, platform: 'macos' });
        },
      );
    }

    if (isWindows) {
      return execFileImpl('mmc.exe', ['wf.msc'], (err) => {
        if (err) {
          return res.status(500).json({
            ok: false,
            supported: true,
            platform: 'windows',
            error: 'Failed to open Windows Defender Firewall',
          });
        }
        return res.json({ ok: true, supported: true, platform: 'windows' });
      });
    }

    return res.json({
      ok: true,
      supported: false,
      platform: isLinux ? 'linux' : process.platform,
    });
  });

  router.get('/battery', async (req, res) => {
    const battery = await getHostBattery();
    res.json({ battery });
  });

  router.get('/update/status', (_req, res) => {
    const status =
      typeof getUpdateStatus === 'function'
        ? getUpdateStatus()
        : { status: 'disabled', enabled: false };
    res.json(status);
  });

  router.post('/update/check', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can check for updates' });
    }

    if (typeof checkForUpdates !== 'function') {
      const fallback =
        typeof getUpdateStatus === 'function'
          ? getUpdateStatus()
          : { status: 'disabled', enabled: false };
      return res.json(fallback);
    }

    if (updateCheckInFlight) {
      try {
        const status = await updateCheckInFlight;
        return res.json(status);
      } catch {
        return res.status(500).json({ error: 'Failed to check for updates' });
      }
    }

    const currentTime = Number(now()) || Date.now();
    const cooldownMs = Math.max(0, Number(updateCheckCooldownMs) || 0);
    if (
      cooldownMs > 0 &&
      lastUpdateCheckAt > 0 &&
      currentTime - lastUpdateCheckAt < cooldownMs
    ) {
      const cached =
        typeof getUpdateStatus === 'function'
          ? getUpdateStatus()
          : { status: 'idle', enabled: false };
      const cooldownRemainingMs = Math.max(
        0,
        cooldownMs - (currentTime - lastUpdateCheckAt),
      );
      return res.json({ ...cached, cooldownRemainingMs });
    }

    const activeCheck = Promise.resolve()
      .then(() => checkForUpdates())
      .then((status) => {
        if (status && status.status !== 'error') {
          lastUpdateCheckAt = Number(now()) || Date.now();
        }
        return status;
      })
      .finally(() => {
        if (updateCheckInFlight === activeCheck) {
          updateCheckInFlight = null;
        }
      });
    updateCheckInFlight = activeCheck;

    try {
      const status = await activeCheck;
      return res.json(status);
    } catch {
      return res.status(500).json({ error: 'Failed to check for updates' });
    }
  });

  router.post('/update/apply-restart', (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({
        error: 'Only the host machine can restart AirBridge to apply updates',
      });
    }

    if (!serverLifecycle || typeof serverLifecycle.stop !== 'function') {
      return res
        .status(503)
        .json({ error: 'Server lifecycle manager is unavailable' });
    }

    if (
      updateRestartScheduled ||
      (typeof serverLifecycle.isRebinding === 'function' &&
        serverLifecycle.isRebinding()) ||
      (typeof serverLifecycle.isStopping === 'function' &&
        serverLifecycle.isStopping())
    ) {
      return res.status(409).json({
        error: 'Server is already restarting or stopping',
      });
    }

    const currentStatus =
      typeof getUpdateStatus === 'function'
        ? getUpdateStatus()
        : { status: 'disabled', enabled: false, isStandalone: false };

    if (!currentStatus || currentStatus.isStandalone !== true) {
      return res.status(400).json({
        error:
          'In-app update restart is only available for standalone AirBridge builds',
      });
    }

    if (currentStatus.status !== 'ready') {
      return res.status(409).json({
        error: 'No downloaded update is ready to apply',
      });
    }

    updateRestartScheduled = true;
    const safeArgs = Array.isArray(relaunchArgs)
      ? relaunchArgs.filter(
          (arg) =>
            typeof arg === 'string' &&
            arg !== '--airbridge-internal-auto-update-worker',
        )
      : [];

    let triggered = false;
    const triggerRestart = () => {
      if (triggered) return;
      triggered = true;
      const timer = setTimeout(() => {
        Promise.resolve(serverLifecycle.stop())
          .then((stopResult) => {
            if (stopResult && stopResult.ok === false) {
              updateRestartScheduled = false;
              return;
            }
            const child = spawnImpl(execPath, safeArgs, {
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
              env: {
                ...process.env,
                AUTO_OPEN: 'false',
                AIRBRIDGE_NO_AUTO_OPEN: '1',
              },
            });
            child?.unref?.();
          })
          .catch(() => {
            updateRestartScheduled = false;
          });
      }, 25);
      timer.unref?.();
    };

    res.once('finish', triggerRestart);
    res.once('close', triggerRestart);

    return res.json({
      success: true,
      restarting: true,
    });
  });

  router.post(
    '/nearby-hosts/scan',
    requireOfficeAuth,
    nearbyScanLimiter,
    async (req, res) => {
      if (nearbyScanInFlight) {
        try {
          const result = await nearbyScanInFlight;
          return res.json(result);
        } catch {
          return res
            .status(500)
            .json({ ok: false, error: 'Failed to scan for nearby hosts' });
        }
      }

      const currentTime = Number(now()) || Date.now();
      const cooldownMs = Math.max(0, Number(nearbyScanCooldownMs) || 0);
      if (
        cooldownMs > 0 &&
        lastNearbyScanResult &&
        lastNearbyScanAt > 0 &&
        currentTime - lastNearbyScanAt < cooldownMs
      ) {
        const cooldownRemainingMs = Math.max(
          0,
          cooldownMs - (currentTime - lastNearbyScanAt),
        );
        return res.json({
          ...lastNearbyScanResult,
          cached: true,
          cooldownRemainingMs,
        });
      }

      const startedAt = Number(now()) || Date.now();
      const activeScan = Promise.resolve()
        .then(() =>
          discoverHostsImpl({
            timeoutMs: nearbyScanTimeoutMs,
            probe: true,
            probeImpl: probeLanHostImpl,
            probeTimeoutMs: nearbyProbeTimeoutMs,
          }),
        )
        .then((raw) => {
          const rawHosts = Array.isArray(raw?.hosts) ? raw.hosts : [];
          const filteredHosts = rawHosts
            .filter((host) => !isLocalSelfHost(host, req))
            .map(formatNearbyHost)
            .filter((host) => Boolean(host.url));

          const finishedAt = Number(now()) || Date.now();
          const payload = {
            ok: true,
            hosts: filteredHosts,
            scannedAt: finishedAt,
            durationMs: Math.max(0, finishedAt - startedAt),
            cached: false,
            cooldownRemainingMs: 0,
            warning:
              filteredHosts.length === 0 && typeof raw?.warning === 'string'
                ? raw.warning
                : null,
            errorCode:
              filteredHosts.length === 0 && typeof raw?.errorCode === 'string'
                ? raw.errorCode
                : null,
          };
          lastNearbyScanAt = finishedAt;
          lastNearbyScanResult = payload;
          return payload;
        })
        .finally(() => {
          if (nearbyScanInFlight === activeScan) {
            nearbyScanInFlight = null;
          }
        });

      nearbyScanInFlight = activeScan;

      try {
        const result = await activeScan;
        return res.json(result);
      } catch {
        return res
          .status(500)
          .json({ ok: false, error: 'Failed to scan for nearby hosts' });
      }
    },
  );

  router.post(
    '/nearby-hosts/probe',
    requireOfficeAuth,
    nearbyProbeLimiter,
    async (req, res) => {
      const parsed = parseLanProbeTarget(req.body);
      if (!parsed.ok) {
        return res.status(400).json({
          ok: false,
          code: parsed.code,
          error: parsed.error,
        });
      }

      try {
        const probe = await probeLanHostImpl(
          parsed.baseUrl,
          nearbyProbeTimeoutMs,
        );
        if (probe && probe.status === 'ready' && probe.info) {
          const info = probe.info;
          const verifiedIp = parsed.isPrivateIp
            ? parsed.host
            : isPrivateLanIpv4(info.primaryIp)
              ? info.primaryIp
              : null;
          const verifiedHostname =
            typeof info.localHostname === 'string' && info.localHostname
              ? normalizeDnsName(info.localHostname)
              : parsed.isLocalHostname
                ? parsed.host
                : null;
          const httpPort = normalizePort(
            info.port,
            parsed.protocol === 'http:' ? parsed.port : 5050,
          );
          const httpsPort = normalizePort(
            info.httpsPort,
            parsed.protocol === 'https:' ? parsed.port : null,
          );
          const host = formatNearbyHost({
            displayName: info.hostname || parsed.host,
            roomName:
              info.roomSettings?.roomName || info.hostname || parsed.host,
            hostname: verifiedHostname,
            ip: verifiedIp,
            httpPort,
            httpsPort,
            baseUrl: parsed.baseUrl,
            httpsUrl:
              typeof info.httpsUrl === 'string' && info.httpsUrl
                ? info.httpsUrl
                : null,
            platform: info.platform,
            os: info.os,
            reachable: true,
          });
          return res.json({ ok: true, host });
        }

        const status = probe?.status || 'unreachable';
        if (status === 'blocked') {
          return res.status(400).json({
            ok: false,
            status,
            code: 'INVALID_LAN_ADDRESS',
            error:
              'Target hostname resolved outside the private LAN and was blocked.',
          });
        }
        if (status === 'timeout') {
          return res.status(504).json({
            ok: false,
            status,
            code: 'PROBE_TIMEOUT',
            error: `Timed out connecting to ${parsed.host}:${parsed.port}.`,
          });
        }
        if (status === 'occupied') {
          return res.status(422).json({
            ok: false,
            status,
            code: 'NOT_AIRBRIDGE',
            error: `${parsed.host}:${parsed.port} responded, but it is not running AirBridge.`,
          });
        }
        if (status === 'dns_error') {
          return res.status(502).json({
            ok: false,
            status,
            code: 'DNS_ERROR',
            error: `Could not resolve ${parsed.host} on the local network.`,
          });
        }
        if (status === 'tls_error') {
          return res.status(502).json({
            ok: false,
            status,
            code: 'TLS_ERROR',
            error: `TLS certificate check failed for ${parsed.host}:${parsed.port}. Try the HTTP port instead.`,
          });
        }
        return res.status(502).json({
          ok: false,
          status,
          code: 'HOST_UNREACHABLE',
          error: `Could not reach AirBridge at ${parsed.host}:${parsed.port}.`,
        });
      } catch {
        return res.status(502).json({
          ok: false,
          status: 'unreachable',
          code: 'HOST_UNREACHABLE',
          error: `Could not reach AirBridge at ${parsed.host}:${parsed.port}.`,
        });
      }
    },
  );

  return router;
}

module.exports = { createInfoRouter, createServerInfoBuilder };
