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
	helperPath := filepath.Join(dir, "helper-env-tray")
	legacyPath := filepath.Join(dir, "legacy-env-tray")
	sibling := filepath.Join(dir, "airbridge-tray")
	for _, p := range []string{helperPath, legacyPath, sibling} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// AIRBRIDGE_TRAY_HELPER_PATH takes precedence over AIRBRIDGE_TRAY_PATH.
	got := FindHelper("darwin", func(k string) string {
		switch k {
		case "AIRBRIDGE_TRAY_HELPER_PATH":
			return helperPath
		case "AIRBRIDGE_TRAY_PATH":
			return legacyPath
		default:
			return ""
		}
	}, filepath.Join(dir, "airbridge"))
	if got != helperPath {
		t.Fatalf("expected AIRBRIDGE_TRAY_HELPER_PATH %q to take precedence, got %q", helperPath, got)
	}

	// Invalid AIRBRIDGE_TRAY_HELPER_PATH falls back to AIRBRIDGE_TRAY_PATH.
	gotFallback := FindHelper("darwin", func(k string) string {
		switch k {
		case "AIRBRIDGE_TRAY_HELPER_PATH":
			return filepath.Join(dir, "does-not-exist")
		case "AIRBRIDGE_TRAY_PATH":
			return legacyPath
		default:
			return ""
		}
	}, filepath.Join(dir, "airbridge"))
	if gotFallback != legacyPath {
		t.Fatalf("expected fallback to AIRBRIDGE_TRAY_PATH %q, got %q", legacyPath, gotFallback)
	}
}

func TestBuildMenuRedactsRoomPINFromFeedback(t *testing.T) {
	cmd := BuildMenu(Snapshot{
		LANURL:           "http://192.168.1.10:5050",
		ConnectedPeers:   1,
		OfficePINEnabled: true,
		OfficePIN:        "482199",
		Feedback:         "Failed to copy Room PIN 482199 to clipboard",
	})

	if strings.Contains(cmd.Tooltip, "482199") {
		t.Fatalf("tooltip must never contain room PIN: %q", cmd.Tooltip)
	}

	var feedbackItem *MenuItem
	for i := range cmd.Items {
		if cmd.Items[i].ID == "feedback_info" {
			feedbackItem = &cmd.Items[i]
			break
		}
	}
	if feedbackItem == nil {
		t.Fatal("expected feedback_info menu item")
	}
	if strings.Contains(feedbackItem.Label, "482199") {
		t.Fatalf("expected room PIN to be redacted from feedback label, got %q", feedbackItem.Label)
	}
	want := "Failed to copy Room PIN [redacted] to clipboard"
	if feedbackItem.Label != want {
		t.Fatalf("expected feedback label %q, got %q", want, feedbackItem.Label)
	}
	if feedbackItem.Enabled {
		t.Fatal("expected feedback_info item to be disabled")
	}
}

func readUpdateCommand(t *testing.T, updates <-chan UpdateCommand, timeout time.Duration) UpdateCommand {
	t.Helper()
	select {
	case cmd := <-updates:
		return cmd
	case <-time.After(timeout):
		t.Fatalf("timed out waiting for tray update after %v", timeout)
		return UpdateCommand{}
	}
}

func findMenuItem(cmd UpdateCommand, id string) (MenuItem, bool) {
	for _, it := range cmd.Items {
		if it.ID == id {
			return it, true
		}
	}
	return MenuItem{}, false
}

func TestManagerFeedbackSetAutoClearAndManualClear(t *testing.T) {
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

	mgr := New(Config{
		FeedbackDuration: 80 * time.Millisecond,
		Snapshot: func() Snapshot {
			return Snapshot{
				LANURL:           "http://192.168.1.10:5050",
				OfficePINEnabled: true,
				OfficePIN:        "739201",
			}
		},
	})
	mgr.mu.Lock()
	mgr.stdin = pw
	mgr.mu.Unlock()
	defer func() {
		mgr.Stop()
		_ = pr.Close()
		<-readDone
	}()

	// Initial baseline menu has no feedback row.
	mgr.Refresh()
	initial := readUpdateCommand(t, updates, time.Second)
	if _, ok := findMenuItem(initial, "feedback_info"); ok {
		t.Fatal("did not expect feedback_info on initial refresh")
	}

	// SetFeedback immediately pushes feedback_info with PIN redaction.
	mgr.SetFeedback("Failed to copy Room PIN 739201")
	withFeedback := readUpdateCommand(t, updates, time.Second)
	fbItem, ok := findMenuItem(withFeedback, "feedback_info")
	if !ok {
		t.Fatal("expected feedback_info after SetFeedback")
	}
	if fbItem.Label != "Failed to copy Room PIN [redacted]" {
		t.Fatalf("unexpected redacted feedback label: %q", fbItem.Label)
	}

	// Auto-clear removes feedback_info after FeedbackDuration.
	afterAutoClear := readUpdateCommand(t, updates, time.Second)
	if _, ok := findMenuItem(afterAutoClear, "feedback_info"); ok {
		t.Fatal("expected feedback_info to auto-clear after FeedbackDuration")
	}

	// SetFeedback followed by manual ClearFeedback clears immediately.
	mgr.SetFeedback("Failed to open AirBridge")
	secondFeedback := readUpdateCommand(t, updates, time.Second)
	fbItem, ok = findMenuItem(secondFeedback, "feedback_info")
	if !ok || fbItem.Label != "Failed to open AirBridge" {
		t.Fatalf("expected 'Failed to open AirBridge' feedback row, got ok=%v label=%q", ok, fbItem.Label)
	}

	mgr.ClearFeedback()
	afterManualClear := readUpdateCommand(t, updates, time.Second)
	if _, ok := findMenuItem(afterManualClear, "feedback_info"); ok {
		t.Fatal("expected feedback_info to clear immediately on ClearFeedback")
	}
}
