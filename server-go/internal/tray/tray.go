package tray

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
)

const (
	defaultPollInterval     = 5 * time.Second
	defaultFeedbackDuration = 6 * time.Second

	// DefaultURLNotificationTTL is the default lifetime of pending URL notification tokens.
	DefaultURLNotificationTTL = 10 * time.Minute
	// DefaultMaxPendingURLNotifications bounds the in-memory pending URL notification queue.
	DefaultMaxPendingURLNotifications = 20
	// DefaultURLNotificationRateLimitMax caps URL notifications per peer per window.
	DefaultURLNotificationRateLimitMax = 5
	// DefaultURLNotificationRateLimitWindow is the sliding window for per-peer URL notification rate limiting.
	DefaultURLNotificationRateLimitWindow = 30 * time.Second
	// MaxNotificationURLLength bounds the length of URLs accepted for tray notifications.
	MaxNotificationURLLength = 2048

	// ProtocolVersion is the current NDJSON tray helper protocol version.
	ProtocolVersion = 3
	// MaxVisiblePeers bounds how many connected peers are rendered as flat rows
	// in the tray menu before collapsing the remainder into an overflow entry.
	MaxVisiblePeers = 3
	// MaxVisibleSubmenuPeers bounds how many connected peers are rendered as
	// expandable per-peer submenus when the helper advertises submenu support.
	MaxVisibleSubmenuPeers = 12
	// MaxSubmenuItems matches MAX_SUBMENU_ITEMS in tools/tray-helper/common/tray_protocol.h.
	MaxSubmenuItems = 16
	// MaxTotalSubmenuItems matches MAX_SUBMENU_TOTAL_ITEMS in tools/tray-helper/common/tray_protocol.h.
	MaxTotalSubmenuItems = 128
	// MaxActionIDBytes matches MAX_ID_LEN - 1 in tools/tray-helper/common/tray_protocol.h
	// so every emitted action ID fits inside char id[64] including its NUL terminator.
	MaxActionIDBytes = 63

	PeerRingActionPrefix       = "peer:ring:"
	PeerMenuActionPrefix       = "peer:menu:"
	ActionRevokeRemoteInput    = "revoke_remote_input"
	ActionSendClipboardToPeers = "send_clipboard_to_peers"
	ActionClipboardSubmenu     = "clipboard_settings_submenu"
)

// Capabilities describes optional protocol features advertised by the native tray helper.
type Capabilities struct {
	Submenu            bool `json:"submenu,omitempty"`
	GlobalRevokeHotkey bool `json:"globalRevokeHotkey,omitempty"`
	StatusBadge        bool `json:"statusBadge,omitempty"`
	URLNotifications   bool `json:"urlNotifications,omitempty"`
}

// Peer represents a connected device shown as a flat row or per-device submenu in the tray menu.
type Peer struct {
	ID         string
	Name       string
	OS         string
	DeviceType string
}

// MenuItem mirrors tools/tray-helper/common/tray_protocol.h.
type MenuItem struct {
	Type    string     `json:"type"`
	ID      string     `json:"id,omitempty"`
	Label   string     `json:"label,omitempty"`
	Enabled bool       `json:"enabled"`
	Checked bool       `json:"checked,omitempty"`
	Items   []MenuItem `json:"items,omitempty"`
}

// UpdateCommand is sent as a single NDJSON line to the native tray helper stdin.
type UpdateCommand struct {
	Type              string     `json:"type"`
	Tooltip           string     `json:"tooltip"`
	RemoteInputActive bool       `json:"remoteInputActive,omitempty"`
	Items             []MenuItem `json:"items"`
}

// NotifyURLCommand is sent as a single NDJSON line to display an interactive OS URL notification.
type NotifyURLCommand struct {
	Type        string `json:"type"`
	ID          string `json:"id"`
	Title       string `json:"title"`
	Body        string `json:"body"`
	ActionLabel string `json:"actionLabel,omitempty"`
}

// NotifyURLResult describes the outcome of attempting to dispatch a native tray URL notification.
type NotifyURLResult struct {
	OK     bool
	Reason string
	ID     string
	URL    string
}

type pendingURLNotification struct {
	url       string
	createdAt time.Time
	expiresAt time.Time
}

