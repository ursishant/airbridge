package tray

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestShouldEnable(t *testing.T) {
	emptyEnv := func(string) string { return "" }
	x11Env := func(k string) string {
		if k == "DISPLAY" {
			return ":0"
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
	if ShouldEnable([]string{"--no-tray"}, x11Env, "darwin") {
		t.Fatal("expected --no-tray to disable tray")
	}
	if ShouldEnable(nil, disabledEnv, "darwin") {
		t.Fatal("expected AIRBRIDGE_NO_TRAY=1 to disable tray")
	}
}

func TestFindHelperPrefersExplicitAndSibling(t *testing.T) {
	dir := t.TempDir()
	explicit := filepath.Join(dir, "custom-tray")
	sibling := filepath.Join(dir, "airbridge-tray")
	if err := os.WriteFile(explicit, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sibling, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	got := FindHelper("darwin", func(k string) string {
		if k == "AIRBRIDGE_TRAY_PATH" {
			return explicit
		}
		return ""
	}, filepath.Join(dir, "airbridge"))
	if got != explicit {
		t.Fatalf("expected explicit helper %q, got %q", explicit, got)
	}

	gotSibling := FindHelper("darwin", func(string) string { return "" }, filepath.Join(dir, "airbridge"))
	if gotSibling != sibling {
		t.Fatalf("expected sibling helper %q, got %q", sibling, gotSibling)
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

func TestFindHelperEnvPrecedence(t *testing.T) {
	dir := t.TempDir()
	primary := filepath.Join(dir, "helper-primary")
	legacy := filepath.Join(dir, "helper-legacy")
	sibling := filepath.Join(dir, "airbridge-tray")
	for _, p := range []string{primary, legacy, sibling} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// AIRBRIDGE_TRAY_HELPER_PATH takes precedence over AIRBRIDGE_TRAY_PATH.
	got := FindHelper("darwin", func(k string) string {
		switch k {
		case "AIRBRIDGE_TRAY_HELPER_PATH":
			return primary
		case "AIRBRIDGE_TRAY_PATH":
			return legacy
		default:
			return ""
		}
	}, filepath.Join(dir, "airbridge"))
	if got != primary {
		t.Fatalf("expected AIRBRIDGE_TRAY_HELPER_PATH %q to win, got %q", primary, got)
	}

	// Missing AIRBRIDGE_TRAY_HELPER_PATH falls back to AIRBRIDGE_TRAY_PATH.
	gotFallback := FindHelper("darwin", func(k string) string {
		switch k {
		case "AIRBRIDGE_TRAY_HELPER_PATH":
			return filepath.Join(dir, "does-not-exist")
		case "AIRBRIDGE_TRAY_PATH":
			return legacy
		default:
			return ""
		}
	}, filepath.Join(dir, "airbridge"))
	if gotFallback != legacy {
		t.Fatalf("expected fallback to AIRBRIDGE_TRAY_PATH %q, got %q", legacy, gotFallback)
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

func TestManagerFeedbackSetClearAndAutoExpiry(t *testing.T) {
	pr, pw := io.Pipe()
	updates := make(chan UpdateCommand, 16)
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		scanner := bufio.NewScanner(pr)
		for scanner.Scan() {
			var cmd UpdateCommand
			if err := json.Unmarshal(scanner.Bytes(), &cmd); err == nil && cmd.Type == "update" {
				updates <- cmd
			}
		}
	}()

	m := New(Config{
		FeedbackDuration: 80 * time.Millisecond,
		Snapshot: func() Snapshot {
			return Snapshot{
				LANURL:           "http://192.168.1.10:5050",
				OfficePINEnabled: true,
				OfficePIN:        "9021",
			}
		},
	})
	m.mu.Lock()
	m.stdin = pw
	m.mu.Unlock()
	defer func() {
		m.Stop()
		_ = pr.Close()
		<-readDone
	}()

	findFeedback := func(cmd UpdateCommand) (string, bool) {
		for _, it := range cmd.Items {
			if it.ID == "feedback_info" {
				return it.Label, true
			}
		}
		return "", false
	}

	nextUpdate := func(timeout time.Duration) UpdateCommand {
		t.Helper()
		select {
		case cmd := <-updates:
			return cmd
		case <-time.After(timeout):
			t.Fatal("timed out waiting for tray update")
			return UpdateCommand{}
		}
	}

	// 1. SetFeedback pushes immediately with PIN redaction.
	m.SetFeedback("Failed to copy PIN 9021")
	cmd := nextUpdate(time.Second)
	fb, ok := findFeedback(cmd)
	if !ok || fb != "Failed to copy PIN [redacted]" {
		t.Fatalf("expected redacted feedback_info, got ok=%v label=%q", ok, fb)
	}

	// 2. Auto-expiry clears feedback and pushes update without feedback_info.
	cmd = nextUpdate(time.Second)
	if fb, ok := findFeedback(cmd); ok {
		t.Fatalf("expected feedback_info cleared after timeout, still got %q", fb)
	}
	if m.Feedback() != "" {
		t.Fatalf("expected Manager.Feedback() empty after timeout, got %q", m.Feedback())
	}

	// 3. ClearFeedback clears immediately before timeout.
	m.SetFeedback("Failed to copy LAN URL")
	cmd = nextUpdate(time.Second)
	if fb, ok := findFeedback(cmd); !ok || fb != "Failed to copy LAN URL" {
		t.Fatalf("expected feedback_info set, got ok=%v label=%q", ok, fb)
	}
	m.ClearFeedback()
	cmd = nextUpdate(time.Second)
	if fb, ok := findFeedback(cmd); ok {
		t.Fatalf("expected feedback_info cleared immediately, still got %q", fb)
	}
}

func TestBuildMenuPeerSubmenusSerializationAndOrder(t *testing.T) {
	cmd := BuildMenu(Snapshot{
		LANURL: "http://192.168.1.10:5050",
		Peers: []Peer{
			{ID: "dev_old", Name: "Work Laptop", OS: "macOS", LastSeen: 1000},
			{ID: "dev_new", Name: "Pixel 9", OS: "Android", LastSeen: 3000},
			{ID: "dev_mid", Name: "iPad", OS: "", LastSeen: 2000},
		},
	})

	if cmd.Tooltip != "AirBridge (3 peers)" {
		t.Fatalf("expected tooltip for 3 peers, got %q", cmd.Tooltip)
	}

	var submenus []MenuItem
	for _, it := range cmd.Items {
		if it.Type == "submenu" {
			submenus = append(submenus, it)
		}
	}
	if len(submenus) != 3 {
		t.Fatalf("expected 3 peer submenus, got %d", len(submenus))
	}

	// Sorted by LastSeen descending.
	wantLabels := []string{"Pixel 9 (Android)", "iPad", "Work Laptop (macOS)"}
	wantIDs := []string{"dev_new", "dev_mid", "dev_old"}
	for i, sub := range submenus {
		if sub.Label != wantLabels[i] {
			t.Fatalf("submenu %d: got label %q, want %q", i, sub.Label, wantLabels[i])
		}
		if !sub.Enabled {
			t.Fatalf("submenu %d should be enabled", i)
		}
		if len(sub.Items) != 3 {
			t.Fatalf("submenu %d: expected 3 child actions, got %d", i, len(sub.Items))
		}
		ringKind, ringPeer, ringOK := ParsePeerAction(sub.Items[0].ID)
		if !ringOK || ringKind != "ring" || ringPeer != wantIDs[i] || sub.Items[0].Label != "Ring Device" {
			t.Fatalf("submenu %d: unexpected ring child: %+v", i, sub.Items[0])
		}
		clipKind, clipPeer, clipOK := ParsePeerAction(sub.Items[1].ID)
		if !clipOK || clipKind != "clip" || clipPeer != wantIDs[i] || sub.Items[1].Label != "Send Clipboard" {
			t.Fatalf("submenu %d: unexpected clip child: %+v", i, sub.Items[1])
		}
		openKind, openPeer, openOK := ParsePeerAction(sub.Items[2].ID)
		if !openOK || openKind != "open" || openPeer != wantIDs[i] || sub.Items[2].Label != "Open Dashboard" {
			t.Fatalf("submenu %d: unexpected open child: %+v", i, sub.Items[2])
		}
		// Strictly one level of nesting.
		for _, child := range sub.Items {
			if len(child.Items) != 0 || child.Type == "submenu" {
				t.Fatalf("submenu %d child must not nest submenus: %+v", i, child)
			}
		}
	}

	// Verify JSON round-trip includes nested items only on submenus.
	raw, err := json.Marshal(cmd)
	if err != nil {
		t.Fatalf("marshal failed: %v", err)
	}
	var decoded UpdateCommand
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal failed: %v", err)
	}
	foundSub := false
	for _, it := range decoded.Items {
		if it.Type == "submenu" {
			foundSub = true
			if len(it.Items) != 3 {
				t.Fatalf("expected 3 children after JSON round-trip, got %d", len(it.Items))
			}
		}
	}
	if !foundSub {
		t.Fatal("expected submenu after JSON round-trip")
	}
}

func TestBuildMenuPeerTruncationAndOverflow(t *testing.T) {
	peers := make([]Peer, 0, 10)
	for i := 1; i <= 10; i++ {
		peers = append(peers, Peer{
			ID:       "dev_" + string(rune('a'+i-1)),
			Name:     "Device " + string(rune('A'+i-1)),
			OS:       "Android",
			LastSeen: int64(i * 1000),
		})
	}

	cmd := BuildMenu(Snapshot{
		LANURL:         "http://192.168.1.10:5050",
		ConnectedPeers: len(peers),
		Peers:          peers,
	})

	var submenus []MenuItem
	var overflow *MenuItem
	for i := range cmd.Items {
		it := cmd.Items[i]
		if it.Type == "submenu" {
			submenus = append(submenus, it)
		}
		if it.ID == "open_dashboard" && strings.Contains(it.Label, "more in Dashboard") {
			copyItem := it
			overflow = &copyItem
		}
	}

	if len(submenus) != MaxPeerSubmenus {
		t.Fatalf("expected %d peer submenus, got %d", MaxPeerSubmenus, len(submenus))
	}
	// Most recently active peer (Device J, LastSeen=10000) must be first.
	if submenus[0].Label != "Device J (Android)" {
		t.Fatalf("expected most recent peer first, got %q", submenus[0].Label)
	}
	// 8th most recent peer (Device C, LastSeen=3000) must be last shown.
	if submenus[MaxPeerSubmenus-1].Label != "Device C (Android)" {
		t.Fatalf("expected 8th most recent peer last, got %q", submenus[MaxPeerSubmenus-1].Label)
	}
	if overflow == nil {
		t.Fatal("expected clickable overflow item when > 8 peers connected")
	}
	if overflow.Label != "Show 2 more in Dashboard..." || !overflow.Enabled {
		t.Fatalf("unexpected overflow item: %+v", overflow)
	}

	raw, err := json.Marshal(cmd)
	if err != nil {
		t.Fatalf("marshal failed: %v", err)
	}
	if len(raw) >= 16384 {
		t.Fatalf("expected NDJSON payload to fit inside 16KB helper buffer, got %d bytes", len(raw))
	}
}

func TestBuildMenuSanitizesPeerNamesAndIDs(t *testing.T) {
	longName := strings.Repeat("A", 400)
	longID := strings.Repeat("z", 100)
	cmd := BuildMenu(Snapshot{
		Peers: []Peer{
			{ID: "  \r\n\t ", Name: "ShouldBeSkipped", OS: "iOS", LastSeen: 5000},
			{ID: "dev_\x00\n\t1", Name: "Phone\r\n\x07Name", OS: "iOS\n18", LastSeen: 4000},
			{ID: longID, Name: longName, OS: "Linux", LastSeen: 3000},
		},
	})

	var submenus []MenuItem
	for _, it := range cmd.Items {
		if it.Type == "submenu" {
			submenus = append(submenus, it)
		}
	}
	if len(submenus) != 2 {
		t.Fatalf("expected 2 valid peer submenus (blank ID skipped), got %d", len(submenus))
	}

	if submenus[0].Label != "PhoneName (iOS18)" {
		t.Fatalf("expected control chars stripped from label, got %q", submenus[0].Label)
	}
	if submenus[0].Items[0].ID != "peer_ring:dev_1" {
		t.Fatalf("expected control chars stripped from action ID, got %q", submenus[0].Items[0].ID)
	}

	if len(submenus[1].Label) > maxMenuTextLen {
		t.Fatalf("expected label <= %d bytes, got %d", maxMenuTextLen, len(submenus[1].Label))
	}
	for _, child := range submenus[1].Items {
		if len(child.ID) > maxMenuIDLen {
			t.Fatalf("expected child action ID <= %d bytes, got %d (%q)", maxMenuIDLen, len(child.ID), child.ID)
		}
	}
}
