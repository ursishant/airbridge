function createClipboardService({
  stateStore,
  clipboardImageStore,
  broadcast,
}) {
  async function deleteItem({ id: rawId, isHost = false, requesterId = '' }) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_ID',
        error: 'Clipboard item ID is required',
      };
    }

    const state = stateStore.getState();
    const history = Array.isArray(state?.clipboardHistory)
      ? state.clipboardHistory
      : [];
    const target = history.find((c) => c && c.id === id);
    if (!target) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        error: 'Clipboard item not found',
      };
    }

    const isOriginalSender = Boolean(
      requesterId && target.fromId && requesterId === target.fromId,
    );
    if (!isHost && !isOriginalSender) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        error:
          'Only the host or original sender can delete this clipboard item',
      };
    }

    await stateStore.recordClipboardDelete(id);
    if (clipboardImageStore && target.kind === 'image') {
      await clipboardImageStore.pruneToItems(
        stateStore.getState().clipboardHistory,
      );
    }
    broadcast({ type: 'clipboard_delete', id });
    return { ok: true, status: 200, id };
  }

  async function clearHistory({ isHost = false, includePinned = false } = {}) {
    if (!isHost) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        error: 'Only the host machine can clear clipboard history',
      };
    }

    const shouldIncludePinned = Boolean(includePinned);
    await stateStore.recordClipboardClear({
      includePinned: shouldIncludePinned,
    });
    if (clipboardImageStore) {
      if (shouldIncludePinned) {
        await clipboardImageStore.clearAll();
      } else {
        await clipboardImageStore.pruneToItems(
          stateStore.getState().clipboardHistory,
        );
      }
    }

    const preservedPinned = !shouldIncludePinned;
    broadcast({
      type: 'clipboard_cleared',
      preservedPinned,
    });
    return { ok: true, status: 200, preservedPinned };
  }

  return {
    deleteItem,
    clearHistory,
  };
}

module.exports = {
  createClipboardService,
};
