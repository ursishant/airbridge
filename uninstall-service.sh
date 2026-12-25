#!/usr/bin/env bash

DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null 2>&1 && pwd )"
NODE_BIN=$(command -v node || echo "/opt/homebrew/bin/node")

# Unregister AirBridge LaunchAgent, Finder Quick Action, and stop running server via CLI
if [ -x "$NODE_BIN" ] && [ -f "$DIR/bin/airbridge.js" ]; then
    "$NODE_BIN" "$DIR/bin/airbridge.js" autostart off >/dev/null 2>&1 || true
    "$NODE_BIN" "$DIR/bin/airbridge.js" uninstall-context-menu >/dev/null 2>&1 || true
    "$NODE_BIN" "$DIR/bin/airbridge.js" stop >/dev/null 2>&1 || true
else
    # Fallback teardown when Node.js is unavailable
    launchctl bootout "gui/$(id -u)/com.airbridge.server" 2>/dev/null || true
    launchctl unload ~/Library/LaunchAgents/com.airbridge.server.plist 2>/dev/null || true
    rm -f ~/Library/LaunchAgents/com.airbridge.server.plist
fi
rm -rf "$HOME/Library/Services/Send with AirBridge.workflow"

# Resolve persisted HTTP port for final fallback port cleanup
TARGET_PORT="${PORT:-}"
if [ -z "$TARGET_PORT" ] && [ -x "$NODE_BIN" ] && [ -f "$DIR/bin/lib/printPort.js" ]; then
    TARGET_PORT=$("$NODE_BIN" "$DIR/bin/lib/printPort.js" 2>/dev/null || echo "5050")
fi
TARGET_PORT=${TARGET_PORT:-5050}

# Fallback: terminate any remaining process still listening on the active port

PIDS=$(lsof -ti ":${TARGET_PORT}" 2>/dev/null || true)
if [ -n "$PIDS" ]; then
    while IFS= read -r pid; do
        if [ -n "$pid" ]; then
            kill -9 "$pid" 2>/dev/null || true
        fi
    done <<< "$PIDS"
fi

echo "[Status] AirBridge background service stopped and uninstalled."

