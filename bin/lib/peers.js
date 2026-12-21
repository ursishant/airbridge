'use strict';

const { buildAuthHeaders, createHttpError, parseJsonSafe } = require('./http');

async function fetchPeers(options) {
  const {
    baseUrl,
    pin = null,
    fetchImpl = fetch,
    headers: extraHeaders = null,
  } = options;

  const headers = buildAuthHeaders(pin, {
    Accept: 'application/json',
    ...(extraHeaders || {}),
  });

  const response = await fetchImpl(`${baseUrl}/api/peers`, {
    method: 'GET',
    headers,
  });

  const payload = await parseJsonSafe(response);

  if (!response.ok) {
    throw createHttpError(
      response.status,
      payload,
      `Failed to fetch connected peers with HTTP ${response.status}`
    );
  }

  const devices = Array.isArray(payload && payload.devices) ? payload.devices : [];
  return { devices };
}

function formatBattery(battery) {
  if (battery === null || battery === undefined) return '-';
  if (typeof battery === 'number' && Number.isFinite(battery)) {
    return `${Math.round(battery)}%`;
  }
  if (typeof battery === 'object' && typeof battery.level === 'number' && Number.isFinite(battery.level)) {
    const pct = battery.level <= 1 && battery.level > 0 ? Math.round(battery.level * 100) : Math.round(battery.level);
    return battery.charging ? `${pct}%+` : `${pct}%`;
  }
  return String(battery);
}

function formatPeersTable(devices) {
  if (!Array.isArray(devices) || devices.length === 0) {
    return 'No connected peers.';
  }

  const rows = devices.map((device) => ({
    id: device && device.id ? String(device.id) : '-',
    name: device && device.name ? String(device.name) : '-',
    os: device && device.os ? String(device.os) : '-',
    ip: device && device.ip ? String(device.ip) : '-',
    battery: formatBattery(device && device.battery),
  }));

  const headers = {
    id: 'ID',
    name: 'NAME',
    os: 'OS',
    ip: 'IP',
    battery: 'BATTERY',
  };

  const columns = ['id', 'name', 'os', 'ip', 'battery'];
  const widths = {};
  for (const col of columns) {
    widths[col] = Math.max(
      headers[col].length,
      ...rows.map((row) => row[col].length)
    );
  }

  const formatRow = (row) =>
    columns
      .map((col, idx) => (idx === columns.length - 1 ? row[col] : row[col].padEnd(widths[col])))
      .join('  ');

  return [
    formatRow(headers),
    ...rows.map(formatRow),
  ].join('\n');
}

module.exports = {
  fetchPeers,
  formatPeersTable,
};
