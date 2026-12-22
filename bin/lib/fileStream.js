'use strict';

const fs = require('node:fs');

async function writeChunkWithBackpressure(stream, chunk) {
  if (!chunk || chunk.length === 0) return;
  if (stream.write(chunk)) return;
  await new Promise((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

async function openOutputFileStream(destPath, overwrite = false) {
  let createdFile = false;
  const fileStream = fs.createWriteStream(destPath, {
    flags: overwrite ? 'w' : 'wx',
  });

  try {
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        createdFile = true;
        cleanup();
        resolve();
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        fileStream.off('open', onOpen);
        fileStream.off('error', onError);
      };
      fileStream.once('open', onOpen);
      fileStream.once('error', onError);
    });
  } catch (err) {
    if (!fileStream.destroyed) {
      fileStream.destroy();
    }
    if (err && err.code === 'EEXIST') {
      const existsErr = new Error(
        `Destination file already exists: ${destPath}. Pass --overwrite to replace it.`,
      );
      existsErr.code = 'EEXIST';
      throw existsErr;
    }
    throw err;
  }

  return { fileStream, createdFile };
}

async function closeOutputFileStream(fileStream) {
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onFinish = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      fileStream.off('error', onError);
      fileStream.off('finish', onFinish);
    };
    fileStream.once('error', onError);
    fileStream.once('finish', onFinish);
    fileStream.end();
  });
}

async function cleanupOutputFileStream(
  fileStream,
  destPath,
  { createdFile = false, overwrite = false } = {},
) {
  if (fileStream && !fileStream.destroyed) {
    fileStream.destroy();
  }
  if (createdFile && !overwrite && destPath) {
    try {
      await fs.promises.unlink(destPath);
    } catch {
      // Ignore cleanup failures
    }
  }
}

module.exports = {
  writeChunkWithBackpressure,
  openOutputFileStream,
  closeOutputFileStream,
  cleanupOutputFileStream,
};
