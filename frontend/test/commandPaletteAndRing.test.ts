import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatRingToastMessage,
  getConnectedMobilePeers,
  resolveRingDeviceOs,
  shouldRingCurrentDevice,
} from '../src/utils/ringDevice.ts';
import {
  getVaultDownloadFilename,
  getVaultItemActionKinds,
  matchesPaletteSearch,
  shouldOpenVaultSubmenu,
  shouldPopPaletteView,
  shouldShowPingHostAction,
  shouldShowRingAllMobileAction,
} from '../src/utils/commandPalette.ts';
import { createPeerIdentityResolver } from '../src/hooks/usePeerIdentity.ts';

describe('ringDevice utilities & iOS/targetDeviceId matching', () => {
  it('classifies Android, iOS, macOS, and browser correctly', () => {
    assert.equal(resolveRingDeviceOs({ isAndroid: true, isIOS: false, isMac: false }), 'android');
    assert.equal(resolveRingDeviceOs({ isAndroid: false, isIOS: true, isMac: false }), 'ios');
    assert.equal(resolveRingDeviceOs({ isAndroid: false, isIOS: false, isMac: true }), 'mac');
    assert.equal(resolveRingDeviceOs({ isAndroid: false, isIOS: false, isMac: false }), 'browser');
  });

  it('matches targetDeviceId exclusively when provided', () => {
    assert.equal(
      shouldRingCurrentDevice({
        target: 'ios',
        targetDeviceId: 'dev-iphone-1',
        myDeviceId: 'dev-iphone-1',
        myRingOs: 'ios',
      }),
      true
    );

    // Another iOS device must NOT ring when targetDeviceId belongs to a different peer
    assert.equal(
      shouldRingCurrentDevice({
        target: 'ios',
        targetDeviceId: 'dev-iphone-1',
        myDeviceId: 'dev-ipad-2',
        myRingOs: 'ios',
      }),
      false
    );

    // Even target: 'all' must respect targetDeviceId when present
    assert.equal(
      shouldRingCurrentDevice({
        target: 'all',
        targetDeviceId: 'dev-pixel-1',
        myDeviceId: 'dev-iphone-1',
        myRingOs: 'ios',
      }),
      false
    );
  });

  it('rings both Android and iOS peers when target is mobile and no targetDeviceId is set', () => {
    assert.equal(
      shouldRingCurrentDevice({
        target: 'mobile',
        targetDeviceId: null,
        myDeviceId: 'dev-iphone-1',
        myRingOs: 'ios',
      }),
      true
    );
    assert.equal(
      shouldRingCurrentDevice({
        target: 'mobile',
        targetDeviceId: undefined,
        myDeviceId: 'dev-pixel-1',
        myRingOs: 'android',
      }),
      true
    );
    assert.equal(
      shouldRingCurrentDevice({
        target: 'mobile',
        myDeviceId: 'dev-mac-1',
        myRingOs: 'mac',
      }),
      false
    );
    assert.equal(
      shouldRingCurrentDevice({
        target: 'ios',
        myDeviceId: 'dev-iphone-1',
        myRingOs: 'ios',
      }),
      true
    );
    assert.equal(
      shouldRingCurrentDevice({
        target: 'all',
        myDeviceId: 'dev-browser-1',
        myRingOs: 'browser',
      }),
      true
    );
  });

  it('formats ring toast messages for targeted devices and broadcast targets', () => {
    assert.equal(formatRingToastMessage('ios', 'iPhone 15 Pro'), 'Ringing iPhone 15 Pro...');
    assert.equal(formatRingToastMessage('mobile'), 'Ringing mobile devices...');
    assert.equal(formatRingToastMessage('android'), 'Ringing Android Device...');
    assert.equal(formatRingToastMessage('ios'), 'Ringing iOS Device...');
    assert.equal(formatRingToastMessage('mac'), 'Ringing Host Device...');
    assert.equal(formatRingToastMessage('all'), 'Ringing all devices...');
  });

  it('filters connected mobile peers excluding self and desktop devices', () => {
    const devices = [
      { id: 'host-1', name: 'MacBook Pro', os: 'macOS' },
      { id: 'peer-ios', name: 'iPhone 16', os: 'iOS' },
      { id: 'peer-android', name: 'Pixel 9', os: 'Android' },
      { id: 'peer-win', name: 'Work PC', os: 'Windows' },
    ];
    assert.deepEqual(
      getConnectedMobilePeers(devices, 'host-1').map((d) => d.id),
      ['peer-ios', 'peer-android']
    );
    assert.deepEqual(
      getConnectedMobilePeers(devices, 'peer-ios').map((d) => d.id),
      ['peer-android']
    );
  });
});

