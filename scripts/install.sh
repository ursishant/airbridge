#!/usr/bin/env bash
set -euo pipefail

# AirBridge standalone installer for macOS and Linux.
# Downloads the matching GitHub Release archive, verifies SHA256SUMS.txt,
# and installs the standalone executable into a user-writable PATH directory
# without requiring sudo or administrator privileges.

REPO="${AIRBRIDGE_REPO:-ursishant/airbridge}"
VERSION="${AIRBRIDGE_VERSION:-latest}"
INSTALL_DIR="${AIRBRIDGE_INSTALL_DIR:-${HOME}/.local/bin}"
RELEASE_BASE_URL="${AIRBRIDGE_RELEASE_BASE_URL:-}"
TMP_DIR=""

usage() {
  cat <<'EOF'
Usage: install.sh [--version <vX.Y.Z|latest>] [--install-dir <dir>]

Options:
  -v, --version <ver>      Release version to install (default: latest)
  -d, --install-dir <dir>  User-writable install directory (default: ~/.local/bin)
  -h, --help               Show this help message

Environment variables:
  AIRBRIDGE_VERSION           Same as --version
  AIRBRIDGE_INSTALL_DIR       Same as --install-dir
  AIRBRIDGE_RELEASE_BASE_URL  Override release download base URL
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -v|--version)
      if [ "$#" -lt 2 ]; then
        echo "[Error] Missing value for $1" >&2
        exit 1
      fi
      VERSION="$2"
      shift 2
      ;;
    -d|--install-dir)
      if [ "$#" -lt 2 ]; then
        echo "[Error] Missing value for $1" >&2
        exit 1
      fi
      INSTALL_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[Error] Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "[Error] Required command not found: $1" >&2
    exit 1
  fi
}

compute_sha256() {
  local file_path="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file_path" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file_path" | awk '{print tolower($1)}'
  else
    echo "[Error] Neither sha256sum nor shasum is installed; cannot verify checksum." >&2
    exit 1
  fi
}

detect_target() {
  local raw_os raw_arch os_name arch_name target
  raw_os="${AIRBRIDGE_OS:-$(uname -s)}"
  raw_arch="${AIRBRIDGE_ARCH:-$(uname -m)}"

  case "$raw_os" in
    Darwin|darwin|macos)
      os_name="macos"
      ;;
    Linux|linux)
      os_name="linux"
      ;;
    *)
      echo "[Error] Unsupported operating system: ${raw_os}. Use scripts/install.ps1 on Windows." >&2
      exit 1
      ;;
  esac

  case "$raw_arch" in
    x86_64|amd64|x64)
      arch_name="x64"
      ;;
    arm64|aarch64)
      arch_name="arm64"
      ;;
    *)
      echo "[Error] Unsupported CPU architecture: ${raw_arch}." >&2
      exit 1
      ;;
  esac

  target="${os_name}-${arch_name}"
  case "$target" in
    macos-arm64|macos-x64|linux-x64)
      printf '%s\n' "$target"
      ;;
    *)
      echo "[Error] No standalone binary is currently published for ${target}." >&2
      echo "Supported standalone targets: macos-arm64, macos-x64, linux-x64." >&2
      echo "If you have Node.js 20+, you can install the CLI via: npm install -g airbridge-mac-android" >&2
      exit 1
      ;;
  esac
}

require_cmd curl
require_cmd tar
if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
  echo "[Error] Required checksum tool not found: install sha256sum or shasum." >&2
  exit 1
fi

TARGET="$(detect_target)"
BIN_NAME="AirBridge-${TARGET}"

CLEAN_VERSION=""
if [ "$VERSION" != "latest" ]; then
  CLEAN_VERSION="${VERSION#v}"
  if ! printf '%s' "$CLEAN_VERSION" | grep -Eq '^[0-9A-Za-z._-]+$'; then
    echo "[Error] Invalid version format: ${VERSION}" >&2
    exit 1
  fi
fi

if [ -n "$RELEASE_BASE_URL" ]; then
  BASE_URL="${RELEASE_BASE_URL%/}"
