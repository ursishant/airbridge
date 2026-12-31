import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  TRUST_GUIDE_OS_TABS,
  buildTlsCertDownloadHref,
  detectTrustGuideOs,
} from '../src/utils/tlsTrustGuide.ts';

describe('tlsTrustGuide utilities', () => {
  it('exposes the four supported OS tabs in canonical order', () => {
    assert.deepEqual([...TRUST_GUIDE_OS_TABS], ['ios', 'android', 'macos', 'windows']);
  });

  it('detects iOS, iPadOS, Android, macOS, Windows, and falls back to ios', () => {
    assert.equal(
      detectTrustGuideOs(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
        5
      ),
      'ios'
    );
    assert.equal(
      detectTrustGuideOs(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.4 Safari/605.1.15',
        5
      ),
      'ios'
    );
    assert.equal(
      detectTrustGuideOs(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/124.0.0.0 Mobile Safari/537.36',
        5
      ),
      'android'
    );
    assert.equal(
      detectTrustGuideOs(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
        0
      ),
      'macos'
    );
    assert.equal(
      detectTrustGuideOs(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
        0
      ),
      'windows'
    );
    assert.equal(
      detectTrustGuideOs('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36', 0),
      'ios'
    );
  });

  it('builds ?download=1 certificate URLs without duplicating query parameters', () => {
    assert.equal(
      buildTlsCertDownloadHref('/api/office/tls-cert'),
      '/api/office/tls-cert?download=1'
    );
    assert.equal(
      buildTlsCertDownloadHref('https://192.168.1.42:5443/api/office/tls-cert?foo=bar'),
      'https://192.168.1.42:5443/api/office/tls-cert?foo=bar&download=1'
    );
    assert.equal(
      buildTlsCertDownloadHref('/api/office/tls-cert?download=1'),
      '/api/office/tls-cert?download=1'
    );
    assert.equal(buildTlsCertDownloadHref(''), '/api/office/tls-cert?download=1');
  });
});
