package tray

import (
	"context"
	"encoding/json"
	"fmt"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	defaultPollInterval     = 5 * time.Second
	defaultFeedbackDuration = 6 * time.Second
)

// MenuItem describes a single menu entry rendered in the system tray.
type MenuItem struct {
	Type    string `json:"type"`
	ID      string `json:"id,omitempty"`
	Label   string `json:"label,omitempty"`
	Enabled bool   `json:"enabled"`
	Checked bool   `json:"checked,omitempty"`
}

// UpdateCommand describes the desired tray tooltip and menu items for a Snapshot.
type UpdateCommand struct {
	Type    string     `json:"type"`
	Tooltip string     `json:"tooltip"`
	Items   []MenuItem `json:"items"`
}

// Snapshot carries the live state rendered in the OS menu bar / tray menu.
type Snapshot struct {
	LANURL              string
	HTTPSURL            string
	ConnectedPeers      int
	OfficePINEnabled    bool
	OfficePIN           string
	HostClipboardPaused bool
	ExcludePasswords    bool
	AllowClipboard      bool
	AutostartEnabled    bool
	Restarting          bool
	Feedback            string
}

// Config configures the embedded native system tray manager.
type Config struct {
	PollInterval     time.Duration
	FeedbackDuration time.Duration
	Snapshot         func() Snapshot
	OnAction         func(actionID string)
	Backend          Backend
}

type menuSpec struct {
	id         string
	label      string
	isCheckbox bool
	clickable  bool
	optional   bool
}

type menuEntry struct {
	spec   menuSpec
	handle MenuItemHandle
}

// Manager owns the in-process native system tray lifecycle and menu state.
type Manager struct {
	cfg     Config
	backend Backend

	mu            sync.Mutex
	renderMu      sync.Mutex
	items         []menuEntry
	lastPayload   string
	feedback      string
	feedbackTimer *time.Timer
	feedbackGen   uint64
	started       bool
	running       bool
	ready         bool
	stopped       bool
	cancel        context.CancelFunc
	wg            sync.WaitGroup
}

// New creates a Manager for the embedded native system tray.
func New(cfg Config) *Manager {
	if cfg.PollInterval <= 0 {
		cfg.PollInterval = defaultPollInterval
	}
	if cfg.FeedbackDuration <= 0 {
		cfg.FeedbackDuration = defaultFeedbackDuration
	}
	backend := cfg.Backend
	if backend == nil {
		backend = newDefaultBackend()
	}
	return &Manager{
		cfg:     cfg,
		backend: backend,
	}
}

func isTruthyEnv(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes":
		return true
	default:
		return false
	}
}

// ShouldEnable decides whether the embedded tray should launch for the given environment.
func ShouldEnable(args []string, getenv func(string) string, goos string) bool {
	if slices.Contains(args, "--no-tray") {
		return false
	}
	if getenv != nil && isTruthyEnv(getenv("AIRBRIDGE_NO_TRAY")) {
		return false
	}
	switch goos {
	case "darwin", "windows":
		return true
	case "linux":
		if getenv == nil {
			return false
		}
		return strings.TrimSpace(getenv("DISPLAY")) != "" || strings.TrimSpace(getenv("WAYLAND_DISPLAY")) != ""
	default:
		return false
	}
}

