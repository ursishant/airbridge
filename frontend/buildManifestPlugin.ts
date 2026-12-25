import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';

export const BUILD_MANIFEST_FILENAME = 'build-manifest.json';
export const SW_BUILD_HASH_PLACEHOLDER = '__AIRBRIDGE_BUILD_HASH__';

export interface BuildManifest {
  buildHash: string;
  assets: string[];
}

export interface BundleEntryLike {
  type: 'asset' | 'chunk';
  code?: string;
  source?: string | Uint8Array;
}

export function createBuildManifest(
  bundle: Record<string, BundleEntryLike>
): BuildManifest {
  const assetEntries: Array<{ fileName: string; entry: BundleEntryLike }> = [];

  for (const [rawFileName, entry] of Object.entries(bundle)) {
    const normalized = rawFileName.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized.startsWith('assets/') || normalized.endsWith('.map')) {
      continue;
    }
    assetEntries.push({ fileName: normalized, entry });
  }

  assetEntries.sort((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0));

  const hash = crypto.createHash('sha256');
  const assets: string[] = [];

  for (const { fileName, entry } of assetEntries) {
    const assetUrl = `/${fileName}`;
    assets.push(assetUrl);
    hash.update(assetUrl);
    hash.update('\0');
    if (entry.type === 'chunk' && typeof entry.code === 'string') {
      hash.update(entry.code);
    } else if (entry.type === 'asset' && entry.source !== undefined) {
      hash.update(entry.source);
    }
    hash.update('\0');
  }

  return {
    buildHash: hash.digest('hex').slice(0, 16),
    assets,
  };
}

export function injectSwBuildHash(swSource: string, buildHash: string): string {
  if (!swSource.includes(SW_BUILD_HASH_PLACEHOLDER)) {
    throw new Error(
      `Service worker template is missing placeholder "${SW_BUILD_HASH_PLACEHOLDER}".`
    );
  }
  return swSource.replaceAll(SW_BUILD_HASH_PLACEHOLDER, buildHash);
}

export function buildManifestPlugin(): Plugin {
  let outDir = '';
  let latestManifest: BuildManifest | null = null;

  return {
    name: 'airbridge-build-manifest',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    generateBundle(_options, bundle) {
      const manifest = createBuildManifest(
        bundle as unknown as Record<string, BundleEntryLike>
      );
      latestManifest = manifest;
      this.emitFile({
        type: 'asset',
        fileName: BUILD_MANIFEST_FILENAME,
        source: `${JSON.stringify(manifest, null, 2)}\n`,
      });
    },
    closeBundle() {
      if (!latestManifest || !outDir) {
        return;
      }
      const swPath = path.join(outDir, 'sw.js');
      if (!fs.existsSync(swPath)) {
        return;
      }
      const swSource = fs.readFileSync(swPath, 'utf8');
      const updated = injectSwBuildHash(swSource, latestManifest.buildHash);
      fs.writeFileSync(swPath, updated, 'utf8');
    },
  };
}
