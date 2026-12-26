'use strict';

const { loadHostProfiles } = require('./hostProfiles');
const { discoverAirBridgeHosts } = require('./mdnsDiscovery');
const {
  isLoopbackHost,
  promptLine,
  probeAirBridge,
} = require('./serverControl');
const { fetchPeers } = require('./wsPeers');

const MAX_PICKER_DISCOVERY_MS = 1500;
const DEFAULT_PICKER_DISCOVERY_MS = 1200;
const DEFAULT_PICKER_PROBE_TIMEOUT_MS = 500;
const DEFAULT_PICKER_PEER_TIMEOUT_MS = 900;
const MAX_PICKER_PEER_HOSTS = 5;
const MAX_PROMPT_ATTEMPTS = 3;

const IPV4_REGEX =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function isIpv4Address(value) {
  return typeof value === 'string' && IPV4_REGEX.test(value.trim());
}

function parseIpv4Target(rawValue, defaultPort = 5050) {
  if (typeof rawValue !== 'string') return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;

  if (IPV4_REGEX.test(trimmed)) {
    const port = Number.isInteger(defaultPort) ? defaultPort : 5050;
    return {
      host: trimmed,
      port,
      baseUrl: `http://${trimmed}:${port}`,
      portExplicit: false,
    };
  }

  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx > 0) {
    const hostPart = trimmed.slice(0, colonIdx);
    const portPart = trimmed.slice(colonIdx + 1);
    if (IPV4_REGEX.test(hostPart) && /^\d+$/.test(portPart)) {
      const portNum = Number(portPart);
      if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
        return {
          host: hostPart,
          port: portNum,
          baseUrl: `http://${hostPart}:${portNum}`,
          portExplicit: true,
        };
      }
    }
  }

  return null;
}

function parseBaseUrlParts(rawUrl) {
  const urlObj = new URL(rawUrl);
  const port = urlObj.port
    ? Number(urlObj.port)
    : urlObj.protocol === 'https:'
      ? 443
      : 80;
  return {
    host: urlObj.hostname,
    port,
    baseUrl: urlObj.origin,
    protocol: urlObj.protocol,
  };
}

function hasExplicitHostFlags(parsed) {
  const cliFlags = (parsed && parsed.cliFlags) || {};
  const envConfig = (parsed && parsed.envConfig) || {};
  return Boolean(
    cliFlags.host ||
    cliFlags.url ||
    cliFlags.hostAlias ||
    envConfig.url ||
    envConfig.host ||
    envConfig.hostAlias,
  );
}

function shouldOpenSendPicker(
  parsed,
  { stdin, stderr, isStdinMode = false } = {},
) {
  if (!parsed) return false;
  if (!stdin || !stdin.isTTY || !stderr || !stderr.isTTY) return false;
  if (parsed.json) return false;
  if (parsed.interactive === false) return false;
  if (isStdinMode) return false;

  const cliFlags = parsed.cliFlags || {};
  const envConfig = parsed.envConfig || {};

  if (
    cliFlags.host ||
    cliFlags.url ||
    cliFlags.hostAlias ||
    (cliFlags.port !== null && cliFlags.port !== undefined)
  ) {
    return false;
  }

  if (envConfig.url || envConfig.host || envConfig.hostAlias) {
    return false;
  }

  if (Array.isArray(parsed.recipients) && parsed.recipients.length > 0) {
    return false;
  }

  return true;
}

function findSavedProfileByAlias(store, rawToken) {
  if (!store || !store.hosts || typeof rawToken !== 'string') return null;
  const trimmed = rawToken.trim();
  if (!trimmed) return null;

  if (Object.prototype.hasOwnProperty.call(store.hosts, trimmed)) {
    return store.hosts[trimmed];
  }

  const lower = trimmed.toLowerCase();
  for (const key of Object.keys(store.hosts)) {
    if (key.toLowerCase() === lower) {
      return store.hosts[key];
    }
  }
  return null;
}

