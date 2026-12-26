'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile: defaultExecFile } = require('node:child_process');

function getPlatformConfig(platform) {
  if (platform === 'win32') {
    return {
      label: 'windows',
      command: 'explorer.exe',
      failureMessage: 'Failed to reveal in File Explorer',
      buildArgs: (targetPath, isDirectory) =>
        isDirectory ? [targetPath] : [`/select,${targetPath}`],
      isSuccessError: (err) => Boolean(err && err.code === 1),
    };
  }
  if (platform === 'darwin') {
    return {
      label: 'macos',
      command: 'open',
      failureMessage: 'Failed to reveal in Finder',
      buildArgs: (targetPath, isDirectory) =>
        isDirectory ? [targetPath] : ['-R', targetPath],
      isSuccessError: () => false,
    };
  }
  return {
    label: 'linux',
    command: 'xdg-open',
    failureMessage: 'Failed to reveal file',
    buildArgs: (targetPath, isDirectory) => [
      isDirectory ? targetPath : path.dirname(targetPath),
    ],
    isSuccessError: () => false,
  };
}

async function openPathInSystemFileManager(
  targetPath,
  {
    isDirectory = true,
    platform = process.platform,
    execFile = defaultExecFile,
    fsImpl = fs,
  } = {},
) {
  const config = getPlatformConfig(platform);

  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return {
      ok: false,
      error: 'Target path is required',
      platform: config.label,
    };
  }

  let stat;
  try {
    stat = await fsImpl.promises.stat(targetPath);
  } catch (err) {
    return {
      ok: false,
      error: 'Target path does not exist',
      platform: config.label,
      code: err?.code,
    };
  }

  if (isDirectory && !stat.isDirectory()) {
    return {
      ok: false,
      error: 'Target path is not a directory',
      platform: config.label,
    };
  }

  const args = config.buildArgs(targetPath, isDirectory);

  return new Promise((resolve) => {
    try {
      execFile(config.command, args, (err) => {
        if (err && !config.isSuccessError(err)) {
          resolve({
            ok: false,
            error: config.failureMessage,
            platform: config.label,
            code: err.code,
          });
          return;
        }
        resolve({
          ok: true,
          opened: path.basename(targetPath),
          platform: config.label,
        });
      });
    } catch (err) {
      resolve({
        ok: false,
        error: config.failureMessage,
        platform: config.label,
        code: err?.code,
      });
    }
  });
}

module.exports = {
  openPathInSystemFileManager,
};
