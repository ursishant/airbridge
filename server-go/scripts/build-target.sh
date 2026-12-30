#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$GO_DIR/.." && pwd)"
STAGE_DIR="$GO_DIR/internal/embedui/web"

TARGET_LIST=(
  "macos-arm64"
  "macos-x64"
  "linux-arm64"
  "linux-x64"
  "windows-x64"
)

TARGET_GOOS=""
TARGET_GOARCH=""
TARGET_EXT=""
TARGET_BIN=""
TARGET_TRAY_BIN=""
TARGET_TRAY_ARCH=""
TARGET_TRAY_SRC=""

usage() {
  cat <<'EOF'
Usage:
  build-target.sh list-targets
  build-target.sh compile --target <target> [--version <semver>] [--public-src <dir>] [--work-dir <dir>] [--skip-stage]
  build-target.sh package --target <target> [--version <semver>] [--work-dir <dir>] [--out-dir <dir>]

Targets:
  macos-arm64, macos-x64, linux-arm64, linux-x64, windows-x64
EOF
}

resolve_target() {
  local target="$1"
  case "$target" in
    macos-arm64)
      TARGET_GOOS="darwin"
      TARGET_GOARCH="arm64"
      TARGET_EXT="tar.xz"
      TARGET_BIN="AirBridge-macos-arm64"
      TARGET_TRAY_BIN="airbridge-tray"
      TARGET_TRAY_ARCH="arm64"
      TARGET_TRAY_SRC="$REPO_ROOT/tools/tray-helper/macos/airbridge-tray.m"
      ;;
    macos-x64)
      TARGET_GOOS="darwin"
      TARGET_GOARCH="amd64"
      TARGET_EXT="tar.xz"
      TARGET_BIN="AirBridge-macos-x64"
      TARGET_TRAY_BIN="airbridge-tray"
      TARGET_TRAY_ARCH="x86_64"
      TARGET_TRAY_SRC="$REPO_ROOT/tools/tray-helper/macos/airbridge-tray.m"
      ;;
    linux-arm64)
      TARGET_GOOS="linux"
      TARGET_GOARCH="arm64"
      TARGET_EXT="tar.xz"
      TARGET_BIN="AirBridge-linux-arm64"
      TARGET_TRAY_BIN="airbridge-tray"
      TARGET_TRAY_ARCH="arm64"
      TARGET_TRAY_SRC="$REPO_ROOT/tools/tray-helper/linux/airbridge-tray.c"
      ;;
    linux-x64)
      TARGET_GOOS="linux"
      TARGET_GOARCH="amd64"
      TARGET_EXT="tar.xz"
      TARGET_BIN="AirBridge-linux-x64"
      TARGET_TRAY_BIN="airbridge-tray"
      TARGET_TRAY_ARCH="x64"
      TARGET_TRAY_SRC="$REPO_ROOT/tools/tray-helper/linux/airbridge-tray.c"
      ;;
    windows-x64)
      TARGET_GOOS="windows"
      TARGET_GOARCH="amd64"
      TARGET_EXT="zip"
      TARGET_BIN="AirBridge-windows-x64.exe"
      TARGET_TRAY_BIN="airbridge-tray.exe"
      TARGET_TRAY_ARCH="x64"
      TARGET_TRAY_SRC="$REPO_ROOT/tools/tray-helper/windows/airbridge-tray.c"
      ;;
    *)
      echo "error: unknown target '${target}' (expected one of: ${TARGET_LIST[*]})" >&2
      exit 1
      ;;
  esac
}