function buildTargetFromProfile(profile, parsed) {
  const cliFlags = (parsed && parsed.cliFlags) || {};
  const envConfig = (parsed && parsed.envConfig) || {};
  const parts = parseBaseUrlParts(profile.baseUrl);
  const port = cliFlags.port ?? parts.port;
  const formattedHost =
    parts.host.includes(':') && !parts.host.startsWith('[')
      ? `[${parts.host}]`
      : parts.host;
  const baseUrl =
    cliFlags.port !== null && cliFlags.port !== undefined
      ? `${parts.protocol}//${formattedHost}:${port}`
      : parts.baseUrl;
  const pin =
    cliFlags.pin !== null && cliFlags.pin !== undefined
      ? cliFlags.pin
      : profile.pin || envConfig.pin || null;

  return {
    host: parts.host,
    port,
    baseUrl,
    url: baseUrl,
    portExplicit: true,
    pin,
    hostAlias: profile.alias,
    hostname: profile.hostname || null,
    targetSource: 'host-alias',
    disableAutoStart: true,
  };
}

function buildTargetFromIpv4(ipv4Target, parsed) {
  const cliFlags = (parsed && parsed.cliFlags) || {};
  const envConfig = (parsed && parsed.envConfig) || {};
  const pin =
    cliFlags.pin !== null && cliFlags.pin !== undefined
      ? cliFlags.pin
      : envConfig.pin || null;

  return {
    host: ipv4Target.host,
    port: ipv4Target.port,
    baseUrl: ipv4Target.baseUrl,
    url: ipv4Target.baseUrl,
    portExplicit: true,
    pin,
    hostAlias: null,
    hostname: null,
    targetSource: 'to-ip',
    disableAutoStart: !isLoopbackHost(ipv4Target.host),
  };
}

/**
 * Inspects --to/--target/--device values before connecting to a server.
 * When no explicit --host/--url/--host-alias is set, LAN IPv4 addresses and
 * saved host aliases resolve to the connection target directly.
 */
function resolveHostTargetsFromTo(
  recipients,
  { parsed, profileOptions = {} } = {},
) {
  if (!Array.isArray(recipients) || recipients.length === 0) {
    return { hostTarget: null, remainingRecipients: [] };
  }

  if (hasExplicitHostFlags(parsed)) {
    return { hostTarget: null, remainingRecipients: [...recipients] };
  }

  const cliFlags = (parsed && parsed.cliFlags) || {};
  const defaultPort = cliFlags.port ?? (parsed && parsed.port) ?? 5050;
  let store = null;
  try {
    store = loadHostProfiles(profileOptions);
  } catch {
    store = null;
  }

  let hostTarget = null;
  const remainingRecipients = [];

  for (const token of recipients) {
    const ipv4 = parseIpv4Target(token, defaultPort);
    if (ipv4) {
      const candidate = buildTargetFromIpv4(ipv4, parsed);
      if (hostTarget && hostTarget.baseUrl !== candidate.baseUrl) {
        throw new Error(
          `Cannot target multiple hosts in a single send (${hostTarget.baseUrl} and ${candidate.baseUrl}).`,
        );
      }
      hostTarget = candidate;
      continue;
    }

    const profile = findSavedProfileByAlias(store, token);
    if (profile) {
      const candidate = buildTargetFromProfile(profile, parsed);
      if (hostTarget && hostTarget.baseUrl !== candidate.baseUrl) {
        throw new Error(
          `Cannot target multiple hosts in a single send (${hostTarget.baseUrl} and ${candidate.baseUrl}).`,
        );
      }
      hostTarget = candidate;
      continue;
    }

    remainingRecipients.push(token);
  }

  return { hostTarget, remainingRecipients };
}

function formatPeerSummary(peer) {
  const name = (peer && peer.name) || 'Device';
  const ip = peer && peer.ip ? peer.ip : 'unknown IP';
  const id = (peer && peer.id) || 'unknown';
  return `${name} (${ip}, id: ${id})`;
}

