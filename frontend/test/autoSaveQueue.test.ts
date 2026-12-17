import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_SAVE_STAGGER_MS,
  createAutoSaveQueueController,
  isSelfUploadedFile,
} from '../src/utils/autoSaveQueue.ts';

describe('Auto-Save Drops Queue & Sender Identity', () => {
  it('suppresses self-uploads by senderDeviceId for default-named clients with zero downloads', async () => {
    const downloaded: string[] = [];
    const controller = createAutoSaveQueueController({
      getMyDeviceId: () => 'dev_default_mac_1',
      getDeviceName: () => 'MacBook',
      getMobileTurboParallel: () => false,
      staggerMs: 0,
      downloadItem: async ({ item }) => {
        downloaded.push(item.name);
        return { success: true, mode: 'native' };
      },
    });

    const count = controller.enqueue({
      sender: 'MacBook',
      senderDeviceId: 'dev_default_mac_1',
      files: [
        { name: 'one.jpg', path: '/api/files/one.jpg', size: 100, uploadedAt: 1001 },
        { name: 'two.jpg', path: '/api/files/two.jpg', size: 200, uploadedAt: 1002 },
        { name: 'three.jpg', path: '/api/files/three.jpg', size: 300, uploadedAt: 1003 },
      ],
    });

    await controller.whenIdle();
    assert.equal(count, 0);
    assert.deepEqual(downloaded, []);
  });

  it('downloads all files in FIFO order for a same-named peer with a different device ID', async () => {
    const senderDownloads: string[] = [];
    const receiverDownloads: string[] = [];
    const sleepCalls: number[] = [];

    const senderController = createAutoSaveQueueController({
      getMyDeviceId: () => 'dev_mac_sender',
      getDeviceName: () => 'MacBook',
      getMobileTurboParallel: () => false,
      downloadItem: async ({ item }) => {
        senderDownloads.push(item.name);
        return { success: true, mode: 'native' };
      },
      sleep: async () => {},
    });

    const receiverController = createAutoSaveQueueController({
      getMyDeviceId: () => 'dev_mac_receiver',
      getDeviceName: () => 'MacBook',
      getMobileTurboParallel: () => false,
      downloadItem: async ({ item, skipFilePicker }) => {
        assert.equal(skipFilePicker, true);
        receiverDownloads.push(item.name);
        return { success: true, mode: 'native' };
      },
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const payload = {
      sender: 'MacBook',
      senderDeviceId: 'dev_mac_sender',
      files: [
        { name: 'photo1.jpg', path: '/api/files/photo1.jpg', size: 1000, uploadedAt: 2001 },
        { name: 'photo2.jpg', path: '/api/files/photo2.jpg', size: 2000, uploadedAt: 2002 },
        { name: 'photo3.jpg', path: '/api/files/photo3.jpg', size: 3000, uploadedAt: 2003 },
      ],
    };

    senderController.enqueue(payload);
    receiverController.enqueue(payload);

    await Promise.all([senderController.whenIdle(), receiverController.whenIdle()]);

    assert.deepEqual(senderDownloads, []);
    assert.deepEqual(receiverDownloads, ['photo1.jpg', 'photo2.jpg', 'photo3.jpg']);
    assert.deepEqual(sleepCalls, [AUTO_SAVE_STAGGER_MS, AUTO_SAVE_STAGGER_MS]);
  });

  it('falls back to case-insensitive deviceName matching only when senderDeviceId is absent', () => {
    assert.equal(
      isSelfUploadedFile({ name: 'a.txt', path: '/api/files/a.txt' }, undefined, 'macbook', 'dev_1', 'MacBook'),
      true
    );
    assert.equal(
      isSelfUploadedFile({ name: 'a.txt', path: '/api/files/a.txt' }, undefined, 'iPhone', 'dev_1', 'MacBook'),
      false
    );
    // When senderDeviceId IS present and differs, same name is NOT treated as self-upload
    assert.equal(
      isSelfUploadedFile({ name: 'a.txt', path: '/api/files/a.txt' }, 'dev_2', 'MacBook', 'dev_1', 'MacBook'),
      false
    );
  });

  it('deduplicates overlapping broadcasts by file path and upload timestamp within the dedupe window', async () => {
    let clock = 10_000;
    const downloaded: string[] = [];

    const controller = createAutoSaveQueueController({
      getMyDeviceId: () => 'dev_receiver',
      getDeviceName: () => 'Receiver',
      getMobileTurboParallel: () => false,
      now: () => clock,
      dedupeWindowMs: 30_000,
      staggerMs: 0,
      downloadItem: async ({ item }) => {
        downloaded.push(`${item.name}@${item.uploadedAt}`);
        return { success: true, mode: 'native' };
      },
    });

    const firstEvent = {
      sender: 'Sender',
      senderDeviceId: 'dev_sender',
      files: [
        { name: 'doc.pdf', path: '/api/files/doc.pdf', size: 500, uploadedAt: 5555 },
      ],
    };

    assert.equal(controller.enqueue(firstEvent), 1);
    // Immediate duplicate (reconnect / overlapping broadcast)
    assert.equal(controller.enqueue(firstEvent), 0);
    await controller.whenIdle();

    // Same path with a NEW uploadedAt timestamp should be downloaded
    assert.equal(
      controller.enqueue({
        sender: 'Sender',
        senderDeviceId: 'dev_sender',
        files: [
          { name: 'doc.pdf', path: '/api/files/doc.pdf', size: 500, uploadedAt: 6666 },
        ],
      }),
      1
    );
    await controller.whenIdle();

    // After dedupe window expires, original key is pruned
    clock += 31_000;
    assert.equal(controller.enqueue(firstEvent), 1);
    await controller.whenIdle();

    assert.deepEqual(downloaded, ['doc.pdf@5555', 'doc.pdf@6666', 'doc.pdf@5555']);
  });

  it('reads live mobileTurboParallel without stale closures on subsequent queued files', async () => {
    let mobileTurbo = false;
    const observedTurbo: Array<{ name: string; turbo: boolean }> = [];

    const controller = createAutoSaveQueueController({
      getMyDeviceId: () => 'dev_receiver',
      getDeviceName: () => 'Android Phone',
      getMobileTurboParallel: () => mobileTurbo,
      staggerMs: 0,
      downloadItem: async ({ item, mobileTurboParallel }) => {
        observedTurbo.push({ name: item.name, turbo: mobileTurboParallel });
        if (item.name === 'first.mp4') {
          // User toggles Turbo 4x ON while first file is downloading
          mobileTurbo = true;
        }
        return { success: true, mode: 'parallel' };
      },
    });

    controller.enqueue({
      sender: 'MacBook',
      senderDeviceId: 'dev_mac',
      files: [
        { name: 'first.mp4', path: '/api/files/first.mp4', size: 10_000_000, uploadedAt: 7001 },
        { name: 'second.mp4', path: '/api/files/second.mp4', size: 10_000_000, uploadedAt: 7002 },
      ],
    });

    await controller.whenIdle();
    assert.deepEqual(observedTurbo, [
      { name: 'first.mp4', turbo: false },
      { name: 'second.mp4', turbo: true },
    ]);
  });

  it('continues draining remaining files when one download fails and stays active across tab switches', async () => {
    const eventTarget = new EventTarget();
    const downloaded: string[] = [];
    let activeTab: 'files' | 'clipboard' | 'chat' = 'files';

    const controller = createAutoSaveQueueController({
      getMyDeviceId: () => 'dev_receiver',
      getDeviceName: () => 'Receiver',
      getMobileTurboParallel: () => false,
      staggerMs: 0,
      downloadItem: async ({ item }) => {
        if (item.name === 'bad.bin') {
          throw new Error('simulated network glitch');
        }
        downloaded.push(`${activeTab}:${item.name}`);
        return { success: true, mode: 'native' };
      },
    });

    // App-level listener remains attached regardless of activeTab changes
    const onArrived = (ev: Event) => {
      const detail = (ev as CustomEvent).detail;
      controller.enqueue(detail);
    };
    eventTarget.addEventListener('airbridge_files_arrived', onArrived);

    // Switch away from Transfer tab to Clipboard, then Chat
    activeTab = 'clipboard';
    eventTarget.dispatchEvent(
      new CustomEvent('airbridge_files_arrived', {
        detail: {
          sender: 'Peer',
          senderDeviceId: 'dev_peer',
          files: [
            { name: 'clip1.png', path: '/api/files/clip1.png', size: 100, uploadedAt: 8001 },
            { name: 'bad.bin', path: '/api/files/bad.bin', size: 100, uploadedAt: 8002 },
            { name: 'clip2.png', path: '/api/files/clip2.png', size: 100, uploadedAt: 8003 },
          ],
        },
      })
    );
    await controller.whenIdle();

    activeTab = 'chat';
    eventTarget.dispatchEvent(
      new CustomEvent('airbridge_files_arrived', {
        detail: {
          sender: 'Peer',
          senderDeviceId: 'dev_peer',
          files: [
            { name: 'chat1.pdf', path: '/api/files/chat1.pdf', size: 100, uploadedAt: 8004 },
          ],
        },
      })
    );
    await controller.whenIdle();
    eventTarget.removeEventListener('airbridge_files_arrived', onArrived);

    assert.deepEqual(downloaded, [
      'clipboard:clip1.png',
      'clipboard:clip2.png',
      'chat:chat1.pdf',
    ]);
  });
});
