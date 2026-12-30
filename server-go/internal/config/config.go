package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

// Version is injected at build time via:
// -ldflags "-X github.com/ursishant/airbridge/server-go/internal/config.Version=1.2.0"
var Version = "1.2.0"

// AllowedOrigin represents a strictly validated HTTP(S) origin from configuration.
type AllowedOrigin struct {
	Origin   string
	Scheme   string
	Hostname string
	Port     string
}

// Config holds runtime settings matching the existing Node server environment variables.
type Config struct {
	Host           string
	Port           int
	HTTPSPort      int
	UploadsDir     string
	DataDir        string
	PublicDir      string
	AutoOpen       bool
	DisableTLS     bool
	Version        string
	PublicURL      *AllowedOrigin
	AllowedOrigins []AllowedOrigin
}

type fileConfig struct {
	Port       *int    `json:"port"`
	HTTPSPort  *int    `json:"httpsPort"`
	UploadsDir *string `json:"uploadsDir"`
	AutoOpen   *bool   `json:"autoOpen"`
}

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

	port := 5050
	httpsPort := 5443
	uploadsDir := defaultUploads
	autoOpen := true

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

	publicDir := strings.TrimSpace(getenv("AIRBRIDGE_PUBLIC_DIR"))

	if raw := strings.TrimSpace(getenv("AUTO_OPEN")); raw != "" {
		autoOpen = !strings.EqualFold(raw, "false") && raw != "0"
	}
	disableTLS := strings.TrimSpace(getenv("DISABLE_HTTPS")) == "1"
	publicURL, allowedOrigins := ParseAllowedOrigins(
		getenv("AIRBRIDGE_PUBLIC_URL"),
		getenv("AIRBRIDGE_ALLOWED_ORIGINS"),
	)

	return Config{
		Host:           host,
		Port:           port,
		HTTPSPort:      httpsPort,
		UploadsDir:     uploadsDir,
		DataDir:        dataDir,
		PublicDir:      publicDir,
		AutoOpen:       autoOpen,
		DisableTLS:     disableTLS,
		Version:        Version,
		PublicURL:      publicURL,
		AllowedOrigins: allowedOrigins,
	}
}

// ParseConfiguredOrigin validates and normalizes a single configured HTTP(S) origin.
// It rejects wildcards, credentials, non-root paths, query strings, fragments, and invalid ports,
// matching server/security/networkOrigin.js.
func ParseConfiguredOrigin(raw string) (AllowedOrigin, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return AllowedOrigin{}, errors.New("empty origin")
	}
	if trimmed == "*" || strings.Contains(trimmed, "*") {
		return AllowedOrigin{}, errors.New("wildcard origins are not allowed")
	}
	if strings.Contains(trimmed, "#") {
		return AllowedOrigin{}, errors.New("origin must not contain a path, query string, or hash")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return AllowedOrigin{}, fmt.Errorf("invalid URL syntax: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return AllowedOrigin{}, errors.New("protocol must be http: or https:")
	}
	if u.User != nil {
		return AllowedOrigin{}, errors.New("credentials are not allowed in origins")
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return AllowedOrigin{}, errors.New("origin must not contain a path, query string, or hash")
	}
	hostname := strings.ToLower(u.Hostname())
	if u.Host == "" || hostname == "" || hostname == "null" || strings.ContainsAny(hostname, " \t\r\n") {
		return AllowedOrigin{}, errors.New("missing hostname")
	}
	if strings.Contains(u.Host, "[") || strings.Contains(u.Host, "]") {
		if net.ParseIP(hostname) == nil {
			return AllowedOrigin{}, errors.New("invalid IPv6 hostname")
		}
	}

	rawPort := u.Port()
	var effectivePort string
	if rawPort != "" {
		p, convErr := strconv.Atoi(rawPort)
		if convErr != nil || p < 1 || p > 65535 {
			return AllowedOrigin{}, errors.New("invalid port")
		}
		effectivePort = strconv.Itoa(p)
	} else if scheme == "https" {
		effectivePort = "443"
	} else {
		effectivePort = "80"
	}

	hostForOrigin := hostname
	if strings.Contains(hostname, ":") {
		hostForOrigin = "[" + hostname + "]"
	}
	origin := scheme + "://" + hostForOrigin
	if (scheme == "http" && effectivePort != "80") || (scheme == "https" && effectivePort != "443") {
		origin = scheme + "://" + net.JoinHostPort(hostname, effectivePort)
	}

	return AllowedOrigin{
		Origin:   origin,
		Scheme:   scheme,
		Hostname: hostname,
		Port:     effectivePort,
	}, nil
}

// ParseAllowedOrigins parses AIRBRIDGE_PUBLIC_URL and comma-separated AIRBRIDGE_ALLOWED_ORIGINS,
// returning the validated public URL (if any) and deduplicated allowed origins list.
func ParseAllowedOrigins(publicURLRaw, allowedOriginsRaw string) (*AllowedOrigin, []AllowedOrigin) {
	return parseAllowedOriginsWithWarn(publicURLRaw, allowedOriginsRaw, func(format string, args ...any) {
		log.Printf(format, args...)
	})
}

func parseAllowedOriginsWithWarn(publicURLRaw, allowedOriginsRaw string, warn func(string, ...any)) (*AllowedOrigin, []AllowedOrigin) {
	var parsedPublic *AllowedOrigin
	var entries []AllowedOrigin
	seen := make(map[string]struct{})

	if trimmed := strings.TrimSpace(publicURLRaw); trimmed != "" {
		parsed, err := ParseConfiguredOrigin(trimmed)
		if err != nil {
			if warn != nil {
				warn("[Security] Ignoring invalid AIRBRIDGE_PUBLIC_URL %q: %v", trimmed, err)
			}
		} else {
			p := parsed
			parsedPublic = &p
			seen[parsed.Origin] = struct{}{}
			entries = append(entries, parsed)
		}
	}

	if strings.TrimSpace(allowedOriginsRaw) != "" {
		for _, part := range strings.Split(allowedOriginsRaw, ",") {
			trimmed := strings.TrimSpace(part)
			if trimmed == "" {
				continue
			}
			parsed, err := ParseConfiguredOrigin(trimmed)
			if err != nil {
				if warn != nil {
					warn("[Security] Ignoring invalid entry in AIRBRIDGE_ALLOWED_ORIGINS %q: %v", trimmed, err)
				}
				continue
			}
			if _, ok := seen[parsed.Origin]; !ok {
				seen[parsed.Origin] = struct{}{}
				entries = append(entries, parsed)
			}
		}
	}

	return parsedPublic, entries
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
		if !hasPersistedState(winData) && hasPersistedState(legacyData) {
			return legacyData
		}
		return winData
	}

	return legacyData
}

func hasPersistedState(dir string) bool {
	return fileExists(filepath.Join(dir, "config.json")) || fileExists(filepath.Join(dir, "state.json"))
}

func loadFileConfig(dataDir string) (fileConfig, bool) {
	cfgPath := filepath.Join(dataDir, "config.json")
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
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
