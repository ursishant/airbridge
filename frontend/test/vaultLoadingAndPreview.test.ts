import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildRetryableMediaUrl,
  canRevealInHostFileManager,
  extractApiErrorMessage,
  formatOpenInFinderError,
  formatVaultFetchError,
  isMediaPreviewKind,
  resolveVaultDisplayState,
  shouldShowStaleVaultBanner,
} from '../src/utils/vaultState.ts';

describe('vault display state resolution', () => {
  it('returns loading during initial uncached fetch so empty state never flashes', () => {
    assert.equal(
      resolveVaultDisplayState({
        totalFilesCount: 0,
        filteredFilesCount: 0,
        isLoading: true,
        loadError: null,
      }),
      'loading'
    );
  });

  it('returns error when uncached fetch fails', () => {
    assert.equal(
      resolveVaultDisplayState({
        totalFilesCount: 0,
        filteredFilesCount: 0,
        isLoading: false,
        loadError: "Couldn't load shared files (HTTP 500).",
      }),
      'error'
    );
  });

  it('returns empty only after a successful empty fetch or empty search result', () => {
    assert.equal(
      resolveVaultDisplayState({
        totalFilesCount: 0,
        filteredFilesCount: 0,
        isLoading: false,
        loadError: null,
      }),
      'empty'
    );
    assert.equal(
      resolveVaultDisplayState({
        totalFilesCount: 3,
        filteredFilesCount: 0,
        isLoading: false,
        loadError: null,
      }),
      'empty'
    );
  });

  it('keeps cached files visible when a refresh fails and enables stale banner', () => {
    assert.equal(
      resolveVaultDisplayState({
        totalFilesCount: 2,
        filteredFilesCount: 2,
        isLoading: false,
        loadError: "Couldn't load shared files (HTTP 503).",
      }),
      'list'
    );
    assert.equal(shouldShowStaleVaultBanner(2, 'HTTP 503'), true);
    assert.equal(shouldShowStaleVaultBanner(0, 'HTTP 503'), false);
    assert.equal(shouldShowStaleVaultBanner(2, null), false);
  });
});

describe('API error extraction and host file manager gating', () => {
  it('extracts trimmed server JSON error messages and falls back cleanly', () => {
    assert.equal(
      extractApiErrorMessage({ error: '  Only the host machine can reveal files  ' }, 'Fallback'),
      'Only the host machine can reveal files'
    );
    assert.equal(extractApiErrorMessage({ error: '   ' }, 'Fallback'), 'Fallback');
    assert.equal(extractApiErrorMessage(null, 'Fallback'), 'Fallback');
  });

  it('formats vault fetch errors for HTTP and network failures', () => {
    assert.equal(
      formatVaultFetchError(500, { error: 'Disk read failure' }),
      'Disk read failure'
    );
    assert.equal(
      formatVaultFetchError(500, null),
      "Couldn't load shared files (HTTP 500)."
    );
    assert.match(formatVaultFetchError(null), /connection/i);
  });

  it('formats /api/open-in-finder errors for 403, non-2xx, and network failures', () => {
    assert.equal(
      formatOpenInFinderError(403, 'Finder', { error: 'Only the host machine can reveal files in local file manager' }),
      'Only the host machine can reveal files in local file manager'
    );
    assert.equal(
      formatOpenInFinderError(403, 'Explorer', null),
      'Only the host machine can reveal files in Explorer.'
    );
    assert.equal(
      formatOpenInFinderError(404, 'Finder', null),
      'Failed to reveal in Finder (HTTP 404).'
    );
    assert.equal(
      formatOpenInFinderError(null, 'Finder'),
      'Failed to open Finder.'
    );
  });

  it('gates Finder/Explorer reveal buttons strictly behind serverInfo.isHost', () => {
    assert.equal(
      canRevealInHostFileManager({ isHost: true, isMac: true, isWindows: false }),
      true
    );
    assert.equal(
      canRevealInHostFileManager({ isHost: true, isMac: false, isWindows: true }),
      true
    );
    assert.equal(
      canRevealInHostFileManager({ isHost: true, isMac: false, isWindows: false, serverIsWindows: true }),
      true
    );
    assert.equal(
      canRevealInHostFileManager({ isHost: false, isMac: true, isWindows: false }),
      false
    );
    assert.equal(
      canRevealInHostFileManager({ isHost: undefined, isMac: true, isWindows: true }),
      false
    );
  });
});

describe('media preview helpers', () => {
  it('identifies native media preview kinds that track load/error events', () => {
    assert.equal(isMediaPreviewKind('image'), true);
    assert.equal(isMediaPreviewKind('video'), true);
    assert.equal(isMediaPreviewKind('audio'), true);
    assert.equal(isMediaPreviewKind('pdf'), true);
    assert.equal(isMediaPreviewKind('code'), false);
    assert.equal(isMediaPreviewKind('unknown'), false);
  });

  it('appends cache-busting _retry query parameter only when retryNonce > 0', () => {
    assert.equal(buildRetryableMediaUrl('/api/files-raw/photo.png?token=abc', 0), '/api/files-raw/photo.png?token=abc');
    assert.equal(buildRetryableMediaUrl('/api/files-raw/photo.png?token=abc', 1), '/api/files-raw/photo.png?token=abc&_retry=1');
    assert.equal(buildRetryableMediaUrl('/api/files-raw/photo.png', 2), '/api/files-raw/photo.png?_retry=2');
  });
});
