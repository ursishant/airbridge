'use strict';

function isSeaRuntime() {
  try {
    const sea = require('node:sea');
    return Boolean(sea && typeof sea.isSea === 'function' && sea.isSea());
  } catch {
    return false;
  }
}

function isStandaloneMode(options = {}) {
  if (typeof options.standalone === 'boolean') {
    return options.standalone;
  }
  const env = options.env || process.env;
  if (
    env &&
    (env.AIRBRIDGE_STANDALONE === '1' || env.AIRBRIDGE_STANDALONE === 'true')
  ) {
    return true;
  }
  return isSeaRuntime();
}

module.exports = {
  isSeaRuntime,
  isStandaloneMode,
};