async function promptForDisambiguation(
  token,
  matches,
  { stdin, stderr, promptLineImpl = promptLine } = {},
) {
  if (stderr && typeof stderr.write === 'function') {
    stderr.write(`Multiple connected peers match "${token}":\n`);
    matches.forEach((peer, idx) => {
      stderr.write(`  ${idx + 1}) ${formatPeerSummary(peer)}\n`);
    });
  }

  for (let attempt = 0; attempt < MAX_PROMPT_ATTEMPTS; attempt += 1) {
    const answer = await promptLineImpl(
      `Select peer (1-${matches.length}, or q to cancel): `,
      { stdin, stderr },
    );
    const trimmed = String(answer || '').trim();
    const lower = trimmed.toLowerCase();
    if (
      !trimmed ||
      lower === 'q' ||
      lower === 'quit' ||
      lower === 'cancel' ||
      lower === 'c'
    ) {
      return { cancelled: true, peer: null };
    }
    if (/^\d+$/.test(trimmed)) {
      const index = Number(trimmed) - 1;
      if (index >= 0 && index < matches.length) {
        return { cancelled: false, peer: matches[index] };
      }
    }
    if (stderr && typeof stderr.write === 'function') {
      stderr.write(
        `Invalid selection "${trimmed}". Enter a number from 1 to ${matches.length}, or q to cancel.\n`,
      );
    }
  }

  throw new Error(
    `Too many invalid selections while disambiguating target "${token}".`,
  );
}

/**
 * Resolves --to tokens against connected peers (exact ID, case-insensitive name,
 * or peer IP). Ambiguous matches prompt in interactive TTY mode or throw a
 * descriptive disambiguation error in non-TTY mode. Unmatched tokens are passed
 * through as opaque device IDs.
 */
async function resolvePeerRecipients(
  tokens,
  {
    peers = [],
    interactive = false,
    stdin = process.stdin,
    stderr = process.stderr,
    promptLineImpl = promptLine,
  } = {},
) {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return { cancelled: false, recipients: [] };
  }

  const peerList = Array.isArray(peers) ? peers : [];
  const resolved = [];

  for (const rawToken of tokens) {
    const token = String(rawToken || '').trim();
    if (!token) continue;

    // 1. Exact device ID match
    const exactIdMatch = peerList.find((p) => p && p.id === token);
    if (exactIdMatch) {
      if (!resolved.includes(exactIdMatch.id)) {
        resolved.push(exactIdMatch.id);
      }
      continue;
    }

    // 2. Case-insensitive display name match
    const lowerToken = token.toLowerCase();
    const nameMatches = peerList.filter(
      (p) =>
        p &&
        typeof p.name === 'string' &&
        p.name.trim().toLowerCase() === lowerToken,
    );

    if (nameMatches.length === 1) {
      if (!resolved.includes(nameMatches[0].id)) {
        resolved.push(nameMatches[0].id);
      }
      continue;
    }

    if (nameMatches.length > 1) {
      if (interactive) {
        const picked = await promptForDisambiguation(token, nameMatches, {
          stdin,
          stderr,
          promptLineImpl,
        });
        if (picked.cancelled) {
          return { cancelled: true, recipients: [] };
        }
        if (picked.peer && !resolved.includes(picked.peer.id)) {
          resolved.push(picked.peer.id);
        }
        continue;
      }

      const details = nameMatches
        .map((peer) => `  - ${formatPeerSummary(peer)}`)
        .join('\n');
      const exampleId = nameMatches[0].id || '<device-id>';
      throw new Error(
        `Ambiguous target "${token}" matches multiple connected peers:\n${details}\nRe-run with an explicit device ID (e.g. --to ${exampleId}).`,
      );
    }

    // 3. Peer IP match (e.g. when --host was explicitly set alongside --to <peer-ip>)
    const ipMatches = peerList.filter(
      (p) => p && typeof p.ip === 'string' && p.ip.trim() === token,
    );

    if (ipMatches.length === 1) {
      if (!resolved.includes(ipMatches[0].id)) {
        resolved.push(ipMatches[0].id);
      }
      continue;
    }

    if (ipMatches.length > 1) {
      if (interactive) {
        const picked = await promptForDisambiguation(token, ipMatches, {
          stdin,
          stderr,
          promptLineImpl,
        });
        if (picked.cancelled) {
          return { cancelled: true, recipients: [] };
        }
        if (picked.peer && !resolved.includes(picked.peer.id)) {
          resolved.push(picked.peer.id);
        }
        continue;
      }

      const details = ipMatches
        .map((peer) => `  - ${formatPeerSummary(peer)}`)
        .join('\n');
      const exampleId = ipMatches[0].id || '<device-id>';
      throw new Error(
        `Ambiguous target "${token}" matches multiple connected peers:\n${details}\nRe-run with an explicit device ID (e.g. --to ${exampleId}).`,
      );
    }

    // 4. Fallback: pass through as opaque device ID
    if (!resolved.includes(token)) {
      resolved.push(token);
    }
  }

  return { cancelled: false, recipients: resolved };
}

