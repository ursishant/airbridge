'use strict';

const { resolveConfiguredPort } = require('./serverControl');

function main() {
  process.stdout.write(`${resolveConfiguredPort()}\n`);
}

if (require.main === module) {
  main();
}

module.exports = { main };
