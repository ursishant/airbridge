package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/oscommands"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

const (
	defaultRemoteHostCommandCooldown   = 5 * time.Second
	defaultRemoteHostCommandRateWindow = 60 * time.Second
	defaultRemoteHostCommandRateMax    = 6
)

func (s *Server) registerRemoteCommandRoutes() {
	s.mux.HandleFunc("POST /api/remote-commands/preset", s.handleRemoteCommandPreset)
	s.mux.HandleFunc("GET /api/remote-commands/custom", s.handleListCustomHostCommands)
	s.mux.HandleFunc("POST /api/remote-commands/custom", s.handleCreateCustomHostCommand)
	s.mux.HandleFunc("PUT /api/remote-commands/custom/{id}", s.handleUpdateCustomHostCommand)
	s.mux.HandleFunc("DELETE /api/remote-commands/custom/{id}", s.handleDeleteCustomHostCommand)
	s.mux.HandleFunc("POST /api/remote-commands/custom/{id}/run", s.handleRunCustomHostCommand)
	s.mux.HandleFunc("POST /api/remote-commands/custom/{id}/stop", s.handleStopCustomHostCommand)
}

func (s *Server) activeHostCommandExecutor() *oscommands.Executor {
	if s.hostCmdExec != nil {
		return s.hostCmdExec
	}
	return oscommands.New()
}

func (s *Server) supportedRemoteHostCommandPresets() []string {
	supported := s.activeHostCommandExecutor().SupportedPresets()
	if supported == nil {
		return []string{}
	}
	return supported
}

func isRemoteHostCommandPresetAllowed(rs state.RoomSettings, preset string) bool {
	if !rs.AllowRemoteHostCommands {
		return false
	}
	switch preset {
	case oscommands.PresetLock:
		return rs.RemoteHostCommandPresets.Lock
	case oscommands.PresetSleep:
		return rs.RemoteHostCommandPresets.Sleep
	case oscommands.PresetDisplayOff:
		return rs.RemoteHostCommandPresets.DisplayOff
	default:
		return false
	}
}

func (s *Server) checkRemoteCommandRateLimit(clientKey string, now time.Time) (bool, time.Duration) {
	win := s.hostCmdRateWin
	if win <= 0 {
		win = defaultRemoteHostCommandRateWindow
	}
	maxReq := s.hostCmdRateMax
	if maxReq <= 0 {
		maxReq = defaultRemoteHostCommandRateMax
	}
	cutoff := now.Add(-win)

	s.hostCmdMu.Lock()
	defer s.hostCmdMu.Unlock()

	prev := s.hostCmdRateHits[clientKey]
	recent := prev[:0]
	for _, ts := range prev {
		if ts.After(cutoff) {
			recent = append(recent, ts)
		}
	}
	if len(recent) >= maxReq {
		s.hostCmdRateHits[clientKey] = recent
		retryAfter := recent[0].Add(win).Sub(now)
		if retryAfter < time.Second {
			retryAfter = time.Second
		}
		return false, retryAfter
	}
	recent = append(recent, now)
	s.hostCmdRateHits[clientKey] = recent

	if len(s.hostCmdRateHits) > 512 {
		for key, list := range s.hostCmdRateHits {
			if len(list) == 0 || !list[len(list)-1].After(cutoff) {
				delete(s.hostCmdRateHits, key)
			}
		}
	}
	return true, 0
}

func (s *Server) checkAndMarkPresetCooldown(preset string, now time.Time) (bool, time.Duration) {
	cool := s.hostCmdCoolDur
	if cool <= 0 {
		return true, 0
	}
	s.hostCmdMu.Lock()
	defer s.hostCmdMu.Unlock()

	if last, ok := s.hostCmdCooldown[preset]; ok {
		elapsed := now.Sub(last)
		if elapsed < cool {
			return false, cool - elapsed
		}
	}
	s.hostCmdCooldown[preset] = now
	return true, 0
}

