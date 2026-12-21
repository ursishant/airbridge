import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatDecryptActionLabel,
  formatDownloadActionLabel,
  getVaultItemSurfaceProps,
  hasActiveShareLink,
  normalizeVaultSharePath,
} from '../src/utils/vaultItemActions.ts';

describe('vaultItemActions helpers', () => {
  describe('formatDownloadActionLabel', () => {
    it('returns idleLabel when not downloading', () => {
      assert.equal(
        formatDownloadActionLabel({
          isDownloading: false,
          idleLabel: 'Save',
        }),
        'Save'
      );
      assert.equal(
        formatDownloadActionLabel({
          isDownloading: false,
          idleLabel: 'ZIP',
        }),
        'ZIP'
      );
    });

    it('returns queuedLabel when downloading without an active transfer status', () => {
      assert.equal(
        formatDownloadActionLabel({
          isDownloading: true,
          activeDownload: { status: 'queued', percent: 0 },
          idleLabel: 'Save',
        }),
        'Queued'
      );
      assert.equal(
        formatDownloadActionLabel({
          isDownloading: true,
          activeDownload: undefined,
          idleLabel: 'Save',
          queuedLabel: 'Active',
        }),
        'Active'
      );
    });

    it('formats active download progress with speed and elapsed time when includeMetrics is true', () => {
      assert.equal(
        formatDownloadActionLabel({
          isDownloading: true,
          activeDownload: {
            status: 'active',
            percent: 42.6,
            speedMBs: 18.4,
            elapsedSecs: 3.2,
          },
          idleLabel: 'Save',
          includeMetrics: true,
        }),
        '43% · 18.4 MB/s · 3.20s'
      );

      assert.equal(
        formatDownloadActionLabel({
          isDownloading: true,
          activeDownload: {
            status: 'active',
            percent: 75,
          },
          idleLabel: 'ZIP',
          includeMetrics: true,
        }),
        '75%'
      );
    });

    it('formats percentage only when includeMetrics is false', () => {
      assert.equal(
        formatDownloadActionLabel({
          isDownloading: true,
          activeDownload: {
            status: 'active',
            percent: 64.4,
            speedMBs: 25,
            elapsedSecs: 12,
          },
          idleLabel: 'Save',
          includeMetrics: false,
        }),
        '64%'
      );
    });
  });

  describe('formatDecryptActionLabel', () => {
    it('returns default or custom idleLabel when not decrypting', () => {
      assert.equal(
        formatDecryptActionLabel({
          isDecrypting: false,
        }),
        'Decrypt & Save'
      );
      assert.equal(
        formatDecryptActionLabel({
          isDecrypting: false,
          idleLabel: 'Decrypt & Download',
        }),
        'Decrypt & Download'
      );
    });

    it('formats verbose labels for list view across decrypt stages', () => {
      assert.equal(
        formatDecryptActionLabel({
          isDecrypting: true,
          stage: 'decrypting',
          compact: false,
        }),
        'Decrypting file...'
      );

      assert.equal(
        formatDecryptActionLabel({
          isDecrypting: true,
          stage: 'downloading',
          progress: { loaded: 512 * 1024, total: 2 * 1024 * 1024, percent: 25 },
          compact: false,
        }),
        'Downloading 25% · 512 KB / 2 MB'
      );

      assert.equal(
        formatDecryptActionLabel({
          isDecrypting: true,
          stage: 'downloading',
          progress: { loaded: 1024, total: 0, percent: null },
          compact: false,
        }),
        'Downloading 1 KB'
      );

      assert.equal(
        formatDecryptActionLabel({
          isDecrypting: true,
          stage: 'downloading',
          progress: null,
          compact: false,
        }),
        'Downloading 0 B'
      );
    });

    it('formats compact labels for grid view across decrypt stages', () => {
      assert.equal(
        formatDecryptActionLabel({
          isDecrypting: true,
          stage: 'decrypting',
          compact: true,
        }),
        'Decrypting...'
      );

      assert.equal(
        formatDecryptActionLabel({
          isDecrypting: true,
          stage: 'downloading',
          progress: { loaded: 512 * 1024, total: 2 * 1024 * 1024, percent: 25 },
          compact: true,
        }),
        '25%'
      );

      assert.equal(
        formatDecryptActionLabel({
          isDecrypting: true,
          stage: 'downloading',
          progress: { loaded: 1024, total: 0, percent: null },
          compact: true,
        }),
        'Downloading...'
      );
    });
  });

  describe('normalizeVaultSharePath and hasActiveShareLink', () => {
    it('normalizes slashes and strips leading or trailing separators', () => {
      assert.equal(normalizeVaultSharePath('/docs\\nested//file.pdf/'), 'docs/nested/file.pdf');
      assert.equal(normalizeVaultSharePath('///'), '');
    });

    it('matches normalized paths against activeLinkPaths and handles empty sets', () => {
      const activePaths = new Set(['photo.png', 'Design/assets/hero.png']);

      assert.equal(hasActiveShareLink(undefined, 'photo.png'), false);
      assert.equal(hasActiveShareLink(new Set(), 'photo.png'), false);
      assert.equal(hasActiveShareLink(activePaths, '///'), false);
      assert.equal(hasActiveShareLink(activePaths, 'photo.png'), true);
      assert.equal(hasActiveShareLink(activePaths, '/Design\\assets//hero.png/'), true);
      assert.equal(hasActiveShareLink(activePaths, 'Design/assets/other.png'), false);
    });
  });

  describe('getVaultItemSurfaceProps', () => {
    it('returns open-folder click and aria-label for directories with onOpenFolder', () => {
      let opened = false;
      const props = getVaultItemSurfaceProps({
        itemName: 'Photos',
        isDirectory: true,
        canPreview: true,
        onOpenFolder: () => {
          opened = true;
        },
        onPreview: () => {
          assert.fail('onPreview should not be selected for directories');
        },
      });

      assert.equal(props['aria-label'], 'Open folder Photos');
      assert.equal(typeof props.onClick, 'function');
      props.onClick?.();
      assert.equal(opened, true);
    });

    it('returns preview click and aria-label for previewable files', () => {
      let previewed = false;
      const props = getVaultItemSurfaceProps({
        itemName: 'report.pdf',
        isDirectory: false,
        canPreview: true,
        onPreview: () => {
          previewed = true;
        },
      });

      assert.equal(props['aria-label'], 'Preview report.pdf');
      assert.equal(typeof props.onClick, 'function');
      props.onClick?.();
      assert.equal(previewed, true);
    });

    it('returns empty props when item cannot be opened or previewed', () => {
      assert.deepEqual(
        getVaultItemSurfaceProps({
          itemName: 'archive.bin',
          isDirectory: false,
          canPreview: false,
          onPreview: () => {},
        }),
        {}
      );
      assert.deepEqual(
        getVaultItemSurfaceProps({
          itemName: 'Photos',
          isDirectory: true,
          canPreview: false,
        }),
        {}
      );
      assert.deepEqual(
        getVaultItemSurfaceProps({
          itemName: 'report.pdf',
          isDirectory: false,
          canPreview: true,
        }),
        {}
      );
    });
  });
});
