#!/usr/bin/env bash

# Unregister and stop AirBridge Linux user-level background service
KEEP_RUNNING=0
for arg in "$@"; do
    case "$arg" in
        --keep-running)
            KEEP_RUNNING=1
            ;;
        -h|--help)
            echo "Usage: ./uninstall-service-linux.sh [--keep-running]"
            echo ""
            echo "Options:"
            echo "  --keep-running  Remove startup registration without stopping the currently running server"
            exit 0
            ;;
        *)
            echo "[WARN] Unknown option: $arg"
            ;;
    esac
done

DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null 2>&1 && pwd )"
NODE_BIN=$(command -v node || true)

XDG_CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}"
SYSTEMD_UNIT_PATH="$XDG_CONFIG_DIR/systemd/user/airbridge.service"
DESKTOP_FILE_PATH="$XDG_CONFIG_DIR/autostart/airbridge.desktop"

if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    if [ "$KEEP_RUNNING" -eq 1 ]; then
        systemctl --user disable airbridge.service >/dev/null 2>&1 || true
    else
        systemctl --user disable --now airbridge.service >/dev/null 2>&1 || true
    fi
fi

rm -f "$SYSTEMD_UNIT_PATH"
rm -f "$DESKTOP_FILE_PATH"

if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user daemon-reload >/dev/null 2>&1 || true
fi

if [ "$KEEP_RUNNING" -eq 0 ]; then
    if [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] && [ -f "$DIR/bin/airbridge.js" ]; then
        "$NODE_BIN" "$DIR/bin/airbridge.js" uninstall-context-menu >/dev/null 2>&1 || true
    fi

    TARGET_PORT="5050"
    SERVER_PID=""
    if [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] && [ -f "$DIR/server/lib/stateStore.js" ]; then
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
    elif command -v lsof >/dev/null 2>&1; then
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

echo "[Status] AirBridge Linux background service uninstalled."