function buildDiscoveredHostTarget(host, matchingProfile, parsed) {
  const cliFlags = (parsed && parsed.cliFlags) || {};
  const envConfig = (parsed && parsed.envConfig) || {};
  const parts = parseBaseUrlParts(host.baseUrl);
  const hostAddr = host.ip || parts.host;
  const pin =
    cliFlags.pin !== null && cliFlags.pin !== undefined
      ? cliFlags.pin
      : (matchingProfile && matchingProfile.pin) || envConfig.pin || null;

  return {
    host: hostAddr,
    port: host.port || parts.port,
    baseUrl: host.baseUrl,
    url: host.baseUrl,
    portExplicit: true,
    pin,
    hostAlias: matchingProfile ? matchingProfile.alias : null,
    hostname:
      host.hostname || (matchingProfile && matchingProfile.hostname) || null,
    targetSource: 'picker-mdns',
    disableAutoStart: !isLoopbackHost(hostAddr),
  };
}

function buildLocalLoopbackTarget(defaultPort, parsed) {
  const cliFlags = (parsed && parsed.cliFlags) || {};
  const envConfig = (parsed && parsed.envConfig) || {};
  const port = Number.isInteger(defaultPort) ? defaultPort : 5050;
  const pin =
    cliFlags.pin !== null && cliFlags.pin !== undefined
      ? cliFlags.pin
      : envConfig.pin || null;

  return {
    host: '127.0.0.1',
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    url: null,
    portExplicit: false,
    pin,
    hostAlias: null,
    hostname: null,
    targetSource: 'loopback',
    disableAutoStart: false,
  };
}

async function safeFetchPeersForHost(
  target,
  { fetchPeersImpl, peerTimeoutMs, WebSocketImpl, tlsOptions },
) {
  try {
    const result = await fetchPeersImpl({
      baseUrl: target.baseUrl,
      pin: target.pin,
      timeoutMs: peerTimeoutMs,
      WebSocketImpl,
      tlsOptions,
    });
    return Array.isArray(result && result.peers) ? result.peers : [];
  } catch {
    return [];
  }
}

/**
 * Collects interactive picker choices from mDNS discovery (bounded <= 1500 ms),
 * saved host profiles, connected peers, and local loopback.
 */
