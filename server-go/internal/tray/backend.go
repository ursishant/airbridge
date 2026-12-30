package tray

// MenuItemHandle abstracts a single native system tray menu entry.
type MenuItemHandle interface {
	SetTitle(title string)
	Enable()
	Disable()
	Check()
	Uncheck()
	Show()
	Hide()
	Clicked() <-chan struct{}
}

// Backend abstracts the OS system tray implementation so Manager can be
// driven by fyne.io/systray in production and by fakes in unit tests.
type Backend interface {
	Available() bool
	Run(onReady, onExit func())
	Quit()
	SetIcon(iconBytes []byte)
	SetTooltip(tooltip string)
	AddMenuItem(title, tooltip string) MenuItemHandle
	AddMenuItemCheckbox(title, tooltip string, checked bool) MenuItemHandle
	AddSeparator()
}
