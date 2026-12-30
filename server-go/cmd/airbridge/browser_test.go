package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestBrowserCommand(t *testing.T) {
	url := "http://localhost:5050"
	tests := []struct {
		goos     string
		wantName string
		wantArgs []string
	}{
		{
			goos:     "darwin",
			wantName: "open",
			wantArgs: []string{url},
		},
		{
			goos:     "windows",
			wantName: "rundll32",
			wantArgs: []string{"url.dll,FileProtocolHandler", url},
		},
		{
			goos:     "linux",
			wantName: "xdg-open",
			wantArgs: []string{url},
		},
	}

	for _, tc := range tests {
		name, args := browserCommandWithAppLookup(tc.goos, url, func() string { return "" })
		if name != tc.wantName || !reflect.DeepEqual(args, tc.wantArgs) {
			t.Errorf("browserCommandWithAppLookup(%q, %q) = (%q, %v), want (%q, %v)",
				tc.goos, url, name, args, tc.wantName, tc.wantArgs)
		}
	}
}

func TestBrowserCommandDarwinActivatesInstalledAppBundle(t *testing.T) {
	url := "http://localhost:5050"
	appDir := t.TempDir()
	appBundle := filepath.Join(appDir, "AirBridge.app")
	if err := os.MkdirAll(appBundle, 0o755); err != nil {
		t.Fatal(err)
	}

	found := findInstalledMacAppInDirs([]string{t.TempDir(), appDir})
	if found != appBundle {
		t.Fatalf("findInstalledMacAppInDirs() = %q, want %q", found, appBundle)
	}

	name, args := browserCommandWithAppLookup("darwin", url, func() string { return found })
	wantArgs := []string{"-a", appBundle}
	if name != "open" || !reflect.DeepEqual(args, wantArgs) {
		t.Fatalf("browserCommandWithAppLookup(darwin) = (%q, %v), want (%q, %v)", name, args, "open", wantArgs)
	}

	// Verify AIRBRIDGE_APP_PATH override via browserCommand directly.
	t.Setenv("AIRBRIDGE_APP_PATH", appBundle)
	name, args = browserCommand("darwin", url)
	if name != "open" || !reflect.DeepEqual(args, wantArgs) {
		t.Fatalf("browserCommand(darwin) with AIRBRIDGE_APP_PATH = (%q, %v), want (%q, %v)", name, args, "open", wantArgs)
	}
}

func TestOpenBrowserMissingBinaryReturnsError(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	if err := openBrowserForOS("linux", "http://localhost:5050"); err == nil {
		t.Fatalf("expected error when xdg-open is not in PATH")
	}
}
