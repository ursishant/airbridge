package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"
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
	s.mux.HandleFunc("POST /api/remote-commands/custom/reload", s.handleRemoteCommandCustomReload)
	s.mux.HandleFunc("POST /api/remote-commands/custom/{id}/run", s.handleRemoteCommandCustomRun)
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

func (s *Server) customRemoteHostCommands() []oscommands.CustomCommandMeta {
	cmds := s.activeHostCommandExecutor().CustomCommands()
	if cmds == nil {
		return []oscommands.CustomCommandMeta{}
	}
	return cmds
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

func (s *Server) handleRemoteCommandCustomReload(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	deviceID := s.resolveClientDeviceID(r)
	if deviceID == "" {
		deviceID = "unknown"
	}
	shortDev := truncateDetail(deviceID, 24)

	if !s.isHostAuthorized(r) {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Custom command reload blocked (host-only) for %s", shortDev))
		writeJSON(w, http.StatusForbidden, map[string]string{
			"code":  "HOST_ONLY",
			"error": "Only the host can reload custom commands.",
		})
		return
	}

	nowFn := s.hostCmdNow
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn()

	commands := s.activeHostCommandExecutor().ReloadCustomCommands()
	if commands == nil {
		commands = []oscommands.CustomCommandMeta{}
	}

	s.sec.LogAudit("remote_host_command_executed", ip, fmt.Sprintf("Reloaded custom host commands config (%d loaded) by host", len(commands)))
	if s.hub != nil {
		s.hub.Broadcast(map[string]any{
			"type":     "custom_host_commands_updated",
			"commands": commands,
		})
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":    true,
		"commands":   commands,
		"reloadedAt": now.UnixMilli(),
	})
}

func (s *Server) handleRemoteCommandCustomRun(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	deviceID := s.resolveClientDeviceID(r)
	if deviceID == "" {
		deviceID = "unknown"
	}
	shortDev := truncateDetail(deviceID, 24)

	commandID, ok := oscommands.NormalizeCustomCommandID(r.PathValue("id"))
	if !ok {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Invalid custom command id requested by %s", shortDev))
		writeJSON(w, http.StatusNotFound, map[string]string{
			"code":  "CUSTOM_COMMAND_NOT_FOUND",
			"error": "Custom host command not found.",
		})
		return
	}

	rs := s.state.RoomSettings()
	if !rs.AllowRemoteHostCommands {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Custom command %q blocked (remote host commands disabled) for %s", commandID, shortDev))
		writeJSON(w, http.StatusForbidden, map[string]string{
			"code":  "REMOTE_HOST_COMMANDS_DISABLED",
			"error": "Remote host commands are disabled by the host.",
		})
		return
	}

	execer := s.activeHostCommandExecutor()
	if !execer.HasCustomCommand(commandID) {
		s.sec.LogAudit("remote_host_command_rejected", ip, fmt.Sprintf("Unknown custom command %q requested by %s", commandID, shortDev))
		writeJSON(w, http.StatusNotFound, map[string]string{
			"code":  "CUSTOM_COMMAND_NOT_FOUND",
			"error": "Custom host command not found.",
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
		s.sec.LogAudit("remote_host_command_rate_limited", ip, fmt.Sprintf("Rate limit exceeded for custom command %q by %s", commandID, shortDev))
		writeJSON(w, http.StatusTooManyRequests, map[string]any{
			"code":         "RATE_LIMITED",
			"error":        "Too many remote host command requests. Please wait and try again.",
			"retryAfterMs": retryAfter.Milliseconds(),
		})
		return
	}

	cooldownKey := "custom:" + commandID
	if allowed, retryAfter := s.checkAndMarkPresetCooldown(cooldownKey, now); !allowed {
		retrySec := int(math.Ceil(retryAfter.Seconds()))
		if retrySec < 1 {
			retrySec = 1
		}
		w.Header().Set("Retry-After", strconv.Itoa(retrySec))
		s.sec.LogAudit("remote_host_command_rate_limited", ip, fmt.Sprintf("Cooldown active for custom command %q (%ds remaining) by %s", commandID, retrySec, shortDev))
		writeJSON(w, http.StatusTooManyRequests, map[string]any{
			"code":         "COMMAND_COOLDOWN",
			"error":        "Please wait before triggering this command again.",
			"retryAfterMs": retryAfter.Milliseconds(),
		})
		return
	}

	result, err := execer.ExecuteCustomCommand(r.Context(), commandID)
	if err != nil {
		isTimeout := errors.Is(err, oscommands.ErrCommandTimeout)
		status := http.StatusInternalServerError
		code := "EXECUTION_FAILED"
		errMsg := "Failed to run custom host command."
		detail := fmt.Sprintf("Failed to execute custom command %q for %s", commandID, shortDev)
		if isTimeout {
			status = http.StatusGatewayTimeout
			code = "COMMAND_TIMEOUT"
			errMsg = "Custom host command timed out."
			detail = fmt.Sprintf("Custom command %q timed out for %s", commandID, shortDev)
		}
		s.sec.LogAudit("remote_host_command_failed", ip, detail)
		writeJSON(w, status, map[string]any{
			"success":    false,
			"commandId":  commandID,
			"exitCode":   -1,
			"executedAt": now.UnixMilli(),
			"code":       code,
			"error":      errMsg,
		})
		return
	}

	if result.Success {
		s.sec.LogAudit("remote_host_command_executed", ip, fmt.Sprintf("Executed custom command %q (exit code 0) requested by %s", commandID, shortDev))
	} else {
		s.sec.LogAudit("remote_host_command_failed", ip, fmt.Sprintf("Custom command %q exited with code %d for %s", commandID, result.ExitCode, shortDev))
	}

	executedAt := result.ExecutedAt
	if executedAt == 0 {
		executedAt = now.UnixMilli()
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":    result.Success,
		"commandId":  result.CommandID,
		"exitCode":   result.ExitCode,
		"executedAt": executedAt,
	})
}