describe('Command Palette sub-action & navigation helpers', () => {
  it('opens sub-menu for .abenc files with decrypt first and raw download second', () => {
    const encrypted = { name: 'secret-notes.pdf.abenc', size: 2048, path: '/api/download/secret-notes.pdf.abenc' };
    assert.equal(shouldOpenVaultSubmenu(encrypted), true);
    assert.deepEqual(getVaultItemActionKinds(encrypted), ['decrypt', 'download-raw']);
    assert.equal(getVaultDownloadFilename(encrypted), 'secret-notes.pdf.abenc');
  });

  it('opens sub-menu for folders with browse first and .zip download second', () => {
    const folder = { name: 'DesignAssets', size: 12000, path: '/api/download/DesignAssets', isDirectory: true };
    assert.equal(shouldOpenVaultSubmenu(folder), true);
    assert.deepEqual(getVaultItemActionKinds(folder), ['browse-folder', 'download-zip']);
    assert.equal(getVaultDownloadFilename(folder), 'DesignAssets.zip');
  });

  it('offers download and preview for previewable files, and direct download for non-previewable files', () => {
    const image = { name: 'mockup.png', size: 4096, path: '/api/download/mockup.png' };
    assert.equal(shouldOpenVaultSubmenu(image), true);
    assert.deepEqual(getVaultItemActionKinds(image), ['download', 'preview']);

    const archive = { name: 'backup.tar.gz', size: 8192, path: '/api/download/backup.tar.gz' };
    assert.equal(shouldOpenVaultSubmenu(archive), false);
    assert.deepEqual(getVaultItemActionKinds(archive), ['download']);
  });

  it('pops sub-view on Backspace only when in a sub-view with an empty query', () => {
    assert.equal(shouldPopPaletteView({ kind: 'root' }, ''), false);
    assert.equal(shouldPopPaletteView({ kind: 'ring-picker' }, ''), true);
    assert.equal(shouldPopPaletteView({ kind: 'ring-picker' }, 'iph'), false);
    assert.equal(
      shouldPopPaletteView(
        { kind: 'vault-item', file: { name: 'a.abenc', size: 10, path: '/api/download/a.abenc' } },
        ''
      ),
      true
    );
  });

  it('guards Ping Host for host sessions and Ring all mobile devices when no mobile peers are online', () => {
    assert.equal(shouldShowPingHostAction(true), false);
    assert.equal(shouldShowPingHostAction(false), true);

    assert.equal(shouldShowRingAllMobileAction(0), false);
    assert.equal(shouldShowRingAllMobileAction(1), true);
    assert.equal(shouldShowRingAllMobileAction(3), true);
  });

  it('matches command palette queries across nicknames, room aliases, and raw device names', () => {
    assert.equal(matchesPaletteSearch('', ['iPhone']), true);
    assert.equal(matchesPaletteSearch('maya', ["Maya's iPhone", 'iPhone', 'Studio Phone']), true);
    assert.equal(matchesPaletteSearch('studio', ["Maya's iPhone", 'iPhone', 'Studio Phone']), true);
    assert.equal(matchesPaletteSearch('iphone', ["Maya's iPhone", 'iPhone', 'Studio Phone']), true);
    assert.equal(matchesPaletteSearch('pixel', ["Maya's iPhone", 'iPhone', 'Studio Phone']), false);
  });

  it('resolves peer labels and favorite ordering via createPeerIdentityResolver with legacy fallback', () => {
    const resolver = createPeerIdentityResolver({
      peerPreferences: {
        'dev-ios': {
          deviceId: 'dev-ios',
          isFavorite: true,
          nickname: "Maya's Phone",
          lastKnownName: 'iPhone',
          lastKnownOs: 'iOS',
          pinnedAt: 100,
          lastSeenAt: 2000,
        },
      },
      roomDirectory: [
        {
          deviceId: 'dev-android',
          lastKnownName: 'Pixel 9',
          roomAlias: 'QA Android',
          os: 'Android',
          isOnline: true,
          isPinned: false,
          lastSeenAt: 1500,
        },
      ],
      devices: [
        { id: 'dev-android', name: 'Pixel 9' },
        { id: 'dev-ios', name: 'iPhone' },
      ],
    });

    assert.equal(resolver.resolvePeerById('dev-ios', 'iPhone').displayName, "Maya's Phone");
    assert.equal(resolver.resolvePeerById('dev-android', 'Pixel 9').displayName, 'QA Android');
    // Legacy record without deviceId falls back cleanly to raw from string
    assert.equal(resolver.resolvePeerById(undefined, 'Legacy Mac').displayName, 'Legacy Mac');
    assert.equal(resolver.resolvePeerById('', 'Legacy Mac').displayName, 'Legacy Mac');

    const sorted = resolver.sortPeers([
      { id: 'dev-android', name: 'Pixel 9' },
      { id: 'dev-ios', name: 'iPhone' },
    ]);
    assert.deepEqual(
      sorted.map((d) => d.id),
      ['dev-ios', 'dev-android']
    );
  });
});
