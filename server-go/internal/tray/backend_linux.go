//go:build linux

package tray

import (
	"log"

	"github.com/godbus/dbus/v5"
)

func platformTrayAvailable() bool {
	if _, err := dbus.SessionBus(); err != nil {
		log.Printf("tray disabled: D-Bus session bus unavailable (%v)", err)
		return false
	}
	return true
}
