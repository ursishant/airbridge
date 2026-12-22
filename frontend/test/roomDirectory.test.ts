import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatLastSeen,
  getResolvedDeviceName,
  markRoomDirectoryOffline,
  partitionRoomDirectory,
  resolveNextRoomAlias,
  sanitizeAliasInput,
  type RoomDirectoryEntry,
} from '../src/utils/roomDirectory.ts';
import {
  SUPPORTED_LOCALES,
  loadLocaleCatalog,
} from '../src/i18n/locale.ts';

describe('roomDirectory frontend utilities', () => {
  it('resolves roomAlias ahead of lastKnownName and falls back safely', () => {
    assert.equal(getResolvedDeviceName({ roomAlias: 'Studio Mac', lastKnownName: 'MacBook' }), 'Studio Mac');
    assert.equal(getResolvedDeviceName({ roomAlias: '   ', lastKnownName: 'MacBook' }), 'MacBook');
    assert.equal(getResolvedDeviceName({ roomAlias: null, name: 'Pixel 9' }), 'Pixel 9');
    assert.equal(getResolvedDeviceName({}), 'Office Device');
  });

  it('sanitizes alias input by stripping control characters and capping to 40 chars', () => {
    assert.equal(sanitizeAliasInput('QA\x00 iPad\r\n'), 'QA iPad');
    assert.equal(sanitizeAliasInput('X'.repeat(60)), 'X'.repeat(40));
  });

  it('formats relative lastSeenAt timestamps cleanly', () => {
    const now = 1_700_000_000_000;
    assert.equal(formatLastSeen(now - 10_000, now), 'just now');
    assert.equal(formatLastSeen(now - 5 * 60_000, now), '5m ago');
    assert.equal(formatLastSeen(now - 3 * 3_600_000, now), '3h ago');
    assert.equal(formatLastSeen(now - 26 * 3_600_000, now), 'yesterday');
    assert.equal(formatLastSeen(now - 4 * 86_400_000, now), '4d ago');
  });

  it('partitions pinned and other devices with online peers first and offline sorted by lastSeenAt', () => {
    const now = 1_700_000_000_000;
    const entries: RoomDirectoryEntry[] = [
      {
        deviceId: 'self',
        roomAlias: 'My Host',
        isPinned: true,
        lastKnownName: 'Host Mac',
        os: 'macOS',
        lastSeenAt: now,
        isOnline: true,
      },
      {
        deviceId: 'pin_off',
        roomAlias: 'Lobby iPad',
        isPinned: true,
        lastKnownName: 'iPad',
        os: 'iOS',
        lastSeenAt: now - 3 * 3_600_000,
        isOnline: false,
      },
      {
        deviceId: 'pin_on_b',
        roomAlias: 'QA Pixel 9',
        isPinned: true,
        lastKnownName: 'Android Device',
        os: 'Android',
        lastSeenAt: now,
        isOnline: true,
      },
      {
        deviceId: 'pin_on_a',
        roomAlias: 'Conference Mac',
        isPinned: true,
        lastKnownName: 'MacBook',
        os: 'macOS',
        lastSeenAt: now,
        isOnline: true,
      },
      {
        deviceId: 'other_off',
        roomAlias: null,
        isPinned: false,
        lastKnownName: 'Guest iPhone',
        os: 'iOS',
        lastSeenAt: now - 26 * 3_600_000,
        isOnline: false,
      },
      {
        deviceId: 'other_on',
        roomAlias: null,
        isPinned: false,
        lastKnownName: 'Windows PC',
        os: 'Windows',
        lastSeenAt: now,
        isOnline: true,
      },
    ];

    const result = partitionRoomDirectory(entries, { excludeDeviceId: 'self' });
    assert.equal(result.onlineCount, 3);
    assert.equal(result.offlineCount, 2);
    assert.equal(result.totalCount, 5);
    assert.deepEqual(
      result.pinned.map((d) => d.deviceId),
      ['pin_on_a', 'pin_on_b', 'pin_off']
    );
    assert.deepEqual(
      result.others.map((d) => d.deviceId),
      ['other_on', 'other_off']
    );
  });

  it('clears roomAlias to null when draft is empty or matches lastKnownName', () => {
    assert.equal(resolveNextRoomAlias('', 'MacBook Pro'), null);
    assert.equal(resolveNextRoomAlias('   ', 'MacBook Pro'), null);
    assert.equal(resolveNextRoomAlias('MacBook Pro', 'MacBook Pro'), null);
    assert.equal(resolveNextRoomAlias('  MacBook Pro  ', 'MacBook Pro'), null);
    assert.equal(resolveNextRoomAlias('MacBook\x00 Pro', 'MacBook Pro'), null);
    assert.equal(resolveNextRoomAlias('Studio Mac', 'MacBook Pro'), 'Studio Mac');
    assert.equal(resolveNextRoomAlias('  Studio Mac  ', 'MacBook Pro'), 'Studio Mac');
    assert.equal(resolveNextRoomAlias('Custom Name', null), 'Custom Name');
  });

  it('marks all roomDirectory entries offline on disconnect without mutating metadata', () => {
    const now = 1_700_000_000_000;
    const entries: RoomDirectoryEntry[] = [
      {
        deviceId: 'dev_1',
        roomAlias: 'Studio Mac',
        isPinned: true,
        lastKnownName: 'MacBook',
        os: 'macOS',
        lastSeenAt: now - 10_000,
        isOnline: true,
      },
      {
        deviceId: 'dev_2',
        roomAlias: null,
        isPinned: false,
        lastKnownName: 'Pixel 9',
        os: 'Android',
        lastSeenAt: now - 60_000,
        isOnline: false,
      },
    ];

    const offline = markRoomDirectoryOffline(entries);
    assert.notEqual(offline, entries);
    assert.equal(offline[0].isOnline, false);
    assert.equal(offline[0].roomAlias, 'Studio Mac');
    assert.equal(offline[0].isPinned, true);
    assert.equal(offline[1].isOnline, false);
    assert.equal(entries[0].isOnline, true, 'original array must not be mutated');

    const partitioned = partitionRoomDirectory(offline);
    assert.equal(partitioned.onlineCount, 0);
    assert.equal(partitioned.offlineCount, 2);

    // Calling again on already-offline entries is a no-op returning the same reference
    assert.equal(markRoomDirectoryOffline(offline), offline);
    const empty: RoomDirectoryEntry[] = [];
    assert.equal(markRoomDirectoryOffline(empty), empty);
  });

  it('formats localized relative lastSeenAt timestamps across all 8 locales', async () => {
    const now = 1_700_000_000_000;
    const catalogs = Object.fromEntries(
      await Promise.all(
        SUPPORTED_LOCALES.map(async (locale) => [locale, await loadLocaleCatalog(locale)] as const)
      )
    );

    for (const locale of SUPPORTED_LOCALES) {
      const cat = catalogs[locale];
      assert.equal(formatLastSeen(0, now, locale), cat['roomDirectory.lastSeenRecently']);
      assert.equal(formatLastSeen(now - 10_000, now, locale), cat['roomDirectory.lastSeenJustNow']);
      assert.equal(
        formatLastSeen(now - 5 * 60_000, now, locale),
        cat['roomDirectory.lastSeenMinutesAgo'].replace('{count}', '5')
      );
      assert.equal(
        formatLastSeen(now - 3 * 3_600_000, now, locale),
        cat['roomDirectory.lastSeenHoursAgo'].replace('{count}', '3')
      );
      assert.equal(
        formatLastSeen(now - 26 * 3_600_000, now, locale),
        cat['roomDirectory.lastSeenYesterday']
      );
      assert.equal(
        formatLastSeen(now - 4 * 86_400_000, now, locale),
        cat['roomDirectory.lastSeenDaysAgo'].replace('{count}', '4')
      );

      if (locale !== 'en') {
        assert.notEqual(formatLastSeen(now - 10_000, now, locale), 'just now');
        assert.notEqual(formatLastSeen(now - 26 * 3_600_000, now, locale), 'yesterday');
      }
    }
  });
});
