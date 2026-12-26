'use strict';

function normalizeOrigin(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\/+$/, '');
}

/**
 * Builds canonical pairing URLs and pairingOrigin contract metadata from
 * configured AIRBRIDGE_PUBLIC_URL (if any), primary LAN IP, and active ports.
 */
function buildPairingOriginInfo({
  publicUrlInfo = null,
  primaryIp,
  httpPort,
  httpsPort = null,
} = {}) {
  const normalizedPublicOrigin = normalizeOrigin(publicUrlInfo?.origin);

  if (normalizedPublicOrigin) {
    const url = normalizedPublicOrigin;
    let httpsUrl;
    if (publicUrlInfo.protocol === 'https:') {
      httpsUrl = normalizedPublicOrigin;
    } else if (httpsPort) {
      httpsUrl =
        Number(httpsPort) === 443
          ? `https://${publicUrlInfo.hostname}`
          : `https://${publicUrlInfo.hostname}:${httpsPort}`;
    } else {
      httpsUrl = undefined;
    }

    return {
      url,
      httpsUrl,
      pairingOrigin: {
        origin: url,
        ...(httpsUrl ? { httpsOrigin: httpsUrl } : {}),
        source: 'public_url',
      },
    };
  }

  const url = `http://${primaryIp}:${httpPort}`;
  const httpsUrl = httpsPort ? `https://${primaryIp}:${httpsPort}` : undefined;

  return {
    url,
    httpsUrl,
    pairingOrigin: {
      origin: url,
      ...(httpsUrl ? { httpsOrigin: httpsUrl } : {}),
      source: 'lan_ip',
    },
  };
}

module.exports = {
  buildPairingOriginInfo,
};
