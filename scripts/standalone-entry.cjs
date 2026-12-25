const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  INTERNAL_WORKER_FLAG,
  cleanupOldBinary,
  runAutoUpdaterWorker,
} = require('../server/lib/autoUpdater');

const SERVER_ONLY_FLAGS = new Set(['--hidden', '--no-tray']);

function shouldRunCliMode(args) {
  if (!Array.isArray(args) || args.length === 0) {
    return false;
  }
  return args.some((arg) => !SERVER_ONLY_FLAGS.has(arg));
}

function getSeaModule() {
  try {
    return require('node:sea');
  } catch {
    return null;
  }
}

if (process.argv.includes(INTERNAL_WORKER_FLAG)) {
  runAutoUpdaterWorker()
    .then((exitCode) => {
      process.exitCode = typeof exitCode === 'number' ? exitCode : 0;
    })
    .catch((err) => {
      if (process.env.AIRBRIDGE_DEBUG_UPDATE === '1') {
        console.error(
          '[AirBridge Update] Worker failed:',
          err && err.message ? err.message : err,
        );
      }
      process.exitCode = 1;
    });
} else {
  const cliArgs = process.argv.slice(2);
  const sea = getSeaModule();
  const isSea = Boolean(sea && typeof sea.isSea === 'function' && sea.isSea());

  if (shouldRunCliMode(cliArgs)) {
    if (isSea) {
      process.env.AIRBRIDGE_STANDALONE = '1';
    }
    const { runCli } = require('../bin/airbridge.js');
    runCli(cliArgs)
      .then((exitCode) => {
        process.exitCode = typeof exitCode === 'number' ? exitCode : 0;
      })
      .catch((err) => {
        console.error(
          `Error: ${err && err.message ? err.message : String(err)}`,
        );
        process.exitCode = 1;
      });
  } else {
    function getCacheBase() {
      if (process.platform === 'darwin') {
        return path.join(os.homedir(), 'Library', 'Caches', 'AirBridge');
      }
      if (process.platform === 'win32') {
        return path.join(
          process.env.LOCALAPPDATA ||
            path.join(os.homedir(), 'AppData', 'Local'),
          'AirBridge',
        );
      }
      return path.join(
        process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
        'airbridge',
      );
    }

    if (cliArgs.includes('--hidden')) {
      process.env.AIRBRIDGE_HIDDEN = '1';
      process.env.AUTO_OPEN = 'false';
    }
    if (cliArgs.includes('--no-tray')) {
      process.env.AIRBRIDGE_NO_TRAY = '1';
    }

    if (isSea) {
      cleanupOldBinary(process.execPath);

      const manifest = JSON.parse(sea.getAsset('asset-manifest.json', 'utf8'));
      const keys = manifest.filter(
        (key) =>
          typeof key === 'string' &&
          key.startsWith('public/') &&
          !key.includes('..'),
      );
      const hash = crypto.createHash('sha256');
      for (const key of [...keys].sort()) {
        hash.update(key);
        hash.update(Buffer.from(sea.getRawAsset(key)));
      }
      const digest = hash.digest('hex').slice(0, 12);
      const cacheParent = path.join(getCacheBase(), 'web');
      const webRoot = path.join(cacheParent, digest);
      const markerPath = path.join(webRoot, '.ready');
      let activeWebRoot = webRoot;

      try {
        fs.accessSync(markerPath, fs.constants.R_OK);
      } catch {
        fs.mkdirSync(cacheParent, { recursive: true });
        const stagingDir = fs.mkdtempSync(path.join(cacheParent, `${digest}-`));
        const resolvedStaging = path.resolve(stagingDir);
        for (const key of keys) {
          const targetPath = path.join(stagingDir, key);
          const resolved = path.resolve(targetPath);
          if (!resolved.startsWith(resolvedStaging + path.sep)) {
            continue;
          }
          fs.mkdirSync(path.dirname(resolved), { recursive: true });
          fs.writeFileSync(resolved, Buffer.from(sea.getRawAsset(key)));
        }
        fs.writeFileSync(path.join(stagingDir, '.ready'), digest);
        try {
          fs.renameSync(stagingDir, webRoot);
        } catch {
          activeWebRoot = stagingDir;
        }
      }

      const trayKeys = manifest.filter(
        (key) =>
          typeof key === 'string' &&
          key.startsWith('tray/') &&
          !key.includes('..'),
      );
      if (trayKeys.length > 0) {
        const trayKey = trayKeys[0];
        const trayBytes = Buffer.from(sea.getRawAsset(trayKey));
        const trayDigest = crypto
          .createHash('sha256')
          .update(trayKey)
          .update(trayBytes)
          .digest('hex')
          .slice(0, 12);
        const trayCacheParent = path.join(getCacheBase(), 'tray');
        const trayRoot = path.join(trayCacheParent, trayDigest);
        const trayMarkerPath = path.join(trayRoot, '.ready');
        let activeTrayRoot = trayRoot;

        try {
          fs.accessSync(trayMarkerPath, fs.constants.R_OK);
        } catch {
          fs.mkdirSync(trayCacheParent, { recursive: true });
          const trayStagingDir = fs.mkdtempSync(
            path.join(trayCacheParent, `${trayDigest}-`),
          );
          const resolvedTrayStaging = path.resolve(trayStagingDir);
          const targetTrayPath = path.resolve(trayStagingDir, trayKey);
          if (targetTrayPath.startsWith(resolvedTrayStaging + path.sep)) {
            fs.mkdirSync(path.dirname(targetTrayPath), { recursive: true });
            fs.writeFileSync(targetTrayPath, trayBytes);
            if (process.platform !== 'win32') {
              try {
                fs.chmodSync(targetTrayPath, 0o755);
              } catch {}
            }
            fs.writeFileSync(path.join(trayStagingDir, '.ready'), trayDigest);
            try {
              fs.renameSync(trayStagingDir, trayRoot);
            } catch {
              activeTrayRoot = trayStagingDir;
            }
          }
        }

        const extractedTrayPath = path.resolve(activeTrayRoot, trayKey);
        if (
          extractedTrayPath.startsWith(path.resolve(activeTrayRoot) + path.sep)
        ) {
          if (process.platform !== 'win32') {
            try {
              fs.chmodSync(extractedTrayPath, 0o755);
            } catch {}
          }
          process.env.AIRBRIDGE_TRAY_HELPER_PATH = extractedTrayPath;
        }
      }

      process.env.AIRBRIDGE_PUBLIC_DIR = path.join(activeWebRoot, 'public');
      process.env.AIRBRIDGE_FALLBACK_UPLOADS_DIR = path.join(
        os.homedir(),
        'Downloads',
        'AirBridge',
      );
      process.env.AIRBRIDGE_STANDALONE = '1';
    }

    require('../server/index.js');
  }
}
