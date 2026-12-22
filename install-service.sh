#!/usr/bin/env bash

# Register AirBridge LaunchAgent background service (and optional Finder Quick Action)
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
            echo "Usage: ./install-service.sh [--no-context-menu] [--no-open] [--no-start]"
            echo ""
            echo "Options:"
            echo "  --no-context-menu  Skip installing the Finder 'Send with AirBridge' Quick Action"
            echo "  --no-open          Do not open the AirBridge dashboard in the browser"
            echo "  --no-start         Write LaunchAgent plist without reloading immediately"
            exit 0
            ;;
        *)
            echo "[WARN] Unknown option: $arg"
            ;;
    esac
done

DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null 2>&1 && pwd )"
mkdir -p ~/Library/LaunchAgents
LOG_DIR="$HOME/Library/Logs/AirBridge"
mkdir -p "$LOG_DIR"
chmod 700 "$LOG_DIR"

NODE_BIN=$(command -v node || echo "/opt/homebrew/bin/node")

ACTIVE_PORT=$(cd "$DIR" && "$NODE_BIN" -e '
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

cat <<EOF > ~/Library/LaunchAgents/com.airbridge.server.plist
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.airbridge.server</string>
    <key>ProgramArguments</key>
    <array>
        <string>$NODE_BIN</string>
        <string>server/index.js</string>
    </array>
    <key>WorkingDirectory</key>
    <string>$DIR</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>AUTO_OPEN</key>
        <string>false</string>
        <key>AIRBRIDGE_SUPERVISED</key>
        <string>1</string>
        <key>PATH</key>
        <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>$LOG_DIR/airbridge.log</string>
    <key>StandardErrorPath</key>
    <string>$LOG_DIR/airbridge.log</string>
</dict>
</plist>
EOF

if [ "$START_SERVICE" -eq 1 ]; then
    launchctl unload ~/Library/LaunchAgents/com.airbridge.server.plist 2>/dev/null || true
    launchctl load ~/Library/LaunchAgents/com.airbridge.server.plist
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
if [ "$START_SERVICE" -eq 1 ]; then
    sleep 1.2
fi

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

if [ "$OPEN_BROWSER" -eq 1 ] && [ "${AIRBRIDGE_NONINTERACTIVE:-0}" != "1" ]; then
    open "http://localhost:${ACTIVE_PORT}" 2>/dev/null || true
fi

