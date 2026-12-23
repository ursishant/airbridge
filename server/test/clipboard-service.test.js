const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createClipboardService } = require('../lib/clipboardService');

function createMockDeps(initialItems = []) {
  let clipboardHistory = initialItems.map((item) => ({ ...item }));
  const deletedIds = [];
  const clearCalls = [];
  const prunedSnapshots = [];
  let clearAllCount = 0;
  const broadcasts = [];

  const stateStore = {
    getState: () => ({ clipboardHistory }),
    recordClipboardDelete: async (id) => {
      deletedIds.push(id);
      clipboardHistory = clipboardHistory.filter((item) => item.id !== id);
    },
    recordClipboardClear: async (options) => {
      clearCalls.push(options);
      if (options && options.includePinned) {
        clipboardHistory = [];
      } else {
        clipboardHistory = clipboardHistory.filter((item) => item.pinned);
      }
    },
  };

  const clipboardImageStore = {
    pruneToItems: async (items) => {
      prunedSnapshots.push(items.map((item) => item.id));
    },
    clearAll: async () => {
      clearAllCount += 1;
    },
  };

  const broadcast = (message) => {
    broadcasts.push(message);
  };

  return {
    stateStore,
    clipboardImageStore,
    broadcast,
    deletedIds,
    clearCalls,
    prunedSnapshots,
    broadcasts,
    getClearAllCount: () => clearAllCount,
    getHistory: () => clipboardHistory,
  };
}

describe('createClipboardService', () => {
  describe('deleteItem', () => {
    it('returns 400 when id is missing or whitespace', async () => {
      const deps = createMockDeps([{ id: 'clip_1', kind: 'text', text: 'hi' }]);
      const service = createClipboardService(deps);

      const empty = await service.deleteItem({ id: '', isHost: true });
      assert.deepEqual(empty, {
        ok: false,
        status: 400,
        code: 'INVALID_ID',
        error: 'Clipboard item ID is required',
      });

      const spaces = await service.deleteItem({ id: '   ', isHost: true });
      assert.equal(spaces.ok, false);
      assert.equal(spaces.status, 400);
      assert.equal(deps.deletedIds.length, 0);
      assert.equal(deps.broadcasts.length, 0);
    });

    it('returns 404 when item does not exist', async () => {
      const deps = createMockDeps([{ id: 'clip_1', kind: 'text', text: 'hi' }]);
      const service = createClipboardService(deps);

      const res = await service.deleteItem({
        id: 'clip_missing',
        isHost: true,
      });
      assert.deepEqual(res, {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        error: 'Clipboard item not found',
      });
      assert.equal(deps.deletedIds.length, 0);
      assert.equal(deps.broadcasts.length, 0);
    });

    it('returns 403 when non-host requester is not the original sender', async () => {
      const deps = createMockDeps([
        { id: 'clip_1', kind: 'text', text: 'hi', fromId: 'peer-a' },
      ]);
      const service = createClipboardService(deps);

      const res = await service.deleteItem({
        id: 'clip_1',
        isHost: false,
        requesterId: 'peer-b',
      });
      assert.deepEqual(res, {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        error:
          'Only the host or original sender can delete this clipboard item',
      });
      assert.equal(deps.deletedIds.length, 0);
      assert.equal(deps.broadcasts.length, 0);
    });

    it('allows original sender to delete text item without pruning images', async () => {
      const deps = createMockDeps([
        { id: 'clip_1', kind: 'text', text: 'hi', fromId: 'peer-a' },
      ]);
      const service = createClipboardService(deps);

      const res = await service.deleteItem({
        id: '  clip_1  ',
        isHost: false,
        requesterId: 'peer-a',
      });
      assert.deepEqual(res, { ok: true, status: 200, id: 'clip_1' });
      assert.deepEqual(deps.deletedIds, ['clip_1']);
      assert.deepEqual(deps.prunedSnapshots, []);
      assert.deepEqual(deps.broadcasts, [
        { type: 'clipboard_delete', id: 'clip_1' },
      ]);
    });

    it('allows host to delete image item and prunes clipboard image store', async () => {
      const deps = createMockDeps([
        { id: 'clip_img', kind: 'image', fromId: 'peer-a' },
        { id: 'clip_keep', kind: 'text', text: 'stay', fromId: 'peer-a' },
      ]);
      const service = createClipboardService(deps);

      const res = await service.deleteItem({
        id: 'clip_img',
        isHost: true,
        requesterId: 'host',
      });
      assert.deepEqual(res, { ok: true, status: 200, id: 'clip_img' });
      assert.deepEqual(deps.deletedIds, ['clip_img']);
      assert.deepEqual(deps.prunedSnapshots, [['clip_keep']]);
      assert.deepEqual(deps.broadcasts, [
        { type: 'clipboard_delete', id: 'clip_img' },
      ]);
    });

    it('succeeds when clipboardImageStore is omitted', async () => {
      const deps = createMockDeps([
        { id: 'clip_img', kind: 'image', fromId: 'peer-a' },
      ]);
      const service = createClipboardService({
        stateStore: deps.stateStore,
        clipboardImageStore: null,
        broadcast: deps.broadcast,
      });

      const res = await service.deleteItem({ id: 'clip_img', isHost: true });
      assert.deepEqual(res, { ok: true, status: 200, id: 'clip_img' });
      assert.deepEqual(deps.broadcasts, [
        { type: 'clipboard_delete', id: 'clip_img' },
      ]);
    });
  });

  describe('clearHistory', () => {
    it('rejects non-host callers with 403', async () => {
      const deps = createMockDeps([{ id: 'clip_1', kind: 'text' }]);
      const service = createClipboardService(deps);

      const res = await service.clearHistory({ isHost: false });
      assert.deepEqual(res, {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        error: 'Only the host machine can clear clipboard history',
      });
      assert.equal(deps.clearCalls.length, 0);
      assert.equal(deps.broadcasts.length, 0);
    });

    it('preserves pinned items and prunes images by default', async () => {
      const deps = createMockDeps([
        { id: 'clip_pinned', kind: 'image', pinned: true },
        { id: 'clip_regular', kind: 'image', pinned: false },
      ]);
      const service = createClipboardService(deps);

      const res = await service.clearHistory({
        isHost: true,
        includePinned: false,
      });
      assert.deepEqual(res, {
        ok: true,
        status: 200,
        preservedPinned: true,
      });
      assert.deepEqual(deps.clearCalls, [{ includePinned: false }]);
      assert.equal(deps.getClearAllCount(), 0);
      assert.deepEqual(deps.prunedSnapshots, [['clip_pinned']]);
      assert.deepEqual(deps.broadcasts, [
        { type: 'clipboard_cleared', preservedPinned: true },
      ]);
    });

    it('clears pinned items and calls clearAll when includePinned is true', async () => {
      const deps = createMockDeps([
        { id: 'clip_pinned', kind: 'image', pinned: true },
        { id: 'clip_regular', kind: 'text', pinned: false },
      ]);
      const service = createClipboardService(deps);

      const res = await service.clearHistory({
        isHost: true,
        includePinned: true,
      });
      assert.deepEqual(res, {
        ok: true,
        status: 200,
        preservedPinned: false,
      });
      assert.deepEqual(deps.clearCalls, [{ includePinned: true }]);
      assert.equal(deps.getClearAllCount(), 1);
      assert.deepEqual(deps.prunedSnapshots, []);
      assert.deepEqual(deps.broadcasts, [
        { type: 'clipboard_cleared', preservedPinned: false },
      ]);
    });
  });
});