type helperEvent struct {
	Type            string        `json:"type"`
	ID              string        `json:"id,omitempty"`
	Reason          string        `json:"reason,omitempty"`
	ProtocolVersion int           `json:"protocolVersion,omitempty"`
	Capabilities    *Capabilities `json:"capabilities,omitempty"`
}

// Snapshot carries the live state rendered in the OS menu bar / tray menu.
type Snapshot struct {
	LANURL              string
	HTTPSURL            string
	ConnectedPeers      int
	Peers               []Peer
	OfficePINEnabled    bool
	OfficePIN           string
	HostClipboardPaused bool
	ExcludePasswords    bool
	AllowClipboard      bool
	AllowRemoteInput    bool
	AutostartEnabled    bool
	Restarting          bool
	Feedback            string
}

// Config configures the optional native tray helper manager.
type Config struct {
	HelperPath                  string
	PollInterval                time.Duration
	FeedbackDuration            time.Duration
	URLNotificationTTL          time.Duration
	MaxPendingURLNotifications  int
	URLNotificationRateLimitMax int
	URLNotificationRateLimitWin time.Duration
	Now                         func() time.Time
	Snapshot                    func() Snapshot
	OnAction                    func(actionID string)
	OnOpenURL                   func(targetURL string) error
}

// Manager supervises the native airbridge-tray helper over NDJSON stdio.
type Manager struct {
	cfg Config

	mu               sync.Mutex
	cmd              *exec.Cmd
	stdin            io.WriteCloser
	lastPayload      string
	caps             Capabilities
	ready            bool
	feedback         string
	feedbackTimer    *time.Timer
	feedbackGen      uint64
	pendingURLs      map[string]pendingURLNotification
	peerURLNotifyHit map[string][]time.Time
	stopped          bool
	started          bool
	cancel           context.CancelFunc
	wg               sync.WaitGroup
}

// New creates a Manager for the native tray helper.
func New(cfg Config) *Manager {
	if cfg.PollInterval <= 0 {
		cfg.PollInterval = defaultPollInterval
	}
	if cfg.FeedbackDuration <= 0 {
		cfg.FeedbackDuration = defaultFeedbackDuration
	}
	if cfg.URLNotificationTTL <= 0 {
		cfg.URLNotificationTTL = DefaultURLNotificationTTL
	}
	if cfg.MaxPendingURLNotifications <= 0 {
		cfg.MaxPendingURLNotifications = DefaultMaxPendingURLNotifications
	}
	if cfg.URLNotificationRateLimitMax <= 0 {
		cfg.URLNotificationRateLimitMax = DefaultURLNotificationRateLimitMax
	}
	if cfg.URLNotificationRateLimitWin <= 0 {
		cfg.URLNotificationRateLimitWin = DefaultURLNotificationRateLimitWindow
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &Manager{
		cfg:              cfg,
		pendingURLs:      make(map[string]pendingURLNotification),
		peerURLNotifyHit: make(map[string][]time.Time),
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

// ShouldEnable decides whether the tray helper should launch for the given environment.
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

// FindHelper locates an installed native airbridge-tray executable.
func FindHelper(goos string, getenv func(string) string, exePath string) string {
	binName := "airbridge-tray"
	if goos == "windows" {
		binName = "airbridge-tray.exe"
	}

	candidates := make([]string, 0, 5)
	if getenv != nil {
		if explicit := strings.TrimSpace(getenv("AIRBRIDGE_TRAY_HELPER_PATH")); explicit != "" {
			candidates = append(candidates, explicit)
		}
		if legacy := strings.TrimSpace(getenv("AIRBRIDGE_TRAY_PATH")); legacy != "" {
			candidates = append(candidates, legacy)
		}
	}
	if exePath != "" {
		candidates = append(candidates, filepath.Join(filepath.Dir(exePath), binName))
	}
	if goos == "darwin" {
		candidates = append(candidates, "/Applications/AirBridge.app/Contents/MacOS/airbridge-tray")
	}
	if goos == "darwin" || goos == "linux" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			candidates = append(candidates, filepath.Join(home, ".local", "bin", binName))
		}
	}

	for _, p := range candidates {
		info, err := os.Stat(p)
		if err != nil || info.IsDir() {
			continue
		}
		if goos != "windows" && info.Mode()&0o111 == 0 {
			continue
		}
		return p
	}
	return ""
}

// IsMobileOS reports whether an OS string represents a mobile peer that supports ringing.
func IsMobileOS(osName string) bool {
	switch strings.ToLower(strings.TrimSpace(osName)) {
	case "android", "ios":
		return true
	default:
		return false
	}
}

func buildBoundedPeerActionID(prefix, deviceID string) string {
	id := strings.TrimSpace(deviceID)
	if id == "" {
		return ""
	}
	direct := prefix + id
	if len(direct) <= MaxActionIDBytes {
		return direct
	}
	sum := sha256.Sum256([]byte(id))
	return prefix + "sha:" + hex.EncodeToString(sum[:8])
}

// PeerRingActionID returns a deterministic action ID for ringing deviceID that
// always fits within MaxActionIDBytes (63 bytes) for tools/tray-helper/common/tray_protocol.h.
func PeerRingActionID(deviceID string) string {
	return buildBoundedPeerActionID(PeerRingActionPrefix, deviceID)
}

// PeerMenuActionID returns a deterministic container ID for a per-peer submenu
// that always fits within MaxActionIDBytes (63 bytes).
func PeerMenuActionID(deviceID string) string {
	return buildBoundedPeerActionID(PeerMenuActionPrefix, deviceID)
}

// ParseHelperCapabilities extracts negotiated protocol capabilities from a helper ready or capabilities event.
func ParseHelperCapabilities(protocolVersion int, caps *Capabilities) Capabilities {
	if caps != nil {
		return Capabilities{
			Submenu:            caps.Submenu,
			GlobalRevokeHotkey: caps.GlobalRevokeHotkey,
			StatusBadge:        caps.StatusBadge,
			URLNotifications:   caps.URLNotifications,
		}
	}
	if protocolVersion >= 2 {
		return Capabilities{Submenu: true}
	}
	return Capabilities{}
}

// ValidateNotificationURL validates that rawURL is a non-empty http or https URL with a hostname.
func ValidateNotificationURL(rawURL string) (string, *url.URL, bool) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || len(trimmed) > MaxNotificationURLLength {
		return "", nil, false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" {
		return "", nil, false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", nil, false
	}
	if strings.TrimSpace(parsed.Hostname()) == "" {
		return "", nil, false
	}
	return parsed.String(), parsed, true
}

