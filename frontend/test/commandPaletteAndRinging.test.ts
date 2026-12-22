import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  dispatchCommandPaletteVaultSelection,
  extractOfficeSecurityErrorMessage,
  getVaultCommandAction,
  getVaultDownloadTarget,
  shouldIncludeSecurityCommand,
  type VaultCommandFile,
  type VaultDownloadTarget,
} from '../src/utils/commandPalette.ts';
import {
  getRingToastMessage,
  resolveRingClientOs,
  shouldRingForTarget,
} from '../src/utils/ringDevice.ts';

describe('Command Palette Vault selection routing', () => {
  it('routes encrypted .abenc files to decryption instead of direct download', () => {
    const encryptedFile: VaultCommandFile = {
      name: 'quarterly-report.pdf.abenc',
      path: '/api/download/quarterly-report.pdf.abenc',
      size: 4096,
      isDirectory: false,
    };

    const openedFolders: VaultCommandFile[] = [];
    const decryptedTargets: Array<{ path: string; name: string; size: number }> = [];
    const downloads: VaultDownloadTarget[] = [];

    assert.equal(getVaultCommandAction(encryptedFile), 'decrypt');

    const action = dispatchCommandPaletteVaultSelection(encryptedFile, {
      onOpenFolder: (f) => openedFolders.push(f),
      onDecryptFile: (t) => decryptedTargets.push(t),
      onDownloadFile: (d) => downloads.push(d),
    });

    assert.equal(action, 'decrypt');
    assert.deepEqual(decryptedTargets, [
      {
        path: '/api/download/quarterly-report.pdf.abenc',
        name: 'quarterly-report.pdf.abenc',
        size: 4096,
      },
    ]);
    assert.equal(openedFolders.length, 0);
    assert.equal(downloads.length, 0);
  });

  it('routes folders to folder browser and appends .zip for direct folder downloads', () => {
    const folder: VaultCommandFile = {
      name: 'Design_Assets',
      path: '/api/download/Design_Assets',
      size: 102400,
      isDirectory: true,
      fileCount: 12,
    };

    const openedFolders: VaultCommandFile[] = [];
    const decryptedTargets: Array<{ path: string; name: string; size: number }> = [];
    const downloads: VaultDownloadTarget[] = [];

    assert.equal(getVaultCommandAction(folder), 'folder');

    const action = dispatchCommandPaletteVaultSelection(folder, {
      onOpenFolder: (f) => openedFolders.push(f),
      onDecryptFile: (t) => decryptedTargets.push(t),
      onDownloadFile: (d) => downloads.push(d),
    });

    assert.equal(action, 'folder');
    assert.deepEqual(openedFolders, [folder]);
    assert.equal(decryptedTargets.length, 0);
    assert.equal(downloads.length, 0);

    assert.deepEqual(getVaultDownloadTarget(folder), {
      path: '/api/download/Design_Assets',
      filename: 'Design_Assets.zip',
      fileSize: 102400,
      trackingKey: 'Design_Assets.zip',
    });
  });

  it('treats directories ending with .abenc as folders rather than encrypted files', () => {
    const weirdFolder: VaultCommandFile = {
      name: 'backups.abenc',
      path: '/api/download/backups.abenc',
      size: 2048,
      isDirectory: true,
    };
    assert.equal(getVaultCommandAction(weirdFolder), 'folder');
    assert.equal(getVaultDownloadTarget(weirdFolder).filename, 'backups.abenc.zip');
  });

  it('routes standard files directly to download with matching filename and trackingKey', () => {
    const standardFile: VaultCommandFile = {
      name: 'notes.txt',
      path: '/api/download/notes.txt',
      size: 512,
      isDirectory: false,
    };

    const downloads: VaultDownloadTarget[] = [];
    const action = dispatchCommandPaletteVaultSelection(standardFile, {
      onOpenFolder: () => {
        throw new Error('Should not open folder for standard file');
      },
      onDecryptFile: () => {
        throw new Error('Should not decrypt standard file');
      },
      onDownloadFile: (d) => downloads.push(d),
    });

    assert.equal(action, 'download');
    assert.deepEqual(downloads, [
      {
        path: '/api/download/notes.txt',
        filename: 'notes.txt',
        fileSize: 512,
        trackingKey: 'notes.txt',
      },
    ]);
  });
});

