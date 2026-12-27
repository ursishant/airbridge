package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func (s *Server) registerDesktopControlRoutes() {
	s.mux.HandleFunc("POST /api/office/room-settings", s.handleOfficeRoomSettings)
	s.mux.HandleFunc("POST /api/vault/destination", s.handleVaultDestination)
	s.mux.HandleFunc("POST /api/open-in-finder", s.handleOpenInFinder)
}

func (s *Server) handleOfficeRoomSettings(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can customize room settings",
		})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}

	var raw map[string]json.RawMessage
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&raw); err != nil {
		if !errors.Is(err, io.EOF) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
			return
		}
		raw = map[string]json.RawMessage{}
	}

	next := s.state.RoomSettings()

	if v, ok := raw["roomName"]; ok && string(v) != "null" {
		var name string
		if err := json.Unmarshal(v, &name); err == nil {
			clean := trimRunes(strings.TrimSpace(name), state.MaxRoomNameRunes)
			if clean != "" {
				next.RoomName = clean
			}
		}
	}

	if v, ok := raw["maxParticipants"]; ok && string(v) != "null" {
		parsed, valid := parseMaxParticipantsJSON(v)
		if !valid || parsed < 0 || parsed > state.MaxParticipantsLimit {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": "maxParticipants must be between 0 (unlimited) and 100",
			})
			return
		}
		next.MaxParticipants = parsed
	}

	if v, ok := raw["allowUploads"]; ok && string(v) != "null" {
		var b bool
		if err := json.Unmarshal(v, &b); err == nil {
			next.AllowUploads = b
		}
	}
	if v, ok := raw["allowChat"]; ok && string(v) != "null" {
		var b bool
		if err := json.Unmarshal(v, &b); err == nil {
			next.AllowChat = b
		}
	}
	if v, ok := raw["allowClipboard"]; ok && string(v) != "null" {
		var b bool
		if err := json.Unmarshal(v, &b); err == nil {
			next.AllowClipboard = b
		}
	}
	if v, ok := raw["requireReceiveReview"]; ok && string(v) != "null" {
		var b bool
		if err := json.Unmarshal(v, &b); err == nil {
			next.RequireReceiveReview = b
		}
	}

	if v, ok := raw["collisionPolicy"]; ok {
		var policy string
		if err := json.Unmarshal(v, &policy); err != nil || !state.IsValidCollisionPolicy(policy) {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": "collisionPolicy must be auto_suffix, overwrite, or skip",
			})
			return
		}
		next.CollisionPolicy = state.NormalizeCollisionPolicy(policy)
	}

	updated := s.state.SetRoomSettings(next)
	s.savePersistentState()
	s.persistState()

	s.hub.Broadcast(map[string]any{
		"type":         "room_settings_updated",
		"roomSettings": updated,
	})

	writeJSON(w, http.StatusOK, map[string]any{
		"success":      true,
		"roomSettings": updated,
	})
}

func parseMaxParticipantsJSON(raw json.RawMessage) (int, bool) {
	var n int
	if err := json.Unmarshal(raw, &n); err == nil {
		return n, true
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		parsed, err := strconv.Atoi(strings.TrimSpace(s))
		if err == nil {
			return parsed, true
		}
	}
	return 0, false
}

func trimRunes(s string, max int) string {
	if len(s) <= max {
		return s
	}
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max])
}

