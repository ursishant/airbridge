package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os/exec"
	"strings"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/state"
)

const (
	remoteCommandRunRateLimitMax    = 10
	remoteCommandRunRateLimitWindow = time.Minute
)

var forbiddenRemoteCommandQueryKeys = map[string]struct{}{
	"args":      {},
	"arg":       {},
	"command":   {},
	"cmd":       {},
	"env":       {},
	"cwd":       {},
	"shell":     {},
	"timeoutms": {},
	"timeout":   {},
}

func stripRemoteCmdControlRunes(in string) string {
	var b strings.Builder
	b.Grow(len(in))
	for _, r := range in {
		if (r >= 0x00 && r <= 0x1f) || (r >= 0x7f && r <= 0x9f) {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func hasRemoteCmdControlOrNullRunes(in string) bool {
	for _, r := range in {
		if r == 0x00 || (r >= 0x01 && r <= 0x1f) || r == 0x7f {
			return true
		}
	}
	return false
}

func parseCommandAndArgsRaw(rawCmd json.RawMessage, hasArgs bool, rawArgs json.RawMessage) (string, []string, string) {
	trimmedCmd := bytes.TrimSpace(rawCmd)
	if len(trimmedCmd) == 0 || string(trimmedCmd) == "null" {
		return "", nil, "Command must be a non-empty string or argument array"
	}

	var cmd string
	var args []string

	if trimmedCmd[0] == '[' {
		var arr []string
		if err := json.Unmarshal(trimmedCmd, &arr); err != nil || len(arr) == 0 {
			return "", nil, "Command must be a non-empty string or argument array"
		}
		cmd = strings.TrimSpace(arr[0])
		args = append(args, arr[1:]...)
	} else {
		var s string
		if err := json.Unmarshal(trimmedCmd, &s); err != nil {
			return "", nil, "Command must be a non-empty string or argument array"
		}
		cmd = strings.TrimSpace(s)
	}

	if hasArgs && len(bytes.TrimSpace(rawArgs)) > 0 && string(bytes.TrimSpace(rawArgs)) != "null" {
		var extra []string
		if err := json.Unmarshal(rawArgs, &extra); err != nil {
			return "", nil, "args must be an array of strings"
		}
		args = append(args, extra...)
	}

	if cmd == "" || len(cmd) > state.MaxRemoteCommandLength {
		return "", nil, fmt.Sprintf("Command must be between 1 and %d characters", state.MaxRemoteCommandLength)
	}
	if hasRemoteCmdControlOrNullRunes(cmd) {
		return "", nil, "Command contains invalid control characters"
	}
	if len(args) > state.MaxRemoteCommandArgs {
		return "", nil, fmt.Sprintf("Too many command arguments (max %d)", state.MaxRemoteCommandArgs)
	}
	for _, a := range args {
		if len(a) > state.MaxRemoteCommandArgLen {
			return "", nil, fmt.Sprintf("Command argument exceeds maximum length of %d", state.MaxRemoteCommandArgLen)
		}
		if hasRemoteCmdControlOrNullRunes(a) {
			return "", nil, "Command argument contains invalid control characters"
		}
	}
	if args == nil {
		args = []string{}
	}
	return cmd, args, ""
}

func (s *Server) requireVerifiedHostForRemoteCommands(w http.ResponseWriter, r *http.Request) bool {
	if !s.isVerifiedHostRequest(r) {
		s.sec.LogAudit("remote_command_unauthorized", clientIP(r), fmt.Sprintf("Blocked non-host %s %s", r.Method, truncateDetail(r.URL.Path, 100)))
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can manage remote commands",
		})
		return false
	}
	return true
}

func (s *Server) broadcastRemoteCommandsUpdated() {
	enabled := s.state.RoomSettings().AllowRemoteHostCommands
	redacted := []state.RedactedRemoteCommand{}
	if enabled {
		redacted = state.RedactRemoteCommands(s.state.RemoteCommands())
	}
	s.hub.Broadcast(map[string]any{
		"type":     "remote_commands_updated",
		"enabled":  enabled,
		"commands": redacted,
	})
}

func (s *Server) handleOfficeRemoteCommandsList(w http.ResponseWriter, r *http.Request) {
	if !s.requireVerifiedHostForRemoteCommands(w, r) {
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled":  s.state.RoomSettings().AllowRemoteHostCommands,
		"commands": s.state.RemoteCommands(),
	})
}

