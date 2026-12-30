package main

import (
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

func isDirectory(path string) bool {
	if strings.TrimSpace(path) == "" {
		return false
	}
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

func findInstalledMacAppInDirs(dirs []string) string {
	for _, dir := range dirs {
		if strings.TrimSpace(dir) == "" {
			continue
		}
		candidate := filepath.Join(dir, "AirBridge.app")
		if isDirectory(candidate) {
			return candidate
		}
	}
	return ""
}

func findInstalledMacApp() string {
	if envApp := strings.TrimSpace(os.Getenv("AIRBRIDGE_APP_PATH")); envApp != "" && isDirectory(envApp) {
		return envApp
	}
	dirs := []string{"/Applications"}
	if homeDir, err := os.UserHomeDir(); err == nil && strings.TrimSpace(homeDir) != "" {
		dirs = append(dirs, filepath.Join(homeDir, "Applications"))
	}
	return findInstalledMacAppInDirs(dirs)
}

func browserCommandWithAppLookup(goos, rawURL string, findMacApp func() string) (string, []string) {
	switch goos {
	case "darwin":
		if findMacApp != nil {
			if appPath := strings.TrimSpace(findMacApp()); appPath != "" {
				return "open", []string{"-a", appPath}
			}
		}
		return "open", []string{rawURL}
	case "windows":
		return "rundll32", []string{"url.dll,FileProtocolHandler", rawURL}
	default:
		return "xdg-open", []string{rawURL}
	}
}

func browserCommand(goos, rawURL string) (string, []string) {
	return browserCommandWithAppLookup(goos, rawURL, findInstalledMacApp)
}

func openBrowser(rawURL string) error {
	return openBrowserForOS(runtime.GOOS, rawURL)
}

func openBrowserForOS(goos, rawURL string) error {
	name, args := browserCommand(goos, rawURL)
	cmd := exec.Command(name, args...)
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() {
		if err := cmd.Wait(); err != nil {
			log.Printf("warning: browser opener %q exited with error: %v", name, err)
		}
	}()
	return nil
}
