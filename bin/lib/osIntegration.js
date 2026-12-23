'use strict';

const fs = require('node:fs');

const SUPPORTED_PLATFORMS = new Set(['darwin', 'win32', 'linux']);

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeVbsString(value) {
  return String(value).replace(/"/g, '""');
}

function escapeDesktopExecArg(value) {
  const escaped = String(value).replace(/([\\"`$])/g, '\\$1');
  return `"${escaped}"`;
}

function runExecFile(execFileImpl, command, args) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      command,
      args,
      { windowsHide: true, timeout: 10000 },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

async function pathExists(filePath) {
  try {
    await fs.promises.lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function removeIfExists(filePath, { recursive = false } = {}) {
  try {
    await fs.promises.lstat(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
  await fs.promises.rm(filePath, { recursive, force: true });
  return true;
}

module.exports = {
  SUPPORTED_PLATFORMS,
  escapeXml,
  escapeVbsString,
  escapeDesktopExecArg,
  runExecFile,
  pathExists,
  removeIfExists,
};