async function collectPickerChoices(options = {}) {
  const {
    parsed = {},
    profileOptions = {},
    defaultPort = 5050,
    discoveryTimeoutMs = DEFAULT_PICKER_DISCOVERY_MS,
    probeTimeoutMs = DEFAULT_PICKER_PROBE_TIMEOUT_MS,
    peerTimeoutMs = DEFAULT_PICKER_PEER_TIMEOUT_MS,
    discoverHostsImpl = discoverAirBridgeHosts,
    fetchPeersImpl = fetchPeers,
    probeImpl = probeAirBridge,
    WebSocketImpl,
    tlsOptions = null,
  } = options;

  const boundedDiscoveryMs = Math.min(
    Math.max(50, Number(discoveryTimeoutMs) || DEFAULT_PICKER_DISCOVERY_MS),
    MAX_PICKER_DISCOVERY_MS,
  );
  const boundedPeerMs = Math.min(
    Math.max(100, Number(peerTimeoutMs) || DEFAULT_PICKER_PEER_TIMEOUT_MS),
    MAX_PICKER_DISCOVERY_MS,
  );

  let savedStore = { defaultHost: null, hosts: Object.create(null) };
  try {
    savedStore = loadHostProfiles(profileOptions);
  } catch {
    // Ignore invalid or unreadable hosts.json in picker
  }
  const savedProfiles = Object.values(savedStore.hosts || {});
  const savedByBaseUrl = new Map();
  for (const profile of savedProfiles) {
    savedByBaseUrl.set(profile.baseUrl, profile);
  }

  let discoveredHosts = [];
  try {
    const discovery = await discoverHostsImpl({
      timeoutMs: boundedDiscoveryMs,
      probe: true,
      probeTimeoutMs,
      probeImpl,
    });
    if (discovery && Array.isArray(discovery.hosts)) {
      discoveredHosts = discovery.hosts.filter((h) => h && h.baseUrl);
    }
  } catch {
    discoveredHosts = [];
  }

  // Sort reachable discovered hosts first
  discoveredHosts.sort((a, b) => {
    const aReach = a.reachable === true ? 0 : 1;
    const bReach = b.reachable === true ? 0 : 1;
    if (aReach !== bReach) return aReach - bReach;
    return String(a.displayName || a.baseUrl).localeCompare(
      String(b.displayName || b.baseUrl),
    );
  });

  const localTarget = buildLocalLoopbackTarget(defaultPort, parsed);

  // Determine which hosts to query for connected peers (in parallel, bounded timeout)
  const peerQueryTargets = [];
  const seenPeerBaseUrls = new Set();

  for (const host of discoveredHosts) {
    if (peerQueryTargets.length >= MAX_PICKER_PEER_HOSTS) break;
    if (host.reachable === false) continue;
    if (seenPeerBaseUrls.has(host.baseUrl)) continue;
    seenPeerBaseUrls.add(host.baseUrl);
    const matchingProfile = savedByBaseUrl.get(host.baseUrl) || null;
    peerQueryTargets.push({
      label: host.displayName || host.hostname || host.ip || host.baseUrl,
      target: buildDiscoveredHostTarget(host, matchingProfile, parsed),
    });
  }

  // Also check if local AirBridge is running so we can list locally connected peers
  if (!seenPeerBaseUrls.has(localTarget.baseUrl)) {
    let localReady = false;
    try {
      const localProbe = await probeImpl(localTarget.baseUrl, probeTimeoutMs);
      localReady = Boolean(localProbe && localProbe.status === 'ready');
    } catch {
      localReady = false;
    }
    if (localReady) {
      seenPeerBaseUrls.add(localTarget.baseUrl);
      peerQueryTargets.push({
        label: 'Local AirBridge',
        target: localTarget,
      });
    }
  }

  const peerResults = await Promise.all(
    peerQueryTargets.map(async (entry) => ({
      entry,
      peers: await safeFetchPeersForHost(entry.target, {
        fetchPeersImpl,
        peerTimeoutMs: boundedPeerMs,
        WebSocketImpl,
        tlsOptions,
      }),
    })),
  );

  const choices = [];
  const addedBaseUrls = new Set();

  // 1. Discovered LAN hosts
  for (const host of discoveredHosts) {
    if (host.reachable === false) continue;
    const matchingProfile = savedByBaseUrl.get(host.baseUrl) || null;
    const target = buildDiscoveredHostTarget(host, matchingProfile, parsed);
    addedBaseUrls.add(host.baseUrl);

    const namePart =
      host.displayName || host.hostname || host.ip || 'AirBridge';
    const roomPart =
      host.roomName && host.roomName !== namePart ? ` — ${host.roomName}` : '';
    const addrPart = host.ip ? `${host.ip}:${target.port}` : host.baseUrl;
    const aliasTag = matchingProfile
      ? ` [LAN, saved: ${matchingProfile.alias}]`
      : ' [LAN]';

    choices.push({
      kind: 'discovered',
      label: `${namePart}${roomPart} (${addrPart})${aliasTag}`,
      target,
      recipients: [],
      host,
    });
  }

  // 2. Saved host profiles not already listed in discovered hosts
  for (const profile of savedProfiles) {
    if (addedBaseUrls.has(profile.baseUrl)) continue;
    const target = buildTargetFromProfile(profile, parsed);
    addedBaseUrls.add(profile.baseUrl);
    const isDefault = savedStore.defaultHost === profile.alias;
    const defaultSuffix = isDefault ? ' (default)' : '';
    choices.push({
      kind: 'saved',
      label: `${profile.alias}${defaultSuffix} (${profile.baseUrl}) [saved]`,
      target,
      recipients: [],
      profile,
    });
  }

  // 3. Connected peers across reachable LAN hosts and local server
  for (const { entry, peers } of peerResults) {
    for (const peer of peers) {
      if (!peer || !peer.id) continue;
      const peerName = peer.name || peer.id;
      const meta = [peer.os, peer.ip].filter(Boolean).join(', ');
      const metaPart = meta ? ` (${meta})` : '';
      choices.push({
        kind: 'peer',
        label: `${peerName}${metaPart} — peer on ${entry.label} [id: ${peer.id}]`,
        target: { ...entry.target },
        recipients: [peer.id],
        peer,
      });
    }
  }

  // 4. Local loopback option (always included)
  choices.push({
    kind: 'local',
    label: `Local AirBridge (127.0.0.1:${localTarget.port}) [local]`,
    target: localTarget,
    recipients: [],
  });

  return choices;
}

