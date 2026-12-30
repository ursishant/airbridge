package tray

import (
	"bytes"
	"context"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeMenuItem struct {
	mu         sync.Mutex
	title      string
	tooltip    string
	isCheckbox bool
	enabled    bool
	checked    bool
	hidden     bool
	clickedCh  chan struct{}
	onChange   func()
}

func (f *fakeMenuItem) SetTitle(title string) {
	f.mu.Lock()
	f.title = title
	f.mu.Unlock()
	if f.onChange != nil {
		f.onChange()
	}
}

func (f *fakeMenuItem) Enable() {
	f.mu.Lock()
	f.enabled = true
	f.mu.Unlock()
	if f.onChange != nil {
		f.onChange()
	}
}

func (f *fakeMenuItem) Disable() {
	f.mu.Lock()
	f.enabled = false
	f.mu.Unlock()
	if f.onChange != nil {
		f.onChange()
	}
}

func (f *fakeMenuItem) Check() {
	f.mu.Lock()
	f.checked = true
	f.mu.Unlock()
	if f.onChange != nil {
		f.onChange()
	}
}

func (f *fakeMenuItem) Uncheck() {
	f.mu.Lock()
	f.checked = false
	f.mu.Unlock()
	if f.onChange != nil {
		f.onChange()
	}
}

func (f *fakeMenuItem) Show() {
	f.mu.Lock()
	f.hidden = false
	f.mu.Unlock()
	if f.onChange != nil {
		f.onChange()
	}
}

func (f *fakeMenuItem) Hide() {
	f.mu.Lock()
	f.hidden = true
	f.mu.Unlock()
	if f.onChange != nil {
		f.onChange()
	}
}

func (f *fakeMenuItem) Clicked() <-chan struct{} {
	return f.clickedCh
}

func (f *fakeMenuItem) snapshot() (title string, enabled, checked, hidden bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.title, f.enabled, f.checked, f.hidden
}

type fakeBackend struct {
	available bool

	mu         sync.Mutex
	icon       []byte
	tooltip    string
	items      []*fakeMenuItem
	separators int
	quitCh     chan struct{}
	quitOnce   sync.Once
	updateCh   chan struct{}
}

func newFakeBackend(available bool) *fakeBackend {
	return &fakeBackend{
		available: available,
		quitCh:    make(chan struct{}),
		updateCh:  make(chan struct{}, 64),
	}
}

func (b *fakeBackend) notifyUpdate() {
	select {
	case b.updateCh <- struct{}{}:
	default:
	}
}

func (b *fakeBackend) Available() bool { return b.available }

func (b *fakeBackend) Run(onReady, onExit func()) {
	if onReady != nil {
		onReady()
	}
	<-b.quitCh
	if onExit != nil {
		onExit()
	}
}

func (b *fakeBackend) Quit() {
	b.quitOnce.Do(func() {
		close(b.quitCh)
	})
}

func (b *fakeBackend) SetIcon(iconBytes []byte) {
	b.mu.Lock()
	b.icon = append([]byte(nil), iconBytes...)
	b.mu.Unlock()
}

func (b *fakeBackend) SetTooltip(tooltip string) {
	b.mu.Lock()
	b.tooltip = tooltip
	b.mu.Unlock()
	b.notifyUpdate()
}

func (b *fakeBackend) AddMenuItem(title, tooltip string) MenuItemHandle {
	item := &fakeMenuItem{
		title:     title,
		tooltip:   tooltip,
		enabled:   true,
		clickedCh: make(chan struct{}, 4),
		onChange:  b.notifyUpdate,
	}
	b.mu.Lock()
	b.items = append(b.items, item)
	b.mu.Unlock()
	return item
}

func (b *fakeBackend) AddMenuItemCheckbox(title, tooltip string, checked bool) MenuItemHandle {
	item := &fakeMenuItem{
		title:      title,
		tooltip:    tooltip,
		isCheckbox: true,
		enabled:    true,
		checked:    checked,
		clickedCh:  make(chan struct{}, 4),
		onChange:   b.notifyUpdate,
	}
	b.mu.Lock()
	b.items = append(b.items, item)
	b.mu.Unlock()
	return item
}

func (b *fakeBackend) AddSeparator() {
	b.mu.Lock()
	b.separators++
	b.mu.Unlock()
}

func (b *fakeBackend) getTooltip() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.tooltip
}