compile_tray_helper() {
  local target="$1"
  local out_path="$2"

  if [[ ! -f "$TARGET_TRAY_SRC" ]]; then
    echo "error: tray helper source not found at $TARGET_TRAY_SRC" >&2
    exit 1
  fi

  local host_os host_arch
  host_os="$(uname -s)"
  case "$(uname -m)" in
    arm64|aarch64) host_arch="arm64" ;;
    x86_64|amd64)  host_arch="x64" ;;
    *)             host_arch="$(uname -m)" ;;
  esac

  echo "Building ${TARGET_TRAY_BIN} (${target})..."
  case "$TARGET_GOOS" in
    darwin)
      if [[ "$host_os" != "Darwin" ]]; then
        echo "error: macOS tray helper (${target}) must be compiled on macOS (current host: ${host_os})" >&2
        exit 1
      fi
      if ! command -v clang >/dev/null 2>&1; then
        echo "error: clang is required to compile macOS tray helper (${target})" >&2
        exit 1
      fi
      clang -fobjc-arc -O2 -Wall -Wextra -Werror \
        -arch "$TARGET_TRAY_ARCH" -framework Cocoa \
        -o "$out_path" "$TARGET_TRAY_SRC"
      chmod 755 "$out_path"
      ;;
    linux)
      local compiler=""
      if [[ "$host_os" == "Linux" && "$host_arch" == "$TARGET_TRAY_ARCH" ]]; then
        if command -v gcc >/dev/null 2>&1; then
          compiler="gcc"
        elif command -v clang >/dev/null 2>&1; then
          compiler="clang"
        fi
      elif [[ "$TARGET_TRAY_ARCH" == "arm64" ]] && command -v aarch64-linux-gnu-gcc >/dev/null 2>&1; then
        compiler="aarch64-linux-gnu-gcc"
      elif [[ "$TARGET_TRAY_ARCH" == "x64" ]] && command -v x86_64-linux-gnu-gcc >/dev/null 2>&1; then
        compiler="x86_64-linux-gnu-gcc"
      fi
      if [[ -z "$compiler" ]]; then
        echo "error: no suitable C compiler found for Linux tray helper (${target}) on ${host_os}/${host_arch}" >&2
        exit 1
      fi
      "$compiler" -O2 -Wall -Wextra -Werror \
        -o "$out_path" "$TARGET_TRAY_SRC" -ldl -lpthread
      chmod 755 "$out_path"
      ;;
    windows)
      case "$host_os" in
        MINGW*|MSYS*|CYGWIN*)
          if command -v gcc >/dev/null 2>&1; then
            gcc -O2 -Wall -Wextra -Werror -mwindows \
              -o "$out_path" "$TARGET_TRAY_SRC" -lshell32 -luser32 -lgdi32
          elif command -v cl >/dev/null 2>&1; then
            local win_out="$out_path"
            local win_src="$TARGET_TRAY_SRC"
            if command -v cygpath >/dev/null 2>&1; then
              win_out="$(cygpath -w "$out_path")"
              win_src="$(cygpath -w "$TARGET_TRAY_SRC")"
            fi
            (
              cd "$(dirname "$out_path")"
              cl /nologo /O2 /W4 /WX "/Fe:${win_out}" "$win_src" \
                shell32.lib user32.lib gdi32.lib \
                /link /SUBSYSTEM:WINDOWS /ENTRY:mainCRTStartup
              rm -f airbridge-tray.obj
            )
          else
            echo "error: neither gcc (MinGW) nor cl (MSVC) is available to compile Windows tray helper" >&2
            exit 1
          fi
          ;;
        *)
          if command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1; then
            x86_64-w64-mingw32-gcc -O2 -Wall -Wextra -Werror -mwindows \
              -o "$out_path" "$TARGET_TRAY_SRC" -lshell32 -luser32 -lgdi32
          else
            echo "error: Windows tray helper (${target}) requires Windows (gcc/cl) or x86_64-w64-mingw32-gcc" >&2
            exit 1
          fi
          ;;
      esac
      ;;
  esac
}

require_value() {
  local flag="$1"
  local remaining="$2"
  if [[ "$remaining" -lt 2 ]]; then
    echo "error: missing value for ${flag}" >&2
    exit 1
  fi
}

cmd_list_targets() {
  if [[ $# -ne 0 ]]; then
    echo "error: list-targets does not accept arguments" >&2
    exit 1
  fi
  printf '%s\n' "${TARGET_LIST[@]}"
}

cmd_compile() {
  local target="${TARGET:-}"
  local version="${VERSION:-1.2.0}"
  local public_src="${PUBLIC_SRC:-$REPO_ROOT/server/public}"
  local work_dir="${WORK_DIR:-$GO_DIR/dist}"
  local skip_stage=false

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --target)
        require_value "$1" "$#"
        target="$2"
        shift 2
        ;;
      --version)
        require_value "$1" "$#"
        version="$2"
        shift 2
        ;;
      --public-src)
        require_value "$1" "$#"
        public_src="$2"
        shift 2
        ;;
      --work-dir)
        require_value "$1" "$#"
        work_dir="$2"
        shift 2
        ;;
      --skip-stage)
        skip_stage=true
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        echo "error: unknown option for compile: $1" >&2
        exit 1
        ;;
    esac
  done

  if [[ -z "$target" ]]; then
    echo "error: --target (or TARGET) is required for compile" >&2
    exit 1
  fi
  if [[ -z "$version" ]]; then
    echo "error: --version (or VERSION) must not be empty" >&2
    exit 1
  fi

  resolve_target "$target"

  if [[ "$skip_stage" == "false" ]]; then
    if [[ ! -f "$public_src/index.html" ]]; then
      echo "error: missing built frontend at $public_src/index.html (set PUBLIC_SRC=/path/to/public)" >&2
      exit 1
    fi
    cleanup() {
      rm -rf "$STAGE_DIR"
    }
    trap cleanup EXIT
    rm -rf "$STAGE_DIR"
    mkdir -p "$STAGE_DIR"
    cp -R "$public_src"/. "$STAGE_DIR"/
  else
    if [[ ! -f "$STAGE_DIR/index.html" ]]; then
      echo "error: --skip-stage was set, but staged frontend is missing at $STAGE_DIR/index.html" >&2
      exit 1
    fi
  fi

  mkdir -p "$work_dir"
  local abs_work_dir
  abs_work_dir="$(cd "$work_dir" && pwd)"
  local stage_bin="${abs_work_dir}/${TARGET_BIN}"
  local stage_tray="${abs_work_dir}/${TARGET_TRAY_BIN}"
  local archive="AirBridge-v${version}-${target}.${TARGET_EXT}"
  local ldflags="-s -w -X github.com/ursishant/airbridge/server-go/internal/config.Version=${version}"

  echo "Building ${archive} (${TARGET_GOOS}/${TARGET_GOARCH})..."
  (
    cd "$GO_DIR"
    CGO_ENABLED=0 GOOS="$TARGET_GOOS" GOARCH="$TARGET_GOARCH" \
      go build -tags embed_ui -trimpath -ldflags="$ldflags" \
      -o "$stage_bin" ./cmd/airbridge
  )

  compile_tray_helper "$target" "$stage_tray"
}