func (s *Server) handleOfficeRemoteCommandsCreate(w http.ResponseWriter, r *http.Request) {
	if !s.requireVerifiedHostForRemoteCommands(w, r) {
		return
	}

	var raw map[string]json.RawMessage
	if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&raw); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	existing := s.state.RemoteCommands()
	if len(existing) >= state.MaxRemoteCommands {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": fmt.Sprintf("Maximum of %d remote commands reached", state.MaxRemoteCommands),
		})
		return
	}

	var label string
	if v, ok := raw["label"]; ok {
		if err := json.Unmarshal(v, &label); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Label must be a string"})
			return
		}
	}
	label = strings.TrimSpace(stripRemoteCmdControlRunes(label))
	if label == "" || len([]rune(label)) > state.MaxRemoteCommandLabel {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": fmt.Sprintf("Label must be between 1 and %d characters", state.MaxRemoteCommandLabel),
		})
		return
	}

	rawArgs, hasArgs := raw["args"]
	cmd, args, errMsg := parseCommandAndArgsRaw(raw["command"], hasArgs, rawArgs)
	if errMsg != "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": errMsg})
		return
	}

	timeoutMs := state.DefRemoteCommandTimeout
	if v, ok := raw["timeoutMs"]; ok && string(bytes.TrimSpace(v)) != "null" {
		parsed, okInt := parseJSONInt(v)
		if !okInt || parsed < state.MinRemoteCommandTimeout || parsed > state.MaxRemoteCommandTimeout {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": fmt.Sprintf("timeoutMs must be between %d and %d", state.MinRemoteCommandTimeout, state.MaxRemoteCommandTimeout),
			})
			return
		}
		timeoutMs = parsed
	}

	confirmBeforeRun := false
	if v, ok := raw["confirmBeforeRun"]; ok && string(bytes.TrimSpace(v)) != "null" {
		if err := json.Unmarshal(v, &confirmBeforeRun); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "confirmBeforeRun must be a boolean"})
			return
		}
	}

	entry := state.RemoteCommand{
		ID:               state.GenerateID("cmd"),
		Label:            label,
		Command:          cmd,
		Args:             args,
		ConfirmBeforeRun: confirmBeforeRun,
		TimeoutMs:        timeoutMs,
	}

	updated := s.state.SetRemoteCommands(append(existing, entry))
	s.saveConfigState()
	s.sec.LogAudit("remote_command_created", clientIP(r), fmt.Sprintf("Host created remote command id=%s label=%s", entry.ID, truncateDetail(entry.Label, 40)))
	s.broadcastRemoteCommandsUpdated()

	writeJSON(w, http.StatusCreated, map[string]any{
		"success":  true,
		"command":  entry,
		"commands": updated,
	})
}

