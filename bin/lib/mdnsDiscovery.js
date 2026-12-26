'use strict';

const shared = require('../../server/lib/mdnsDiscovery');
const { probeAirBridge } = require('./serverControl');

function discoverAirBridgeHosts(options = {}) {
  return shared.discoverAirBridgeHosts({
    probeImpl: probeAirBridge,
    ...options,
  });
}

module.exports = {
  ...shared,
  discoverAirBridgeHosts,
};
