const { createClipboardService } = require('./clipboardService');

async function deleteClipboardItem({
  stateStore,
  clipboardImageStore,
  broadcast,
  id,
  isHost,
  requesterId,
}) {
  const result = await createClipboardService({
    stateStore,
    clipboardImageStore,
    broadcast,
  }).deleteItem({ id, isHost, requesterId });
  if (!result.ok) {
    return { ok: false, status: result.status, error: result.error };
  }
  return { ok: true, id: result.id };
}

async function clearClipboardHistory({
  stateStore,
  clipboardImageStore,
  broadcast,
  isHost,
  includePinned = false,
}) {
  const result = await createClipboardService({
    stateStore,
    clipboardImageStore,
    broadcast,
  }).clearHistory({ isHost, includePinned });
  if (!result.ok) {
    return { ok: false, status: result.status, error: result.error };
  }
  return { ok: true, preservedPinned: result.preservedPinned };
}

module.exports = {
  deleteClipboardItem,
  clearClipboardHistory,
};
