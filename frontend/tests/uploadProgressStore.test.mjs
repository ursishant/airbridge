import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

async function loadStore() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });
  const mod = await server.ssrLoadModule('/src/stores/uploadProgressStore.ts');
  return { mod, close: () => server.close() };
}

test('uploadProgressStore maintains referential stability and notifies listeners on lifecycle transitions', async (t) => {
  const { mod, close } = await loadStore();
  t.after(async () => {
    mod.uploadProgressStore.finishUpload();
    await close();
  });

  const { uploadProgressStore } = mod;

  // 1. Idle snapshot is referentially stable
  const idle1 = uploadProgressStore.getSnapshot();
  const idle2 = uploadProgressStore.getSnapshot();
  assert.strictEqual(idle1, idle2);
  assert.equal(idle1.isUploading, false);
  assert.equal(idle1.uploadProgress, 0);
  assert.equal(idle1.uploadProgressInfo, null);

  let notifications = 0;
  const unsubscribe = uploadProgressStore.subscribe(() => {
    notifications++;
  });

  // 2. Redundant finishUpload while idle does not notify or allocate
  uploadProgressStore.finishUpload();
  assert.equal(notifications, 0);
  assert.strictEqual(uploadProgressStore.getSnapshot(), idle1);

  // 3. startUpload transitions state and notifies once
  const initialInfo = {
    percent: 5,
    currentFileName: 'movie.mp4',
    fileIndex: 1,
    totalFiles: 3,
  };
  uploadProgressStore.startUpload(initialInfo);
  assert.equal(notifications, 1);
  const startedSnap = uploadProgressStore.getSnapshot();
  assert.strictEqual(startedSnap, uploadProgressStore.getSnapshot());
  assert.equal(startedSnap.isUploading, true);
  assert.equal(startedSnap.uploadProgress, 5);
  assert.deepEqual(startedSnap.uploadProgressInfo, initialInfo);

  // 4. updateUploadProgress updates snapshot and notifies
  const progressInfo = {
    percent: 42,
    currentFileName: 'movie.mp4 (6 parallel chunks)',
    fileIndex: 1,
    totalFiles: 3,
    speedMBs: 84.5,
    elapsedSecs: 1.2,
    etaSecs: 1.6,
  };
  uploadProgressStore.updateUploadProgress(progressInfo);
  assert.equal(notifications, 2);
  const midSnap = uploadProgressStore.getSnapshot();
  assert.notStrictEqual(midSnap, startedSnap);
  assert.equal(midSnap.isUploading, true);
  assert.equal(midSnap.uploadProgress, 42);
  assert.deepEqual(midSnap.uploadProgressInfo, progressInfo);

  // 5. Identical updateUploadProgress is a no-op (referential stability preserved)
  uploadProgressStore.updateUploadProgress({ ...progressInfo });
  assert.equal(notifications, 2);
  assert.strictEqual(uploadProgressStore.getSnapshot(), midSnap);

  // 6. finishUpload resets cleanly after success
  uploadProgressStore.finishUpload();
  assert.equal(notifications, 3);
  const doneSnap = uploadProgressStore.getSnapshot();
  assert.strictEqual(doneSnap, idle1);
  assert.equal(doneSnap.isUploading, false);
  assert.equal(doneSnap.uploadProgress, 0);
  assert.equal(doneSnap.uploadProgressInfo, null);

  // 7. Simulated error path resets cleanly too
  uploadProgressStore.startUpload(initialInfo);
  assert.equal(notifications, 4);
  try {
    throw new Error('Network error');
  } catch {
    uploadProgressStore.finishUpload();
  }
  assert.equal(notifications, 5);
  assert.strictEqual(uploadProgressStore.getSnapshot(), idle1);

  // 8. Unsubscribe stops further notifications
  unsubscribe();
  uploadProgressStore.startUpload(initialInfo);
  uploadProgressStore.finishUpload();
  assert.equal(notifications, 5);
});
