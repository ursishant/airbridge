'use strict';

const {
  buildAuthHeaders,
  parseJsonResponse,
  decorateForbiddenError,
} = require('./httpHelpers');

async function deleteVaultFile(options) {
  const { baseUrl, filename, pin = null, fetchImpl = fetch } = options;

  if (typeof filename !== 'string' || !filename.trim()) {
    throw new Error('A file or folder path is required.');
  }

  const headers = buildAuthHeaders(pin, {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  });

  const response = await fetchImpl(`${baseUrl}/api/files/delete`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ filename }),
  });

  try {
    return await parseJsonResponse(response, `Failed to delete "${filename}"`);
  } catch (err) {
    throw decorateForbiddenError(err);
  }
}

async function bulkDeleteVaultFiles(options) {
  const { baseUrl, filenames, pin = null, fetchImpl = fetch } = options;

  if (!Array.isArray(filenames) || filenames.length === 0) {
    throw new Error('At least one file or folder path is required.');
  }

  const headers = buildAuthHeaders(pin, {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  });

  const response = await fetchImpl(`${baseUrl}/api/files/bulk-delete`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ filenames }),
  });

  let payload;
  try {
    payload = await parseJsonResponse(response, 'Bulk file delete failed');
  } catch (err) {
    throw decorateForbiddenError(err);
  }

  const deleted = Array.isArray(payload && payload.deleted)
    ? payload.deleted
    : [];
  const errors = Array.isArray(payload && payload.errors) ? payload.errors : [];
  const deletedCount =
    payload && typeof payload.deletedCount === 'number'
      ? payload.deletedCount
      : deleted.length;

  return {
    success: errors.length === 0,
    deletedCount,
    deleted,
    errors,
  };
}

module.exports = {
  deleteVaultFile,
  bulkDeleteVaultFiles,
};
