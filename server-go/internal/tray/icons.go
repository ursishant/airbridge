package tray

import _ "embed"

//go:embed icon.png
var trayIconPNG []byte

//go:embed icon.ico
var trayIconICO []byte

func platformIconBytes(goos string) []byte {
	if goos == "windows" {
		return trayIconICO
	}
	return trayIconPNG
}
