package config

import (
	"bytes"
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

// Version is injected at build time via:
// -ldflags "-X github.com/ursishant/airbridge/server-go/internal/config.Version=1.2.0"
var Version = "1.2.0"

// Config holds runtime settings matching the existing Node server environment variables.
type Config struct {
	Host                string
	Port                int
	HTTPSPort           int
	UploadsDir          string
	DataDir             string
	ConfigPath          string
	PublicDir           string
	AutoOpen            bool
	DisableTLS          bool
	InterfaceFilterMode string
	InterfacePatterns   []string
	Version             string
}

type fileConfig struct {
	Port                *int     `json:"port"`
	HTTPSPort           *int     `json:"httpsPort"`
	UploadsDir          *string  `json:"uploadsDir"`
	AutoOpen            *bool    `json:"autoOpen"`
	InterfaceFilterMode *string  `json:"interfaceFilterMode"`
	InterfacePatterns   []string `json:"interfacePatterns"`
}

const (
	maxInterfacePatterns = 64
	maxPatternLength     = 64
)

func Load() Config {
	return load(runtime.GOOS, os.Getenv, os.UserHomeDir)
}

func load(goos string, getenv func(string) string, userHomeDir func() (string, error)) Config {
	home, _ := userHomeDir()
	defaultUploads := filepath.Join(home, "Downloads", "AirBridge")
	if home == "" {
		defaultUploads = "uploads"
	}

	dataDir := resolveDataDir(
		goos,
		home,
		strings.TrimSpace(getenv("LOCALAPPDATA")),
		strings.TrimSpace(getenv("AIRBRIDGE_DATA_DIR")),
	)
	configPath := filepath.Join(dataDir, "config.json")

	port := 5050
	httpsPort := 5443
	uploadsDir := defaultUploads
	autoOpen := true
	interfaceFilterMode := "none"
	var interfacePatterns []string

	if fc, ok := loadFileConfig(dataDir); ok {
		if fc.Port != nil && *fc.Port >= 0 && *fc.Port <= 65535 {
			port = *fc.Port
		}
		if fc.HTTPSPort != nil && *fc.HTTPSPort >= 0 && *fc.HTTPSPort <= 65535 {
			httpsPort = *fc.HTTPSPort
		}
		if fc.UploadsDir != nil {
			if trimmed := strings.TrimSpace(*fc.UploadsDir); trimmed != "" {
				uploadsDir = trimmed
			}
		}
		if fc.AutoOpen != nil {
			autoOpen = *fc.AutoOpen
		}
		if fc.InterfaceFilterMode != nil {
			interfaceFilterMode = normalizeInterfaceFilterMode(*fc.InterfaceFilterMode)
		}
		if len(fc.InterfacePatterns) > 0 {
			interfacePatterns = normalizeInterfacePatterns(fc.InterfacePatterns)
		}
	}

	if raw := strings.TrimSpace(getenv("PORT")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 0 && parsed <= 65535 {
			port = parsed
		}
	}

	if raw := strings.TrimSpace(getenv("HTTPS_PORT")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 0 && parsed <= 65535 {
			httpsPort = parsed
		}
	}

	host := strings.TrimSpace(getenv("HOST"))
	if host == "" {
		host = "0.0.0.0"
	}

	if raw := strings.TrimSpace(getenv("AIRBRIDGE_UPLOADS_DIR")); raw != "" {
		uploadsDir = raw
	}

	if raw := strings.TrimSpace(getenv("AIRBRIDGE_INTERFACE_FILTER_MODE")); raw != "" {
		interfaceFilterMode = normalizeInterfaceFilterMode(raw)
	}
	if raw := strings.TrimSpace(getenv("AIRBRIDGE_INTERFACE_PATTERNS")); raw != "" {
		interfacePatterns = normalizeInterfacePatterns(strings.Split(raw, ","))
	}

	publicDir := strings.TrimSpace(getenv("AIRBRIDGE_PUBLIC_DIR"))

	if raw := strings.TrimSpace(getenv("AUTO_OPEN")); raw != "" {
		autoOpen = !strings.EqualFold(raw, "false") && raw != "0"
	}
	disableTLS := strings.TrimSpace(getenv("DISABLE_HTTPS")) == "1"

	return Config{
		Host:                host,
		Port:                port,
		HTTPSPort:           httpsPort,
		UploadsDir:          uploadsDir,
		DataDir:             dataDir,
		ConfigPath:          configPath,
		PublicDir:           publicDir,
		AutoOpen:            autoOpen,
		DisableTLS:          disableTLS,
		InterfaceFilterMode: interfaceFilterMode,
		InterfacePatterns:   interfacePatterns,
		Version:             Version,
	}
}

func normalizeInterfaceFilterMode(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "allowlist":
		return "allowlist"
	case "blocklist":
		return "blocklist"
	default:
		return "none"
	}
}

func normalizeInterfacePatterns(raw []string) []string {
	if len(raw) == 0 {
		return nil
	}
	out := make([]string, 0, len(raw))
	seen := make(map[string]struct{}, len(raw))
	for _, item := range raw {
		if len(out) >= maxInterfacePatterns {
			break
		}
		clean := strings.TrimSpace(item)
		if !isValidInterfacePattern(clean) {
			continue
		}
		key := strings.ToLower(clean)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, clean)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func isValidInterfacePattern(trimmed string) bool {
	if trimmed == "" || len(trimmed) > maxPatternLength {
		return false
	}
	if strings.Contains(trimmed, "**") {
		return false
	}
	hasAlnum := false
	for _, r := range trimmed {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9'):
			hasAlnum = true
		case r == '.' || r == '*' || r == ':' || r == '_' || r == '-' || r == ' ':
		default:
			return false
		}
	}
	return hasAlnum
}

func resolveDataDir(goos, home, localAppData, envDataDir string) string {
	if envDataDir != "" {
		return envDataDir
	}

	legacyData := filepath.Join(home, ".airbridge")
	if home == "" {
		legacyData = ".airbridge"
	}

	if goos == "windows" && localAppData != "" {
		winData := filepath.Join(localAppData, "AirBridge", "data")
		if !fileExists(filepath.Join(winData, "state.json")) && fileExists(filepath.Join(legacyData, "state.json")) {
			return legacyData
		}
		return winData
	}

	return legacyData
}

func loadFileConfig(dataDir string) (fileConfig, bool) {
	cfgPath := filepath.Join(dataDir, "config.json")
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("warning: failed to read %s: %v", cfgPath, err)
		}
		return fileConfig{}, false
	}
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	var fc fileConfig
	if err := json.Unmarshal(raw, &fc); err != nil {
		log.Printf("warning: failed to parse %s: %v", cfgPath, err)
		return fileConfig{}, false
	}
	return fc, true
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}