// BuildMenu creates the desired tray tooltip and menu items for a Snapshot.
func BuildMenu(s Snapshot) UpdateCommand {
	peerLabel := "peer"
	if s.ConnectedPeers != 1 {
		peerLabel = "peers"
	}
	tooltip := fmt.Sprintf("AirBridge (%d %s)", s.ConnectedPeers, peerLabel)
	if s.Restarting {
		tooltip = "AirBridge - Restarting..."
	} else if s.HostClipboardPaused {
		tooltip += " - Clipboard paused"
	}

	header := "AirBridge"
	if s.Restarting {
		header = "AirBridge Restarting..."
	} else if strings.TrimSpace(s.LANURL) != "" {
		header = "AirBridge - " + strings.TrimSpace(s.LANURL)
	}

	fb := strings.TrimSpace(s.Feedback)
	if fb != "" && s.OfficePIN != "" {
		fb = strings.ReplaceAll(fb, s.OfficePIN, "[redacted]")
		if trimmedPIN := strings.TrimSpace(s.OfficePIN); trimmedPIN != "" && trimmedPIN != s.OfficePIN {
			fb = strings.ReplaceAll(fb, trimmedPIN, "[redacted]")
		}
	}

	items := make([]MenuItem, 0, 16)
	items = append(items,
		MenuItem{Type: "item", ID: "status_header", Label: header, Enabled: false},
	)
	if httpsURL := strings.TrimSpace(s.HTTPSURL); httpsURL != "" {
		items = append(items, MenuItem{Type: "item", ID: "https_url_info", Label: "HTTPS: " + httpsURL, Enabled: false})
	}
	items = append(items,
		MenuItem{Type: "item", ID: "peers_info", Label: fmt.Sprintf("Connected Peers: %d", s.ConnectedPeers), Enabled: false},
	)
	if fb != "" {
		items = append(items, MenuItem{Type: "item", ID: "feedback_info", Label: fb, Enabled: false})
	}

	items = append(items,
		MenuItem{Type: "separator"},
		MenuItem{Type: "item", ID: "open_dashboard", Label: "Open AirBridge", Enabled: true},
		MenuItem{Type: "item", ID: "copy_lan_url", Label: "Copy LAN URL", Enabled: strings.TrimSpace(s.LANURL) != ""},
	)
	if s.OfficePINEnabled && strings.TrimSpace(s.OfficePIN) != "" {
		items = append(items, MenuItem{Type: "item", ID: "copy_room_pin", Label: "Copy Room PIN", Enabled: true})
	}

	items = append(items,
		MenuItem{Type: "separator"},
		MenuItem{Type: "item", ID: "clipboard_header", Label: "Clipboard Settings", Enabled: false},
		MenuItem{
			Type:    "checkbox",
			ID:      "toggle_host_clipboard_sync",
			Label:   "Sync Host Clipboard",
			Enabled: true,
			Checked: !s.HostClipboardPaused,
		},
		MenuItem{
			Type:    "checkbox",
			ID:      "toggle_exclude_passwords",
			Label:   "Exclude Passwords",
			Enabled: true,
			Checked: s.ExcludePasswords,
		},
		MenuItem{
			Type:    "checkbox",
			ID:      "toggle_room_clipboard",
			Label:   "Allow Room Clipboard",
			Enabled: true,
			Checked: s.AllowClipboard,
		},
		MenuItem{Type: "separator"},
		MenuItem{
			Type:    "checkbox",
			ID:      "toggle_autostart",
			Label:   "Launch at Startup",
			Enabled: true,
			Checked: s.AutostartEnabled,
		},
		MenuItem{
			Type:    "item",
			ID:      "restart_server",
			Label:   "Restart Server",
			Enabled: !s.Restarting,
		},
		MenuItem{Type: "item", ID: "quit_airbridge", Label: "Quit AirBridge", Enabled: true},
	)

	return UpdateCommand{
		Type:    "update",
		Tooltip: tooltip,
		Items:   items,
	}
}

// Run starts the native system tray event loop on the current OS thread and
// blocks until Stop is called or parent is canceled. It returns false without
// blocking if the backend is unavailable or the manager was already started/stopped.
func (m *Manager) Run(parent context.Context) bool {
	if m == nil || m.backend == nil || !m.backend.Available() {
		return false
	}

	m.mu.Lock()
	if m.started || m.stopped {
		m.mu.Unlock()
		return false
	}
	m.started = true
	m.running = true
	ctx, cancel := context.WithCancel(parent)
	m.cancel = cancel
	m.mu.Unlock()

	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		<-ctx.Done()
		m.Stop()
	}()

	onReady := func() {
		m.mu.Lock()
		if m.stopped {
			m.mu.Unlock()
			m.backend.Quit()
			return
		}
		m.mu.Unlock()

		m.backend.SetIcon(platformIconBytes(runtime.GOOS))
		entries := m.buildNativeMenu()

		m.mu.Lock()
		if m.stopped {
			m.mu.Unlock()
			m.backend.Quit()
			return
		}
		m.items = entries
		m.ready = true
		m.mu.Unlock()

		for _, entry := range entries {
			if !entry.spec.clickable || entry.handle == nil {
				continue
			}
			ch := entry.handle.Clicked()
			if ch == nil {
				continue
			}
			actionID := entry.spec.id
			m.wg.Add(1)
			go func() {
				defer m.wg.Done()
				for {
					select {
					case <-ctx.Done():
						return
					case _, ok := <-ch:
						if !ok {
							return
						}
						if m.cfg.OnAction != nil {
							go m.cfg.OnAction(actionID)
						}
					}
				}
			}()
		}

		m.Refresh()

		m.wg.Add(1)
		go func() {
			defer m.wg.Done()
			ticker := time.NewTicker(m.cfg.PollInterval)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					m.Refresh()
				}
			}
		}()
	}

	onExit := func() {
		cancel()
	}

	m.backend.Run(onReady, onExit)

	m.Stop()
	m.wg.Wait()
	return true
}

