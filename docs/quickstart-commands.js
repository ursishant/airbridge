(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.AIRBRIDGE_QUICKSTART = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  'use strict';

  const QUICKSTART_VERSION = '1.1.0';
  const REPO_URL = 'https://github.com/ursishant/airbridge.git';
  const RELEASE_BASE_URL = `https://github.com/ursishant/airbridge/releases/download/v${QUICKSTART_VERSION}`;
  const DOCKER_IMAGE = 'ghcr.io/ursishant/airbridge:latest';

  const STANDALONE_OS_KEYS = [
    'macos-arm64',
    'macos-x64',
    'windows-x64',
    'linux-x64',
  ];

  const STANDALONE_PLATFORMS = {
    'macos-arm64': {
      label: 'macOS (Apple Silicon)',
      archive: `AirBridge-v${QUICKSTART_VERSION}-macos-arm64.tar.xz`,
      binary: './AirBridge-macos-arm64',
      buildCode() {
        return [
          `curl -fsSLO ${RELEASE_BASE_URL}/${this.archive} \\`,
          `  && tar -xJf ${this.archive} \\`,
          `  && ${this.binary}`,
        ].join('\n');
      },
      buildNote(ip, port) {
        return `Opens on http://${ip}:${port} and saves files to ~/Downloads/AirBridge. Unsigned binary: on macOS Gatekeeper prompt, right-click AirBridge-macos-arm64 -> Open, then confirm.`;
      },
    },
    'macos-x64': {
      label: 'macOS (Intel)',
      archive: `AirBridge-v${QUICKSTART_VERSION}-macos-x64.tar.xz`,
      binary: './AirBridge-macos-x64',
      buildCode() {
        return [
          `curl -fsSLO ${RELEASE_BASE_URL}/${this.archive} \\`,
          `  && tar -xJf ${this.archive} \\`,
          `  && ${this.binary}`,
        ].join('\n');
      },
      buildNote(ip, port) {
        return `Opens on http://${ip}:${port} and saves files to ~/Downloads/AirBridge. Unsigned binary: on macOS Gatekeeper prompt, right-click AirBridge-macos-x64 -> Open, then confirm.`;
      },
    },
    'windows-x64': {
      label: 'Windows',
      archive: `AirBridge-v${QUICKSTART_VERSION}-windows-x64.zip`,
      binary: '.\\AirBridge-windows-x64.exe',
      buildCode() {
        return `curl.exe -fsSLO ${RELEASE_BASE_URL}/${this.archive}; Expand-Archive -Force ${this.archive} .; ${this.binary}`;
      },
      buildNote(ip, port) {
        return `Run in PowerShell. Opens on http://${ip}:${port} and saves files to Downloads\\AirBridge. Unsigned binary: if Windows SmartScreen prompts, click More info -> Run anyway.`;
      },
    },
    'linux-x64': {
      label: 'Linux (x64)',
      archive: `AirBridge-v${QUICKSTART_VERSION}-linux-x64.tar.xz`,
      binary: './AirBridge-linux-x64',
      buildCode() {
        return [
          `curl -fsSLO ${RELEASE_BASE_URL}/${this.archive} \\`,
          `  && tar -xJf ${this.archive} \\`,
          '  && chmod +x AirBridge-linux-x64 \\',
          `  && ${this.binary}`,
        ].join('\n');
      },
      buildNote(ip, port) {
        return `Opens on http://${ip}:${port} and saves files to ~/Downloads/AirBridge. Includes chmod +x for the extracted Linux binary.`;
      },
    },
  };

  function resolveStandaloneOs(osKey) {
    return STANDALONE_OS_KEYS.includes(osKey) ? osKey : 'macos-arm64';
  }

  function buildQuickstartCommands(options = {}) {
    const ip =
      typeof options.ip === 'string' && options.ip.trim()
        ? options.ip.trim()
        : '192.168.1.10';
    const port =
      typeof options.port === 'string' && options.port.trim()
        ? options.port.trim()
        : '5050';
    const pin =
      typeof options.pin === 'string' && options.pin.trim()
        ? options.pin.trim()
        : '4829';
    const osKey = resolveStandaloneOs(options.os);
    const platform = STANDALONE_PLATFORMS[osKey];

    return {
      standalone: {
        os: osKey,
        archive: platform.archive,
        code: platform.buildCode(),
        note: platform.buildNote(ip, port),
      },
      source: {
        code: [
          `git clone ${REPO_URL} \\`,
          '  && cd airbridge \\',
          '  && npm run setup \\',
          '  && npm start',
        ].join('\n'),
        note: `Requires Node.js >= 20. Installs server/frontend dependencies, builds the UI, and starts AirBridge on http://${ip}:${port}. Optional macOS service: ./install-service.sh.`,
      },
      docker: {
        code: [
          'docker run -d --name airbridge \\',
          `  -p ${port}:5050 -p 5443:5443 \\`,
          `  -e AIRBRIDGE_PUBLIC_URL=http://${ip}:${port} \\`,
          '  -v airbridge_uploads:/data/uploads \\',
          '  -v airbridge_config:/data/config \\',
          '  -v airbridge_ssl:/data/ssl \\',
          `  ${DOCKER_IMAGE}`,
        ].join('\n'),
        note: 'Works on macOS, Windows, and Linux with named volumes for non-root UID 1000 persistence. For Compose (or optional Linux host networking for mDNS), download docker-compose.yml and run docker compose up -d.',
      },
      cli: {
        code: [
          `git clone ${REPO_URL} \\`,
          '  && cd airbridge \\',
          '  && npm link \\',
          `  && airbridge peers --url http://${ip}:${port} --pin ${pin}`,
        ].join('\n'),
        note: 'Links the local bin/airbridge.js CLI (requires Node.js >= 20) and connects using your live IP, port, and Room PIN. Then run airbridge send <file> or airbridge clipboard "<text>".',
      },
    };
  }

  return {
    QUICKSTART_VERSION,
    STANDALONE_OS_KEYS,
    STANDALONE_PLATFORMS,
    resolveStandaloneOs,
    buildQuickstartCommands,
  };
});
