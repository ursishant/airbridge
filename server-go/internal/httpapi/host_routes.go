package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func (s *Server) registerHostRoutes() {
	s.mux.HandleFunc("POST /api/vault/destination", s.handleVaultDestination)
	s.mux.HandleFunc("POST /api/open-in-finder", s.handleOpenInFinder)
	s.mux.HandleFunc("GET /api/network-settings", s.handleNetworkSettings)
	s.mux.HandleFunc("GET /api/network-settings/autostart", s.handleNetworkSettingsAutostart)
	s.mux.HandleFunc("GET /api/diagnostics", s.handleDiagnostics)
	s.mux.HandleFunc("POST /api/diagnostics/open-firewall", s.handleOpenFirewall)
}

func (s *Server) runHostCommand(name string, args ...string) error {
	if s.execCommand != nil {
		return s.execCommand(name, args...)
	}
	cmd := exec.Command(name, args...)
	return cmd.Start()
}

func hasPathTraversalSegment(raw string) bool {
	if strings.ContainsRune(raw, '\x00') {
		return true
	}
	norm := strings.ReplaceAll(raw, "\\", "/")
	for _, seg := range strings.Split(norm, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func (s *Server) handleVaultDestination(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can change the save folder",
		})
		return
	}
	var body struct {
		Destination string `json:"destination"`
		Path        string `json:"path"`
		Directory   string `json:"directory"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	rawDest := strings.TrimSpace(body.Destination)
	if rawDest == "" {
		rawDest = strings.TrimSpace(body.Path)
	}
	if rawDest == "" {
		rawDest = strings.TrimSpace(body.Directory)
	}
	if rawDest == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Destination directory path is required"})
		return
	}
	if hasPathTraversalSegment(rawDest) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid destination directory path"})
		return
	}

	if rawDest == "~" || strings.HasPrefix(rawDest, "~/") || strings.HasPrefix(rawDest, `~\`) {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Unable to resolve home directory"})
			return
		}
		if rawDest == "~" {
			rawDest = home
		} else {
			rawDest = filepath.Join(home, rawDest[2:])
		}
	}

	absDest, err := filepath.Abs(rawDest)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid destination directory path"})
		return
	}

	info, err := os.Lstat(absDest)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Destination directory does not exist"})
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Unable to access destination directory"})
		return
	}
	if info.Mode()&os.ModeSymlink != 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Destination directory cannot be a symbolic link"})
		return
	}
	if !info.IsDir() {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Destination path must be a directory"})
		return
	}

	probe, err := os.CreateTemp(absDest, ".airbridge-write-probe-*")
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Destination directory is not writable"})
		return
	}
	probeName := probe.Name()
	_ = probe.Close()
	_ = os.Remove(probeName)

	nextStore, err := vault.Open(absDest)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to switch save folder"})
		return
	}

	s.swapStore(nextStore)
	downloadsDir := nextStore.Dir()

	s.hub.Broadcast(map[string]any{
		"type":            "vault_changed",
		"affectedFolders": []string{},
		"fullRefresh":     true,
		"downloadsDir":    downloadsDir,
	})
	s.hub.Broadcast(map[string]any{
		"type":         "room_settings_updated",
		"roomSettings": s.state.RoomSettings(),
		"downloadsDir": downloadsDir,
	})

	writeJSON(w, http.StatusOK, map[string]any{
		"success":                      true,
		"downloadsDir":                 downloadsDir,
		"activeTransfersInOriginalDir": 0,
	})
}

func (s *Server) handleOpenInFinder(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can reveal files in local file manager",
		})
		return
	}

	var body struct {
		Filename string `json:"filename"`
	}
	if r.Body != nil {
		if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
			return
		}
	}

	store := s.currentStore()
	rootDir := store.Dir()
	rawFilename := strings.TrimSpace(body.Filename)

	targetPath := rootDir
	isDir := true

	if rawFilename != "" {
		if hasPathTraversalSegment(rawFilename) || filepath.IsAbs(rawFilename) || strings.HasPrefix(rawFilename, "/") || strings.HasPrefix(rawFilename, `\`) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid path"})
			return
		}
		st, err := store.StatEntry(rawFilename)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid path"})
			return
		}
		if !st.Exists {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "Target path does not exist"})
			return
		}
		rel := strings.TrimPrefix(strings.ReplaceAll(rawFilename, "\\", "/"), "/")
		candidate := filepath.Join(rootDir, filepath.FromSlash(rel))
		absCandidate, err := filepath.Abs(candidate)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid path"})
			return
		}
		absRoot, err := filepath.Abs(rootDir)
		if err != nil || (absCandidate != absRoot && !strings.HasPrefix(absCandidate, absRoot+string(filepath.Separator))) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid path"})
			return
		}
		targetPath = absCandidate
		isDir = st.IsDirectory
	}

	switch runtime.GOOS {
	case "darwin":
		args := []string{targetPath}
		if !isDir {
			args = []string{"-R", targetPath}
		}
		if err := s.runHostCommand("open", args...); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to reveal in Finder"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"success":   true,
			"supported": true,
			"opened":    filepath.Base(targetPath),
			"platform":  "macos",
		})
	case "windows":
		args := []string{targetPath}
		if !isDir {
			args = []string{"/select," + targetPath}
		}
		if err := s.runHostCommand("explorer.exe", args...); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to reveal in File Explorer"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"success":   true,
			"supported": true,
			"opened":    filepath.Base(targetPath),
			"platform":  "windows",
		})
	case "linux":
		if s.execCommand == nil {
			if os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" {
				writeJSON(w, http.StatusOK, map[string]any{
					"success":   true,
					"ok":        true,
					"supported": false,
					"platform":  "linux",
				})
				return
			}
			if _, err := exec.LookPath("xdg-open"); err != nil {
				writeJSON(w, http.StatusOK, map[string]any{
					"success":   true,
					"ok":        true,
					"supported": false,
					"platform":  "linux",
				})
				return
			}
		}
		dirToOpen := targetPath
		if !isDir {
			dirToOpen = filepath.Dir(targetPath)
		}
		if err := s.runHostCommand("xdg-open", dirToOpen); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to reveal file"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"success":   true,
			"supported": true,
			"opened":    filepath.Base(targetPath),
			"platform":  "linux",
		})
	default:
		writeJSON(w, http.StatusOK, map[string]any{
			"success":   true,
			"ok":        true,
			"supported": false,
			"platform":  runtimePlatform(),
		})
	}
}

func (s *Server) handleNetworkSettings(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can view network settings",
		})
		return
	}
	httpPort := s.cfg.Port
	if httpPort <= 0 {
		httpPort = 5050
	}
	httpsEnabled := s.httpsPort > 0
	var activeHTTPS any
	configuredHTTPS := s.cfg.HTTPSPort
	if configuredHTTPS <= 0 {
		configuredHTTPS = 5443
	}
	if httpsEnabled {
		activeHTTPS = s.httpsPort
		configuredHTTPS = s.httpsPort
	}
	ifaces := netinfo.DetectInterfaces(s.net.PrimaryIP)

	writeJSON(w, http.StatusOK, map[string]any{
		"networkSettings": map[string]any{
			"httpPort":                     httpPort,
			"httpsEnabled":                 httpsEnabled,
			"httpsPort":                    configuredHTTPS,
			"interfaceFilterMode":          "none",
			"interfacePatterns":            []string{},
			"transferRateLimitBytesPerSec": 0,
		},
		"activeRuntime": map[string]any{
			"httpPort":     httpPort,
			"httpsPort":    activeHTTPS,
			"httpsEnabled": httpsEnabled,
		},
		"restartRequired": false,
		"preview": map[string]any{
			"primaryIp":  s.net.PrimaryIP,
			"allIps":     ifaces,
			"allIgnored": false,
		},
	})
}

func (s *Server) handleNetworkSettingsAutostart(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can view auto-start settings",
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled":   false,
		"supported": false,
		"platform":  runtimePlatform(),
	})
}

type firewallCommandEntry struct {
	Label   string `json:"label"`
	Command string `json:"command"`
}

func buildFirewallCommands(httpPort, httpsPort int) map[string][]firewallCommandEntry {
	if httpPort <= 0 {
		httpPort = 5050
	}
	macosListen := fmt.Sprintf("lsof -nP -iTCP:%d -sTCP:LISTEN", httpPort)
	if httpsPort > 0 {
		macosListen = fmt.Sprintf("lsof -nP -iTCP:%d,%d -sTCP:LISTEN", httpPort, httpsPort)
	}
	macos := []firewallCommandEntry{
		{
			Label:   fmt.Sprintf("Verify AirBridge is listening on port %d", httpPort),
			Command: macosListen,
		},
		{
			Label:   "Verify mDNS (.local discovery) on UDP port 5353",
			Command: "lsof -nP -iUDP:5353",
		},
	}

	windows := []firewallCommandEntry{
		{
			Label:   fmt.Sprintf("Allow inbound HTTP port %d (PowerShell Admin)", httpPort),
			Command: fmt.Sprintf(`New-NetFirewallRule -DisplayName "AirBridge HTTP (%d)" -Direction Inbound -Protocol TCP -LocalPort %d -Action Allow`, httpPort, httpPort),
		},
	}
	if httpsPort > 0 {
		windows = append(windows, firewallCommandEntry{
			Label:   fmt.Sprintf("Allow inbound HTTPS port %d (PowerShell Admin)", httpsPort),
			Command: fmt.Sprintf(`New-NetFirewallRule -DisplayName "AirBridge HTTPS (%d)" -Direction Inbound -Protocol TCP -LocalPort %d -Action Allow`, httpsPort, httpsPort),
		})
	}
	windows = append(windows, firewallCommandEntry{
		Label:   "Allow inbound mDNS (.local discovery) UDP port 5353 (PowerShell Admin)",
		Command: `New-NetFirewallRule -DisplayName "AirBridge mDNS (5353)" -Direction Inbound -Protocol UDP -LocalPort 5353 -Action Allow`,
	})

	ufwLabel := fmt.Sprintf("Allow port %d and mDNS (5353/udp) with UFW", httpPort)
	ufwCmd := fmt.Sprintf(`sudo ufw allow %d/tcp comment "AirBridge HTTP" && sudo ufw allow 5353/udp comment "AirBridge mDNS"`, httpPort)
	fwLabel := fmt.Sprintf("Allow port %d and mDNS (5353/udp) with firewalld", httpPort)
	fwCmd := fmt.Sprintf(`sudo firewall-cmd --add-port=%d/tcp --add-port=5353/udp --permanent && sudo firewall-cmd --reload`, httpPort)
	if httpsPort > 0 {
		ufwLabel = fmt.Sprintf("Allow ports %d, %d, and mDNS (5353/udp) with UFW", httpPort, httpsPort)
		ufwCmd = fmt.Sprintf(`sudo ufw allow %d/tcp comment "AirBridge HTTP" && sudo ufw allow %d/tcp comment "AirBridge HTTPS" && sudo ufw allow 5353/udp comment "AirBridge mDNS"`, httpPort, httpsPort)
		fwLabel = fmt.Sprintf("Allow ports %d, %d, and mDNS (5353/udp) with firewalld", httpPort, httpsPort)
		fwCmd = fmt.Sprintf(`sudo firewall-cmd --add-port=%d/tcp --add-port=%d/tcp --add-port=5353/udp --permanent && sudo firewall-cmd --reload`, httpPort, httpsPort)
	}
	linux := []firewallCommandEntry{
		{Label: ufwLabel, Command: ufwCmd},
		{Label: fwLabel, Command: fwCmd},
	}

	return map[string][]firewallCommandEntry{
		"macos":   macos,
		"windows": windows,
		"linux":   linux,
	}
}

func (s *Server) handleDiagnostics(w http.ResponseWriter, r *http.Request) {
	isHost := isLoopbackRequest(r)
	httpPort := s.cfg.Port
	if httpPort <= 0 {
		httpPort = 5050
	}
	var activeHTTPS any
	if s.httpsPort > 0 {
		activeHTTPS = s.httpsPort
	}
	var fp any
	if s.tlsFingerprint != "" {
		fp = s.tlsFingerprint
	}
	tlsStatus := "disabled"
	if s.httpsPort > 0 {
		tlsStatus = "active"
	}

	hostOS := "linux"
	if s.net.IsWindows || runtime.GOOS == "windows" {
		hostOS = "windows"
	} else if s.net.IsMac || runtime.GOOS == "darwin" {
		hostOS = "macos"
	}

	off := s.sec.OfficeStatus()
	rs := s.state.RoomSettings()
	uniqueDevices := s.hub.ConnectedCount()
	ifaces := netinfo.DetectInterfaces(s.net.PrimaryIP)

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"timestamp": time.Now().UnixMilli(),
		"hostname":  s.net.Hostname,
		"platform":  runtimePlatform(),
		"os":        s.net.OSDisplay,
		"isHost":    isHost,
		"ports": map[string]any{
			"http":  httpPort,
			"https": activeHTTPS,
		},
		"tls": map[string]any{
			"enabled":        s.httpsPort > 0,
			"status":         tlsStatus,
			"fingerprint256": fp,
		},
		"primaryIp":  s.net.PrimaryIP,
		"interfaces": ifaces,
		"websocket": map[string]any{
			"activeClients": uniqueDevices,
			"uniqueDevices": uniqueDevices,
			"maxClients":    100,
		},
		"officeSecurity": map[string]any{
			"enabled":         off.Enabled,
			"requireApproval": off.Enabled && off.RequireApproval,
		},
		"roomSettings": map[string]any{
			"maxParticipants": rs.MaxParticipants,
		},
		"firewall": map[string]any{
			"hostOs":   hostOS,
			"commands": buildFirewallCommands(httpPort, s.httpsPort),
		},
	})
}

func (s *Server) handleOpenFirewall(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can open firewall settings",
		})
		return
	}

	switch runtime.GOOS {
	case "darwin":
		if err := s.runHostCommand("open", "x-apple.systempreferences:com.apple.preference.security?Firewall"); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{
				"ok":        false,
				"supported": true,
				"platform":  "macos",
				"error":     "Failed to open macOS Firewall settings",
			})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"supported": true,
			"platform":  "macos",
		})
	case "windows":
		if err := s.runHostCommand("mmc.exe", "wf.msc"); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{
				"ok":        false,
				"supported": true,
				"platform":  "windows",
				"error":     "Failed to open Windows Defender Firewall",
			})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"supported": true,
			"platform":  "windows",
		})
	default:
		platform := runtimePlatform()
		if runtime.GOOS == "linux" {
			platform = "linux"
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"supported": false,
			"platform":  platform,
		})
	}
}
