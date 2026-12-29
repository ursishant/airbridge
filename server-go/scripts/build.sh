#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$GO_DIR/.." && pwd)"

VERSION="${VERSION:-1.2.0}"
PUBLIC_SRC="${PUBLIC_SRC:-$REPO_ROOT/server/public}"
OUT_DIR="${OUT_DIR:-$GO_DIR/dist}"
STAGE_DIR="$GO_DIR/internal/embedui/web"
LDFLAGS="-s -w -X github.com/ursishant/airbridge/server-go/internal/config.Version=$VERSION"

TARGETS=(
  "darwin arm64 macos-arm64 tar.xz AirBridge-macos-arm64"
  "darwin amd64 macos-x64 tar.xz AirBridge-macos-x64"
  "linux arm64 linux-arm64 tar.xz AirBridge-linux-arm64"
  "linux amd64 linux-x64 tar.xz AirBridge-linux-x64"
  "windows amd64 windows-x64 zip AirBridge-windows-x64.exe"
)

usage() {
  cat <<'EOF'
Usage: build.sh [OPTIONS]

Build and package standalone AirBridge Go binaries with embedded UI.

Options:
  --target <label>         Build/package only the specified target
                           (macos-arm64, macos-x64, linux-arm64, linux-x64, windows-x64)
  --build-only             Compile binary/binaries into work dir without packaging
  --package-only           Package pre-built binary/binaries from work dir and write checksums
  --work-dir <dir>         Directory for intermediate uncompressed binaries (default: OUT_DIR)
  --checksum-file <name>   Checksum filename in OUT_DIR
                           (default: SHA256SUMS-<target>.txt with --target, else SHA256SUMS.txt)
  -h, --help               Show this help message

Environment variables:
  VERSION                  Version string injected via -ldflags (default: 1.2.0)
  PUBLIC_SRC               Built frontend directory containing index.html
  OUT_DIR                  Output directory for archives and checksums (default: server-go/dist)
EOF
}

TARGET_FILTER=""
BUILD_ONLY=0
PACKAGE_ONLY=0
WORK_DIR=""
CHECKSUM_FILE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --target requires a non-empty value" >&2
        exit 1
      fi
      TARGET_FILTER="$2"
      shift 2
      ;;
    --target=*)
      TARGET_FILTER="${1#*=}"
      if [[ -z "$TARGET_FILTER" ]]; then
        echo "error: --target requires a non-empty value" >&2
        exit 1
      fi
      shift
      ;;
    --build-only)
      BUILD_ONLY=1
      shift
      ;;
    --package-only)
      PACKAGE_ONLY=1
      shift
      ;;
    --work-dir)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --work-dir requires a non-empty value" >&2
        exit 1
      fi
      WORK_DIR="$2"
      shift 2
      ;;
    --work-dir=*)
      WORK_DIR="${1#*=}"
      if [[ -z "$WORK_DIR" ]]; then
        echo "error: --work-dir requires a non-empty value" >&2
        exit 1
      fi
      shift
      ;;
    --checksum-file)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --checksum-file requires a non-empty value" >&2
        exit 1
      fi
      CHECKSUM_FILE="$2"
      shift 2
      ;;
    --checksum-file=*)
      CHECKSUM_FILE="${1#*=}"
      if [[ -z "$CHECKSUM_FILE" ]]; then
        echo "error: --checksum-file requires a non-empty value" >&2
        exit 1
      fi
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option '$1' (run with --help for usage)" >&2
      exit 1
      ;;
  esac
done

if [[ "$BUILD_ONLY" -eq 1 && "$PACKAGE_ONLY" -eq 1 ]]; then
  echo "error: --build-only and --package-only cannot be used together" >&2
  exit 1
fi

DO_BUILD=1
DO_PACKAGE=1
if [[ "$BUILD_ONLY" -eq 1 ]]; then
  DO_PACKAGE=0
elif [[ "$PACKAGE_ONLY" -eq 1 ]]; then
  DO_BUILD=0
fi

SELECTED_TARGETS=()
for entry in "${TARGETS[@]}"; do
  read -r _ _ label _ _ <<< "$entry"
  if [[ -z "$TARGET_FILTER" || "$label" == "$TARGET_FILTER" ]]; then
    SELECTED_TARGETS+=("$entry")
  fi
done

if [[ "${#SELECTED_TARGETS[@]}" -eq 0 ]]; then
  echo "error: unknown target '$TARGET_FILTER' (expected one of: macos-arm64, macos-x64, linux-arm64, linux-x64, windows-x64)" >&2
  exit 1
fi

if [[ -z "$CHECKSUM_FILE" ]]; then
  if [[ -n "$TARGET_FILTER" ]]; then
    CHECKSUM_FILE="SHA256SUMS-${TARGET_FILTER}.txt"
  else
    CHECKSUM_FILE="SHA256SUMS.txt"
  fi
fi

EXPLICIT_WORK_DIR=0
if [[ -n "$WORK_DIR" ]]; then
  EXPLICIT_WORK_DIR=1
fi