cmd_package() {
  local target="${TARGET:-}"
  local version="${VERSION:-1.2.0}"
  local work_dir="${WORK_DIR:-$GO_DIR/dist}"
  local out_dir="${OUT_DIR:-$GO_DIR/dist}"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --target)
        require_value "$1" "$#"
        target="$2"
        shift 2
        ;;
      --version)
        require_value "$1" "$#"
        version="$2"
        shift 2
        ;;
      --work-dir)
        require_value "$1" "$#"
        work_dir="$2"
        shift 2
        ;;
      --out-dir)
        require_value "$1" "$#"
        out_dir="$2"
        shift 2
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        echo "error: unknown option for package: $1" >&2
        exit 1
        ;;
    esac
  done

  if [[ -z "$target" ]]; then
    echo "error: --target (or TARGET) is required for package" >&2
    exit 1
  fi
  if [[ -z "$version" ]]; then
    echo "error: --version (or VERSION) must not be empty" >&2
    exit 1
  fi

  resolve_target "$target"

  if [[ ! -d "$work_dir" ]]; then
    echo "error: work directory does not exist: $work_dir" >&2
    exit 1
  fi
  local abs_work_dir
  abs_work_dir="$(cd "$work_dir" && pwd)"
  local stage_bin="${abs_work_dir}/${TARGET_BIN}"
  local stage_tray="${abs_work_dir}/${TARGET_TRAY_BIN}"
  if [[ ! -f "$stage_bin" ]]; then
    echo "error: compiled binary not found at $stage_bin" >&2
    exit 1
  fi
  if [[ ! -f "$stage_tray" ]]; then
    echo "error: compiled tray helper not found at $stage_tray" >&2
    exit 1
  fi

  mkdir -p "$out_dir"
  local abs_out_dir
  abs_out_dir="$(cd "$out_dir" && pwd)"
  local archive="AirBridge-v${version}-${target}.${TARGET_EXT}"
  local archive_path="${abs_out_dir}/${archive}"

  rm -f "$archive_path"
  if [[ "$TARGET_EXT" == "tar.xz" ]]; then
    XZ_OPT=-9 tar -C "$abs_work_dir" -cJf "$archive_path" "$TARGET_BIN" "$TARGET_TRAY_BIN"
  else
    if command -v zip >/dev/null 2>&1; then
      (cd "$abs_work_dir" && zip -9 -q "$archive_path" "$TARGET_BIN" "$TARGET_TRAY_BIN")
    elif command -v 7z >/dev/null 2>&1; then
      (cd "$abs_work_dir" && 7z a -tzip -mx=9 "$archive_path" "$TARGET_BIN" "$TARGET_TRAY_BIN" >/dev/null)
    else
      echo "error: neither zip nor 7z is available to package $archive" >&2
      exit 1
    fi
  fi

  (
    cd "$abs_out_dir"
    local hash
    if command -v sha256sum >/dev/null 2>&1; then
      hash="$(sha256sum "$archive" | awk '{print $1}')"
    else
      hash="$(shasum -a 256 "$archive" | awk '{print $1}')"
    fi
    printf '%s  %s\n' "$hash" "$archive" > "SHA256SUMS-${target}.txt"
  )

  local raw_bytes tray_bytes comp_bytes
  raw_bytes="$(wc -c < "$stage_bin" | tr -d '[:space:]')"
  tray_bytes="$(wc -c < "$stage_tray" | tr -d '[:space:]')"
  comp_bytes="$(wc -c < "$archive_path" | tr -d '[:space:]')"
  echo "  raw=${raw_bytes}B  tray=${tray_bytes}B  compressed=${comp_bytes}B  archive=${archive}"
}

main() {
  if [[ $# -lt 1 ]]; then
    usage >&2
    exit 1
  fi

  local subcommand="$1"
  shift
  case "$subcommand" in
    list-targets)
      cmd_list_targets "$@"
      ;;
    compile)
      cmd_compile "$@"
      ;;
    package)
      cmd_package "$@"
      ;;
    -h|--help)
      usage
      ;;
    *)
      echo "error: unknown subcommand '${subcommand}'" >&2
      usage >&2
      exit 1
      ;;
  esac
}

main "$@"
