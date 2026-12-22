import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  resolveClientBatteryInfo,
  shouldApplyInfoDeviceIdentity,
  shouldRefreshInfoOnOpen,
} from '../src/utils/wsStartup.ts';

describe('wsStartup helpers', () => {
  describe('shouldRefreshInfoOnOpen', () => {
    it('skips duplicate GET /api/info when startup or manual reconnect already started a fresh fetch', () => {
      // Initial startup while /api/info is still in flight
      assert.equal(
        shouldRefreshInfoOnOpen({
          isReconnect: false,
          hasLoadedInfo: false,
          hasInFlightInfo: true,
          hasFreshInfoRequest: true,
        }),
        false
      );

      // Initial startup after /api/info already resolved
      assert.equal(
        shouldRefreshInfoOnOpen({
          isReconnect: false,
          hasLoadedInfo: true,
          hasInFlightInfo: false,
          hasFreshInfoRequest: true,
        }),
        false
      );

      // Manual reconnect (retryConnection / onOnline) after fresh /api/info already resolved
      assert.equal(
        shouldRefreshInfoOnOpen({
          isReconnect: true,
          hasLoadedInfo: true,
          hasInFlightInfo: false,
          hasFreshInfoRequest: true,
        }),
        false
      );

      // Manual reconnect while fresh /api/info is still in flight
      assert.equal(
        shouldRefreshInfoOnOpen({
          isReconnect: true,
          hasLoadedInfo: true,
          hasInFlightInfo: true,
          hasFreshInfoRequest: true,
        }),
        false
      );
    });

    it('refreshes /api/info on automatic backoff reconnects or if initial fetch failed', () => {
      // Automatic reconnect without a fresh caller-triggered refreshInfo()
      assert.equal(
        shouldRefreshInfoOnOpen({
          isReconnect: true,
          hasLoadedInfo: true,
          hasInFlightInfo: false,
          hasFreshInfoRequest: false,
        }),
        true
      );

      // Initial startup where the parallel /api/info failed before ws.onopen
      assert.equal(
        shouldRefreshInfoOnOpen({
          isReconnect: false,
          hasLoadedInfo: false,
          hasInFlightInfo: false,
          hasFreshInfoRequest: true,
        }),
        true
      );
    });
  });

  describe('shouldApplyInfoDeviceIdentity', () => {
    it('preserves authoritative WebSocket init clientId when parallel GET /api/info returns a different deviceId', () => {
      assert.equal(
        shouldApplyInfoDeviceIdentity({
          infoDeviceId: 'dev_from_info',
          activeWsClientId: 'dev_from_ws_init',
        }),
        false
      );
    });

    it('applies info deviceId when no active WS clientId exists or when IDs match', () => {
      assert.equal(
        shouldApplyInfoDeviceIdentity({
          infoDeviceId: 'dev_from_info',
          activeWsClientId: null,
        }),
        true
      );

      assert.equal(
        shouldApplyInfoDeviceIdentity({
          infoDeviceId: 'dev_same',
          activeWsClientId: 'dev_same',
        }),
        true
      );

      assert.equal(
        shouldApplyInfoDeviceIdentity({
          infoDeviceId: '   ',
          activeWsClientId: null,
        }),
        false
      );
    });
  });

  describe('resolveClientBatteryInfo', () => {
    it('resolves navigator.getBattery() without calling host /api/battery fallback', async () => {
      let hostFetchCalls = 0;
      const battery = await resolveClientBatteryInfo({
        getBattery: async () => ({ level: 0.784, charging: true }),
        shouldFetchHostBattery: true,
        fetchHostBattery: async () => {
          hostFetchCalls += 1;
          return { level: 50, charging: false };
        },
        isSocketActive: () => true,
      });

      assert.deepEqual(battery, { level: 78, charging: true });
      assert.equal(hostFetchCalls, 0);
    });

    it('falls back to loopback host /api/battery only when allowed and socket is still active', async () => {
      let hostFetchCalls = 0;
      const battery = await resolveClientBatteryInfo({
        getBattery: null,
        shouldFetchHostBattery: true,
        fetchHostBattery: async () => {
          hostFetchCalls += 1;
          return { level: 88, charging: false };
        },
        isSocketActive: () => true,
      });

      assert.deepEqual(battery, { level: 88, charging: false });
      assert.equal(hostFetchCalls, 1);

      // Remote peer (shouldFetchHostBattery = false) must never call /api/battery
      const remoteBattery = await resolveClientBatteryInfo({
        getBattery: null,
        shouldFetchHostBattery: false,
        fetchHostBattery: async () => {
          hostFetchCalls += 1;
          return { level: 88, charging: false };
        },
        isSocketActive: () => true,
      });
      assert.equal(remoteBattery, null);
      assert.equal(hostFetchCalls, 1);
    });

    it('skips host /api/battery lookup if the socket closed before fallback runs', async () => {
      let socketOpen = true;
      let hostFetchCalls = 0;
      const battery = await resolveClientBatteryInfo({
        getBattery: async () => {
          socketOpen = false;
          throw new Error('Battery API unavailable');
        },
        shouldFetchHostBattery: true,
        fetchHostBattery: async () => {
          hostFetchCalls += 1;
          return { level: 64, charging: true };
        },
        isSocketActive: () => socketOpen,
      });

      assert.equal(battery, null);
      assert.equal(hostFetchCalls, 0);
    });
  });

  describe('useWebSocket startup regression guards', () => {
    it('starts GET /api/info and /ws in parallel and sends identify immediately on ws.onopen', () => {
      const testDir = path.dirname(fileURLToPath(import.meta.url));
      const hookSrc = fs.readFileSync(
        path.resolve(testDir, '../src/hooks/useWebSocket.ts'),
        'utf8'
      );

      assert.equal(
        /refreshInfo\(\)\.finally\s*\(\s*\(\)\s*=>\s*\{\s*connect\(/.test(hookSrc),
        false,
        'useWebSocket.ts must not serialize connect() behind refreshInfo().finally()'
      );
      assert.equal(
        /ws\.onopen\s*=\s*async\s*\(/.test(hookSrc),
        false,
        'ws.onopen must not be async or await battery lookups before sending identify'
      );
      assert.ok(
        hookSrc.includes('shouldRefreshInfoOnOpen('),
        'ws.onopen must use shouldRefreshInfoOnOpen to avoid duplicate /api/info fetches'
      );
      assert.ok(
        hookSrc.includes('shouldApplyInfoDeviceIdentity('),
        'refreshInfo must preserve authoritative WS init clientId via shouldApplyInfoDeviceIdentity'
      );
      assert.ok(
        hookSrc.includes('resolveClientBatteryInfo('),
        'ws.onopen must resolve battery asynchronously via resolveClientBatteryInfo'
      );
      assert.ok(
        hookSrc.includes('sendIdentify(null);'),
        'ws.onopen must transmit initial identify immediately before battery resolution'
      );
      assert.match(
        hookSrc,
        /ws\.onopen\s*=\s*\(\)\s*=>\s*\{\s*if\s*\(wsRef\.current\s*!==\s*ws\)/,
        'ws.onopen must ignore stale WebSocket instances'
      );
      assert.match(
        hookSrc,
        /ws\.onmessage\s*=\s*\(event\)\s*=>\s*\{\s*if\s*\(wsRef\.current\s*!==\s*ws\)\s*return;/,
        'ws.onmessage must ignore stale WebSocket instances'
      );
      assert.match(
        hookSrc,
        /ws\.onclose\s*=\s*\(ev\)\s*=>\s*\{\s*if\s*\(wsRef\.current\s*!==\s*ws\)/,
        'ws.onclose must ignore stale WebSocket instances so unmount/StrictMode closes cannot clobber active sockets'
      );
    });
  });
});
