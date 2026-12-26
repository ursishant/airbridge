import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatNearbyHostAddress,
  normalizeManualHostAddress,
  resolveHostPlatformKind,
  resolveNearbyHostUrl,
  sanitizeNearbyHostsPayload,
} from '../src/utils/nearbyHosts.ts';

describe('nearbyHosts utilities', () => {
  it('resolves host platform icons cleanly', () => {
    assert.equal(resolveHostPlatformKind('darwin'), 'macos');
    assert.equal(resolveHostPlatformKind('win32'), 'windows');
    assert.equal(resolveHostPlatformKind('linux'), 'linux');
    assert.equal(resolveHostPlatformKind(null), 'unknown');
  });

  it('formats host address preferring .local hostname over raw IP', () => {
    assert.equal(
      formatNearbyHostAddress({ hostname: 'studio-mac.local', ip: '192.168.1.42', httpPort: 5050 }),
      'studio-mac.local:5050'
    );
    assert.equal(
      formatNearbyHostAddress({ hostname: null, ip: '192.168.1.42', httpPort: 5051 }),
      '192.168.1.42:5051'
    );
  });

  it('resolves safe HTTP/HTTPS target URLs and blocks unsafe schemes', () => {
    assert.equal(
      resolveNearbyHostUrl({
        url: 'http://192.168.1.42:5050',
        httpsUrl: 'https://192.168.1.42:5443',
        ip: '192.168.1.42',
        hostname: 'studio-mac.local',
        httpPort: 5050,
      }),
      'https://192.168.1.42:5443'
    );
    assert.equal(
      resolveNearbyHostUrl({
        url: 'http://192.168.1.42:5050',
        httpsUrl: 'javascript:alert(1)',
        ip: '192.168.1.42',
        hostname: null,
        httpPort: 5050,
      }),
      'http://192.168.1.42:5050'
    );
  });

  it('normalizes manual LAN addresses and rejects unsafe or invalid inputs', () => {
    assert.deepEqual(normalizeManualHostAddress('192.168.1.42'), {
      ok: true,
      url: 'http://192.168.1.42:5050',
    });
    assert.deepEqual(normalizeManualHostAddress('192.168.1.42:6060'), {
      ok: true,
      url: 'http://192.168.1.42:6060',
    });
    assert.deepEqual(normalizeManualHostAddress('studio-mac.local'), {
      ok: true,
      url: 'http://studio-mac.local:5050',
    });
    assert.deepEqual(normalizeManualHostAddress('https://192.168.1.42:5443'), {
      ok: true,
      url: 'https://192.168.1.42:5443',
    });
    assert.deepEqual(normalizeManualHostAddress(''), { ok: false, reason: 'empty' });
    assert.deepEqual(normalizeManualHostAddress('javascript:alert(1)'), {
      ok: false,
      reason: 'unsafe_protocol',
    });
    assert.deepEqual(normalizeManualHostAddress('ftp://192.168.1.42:5050'), {
      ok: false,
      reason: 'unsafe_protocol',
    });
    assert.deepEqual(normalizeManualHostAddress('not a valid host!!'), {
      ok: false,
      reason: 'invalid',
    });
  });

  it('sanitizes /api/nearby-hosts payloads safely', () => {
    const state = sanitizeNearbyHostsPayload({
      status: 'active',
      mdnsActive: true,
      mdnsAvailable: true,
      mdnsDisabled: false,
      lastScanAt: 1700000000000,
      hosts: [
        {
          id: '192.168.1.42:5050',
          displayName: 'Studio Mac',
          roomName: 'Studio MacBook Pro',
          hostname: 'studio-mac.local',
          ip: '192.168.1.42',
          httpPort: 5050,
          httpsPort: null,
          url: 'http://192.168.1.42:5050',
          httpsUrl: null,
          platform: 'darwin',
          reachable: true,
          lastSeenAt: 1700000000000,
        },
        {
          id: 'bad',
          url: 'javascript:alert(1)',
        },
      ],
    });
    assert.equal(state.status, 'active');
    assert.equal(state.hosts.length, 1);
    assert.equal(state.hosts[0].roomName, 'Studio MacBook Pro');
  });
});
