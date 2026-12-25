#!/usr/bin/env bash

# Register AirBridge LaunchAgent background service (and optional Finder Quick Action)
INSTALL_CONTEXT_MENU=1
for arg in "$@"; do
    case "$arg" in
        --no-context-menu)
            INSTALL_CONTEXT_MENU=0
            ;;
        -h|--help)
            echo "Usage: ./install-service.sh [--no-context-menu]"
            echo ""
            echo "Options:"
            echo "  --no-context-menu  Skip installing the Finder 'Send with AirBridge' Quick Action"
            exit 0
            ;;
        *)
            echo "[WARN] Unknown option: $arg"
            ;;
    esac
done

DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null 2>&1 && pwd )"
NODE_BIN=$(command -v node || echo "/opt/homebrew/bin/node")

if [ ! -x "$NODE_BIN" ]; then
    echo "[ERROR] Node.js is required to install the AirBridge background service." >&2
    exit 1
fi

if ! "$NODE_BIN" "$DIR/bin/airbridge.js" autostart on >/dev/null; then
    echo "[ERROR] Failed to register AirBridge LaunchAgent service." >&2
    exit 1
fi

CONTEXT_MENU_STATUS="Skipped (--no-context-menu)"
if [ "$INSTALL_CONTEXT_MENU" -eq 1 ] && [ -f "$DIR/bin/airbridge.js" ]; then
    if "$NODE_BIN" "$DIR/bin/airbridge.js" install-context-menu >/dev/null 2>&1; then
        CONTEXT_MENU_STATUS="Installed (Finder Quick Action: Send with AirBridge)"
    else
        CONTEXT_MENU_STATUS="Failed (run: node bin/airbridge.js install-context-menu)"
    fi
fi

# Wait briefly for daemon to initialize port
sleep 1.2

ACTIVE_PORT="${PORT:-}"
if [ -z "$ACTIVE_PORT" ] && [ -x "$NODE_BIN" ]; then
    ACTIVE_PORT=$("$NODE_BIN" "$DIR/bin/lib/printPort.js" 2>/dev/null || echo "5050")
fi
ACTIVE_PORT=${ACTIVE_PORT:-5050}

PRIMARY_IP=$(ipconfig getifaddr en0 2>/dev/null || echo "localhost")
if command -v curl &>/dev/null; then
    INFO=$(curl -s "http://localhost:${ACTIVE_PORT}/api/info" 2>/dev/null || echo "")
    if [ -n "$INFO" ]; then
        DETECTED_IP=$(echo "$INFO" | grep -o '"primaryIp":"[^"]*' | cut -d'"' -f4)
        if [ -n "$DETECTED_IP" ]; then
            PRIMARY_IP="$DETECTED_IP"
        fi
    fi
fi

echo ""
echo "============================================================"
echo "   AirBridge: Background Auto-Start Service Installed!      "
echo "============================================================"
echo ""
echo "  Host (This Mac):         http://localhost:${ACTIVE_PORT}"
echo "  Office / Mobile Devices: http://${PRIMARY_IP}:${ACTIVE_PORT}"
echo "  Save Directory:          ~/Downloads/AirBridge"
echo "  Context Menu:            ${CONTEXT_MENU_STATUS}"
echo ""
echo "  [Status] Running silently in the background 24/7."
echo "  AirBridge starts automatically whenever this Mac boots."
echo "  Opening http://localhost:${ACTIVE_PORT} in your browser..."
echo "============================================================"
echo ""

open "http://localhost:${ACTIVE_PORT}" 2>/dev/null || true

