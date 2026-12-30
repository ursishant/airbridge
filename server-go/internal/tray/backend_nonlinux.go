//go:build windows || (darwin && cgo)

package tray

func platformTrayAvailable() bool {
	return true
}
