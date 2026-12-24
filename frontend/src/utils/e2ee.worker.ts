import {
  ABENC1_HEADER_BYTES,
  ABENC1_MAGIC,
  ABENC2_HEADER_BYTES,
  ABENC2_MAX_CHUNK_SIZE,
  ABENC2_MIN_CHUNK_SIZE,
  GCM_TAG_BYTES,
  IV_BYTES,
  SALT_BYTES,
  buildAbenc2ChunkAad,
  buildAbenc2Header,
  deriveAbenc2ChunkNonce,
  deriveAesGcmKey,
  parseAbenc1PlaintextFrame,
  parseAbenc2Header,
} from './e2ee';

export type E2eeWorkerRequest =
  | {
      type: 'init-encrypt';
      id: number;
      passphrase: string;
      salt: ArrayBuffer;
      baseNonce: ArrayBuffer;
      chunkSize: number;
    }
  | {
      type: 'encrypt-frame';
      id: number;
      seq: number;
      frameIndex: number;
      isFinal: boolean;
      data: ArrayBuffer;
    }
  | {
      type: 'init-decrypt';
      id: number;
      passphrase: string;
      header: ArrayBuffer;
    }
  | {
      type: 'decrypt-frame';
      id: number;
      seq: number;
      frameIndex: number;
      isFinal: boolean;
      data: ArrayBuffer;
    }
  | {
      type: 'decrypt-abenc1';
      id: number;
      passphrase: string;
      data: ArrayBuffer;
      fallbackName: string;
    }
  | {
      type: 'close';
      id: number;
    };

export type E2eeWorkerResponse =
  | {
      type: 'init-ok';
      id: number;
      header?: ArrayBuffer;
      chunkSize?: number;
    }
  | {
      type: 'frame-ok';
      id: number;
      seq: number;
      data: ArrayBuffer;
    }
  | {
      type: 'abenc1-ok';
      id: number;
      name: string;
      mimeType: string;
      data: ArrayBuffer;
    }
  | {
      type: 'error';
      id: number;
      seq?: number;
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

interface WorkerCryptoSession {
  mode: 'encrypt' | 'decrypt';
  key: CryptoKey;
  header: Uint8Array<ArrayBuffer>;
  baseNonce: Uint8Array<ArrayBuffer>;
  chunkSize: number;
}

const workerScope = self as unknown as WorkerGlobalLike;
const sessions = new Map<number, WorkerCryptoSession>();

function postError(id: number, err: unknown, seq?: number): void {
  const name = err instanceof Error ? err.name : 'Error';
  const message = err instanceof Error ? err.message : String(err);
  workerScope.postMessage({
    type: 'error',
    id,
    ...(seq !== undefined ? { seq } : {}),
    name,
    message,
  });
}

async function handleInitEncrypt(
  msg: Extract<E2eeWorkerRequest, { type: 'init-encrypt' }>
): Promise<void> {
  try {
    if (!msg.passphrase) {
      throw new Error('Enter a passphrase to encrypt this file');
    }
    if (
      !Number.isInteger(msg.chunkSize) ||
      msg.chunkSize < ABENC2_MIN_CHUNK_SIZE ||
      msg.chunkSize > ABENC2_MAX_CHUNK_SIZE
    ) {
      throw new Error('Invalid ABENC2 chunk size');
    }
    const salt = new Uint8Array(msg.salt);
    const baseNonce = new Uint8Array(msg.baseNonce);
    if (salt.byteLength !== SALT_BYTES || baseNonce.byteLength !== IV_BYTES) {
      throw new Error('Invalid ABENC2 salt or nonce length');
    }
    const key = await deriveAesGcmKey(msg.passphrase, salt, ['encrypt']);
    const header = buildAbenc2Header(salt, baseNonce, msg.chunkSize);
    const headerCopy = new Uint8Array(header);

    sessions.set(msg.id, {
      mode: 'encrypt',
      key,
      header,
      baseNonce,
      chunkSize: msg.chunkSize,
    });

    workerScope.postMessage(
      {
        type: 'init-ok',
        id: msg.id,
        header: headerCopy.buffer,
        chunkSize: msg.chunkSize,
      },
      [headerCopy.buffer]
    );
  } catch (err) {
    sessions.delete(msg.id);
    postError(msg.id, err);
  }
}

async function handleEncryptFrame(
  msg: Extract<E2eeWorkerRequest, { type: 'encrypt-frame' }>
): Promise<void> {
  const session = sessions.get(msg.id);
  if (!session || session.mode !== 'encrypt') {
    postError(msg.id, new Error('Unknown E2EE encrypt session'), msg.seq);
    return;
  }
  try {
    const iv = deriveAbenc2ChunkNonce(session.baseNonce, msg.frameIndex);
    const aad = buildAbenc2ChunkAad(session.header, msg.frameIndex, msg.isFinal);
    const ciphertext = await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: aad,
        tagLength: 128,
      },
      session.key,
      msg.data
    );
    workerScope.postMessage(
      {
        type: 'frame-ok',
        id: msg.id,
        seq: msg.seq,
        data: ciphertext,
      },
      [ciphertext]
    );
  } catch (err) {
    postError(msg.id, err, msg.seq);
  }
}

