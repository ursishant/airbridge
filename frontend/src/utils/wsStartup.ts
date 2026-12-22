export interface ClientBatteryInfo {
  level: number;
  charging: boolean;
}

export interface RefreshInfoOnOpenOptions {
  isReconnect: boolean;
  hasLoadedInfo: boolean;
  hasInFlightInfo: boolean;
  hasFreshInfoRequest: boolean;
}

export function shouldRefreshInfoOnOpen({
  isReconnect,
  hasLoadedInfo,
  hasInFlightInfo,
  hasFreshInfoRequest,
}: RefreshInfoOnOpenOptions): boolean {
  return (!hasFreshInfoRequest && isReconnect) || (!hasLoadedInfo && !hasInFlightInfo);
}

export interface InfoDeviceIdentityOptions {
  infoDeviceId: string | null | undefined;
  activeWsClientId: string | null | undefined;
}

export function shouldApplyInfoDeviceIdentity({
  infoDeviceId,
  activeWsClientId,
}: InfoDeviceIdentityOptions): boolean {
  const cleanInfoId = typeof infoDeviceId === 'string' ? infoDeviceId.trim() : '';
  if (!cleanInfoId) return false;
  const cleanWsId = typeof activeWsClientId === 'string' ? activeWsClientId.trim() : '';
  return !cleanWsId || cleanWsId === cleanInfoId;
}

export interface ResolveClientBatteryOptions {
  getBattery?: (() => Promise<{ level?: unknown; charging?: unknown } | null | undefined>) | null;
  shouldFetchHostBattery: boolean;
  fetchHostBattery: () => Promise<ClientBatteryInfo | null>;
  isSocketActive: () => boolean;
}

export async function resolveClientBatteryInfo({
  getBattery,
  shouldFetchHostBattery,
  fetchHostBattery,
  isSocketActive,
}: ResolveClientBatteryOptions): Promise<ClientBatteryInfo | null> {
  if (typeof getBattery === 'function') {
    try {
      const b = await getBattery();
      if (b && typeof b.level === 'number' && Number.isFinite(b.level)) {
        return {
          level: Math.round(b.level * 100),
          charging: Boolean(b.charging),
        };
      }
    } catch {}
  }

  if (!shouldFetchHostBattery || !isSocketActive()) {
    return null;
  }

  try {
    const hostBattery = await fetchHostBattery();
    if (
      hostBattery &&
      typeof hostBattery.level === 'number' &&
      Number.isFinite(hostBattery.level)
    ) {
      return {
        level: Math.round(hostBattery.level),
        charging: Boolean(hostBattery.charging),
      };
    }
  } catch {}

  return null;
}
