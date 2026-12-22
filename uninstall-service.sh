#!/usr/bin/env bash

KEEP_RUNNING=0
for arg in "$@"; do
    case "$arg" in
        --keep-running)
            KEEP_RUNNING=1
            ;;
        -h|--help)
            echo "Usage: ./uninstall-service.sh [--keep-running]"
            exit 0
            ;;
        *)
            echo "[WARN] Unknown option: $arg"
            ;;
    esac
done

DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null 2>&1 && pwd )"
NODE_BIN=$(command -v node || echo "/opt/homebrew/bin/node")

# Unregister AirBridge LaunchAgent background service
if [ "$KEEP_RUNNING" -eq 0 ]; then
    launchctl bootout "gui/$(id -u)/com.airbridge.server" 2>/dev/null || true
    launchctl unload ~/Library/LaunchAgents/com.airbridge.server.plist 2>/dev/null || true
fi
rm -f ~/Library/LaunchAgents/com.airbridge.server.plist

if [ "$KEEP_RUNNING" -eq 0 ]; then
    # Remove Finder Quick Action / Services registration
    if [ -x "$NODE_BIN" ] && [ -f "$DIR/bin/airbridge.js" ]; then
        "$NODE_BIN" "$DIR/bin/airbridge.js" uninstall-context-menu >/dev/null 2>&1 || true
    fi
    rm -rf "$HOME/Library/Services/Send with AirBridge.workflow"

    # Resolve persisted httpPort and PID file instead of assuming port 5050
    TARGET_PORT="5050"
    SERVER_PID=""
    if [ -x "$NODE_BIN" ] && [ -f "$DIR/server/lib/stateStore.js" ]; then
        TARGET_PORT=$(cd "$DIR" && "$NODE_BIN" -e '
          const fs = require("fs");
          const path = require("path");
          const { getAppDataDir } = require("./server/lib/stateStore");
          const { resolveStartupNetworkConfig } = require("./server/lib/networkSettings");
          try {
            const statePath = path.join(getAppDataDir(), ".airbridge_state.json");
            const parsed = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
            const envCopy = { ...process.env };
            delete envCopy.PORT;
            const cfg = resolveStartupNetworkConfig(envCopy, parsed.networkSettings);
            process.stdout.write(String(cfg.httpPort || 5050));
          } catch {
            process.stdout.write("5050");
          }
        ' 2>/dev/null || echo "5050")

        SERVER_PID=$(cd "$DIR" && "$NODE_BIN" -e '
          const fs = require("fs");
          const { getAppDataDir } = require("./server/lib/stateStore");
          const { getHostTokenFilePath } = require("./server/security/hostRuntimeToken");
          try {
            const tokenPath = getHostTokenFilePath(getAppDataDir(), Number(process.argv[1]));
            if (!tokenPath || !fs.existsSync(tokenPath)) process.exit(0);
            const parsed = JSON.parse(fs.readFileSync(tokenPath, "utf8"));
            if (parsed && Number.isInteger(parsed.pid) && parsed.pid > 0) {
              process.stdout.write(String(parsed.pid));
            }
          } catch {}
        ' "$TARGET_PORT" 2>/dev/null || true)
    fi

    if [ -n "$SERVER_PID" ]; then
        kill -TERM "$SERVER_PID" 2>/dev/null || true
    else
        PIDS=$(lsof -ti ":${TARGET_PORT}" 2>/dev/null || true)
        if [ -n "$PIDS" ]; then
            while IFS= read -r pid; do
                if [ -n "$pid" ]; then
                    kill -TERM "$pid" 2>/dev/null || true
                fi
            done <<< "$PIDS"
        fi
    fi
fi

echo "[Status] AirBridge background service stopped and uninstalled."