func (m *Manager) buildNativeMenu() []menuEntry {
	specs := []menuSpec{
		{id: "status_header", label: "AirBridge"},
		{id: "https_url_info", label: "HTTPS", optional: true},
		{id: "peers_info", label: "Connected Peers: 0"},
		{id: "feedback_info", label: "", optional: true},
		{id: "_sep1"},
		{id: "open_dashboard", label: "Open AirBridge", clickable: true},
		{id: "copy_lan_url", label: "Copy LAN URL", clickable: true},
		{id: "copy_room_pin", label: "Copy Room PIN", clickable: true, optional: true},
		{id: "_sep2"},
		{id: "clipboard_header", label: "Clipboard Settings"},
		{id: "toggle_host_clipboard_sync", label: "Sync Host Clipboard", isCheckbox: true, clickable: true},
		{id: "toggle_exclude_passwords", label: "Exclude Passwords", isCheckbox: true, clickable: true},
		{id: "toggle_room_clipboard", label: "Allow Room Clipboard", isCheckbox: true, clickable: true},
		{id: "_sep3"},
		{id: "toggle_autostart", label: "Launch at Startup", isCheckbox: true, clickable: true},
		{id: "restart_server", label: "Restart Server", clickable: true},
		{id: "quit_airbridge", label: "Quit AirBridge", clickable: true},
	}

	entries := make([]menuEntry, 0, len(specs))
	for _, spec := range specs {
		if strings.HasPrefix(spec.id, "_sep") {
			m.backend.AddSeparator()
			continue
		}
		var handle MenuItemHandle
		if spec.isCheckbox {
			handle = m.backend.AddMenuItemCheckbox(spec.label, "", false)
		} else {
			handle = m.backend.AddMenuItem(spec.label, "")
		}
		if handle == nil {
			continue
		}
		if !spec.clickable {
			handle.Disable()
		}
		if spec.optional {
			handle.Hide()
		}
		entries = append(entries, menuEntry{
			spec:   spec,
			handle: handle,
		})
	}
	return entries
}

// SetFeedback sets a transient feedback message that auto-clears after FeedbackDuration
// and immediately refreshes the tray menu.
func (m *Manager) SetFeedback(msg string) {
	if m == nil {
		return
	}
	trimmed := strings.TrimSpace(msg)
	if trimmed == "" {
		m.ClearFeedback()
		return
	}

	m.mu.Lock()
	if m.feedbackTimer != nil {
		m.feedbackTimer.Stop()
		m.feedbackTimer = nil
	}
	m.feedbackGen++
	gen := m.feedbackGen
	m.feedback = trimmed
	if !m.stopped && m.cfg.FeedbackDuration > 0 {
		m.feedbackTimer = time.AfterFunc(m.cfg.FeedbackDuration, func() {
			m.mu.Lock()
			if m.stopped || m.feedbackGen != gen {
				m.mu.Unlock()
				return
			}
			m.feedback = ""
			m.feedbackTimer = nil
			m.mu.Unlock()
			m.Refresh()
		})
	}
	m.mu.Unlock()

	m.Refresh()
}

// ClearFeedback removes any active transient feedback message and refreshes the tray menu if it changed.
func (m *Manager) ClearFeedback() {
	if m == nil {
		return
	}
	m.mu.Lock()
	if m.feedbackTimer != nil {
		m.feedbackTimer.Stop()
		m.feedbackTimer = nil
	}
	m.feedbackGen++
	changed := m.feedback != ""
	m.feedback = ""
	m.mu.Unlock()

	if changed {
		m.Refresh()
	}
}

// Feedback returns the currently active transient feedback message.
func (m *Manager) Feedback() string {
	if m == nil {
		return ""
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.feedback
}

// Refresh rebuilds the menu from Snapshot and applies changes to the native tray if changed.
func (m *Manager) Refresh() {
	if m == nil || m.cfg.Snapshot == nil {
		return
	}
	snap := m.cfg.Snapshot()
	if strings.TrimSpace(snap.Feedback) == "" {
		m.mu.Lock()
		snap.Feedback = m.feedback
		m.mu.Unlock()
	}
	update := BuildMenu(snap)
	data, err := json.Marshal(update)
	if err != nil {
		return
	}
	serialized := string(data)

	m.renderMu.Lock()
	defer m.renderMu.Unlock()

	m.mu.Lock()
	if m.stopped || !m.ready || serialized == m.lastPayload {
		m.mu.Unlock()
		return
	}
	m.lastPayload = serialized
	entries := m.items
	m.mu.Unlock()

	m.applyUpdate(update, entries)
}

func (m *Manager) applyUpdate(update UpdateCommand, entries []menuEntry) {
	m.backend.SetTooltip(update.Tooltip)

	byID := make(map[string]MenuItem, len(update.Items))
	for _, it := range update.Items {
		if it.ID != "" {
			byID[it.ID] = it
		}
	}

	for _, entry := range entries {
		if entry.handle == nil {
			continue
		}
		it, present := byID[entry.spec.id]
		if !present {
			entry.handle.Hide()
			continue
		}
		entry.handle.SetTitle(it.Label)
		if it.Enabled {
			entry.handle.Enable()
		} else {
			entry.handle.Disable()
		}
		if entry.spec.isCheckbox {
			if it.Checked {
				entry.handle.Check()
			} else {
				entry.handle.Uncheck()
			}
		}
		entry.handle.Show()
	}
}

// Stop shuts down the embedded tray event loop and cancels background timers.
func (m *Manager) Stop() {
	if m == nil {
		return
	}
	m.mu.Lock()
	if m.stopped {
		m.mu.Unlock()
		return
	}
	m.stopped = true
	if m.feedbackTimer != nil {
		m.feedbackTimer.Stop()
		m.feedbackTimer = nil
	}
	m.feedbackGen++
	m.feedback = ""
	cancel := m.cancel
	running := m.running
	m.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if running && m.backend != nil {
		m.backend.Quit()
	}
}