// FormatURLNotificationPreview produces a sanitized single-line host + path preview for OS notifications.
func FormatURLNotificationPreview(rawURL string) string {
	_, parsed, ok := ValidateNotificationURL(rawURL)
	if !ok || parsed == nil {
		return ""
	}
	pathPart := parsed.Path
	if pathPart == "/" {
		pathPart = ""
	}
	queryPart := ""
	if parsed.RawQuery != "" {
		queryPart = "?" + parsed.RawQuery
	}
	preview := parsed.Host + pathPart + queryPart
	clean := sanitizeMenuLabel(preview, 180)
	if clean == "" {
		return parsed.Host
	}
	return clean
}

// IsPeerRingAction reports whether actionID is a targeted peer ring action.
func IsPeerRingAction(actionID string) bool {
	return strings.HasPrefix(actionID, PeerRingActionPrefix) && len(actionID) > len(PeerRingActionPrefix)
}

func sanitizeMenuLabel(raw string, maxRunes int) string {
	var b strings.Builder
	b.Grow(len(raw))
	lastSpace := false
	for _, r := range strings.TrimSpace(raw) {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
			continue
		}
		b.WriteRune(r)
		lastSpace = false
	}
	cleaned := strings.TrimSpace(b.String())
	if maxRunes <= 0 {
		return cleaned
	}
	runes := []rune(cleaned)
	if len(runes) <= maxRunes {
		return cleaned
	}
	if maxRunes <= 3 {
		return string(runes[:maxRunes])
	}
	return strings.TrimSpace(string(runes[:maxRunes-3])) + "..."
}

func redactPIN(s, pin string) string {
	if s == "" || pin == "" {
		return s
	}
	out := strings.ReplaceAll(s, pin, "[redacted]")
	if trimmedPIN := strings.TrimSpace(pin); trimmedPIN != "" && trimmedPIN != pin {
		out = strings.ReplaceAll(out, trimmedPIN, "[redacted]")
	}
	return out
}

// BuildMenu creates the backward-compatible flat NDJSON update payload consumed by legacy airbridge-tray helpers.
func BuildMenu(s Snapshot) UpdateCommand {
	return BuildMenuWithCapabilities(s, Capabilities{Submenu: false})
}

