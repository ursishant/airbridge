#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )/.." >/dev/null 2>&1 && pwd )"
SRC_DIR="${ROOT_DIR}/macos/AirBridgeMenuBar"
OUTPUT_BIN="${ROOT_DIR}/AirBridge.app/Contents/MacOS/AirBridge"
UNIVERSAL=0
RUN_TESTS=0

for arg in "$@"; do
  case "$arg" in
    --universal)
      UNIVERSAL=1
      ;;
    --test)
      RUN_TESTS=1
      ;;
    --output=*)
      OUTPUT_BIN="${arg#--output=}"
      ;;
    -h|--help)
      echo "Usage: scripts/build-macos-app.sh [--universal] [--test] [--output=<path>]"
      echo ""
      echo "Compiles the native Swift AppKit menu bar helper into AirBridge.app/Contents/MacOS/AirBridge."
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Error: scripts/build-macos-app.sh must be run on macOS (Darwin)." >&2
  exit 1
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "Error: swiftc not found. Install Xcode Command Line Tools (xcode-select --install)." >&2
  exit 1
fi

SOURCES=(
  "${SRC_DIR}/Models.swift"
  "${SRC_DIR}/HostRuntimeClient.swift"
  "${SRC_DIR}/ServerSupervisor.swift"
  "${SRC_DIR}/StatusIcon.swift"
  "${SRC_DIR}/StatusBarDropView.swift"
  "${SRC_DIR}/AppDelegate.swift"
  "${SRC_DIR}/main.swift"
)

mkdir -p "$(dirname "$OUTPUT_BIN")"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/airbridge-macos-build.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

COMMON_FLAGS=(
  -O
  -framework AppKit
  -framework Foundation
)

if [ "$UNIVERSAL" -eq 1 ]; then
  swiftc "${COMMON_FLAGS[@]}" -target arm64-apple-macos11.0 "${SOURCES[@]}" -o "${TMP_DIR}/AirBridge-arm64"
  swiftc "${COMMON_FLAGS[@]}" -target x86_64-apple-macos11.0 "${SOURCES[@]}" -o "${TMP_DIR}/AirBridge-x86_64"
  lipo -create -output "${TMP_DIR}/AirBridge" "${TMP_DIR}/AirBridge-arm64" "${TMP_DIR}/AirBridge-x86_64"
else
  HOST_ARCH="$(uname -m)"
  if [ "$HOST_ARCH" = "arm64" ]; then
    TARGET_TRIPLE="arm64-apple-macos11.0"
  else
    TARGET_TRIPLE="x86_64-apple-macos11.0"
  fi
  swiftc "${COMMON_FLAGS[@]}" -target "$TARGET_TRIPLE" "${SOURCES[@]}" -o "${TMP_DIR}/AirBridge"
fi

chmod 755 "${TMP_DIR}/AirBridge"
mv "${TMP_DIR}/AirBridge" "$OUTPUT_BIN"

if command -v codesign >/dev/null 2>&1 && [ "$OUTPUT_BIN" = "${ROOT_DIR}/AirBridge.app/Contents/MacOS/AirBridge" ]; then
  codesign --force --sign - "${ROOT_DIR}/AirBridge.app" >/dev/null 2>&1 || true
fi

echo "Built native macOS menu bar helper: ${OUTPUT_BIN}"

if [ "$RUN_TESTS" -eq 1 ]; then
  swiftc \
    -framework Foundation \
    "${SRC_DIR}/Models.swift" \
    "${SRC_DIR}/Tests/MenuBarTests.swift" \
    -o "${TMP_DIR}/MenuBarTests"
  "${TMP_DIR}/MenuBarTests"
fi