func TestShouldEnable(t *testing.T) {
	emptyEnv := func(string) string { return "" }
	x11Env := func(k string) string {
		if k == "DISPLAY" {
			return ":0"
		}
		return ""
	}
	waylandEnv := func(k string) string {
		if k == "WAYLAND_DISPLAY" {
			return "wayland-0"
		}
		return ""
	}
	disabledEnv := func(k string) string {
		if k == "AIRBRIDGE_NO_TRAY" {
			return "1"
		}
		return ":0"
	}

	if !ShouldEnable(nil, emptyEnv, "darwin") {
		t.Fatal("expected darwin to enable tray by default")
	}
	if !ShouldEnable(nil, emptyEnv, "windows") {
		t.Fatal("expected windows to enable tray by default")
	}
	if ShouldEnable(nil, emptyEnv, "linux") {
		t.Fatal("expected headless linux to disable tray")
	}
	if !ShouldEnable(nil, x11Env, "linux") {
		t.Fatal("expected linux with DISPLAY to enable tray")
	}
	if !ShouldEnable(nil, waylandEnv, "linux") {
		t.Fatal("expected linux with WAYLAND_DISPLAY to enable tray")
	}
	if ShouldEnable([]string{"--no-tray"}, x11Env, "darwin") {
		t.Fatal("expected --no-tray to disable tray")
	}
	if ShouldEnable(nil, disabledEnv, "darwin") {
		t.Fatal("expected AIRBRIDGE_NO_TRAY=1 to disable tray")
	}
	if ShouldEnable(nil, x11Env, "freebsd") {
		t.Fatal("expected unsupported OS to disable tray")
	}
}