// BuildMenuWithCapabilities creates the NDJSON update payload tailored to the helper's negotiated capabilities.
func BuildMenuWithCapabilities(s Snapshot, caps Capabilities) UpdateCommand {
	totalPeers := s.ConnectedPeers
	if len(s.Peers) > totalPeers {
		totalPeers = len(s.Peers)
	}
	if totalPeers < 0 {
		totalPeers = 0
	}

	peerLabel := "peer"
	if totalPeers != 1 {
		peerLabel = "peers"
	}
	tooltip := fmt.Sprintf("AirBridge (%d %s)", totalPeers, peerLabel)
	if s.Restarting {
		tooltip = "AirBridge - Restarting..."
	} else {
		if s.AllowRemoteInput {
			tooltip += " - Remote Control Active"
		}
		if s.HostClipboardPaused {
			tooltip += " - Clipboard paused"
		}
	}

	header := "AirBridge"
	if s.Restarting {
		header = "AirBridge Restarting..."
	} else if strings.TrimSpace(s.LANURL) != "" {
		header = "AirBridge - " + strings.TrimSpace(s.LANURL)
	}

	fb := redactPIN(strings.TrimSpace(s.Feedback), s.OfficePIN)

	items := make([]MenuItem, 0, 32)
	items = append(items,
		MenuItem{Type: "item", ID: "status_header", Label: header, Enabled: false},
	)
	if httpsURL := strings.TrimSpace(s.HTTPSURL); httpsURL != "" {
		items = append(items, MenuItem{Type: "item", ID: "https_url_info", Label: "HTTPS: " + httpsURL, Enabled: false})
	}
	if fb != "" {
		items = append(items, MenuItem{Type: "item", ID: "feedback_info", Label: fb, Enabled: false})
	}
	if s.AllowRemoteInput {
		items = append(items,
			MenuItem{Type: "separator"},
			MenuItem{
				Type:    "item",
				ID:      ActionRevokeRemoteInput,
				Label:   "Revoke Remote Control",
				Enabled: true,
			},
		)
	}

	items = append(items,
		MenuItem{Type: "separator"},
		MenuItem{Type: "item", ID: "peers_info", Label: fmt.Sprintf("Connected Peers (%d)", totalPeers), Enabled: false},
	)

	maxVisible := MaxVisiblePeers
	if caps.Submenu {
		maxVisible = MaxVisibleSubmenuPeers
	}
	visiblePeers := s.Peers
	if len(visiblePeers) > maxVisible {
		visiblePeers = visiblePeers[:maxVisible]
	}
	for _, p := range visiblePeers {
		displayName := sanitizeMenuLabel(p.Name, 48)
		if displayName == "" {
			displayName = sanitizeMenuLabel(p.ID, 32)
		}
		if displayName == "" {
			displayName = "LAN Device"
		}
		displayName = redactPIN(displayName, s.OfficePIN)

		ringActionID := ""
		if IsMobileOS(p.OS) {
			ringActionID = PeerRingActionID(p.ID)
		}

		if caps.Submenu {
			children := make([]MenuItem, 0, 2)
			if ringActionID != "" {
				children = append(children, MenuItem{
					Type:    "item",
					ID:      ringActionID,
					Label:   "Ring Device",
					Enabled: true,
				})
			}
			children = append(children, MenuItem{
				Type:    "item",
				ID:      "open_dashboard",
				Label:   "Open in AirBridge",
				Enabled: true,
			})
			items = append(items, MenuItem{
				Type:    "submenu",
				ID:      PeerMenuActionID(p.ID),
				Label:   displayName,
				Enabled: true,
				Items:   children,
			})
			continue
		}

		if ringActionID != "" {
			items = append(items, MenuItem{
				Type:    "item",
				ID:      ringActionID,
				Label:   "Ring " + displayName,
				Enabled: true,
			})
			continue
		}
		items = append(items, MenuItem{
			Type:    "item",
			ID:      "open_dashboard",
			Label:   displayName + " (Open Dashboard)",
			Enabled: true,
		})
	}
	if totalPeers > maxVisible && len(visiblePeers) > 0 {
		remaining := totalPeers - len(visiblePeers)
		items = append(items, MenuItem{
			Type:    "item",
			ID:      "open_dashboard",
			Label:   fmt.Sprintf("+%d more in AirBridge...", remaining),
			Enabled: true,
		})
	}

	items = append(items,
		MenuItem{Type: "separator"},
		MenuItem{Type: "item", ID: "open_dashboard", Label: "Open AirBridge", Enabled: true},
		MenuItem{Type: "item", ID: "copy_lan_url", Label: "Copy LAN URL", Enabled: strings.TrimSpace(s.LANURL) != ""},
	)
	if s.OfficePINEnabled && strings.TrimSpace(s.OfficePIN) != "" {
		items = append(items, MenuItem{Type: "item", ID: "copy_room_pin", Label: "Copy Room PIN", Enabled: true})
	}

	sendClipItem := MenuItem{
		Type:    "item",
		ID:      ActionSendClipboardToPeers,
		Label:   "Send Clipboard to Peers",
		Enabled: totalPeers > 0 && s.AllowClipboard,
	}
	syncHostClipItem := MenuItem{
		Type:    "checkbox",
		ID:      "toggle_host_clipboard_sync",
		Label:   "Sync Host Clipboard",
		Enabled: true,
		Checked: !s.HostClipboardPaused,
	}
	excludePwdItem := MenuItem{
		Type:    "checkbox",
		ID:      "toggle_exclude_passwords",
		Label:   "Exclude Passwords",
		Enabled: true,
		Checked: s.ExcludePasswords,
	}
	allowRoomClipItem := MenuItem{
		Type:    "checkbox",
		ID:      "toggle_room_clipboard",
		Label:   "Allow Room Clipboard",
		Enabled: true,
		Checked: s.AllowClipboard,
	}

	items = append(items, MenuItem{Type: "separator"})
	if caps.Submenu {
		items = append(items, MenuItem{
			Type:    "submenu",
			ID:      ActionClipboardSubmenu,
			Label:   "Clipboard Settings",
			Enabled: true,
			Items: []MenuItem{
				sendClipItem,
				{Type: "separator"},
				syncHostClipItem,
				excludePwdItem,
				allowRoomClipItem,
			},
		})
	} else {
		items = append(items,
			MenuItem{Type: "item", ID: "clipboard_header", Label: "Clipboard Settings", Enabled: false},
			sendClipItem,
			syncHostClipItem,
			excludePwdItem,
			allowRoomClipItem,
		)
	}

	items = append(items,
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
		Type:              "update",
		Tooltip:           tooltip,
		RemoteInputActive: s.AllowRemoteInput,
		Items:             items,
	}
}

