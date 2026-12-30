#!/usr/bin/env bash
set -euo pipefail

# Thin compatibility wrapper delegating Pure-Go installs to root install.sh --channel go-beta.

SCRIPT_SOURCE="${BASH_SOURCE[0]:-}"
if [[ -n "$SCRIPT_SOURCE" && -f "$SCRIPT_SOURCE" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_SOURCE")" && pwd)"
  ROOT_INSTALLER="$(cd "$SCRIPT_DIR/.." && pwd)/install.sh"
  if [[ -f "$ROOT_INSTALLER" ]]; then
    if [[ $# -gt 0 ]]; then
      exec "${BASH:-bash}" "$ROOT_INSTALLER" --channel go-beta "$@"
    else
      exec "${BASH:-bash}" "$ROOT_INSTALLER" --channel go-beta
    fi
  fi
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "error: curl is required to download AirBridge" >&2
  exit 1
fi

REPO="${AIRBRIDGE_REPO:-ursishant/airbridge}"
RELEASE_TAG=""
NEXT_ARG=""
if [[ $# -gt 0 ]]; then
  for arg in "$@"; do
    if [[ "$NEXT_ARG" == "tag" ]]; then
      RELEASE_TAG="$arg"
      NEXT_ARG=""
      continue
    elif [[ "$NEXT_ARG" == "skip" ]]; then
      NEXT_ARG=""
      continue
    fi
    case "$arg" in
      --tag)
        NEXT_ARG="tag"
        ;;
      --channel|--from|--port|--https-port|--app-dir|--app-name)
        NEXT_ARG="skip"
        ;;
    esac
  done
fi

TMP_INSTALLER="$(mktemp)"
trap 'rm -f "$TMP_INSTALLER"' EXIT

REF="${RELEASE_TAG:-main}"
PRIMARY_URL="https://raw.githubusercontent.com/$REPO/$REF/install.sh"
if ! curl -fsSL "$PRIMARY_URL" -o "$TMP_INSTALLER" || [[ ! -s "$TMP_INSTALLER" ]]; then
  if [[ "$REF" != "main" ]]; then
    echo "Warning: could not download install.sh for ref '$REF'; falling back to 'main'." >&2
    FALLBACK_URL="https://raw.githubusercontent.com/$REPO/main/install.sh"
    if ! curl -fsSL "$FALLBACK_URL" -o "$TMP_INSTALLER" || [[ ! -s "$TMP_INSTALLER" ]]; then
      echo "error: failed to download AirBridge installer from $PRIMARY_URL or $FALLBACK_URL" >&2
      exit 1
    fi
  else
    echo "error: failed to download AirBridge installer from $PRIMARY_URL" >&2
    exit 1
  fi
fi

status=0
if [[ $# -gt 0 ]]; then
  "${BASH:-bash}" -s -- --channel go-beta "$@" < "$TMP_INSTALLER" || status=$?
else
  "${BASH:-bash}" -s -- --channel go-beta < "$TMP_INSTALLER" || status=$?
fi
exit "$status"
