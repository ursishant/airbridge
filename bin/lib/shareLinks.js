'use strict';

const {
  buildAuthHeaders,
  parseJsonResponse,
  decorateForbiddenError,
} = require('./httpHelpers');

async function listShareLinks(options) {
  const { baseUrl, pin = null, fetchImpl = fetch } = options;

  const headers = buildAuthHeaders(pin, {
    Accept: 'application/json',
  });

  const response = await fetchImpl(`${baseUrl}/api/share-links`, {
    method: 'GET',
    headers,
  });

  let payload;
  try {
    payload = await parseJsonResponse(response, 'Failed to list share links');
  } catch (err) {
    throw decorateForbiddenError(err);
  }

  const links = Array.isArray(payload && payload.links) ? payload.links : [];
  return { links };
}

async function inspectShareLink(options) {
  const { baseUrl, id, pin = null, fetchImpl = fetch } = options;

  if (typeof id !== 'string' || !id.trim()) {
    throw new Error('Share link ID is required.');
  }

  const headers = buildAuthHeaders(pin, {
    Accept: 'application/json',
  });

  const response = await fetchImpl(
    `${baseUrl}/api/share-links/${encodeURIComponent(id.trim())}`,
    {
      method: 'GET',
      headers,
    },
  );

  try {
    return await parseJsonResponse(
      response,
      `Failed to inspect share link "${id}"`,
    );
  } catch (err) {
    throw decorateForbiddenError(err);
  }
}

async function revokeShareLink(options) {
  const { baseUrl, id, pin = null, fetchImpl = fetch } = options;

  if (typeof id !== 'string' || !id.trim()) {
    throw new Error('Share link ID is required.');
  }

  const headers = buildAuthHeaders(pin, {
    Accept: 'application/json',
  });

  const response = await fetchImpl(
    `${baseUrl}/api/share-links/${encodeURIComponent(id.trim())}`,
    {
      method: 'DELETE',
      headers,
    },
  );

  try {
    return await parseJsonResponse(
      response,
      `Failed to revoke share link "${id}"`,
    );
  } catch (err) {
    throw decorateForbiddenError(err);
  }
}

module.exports = {
  listShareLinks,
  inspectShareLink,
  revokeShareLink,
};