// Start launches the helper process and begins pushing menu updates.
// It returns false without logging an error if HelperPath is empty.
func (m *Manager) Start(parent context.Context) bool {
	if m == nil || strings.TrimSpace(m.cfg.HelperPath) == "" {
		return false
	}

	m.mu.Lock()
	if m.started || m.stopped {
		m.mu.Unlock()
		return false
	}
	m.started = true
	ctx, cancel := context.WithCancel(parent)
	m.cancel = cancel

	cmd := exec.CommandContext(ctx, m.cfg.HelperPath)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		m.mu.Unlock()
		log.Printf("warning: failed to open tray helper stdin: %v", err)
		return false
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		m.mu.Unlock()
		log.Printf("warning: failed to open tray helper stdout: %v", err)
		return false
	}
	cmd.Stderr = io.Discard

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		m.mu.Unlock()
		log.Printf("warning: failed to start tray helper %q: %v", m.cfg.HelperPath, err)
		return false
	}

	m.cmd = cmd
	m.stdin = stdin
	m.mu.Unlock()

	m.Refresh()

	m.wg.Add(2)
	go func() {
		defer m.wg.Done()
		m.readLoop(stdout)
	}()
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

	return true
}

func (m *Manager) readLoop(stdout io.ReadCloser) {
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 0, 4096), 64*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var evt helperEvent
		if err := json.Unmarshal([]byte(line), &evt); err != nil {
			continue
		}
		switch evt.Type {
		case "ready":
			m.mu.Lock()
			m.caps = ParseHelperCapabilities(evt.ProtocolVersion, evt.Capabilities)
			m.ready = true
			m.lastPayload = ""
			m.mu.Unlock()
			m.Refresh()
		case "capabilities":
			m.mu.Lock()
			m.caps = ParseHelperCapabilities(evt.ProtocolVersion, evt.Capabilities)
			m.lastPayload = ""
			m.mu.Unlock()
			m.Refresh()
		case "unavailable":
			m.mu.Lock()
			m.ready = false
			m.caps = Capabilities{}
			clear(m.pendingURLs)
			clear(m.peerURLNotifyHit)
			m.mu.Unlock()
			if evt.Reason != "" {
				log.Printf("tray helper unavailable: %s", evt.Reason)
			}
			return
		case "action":
			if evt.ID != "" && m.cfg.OnAction != nil {
				actionID := evt.ID
				go m.cfg.OnAction(actionID)
			}
		case "open_url_action":
			if evt.ID != "" {
				m.HandleOpenURLAction(evt.ID)
			}
		}
	}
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

