import { encryptFileAesGcm } from './e2ee';

export type E2eeWorkerRequest =
  | {
      type: 'encrypt';
      id: number;
      file: File;
      passphrase: string;
      plaintextChunkSize?: number;
    }
  | {
      type: 'abort';
      id: number;
    };

export type E2eeWorkerResponse =
  | {
      type: 'result';
      id: number;
      buffer: ArrayBuffer;
      encryptedName: string;
    }
  | {
      type: 'error';
      id: number;
      name: string;
      message: string;
    };

interface WorkerGlobalLike {
  location?: { origin: string };
  addEventListener: (
    type: 'message',
    listener: (event: MessageEvent<E2eeWorkerRequest>) => void
  ) => void;
  postMessage: (message: E2eeWorkerResponse, transfer?: Transferable[]) => void;
}

const workerScope = self as unknown as WorkerGlobalLike;
const abortedIds = new Set<number>();
let activeTaskId: number | null = null;

function postAbortError(id: number): void {
  workerScope.postMessage({
    type: 'error',
    id,
    name: 'AbortError',
    message: 'Transfer aborted',
  });
}

async function handleEncryptRequest(
  id: number,
  file: File,
  passphrase: string,
  plaintextChunkSize?: number
): Promise<void> {
  activeTaskId = id;

  try {
    if (abortedIds.has(id)) {
      postAbortError(id);
      return;
    }

    const encryptedFile = await encryptFileAesGcm(file, passphrase, plaintextChunkSize);
    if (abortedIds.has(id)) {
      postAbortError(id);
      return;
    }

    const buffer = await encryptedFile.arrayBuffer();
    if (abortedIds.has(id)) {
      postAbortError(id);
      return;
    }

    workerScope.postMessage(
      {
        type: 'result',
        id,
        buffer,
        encryptedName: encryptedFile.name,
      },
      [buffer]
    );
  } catch (err) {
    const name = err instanceof Error ? err.name : 'Error';
    const message = err instanceof Error ? err.message : String(err);
    workerScope.postMessage({
      type: 'error',
      id,
      name,
      message,
    });
  } finally {
    if (activeTaskId === id) {
      activeTaskId = null;
    }
    abortedIds.delete(id);
  }
}

workerScope.addEventListener('message', (event: MessageEvent<E2eeWorkerRequest>) => {
  // Dedicated Workers receive empty origin from their owning context per HTML spec
  if (event.origin && workerScope.location && event.origin !== workerScope.location.origin) {
    return;
  }
  const data = event.data;
  if (!data) return;

  if (data.type === 'abort') {
    if (activeTaskId === data.id) {
      abortedIds.add(data.id);
    }
    return;
  }

  if (data.type === 'encrypt') {
    void handleEncryptRequest(data.id, data.file, data.passphrase, data.plaintextChunkSize);
  }
});