elif [ "$VERSION" = "latest" ]; then
  BASE_URL="https://github.com/${REPO}/releases/latest/download"
else
  BASE_URL="https://github.com/${REPO}/releases/download/v${CLEAN_VERSION}"
fi

TMP_DIR="$(mktemp -d)"
SUMS_PATH="${TMP_DIR}/SHA256SUMS.txt"

echo "[*] Fetching checksums from ${BASE_URL}/SHA256SUMS.txt..."
curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "$SUMS_PATH"

ARCHIVE_NAME=""
EXPECTED_SHA=""

while IFS= read -r raw_line || [ -n "$raw_line" ]; do
  line="$(printf '%s' "$raw_line" | tr -d '\r')"
  [ -z "$line" ] && continue

  sha_candidate="$(printf '%s\n' "$line" | awk '{print tolower($1)}')"
  file_candidate="$(printf '%s\n' "$line" | awk '{print $2}')"
  file_candidate="${file_candidate#\*}"

  if [ -n "$CLEAN_VERSION" ]; then
    if [ "$file_candidate" = "AirBridge-v${CLEAN_VERSION}-${TARGET}.tar.xz" ]; then
      EXPECTED_SHA="$sha_candidate"
      ARCHIVE_NAME="$file_candidate"
      break
    fi
  else
    if printf '%s' "$file_candidate" | grep -Eq "^AirBridge-v[0-9A-Za-z._-]+-${TARGET}\.tar\.xz$"; then
      EXPECTED_SHA="$sha_candidate"
      ARCHIVE_NAME="$file_candidate"
      break
    fi
  fi
done < "$SUMS_PATH"

if [ -z "$ARCHIVE_NAME" ] || [ -z "$EXPECTED_SHA" ]; then
  echo "[Error] Could not find a matching ${TARGET} archive entry in SHA256SUMS.txt." >&2
  exit 1
fi

if ! printf '%s' "$EXPECTED_SHA" | grep -Eq '^[0-9a-f]{64}$'; then
  echo "[Error] Invalid SHA-256 digest in SHA256SUMS.txt for ${ARCHIVE_NAME}." >&2
  exit 1
fi

ARCHIVE_PATH="${TMP_DIR}/${ARCHIVE_NAME}"
echo "[*] Downloading ${ARCHIVE_NAME}..."
curl -fsSL "${BASE_URL}/${ARCHIVE_NAME}" -o "$ARCHIVE_PATH"

echo "[*] Verifying SHA-256 checksum..."
ACTUAL_SHA="$(compute_sha256 "$ARCHIVE_PATH")"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "[Error] SHA-256 checksum mismatch for ${ARCHIVE_NAME}!" >&2
  echo "  Expected: ${EXPECTED_SHA}" >&2
  echo "  Actual:   ${ACTUAL_SHA}" >&2
  echo "Aborting installation without placing any binary on disk." >&2
  exit 1
fi
echo "[*] Checksum verified (${ACTUAL_SHA})."

EXTRACT_DIR="${TMP_DIR}/extract"
mkdir -p "$EXTRACT_DIR"
tar -xJf "$ARCHIVE_PATH" -C "$EXTRACT_DIR" "$BIN_NAME"

EXTRACTED_BIN="${EXTRACT_DIR}/${BIN_NAME}"
if [ ! -f "$EXTRACTED_BIN" ]; then
  echo "[Error] Expected binary ${BIN_NAME} was not found in ${ARCHIVE_NAME}." >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
DEST_BIN="${INSTALL_DIR}/airbridge"
chmod 755 "$EXTRACTED_BIN"
mv -f "$EXTRACTED_BIN" "$DEST_BIN"

echo ""
echo "AirBridge installed to: ${DEST_BIN}"

case ":${PATH:-}:" in
  *":${INSTALL_DIR}:"*)
    echo "Run 'airbridge' to start the AirBridge host server."
    ;;
  *)
    echo ""
    echo "[Note] ${INSTALL_DIR} is not currently in your PATH."
    echo "Add it to your shell profile (e.g., ~/.zshrc or ~/.bashrc):"
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    echo "Then run: airbridge"
    ;;
esac
