'use strict';

const { parentPort, workerData } = require('worker_threads');
const {
  ensureSelfSignedCert,
  getTlsStatus,
  getLocalCertInfo,
  _getUnavailableOpensslKey,
  _setUnavailableOpensslKey,
} = require('./tlsCert');

if (parentPort) {
  const data = workerData && typeof workerData === 'object' ? workerData : {};
  const ips = Array.isArray(data.ips) ? data.ips : [];
  const options =
    data.options && typeof data.options === 'object' ? data.options : {};

  if (typeof data.unavailableOpensslKey === 'string') {
    _setUnavailableOpensslKey(data.unavailableOpensslKey);
  }

  const creds = ensureSelfSignedCert(ips, options);
  const tlsStatus = getTlsStatus();
  const certInfo = creds ? getLocalCertInfo(options) : null;

  parentPort.postMessage({
    creds,
    tlsStatus,
    certInfo,
    certDir: typeof options.sslDir === 'string' ? options.sslDir : null,
    unavailableOpensslKey: _getUnavailableOpensslKey(),
  });
}