CLEAN_STAGED_BIN=0
if [[ "$DO_BUILD" -eq 1 && "$DO_PACKAGE" -eq 1 ]]; then
  if [[ -z "$TARGET_FILTER" && "$EXPLICIT_WORK_DIR" -eq 0 ]]; then
    rm -rf "$OUT_DIR"
  fi
  mkdir -p "$OUT_DIR"
  OUT_DIR="$(cd "$OUT_DIR" && pwd)"
  if [[ "$EXPLICIT_WORK_DIR" -eq 0 ]]; then
    WORK_DIR="$OUT_DIR"
    CLEAN_STAGED_BIN=1
  else
    mkdir -p "$WORK_DIR"
    WORK_DIR="$(cd "$WORK_DIR" && pwd)"
  fi
elif [[ "$DO_BUILD" -eq 1 ]]; then
  if [[ "$EXPLICIT_WORK_DIR" -eq 0 ]]; then
    WORK_DIR="$OUT_DIR"
  fi
  mkdir -p "$WORK_DIR"
  WORK_DIR="$(cd "$WORK_DIR" && pwd)"
else
  if [[ "$EXPLICIT_WORK_DIR" -eq 0 ]]; then
    WORK_DIR="$OUT_DIR"
  fi
  if [[ ! -d "$WORK_DIR" ]]; then
    echo "error: missing work directory at $WORK_DIR" >&2
    exit 1
  fi
  WORK_DIR="$(cd "$WORK_DIR" && pwd)"
  mkdir -p "$OUT_DIR"
  OUT_DIR="$(cd "$OUT_DIR" && pwd)"
fi

if [[ "$DO_BUILD" -eq 1 ]]; then
  if [[ ! -f "$PUBLIC_SRC/index.html" ]]; then
    echo "error: missing built frontend at $PUBLIC_SRC/index.html (set PUBLIC_SRC=/path/to/public)" >&2
    exit 1
  fi

  cleanup() {
    rm -rf "$STAGE_DIR"
  }
  trap cleanup EXIT

  rm -rf "$STAGE_DIR"
  mkdir -p "$STAGE_DIR"
  cp -R "$PUBLIC_SRC"/. "$STAGE_DIR"/

  for entry in "${SELECTED_TARGETS[@]}"; do
    read -r goos goarch label fmt bin_name <<< "$entry"
    stage_bin="$WORK_DIR/$bin_name"
    archive="AirBridge-v${VERSION}-${label}.${fmt}"
    echo "Building $archive ($goos/$goarch)..."
    (
      cd "$GO_DIR"
      CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
        go build -tags embed_ui -trimpath -ldflags="$LDFLAGS" -o "$stage_bin" ./cmd/airbridge
    )
    if [[ "$DO_PACKAGE" -eq 0 ]]; then
      raw_bytes=$(wc -c < "$stage_bin" | tr -d ' ')
      echo "  raw=${raw_bytes}B  binary=$stage_bin"
    fi
  done
fi

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    echo "error: neither sha256sum nor shasum found in PATH" >&2
    exit 1
  fi
}

if [[ "$DO_PACKAGE" -eq 1 ]]; then
  ARCHIVES=()
  for entry in "${SELECTED_TARGETS[@]}"; do
    read -r _ _ label fmt bin_name <<< "$entry"
    stage_bin="$WORK_DIR/$bin_name"
    archive="AirBridge-v${VERSION}-${label}.${fmt}"
    if [[ ! -f "$stage_bin" ]]; then
      echo "error: missing compiled binary at $stage_bin" >&2
      exit 1
    fi
    raw_bytes=$(wc -c < "$stage_bin" | tr -d ' ')
    rm -f "$OUT_DIR/$archive"
    if [[ "$fmt" == "tar.xz" ]]; then
      XZ_OPT=-9 tar -C "$WORK_DIR" -cJf "$OUT_DIR/$archive" "$bin_name"
    else
      if command -v zip >/dev/null 2>&1; then
        (cd "$WORK_DIR" && zip -9 -q "$OUT_DIR/$archive" "$bin_name")
      elif command -v 7z >/dev/null 2>&1; then
        (cd "$WORK_DIR" && 7z a -tzip -mx=9 "$OUT_DIR/$archive" "$bin_name" >/dev/null)
      else
        echo "error: neither zip nor 7z found in PATH to create $archive" >&2
        exit 1
      fi
    fi
    if [[ "$CLEAN_STAGED_BIN" -eq 1 ]]; then
      rm -f "$stage_bin"
    fi
    comp_bytes=$(wc -c < "$OUT_DIR/$archive" | tr -d ' ')
    echo "  raw=${raw_bytes}B  compressed=${comp_bytes}B  archive=$archive"
    ARCHIVES+=("$archive")
  done

  (
    cd "$OUT_DIR"
    for archive in "${ARCHIVES[@]}"; do
      hash="$(sha256_file "$archive")"
      printf '%s  %s\n' "$hash" "$archive"
    done | LC_ALL=C sort -k2 > "$OUT_DIR/$CHECKSUM_FILE"
  )
  echo "Done. Artifacts written to $OUT_DIR"
else
  echo "Done. Binaries written to $WORK_DIR"
fi