func TestPlatformIconBytes(t *testing.T) {
	pngBytes := platformIconBytes("linux")
	if len(pngBytes) < 8 || !bytes.Equal(pngBytes[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
		t.Fatalf("expected valid PNG header for linux/darwin tray icon, got %d bytes", len(pngBytes))
	}
	icoBytes := platformIconBytes("windows")
	if len(icoBytes) < 4 || !bytes.Equal(icoBytes[:4], []byte{0x00, 0x00, 0x01, 0x00}) {
		t.Fatalf("expected valid ICO header for windows tray icon, got %d bytes", len(icoBytes))
	}
}

func TestBuildMenuIncludesClipboardCheckboxesAndRoomPIN(t *testing.T) {
	cmd := BuildMenu(Snapshot{
		LANURL:              "http://192.168.1.10:5050",
		ConnectedPeers:      2,
		OfficePINEnabled:    true,
		OfficePIN:           "4821",
		HostClipboardPaused: false,
		ExcludePasswords:    true,
		AllowClipboard:      true,
		AutostartEnabled:    true,
	})
	if cmd.Type != "update" {
		t.Fatalf("expected update command, got %q", cmd.Type)
	}

	byID := make(map[string]MenuItem, len(cmd.Items))
	for _, it := range cmd.Items {
		if it.ID != "" {
			byID[it.ID] = it
		}
	}

	if _, ok := byID["copy_room_pin"]; !ok {
		t.Fatal("expected copy_room_pin when Office PIN is enabled")
	}
	if !byID["toggle_host_clipboard_sync"].Checked {
		t.Fatal("expected toggle_host_clipboard_sync checked when not paused")
	}
	if !byID["toggle_exclude_passwords"].Checked {
		t.Fatal("expected toggle_exclude_passwords checked")
	}
	if !byID["toggle_room_clipboard"].Checked {
		t.Fatal("expected toggle_room_clipboard checked")
	}
	if !byID["toggle_autostart"].Checked {
		t.Fatal("expected toggle_autostart checked")
	}

	pausedCmd := BuildMenu(Snapshot{
		LANURL:              "http://192.168.1.10:5050",
		ConnectedPeers:      1,
		OfficePINEnabled:    false,
		HostClipboardPaused: true,
		ExcludePasswords:    false,
		AllowClipboard:      false,
	})
	if pausedCmd.Tooltip != "AirBridge (1 peer) - Clipboard paused" {
		t.Fatalf("unexpected paused tooltip: %q", pausedCmd.Tooltip)
	}
	for _, it := range pausedCmd.Items {
		if it.ID == "copy_room_pin" {
			t.Fatal("did not expect copy_room_pin when Office PIN is disabled")
		}
		if it.ID == "toggle_host_clipboard_sync" && it.Checked {
			t.Fatal("expected toggle_host_clipboard_sync unchecked when paused")
		}
		if it.ID == "toggle_exclude_passwords" && it.Checked {
			t.Fatal("expected toggle_exclude_passwords unchecked")
		}
		if it.ID == "toggle_room_clipboard" && it.Checked {
			t.Fatal("expected toggle_room_clipboard unchecked")
		}
	}
}

func TestBuildMenuHTTPSRestartingAndPINRedaction(t *testing.T) {
	cmd := BuildMenu(Snapshot{
		LANURL:           "http://192.168.1.10:5050",
		HTTPSURL:         "https://192.168.1.10:5443",
		ConnectedPeers:   3,
		OfficePINEnabled: true,
		OfficePIN:        "4821",
		Feedback:         "Failed to copy PIN 4821 to clipboard (4821)",
		Restarting:       false,
	})

	byID := make(map[string]MenuItem, len(cmd.Items))
	for _, it := range cmd.Items {
		if it.ID != "" {
			byID[it.ID] = it
		}
	}

	httpsItem, ok := byID["https_url_info"]
	if !ok {
		t.Fatal("expected https_url_info when HTTPSURL is non-empty")
	}
	if httpsItem.Label != "HTTPS: https://192.168.1.10:5443" || httpsItem.Enabled {
		t.Fatalf("unexpected https_url_info item: %+v", httpsItem)
	}

	restartItem, ok := byID["restart_server"]
	if !ok {
		t.Fatal("expected restart_server menu item")
	}
	if restartItem.Label != "Restart Server" || !restartItem.Enabled {
		t.Fatalf("unexpected restart_server item when not restarting: %+v", restartItem)
	}

	fbItem, ok := byID["feedback_info"]
	if !ok {
		t.Fatal("expected feedback_info item when Feedback is set")
	}
	if strings.Contains(fbItem.Label, "4821") {
		t.Fatalf("expected room PIN to be redacted from feedback_info, got %q", fbItem.Label)
	}
	if fbItem.Label != "Failed to copy PIN [redacted] to clipboard ([redacted])" {
		t.Fatalf("unexpected redacted feedback label: %q", fbItem.Label)
	}
	if strings.Contains(cmd.Tooltip, "4821") || strings.Contains(byID["status_header"].Label, "4821") {
		t.Fatalf("room PIN must never appear in tooltip or status_header")
	}

	// Restarting state disables restart_server and updates header/tooltip, omits https_url_info when empty.
	restartingCmd := BuildMenu(Snapshot{
		LANURL:     "http://192.168.1.10:5050",
		HTTPSURL:   "",
		Restarting: true,
	})
	if restartingCmd.Tooltip != "AirBridge - Restarting..." {
		t.Fatalf("unexpected restarting tooltip: %q", restartingCmd.Tooltip)
	}
	restartingByID := make(map[string]MenuItem, len(restartingCmd.Items))
	for _, it := range restartingCmd.Items {
		if it.ID != "" {
			restartingByID[it.ID] = it
		}
	}
	if _, hasHTTPS := restartingByID["https_url_info"]; hasHTTPS {
		t.Fatal("did not expect https_url_info when HTTPSURL is empty")
	}
	if restartingByID["status_header"].Label != "AirBridge Restarting..." {
		t.Fatalf("expected restarting status_header, got %q", restartingByID["status_header"].Label)
	}
	if restartingByID["restart_server"].Enabled {
		t.Fatal("expected restart_server to be disabled while Restarting is true")
	}
}

func TestManagerRunReturnsFalseWhenBackendUnavailable(t *testing.T) {
	fb := newFakeBackend(false)
	m := New(Config{
		Backend: fb,
		Snapshot: func() Snapshot {
			return Snapshot{LANURL: "http://127.0.0.1:5050"}
		},
	})
	if m.Run(context.Background()) {
		t.Fatal("expected Run to return false when backend is unavailable")
	}
}

func TestManagerRunSyncsMenuAndDispatchesActions(t *testing.T) {
	fb := newFakeBackend(true)
	var snapMu sync.Mutex
	curSnap := Snapshot{
		LANURL:              "http://192.168.1.10:5050",
		HTTPSURL:            "https://192.168.1.10:5443",
		ConnectedPeers:      2,
		OfficePINEnabled:    true,
		OfficePIN:           "4821",
		HostClipboardPaused: false,
		ExcludePasswords:    true,
		AllowClipboard:      true,
		AutostartEnabled:    true,
	}

	actions := make(chan string, 8)
	m := New(Config{
		Backend:      fb,
		PollInterval: time.Hour,
		Snapshot: func() Snapshot {
			snapMu.Lock()
			defer snapMu.Unlock()
			return curSnap
		},
		OnAction: func(actionID string) {
			actions <- actionID
		},
	})

	runDone := make(chan bool, 1)
	go func() {
		runDone <- m.Run(context.Background())
	}()

	// Wait for initial menu render.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if fb.getTooltip() == "AirBridge (2 peers)" {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if got := fb.getTooltip(); got != "AirBridge (2 peers)" {
		t.Fatalf("expected initial tooltip %q, got %q", "AirBridge (2 peers)", got)
	}

	fb.mu.Lock()
	iconLen := len(fb.icon)
	sepCount := fb.separators
	fb.mu.Unlock()
	if iconLen == 0 {
		t.Fatal("expected tray icon to be set on startup")
	}
	if sepCount != 3 {
		t.Fatalf("expected 3 separators, got %d", sepCount)
	}

	findEntry := func(id string) *fakeMenuItem {
		m.mu.Lock()
		defer m.mu.Unlock()
		for _, e := range m.items {
			if e.spec.id == id {
				return e.handle.(*fakeMenuItem)
			}
		}
		return nil
	}

	httpsHandle := findEntry("https_url_info")
	pinHandle := findEntry("copy_room_pin")
	syncHandle := findEntry("toggle_host_clipboard_sync")
	openHandle := findEntry("open_dashboard")
	if httpsHandle == nil || pinHandle == nil || syncHandle == nil || openHandle == nil {
		t.Fatal("expected all core menu handles to be registered")
	}

	if title, enabled, _, hidden := httpsHandle.snapshot(); hidden || enabled || title != "HTTPS: https://192.168.1.10:5443" {
		t.Fatalf("unexpected https_url_info state: title=%q enabled=%v hidden=%v", title, enabled, hidden)
	}
	if _, enabled, _, hidden := pinHandle.snapshot(); hidden || !enabled {
		t.Fatalf("expected copy_room_pin visible and enabled")
	}
	if _, _, checked, _ := syncHandle.snapshot(); !checked {
		t.Fatalf("expected toggle_host_clipboard_sync checked")
	}

	// Simulate clicking Open AirBridge.
	openHandle.clickedCh <- struct{}{}
	select {
	case act := <-actions:
		if act != "open_dashboard" {
			t.Fatalf("expected open_dashboard action, got %q", act)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for open_dashboard action")
	}

	// Update snapshot: pause clipboard, disable PIN, clear HTTPS URL, mark restarting.
	snapMu.Lock()
	curSnap.HTTPSURL = ""
	curSnap.OfficePINEnabled = false
	curSnap.HostClipboardPaused = true
	curSnap.Restarting = true
	snapMu.Unlock()
	m.Refresh()

	if got := fb.getTooltip(); got != "AirBridge - Restarting..." {
		t.Fatalf("expected updated tooltip %q, got %q", "AirBridge - Restarting...", got)
	}
	if _, _, _, hidden := httpsHandle.snapshot(); !hidden {
		t.Fatal("expected https_url_info hidden when HTTPSURL is empty")
	}
	if _, _, _, hidden := pinHandle.snapshot(); !hidden {
		t.Fatal("expected copy_room_pin hidden when OfficePINEnabled is false")
	}
	if _, _, checked, _ := syncHandle.snapshot(); checked {
		t.Fatal("expected toggle_host_clipboard_sync unchecked when paused")
	}

	m.Stop()
	select {
	case ran := <-runDone:
		if !ran {
			t.Fatal("expected Run to return true")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Run to exit after Stop")
	}
}

func TestManagerFeedbackSetClearAndAutoExpiry(t *testing.T) {
	fb := newFakeBackend(true)
	m := New(Config{
		Backend:          fb,
		PollInterval:     time.Hour,
		FeedbackDuration: 80 * time.Millisecond,
		Snapshot: func() Snapshot {
			return Snapshot{
				LANURL:           "http://192.168.1.10:5050",
				OfficePINEnabled: true,
				OfficePIN:        "9021",
			}
		},
	})

	runDone := make(chan bool, 1)
	go func() {
		runDone <- m.Run(context.Background())
	}()
	defer func() {
		m.Stop()
		<-runDone
	}()

	// Wait until menu is ready.
	var feedbackHandle *fakeMenuItem
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		m.mu.Lock()
		for _, e := range m.items {
			if e.spec.id == "feedback_info" {
				feedbackHandle = e.handle.(*fakeMenuItem)
			}
		}
		ready := m.ready
		m.mu.Unlock()
		if ready && feedbackHandle != nil {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if feedbackHandle == nil {
		t.Fatal("timed out waiting for feedback_info handle")
	}

	// 1. SetFeedback pushes immediately with PIN redaction.
	m.SetFeedback("Failed to copy PIN 9021")
	title, _, _, hidden := feedbackHandle.snapshot()
	if hidden || title != "Failed to copy PIN [redacted]" {
		t.Fatalf("expected redacted visible feedback_info, got hidden=%v title=%q", hidden, title)
	}

	// 2. Auto-expiry clears feedback and hides feedback_info.
	deadline = time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		_, _, _, hidden = feedbackHandle.snapshot()
		if hidden && m.Feedback() == "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, _, _, hidden := feedbackHandle.snapshot(); !hidden {
		t.Fatalf("expected feedback_info hidden after timeout")
	}
	if m.Feedback() != "" {
		t.Fatalf("expected Manager.Feedback() empty after timeout, got %q", m.Feedback())
	}

	// 3. ClearFeedback clears immediately before timeout.
	m.SetFeedback("Failed to copy LAN URL")
	title, _, _, hidden = feedbackHandle.snapshot()
	if hidden || title != "Failed to copy LAN URL" {
		t.Fatalf("expected feedback_info visible, got hidden=%v title=%q", hidden, title)
	}
	m.ClearFeedback()
	if _, _, _, hidden := feedbackHandle.snapshot(); !hidden {
		t.Fatalf("expected feedback_info hidden immediately after ClearFeedback")
	}
}
