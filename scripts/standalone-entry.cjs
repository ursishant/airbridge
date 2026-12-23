const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { cleanupOldBinary } = require('../server/lib/autoUpdater');

function getCacheBase(platform = process.platform, env = process.env) {
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Caches', 'AirBridge');
  }
  if (platform === 'win32') {
    return path.join(
      env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
      'AirBridge',
    );
  }
  return path.join(
    env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
    'airbridge',
  );
}

function applyStandaloneCliFlags(
  argv = process.argv.slice(2),
  env = process.env,
) {
  const args = Array.isArray(argv) ? argv : [];
  if (args.includes('--hidden')) {
    env.AIRBRIDGE_HIDDEN = '1';
    env.AUTO_OPEN = 'false';
  }
  if (args.includes('--no-tray')) {
    env.AIRBRIDGE_NO_TRAY = '1';
  }
}

function extractEmbeddedCategory({
  seaApi,
  manifest,
  prefix,
  cacheSubdir,
  cacheBase,
  executable = false,
  platform = process.platform,
}) {
  const keys = manifest.filter(
    (key) =>
      typeof key === 'string' && key.startsWith(prefix) && !key.includes('..'),
  );
  if (keys.length === 0) return null;

  const hash = crypto.createHash('sha256');
  for (const key of [...keys].sort()) {
    hash.update(key);
    hash.update(Buffer.from(seaApi.getRawAsset(key)));
  }
  const digest = hash.digest('hex').slice(0, 12);
  const cacheParent = path.join(cacheBase, cacheSubdir);
  const targetRoot = path.join(cacheParent, digest);
  const markerPath = path.join(targetRoot, '.ready');
  let activeRoot = targetRoot;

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
      fs.writeFileSync(resolved, Buffer.from(seaApi.getRawAsset(key)));
      if (executable && platform !== 'win32') {
        try {
          fs.chmodSync(resolved, 0o755);
        } catch {}
      }
    }
    fs.writeFileSync(path.join(stagingDir, '.ready'), digest);
    try {
      fs.renameSync(stagingDir, targetRoot);
    } catch {
      activeRoot = stagingDir;
    }
  }

  return { activeRoot, keys, digest };
}

applyStandaloneCliFlags();

let sea = null;
try {
  sea = require('node:sea');
} catch {}

if (sea && typeof sea.isSea === 'function' && sea.isSea()) {
  cleanupOldBinary(process.execPath);

  const manifest = JSON.parse(sea.getAsset('asset-manifest.json', 'utf8'));
  const cacheBase = getCacheBase();

  const webExtracted = extractEmbeddedCategory({
    seaApi: sea,
    manifest,
    prefix: 'public/',
    cacheSubdir: 'web',
    cacheBase,
    executable: false,
  });

  if (webExtracted) {
    process.env.AIRBRIDGE_PUBLIC_DIR = path.join(
      webExtracted.activeRoot,
      'public',
    );
  }

  const trayExtracted = extractEmbeddedCategory({
    seaApi: sea,
    manifest,
    prefix: 'tray/',
    cacheSubdir: 'tray',
    cacheBase,
    executable: true,
  });

  if (trayExtracted && trayExtracted.keys.length > 0) {
    const trayKey = trayExtracted.keys[0];
    const extractedTrayPath = path.join(trayExtracted.activeRoot, trayKey);
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(extractedTrayPath, 0o755);
      } catch {}
    }
    process.env.AIRBRIDGE_TRAY_HELPER_PATH = extractedTrayPath;
  }

  process.env.AIRBRIDGE_FALLBACK_UPLOADS_DIR = path.join(
    os.homedir(),
    'Downloads',
    'AirBridge',
  );
  process.env.AIRBRIDGE_STANDALONE = '1';
}

if (
  require.main === module ||
  (sea && typeof sea.isSea === 'function' && sea.isSea())
) {
  require('../server/index.js');
}

module.exports = {
  getCacheBase,
  applyStandaloneCliFlags,
  extractEmbeddedCategory,
};
