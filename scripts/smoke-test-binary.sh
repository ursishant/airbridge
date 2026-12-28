#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: smoke-test-binary.sh --bin <path> [options]

Options:
  --bin <path>                  Path to the AirBridge binary to test (required)
  --expected-version <version>  Expected currentVersion in /api/update/status (optional)
  --label <name>                Target label for logs (optional; defaults to binary basename)
  --port <port>                 Port to bind on 127.0.0.1 (optional; default: 5059)
  --work-dir <dir>              Temporary working directory (optional; default: ${RUNNER_TEMP:-/tmp}/airbridge-smoke)
  -h, --help                    Show this help message
EOF
}

BIN_PATH=""
EXPECTED_VERSION=""
LABEL=""
PORT="5059"
WORK_DIR="${RUNNER_TEMP:-/tmp}/airbridge-smoke"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --bin)
      if [ "$#" -lt 2 ]; then
        echo "error: --bin requires a value" >&2
        exit 1
      fi
      BIN_PATH="$2"
      shift 2
      ;;
    --expected-version)
      if [ "$#" -lt 2 ]; then
        echo "error: --expected-version requires a value" >&2
        exit 1
      fi
      EXPECTED_VERSION="$2"
      shift 2
      ;;
    --label)
      if [ "$#" -lt 2 ]; then
        echo "error: --label requires a value" >&2
        exit 1
      fi
      LABEL="$2"
      shift 2
      ;;
    --port)
      if [ "$#" -lt 2 ]; then
        echo "error: --port requires a value" >&2
        exit 1
      fi
      PORT="$2"
      shift 2
      ;;
    --work-dir)
      if [ "$#" -lt 2 ]; then
        echo "error: --work-dir requires a value" >&2
        exit 1
      fi
      WORK_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ -z "$BIN_PATH" ]; then
  echo "error: --bin is required" >&2
  usage >&2
  exit 1
fi

if [ ! -f "$BIN_PATH" ]; then
  echo "error: binary not found at ${BIN_PATH}" >&2
  exit 1
fi

if [ ! -x "$BIN_PATH" ]; then
  echo "error: binary is not executable: ${BIN_PATH}" >&2
  exit 1
fi

if [[ ! "$PORT" =~ ^[1-9][0-9]*$ ]] || [ "$PORT" -gt 65535 ]; then
  echo "error: invalid --port '${PORT}' (expected integer 1-65535)" >&2
  exit 1
fi

if [ -z "$WORK_DIR" ] || [ "$WORK_DIR" = "/" ]; then
  echo "error: invalid --work-dir '${WORK_DIR}'" >&2
  exit 1
fi

if [ -z "$LABEL" ]; then
  LABEL="$(basename "$BIN_PATH")"
fi

UPLOADS_DIR="${WORK_DIR}/uploads"
DATA_DIR="${WORK_DIR}/data"
LOG_FILE="${WORK_DIR}/server.log"

rm -rf "$UPLOADS_DIR" "$DATA_DIR"
mkdir -p "$UPLOADS_DIR" "$DATA_DIR"

dump_server_log() {
  echo "=== SERVER LOG ===" >&2
  cat "$LOG_FILE" >&2 || true
}

PID=""
cleanup() {
  if [ -n "$PID" ]; then
    kill "$PID" >/dev/null 2>&1 || true
    wait "$PID" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

PORT="$PORT" \
  DISABLE_HTTPS=1 \
  AUTO_OPEN=false \
  AIRBRIDGE_DISABLE_AUTO_UPDATE=1 \
  AIRBRIDGE_UPLOADS_DIR="$UPLOADS_DIR" \
  AIRBRIDGE_DATA_DIR="$DATA_DIR" \
  "$BIN_PATH" > "$LOG_FILE" 2>&1 &
PID=$!

BASE_URL="http://127.0.0.1:${PORT}"
READY=0
for ((i = 0; i < 60; i++)); do
  if ! kill -0 "$PID" >/dev/null 2>&1; then
    echo "error: ${LABEL} binary exited early!" >&2
    break
  fi
  if curl -sf "${BASE_URL}/api/info" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.25
done

if [ "$READY" -ne 1 ]; then
  echo "error: ${LABEL} binary did not become ready on ${BASE_URL}/api/info" >&2
  dump_server_log
  exit 1
fi

if ! INFO_BODY="$(curl -sf "${BASE_URL}/api/info")"; then
  echo "error: GET ${BASE_URL}/api/info failed" >&2
  dump_server_log
  exit 1
fi
if [[ "$INFO_BODY" != *"\"port\":${PORT}"* ]]; then
  echo "error: GET ${BASE_URL}/api/info did not contain \"port\":${PORT}" >&2
  dump_server_log
  exit 1
fi

if ! HOME_BODY="$(curl -sf "${BASE_URL}/")"; then
  echo "error: GET ${BASE_URL}/ failed" >&2
  dump_server_log
  exit 1
fi
if ! printf '%s\n' "$HOME_BODY" | grep -Fi 'AirBridge' >/dev/null; then
  echo "error: GET ${BASE_URL}/ did not contain AirBridge" >&2
  dump_server_log
  exit 1
fi

JOIN_STATUS="$(curl -s -o /dev/null -w '%{http_code}' "${BASE_URL}/join" || true)"
if [[ ! "$JOIN_STATUS" =~ ^2[0-9]{2}$ ]]; then
  echo "error: GET ${BASE_URL}/join returned HTTP ${JOIN_STATUS} (expected 2xx)" >&2
  dump_server_log
  exit 1
fi

if ! UPDATE_BODY="$(curl -sf "${BASE_URL}/api/update/status")"; then
  echo "error: GET ${BASE_URL}/api/update/status failed" >&2
  dump_server_log
  exit 1
fi
if [ -n "$EXPECTED_VERSION" ]; then
  if [[ "$UPDATE_BODY" != *"\"currentVersion\":\"${EXPECTED_VERSION}\""* ]]; then
    echo "error: GET ${BASE_URL}/api/update/status did not contain \"currentVersion\":\"${EXPECTED_VERSION}\"" >&2
    dump_server_log
    exit 1
  fi
else
  if [[ "$UPDATE_BODY" != *'"currentVersion"'* ]]; then
    echo "error: GET ${BASE_URL}/api/update/status did not contain \"currentVersion\"" >&2
    dump_server_log
    exit 1
  fi
fi

if [ -n "$EXPECTED_VERSION" ]; then
  echo "Smoke test passed for ${LABEL} (version ${EXPECTED_VERSION})"
else
  echo "Smoke test passed for ${LABEL}"
fi