// Capabilities returns the currently negotiated helper capabilities.
func (m *Manager) Capabilities() Capabilities {
	if m == nil {
		return Capabilities{}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.caps
}

// IsReady reports whether the native tray helper has sent its ready handshake and is still active.
func (m *Manager) IsReady() bool {
	if m == nil {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.ready && !m.stopped
}

func (m *Manager) prunePendingURLsLocked(now time.Time) {
	for tok, entry := range m.pendingURLs {
		if now.After(entry.expiresAt) {
			delete(m.pendingURLs, tok)
		}
	}
	for peerKey, hits := range m.peerURLNotifyHit {
		kept := hits[:0]
		for _, ts := range hits {
			if now.Sub(ts) < m.cfg.URLNotificationRateLimitWin {
				kept = append(kept, ts)
			}
		}
		if len(kept) == 0 {
			delete(m.peerURLNotifyHit, peerKey)
		} else {
			m.peerURLNotifyHit[peerKey] = kept
		}
	}
}

func generateNotificationToken() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err == nil {
		return hex.EncodeToString(b[:])
	}
	sum := sha256.Sum256([]byte(fmt.Sprintf("%d", time.Now().UnixNano())))
	return hex.EncodeToString(sum[:16])
}

// NotifyURL validates rawURL, stores an expiring single-use token, and sends a notify_url
// command to the native tray helper when ready and capable.
func (m *Manager) NotifyURL(rawURL, fromName, fromID string) NotifyURLResult {
	if m == nil {
		return NotifyURLResult{OK: false, Reason: "tray_unavailable"}
	}
	cleanURL, parsed, ok := ValidateNotificationURL(rawURL)
	if !ok {
		return NotifyURLResult{OK: false, Reason: "invalid_url"}
	}

	var roomPIN string
	if m.cfg.Snapshot != nil {
		snap := m.cfg.Snapshot()
		if snap.OfficePINEnabled {
			roomPIN = snap.OfficePIN
		}
	}

	m.mu.Lock()
	if m.stopped || !m.ready || m.stdin == nil || !m.caps.URLNotifications {
		m.mu.Unlock()
		return NotifyURLResult{OK: false, Reason: "tray_unavailable"}
	}

	now := m.cfg.Now()
	m.prunePendingURLsLocked(now)

	peerKey := strings.TrimSpace(fromID)
	if peerKey == "" {
		peerKey = strings.TrimSpace(fromName)
	}
	if peerKey == "" {
		peerKey = "peer"
	}
	recent := m.peerURLNotifyHit[peerKey]
	if m.cfg.URLNotificationRateLimitMax > 0 && len(recent) >= m.cfg.URLNotificationRateLimitMax {
		m.mu.Unlock()
		return NotifyURLResult{OK: false, Reason: "rate_limited"}
	}
	if m.cfg.MaxPendingURLNotifications > 0 && len(m.pendingURLs) >= m.cfg.MaxPendingURLNotifications {
		m.mu.Unlock()
		return NotifyURLResult{OK: false, Reason: "queue_full"}
	}

	sender := sanitizeMenuLabel(fromName, 48)
	if sender == "" {
		sender = "Device"
	}
	sender = redactPIN(sender, roomPIN)
	title := sanitizeMenuLabel("Link from "+sender, 120)
	if title == "" {
		title = "Incoming Link"
	}

	body := FormatURLNotificationPreview(cleanURL)
	body = redactPIN(body, roomPIN)
	body = sanitizeMenuLabel(body, 180)
	if body == "" && parsed != nil {
		body = parsed.Host
	}

	tokenID := generateNotificationToken()
	cmd := NotifyURLCommand{
		Type:        "notify_url",
		ID:          tokenID,
		Title:       title,
		Body:        body,
		ActionLabel: "Open Link",
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(cmd); err != nil {
		m.mu.Unlock()
		return NotifyURLResult{OK: false, Reason: "tray_unavailable"}
	}
	if _, err := io.WriteString(m.stdin, buf.String()); err != nil {
		m.mu.Unlock()
		return NotifyURLResult{OK: false, Reason: "tray_unavailable"}
	}

	m.pendingURLs[tokenID] = pendingURLNotification{
		url:       cleanURL,
		createdAt: now,
		expiresAt: now.Add(m.cfg.URLNotificationTTL),
	}
	m.peerURLNotifyHit[peerKey] = append(recent, now)
	m.mu.Unlock()

	return NotifyURLResult{OK: true, ID: tokenID, URL: cleanURL}
}

// HandleOpenURLAction consumes a pending notification token, re-validates its URL,
// and invokes Config.OnOpenURL in a goroutine.
func (m *Manager) HandleOpenURLAction(tokenID string) bool {
	if m == nil {
		return false
	}
	cleanToken := strings.TrimSpace(tokenID)
	if cleanToken == "" {
		return false
	}

	m.mu.Lock()
	if m.stopped {
		m.mu.Unlock()
		return false
	}
	now := m.cfg.Now()
	m.prunePendingURLsLocked(now)
	entry, ok := m.pendingURLs[cleanToken]
	if !ok {
		m.mu.Unlock()
		return false
	}
	delete(m.pendingURLs, cleanToken)
	onOpenURL := m.cfg.OnOpenURL
	m.mu.Unlock()

	if now.After(entry.expiresAt) {
		return false
	}
	cleanURL, _, valid := ValidateNotificationURL(entry.url)
	if !valid {
		return false
	}
	if onOpenURL != nil {
		go func(u string) {
			if err := onOpenURL(u); err != nil {
				log.Printf("warning: failed to open URL from tray notification: %v", err)
			}
		}(cleanURL)
	}
	return true
}

// PendingURLNotificationCount returns the number of currently stored pending URL tokens.
func (m *Manager) PendingURLNotificationCount() int {
	if m == nil {
		return 0
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.pendingURLs)
}

// Refresh rebuilds the menu from Snapshot and writes an update if changed.
func (m *Manager) Refresh() {
	if m == nil || m.cfg.Snapshot == nil {
		return
	}
	snap := m.cfg.Snapshot()
	m.mu.Lock()
	if strings.TrimSpace(snap.Feedback) == "" {
		snap.Feedback = m.feedback
	}
	caps := m.caps
	m.mu.Unlock()
	update := BuildMenuWithCapabilities(snap, caps)
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(update); err != nil {
		return
	}
	serialized := strings.TrimSuffix(buf.String(), "\n")

	m.mu.Lock()
	if m.stopped || m.stdin == nil || serialized == m.lastPayload {
		m.mu.Unlock()
		return
	}
	m.lastPayload = serialized
	stdin := m.stdin
	_, writeErr := io.WriteString(stdin, serialized+"\n")
	m.mu.Unlock()

	if writeErr != nil {
		m.mu.Lock()
		m.lastPayload = ""
		m.mu.Unlock()
	}
}

// Stop sends quit and waits briefly for the helper process to exit.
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
	m.ready = false
	m.caps = Capabilities{}
	clear(m.pendingURLs)
	clear(m.peerURLNotifyHit)
	if m.feedbackTimer != nil {
		m.feedbackTimer.Stop()
		m.feedbackTimer = nil
	}
	m.feedbackGen++
	m.feedback = ""
	cancel := m.cancel
	stdin := m.stdin
	cmd := m.cmd
	m.stdin = nil
	m.mu.Unlock()

	if stdin != nil {
		_, _ = io.WriteString(stdin, "{\"type\":\"quit\"}\n")
		_ = stdin.Close()
	}
	if cancel != nil {
		cancel()
	}
	if cmd != nil && cmd.Process != nil {
		done := make(chan struct{})
		go func() {
			_ = cmd.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(1 * time.Second):
			_ = cmd.Process.Kill()
			<-done
		}
	}
	m.wg.Wait()
}