func (s *Server) handleVaultDestination(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can change the save folder",
		})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}

	var body struct {
		Destination string `json:"destination"`
		Path        string `json:"path"`
		Directory   string `json:"directory"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	rawDest := body.Destination
	if rawDest == "" {
		rawDest = body.Path
	}
	if rawDest == "" {
		rawDest = body.Directory
	}

	canonicalDir, status, errMsg := validateWritableDestinationDir(rawDest, s.cfg.UploadsDir)
	if errMsg != "" {
		writeJSON(w, status, map[string]string{"error": errMsg})
		return
	}

	if _, err := s.store.SwapDir(canonicalDir); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{
			"error": "Failed to switch save folder",
		})
		return
	}

	s.savePersistentState()
	s.persistState()

	displayDir := sanitizeDisplayPath(canonicalDir)
	rs := s.state.RoomSettings()

	s.hub.Broadcast(map[string]any{
		"type":            "vault_changed",
		"affectedFolders": []string{},
		"fullRefresh":     true,
		"downloadsDir":    displayDir,
	})
	s.hub.Broadcast(map[string]any{
		"type":         "room_settings_updated",
		"roomSettings": rs,
		"downloadsDir": displayDir,
	})

	writeJSON(w, http.StatusOK, map[string]any{
		"success":                      true,
		"downloadsDir":                 displayDir,
		"activeTransfersInOriginalDir": 0,
	})
}

func expandHomeDir(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return trimmed
	}
	if trimmed == "~" {
		return home
	}
	if strings.HasPrefix(trimmed, "~/") || strings.HasPrefix(trimmed, `~\`) {
		return filepath.Join(home, trimmed[2:])
	}
	return trimmed
}

func sanitizeDisplayPath(dirPath string) string {
	if strings.TrimSpace(dirPath) == "" {
		return "~/Downloads/AirBridge"
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return dirPath
	}
	candidates := []string{home}
	if realHome, err := filepath.EvalSymlinks(home); err == nil && realHome != "" && realHome != home {
		candidates = append(candidates, realHome)
	}
	sep := string(filepath.Separator)
	for _, cand := range candidates {
		if dirPath == cand {
			return "~"
		}
		if strings.HasPrefix(dirPath, cand+sep) {
			return "~" + dirPath[len(cand):]
		}
	}
	return dirPath
}

func allowedDestinationRoots(configuredUploadsDir string) []string {
	seen := make(map[string]struct{})
	var roots []string
	addRoot := func(candidate string) {
		if strings.TrimSpace(candidate) == "" {
			return
		}
		abs, err := filepath.Abs(candidate)
		if err != nil {
			return
		}
		abs = filepath.Clean(abs)
		if _, ok := seen[abs]; !ok {
			seen[abs] = struct{}{}
			roots = append(roots, abs)
		}
		if real, err := filepath.EvalSymlinks(abs); err == nil && real != "" {
			real = filepath.Clean(real)
			if _, ok := seen[real]; !ok {
				seen[real] = struct{}{}
				roots = append(roots, real)
			}
		}
	}

	if home, err := os.UserHomeDir(); err == nil {
		addRoot(home)
	}
	addRoot(os.TempDir())
	if configuredUploadsDir != "" {
		addRoot(configuredUploadsDir)
		addRoot(filepath.Dir(configuredUploadsDir))
	}
	if envUploads := strings.TrimSpace(os.Getenv("AIRBRIDGE_UPLOADS_DIR")); envUploads != "" {
		addRoot(envUploads)
		addRoot(filepath.Dir(envUploads))
	}

	switch runtime.GOOS {
	case "darwin":
		addRoot("/Volumes")
	case "linux":
		addRoot("/mnt")
		addRoot("/media")
		addRoot("/run/media")
	}
	return roots
}

func isPathWithinAllowedRoots(target string, roots []string) bool {
	cleanTarget := filepath.Clean(target)
	sep := string(filepath.Separator)
	for _, root := range roots {
		cleanRoot := filepath.Clean(root)
		if runtime.GOOS == "windows" {
			lt := strings.ToLower(cleanTarget)
			lr := strings.ToLower(cleanRoot)
			if lt == lr {
				return true
			}
			prefix := lr
			if !strings.HasSuffix(prefix, sep) {
				prefix += sep
			}
			if strings.HasPrefix(lt, prefix) {
				return true
			}
			continue
		}
		if cleanTarget == cleanRoot {
			return true
		}
		prefix := cleanRoot
		if !strings.HasSuffix(prefix, sep) {
			prefix += sep
		}
		if strings.HasPrefix(cleanTarget, prefix) {
			return true
		}
	}
	return false
}

func validateWritableDestinationDir(rawPath, configuredUploadsDir string) (string, int, string) {
	if strings.TrimSpace(rawPath) == "" {
		return "", http.StatusBadRequest, "Destination folder path is required"
	}
	expanded := expandHomeDir(rawPath)
	if expanded == "" || strings.ContainsRune(expanded, '\x00') {
		return "", http.StatusBadRequest, "Invalid destination folder path"
	}
	resolved, err := filepath.Abs(expanded)
	if err != nil {
		return "", http.StatusBadRequest, "Invalid destination folder path"
	}
	resolved = filepath.Clean(resolved)

	roots := allowedDestinationRoots(configuredUploadsDir)
	if !isPathWithinAllowedRoots(resolved, roots) {
		return "", http.StatusBadRequest, "Selected folder must be inside your home directory, mounted drive, or temporary directory"
	}

	info, err := os.Lstat(resolved)
	if err != nil {
		if os.IsNotExist(err) {
			return "", http.StatusBadRequest, "Selected folder does not exist"
		}
		if os.IsPermission(err) {
			return "", http.StatusBadRequest, "Selected folder is not accessible"
		}
		return "", http.StatusBadRequest, "Failed to inspect selected folder"
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", http.StatusBadRequest, "Symbolic links cannot be used as the save folder"
	}
	if !info.IsDir() {
		return "", http.StatusBadRequest, "Selected path is not a folder"
	}

	// Verify readability and writability portably across macOS, Linux, and Windows.
	dirHandle, err := os.Open(resolved)
	if err != nil {
		return "", http.StatusBadRequest, "Selected folder is not writable"
	}
	_ = dirHandle.Close()

	probe, err := os.CreateTemp(resolved, ".airbridge-write-test-*")
	if err != nil {
		return "", http.StatusBadRequest, "Selected folder is not writable"
	}
	probeName := probe.Name()
	_ = probe.Close()
	_ = os.Remove(probeName)

	canonical, err := filepath.EvalSymlinks(resolved)
	if err != nil || canonical == "" {
		canonical = resolved
	}
	canonical = filepath.Clean(canonical)

	if !isPathWithinAllowedRoots(canonical, roots) {
		return "", http.StatusBadRequest, "Selected folder resolves outside allowed storage directories"
	}

	return canonical, http.StatusOK, ""
}

func (s *Server) handleOpenInFinder(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can reveal files in local file manager",
		})
		return
	}
	hasBody, ok := requireOptionalJSONContentType(w, r)
	if !ok {
		return
	}

	var body struct {
		Filename string `json:"filename"`
	}
	if hasBody {
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
			return
		}
	}

	rawFilename := strings.TrimSpace(body.Filename)
	var targetPath string
	var isDir bool
	if rawFilename == "" {
		targetPath = s.store.Dir()
		isDir = true
	} else {
		var err error
		targetPath, isDir, err = s.store.ResolveForReveal(rawFilename)
		if err != nil {
			if errors.Is(err, vault.ErrNotFound) {
				writeJSON(w, http.StatusNotFound, map[string]string{"error": "Target path does not exist"})
				return
			}
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid path"})
			return
		}
	}

	reveal := s.revealFn
	if reveal == nil {
		reveal = revealInSystemFileManager
	}
	platform, err := reveal(targetPath, isDir)
	if err != nil {
		errMsg := "Failed to reveal file"
		switch platform {
		case "windows":
			errMsg = "Failed to reveal in File Explorer"
		case "macos":
			errMsg = "Failed to reveal in Finder"
		}
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": errMsg})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":  true,
		"opened":   filepath.Base(targetPath),
		"platform": platform,
	})
}

func buildRevealCommand(goos, targetPath string, isDir bool) (cmdName string, args []string, platform string) {
	switch goos {
	case "windows":
		if isDir {
			return "explorer.exe", []string{targetPath}, "windows"
		}
		return "explorer.exe", []string{"/select," + targetPath}, "windows"
	case "darwin":
		if isDir {
			return "open", []string{targetPath}, "macos"
		}
		return "open", []string{"-R", targetPath}, "macos"
	default:
		dirToOpen := targetPath
		if !isDir {
			dirToOpen = filepath.Dir(targetPath)
		}
		return "xdg-open", []string{dirToOpen}, "linux"
	}
}

func revealInSystemFileManager(targetPath string, isDir bool) (string, error) {
	cmdName, args, platform := buildRevealCommand(runtime.GOOS, targetPath, isDir)
	cmd := exec.Command(cmdName, args...)
	err := cmd.Run()
	if err != nil && platform == "windows" {
		// Windows explorer.exe frequently exits with status code 1 even on success.
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
			return platform, nil
		}
	}
	return platform, err
}
