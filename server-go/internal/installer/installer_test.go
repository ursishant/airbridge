package installer

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/autostart"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/security"
)

func TestRunInstallSeedsConfigAndPreservesExistingState(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", "")
	root := t.TempDir()
	home := filepath.Join(root, "home")
	dataDir := filepath.Join(root, "data")
	uploadsDir := filepath.Join(root, "uploads")
	binPath := filepath.Join(root, "bin", "airbridge")
	if err := os.MkdirAll(filepath.Dir(binPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binPath, []byte("bin"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Pre-seed existing persisted security state to ensure upgrades preserve it.
	if err := persist.SaveConfig(dataDir, persist.ConfigSnapshot{
		OfficeSecurity:  security.OfficeConfig{Enabled: true},
		ApprovedDevices: []string{"dev-1"},
	}); err != nil {
		t.Fatal(err)
	}

	var stdout, stderr bytes.Buffer
	opts := Options{
		Platform: "linux",
		HomeDir:  home,
		PathEnv:  "/usr/bin:/bin",
		ExecPath: binPath,
		Stdout:   &stdout,
		Stderr:   &stderr,
		RunCmd: func(name string, args ...string) (string, error) {
			return "", nil
		},
	}

	err := RunInstall([]string{
		"--port", "6161",
		"--https-port", "6543",
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
		"--bin-path", binPath,
		"--no-autostart",
		"--no-open",
	}, opts)
	if err != nil {
		t.Fatalf("RunInstall failed: %v (stderr: %s)", err, stderr.String())
	}

	// Verify persist.Load reads seeded NetworkSettings and preserves OfficeSecurity.
	snap, ok, err := persist.Load(dataDir)
	if err != nil || !ok {
		t.Fatalf("persist.Load failed: ok=%v err=%v", ok, err)
	}
	if snap.NetworkSettings == nil || snap.NetworkSettings.HTTPPort != 6161 || snap.NetworkSettings.HTTPSPort != 6543 {
		t.Fatalf("unexpected NetworkSettings: %+v", snap.NetworkSettings)
	}
	if !snap.OfficeSecurity.Enabled || len(snap.ApprovedDevices) != 1 || snap.ApprovedDevices[0] != "dev-1" {
		t.Fatalf("expected existing security settings preserved, got %+v", snap)
	}

	// Verify config.Load reads top-level port/httpsPort/uploadsDir too.
	t.Setenv("AIRBRIDGE_DATA_DIR", dataDir)
	t.Setenv("PORT", "")
	t.Setenv("HTTPS_PORT", "")
	t.Setenv("AIRBRIDGE_UPLOADS_DIR", "")
	cfg := config.Load()
	if cfg.Port != 6161 || cfg.HTTPSPort != 6543 || cfg.UploadsDir != uploadsDir {
		t.Fatalf("unexpected config.Load result: %+v", cfg)
	}

	// Verify --no-autostart output prints manual start and PATH guidance.
	out := stdout.String()
	if !strings.Contains(out, "Not running") {
		t.Fatalf("expected 'Not running' status under --no-autostart, got:\n%s", out)
	}
	if !strings.Contains(out, "Start:") || !strings.Contains(out, binPath) {
		t.Fatalf("expected manual start command in output, got:\n%s", out)
	}
	if !strings.Contains(out, "export PATH=") {
		t.Fatalf("expected PATH export guidance when binDir not in PATH, got:\n%s", out)
	}
	if !strings.Contains(out, "(once started)") {
		t.Fatalf("expected '(once started)' qualifier for Host URL, got:\n%s", out)
	}
}

func TestRunInstallAndUninstallLinuxSystemd(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", "")
	root := t.TempDir()
	home := filepath.Join(root, "home")
	dataDir := filepath.Join(root, "data")
	uploadsDir := filepath.Join(root, "uploads")
	binDir := filepath.Join(home, ".local", "bin")
	binPath := filepath.Join(binDir, "airbridge")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binPath, []byte("bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	trayPath := filepath.Join(binDir, "airbridge-tray")
	if err := os.WriteFile(trayPath, []byte("tray"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(uploadsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	userFile := filepath.Join(uploadsDir, "important.txt")
	if err := os.WriteFile(userFile, []byte("keep me"), 0o644); err != nil {
		t.Fatal(err)
	}

	var cmds []string
	var opened []string
	var stdout bytes.Buffer
	opts := Options{
		Platform: "linux",
		HomeDir:  home,
		PathEnv:  binDir + ":/usr/bin",
		ExecPath: binPath,
		Stdout:   &stdout,
		Stderr:   &stdout,
		RunCmd: func(name string, args ...string) (string, error) {
			cmds = append(cmds, name+" "+strings.Join(args, " "))
			return "", nil
		},
		CheckHealth: func(url string) bool { return true },
		OpenURL: func(target string) error {
			opened = append(opened, target)
			return nil
		},
	}

	if err := RunInstall([]string{
		"--port", "5151",
		"--https-port", "5543",
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
		"--bin-path", binPath,
	}, opts); err != nil {
		t.Fatalf("RunInstall linux failed: %v", err)
	}

	unitPath := filepath.Join(home, ".config", "systemd", "user", autostart.LinuxSystemdUnitName)
	if _, err := os.Stat(unitPath); err != nil {
		t.Fatalf("expected systemd unit at %s: %v", unitPath, err)
	}
	desktopPath := filepath.Join(home, ".local", "share", "applications", autostart.LinuxDesktopEntryName)
	iconPath := filepath.Join(home, ".local", "share", "icons", "hicolor", "512x512", "apps", "airbridge.png")
	if _, err := os.Stat(desktopPath); err != nil {
		t.Fatalf("expected Linux desktop entry at %s: %v", desktopPath, err)
	}
	if _, err := os.Stat(iconPath); err != nil {
		t.Fatalf("expected Linux icon at %s: %v", iconPath, err)
	}
	if !strings.Contains(strings.Join(cmds, "\n"), "update-desktop-database "+filepath.Dir(desktopPath)) {
		t.Fatalf("expected update-desktop-database to be invoked during install, got:\n%s", strings.Join(cmds, "\n"))
	}
	if !strings.Contains(stdout.String(), "Status:    Running") {
		t.Fatalf("expected Running status, got:\n%s", stdout.String())
	}
	if len(opened) != 1 || opened[0] != "http://localhost:5151" {
		t.Fatalf("expected browser opened to http://localhost:5151, got %v", opened)
	}

	// Uninstall must stop service, remove unit, desktop entry, icon, tray helper & binary, and preserve uploadsDir.
	cmds = nil
	if err := RunUninstall([]string{
		"--bin-path", binPath,
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
	}, opts); err != nil {
		t.Fatalf("RunUninstall linux failed: %v", err)
	}
	if _, err := os.Stat(unitPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected systemd unit removed")
	}
	if _, err := os.Stat(desktopPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected Linux desktop entry removed")
	}
	if _, err := os.Stat(iconPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected Linux icon removed")
	}
	if _, err := os.Stat(trayPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected sibling airbridge-tray removed")
	}
	if _, err := os.Stat(binPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected binary removed")
	}
	if _, err := os.Stat(userFile); err != nil {
		t.Fatalf("expected user file in uploadsDir to be preserved: %v", err)
	}
	joined := strings.Join(cmds, "\n")
	if !strings.Contains(joined, "systemctl --user stop airbridge.service") {
		t.Fatalf("expected systemctl stop during uninstall, got:\n%s", joined)
	}
	if !strings.Contains(joined, "update-desktop-database "+filepath.Dir(desktopPath)) {
		t.Fatalf("expected update-desktop-database during uninstall, got:\n%s", joined)
	}
}

func TestRunInstallAndUninstallMacOSSingleBinary(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	appDir := filepath.Join(root, "Applications")
	dataDir := filepath.Join(root, "data")
	uploadsDir := filepath.Join(root, "uploads")
	binPath := filepath.Join(home, ".local", "bin", "airbridge")
	if err := os.MkdirAll(filepath.Dir(binPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binPath, []byte("mac-bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	iconPath := filepath.Join(root, "AirBridge.icns")
	if err := os.WriteFile(iconPath, []byte("icns-data"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Simulate stale airbridge-engine from older dual-binary install.
	staleEngine := filepath.Join(appDir, "AirBridge.app", "Contents", "MacOS", "airbridge-engine")
	if err := os.MkdirAll(filepath.Dir(staleEngine), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staleEngine, []byte("old-engine"), 0o755); err != nil {
		t.Fatal(err)
	}

	var cmds []string
	var stdout bytes.Buffer
	opts := Options{
		Platform: "darwin",
		HomeDir:  home,
		PathEnv:  "/usr/bin:/bin",
		ExecPath: binPath,
		Stdout:   &stdout,
		Stderr:   &stdout,
		RunCmd: func(name string, args ...string) (string, error) {
			cmds = append(cmds, name+" "+strings.Join(args, " "))
			return "", nil
		},
	}

	if err := RunInstall([]string{
		"--port", "5252",
		"--https-port", "5643",
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
		"--bin-path", binPath,
		"--app-dir", appDir,
		"--app-name", "AirBridge.app",
		"--icon", iconPath,
		"--no-open",
	}, opts); err != nil {
		t.Fatalf("RunInstall darwin failed: %v", err)
	}

	// Stale duplicate binary must be removed.
	if _, err := os.Stat(staleEngine); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected stale airbridge-engine to be removed")
	}

	// App launcher must point to the single installed binPath.
	launcherBytes, err := os.ReadFile(filepath.Join(appDir, "AirBridge.app", "Contents", "MacOS", "AirBridge"))
	if err != nil {
		t.Fatalf("expected app launcher script: %v", err)
	}
	if !strings.Contains(string(launcherBytes), binPath) {
		t.Fatalf("expected launcher to reference single binPath %q, got:\n%s", binPath, string(launcherBytes))
	}

	// LaunchAgent plist must use SuccessfulExit: false and point to the same binPath.
	plistPath := filepath.Join(home, "Library", "LaunchAgents", autostart.MacLaunchAgentLabel+".plist")
	plistBytes, err := os.ReadFile(plistPath)
	if err != nil {
		t.Fatalf("expected LaunchAgent plist: %v", err)
	}
	plist := string(plistBytes)
	if !strings.Contains(plist, "<key>SuccessfulExit</key>") || !strings.Contains(plist, "<false/>") {
		t.Fatalf("expected SuccessfulExit false in plist:\n%s", plist)
	}
	if !strings.Contains(plist, binPath) {
		t.Fatalf("expected plist to reference binPath %q:\n%s", binPath, plist)
	}

	// Quarantine removal and ad-hoc signing must be invoked.
	joined := strings.Join(cmds, "\n")
	if !strings.Contains(joined, "xattr -dr com.apple.quarantine") {
		t.Fatalf("expected xattr quarantine removal, got:\n%s", joined)
	}
	if !strings.Contains(joined, "codesign --force --deep --sign -") {
		t.Fatalf("expected ad-hoc codesign, got:\n%s", joined)
	}

	// Uninstall cleans up plist, app bundle, and binary.
	if err := RunUninstall([]string{
		"--bin-path", binPath,
		"--app-dir", appDir,
		"--app-name", "AirBridge.app",
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
	}, opts); err != nil {
		t.Fatalf("RunUninstall darwin failed: %v", err)
	}
	if _, err := os.Stat(plistPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected LaunchAgent plist removed")
	}
	if _, err := os.Stat(filepath.Join(appDir, "AirBridge.app")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected AirBridge.app removed")
	}
	if _, err := os.Stat(binPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected binary removed")
	}
}

func TestRunInstallAndUninstallWindows(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	localAppData := filepath.Join(root, "LocalAppData")
	appData := filepath.Join(root, "AppData")
	dataDir := filepath.Join(localAppData, "AirBridge", "data")
	uploadsDir := filepath.Join(home, "Downloads", "AirBridge")
	binPath := filepath.Join(localAppData, "AirBridge", "AirBridge.exe")
	if err := os.MkdirAll(filepath.Dir(binPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binPath, []byte("exe"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Pre-create legacy Startup AirBridge.lnk to verify install cleans it up.
	startupDir := filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup")
	if err := os.MkdirAll(startupDir, 0o755); err != nil {
		t.Fatal(err)
	}
	legacyStartupLnk := filepath.Join(startupDir, autostart.WindowsLegacyStartupShortcutName)
	if err := os.WriteFile(legacyStartupLnk, []byte("legacy"), 0o644); err != nil {
		t.Fatal(err)
	}

	var cmds []string
	var stdout bytes.Buffer
	opts := Options{
		Platform:     "win32",
		HomeDir:      home,
		LocalAppData: localAppData,
		AppData:      appData,
		ExecPath:     binPath,
		Stdout:       &stdout,
		Stderr:       &stdout,
		RunCmd: func(name string, args ...string) (string, error) {
			cmds = append(cmds, name+" "+strings.Join(args, " "))
			return "", nil
		},
		StartCmd: func(name string, args ...string) error {
			return nil
		},
	}

	if err := RunInstall([]string{
		"--port", "6060",
		"--https-port", "6443",
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
		"--bin-path", binPath,
		"--no-open",
	}, opts); err != nil {
		t.Fatalf("RunInstall win32 failed: %v", err)
	}

	// AirBridge.vbs must exist and legacy AirBridge.lnk must be removed.
	vbsPath := filepath.Join(startupDir, autostart.WindowsStartupScriptName)
	if _, err := os.Stat(vbsPath); err != nil {
		t.Fatalf("expected AirBridge.vbs at %s: %v", vbsPath, err)
	}
	if _, err := os.Stat(legacyStartupLnk); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected legacy AirBridge.lnk to be removed during install")
	}

	// Start Menu and Desktop shortcuts should be created via powershell.
	joined := strings.Join(cmds, "\n")
	if !strings.Contains(joined, "Start Menu") || !strings.Contains(joined, "Desktop") {
		t.Fatalf("expected Start Menu and Desktop shortcuts to be created, got:\n%s", joined)
	}

	// Create stub Start Menu and Desktop shortcut files to verify uninstall removes them.
	startMenuLnk, desktopLnk := windowsShortcutPaths(opts)
	for _, p := range []string{startMenuLnk, desktopLnk} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("lnk"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Uninstall with --keep-binary (used by install.ps1 -Uninstall).
	if err := RunUninstall([]string{
		"--bin-path", binPath,
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
		"--keep-binary",
	}, opts); err != nil {
		t.Fatalf("RunUninstall win32 failed: %v", err)
	}
	if _, err := os.Stat(vbsPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected AirBridge.vbs removed on uninstall")
	}
	if _, err := os.Stat(startMenuLnk); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected Start Menu shortcut removed on uninstall")
	}
	if _, err := os.Stat(desktopLnk); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected Desktop shortcut removed on uninstall")
	}
	if _, err := os.Stat(binPath); err != nil {
		t.Fatalf("expected binary kept when --keep-binary is passed: %v", err)
	}
}

func TestRunAutostartSubcommand(t *testing.T) {
	home := t.TempDir()
	var stdout bytes.Buffer
	opts := Options{
		Platform: "linux",
		HomeDir:  home,
		ExecPath: "/usr/local/bin/airbridge",
		Stdout:   &stdout,
		Stderr:   &stdout,
		RunCmd: func(name string, args ...string) (string, error) {
			return "", errors.New("no systemd")
		},
	}

	// Enable (falls back to XDG desktop entry).
	if err := RunAutostart([]string{"enable"}, opts); err != nil {
		t.Fatalf("autostart enable failed: %v", err)
	}
	if !strings.Contains(stdout.String(), "Autostart: enabled") {
		t.Fatalf("unexpected enable output: %s", stdout.String())
	}

	// Status --json.
	stdout.Reset()
	if err := RunAutostart([]string{"status", "--json"}, opts); err != nil {
		t.Fatalf("autostart status --json failed: %v", err)
	}
	var st autostart.Status
	if err := json.Unmarshal(stdout.Bytes(), &st); err != nil {
		t.Fatalf("invalid JSON status output: %v\n%s", err, stdout.String())
	}
	if !st.Enabled {
		t.Fatalf("expected enabled=true in JSON status, got %+v", st)
	}

	// Disable.
	stdout.Reset()
	if err := RunAutostart([]string{"disable"}, opts); err != nil {
		t.Fatalf("autostart disable failed: %v", err)
	}
	if !strings.Contains(stdout.String(), "Autostart: disabled") {
		t.Fatalf("unexpected disable output: %s", stdout.String())
	}

	// Invalid action.
	if err := RunAutostart([]string{"bogus"}, opts); err == nil {
		t.Fatalf("expected error for unknown autostart action")
	}
}

func TestRunInstallPortValidation(t *testing.T) {
	opts := Options{
		Platform: "linux",
		HomeDir:  t.TempDir(),
		ExecPath: "/tmp/airbridge",
		Stdout:   &bytes.Buffer{},
		Stderr:   &bytes.Buffer{},
	}
	if err := RunInstall([]string{"--port", "0"}, opts); err == nil {
		t.Fatalf("expected error for port 0")
	}
	if err := RunInstall([]string{"--https-port", "70000"}, opts); err == nil {
		t.Fatalf("expected error for https-port 70000")
	}
	if err := RunInstall([]string{"--port", "5050", "--https-port", "5050"}, opts); err == nil {
		t.Fatalf("expected error when port == https-port")
	}
}

func TestRunInstallAndUninstallLinuxXDGDataHomeOverride(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	customXDGData := filepath.Join(root, "xdg-data")
	dataDir := filepath.Join(root, "data")
	uploadsDir := filepath.Join(root, "uploads")
	binDir := filepath.Join(root, "my bin")
	binPath := filepath.Join(binDir, "airbridge")
	trayPath := filepath.Join(binDir, "airbridge-tray")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binPath, []byte("bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(trayPath, []byte("tray"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Override XDG_DATA_HOME via environment and simulate missing/failing update-desktop-database.
	t.Setenv("XDG_DATA_HOME", customXDGData)

	var stdout bytes.Buffer
	opts := Options{
		Platform: "linux",
		HomeDir:  home,
		ExecPath: binPath,
		Stdout:   &stdout,
		Stderr:   &stdout,
		RunCmd: func(name string, args ...string) (string, error) {
			if name == "update-desktop-database" {
				return "", errors.New("command not found")
			}
			return "", nil
		},
	}

	if err := RunInstall([]string{
		"--port", "5055",
		"--https-port", "5445",
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
		"--bin-path", binPath,
		"--no-autostart",
		"--no-open",
	}, opts); err != nil {
		t.Fatalf("RunInstall with XDG_DATA_HOME failed: %v", err)
	}

	desktopPath := filepath.Join(customXDGData, "applications", "airbridge.desktop")
	iconPath := filepath.Join(customXDGData, "icons", "hicolor", "512x512", "apps", "airbridge.png")

	desktopBytes, err := os.ReadFile(desktopPath)
	if err != nil {
		t.Fatalf("expected airbridge.desktop under XDG_DATA_HOME: %v", err)
	}
	desktop := string(desktopBytes)
	for _, want := range []string{
		"[Desktop Entry]",
		"Type=Application",
		"Name=AirBridge",
		"Comment=Local network file and clipboard transfer",
		"Categories=Network;FileTransfer;",
		"Terminal=false",
		"Icon=airbridge",
		`Exec="` + binPath + `" launch --port 5055`,
	} {
		if !strings.Contains(desktop, want) {
			t.Fatalf("expected desktop entry to contain %q, got:\n%s", want, desktop)
		}
	}

	iconBytes, err := os.ReadFile(iconPath)
	if err != nil {
		t.Fatalf("expected airbridge.png under XDG_DATA_HOME: %v", err)
	}
	pngMagic := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}
	if len(iconBytes) < len(pngMagic) || !bytes.Equal(iconBytes[:len(pngMagic)], pngMagic) {
		t.Fatalf("expected valid PNG icon at %s (got %d bytes)", iconPath, len(iconBytes))
	}

	// Uninstall must remove desktop entry, icon, tray helper, and binary cleanly even if update-desktop-database fails.
	if err := RunUninstall([]string{
		"--bin-path", binPath,
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
	}, opts); err != nil {
		t.Fatalf("RunUninstall with XDG_DATA_HOME failed: %v", err)
	}
	for _, removed := range []string{desktopPath, iconPath, trayPath, binPath} {
		if _, err := os.Stat(removed); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected %s to be removed on uninstall", removed)
		}
	}
}

func TestRunUninstallRemovesSiblingTrayHelperOnMacOSAndWindows(t *testing.T) {
	t.Run("darwin", func(t *testing.T) {
		root := t.TempDir()
		binDir := filepath.Join(root, "bin")
		binPath := filepath.Join(binDir, "airbridge")
		trayPath := filepath.Join(binDir, "airbridge-tray")
		if err := os.MkdirAll(binDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(binPath, []byte("bin"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(trayPath, []byte("tray"), 0o755); err != nil {
			t.Fatal(err)
		}
		opts := Options{
			Platform: "darwin",
			HomeDir:  filepath.Join(root, "home"),
			ExecPath: binPath,
			Stdout:   &bytes.Buffer{},
			Stderr:   &bytes.Buffer{},
			RunCmd:   func(name string, args ...string) (string, error) { return "", nil },
		}
		if err := RunUninstall([]string{
			"--bin-path", binPath,
			"--app-dir", filepath.Join(root, "Applications"),
			"--data-dir", filepath.Join(root, "data"),
			"--uploads-dir", filepath.Join(root, "uploads"),
		}, opts); err != nil {
			t.Fatalf("RunUninstall darwin failed: %v", err)
		}
		if _, err := os.Stat(trayPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected macOS sibling airbridge-tray to be removed")
		}
	})

	t.Run("win32", func(t *testing.T) {
		root := t.TempDir()
		binDir := filepath.Join(root, "AirBridge")
		binPath := filepath.Join(binDir, "AirBridge.exe")
		trayPath := filepath.Join(binDir, "airbridge-tray.exe")
		if err := os.MkdirAll(binDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(binPath, []byte("exe"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(trayPath, []byte("tray-exe"), 0o755); err != nil {
			t.Fatal(err)
		}
		opts := Options{
			Platform:     "win32",
			HomeDir:      filepath.Join(root, "home"),
			LocalAppData: filepath.Join(root, "LocalAppData"),
			AppData:      filepath.Join(root, "AppData"),
			ExecPath:     binPath,
			Stdout:       &bytes.Buffer{},
			Stderr:       &bytes.Buffer{},
			RunCmd:       func(name string, args ...string) (string, error) { return "", nil },
		}
		if err := RunUninstall([]string{
			"--bin-path", binPath,
			"--data-dir", filepath.Join(root, "data"),
			"--uploads-dir", filepath.Join(root, "uploads"),
			"--keep-binary",
		}, opts); err != nil {
			t.Fatalf("RunUninstall win32 failed: %v", err)
		}
		if _, err := os.Stat(trayPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected Windows sibling airbridge-tray.exe to be removed")
		}
	})
}

func TestRunLaunchEnsuresServerAndOpensDashboard(t *testing.T) {
	t.Run("starts server when unhealthy then opens dashboard", func(t *testing.T) {
		checks := 0
		var started []string
		var opened []string
		opts := Options{
			Platform: "linux",
			HomeDir:  t.TempDir(),
			ExecPath: "/usr/local/bin/airbridge",
			Stdout:   &bytes.Buffer{},
			Stderr:   &bytes.Buffer{},
			CheckHealth: func(url string) bool {
				checks++
				return checks >= 2
			},
			StartCmd: func(name string, args ...string) error {
				started = append(started, name+" "+strings.Join(args, " "))
				return nil
			},
			OpenURL: func(target string) error {
				opened = append(opened, target)
				return nil
			},
		}

		if err := RunLaunch([]string{"--port", "5151"}, opts); err != nil {
			t.Fatalf("RunLaunch failed: %v", err)
		}
		if len(started) != 1 || started[0] != "/usr/local/bin/airbridge --hidden" {
			t.Fatalf("expected server started with --hidden, got %v", started)
		}
		if len(opened) != 1 || opened[0] != "http://localhost:5151" {
			t.Fatalf("expected dashboard opened at http://localhost:5151, got %v", opened)
		}
	})

	t.Run("opens dashboard directly when server already running", func(t *testing.T) {
		started := false
		var opened []string
		opts := Options{
			Platform:    "linux",
			HomeDir:     t.TempDir(),
			ExecPath:    "/usr/local/bin/airbridge",
			Stdout:      &bytes.Buffer{},
			Stderr:      &bytes.Buffer{},
			CheckHealth: func(url string) bool { return true },
			StartCmd: func(name string, args ...string) error {
				started = true
				return nil
			},
			OpenURL: func(target string) error {
				opened = append(opened, target)
				return nil
			},
		}

		if err := RunLaunch([]string{"--port", "5050"}, opts); err != nil {
			t.Fatalf("RunLaunch failed: %v", err)
		}
		if started {
			t.Fatalf("expected server not to be started when already healthy")
		}
		if len(opened) != 1 || opened[0] != "http://localhost:5050" {
			t.Fatalf("expected dashboard opened at http://localhost:5050, got %v", opened)
		}
	})
}
