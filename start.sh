#!/usr/bin/env bash

# AirBridge: macOS <-> Android Instant Connection
# Simple launcher script

set -e

DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null 2>&1 && pwd )"
cd "$DIR"

echo "[*] Starting AirBridge (macOS <-> Android Bridge)..."

# Check node
if ! command -v node &> /dev/null; then
    echo "[Error] Node.js is not found. Please install Node.js from https://nodejs.org"
    exit 1
fi

# If server/public doesn't exist, build it
if [ ! -d "server/public" ]; then
    echo "[*] Building frontend assets..."
    cd frontend && npm run build && cd ..
fi

# Resolve configured HTTP port (PORT env overrides persisted networkSettings, default 5050)
ACTIVE_PORT=$(node -e '
  const fs = require("fs");
  const path = require("path");
  const { getAppDataDir } = require("./server/lib/stateStore");
  const { resolveStartupNetworkConfig } = require("./server/lib/networkSettings");
  try {
    const statePath = path.join(getAppDataDir(), ".airbridge_state.json");
    const parsed = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
    const cfg = resolveStartupNetworkConfig(process.env, parsed.networkSettings);
    process.stdout.write(String(cfg.httpPort || 5050));
  } catch {
    process.stdout.write("5050");
  }
' 2>/dev/null || echo "5050")

# Check if AirBridge is already running in the background
if curl -s "http://localhost:${ACTIVE_PORT}/api/info" > /dev/null 2>&1; then
    INFO=$(curl -s "http://localhost:${ACTIVE_PORT}/api/info" 2>/dev/null || echo "")
    PRIMARY_IP=$(echo "$INFO" | grep -o '"primaryIp":"[^"]*' | cut -d'"' -f4)
    PRIMARY_IP=${PRIMARY_IP:-"127.0.0.1"}
    echo ""
    echo "============================================================"
    echo "   AirBridge is ALREADY running in the background!          "
    echo "============================================================"
    echo ""
    echo "  Host (This Machine):     http://localhost:${ACTIVE_PORT}"
    echo "  Office / Mobile Devices: http://${PRIMARY_IP}:${ACTIVE_PORT}"
    echo "  Save Directory:          ~/Downloads/AirBridge"
    echo ""
    echo "  Opening in your browser now..."
    echo "============================================================"
    echo ""
    if command -v open >/dev/null 2>&1; then
        open "http://localhost:${ACTIVE_PORT}" 2>/dev/null || true
    elif command -v xdg-open >/dev/null 2>&1; then
        xdg-open "http://localhost:${ACTIVE_PORT}" 2>/dev/null || true
    fi
    exit 0
fi

# Run server
node server/index.js

