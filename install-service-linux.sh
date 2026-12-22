#!/usr/bin/env bash

# Register AirBridge Linux user-level background service (systemd --user with XDG autostart fallback)
set -e

INSTALL_CONTEXT_MENU=1
OPEN_BROWSER=1
START_SERVICE=1

for arg in "$@"; do
    case "$arg" in
        --no-context-menu)
            INSTALL_CONTEXT_MENU=0
            ;;
        --no-open)
            OPEN_BROWSER=0
            ;;
        --no-start)
            START_SERVICE=0
            ;;
        -h|--help)
            echo "Usage: ./install-service-linux.sh [--no-context-menu] [--no-open] [--no-start]"
            echo ""
            echo "Options:"
            echo "  --no-context-menu  Skip installing the Linux file manager 'Send with AirBridge' action"
            echo "  --no-open          Do not open the AirBridge dashboard in the browser"
            echo "  --no-start         Register startup service without starting a new process immediately"
            exit 0
            ;;
        *)
            echo "[WARN] Unknown option: $arg"
            ;;
    esac
done

DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null 2>&1 && pwd )"
cd "$DIR"

NODE_BIN=$(command -v node || true)
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
    echo "[Error] Node.js is not found. Please install Node.js 20+ from https://nodejs.org"
    exit 1
fi

XDG_CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}"
SYSTEMD_USER_DIR="$XDG_CONFIG_DIR/systemd/user"
SYSTEMD_UNIT_PATH="$SYSTEMD_USER_DIR/airbridge.service"
AUTOSTART_DIR="$XDG_CONFIG_DIR/autostart"
DESKTOP_FILE_PATH="$AUTOSTART_DIR/airbridge.desktop"
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/airbridge"
mkdir -p "$LOG_DIR"
chmod 700 "$LOG_DIR"

resolve_airbridge_port() {
    "$NODE_BIN" -e '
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
    ' 2>/dev/null || echo "5050"
}

ACTIVE_PORT=$(resolve_airbridge_port)
INSTALL_METHOD="xdg-autostart"

if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    INSTALL_METHOD="systemd-user"
    mkdir -p "$SYSTEMD_USER_DIR"
    rm -f "$DESKTOP_FILE_PATH"

    cat <<EOF > "$SYSTEMD_UNIT_PATH"
[Unit]
Description=AirBridge Local LAN File Transfer & Clipboard Sync
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$DIR
Environment=AUTO_OPEN=false
Environment=AIRBRIDGE_SUPERVISED=1
ExecStart=$NODE_BIN $DIR/server/index.js
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
EOF

    systemctl --user daemon-reload
    if [ "$START_SERVICE" -eq 1 ]; then
        systemctl --user enable --now airbridge.service
    else
        systemctl --user enable airbridge.service
    fi
else
    mkdir -p "$AUTOSTART_DIR"
    cat <<EOF > "$DESKTOP_FILE_PATH"
[Desktop Entry]
Type=Application
Version=1.0
Name=AirBridge
Comment=Local LAN file transfer and live clipboard sync
Exec=env AUTO_OPEN=false $NODE_BIN $DIR/server/index.js
Path=$DIR
Terminal=false
X-GNOME-Autostart-enabled=true
EOF

    if [ "$START_SERVICE" -eq 1 ]; then
        if ! curl -s "http://localhost:${ACTIVE_PORT}/api/info" >/dev/null 2>&1; then
            nohup env AUTO_OPEN=false "$NODE_BIN" "$DIR/server/index.js" > "$LOG_DIR/airbridge.log" 2>&1 &
        fi
    fi
fi

CONTEXT_MENU_STATUS="Skipped (--no-context-menu)"
if [ "$INSTALL_CONTEXT_MENU" -eq 1 ] && [ -f "$DIR/bin/airbridge.js" ]; then
    if "$NODE_BIN" "$DIR/bin/airbridge.js" install-context-menu >/dev/null 2>&1; then
        CONTEXT_MENU_STATUS="Installed (Linux file manager action: Send with AirBridge)"
    else
        CONTEXT_MENU_STATUS="Failed (run: node bin/airbridge.js install-context-menu)"
    fi
fi

if [ "$START_SERVICE" -eq 1 ]; then
    sleep 1
fi

PRIMARY_IP="localhost"
if command -v curl >/dev/null 2>&1; then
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
echo "   AirBridge: Linux Auto-Start Service Installed!           "
echo "============================================================"
echo ""
echo "  Method:                  ${INSTALL_METHOD}"
echo "  Host (This Linux PC):    http://localhost:${ACTIVE_PORT}"
echo "  Office / Mobile Devices: http://${PRIMARY_IP}:${ACTIVE_PORT}"
echo "  Save Directory:          ~/Downloads/AirBridge"
echo "  Context Menu:            ${CONTEXT_MENU_STATUS}"
echo "============================================================"
echo ""

if [ "$OPEN_BROWSER" -eq 1 ] && [ "${AIRBRIDGE_NONINTERACTIVE:-0}" != "1" ]; then
    xdg-open "http://localhost:${ACTIVE_PORT}" >/dev/null 2>&1 || true
fi
