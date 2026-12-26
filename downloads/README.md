# AirBridge Downloads (No Node.js Required)

Standalone single-file host and CLI binaries for **macOS**, **Windows**, and **Linux**. Install via your package manager or download the binary for your computer: run it with no arguments to launch the web server and system tray, or pass any `airbridge` CLI subcommand directly without installing Node.js.

Receiver devices (Android, iOS, tablets, other laptops) do not need any download or install.

Latest release page: https://github.com/ursishant/airbridge/releases/latest

## One-Command Package Manager Installs

| Platform | Manager | Command |
|:---|:---|:---|
| macOS / Linux | Homebrew | `brew tap ursishant/tap && brew install airbridge` |
| Windows | Scoop | `scoop bucket add ursishant https://github.com/ursishant/scoop-bucket && scoop install airbridge` |
| Windows | winget | `winget install Ursishant.AirBridge` |
| Debian / Ubuntu | apt (`.deb`) | `sudo apt install ./airbridge_1.1.0_amd64.deb` |
| Cross-Platform (Node >= 20) | npm | `npm install -g airbridge-mac-android` |

## Unified Server & CLI Usage

```bash
# Start the local server, web UI, and system tray
airbridge

# Start silently in the background (headless / no browser auto-open)
airbridge --hidden

# Run CLI commands directly from the standalone binary (no Node.js required)
airbridge --version
airbridge --help
airbridge status
airbridge send report.pdf --qr
airbridge autostart on
airbridge context-menu on
```

## v1.1.0 Direct Downloads

| Platform | Download | Compressed Size |
|:---|:---|:---:|
| macOS (Apple Silicon M1+) | [AirBridge-v1.1.0-macos-arm64.tar.xz](https://github.com/ursishant/airbridge/releases/download/v1.1.0/AirBridge-v1.1.0-macos-arm64.tar.xz) | ~19 MB |
| macOS (Intel x64) | [AirBridge-v1.1.0-macos-x64.tar.xz](https://github.com/ursishant/airbridge/releases/download/v1.1.0/AirBridge-v1.1.0-macos-x64.tar.xz) | ~21 MB |
| Windows (64-bit) | [AirBridge-v1.1.0-windows-x64.zip](https://github.com/ursishant/airbridge/releases/download/v1.1.0/AirBridge-v1.1.0-windows-x64.zip) | ~26 MB |
| Linux (x64 `.tar.xz`) | [AirBridge-v1.1.0-linux-x64.tar.xz](https://github.com/ursishant/airbridge/releases/download/v1.1.0/AirBridge-v1.1.0-linux-x64.tar.xz) | ~23 MB |
| Linux (ARM64 `.tar.xz`) | [AirBridge-v<version>-linux-arm64.tar.xz](https://github.com/ursishant/airbridge/releases/latest) *(releases after v1.1.0)* | ~22 MB |
| Linux (Debian/Ubuntu `.deb`) | [airbridge_1.1.0_amd64.deb](https://github.com/ursishant/airbridge/releases/download/v1.1.0/airbridge_1.1.0_amd64.deb) | ~24 MB |
| SHA-256 Checksums | [SHA256SUMS.txt](https://github.com/ursishant/airbridge/releases/download/v1.1.0/SHA256SUMS.txt) | < 1 KB |

> **Docker / NAS / Raspberry Pi**: Multi-arch container images (`linux/amd64` and `linux/arm64`) are also published to `ghcr.io/ursishant/airbridge:latest`. Download [`docker-compose.yml`](../docker-compose.yml) and run `docker compose up -d` (upgrade with `docker compose pull && docker compose up -d`).

## How Automatic Updates Work

- Standalone binaries check `releases/latest` on GitHub in the background 3 seconds after launch.
- When a new version tag (for example `v1.2.0`) is published, the binary downloads the matching OS archive and `SHA256SUMS.txt` over HTTPS, verifies the SHA-256 checksum, and installs the update safely.
- Restart AirBridge once the console logs that the update is installed.
- Normal commits to `main` do not trigger updates; updates happen when a new version release tag is published.
- To disable auto-updates, set `AIRBRIDGE_DISABLE_AUTO_UPDATE=1`.

## First-Run Notes

- Binaries are currently unsigned:
  - **macOS:** right-click `AirBridge-macos-arm64` (or `x64`) -> **Open**, then confirm.
  - **Windows:** click **More info** -> **Run anyway** if SmartScreen prompts.
  - **Linux (x64):** run `tar -xJf AirBridge-v1.1.0-linux-x64.tar.xz && chmod +x AirBridge-linux-x64 && ./AirBridge-linux-x64`.
  - **Linux (ARM64):** run `tar -xJf AirBridge-v<version>-linux-arm64.tar.xz && chmod +x AirBridge-linux-arm64 && ./AirBridge-linux-arm64`.
- The default opened URL is your machine's LAN IP (`http://192.168.x.x:5050`) so other devices on the same Wi-Fi can connect immediately.