/**
 * Runs the interactive TTY send target picker on stderr/stdin.
 * Returns { skipped, cancelled, choice }.
 */
async function runSendTargetPicker(options = {}) {
  const {
    stdin = process.stdin,
    stderr = process.stderr,
    promptLineImpl = promptLine,
  } = options;

  const choices = await collectPickerChoices(options);

  // Only loopback exists: skip prompting and proceed directly
  if (choices.length <= 1) {
    return { skipped: true, cancelled: false, choice: choices[0] || null };
  }

  if (stderr && typeof stderr.write === 'function') {
    stderr.write('Select a target to send to:\n');
    choices.forEach((choice, idx) => {
      stderr.write(`  ${idx + 1}) ${choice.label}\n`);
    });
  }

  for (let attempt = 0; attempt < MAX_PROMPT_ATTEMPTS; attempt += 1) {
    const answer = await promptLineImpl(
      `Choose target (1-${choices.length}, Enter for 1, or q to cancel): `,
      { stdin, stderr },
    );
    const trimmed = String(answer || '').trim();
    const lower = trimmed.toLowerCase();

    if (!trimmed) {
      return { skipped: false, cancelled: false, choice: choices[0] };
    }

    if (
      lower === 'q' ||
      lower === 'quit' ||
      lower === 'cancel' ||
      lower === 'c'
    ) {
      return { skipped: false, cancelled: true, choice: null };
    }

    if (/^\d+$/.test(trimmed)) {
      const index = Number(trimmed) - 1;
      if (index >= 0 && index < choices.length) {
        return { skipped: false, cancelled: false, choice: choices[index] };
      }
    }

    if (stderr && typeof stderr.write === 'function') {
      stderr.write(
        `Invalid selection "${trimmed}". Enter a number from 1 to ${choices.length}, or q to cancel.\n`,
      );
    }
  }

  throw new Error('Too many invalid selections in target picker.');
}

module.exports = {
  MAX_PICKER_DISCOVERY_MS,
  DEFAULT_PICKER_DISCOVERY_MS,
  isIpv4Address,
  parseIpv4Target,
  hasExplicitHostFlags,
  shouldOpenSendPicker,
  resolveHostTargetsFromTo,
  resolvePeerRecipients,
  collectPickerChoices,
  runSendTargetPicker,
};
