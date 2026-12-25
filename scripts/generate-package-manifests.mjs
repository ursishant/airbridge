#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO = 'ursishant/airbridge';

export function parseChecksumsFile(content) {
  const map = new Map();
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const sha256 = match[1].toLowerCase();
    const filename = path.basename(match[2].trim());
    map.set(filename, sha256);
  }
  return map;
}

function requireChecksum(checksums, filename) {
  const digest = checksums.get(filename);
  if (!digest) {
    throw new Error(`Missing SHA-256 checksum for "${filename}"`);
  }
  return digest;
}

export function renderHomebrewFormula({
  version,
  checksums,
  repo = DEFAULT_REPO,
}) {
  const tag = `v${version}`;
  const macArmFile = `AirBridge-${tag}-macos-arm64.tar.xz`;
  const macX64File = `AirBridge-${tag}-macos-x64.tar.xz`;
  const linuxX64File = `AirBridge-${tag}-linux-x64.tar.xz`;

  const macArmSha = requireChecksum(checksums, macArmFile);
  const macX64Sha = requireChecksum(checksums, macX64File);
  const linuxX64Sha = requireChecksum(checksums, linuxX64File);
  const baseUrl = `https://github.com/${repo}/releases/download/${tag}`;

  return [
    'class Airbridge < Formula',
    '  desc "Open-source local Wi-Fi file transfer, folder beaming, and clipboard sync"',
    `  homepage "https://github.com/${repo}"`,
    `  version "${version}"`,
    '  license "Apache-2.0"',
    '',
    '  on_macos do',
    '    on_arm do',
    `      url "${baseUrl}/${macArmFile}"`,
    `      sha256 "${macArmSha}"`,
    '    end',
    '    on_intel do',
    `      url "${baseUrl}/${macX64File}"`,
    `      sha256 "${macX64Sha}"`,
    '    end',
    '  end',
    '',
    '  on_linux do',
    '    on_intel do',
    `      url "${baseUrl}/${linuxX64File}"`,
    `      sha256 "${linuxX64Sha}"`,
    '    end',
    '  end',
    '',
    '  def install',
    '    if OS.mac? && Hardware::CPU.arm?',
    '      bin.install "AirBridge-macos-arm64" => "airbridge"',
    '    elsif OS.mac?',
    '      bin.install "AirBridge-macos-x64" => "airbridge"',
    '    else',
    '      bin.install "AirBridge-linux-x64" => "airbridge"',
    '    end',
    '  end',
    '',
    '  test do',
    '    assert_match "airbridge v#{version}", shell_output("#{bin}/airbridge --version")',
    '  end',
    'end',
    '',
  ].join('\n');
}

