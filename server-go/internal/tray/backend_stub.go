//go:build !(linux || windows || (darwin && cgo))

package tray

type stubBackend struct{}

func newDefaultBackend() Backend {
	return &stubBackend{}
}

func (b *stubBackend) Available() bool            { return false }
func (b *stubBackend) Run(onReady, onExit func()) {}
func (b *stubBackend) Quit()                      {}
func (b *stubBackend) SetIcon([]byte)             {}
func (b *stubBackend) SetTooltip(string)          {}
func (b *stubBackend) AddMenuItem(string, string) MenuItemHandle {
	return nil
}
func (b *stubBackend) AddMenuItemCheckbox(string, string, bool) MenuItemHandle {
	return nil
}
func (b *stubBackend) AddSeparator() {}
