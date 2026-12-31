#!/usr/bin/env bash
set -euo pipefail

# Compile and wire the AppleScript applet wrapper into AirBridge.app so macOS
# delivers on run / on reopen / on open / on sendToAirBridge AppleEvents for
# Dock drag-and-drop, Finder Open With, and macOS Services.

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null 2>&1 && pwd )"
APP_BUNDLE="${1:-$( cd "$SCRIPT_DIR/.." >/dev/null 2>&1 && pwd )/AirBridge.app}"
APPLESCRIPT_SRC="${APP_BUNDLE}/Contents/Resources/AirBridge.applescript"
INFO_PLIST="${APP_BUNDLE}/Contents/Info.plist"
MACOS_DIR="${APP_BUNDLE}/Contents/MacOS"
RES_DIR="${APP_BUNDLE}/Contents/Resources"
LSREGISTER_BIN="${AIRBRIDGE_LSREGISTER_BIN:-/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister}"

if [ ! -d "$APP_BUNDLE" ]; then
  echo "error: app bundle not found at $APP_BUNDLE" >&2
  exit 1
fi

if [ ! -f "$APPLESCRIPT_SRC" ]; then
  echo "error: AppleScript source not found at $APPLESCRIPT_SRC" >&2
  exit 1
fi

if ! command -v osacompile >/dev/null 2>&1; then
  echo "error: osacompile is required (macOS only) to compile AirBridge.app applet" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/airbridge-applet.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

TMP_BUNDLE="${TMP_DIR}/AirBridge.app"
osacompile -o "$TMP_BUNDLE" "$APPLESCRIPT_SRC"

if [ ! -f "${TMP_BUNDLE}/Contents/MacOS/applet" ]; then
  echo "error: osacompile did not produce Contents/MacOS/applet" >&2
  exit 1
fi

mkdir -p "$MACOS_DIR" "${RES_DIR}/Scripts"
cp "${TMP_BUNDLE}/Contents/MacOS/applet" "${MACOS_DIR}/applet"
chmod 755 "${MACOS_DIR}/applet"

if [ -f "${TMP_BUNDLE}/Contents/Resources/Scripts/main.scpt" ]; then
  cp "${TMP_BUNDLE}/Contents/Resources/Scripts/main.scpt" "${RES_DIR}/Scripts/main.scpt"
fi
if [ -f "${TMP_BUNDLE}/Contents/Resources/applet.rsrc" ]; then
  cp "${TMP_BUNDLE}/Contents/Resources/applet.rsrc" "${RES_DIR}/applet.rsrc"
fi
if [ -f "${TMP_BUNDLE}/Contents/Resources/applet.icns" ] && [ ! -f "${RES_DIR}/AirBridge.icns" ]; then
  cp "${TMP_BUNDLE}/Contents/Resources/applet.icns" "${RES_DIR}/applet.icns"
fi

if [ -f "$INFO_PLIST" ]; then
  TMP_PLIST="${TMP_DIR}/Info.plist"
  awk '
    /<key>CFBundleExecutable<\/key>/ {
      print
      if (getline nextline > 0) {
        sub(/<string>[^<]*<\/string>/, "<string>applet</string>", nextline)
        print nextline
      }
      next
    }
    { print }
  ' "$INFO_PLIST" > "$TMP_PLIST"
  mv "$TMP_PLIST" "$INFO_PLIST"
fi

if command -v xattr >/dev/null 2>&1; then
  xattr -dr com.apple.quarantine "$APP_BUNDLE" >/dev/null 2>&1 || true
fi
if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1 || true
fi
if [ -x "$LSREGISTER_BIN" ]; then
  "$LSREGISTER_BIN" -f "$APP_BUNDLE" >/dev/null 2>&1 || true
fi