export function renderScoopManifest({
  version,
  checksums,
  repo = DEFAULT_REPO,
}) {
  const tag = `v${version}`;
  const winFile = `AirBridge-${tag}-windows-x64.zip`;
  const winSha = requireChecksum(checksums, winFile);
  const baseUrl = `https://github.com/${repo}/releases/download/${tag}`;

  const manifest = {
    version,
    description:
      'Open-source local Wi-Fi file transfer, folder beaming, and clipboard sync',
    homepage: `https://github.com/${repo}`,
    license: 'Apache-2.0',
    architecture: {
      '64bit': {
        url: `${baseUrl}/${winFile}`,
        hash: winSha,
      },
    },
    bin: [['AirBridge-windows-x64.exe', 'airbridge']],
    checkver: {
      github: `https://github.com/${repo}`,
    },
    autoupdate: {
      architecture: {
        '64bit': {
          url: `https://github.com/${repo}/releases/download/v$version/AirBridge-v$version-windows-x64.zip`,
        },
      },
      hash: {
        url: '$baseurl/SHA256SUMS.txt',
      },
    },
  };

  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function renderWingetManifests({
  version,
  checksums,
  repo = DEFAULT_REPO,
  releaseDate = new Date().toISOString().slice(0, 10),
}) {
  const tag = `v${version}`;
  const winFile = `AirBridge-${tag}-windows-x64.zip`;
  const winShaUpper = requireChecksum(checksums, winFile).toUpperCase();
  const baseUrl = `https://github.com/${repo}/releases/download/${tag}`;
  const packageIdentifier = 'Ursishant.AirBridge';

  const versionYaml = [
    '# yaml-language-server: $schema=https://aka.ms/winget-manifest.version.1.6.0.schema.json',
    `PackageIdentifier: ${packageIdentifier}`,
    `PackageVersion: ${version}`,
    'DefaultLocale: en-US',
    'ManifestType: version',
    'ManifestVersion: 1.6.0',
    '',
  ].join('\n');

  const installerYaml = [
    '# yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.1.6.0.schema.json',
    `PackageIdentifier: ${packageIdentifier}`,
    `PackageVersion: ${version}`,
    `ReleaseDate: ${releaseDate}`,
    'Installers:',
    '  - Architecture: x64',
    '    InstallerType: zip',
    '    NestedInstallerType: portable',
    '    NestedInstallerFiles:',
    '      - RelativeFilePath: AirBridge-windows-x64.exe',
    '        PortableCommandAlias: airbridge',
    `    InstallerUrl: ${baseUrl}/${winFile}`,
    `    InstallerSha256: ${winShaUpper}`,
    'ManifestType: installer',
    'ManifestVersion: 1.6.0',
    '',
  ].join('\n');

  const localeYaml = [
    '# yaml-language-server: $schema=https://aka.ms/winget-manifest.defaultLocale.1.6.0.schema.json',
    `PackageIdentifier: ${packageIdentifier}`,
    `PackageVersion: ${version}`,
    'PackageLocale: en-US',
    'Publisher: Ishant Sharma',
    `PublisherUrl: https://github.com/${repo}`,
    `PublisherSupportUrl: https://github.com/${repo}/issues`,
    'PackageName: AirBridge',
    `PackageUrl: https://github.com/${repo}`,
    'License: Apache-2.0',
    `LicenseUrl: https://github.com/${repo}/blob/main/LICENSE`,
    'ShortDescription: Open-source local Wi-Fi file transfer, folder beaming, and clipboard sync',
    'Tags:',
    '  - airdrop',
    '  - file-transfer',
    '  - lan',
    '  - clipboard',
    '  - cli',
    'ManifestType: defaultLocale',
    'ManifestVersion: 1.6.0',
    '',
  ].join('\n');

  return {
    [`${packageIdentifier}.yaml`]: versionYaml,
    [`${packageIdentifier}.installer.yaml`]: installerYaml,
    [`${packageIdentifier}.locale.en-US.yaml`]: localeYaml,
  };
}

export function generateAllManifests({
  version,
  checksumsPath,
  outDir,
  repo = DEFAULT_REPO,
  releaseDate,
}) {
  const cleanVersion = String(version || '')
    .trim()
    .replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(cleanVersion)) {
    throw new Error(`Invalid release version: "${version}"`);
  }

  const rawChecksums = fs.readFileSync(checksumsPath, 'utf8');
  const checksums = parseChecksumsFile(rawChecksums);

  const homebrewDir = path.join(outDir, 'homebrew');
  const scoopDir = path.join(outDir, 'scoop');
  const wingetDir = path.join(outDir, 'winget');
  fs.mkdirSync(homebrewDir, { recursive: true });
  fs.mkdirSync(scoopDir, { recursive: true });
  fs.mkdirSync(wingetDir, { recursive: true });

  const homebrewPath = path.join(homebrewDir, 'airbridge.rb');
  const scoopPath = path.join(scoopDir, 'airbridge.json');

  fs.writeFileSync(
    homebrewPath,
    renderHomebrewFormula({ version: cleanVersion, checksums, repo }),
    'utf8',
  );
  fs.writeFileSync(
    scoopPath,
    renderScoopManifest({ version: cleanVersion, checksums, repo }),
    'utf8',
  );

  const wingetFiles = renderWingetManifests({
    version: cleanVersion,
    checksums,
    repo,
    releaseDate,
  });
  const wingetPaths = [];
  for (const [name, content] of Object.entries(wingetFiles)) {
    const filePath = path.join(wingetDir, name);
    fs.writeFileSync(filePath, content, 'utf8');
    wingetPaths.push(filePath);
  }

  return {
    homebrewPath,
    scoopPath,
    wingetPaths,
  };
}

function parseCliArgs(argv) {
  const options = {
    version: '',
    checksums: '',
    outDir: '',
    repo: DEFAULT_REPO,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--version' && i + 1 < argv.length) {
      options.version = argv[++i];
    } else if (arg === '--checksums' && i + 1 < argv.length) {
      options.checksums = path.resolve(argv[++i]);
    } else if (arg === '--out-dir' && i + 1 < argv.length) {
      options.outDir = path.resolve(argv[++i]);
    } else if (arg === '--repo' && i + 1 < argv.length) {
      options.repo = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/generate-package-manifests.mjs --version <X.Y.Z> --checksums <SHA256SUMS.txt> --out-dir <dir> [--repo <owner/repo>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!options.version || !options.checksums || !options.outDir) {
    throw new Error(
      'Missing required arguments: --version, --checksums, and --out-dir are required.',
    );
  }
  return options;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const options = parseCliArgs(process.argv.slice(2));
  const result = generateAllManifests({
    version: options.version,
    checksumsPath: options.checksums,
    outDir: options.outDir,
    repo: options.repo,
  });
  console.log('Generated package manifests:');
  console.log(`  Homebrew: ${result.homebrewPath}`);
  console.log(`  Scoop:    ${result.scoopPath}`);
  for (const p of result.wingetPaths) {
    console.log(`  winget:   ${p}`);
  }
}
