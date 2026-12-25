import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SUPPORTED_LOCALES, loadLocaleCatalog, translate } from '../src/i18n/locale.ts';
import type { PendingRoomDirectoryRemoval } from '../src/utils/roomDirectory.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendSrc = path.resolve(__dirname, '..', 'src');

describe('async confirmations and scoped undo invariants', () => {
  it('provides distinct Room Broadcast clear title, message, and scope keys across all 8 locales', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    for (const locale of SUPPORTED_LOCALES) {
      const title = translate(locale, 'chat.clearConfirm');
      const message = translate(locale, 'chat.clearBroadcastMessage');
      const scope = translate(locale, 'chat.clearBroadcastScope', { count: 14 });
      const offlinePending = translate(locale, 'roomDirectory.pendingRemovedOfflineFavorite', {
        name: 'MacBook Air',
      });
      const clipboardMsg = translate(locale, 'clipboard.clearConfirmUnpinned', { count: 7 });
      const clipboardDisabled = translate(locale, 'clipboard.clearDisabledWhileSearching');

      assert.notEqual(title, message, `${locale}: clear chat title and message must be distinct`);
      assert.ok(scope.includes('14'), `${locale}: broadcast scope must interpolate count`);
      assert.ok(
        offlinePending.includes('MacBook Air'),
        `${locale}: offline favorite pending removal label must interpolate device name`
      );
      assert.ok(
        clipboardMsg.includes('7'),
        `${locale}: clipboard clear confirmation must interpolate unpinned count`
      );
      assert.ok(clipboardDisabled.trim().length > 0);
    }

    assert.equal(translate('en', 'chat.clearConfirm'), 'Clear Room Broadcast?');
    assert.match(
      translate('en', 'chat.clearBroadcastMessage'),
      /Private direct messages stay intact/i
    );
  });

  it('does not emit a duplicate undo toast from useWebSocket removeRoomDirectoryEntry', () => {
    const wsSource = fs.readFileSync(path.join(frontendSrc, 'hooks', 'useWebSocket.ts'), 'utf8');
    const startIdx = wsSource.indexOf('const removeRoomDirectoryEntry = useCallback(');
    assert.ok(startIdx > 0, 'removeRoomDirectoryEntry should exist in useWebSocket.ts');
    const endIdx = wsSource.indexOf('const markServerStopped = useCallback(', startIdx);
    assert.ok(endIdx > startIdx, 'markServerStopped should follow removeRoomDirectoryEntry');
    const body = wsSource.slice(startIdx, endIdx);

    assert.equal(
      body.includes('showToast('),
      false,
      'removeRoomDirectoryEntry must not fire a duplicate undo toast; RoomDirectoryCard owns the inline undo strip'
    );
    assert.equal(
      body.includes('roomDirectory.toastRemovedWithUndo'),
      false,
      'removeRoomDirectoryEntry must not format a duplicate removal toast'
    );
  });

  it('supports PendingRoomDirectoryRemoval entries for both server-backed and local offline favorites', () => {
    const serverPending: PendingRoomDirectoryRemoval = {
      deviceId: 'dev_server',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'Pixel 9 Pro',
      os: 'Android',
      lastSeenAt: 1_700_000_000_000,
      isOnline: false,
    };
    const localPending: PendingRoomDirectoryRemoval = {
      deviceId: 'dev_local',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'MacBook Air',
      os: 'macOS',
      lastSeenAt: 1_700_000_000_000,
      isOnline: false,
      removalKind: 'offline-favorite',
    };

    assert.equal(serverPending.removalKind, undefined);
    assert.equal(localPending.removalKind, 'offline-favorite');
  });
});