describe('Non-host Office Security gating and error handling', () => {
  it('omits security command for non-host peers and includes it for hosts', () => {
    assert.equal(shouldIncludeSecurityCommand(false), false);
    assert.equal(shouldIncludeSecurityCommand(undefined), false);
    assert.equal(shouldIncludeSecurityCommand(true), true);
  });

  it('extracts error messages from Office Security API responses including HTTP 403', () => {
    assert.equal(
      extractOfficeSecurityErrorMessage(403, {
        error: 'Only the host machine can configure office security',
      }),
      'Only the host machine can configure office security'
    );
    assert.equal(
      extractOfficeSecurityErrorMessage(403, null),
      'Only the host machine can configure office security'
    );
    assert.equal(
      extractOfficeSecurityErrorMessage(500, { message: 'Disk full' }),
      'Disk full'
    );
    assert.equal(
      extractOfficeSecurityErrorMessage(500, null),
      'Failed to update office security'
    );
  });

  it('wires isHost gating in CommandPaletteModal, OfficeSecuritySettingsModal, and RoomDashboardApp', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const srcDir = path.resolve(testDir, '../src');

    const paletteSrc = fs.readFileSync(
      path.join(srcDir, 'components/CommandPaletteModal.tsx'),
      'utf8'
    );
    assert.ok(paletteSrc.includes('shouldIncludeSecurityCommand(isHost)'));
    assert.ok(paletteSrc.includes('files.slice(0, 12)'));
    assert.ok(paletteSrc.includes('getVaultCommandAction(f)'));

    const securityModalSrc = fs.readFileSync(
      path.join(srcDir, 'components/OfficeSecuritySettingsModal.tsx'),
      'utf8'
    );
    assert.ok(securityModalSrc.includes('disabled={!isHost}'));
    assert.ok(securityModalSrc.includes("t('officeSecurity.hostOnlyNotice')"));

    const appSrc = fs.readFileSync(path.join(srcDir, 'RoomDashboardApp.tsx'), 'utf8');
    assert.ok(appSrc.includes('isHost={Boolean(serverInfo?.isHost)}'));
    assert.ok(!appSrc.includes("ringDevice('android')"));

    const chatSrc = fs.readFileSync(path.join(srcDir, 'components/PeerChat.tsx'), 'utf8');
    assert.ok(chatSrc.includes("onRingDevice('mobile')"));
    assert.ok(!chatSrc.includes("onRingDevice('android')"));
  });
});

describe('Android and iOS ring_device handling', () => {
  it('classifies iOS, Android, macOS, and browser clients distinctly', () => {
    assert.equal(resolveRingClientOs({ isAndroid: true, isIOS: false, isMac: false }), 'android');
    assert.equal(resolveRingClientOs({ isAndroid: false, isIOS: true, isMac: false }), 'ios');
    assert.equal(resolveRingClientOs({ isAndroid: false, isIOS: false, isMac: true }), 'mac');
    assert.equal(resolveRingClientOs({ isAndroid: false, isIOS: false, isMac: false }), 'browser');
  });

  it('rings both Android and iOS peers when target is mobile while preserving legacy targets', () => {
    assert.equal(shouldRingForTarget('mobile', 'android'), true);
    assert.equal(shouldRingForTarget('mobile', 'ios'), true);
    assert.equal(shouldRingForTarget('mobile', 'mac'), false);
    assert.equal(shouldRingForTarget('mobile', 'browser'), false);

    assert.equal(shouldRingForTarget('android', 'android'), true);
    assert.equal(shouldRingForTarget('android', 'ios'), false);
    assert.equal(shouldRingForTarget('ios', 'ios'), true);
    assert.equal(shouldRingForTarget('ios', 'android'), false);
    assert.equal(shouldRingForTarget('mac', 'mac'), true);
    assert.equal(shouldRingForTarget('mac', 'ios'), false);

    assert.equal(shouldRingForTarget('all', 'android'), true);
    assert.equal(shouldRingForTarget('all', 'ios'), true);
    assert.equal(shouldRingForTarget('all', 'mac'), true);
    assert.equal(shouldRingForTarget('all', 'browser'), true);

    assert.equal(shouldRingForTarget(undefined, 'ios'), false);
    assert.equal(shouldRingForTarget(null, 'android'), false);
  });

  it('formats platform-neutral toast for mobile target and preserves specific target messages', () => {
    assert.equal(getRingToastMessage('mobile'), 'Ringing mobile devices...');
    assert.equal(getRingToastMessage('android'), 'Ringing Android Device...');
    assert.equal(getRingToastMessage('ios'), 'Ringing iOS Device...');
    assert.equal(getRingToastMessage('mac'), 'Ringing Host Device...');
    assert.equal(getRingToastMessage('all'), 'Ringing all devices...');
  });
});
