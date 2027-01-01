package oscommands

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func fakeLookPath(available ...string) LookPathFunc {
	set := make(map[string]bool, len(available))
	for _, bin := range available {
		set[bin] = true
	}
	return func(file string) (string, error) {
		if set[file] {
			return "/usr/bin/" + file, nil
		}
		return "", errors.New("not found")
	}
}

func TestNormalizePreset(t *testing.T) {
	if got, ok := NormalizePreset(" lock "); !ok || got != PresetLock {
		t.Fatalf("expected lock, got %q (%v)", got, ok)
	}
	if got, ok := NormalizePreset("SLEEP"); !ok || got != PresetSleep {
		t.Fatalf("expected sleep, got %q (%v)", got, ok)
	}
	if got, ok := NormalizePreset("display_off"); !ok || got != PresetDisplayOff {
		t.Fatalf("expected display_off, got %q (%v)", got, ok)
	}
	for _, bad := range []string{"", "shutdown", "lock; whoami", "reboot"} {
		if _, ok := NormalizePreset(bad); ok {
			t.Fatalf("expected %q to be rejected", bad)
		}
	}
}

func TestSupportedPresetsAndSpecs(t *testing.T) {
	mac := &Executor{
		GOOS:     "darwin",
		LookPath: fakeLookPath("osascript", "pmset"),
	}
	if got := mac.SupportedPresets(); !reflect.DeepEqual(got, []string{"lock", "sleep", "display_off"}) {
		t.Fatalf("unexpected mac supported presets: %#v", got)
	}
	spec, ok := mac.ResolveCommandSpec("sleep")
	if !ok || spec.File != "/usr/bin/pmset" || !reflect.DeepEqual(spec.Args, []string{"sleepnow"}) {
		t.Fatalf("unexpected mac sleep spec: %#v (%v)", spec, ok)
	}

	win := &Executor{
		GOOS:     "windows",
		LookPath: fakeLookPath("rundll32.exe", "powershell.exe"),
	}
	if got := win.SupportedPresets(); !reflect.DeepEqual(got, []string{"lock", "sleep", "display_off"}) {
		t.Fatalf("unexpected windows supported presets: %#v", got)
	}

	linux := &Executor{
		GOOS:     "linux",
		LookPath: fakeLookPath("loginctl", "systemctl"),
	}
	if got := linux.SupportedPresets(); !reflect.DeepEqual(got, []string{"lock", "sleep"}) {
		t.Fatalf("unexpected linux supported presets: %#v", got)
	}
	if _, ok := linux.ResolveCommandSpec("display_off"); ok {
		t.Fatal("expected display_off to be unsupported when xset/hyprctl/swaymsg are absent")
	}
}

func TestExecutePresetDispatchesDirectBinary(t *testing.T) {
	var ranFile string
	var ranArgs []string
	ex := &Executor{
		GOOS:     "darwin",
		LookPath: fakeLookPath("pmset"),
		Runner: func(_ context.Context, file string, args ...string) error {
			ranFile = file
			ranArgs = append([]string(nil), args...)
			return nil
		},
	}

	if err := ex.ExecutePreset(context.Background(), "display_off"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if ranFile != "/usr/bin/pmset" || !reflect.DeepEqual(ranArgs, []string{"displaysleepnow"}) {
		t.Fatalf("unexpected command execution: %q %#v", ranFile, ranArgs)
	}

	if err := ex.ExecutePreset(context.Background(), "invalid"); !errors.Is(err, ErrInvalidPreset) {
		t.Fatalf("expected ErrInvalidPreset, got %v", err)
	}
	if err := ex.ExecutePreset(context.Background(), "lock"); !errors.Is(err, ErrPresetUnsupported) {
		t.Fatalf("expected ErrPresetUnsupported, got %v", err)
	}
}

func TestCustomCommandsConfigValidationAndCap(t *testing.T) {
	tmpDir := t.TempDir()
	var warnings []string
	warn := func(msg string) { warnings = append(warnings, msg) }

	// Missing file returns empty with no warnings
	cfgPath := filepath.Join(tmpDir, CustomCommandsFilename)
	empty := LoadCustomCommandsFromFile(cfgPath, warn)
	if len(empty) != 0 || len(warnings) != 0 {
		t.Fatalf("expected empty list and 0 warnings for missing file, got %d cmds, %d warnings", len(empty), len(warnings))
	}

	entries := []map[string]any{
		{
			"id":         "start_dev",
			"name":       "Start Dev Server",
			"executable": "/usr/bin/env",
			"args":       []string{"node", "dev.js"},
			"confirm":    true,
			"timeoutMs":  15000,
		},
		{
			"id":         "quick_ping",
			"name":       "Quick Ping",
			"executable": "/bin/true",
			"args":       []string{},
			"confirm":    false,
			"timeoutMs":  99999,
		},
		// Malformed: relative path
		{
			"id":         "bad_rel",
			"name":       "Relative",
			"executable": "./run.sh",
			"args":       []string{},
		},
		// Malformed: missing args
		{
			"id":         "bad_args",
			"name":       "Missing Args",
			"executable": "/bin/true",
		},
		// Duplicate ID
		{
			"id":         "start_dev",
			"name":       "Duplicate",
			"executable": "/bin/true",
			"args":       []string{},
		},
	}
	for i := 0; i < 35; i++ {
		entries = append(entries, map[string]any{
			"id":         fmt.Sprintf("cmd_%d", i),
			"name":       fmt.Sprintf("Command %d", i),
			"executable": "/bin/true",
			"args":       []string{},
		})
	}

	raw, err := json.Marshal(map[string]any{"commands": entries})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	loaded := LoadCustomCommandsFromFile(cfgPath, warn)
	if len(loaded) != MaxCustomCommands {
		t.Fatalf("expected %d commands (cap), got %d", MaxCustomCommands, len(loaded))
	}
	if len(warnings) < 4 {
		t.Fatalf("expected warnings for malformed/duplicate/capped entries, got %d", len(warnings))
	}
	if loaded[1].Timeout != MaxCustomCommandTimeout {
		t.Fatalf("expected timeout clamped to %v, got %v", MaxCustomCommandTimeout, loaded[1].Timeout)
	}
	if loaded[1].Confirm != false {
		t.Fatalf("expected confirm=false for quick_ping")
	}

	ex := &Executor{
		CustomCommandsPath: cfgPath,
		Warn:               warn,
		CustomRunner: func(_ context.Context, file string, args ...string) (int, error) {
			if file == "/bin/true" {
				return 0, nil
			}
			return 5, nil
		},
	}
	meta := ex.ReloadCustomCommands()
	if len(meta) != MaxCustomCommands {
		t.Fatalf("expected %d metadata items, got %d", MaxCustomCommands, len(meta))
	}
	res, err := ex.ExecuteCustomCommand(context.Background(), "start_dev")
	if err != nil {
		t.Fatalf("unexpected error executing start_dev: %v", err)
	}
	if res.Success || res.ExitCode != 5 {
		t.Fatalf("expected success=false exitCode=5, got %+v", res)
	}
	resOk, err := ex.ExecuteCustomCommand(context.Background(), "quick_ping")
	if err != nil {
		t.Fatalf("unexpected error executing quick_ping: %v", err)
	}
	if !resOk.Success || resOk.ExitCode != 0 {
		t.Fatalf("expected success=true exitCode=0, got %+v", resOk)
	}
	if _, err := ex.ExecuteCustomCommand(context.Background(), "nonexistent"); !errors.Is(err, ErrCustomCommandNotFound) {
		t.Fatalf("expected ErrCustomCommandNotFound, got %v", err)
	}
}