async function handleInitDecrypt(
  msg: Extract<E2eeWorkerRequest, { type: 'init-decrypt' }>
): Promise<void> {
  try {
    if (!msg.passphrase) {
      throw new Error('Passphrase is required to decrypt');
    }
    const headerBytes = new Uint8Array(msg.header);
    if (headerBytes.byteLength !== ABENC2_HEADER_BYTES) {
      throw new Error('Invalid or truncated ABENC2 header');
    }
    const parsed = parseAbenc2Header(headerBytes);
    const key = await deriveAesGcmKey(msg.passphrase, parsed.salt, ['decrypt']);

    sessions.set(msg.id, {
      mode: 'decrypt',
      key,
      header: headerBytes,
      baseNonce: parsed.baseNonce,
      chunkSize: parsed.chunkSize,
    });

    workerScope.postMessage({
      type: 'init-ok',
      id: msg.id,
      chunkSize: parsed.chunkSize,
    });
  } catch (err) {
    sessions.delete(msg.id);
    postError(msg.id, err);
  }
}

async function handleDecryptFrame(
  msg: Extract<E2eeWorkerRequest, { type: 'decrypt-frame' }>
): Promise<void> {
  const session = sessions.get(msg.id);
  if (!session || session.mode !== 'decrypt') {
    postError(msg.id, new Error('Unknown E2EE decrypt session'), msg.seq);
    return;
  }
  try {
    const iv = deriveAbenc2ChunkNonce(session.baseNonce, msg.frameIndex);
    const aad = buildAbenc2ChunkAad(session.header, msg.frameIndex, msg.isFinal);
    const plaintext = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: aad,
        tagLength: 128,
      },
      session.key,
      msg.data
    );
    workerScope.postMessage(
      {
        type: 'frame-ok',
        id: msg.id,
        seq: msg.seq,
        data: plaintext,
      },
      [plaintext]
    );
  } catch {
    postError(msg.id, new Error('Incorrect passphrase or tampered encrypted file'), msg.seq);
  }
}

async function handleDecryptAbenc1(
  msg: Extract<E2eeWorkerRequest, { type: 'decrypt-abenc1' }>
): Promise<void> {
  try {
    if (!msg.passphrase) {
      throw new Error('Passphrase is required to decrypt');
    }
    const raw = new Uint8Array(msg.data);
    if (raw.byteLength < ABENC1_HEADER_BYTES + GCM_TAG_BYTES) {
      throw new Error('Invalid or truncated encrypted payload');
    }
    for (let i = 0; i < ABENC1_MAGIC.length; i++) {
      if (raw[i] !== ABENC1_MAGIC[i]) {
        throw new Error('Unsupported encrypted file format');
      }
    }
    const header = raw.subarray(0, ABENC1_HEADER_BYTES);
    const salt = raw.subarray(ABENC1_MAGIC.length, ABENC1_MAGIC.length + SALT_BYTES);
    const iv = raw.subarray(ABENC1_MAGIC.length + SALT_BYTES, ABENC1_HEADER_BYTES);
    const ciphertext = raw.subarray(ABENC1_HEADER_BYTES);

    let decrypted: ArrayBuffer;
    try {
      const key = await deriveAesGcmKey(msg.passphrase, salt, ['decrypt']);
      decrypted = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv,
          additionalData: header,
          tagLength: 128,
        },
        key,
        ciphertext
      );
    } catch {
      throw new Error('Incorrect passphrase or tampered encrypted file');
    }

    const parsed = parseAbenc1PlaintextFrame(new Uint8Array(decrypted), msg.fallbackName);
    // Copy exact payload slice so the transferred ArrayBuffer has byteOffset 0
    const exactCopy = new Uint8Array(parsed.bytes.byteLength);
    exactCopy.set(parsed.bytes);

    workerScope.postMessage(
      {
        type: 'abenc1-ok',
        id: msg.id,
        name: parsed.name,
        mimeType: parsed.mimeType,
        data: exactCopy.buffer,
      },
      [exactCopy.buffer]
    );
  } catch (err) {
    postError(msg.id, err);
  }
}

workerScope.addEventListener('message', (event: MessageEvent<E2eeWorkerRequest>) => {
  // Dedicated Workers receive empty origin from their owning context per HTML spec
  if (event.origin && workerScope.location && event.origin !== workerScope.location.origin) return;
  const data = event.data;
  if (!data) return;

  if (data.type === 'close') {
    sessions.delete(data.id);
    return;
  }

  if (data.type === 'init-encrypt') {
    void handleInitEncrypt(data);
    return;
  }

  if (data.type === 'encrypt-frame') {
    void handleEncryptFrame(data);
    return;
  }

  if (data.type === 'init-decrypt') {
    void handleInitDecrypt(data);
    return;
  }

  if (data.type === 'decrypt-frame') {
    void handleDecryptFrame(data);
    return;
  }

  if (data.type === 'decrypt-abenc1') {
    void handleDecryptAbenc1(data);
    return;
  }
});
