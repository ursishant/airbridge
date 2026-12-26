import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getHostDisplayAddress,
  resolveHostNavigationUrl,
  type NearbyHost,
} from '../src/utils/nearbyHosts.ts';

const baseHost: NearbyHost = {
  displayName: 'Studio MacBook Pro',
  roomName: 'Studio MacBook Pro',
  hostname: 'studio-mac.local',
  ip: '192.168.1.24',
  httpPort: 5050,
  httpsPort: 5443,
  url: 'http://192.168.1.24:5050',
  mdnsUrl: 'http://studio-mac.local:5050',
  httpsUrl: 'https://192.168.1.24:5443',
  platform: 'darwin',
  os: 'macOS 24.0',
  reachable: true,
};

describe('nearbyHosts helpers', () => {
  it('formats display address preferring .local hostname then IPv4 then URL fallback', () => {
    assert.equal(getHostDisplayAddress(baseHost), 'studio-mac.local:5050');
    assert.equal(
      getHostDisplayAddress({ ...baseHost, hostname: null }),
      '192.168.1.24:5050'
    );
    assert.equal(
      getHostDisplayAddress({ ...baseHost, hostname: null, ip: null }),
      '192.168.1.24:5050'
    );
  });

  it('resolves HTTPS navigation URL when already on HTTPS and sibling supports HTTPS', () => {
    assert.equal(resolveHostNavigationUrl(baseHost, 'https:'), 'https://192.168.1.24:5443');
    assert.equal(resolveHostNavigationUrl(baseHost, 'http:'), 'http://192.168.1.24:5050');
    assert.equal(
      resolveHostNavigationUrl({ ...baseHost, httpsUrl: null }, 'https:'),
      'http://192.168.1.24:5050'
    );
  });
});
