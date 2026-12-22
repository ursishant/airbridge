'use strict';

async function parseJsonResponse(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function readJsonResponse(
  response,
  fallbackErrorPrefix = 'Request failed with HTTP',
) {
  const payload = await parseJsonResponse(response);

  if (!response.ok) {
    const reason =
      (payload && payload.error) || `${fallbackErrorPrefix} ${response.status}`;
    const err = new Error(reason);
    err.statusCode = response.status;
    throw err;
  }

  return payload;
}

module.exports = {
  parseJsonResponse,
  readJsonResponse,
};
