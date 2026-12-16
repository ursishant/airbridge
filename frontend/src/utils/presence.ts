import type { ConnectedDevice } from '../hooks/useWebSocket';

export interface DevicePresence {
  devices: ConnectedDevice[];
  selfDevice: ConnectedDevice | null;
  peerDevices: ConnectedDevice[];
  totalOnline: number;
  isPeerOnline: boolean;
}

export interface BatteryManagerLike {
  level: number;
  charging: boolean;
  chargingTime: number;
  dischargingTime: number;
}

function normalizeDeviceIp(ip?: string): string {
  const raw = (ip || 'local').trim().toLowerCase();
  if (raw === '::1' || raw === '::ffff:127.0.0.1' || raw === '127.0.0.1' || raw === 'localhost') {
    return '127.0.0.1';
  }
  const stripped = raw.replace(/^.*:/, '').trim();
  if (stripped === '1' && raw.includes(':')) {
    return '127.0.0.1';
  }
  return stripped || 'local';
}

/**
 * Deduplicate connected devices by normalized IP + OS + name.
 * When `myDeviceId` is provided, always preserve the current tab's entry
 * when collapsing same-host records so self-identification stays consistent.
 */
export function deduplicateDevices(list: ConnectedDevice[], myDeviceId?: string): ConnectedDevice[] {
  if (!Array.isArray(list)) return [];
  const map = new Map<string, ConnectedDevice>();
  for (const d of list) {
    if (!d) continue;
    const ip = normalizeDeviceIp(d.ip);
    const os = (d.os || 'unknown').trim().toLowerCase();
    const name = (d.name || '').trim().toLowerCase();
    // Unique key per physical device: IP + OS + name
    const key = `${ip}_${os}_${name}`;
    if (map.has(key)) {
      const existing = map.get(key)!;
      const isExistingSelf = Boolean(myDeviceId) && existing.id === myDeviceId;
      const isIncomingSelf = Boolean(myDeviceId) && d.id === myDeviceId;

      if (isIncomingSelf && !isExistingSelf) {
        map.set(key, {
          ...d,
          battery: d.battery ?? existing.battery ?? null,
        });
      } else if (isExistingSelf) {
        if (!existing.battery && d.battery) {
          map.set(key, {
            ...existing,
            battery: d.battery,
          });
        }
      } else if (!existing.battery && d.battery) {
        map.set(key, d);
      }
    } else {
      map.set(key, d);
    }
  }
  return Array.from(map.values()).slice(0, 50);
}

/**
 * Shared client presence selector classifying `devices` against `myDeviceId`.
 */
export function selectDevicePresence(
  list: ConnectedDevice[],
  myDeviceId?: string,
  options?: { isConnected?: boolean }
): DevicePresence {
  const devices = deduplicateDevices(list, myDeviceId);
  const selfDevice = myDeviceId ? devices.find((d) => d.id === myDeviceId) ?? null : null;
  const peerDevices = myDeviceId ? devices.filter((d) => d.id !== myDeviceId) : devices;
  const isPeerOnline = peerDevices.length > 0;
  const totalOnline = Math.max(devices.length, options?.isConnected ? 1 : 0);

  return {
    devices,
    selfDevice,
    peerDevices,
    totalOnline,
    isPeerOnline,
  };
}

/**
 * Restrict cached localStorage device entries to the current device only,
 * preventing stale peer entries from appearing as phantom peers on reload.
 */
export function filterCachedDevicesForSelf(list: ConnectedDevice[], myDeviceId?: string): ConnectedDevice[] {
  if (!myDeviceId) return [];
  const clean = deduplicateDevices(list, myDeviceId);
  return clean.filter((d) => d.id === myDeviceId);
}

/**
 * Chromium on batteryless desktops resolves `navigator.getBattery()` with
 * static defaults (`level: 1, charging: true, chargingTime: 0, dischargingTime: Infinity`).
 */
export function isStaticDesktopBatteryFallback(
  battery: BatteryManagerLike,
  isMobile: boolean
): boolean {
  if (isMobile) return false;
  return (
    battery.level === 1 &&
    battery.charging === true &&
    battery.chargingTime === 0 &&
    battery.dischargingTime === Infinity
  );
}

export function extractBrowserBattery(
  battery: BatteryManagerLike | null | undefined,
  isMobile: boolean
): { level: number; charging: boolean } | null {
  if (!battery || typeof battery.level !== 'number' || Number.isNaN(battery.level)) {
    return null;
  }
  if (isStaticDesktopBatteryFallback(battery, isMobile)) {
    return null;
  }
  return {
    level: Math.round(battery.level * 100),
    charging: Boolean(battery.charging),
  };
}