func (s *Server) handleOfficeRemoteCommandsReorder(w http.ResponseWriter, r *http.Request) {
	if !s.requireVerifiedHostForRemoteCommands(w, r) {
		return
	}

	var body struct {
		Order []string `json:"order"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&body); err != nil || body.Order == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "order must be an array of command IDs"})
		return
	}
	for _, id := range body.Order {
		if strings.TrimSpace(id) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "order must be an array of command IDs"})
			return
		}
	}

	existing := s.state.RemoteCommands()
	byID := make(map[string]state.RemoteCommand, len(existing))
	for _, c := range existing {
		byID[c.ID] = c
	}
	seen := make(map[string]struct{}, len(existing))
	reordered := make([]state.RemoteCommand, 0, len(existing))
	for _, id := range body.Order {
		c, ok := byID[id]
		if !ok {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		reordered = append(reordered, c)
	}
	for _, c := range existing {
		if _, ok := seen[c.ID]; !ok {
			reordered = append(reordered, c)
		}
	}

	updated := s.state.SetRemoteCommands(reordered)
	s.saveConfigState()
	s.sec.LogAudit("remote_command_reordered", clientIP(r), fmt.Sprintf("Host reordered %d remote commands", len(updated)))
	s.broadcastRemoteCommandsUpdated()

	writeJSON(w, http.StatusOK, map[string]any{
		"success":  true,
		"commands": updated,
	})
}

func (s *Server) handleOfficeRemoteCommandsUpdate(w http.ResponseWriter, r *http.Request) {
	if !s.requireVerifiedHostForRemoteCommands(w, r) {
		return
	}

	id := strings.TrimSpace(r.PathValue("id"))
	existing := s.state.RemoteCommands()
	idx := -1
	for i, c := range existing {
		if c.ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Remote command not found"})
		return
	}

	var raw map[string]json.RawMessage
	if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&raw); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	cur := existing[idx]

	if v, ok := raw["label"]; ok {
		var label string
		if err := json.Unmarshal(v, &label); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Label must be a string"})
			return
		}
		clean := strings.TrimSpace(stripRemoteCmdControlRunes(label))
		if clean == "" || len([]rune(clean)) > state.MaxRemoteCommandLabel {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": fmt.Sprintf("Label must be between 1 and %d characters", state.MaxRemoteCommandLabel),
			})
			return
		}
		cur.Label = clean
	}

	rawCmd, hasCmd := raw["command"]
	rawArgs, hasArgs := raw["args"]
	if hasCmd || hasArgs {
		if !hasCmd {
			encoded, _ := json.Marshal(cur.Command)
			rawCmd = encoded
		}
		if !hasArgs && (!hasCmd || len(bytes.TrimSpace(rawCmd)) == 0 || bytes.TrimSpace(rawCmd)[0] != '[') {
			encoded, _ := json.Marshal(cur.Args)
			rawArgs = encoded
			hasArgs = true
		}
		cmd, args, errMsg := parseCommandAndArgsRaw(rawCmd, hasArgs, rawArgs)
		if errMsg != "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": errMsg})
			return
		}
		cur.Command = cmd
		cur.Args = args
	}

	if v, ok := raw["timeoutMs"]; ok {
		parsed, okInt := parseJSONInt(v)
		if !okInt || parsed < state.MinRemoteCommandTimeout || parsed > state.MaxRemoteCommandTimeout {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": fmt.Sprintf("timeoutMs must be between %d and %d", state.MinRemoteCommandTimeout, state.MaxRemoteCommandTimeout),
			})
			return
		}
		cur.TimeoutMs = parsed
	}

	if v, ok := raw["confirmBeforeRun"]; ok {
		var b bool
		if err := json.Unmarshal(v, &b); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "confirmBeforeRun must be a boolean"})
			return
		}
		cur.ConfirmBeforeRun = b
	}

	existing[idx] = cur
	updated := s.state.SetRemoteCommands(existing)
	s.saveConfigState()
	s.sec.LogAudit("remote_command_updated", clientIP(r), fmt.Sprintf("Host updated remote command id=%s label=%s", cur.ID, truncateDetail(cur.Label, 40)))
	s.broadcastRemoteCommandsUpdated()

	writeJSON(w, http.StatusOK, map[string]any{
		"success":  true,
		"command":  cur,
		"commands": updated,
	})
}

func (s *Server) handleOfficeRemoteCommandsDelete(w http.ResponseWriter, r *http.Request) {
	if !s.requireVerifiedHostForRemoteCommands(w, r) {
		return
	}

	id := strings.TrimSpace(r.PathValue("id"))
	existing := s.state.RemoteCommands()
	idx := -1
	for i, c := range existing {
		if c.ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Remote command not found"})
		return
	}

	removed := existing[idx]
	next := append(existing[:idx], existing[idx+1:]...)
	updated := s.state.SetRemoteCommands(next)
	s.saveConfigState()
	s.sec.LogAudit("remote_command_deleted", clientIP(r), fmt.Sprintf("Host deleted remote command id=%s label=%s", removed.ID, truncateDetail(removed.Label, 40)))
	s.broadcastRemoteCommandsUpdated()

	writeJSON(w, http.StatusOK, map[string]any{
		"success":   true,
		"deletedId": removed.ID,
		"commands":  updated,
	})
}

func (s *Server) handlePeerRemoteCommandsList(w http.ResponseWriter, _ *http.Request) {
	enabled := s.state.RoomSettings().AllowRemoteHostCommands
	commands := []state.RedactedRemoteCommand{}
	if enabled {
		commands = state.RedactRemoteCommands(s.state.RemoteCommands())
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled":  enabled,
		"commands": commands,
	})
}

func hasForbiddenPeerRunOverrides(r *http.Request) bool {
	for key := range r.URL.Query() {
		if _, bad := forbiddenRemoteCommandQueryKeys[strings.ToLower(key)]; bad {
			return true
		}
	}
	if r.Body == nil {
		return false
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 16*1024))
	if err != nil {
		return true
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return false
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil {
		return true
	}
	return len(obj) > 0
}

func (s *Server) handlePeerRemoteCommandRun(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	devID := s.resolveClientDeviceID(r)
	rateKey := ip
	if devID != "" {
		rateKey = ip + ":" + devID
	}
	id := strings.TrimSpace(r.PathValue("id"))

	if !s.sec.AllowRate("remote_command_run", rateKey, remoteCommandRunRateLimitMax, remoteCommandRunRateLimitWindow) {
		s.sec.LogAudit("remote_command_rate_limited", ip, fmt.Sprintf("Rate limit exceeded for remote command run (id=%s)", truncateDetail(id, 32)))
		writeJSON(w, http.StatusTooManyRequests, map[string]string{
			"error": "Too many remote command requests. Please wait and try again.",
		})
		return
	}

	if hasForbiddenPeerRunOverrides(r) {
		s.sec.LogAudit("remote_command_rejected", ip, fmt.Sprintf("Rejected caller-supplied arguments or execution overrides (id=%s)", truncateDetail(id, 32)))
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "Caller-supplied command arguments or execution overrides are not allowed",
		})
		return
	}

	if !s.state.RoomSettings().AllowRemoteHostCommands {
		s.sec.LogAudit("remote_command_disabled", ip, fmt.Sprintf("Blocked remote command run while feature is disabled (id=%s)", truncateDetail(id, 32)))
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Remote host commands are disabled by the host",
		})
		return
	}

	entry, ok := s.state.GetRemoteCommand(id)
	if !ok {
		s.sec.LogAudit("remote_command_not_found", ip, fmt.Sprintf("Unknown remote command id=%s", truncateDetail(id, 32)))
		writeJSON(w, http.StatusNotFound, map[string]string{
			"error": "Remote command not found",
		})
		return
	}

	timeout := time.Duration(state.ClampRemoteCommandTimeout(entry.TimeoutMs)) * time.Millisecond
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()

	started := time.Now()
	cmd := exec.CommandContext(ctx, entry.Command, entry.Args...)
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	cmd.WaitDelay = 500 * time.Millisecond

	err := cmd.Run()
	durationMs := time.Since(started).Milliseconds()

	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		s.sec.LogAudit("remote_command_timeout", ip, fmt.Sprintf("Remote command timed out: id=%s label=%s durationMs=%d", entry.ID, truncateDetail(entry.Label, 40), durationMs))
		writeJSON(w, http.StatusGatewayTimeout, map[string]any{
			"success":    false,
			"id":         entry.ID,
			"label":      entry.Label,
			"exitCode":   nil,
			"timedOut":   true,
			"durationMs": durationMs,
			"error":      "Command timed out",
		})
		return
	}

	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			s.sec.LogAudit("remote_command_failed", ip, fmt.Sprintf("Remote command spawn failed: id=%s label=%s", entry.ID, truncateDetail(entry.Label, 40)))
			writeJSON(w, http.StatusInternalServerError, map[string]any{
				"success":    false,
				"id":         entry.ID,
				"label":      entry.Label,
				"exitCode":   nil,
				"timedOut":   false,
				"durationMs": durationMs,
				"error":      "Failed to execute command on host",
			})
			return
		}
	}

	s.sec.LogAudit("remote_command_executed", ip, fmt.Sprintf("Remote command executed: id=%s label=%s exitCode=%d durationMs=%d", entry.ID, truncateDetail(entry.Label, 40), exitCode, durationMs))

	writeJSON(w, http.StatusOK, map[string]any{
		"success":    exitCode == 0,
		"id":         entry.ID,
		"label":      entry.Label,
		"exitCode":   exitCode,
		"timedOut":   false,
		"durationMs": durationMs,
	})
}
