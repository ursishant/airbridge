'use strict';

const { buildAuthHeaders, parseJsonResponse } = require('./httpHelpers');

const BULK_DELETE_CHUNK_SIZE = 500;

async function deleteRemoteFile(options = {}) {
  const { baseUrl, filename, pin = null, fetchImpl = fetch } = options;
  const target = typeof filename === 'string' ? filename.trim() : '';
  if (!target) {
    throw new Error('Remote path is required.');
  }

  const response = await fetchImpl(`${baseUrl}/api/files/delete`, {
    method: 'POST',
    headers: buildAuthHeaders(pin, {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }),
    body: JSON.stringify({ filename: target }),
  });

  return parseJsonResponse(response, `Failed to delete "${target}"`);
}

async function bulkDeleteRemoteFiles(options = {}) {
  const { baseUrl, filenames = [], pin = null, fetchImpl = fetch } = options;
  const cleaned = [];
  const seen = new Set();
  for (const raw of filenames) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    cleaned.push(trimmed);
  }

  if (cleaned.length === 0) {
    return {
      success: true,
      deletedCount: 0,
      deleted: [],
      errors: [],
    };
  }

  const deleted = [];
  const errors = [];

  for (let i = 0; i < cleaned.length; i += BULK_DELETE_CHUNK_SIZE) {
    const chunk = cleaned.slice(i, i + BULK_DELETE_CHUNK_SIZE);
    const response = await fetchImpl(`${baseUrl}/api/files/bulk-delete`, {
      method: 'POST',
      headers: buildAuthHeaders(pin, {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      }),
      body: JSON.stringify({ filenames: chunk }),
    });

    const payload = await parseJsonResponse(
      response,
      'Failed to bulk-delete files',
    );
    if (payload && Array.isArray(payload.deleted)) {
      deleted.push(...payload.deleted);
    }
    if (payload && Array.isArray(payload.errors)) {
      errors.push(...payload.errors);
    }
  }

  return {
    success: errors.length === 0,
    deletedCount: deleted.length,
    deleted,
    errors,
  };
}

async function listRemoteShareLinks(options = {}) {
  const { baseUrl, pin = null, fetchImpl = fetch } = options;
  const response = await fetchImpl(`${baseUrl}/api/share-links`, {
    method: 'GET',
    headers: buildAuthHeaders(pin, {
      Accept: 'application/json',
    }),
  });

  const payload = await parseJsonResponse(
    response,
    'Failed to list share links',
  );
  const links = Array.isArray(payload && payload.links) ? payload.links : [];
  return { links };
}

async function inspectRemoteShareLink(options = {}) {
  const { baseUrl, id, pin = null, fetchImpl = fetch } = options;
  const targetId = typeof id === 'string' ? id.trim() : '';
  if (!targetId) {
    throw new Error('Share link ID is required.');
  }

  const response = await fetchImpl(
    `${baseUrl}/api/share-links/${encodeURIComponent(targetId)}`,
    {
      method: 'GET',
      headers: buildAuthHeaders(pin, {
        Accept: 'application/json',
      }),
    },
  );

  return parseJsonResponse(
    response,
    `Failed to inspect share link "${targetId}"`,
  );
}

async function revokeRemoteShareLink(options = {}) {
  const {
    baseUrl,
    id,
    pin = null,
    revokeToken = null,
    fetchImpl = fetch,
  } = options;
  const targetId = typeof id === 'string' ? id.trim() : '';
  if (!targetId) {
    throw new Error('Share link ID is required.');
  }

  const extraHeaders = {
    Accept: 'application/json',
  };
  if (typeof revokeToken === 'string' && revokeToken.trim()) {
    extraHeaders['X-AirBridge-Revoke-Token'] = revokeToken.trim();
  }

  const response = await fetchImpl(
    `${baseUrl}/api/share-links/${encodeURIComponent(targetId)}`,
    {
      method: 'DELETE',
      headers: buildAuthHeaders(pin, extraHeaders),
    },
  );

  return parseJsonResponse(
    response,
    `Failed to revoke share link "${targetId}"`,
  );
}

async function pollShareLinkMeta(options = {}) {
  const { baseUrl, token, fetchImpl = fetch, signal } = options;
  if (!token) {
    return { active: true, status: 'unknown' };
  }

  const response = await fetchImpl(
    `${baseUrl}/api/share/${encodeURIComponent(token)}/meta`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
      ...(signal ? { signal } : {}),
    },
  );

  if (response && response.ok) {
    return { active: true, status: 'active' };
  }

  let payload = null;
  try {
    if (response && typeof response.json === 'function') {
      payload = await response.json();
    }
  } catch {
    payload = null;
  }

  const httpStatus = response ? response.status : 0;
  if (httpStatus === 410 || httpStatus === 404) {
    return {
      active: false,
      status:
        (payload && typeof payload.status === 'string' && payload.status) ||
        (httpStatus === 404 ? 'not_found' : 'closed'),
      error: (payload && payload.error) || null,
    };
  }

  return { active: true, status: 'unknown' };
}

module.exports = {
  BULK_DELETE_CHUNK_SIZE,
  deleteRemoteFile,
  bulkDeleteRemoteFiles,
  listRemoteShareLinks,
  inspectRemoteShareLink,
  revokeRemoteShareLink,
  pollShareLinkMeta,
};
