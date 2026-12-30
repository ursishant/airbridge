//go:build linux || windows || (darwin && cgo)

package tray

import "fyne.io/systray"

type systrayMenuItem struct {
	item *systray.MenuItem
}

func (m *systrayMenuItem) SetTitle(title string)    { m.item.SetTitle(title) }
func (m *systrayMenuItem) Enable()                  { m.item.Enable() }
func (m *systrayMenuItem) Disable()                 { m.item.Disable() }
func (m *systrayMenuItem) Check()                   { m.item.Check() }
func (m *systrayMenuItem) Uncheck()                 { m.item.Uncheck() }
func (m *systrayMenuItem) Show()                    { m.item.Show() }
func (m *systrayMenuItem) Hide()                    { m.item.Hide() }
func (m *systrayMenuItem) Clicked() <-chan struct{} { return m.item.ClickedCh }

type systrayBackend struct{}

func newDefaultBackend() Backend {
	return &systrayBackend{}
}

func (b *systrayBackend) Available() bool {
	return platformTrayAvailable()
}

func (b *systrayBackend) Run(onReady, onExit func()) {
	systray.Run(onReady, onExit)
}

func (b *systrayBackend) Quit() {
	systray.Quit()
}

func (b *systrayBackend) SetIcon(iconBytes []byte) {
	if len(iconBytes) > 0 {
		systray.SetIcon(iconBytes)
	}
}

func (b *systrayBackend) SetTooltip(tooltip string) {
	systray.SetTooltip(tooltip)
}

func (b *systrayBackend) AddMenuItem(title, tooltip string) MenuItemHandle {
	return &systrayMenuItem{item: systray.AddMenuItem(title, tooltip)}
}

func (b *systrayBackend) AddMenuItemCheckbox(title, tooltip string, checked bool) MenuItemHandle {
	return &systrayMenuItem{item: systray.AddMenuItemCheckbox(title, tooltip, checked)}
}

func (b *systrayBackend) AddSeparator() {
	systray.AddSeparator()
}