func (s *Server) handleRemoteCommandPreset(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	deviceID := s.resolveClientDeviceID(r)
	if deviceID == "" {
		deviceID = "unknown"
	}
	shortDev := truncateDetail(deviceID, 24)

	var body struct {
		Preset string `json:"preset"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4*1024)).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Invalid JSON body from %s", shortDev))
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"code":  "INVALID_PRESET",
			"error": "Invalid JSON body",
		})
		return
	}

	preset, ok := oscommands.NormalizePreset(body.Preset)
	if !ok {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Invalid preset requested by %s", shortDev))
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"code":  "INVALID_PRESET",
			"error": "Invalid preset. Must be one of: lock, sleep, display_off.",
		})
		return
	}

	rs := s.state.RoomSettings()
	if !rs.AllowRemoteHostCommands {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Preset %q blocked (remote host commands disabled) for %s", preset, shortDev))
		writeJSON(w, http.StatusForbidden, map[string]string{
			"code":  "REMOTE_HOST_COMMANDS_DISABLED",
			"error": "Remote host commands are disabled by the host.",
		})
		return
	}
	if !isRemoteHostCommandPresetAllowed(rs, preset) {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Preset %q blocked (preset disabled) for %s", preset, shortDev))
		writeJSON(w, http.StatusForbidden, map[string]string{
			"code":  "PRESET_DISABLED",
			"error": "This remote host command preset is not enabled by the host.",
		})
		return
	}

	nowFn := s.hostCmdNow
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn()

	clientKey := ip + "|" + deviceID
	if allowed, retryAfter := s.checkRemoteCommandRateLimit(clientKey, now); !allowed {
		retrySec := int(math.Ceil(retryAfter.Seconds()))
		if retrySec < 1 {
			retrySec = 1
		}
		w.Header().Set("Retry-After", strconv.Itoa(retrySec))
		s.sec.LogAudit("remote_host_command_rate_limited", ip, fmt.Sprintf("Rate limit exceeded for preset %q by %s", preset, shortDev))
		writeJSON(w, http.StatusTooManyRequests, map[string]any{
			"code":         "RATE_LIMITED",
			"error":        "Too many remote host command requests. Please wait and try again.",
			"retryAfterMs": retryAfter.Milliseconds(),
		})
		return
	}

	execer := s.activeHostCommandExecutor()
	if _, supported := execer.ResolveCommandSpec(preset); !supported {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Preset %q unsupported on host OS (requested by %s)", preset, shortDev))
		writeJSON(w, http.StatusNotImplemented, map[string]string{
			"code":  "PRESET_UNSUPPORTED",
			"error": "This preset is not supported on this host.",
		})
		return
	}

	if allowed, retryAfter := s.checkAndMarkPresetCooldown(preset, now); !allowed {
		retrySec := int(math.Ceil(retryAfter.Seconds()))
		if retrySec < 1 {
			retrySec = 1
		}
		w.Header().Set("Retry-After", strconv.Itoa(retrySec))
		s.sec.LogAudit("remote_host_command_rate_limited", ip, fmt.Sprintf("Cooldown active for preset %q (%ds remaining) by %s", preset, retrySec, shortDev))
		writeJSON(w, http.StatusTooManyRequests, map[string]any{
			"code":         "PRESET_COOLDOWN",
			"error":        "Please wait before triggering this command again.",
			"retryAfterMs": retryAfter.Milliseconds(),
		})
		return
	}

	if err := execer.ExecutePreset(r.Context(), preset); err != nil {
		if errors.Is(err, oscommands.ErrPresetUnsupported) {
			s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Preset %q unsupported on host OS (requested by %s)", preset, shortDev))
			writeJSON(w, http.StatusNotImplemented, map[string]string{
				"code":  "PRESET_UNSUPPORTED",
				"error": "This preset is not supported on this host.",
			})
			return
		}
		s.sec.LogAudit("remote_host_command_failed", ip, fmt.Sprintf("Failed to execute host preset %q for %s", preset, shortDev))
		writeJSON(w, http.StatusInternalServerError, map[string]string{
			"code":  "EXECUTION_FAILED",
			"error": "Failed to run host command preset.",
		})
		return
	}

	s.sec.LogAudit("remote_host_command_executed", ip, fmt.Sprintf("Executed host preset %q requested by %s", preset, shortDev))
	writeJSON(w, http.StatusOK, map[string]any{
		"success":    true,
		"preset":     preset,
		"executedAt": now.UnixMilli(),
	})
}

func (s *Server) broadcastSanitizedRoomSettings(rs state.RoomSettings) {
	s.hub.BroadcastRoomSettings(rs, state.SanitizeRoomSettingsForPeer(rs))
}

func parseCustomCommandPayload(r *http.Request, partial bool) (map[string]any, string) {
	var raw map[string]json.RawMessage
	if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&raw); err != nil {
		return nil, "Custom command payload must be a valid JSON object."
	}
	if raw == nil {
		return nil, "Custom command payload must be a JSON object."
	}
	out := make(map[string]any)

	if v, ok := raw["name"]; ok || !partial {
		var name string
		if !ok || json.Unmarshal(v, &name) != nil {
			return nil, "Command name must be a non-empty string."
		}
		name = strings.TrimSpace(name)
		if name == "" || len([]rune(name)) > state.MaxCustomCommandNameLen || strings.ContainsRune(name, '\x00') {
			return nil, fmt.Sprintf("Command name must be between 1 and %d characters.", state.MaxCustomCommandNameLen)
		}
		out["name"] = name
	}

	if v, ok := raw["executable"]; ok || !partial {
		var execPath string
		if !ok || json.Unmarshal(v, &execPath) != nil {
			return nil, "Executable path must be a non-empty string."
		}
		execPath = strings.TrimSpace(execPath)
		if execPath == "" || len([]rune(execPath)) > state.MaxCustomCommandExecutableLen || strings.ContainsRune(execPath, '\x00') {
			return nil, fmt.Sprintf("Executable path must be between 1 and %d characters.", state.MaxCustomCommandExecutableLen)
		}
		out["executable"] = execPath
	}

	if v, ok := raw["args"]; ok {
		var args []string
		if err := json.Unmarshal(v, &args); err != nil {
			return nil, "Arguments must be an array of strings."
		}
		if len(args) > state.MaxCustomCommandArgs {
			return nil, fmt.Sprintf("Arguments list cannot exceed %d items.", state.MaxCustomCommandArgs)
		}
		for _, a := range args {
			if len([]rune(a)) > state.MaxCustomCommandArgLen || strings.ContainsRune(a, '\x00') {
				return nil, fmt.Sprintf("Each argument must be at most %d characters without null bytes.", state.MaxCustomCommandArgLen)
			}
		}
		if args == nil {
			args = []string{}
		}
		out["args"] = args
	} else if !partial {
		out["args"] = []string{}
	}

	if v, ok := raw["enabled"]; ok {
		var enabled bool
		if err := json.Unmarshal(v, &enabled); err != nil {
			return nil, "enabled must be a boolean."
		}
		out["enabled"] = enabled
	} else if !partial {
		out["enabled"] = true
	}

	if v, ok := raw["requireConfirm"]; ok {
		var reqConfirm bool
		if err := json.Unmarshal(v, &reqConfirm); err != nil {
			return nil, "requireConfirm must be a boolean."
		}
		out["requireConfirm"] = reqConfirm
	} else if !partial {
		out["requireConfirm"] = true
	}

	if v, ok := raw["timeoutMs"]; ok {
		ms, okInt := parseJSONInt(v)
		if !okInt || ms < state.MinCustomCommandTimeoutMs || ms > state.MaxCustomCommandTimeoutMs {
			return nil, fmt.Sprintf("timeoutMs must be between %d and %d.", state.MinCustomCommandTimeoutMs, state.MaxCustomCommandTimeoutMs)
		}
		out["timeoutMs"] = ms
	} else if !partial {
		out["timeoutMs"] = state.DefaultCustomCommandTimeoutMs
	}

	return out, ""
}

func (s *Server) handleListCustomHostCommands(w http.ResponseWriter, r *http.Request) {
	rs := s.state.RoomSettings()
	if s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusOK, map[string]any{
			"commands": rs.RemoteHostCustomCommands,
		})
		return
	}
	if !rs.AllowRemoteHostCommands {
		writeJSON(w, http.StatusOK, map[string]any{
			"commands": []state.SanitizedCustomHostCommand{},
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"commands": state.SanitizeCustomHostCommandsForPeer(rs.RemoteHostCustomCommands, true),
	})
}

func (s *Server) handleCreateCustomHostCommand(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	deviceID := s.resolveClientDeviceID(r)
	if deviceID == "" {
		deviceID = "unknown"
	}
	shortDev := truncateDetail(deviceID, 24)

	if !s.isVerifiedHostRequest(r) {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Unauthorized custom command create attempt by %s", shortDev))
		writeJSON(w, http.StatusForbidden, map[string]string{
			"code":  "HOST_ONLY",
			"error": "Only the host machine can manage custom commands.",
		})
		return
	}

	cur := s.state.RoomSettings()
	if len(cur.RemoteHostCustomCommands) >= state.MaxCustomHostCommands {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"code":  "MAX_CUSTOM_COMMANDS_REACHED",
			"error": fmt.Sprintf("Maximum of %d custom commands reached.", state.MaxCustomHostCommands),
		})
		return
	}

	fields, errMsg := parseCustomCommandPayload(r, false)
	if errMsg != "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"code":  "INVALID_CUSTOM_COMMAND",
			"error": errMsg,
		})
		return
	}

	nowFn := s.hostCmdNow
	if nowFn == nil {
		nowFn = time.Now
	}

	cmd := state.CustomHostCommand{
		ID:             state.GenerateID("cmd"),
		Name:           fields["name"].(string),
		Executable:     fields["executable"].(string),
		Args:           fields["args"].([]string),
		Enabled:        fields["enabled"].(bool),
		RequireConfirm: fields["requireConfirm"].(bool),
		TimeoutMs:      fields["timeoutMs"].(int),
		CreatedAt:      nowFn().UnixMilli(),
	}

	cur.RemoteHostCustomCommands = append(cur.RemoteHostCustomCommands, cmd)
	updated := s.state.SetRoomSettings(cur)
	s.saveConfigState()
	s.broadcastSanitizedRoomSettings(updated)

	writeJSON(w, http.StatusCreated, map[string]any{
		"success":  true,
		"command":  cmd,
		"commands": updated.RemoteHostCustomCommands,
	})
}

func (s *Server) handleUpdateCustomHostCommand(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	deviceID := s.resolveClientDeviceID(r)
	if deviceID == "" {
		deviceID = "unknown"
	}
	shortDev := truncateDetail(deviceID, 24)

	if !s.isVerifiedHostRequest(r) {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Unauthorized custom command update attempt by %s", shortDev))
		writeJSON(w, http.StatusForbidden, map[string]string{
			"code":  "HOST_ONLY",
			"error": "Only the host machine can manage custom commands.",
		})
		return
	}

	targetID := strings.TrimSpace(r.PathValue("id"))
	cur := s.state.RoomSettings()
	idx := -1
	for i, c := range cur.RemoteHostCustomCommands {
		if c.ID == targetID {
			idx = i
			break
		}
	}
	if idx == -1 {
		writeJSON(w, http.StatusNotFound, map[string]string{
			"code":  "COMMAND_NOT_FOUND",
			"error": "Custom command not found.",
		})
		return
	}

	fields, errMsg := parseCustomCommandPayload(r, true)
	if errMsg != "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"code":  "INVALID_CUSTOM_COMMAND",
			"error": errMsg,
		})
		return
	}

	existing := cur.RemoteHostCustomCommands[idx]
	nextCmd := existing
	if v, ok := fields["name"]; ok {
		nextCmd.Name = v.(string)
	}
	if v, ok := fields["executable"]; ok {
		nextCmd.Executable = v.(string)
	}
	if v, ok := fields["args"]; ok {
		nextCmd.Args = v.([]string)
	}
	if v, ok := fields["enabled"]; ok {
		nextCmd.Enabled = v.(bool)
	}
	if v, ok := fields["requireConfirm"]; ok {
		nextCmd.RequireConfirm = v.(bool)
	}
	if v, ok := fields["timeoutMs"]; ok {
		nextCmd.TimeoutMs = v.(int)
	}

	cur.RemoteHostCustomCommands[idx] = nextCmd
	updated := s.state.SetRoomSettings(cur)
	s.saveConfigState()

	if existing.Enabled && !nextCmd.Enabled {
		s.activeHostCommandExecutor().StopCustom(targetID)
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Host disabled custom command %q (%s)", truncateDetail(nextCmd.Name, 32), targetID))
	}

	s.broadcastSanitizedRoomSettings(updated)

	writeJSON(w, http.StatusOK, map[string]any{
		"success":  true,
		"command":  nextCmd,
		"commands": updated.RemoteHostCustomCommands,
	})
}

func (s *Server) handleDeleteCustomHostCommand(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	deviceID := s.resolveClientDeviceID(r)
	if deviceID == "" {
		deviceID = "unknown"
	}
	shortDev := truncateDetail(deviceID, 24)

	if !s.isVerifiedHostRequest(r) {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Unauthorized custom command delete attempt by %s", shortDev))
		writeJSON(w, http.StatusForbidden, map[string]string{
			"code":  "HOST_ONLY",
			"error": "Only the host machine can manage custom commands.",
		})
		return
	}

	targetID := strings.TrimSpace(r.PathValue("id"))
	cur := s.state.RoomSettings()
	idx := -1
	for i, c := range cur.RemoteHostCustomCommands {
		if c.ID == targetID {
			idx = i
			break
		}
	}
	if idx == -1 {
		writeJSON(w, http.StatusNotFound, map[string]string{
			"code":  "COMMAND_NOT_FOUND",
			"error": "Custom command not found.",
		})
		return
	}

	existing := cur.RemoteHostCustomCommands[idx]
	s.activeHostCommandExecutor().StopCustom(targetID)

	cur.RemoteHostCustomCommands = append(cur.RemoteHostCustomCommands[:idx], cur.RemoteHostCustomCommands[idx+1:]...)
	updated := s.state.SetRoomSettings(cur)
	s.saveConfigState()
	s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Host deleted custom command %q (%s)", truncateDetail(existing.Name, 32), targetID))
	s.broadcastSanitizedRoomSettings(updated)

	writeJSON(w, http.StatusOK, map[string]any{
		"success":  true,
		"id":       targetID,
		"commands": updated.RemoteHostCustomCommands,
	})
}

func (s *Server) handleRunCustomHostCommand(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	deviceID := s.resolveClientDeviceID(r)
	if deviceID == "" {
		deviceID = "unknown"
	}
	shortDev := truncateDetail(deviceID, 24)
	targetID := strings.TrimSpace(r.PathValue("id"))

	rs := s.state.RoomSettings()
	if !rs.AllowRemoteHostCommands {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Custom command %q blocked (remote host commands disabled) for %s", targetID, shortDev))
		writeJSON(w, http.StatusForbidden, map[string]string{
			"code":  "REMOTE_HOST_COMMANDS_DISABLED",
			"error": "Remote host commands are disabled by the host.",
		})
		return
	}

	var cmd *state.CustomHostCommand
	for i := range rs.RemoteHostCustomCommands {
		if rs.RemoteHostCustomCommands[i].ID == targetID {
			cmd = &rs.RemoteHostCustomCommands[i]
			break
		}
	}
	if cmd == nil {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Unknown custom command %q requested by %s", targetID, shortDev))
		writeJSON(w, http.StatusNotFound, map[string]string{
			"code":  "COMMAND_NOT_FOUND",
			"error": "Custom command not found.",
		})
		return
	}
	if !cmd.Enabled {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Custom command %q blocked (disabled) for %s", truncateDetail(cmd.Name, 32), shortDev))
		writeJSON(w, http.StatusForbidden, map[string]string{
			"code":  "COMMAND_DISABLED",
			"error": "This custom command is disabled by the host.",
		})
		return
	}

	nowFn := s.hostCmdNow
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn()

	clientKey := ip + "|" + deviceID
	if allowed, retryAfter := s.checkRemoteCommandRateLimit(clientKey, now); !allowed {
		retrySec := int(math.Ceil(retryAfter.Seconds()))
		if retrySec < 1 {
			retrySec = 1
		}
		w.Header().Set("Retry-After", strconv.Itoa(retrySec))
		s.sec.LogAudit("remote_host_command_rate_limited", ip, fmt.Sprintf("Rate limit exceeded for custom command %q by %s", truncateDetail(cmd.Name, 32), shortDev))
		writeJSON(w, http.StatusTooManyRequests, map[string]any{
			"code":         "RATE_LIMITED",
			"error":        "Too many remote host command requests. Please wait and try again.",
			"retryAfterMs": retryAfter.Milliseconds(),
		})
		return
	}

	cooldownKey := "custom:" + cmd.ID
	if allowed, retryAfter := s.checkAndMarkPresetCooldown(cooldownKey, now); !allowed {
		retrySec := int(math.Ceil(retryAfter.Seconds()))
		if retrySec < 1 {
			retrySec = 1
		}
		w.Header().Set("Retry-After", strconv.Itoa(retrySec))
		s.sec.LogAudit("remote_host_command_rate_limited", ip, fmt.Sprintf("Cooldown active for custom command %q (%ds remaining) by %s", truncateDetail(cmd.Name, 32), retrySec, shortDev))
		writeJSON(w, http.StatusTooManyRequests, map[string]any{
			"code":         "COMMAND_COOLDOWN",
			"error":        "Please wait before triggering this command again.",
			"retryAfterMs": retryAfter.Milliseconds(),
		})
		return
	}

	execer := s.activeHostCommandExecutor()
	if execer.IsCustomRunning(cmd.ID) {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Custom command %q already running (requested by %s)", truncateDetail(cmd.Name, 32), shortDev))
		writeJSON(w, http.StatusConflict, map[string]string{
			"code":  "COMMAND_ALREADY_RUNNING",
			"error": "This custom command is already running.",
		})
		return
	}

	res, err := execer.ExecuteCustom(r.Context(), oscommands.CustomCommandSpec{
		ID:         cmd.ID,
		Name:       cmd.Name,
		Executable: cmd.Executable,
		Args:       cmd.Args,
		Timeout:    time.Duration(cmd.TimeoutMs) * time.Millisecond,
	})
	if err != nil {
		if errors.Is(err, oscommands.ErrCommandAlreadyRunning) {
			writeJSON(w, http.StatusConflict, map[string]string{
				"code":  "COMMAND_ALREADY_RUNNING",
				"error": "This custom command is already running.",
			})
			return
		}
		s.sec.LogAudit("remote_host_command_failed", ip, fmt.Sprintf("Failed to start custom command %q for %s", truncateDetail(cmd.Name, 32), shortDev))
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"code":       "EXECUTION_FAILED",
			"error":      "Failed to execute custom command.",
			"exitCode":   nil,
			"stdout":     "",
			"stderr":     "",
			"timedOut":   false,
			"cancelled":  false,
			"truncated":  false,
			"durationMs": res.DurationMs,
			"executedAt": now.UnixMilli(),
		})
		return
	}

	succeeded := !res.TimedOut && !res.Cancelled && res.ExitCode != nil && *res.ExitCode == 0
	if res.Cancelled {
		s.sec.LogAudit("remote_host_command_cancelled", ip, fmt.Sprintf("Custom command %q cancelled (requested by %s)", truncateDetail(cmd.Name, 32), shortDev))
	} else if res.TimedOut || !succeeded {
		detail := fmt.Sprintf("Custom command %q timed out for %s", truncateDetail(cmd.Name, 32), shortDev)
		if !res.TimedOut && res.ExitCode != nil {
			detail = fmt.Sprintf("Custom command %q exited with code %d for %s", truncateDetail(cmd.Name, 32), *res.ExitCode, shortDev)
		}
		s.sec.LogAudit("remote_host_command_failed", ip, detail)
	} else {
		s.sec.LogAudit("remote_host_command_executed", ip, fmt.Sprintf("Executed custom command %q requested by %s", truncateDetail(cmd.Name, 32), shortDev))
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":    succeeded,
		"id":         cmd.ID,
		"name":       cmd.Name,
		"exitCode":   res.ExitCode,
		"stdout":     res.Stdout,
		"stderr":     res.Stderr,
		"timedOut":   res.TimedOut,
		"cancelled":  res.Cancelled,
		"truncated":  res.Truncated,
		"durationMs": res.DurationMs,
		"executedAt": res.ExecutedAt,
	})
}

func (s *Server) handleStopCustomHostCommand(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	deviceID := s.resolveClientDeviceID(r)
	if deviceID == "" {
		deviceID = "unknown"
	}
	shortDev := truncateDetail(deviceID, 24)
	targetID := strings.TrimSpace(r.PathValue("id"))

	rs := s.state.RoomSettings()
	if !s.isVerifiedHostRequest(r) && !rs.AllowRemoteHostCommands {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Stop blocked for custom command %q (remote host commands disabled) for %s", targetID, shortDev))
		writeJSON(w, http.StatusForbidden, map[string]string{
			"code":  "REMOTE_HOST_COMMANDS_DISABLED",
			"error": "Remote host commands are disabled by the host.",
		})
		return
	}

	if !s.activeHostCommandExecutor().StopCustom(targetID) {
		writeJSON(w, http.StatusNotFound, map[string]string{
			"code":  "COMMAND_NOT_RUNNING",
			"error": "No active execution found for this custom command.",
		})
		return
	}

	s.sec.LogAudit("remote_host_command_cancelled", ip, fmt.Sprintf("Stop requested for custom command %q by %s", targetID, shortDev))
	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"id":      targetID,
		"stopped": true,
	})
}
