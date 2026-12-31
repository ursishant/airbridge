package httpapi

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

func testShellCommand(exitCode int, sleepSeconds int) (string, []string) {
	if runtime.GOOS == "windows" {
		if sleepSeconds > 0 {
			return "cmd.exe", []string{"/c", "ping", "-n", "10", "127.0.0.1"}
		}
		if exitCode == 0 {
			return "cmd.exe", []string{"/c", "exit", "0"}
		}
		return "cmd.exe", []string{"/c", "exit", "7"}
	}
	if sleepSeconds > 0 {
		return "sh", []string{"-c", "sleep 15"}
	}
	if exitCode == 0 {
		return "sh", []string{"-c", "exit 0"}
	}
	return "sh", []string{"-c", "exit 7"}
}

func TestRemoteCommandsHostAuthorizationAndAudit(t *testing.T) {
	env := newDesktopTestEnv(t)
	cmd, args := testShellCommand(0, 0)
	payload, _ := json.Marshal(map[string]any{
		"label":   "Test Command",
		"command": cmd,
		"args":    args,
	})

	// 1. Missing host token on loopback -> 403
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/office/remote-commands", bytes.NewReader(payload))
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	env.api.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 without host token, got %d (%s)", rec.Code, rec.Body.String())
	}

	// 2. Simulated peer even with valid host token -> 403
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/office/remote-commands?simulatePeer=1", bytes.NewReader(payload))
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-airbridge-host-token", env.hostToken)
	rec = httptest.NewRecorder()
	env.api.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for simulatePeer=1, got %d", rec.Code)
	}

	// 3. Non-loopback client even with valid host token -> 403
	req = httptest.NewRequest(http.MethodPost, "http://192.168.1.10:5050/api/office/remote-commands", bytes.NewReader(payload))
	req.RemoteAddr = "192.168.1.44:54321"
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-airbridge-host-token", env.hostToken)
	rec = httptest.NewRecorder()
	env.api.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback client, got %d", rec.Code)
	}

	// 4. Verify security audit events were recorded
	events := env.sec.AuditLog()
	unauthCount := 0
	for _, ev := range events {
		if ev.Action == "remote_command_unauthorized" {
			unauthCount++
		}
	}
	if unauthCount < 3 {
		t.Fatalf("expected >=3 remote_command_unauthorized audit events, got %d", unauthCount)
	}
}

func TestRemoteCommandsCRUDPersistenceAndPeerRedaction(t *testing.T) {
	env := newDesktopTestEnv(t)
	cmd0, args0 := testShellCommand(0, 0)
	cmd7, args7 := testShellCommand(7, 0)

	doHost := func(method, path string, body any) *httptest.ResponseRecorder {
		var reader *bytes.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			reader = bytes.NewReader(b)
		} else {
			reader = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, "http://127.0.0.1:5050"+path, reader)
		req.RemoteAddr = "127.0.0.1:12345"
		req.Header.Set("x-airbridge-host-token", env.hostToken)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		env.api.Handler().ServeHTTP(rec, req)
		return rec
	}

	// Defaults: disabled + empty
	peerReq := httptest.NewRequest(http.MethodGet, "http://192.168.1.10:5050/api/remote-commands", nil)
	peerReq.RemoteAddr = "192.168.1.50:5555"
	peerRec := httptest.NewRecorder()
	env.api.Handler().ServeHTTP(peerRec, peerReq)
	if peerRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on peer list, got %d", peerRec.Code)
	}
	var initResp struct {
		Enabled  bool                          `json:"enabled"`
		Commands []state.RedactedRemoteCommand `json:"commands"`
	}
	if err := json.Unmarshal(peerRec.Body.Bytes(), &initResp); err != nil {
		t.Fatal(err)
	}
	if initResp.Enabled || len(initResp.Commands) != 0 {
		t.Fatalf("expected disabled empty list initially, got %+v", initResp)
	}

	// Create 2 commands
	rec1 := doHost(http.MethodPost, "/api/office/remote-commands", map[string]any{
		"label":            "Exit Zero",
		"command":          cmd0,
		"args":             args0,
		"confirmBeforeRun": false,
		"timeoutMs":        5000,
	})
	if rec1.Code != http.StatusCreated {
		t.Fatalf("expected 201 creating cmd1, got %d: %s", rec1.Code, rec1.Body.String())
	}
	var created1 struct {
		Command state.RemoteCommand `json:"command"`
	}
	_ = json.Unmarshal(rec1.Body.Bytes(), &created1)
	id1 := created1.Command.ID
	if !strings.HasPrefix(id1, "cmd_") {
		t.Fatalf("expected opaque cmd_ id, got %q", id1)
	}

	rec2 := doHost(http.MethodPost, "/api/office/remote-commands", map[string]any{
		"label":            "Exit Seven",
		"command":          append([]string{cmd7}, args7...),
		"confirmBeforeRun": true,
		"timeoutMs":        8000,
	})
	if rec2.Code != http.StatusCreated {
		t.Fatalf("expected 201 creating cmd2, got %d: %s", rec2.Code, rec2.Body.String())
	}
	var created2 struct {
		Command state.RemoteCommand `json:"command"`
	}
	_ = json.Unmarshal(rec2.Body.Bytes(), &created2)
	id2 := created2.Command.ID

	// While disabled, peer run returns 403
	runDisabledReq := httptest.NewRequest(http.MethodPost, "http://192.168.1.10:5050/api/remote-commands/"+id1+"/run", nil)
	runDisabledReq.RemoteAddr = "192.168.1.50:5555"
	runDisabledRec := httptest.NewRecorder()
	env.api.Handler().ServeHTTP(runDisabledRec, runDisabledReq)
	if runDisabledRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when feature disabled, got %d", runDisabledRec.Code)
	}

	// Enable allowRemoteHostCommands
	enableRec := doHost(http.MethodPost, "/api/office/room-settings", map[string]any{
		"allowRemoteHostCommands": true,
	})
	if enableRec.Code != http.StatusOK {
		t.Fatalf("expected 200 enabling remote commands, got %d", enableRec.Code)
	}

	// Reorder [id2, id1]
	reorderRec := doHost(http.MethodPatch, "/api/office/remote-commands", map[string]any{
		"order": []string{id2, id1},
	})
	if reorderRec.Code != http.StatusOK {
		t.Fatalf("expected 200 reordering, got %d", reorderRec.Code)
	}

	// Edit id1 label
	editRec := doHost(http.MethodPatch, "/api/office/remote-commands/"+id1, map[string]any{
		"label": "Renamed Zero",
	})
	if editRec.Code != http.StatusOK {
		t.Fatalf("expected 200 editing, got %d", editRec.Code)
	}

	// Peer list is redacted (no command or args fields)
	peerReq2 := httptest.NewRequest(http.MethodGet, "http://192.168.1.10:5050/api/remote-commands", nil)
	peerReq2.RemoteAddr = "192.168.1.50:5555"
	peerRec2 := httptest.NewRecorder()
	env.api.Handler().ServeHTTP(peerRec2, peerReq2)
	if peerRec2.Code != http.StatusOK {
		t.Fatalf("expected 200 on enabled peer list, got %d", peerRec2.Code)
	}
	var rawPeer map[string]any
	if err := json.Unmarshal(peerRec2.Body.Bytes(), &rawPeer); err != nil {
		t.Fatal(err)
	}
	cmdsAny, _ := rawPeer["commands"].([]any)
	if len(cmdsAny) != 2 {
		t.Fatalf("expected 2 redacted commands, got %d", len(cmdsAny))
	}
	firstMap := cmdsAny[0].(map[string]any)
	if firstMap["id"] != id2 || firstMap["confirmBeforeRun"] != true {
		t.Fatalf("unexpected first command: %+v", firstMap)
	}
	if _, hasCmd := firstMap["command"]; hasCmd {
		t.Fatalf("peer response leaked raw command field")
	}
	if _, hasArgs := firstMap["args"]; hasArgs {
		t.Fatalf("peer response leaked raw args field")
	}

	// Verify persistence via persist.SaveConfig + persist.Load
	snap := persist.BuildConfigSnapshot(env.st, env.sec, env.api.shares)
	if err := persist.SaveConfig(env.dataDir, snap); err != nil {
		t.Fatalf("SaveConfig failed: %v", err)
	}
	loaded, ok, err := persist.Load(env.dataDir)
	if err != nil || !ok {
		t.Fatalf("persist.Load failed: ok=%v err=%v", ok, err)
	}
	if loaded.RoomSettings == nil || !loaded.RoomSettings.AllowRemoteHostCommands {
		t.Fatalf("expected AllowRemoteHostCommands=true after reload")
	}
	if len(loaded.RemoteCommands) != 2 || loaded.RemoteCommands[0].ID != id2 || loaded.RemoteCommands[1].Label != "Renamed Zero" {
		t.Fatalf("unexpected persisted remote commands: %+v", loaded.RemoteCommands)
	}

	// Delete id2
	delRec := doHost(http.MethodDelete, "/api/office/remote-commands/"+id2, nil)
	if delRec.Code != http.StatusOK {
		t.Fatalf("expected 200 deleting command, got %d", delRec.Code)
	}
	if len(env.st.RemoteCommands()) != 1 {
		t.Fatalf("expected 1 command remaining after delete")
	}
}

func TestRemoteCommandsPeerRunTimeoutInjectionAndRateLimit(t *testing.T) {
	env := newDesktopTestEnv(t)
	rs := env.st.RoomSettings()
	rs.AllowRemoteHostCommands = true
	env.st.SetRoomSettings(rs)

	cmd0, args0 := testShellCommand(0, 0)
	cmdSlow, argsSlow := testShellCommand(0, 15)

	env.st.SetRemoteCommands([]state.RemoteCommand{
		{
			ID:        "cmd_fast0001",
			Label:     "Fast Exit",
			Command:   cmd0,
			Args:      args0,
			TimeoutMs: 5000,
		},
		{
			ID:        "cmd_slow0001",
			Label:     "Slow Sleep",
			Command:   cmdSlow,
			Args:      argsSlow,
			TimeoutMs: 1000,
		},
	})

	// 1. Argument/env/cwd injection rejected with 400
	badBody := []byte(`{"args":["--evil"],"env":{"FOO":"1"},"cwd":"/tmp"}`)
	req := httptest.NewRequest(http.MethodPost, "http://192.168.1.10:5050/api/remote-commands/cmd_fast0001/run", bytes.NewReader(badBody))
	req.RemoteAddr = "192.168.1.77:5555"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	env.api.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for caller-supplied args, got %d (%s)", rec.Code, rec.Body.String())
	}

	// 2. Unknown command ID -> 404
	req = httptest.NewRequest(http.MethodPost, "http://192.168.1.10:5050/api/remote-commands/cmd_missing999/run", nil)
	req.RemoteAddr = "192.168.1.77:5555"
	rec = httptest.NewRecorder()
	env.api.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown id, got %d", rec.Code)
	}

	// 3. Valid run succeeds with exitCode=0
	req = httptest.NewRequest(http.MethodPost, "http://192.168.1.10:5050/api/remote-commands/cmd_fast0001/run", nil)
	req.RemoteAddr = "192.168.1.77:5555"
	rec = httptest.NewRecorder()
	env.api.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on valid run, got %d (%s)", rec.Code, rec.Body.String())
	}
	var runResp struct {
		Success  bool `json:"success"`
		ExitCode int  `json:"exitCode"`
		TimedOut bool `json:"timedOut"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &runResp)
	if !runResp.Success || runResp.ExitCode != 0 || runResp.TimedOut {
		t.Fatalf("unexpected run response: %+v", runResp)
	}

	// 4. Long-running command times out cleanly with 504
	started := time.Now()
	req = httptest.NewRequest(http.MethodPost, "http://192.168.1.10:5050/api/remote-commands/cmd_slow0001/run", nil)
	req.RemoteAddr = "192.168.1.77:5555"
	rec = httptest.NewRecorder()
	env.api.Handler().ServeHTTP(rec, req)
	elapsed := time.Since(started)
	if rec.Code != http.StatusGatewayTimeout {
		t.Fatalf("expected 504 on timeout, got %d (%s)", rec.Code, rec.Body.String())
	}
	if elapsed > 5*time.Second {
		t.Fatalf("expected bounded timeout <5s, took %v", elapsed)
	}

	// 5. Rate limit after 10 runs from same IP -> 429
	got429 := false
	for i := 0; i < 12; i++ {
		req = httptest.NewRequest(http.MethodPost, "http://192.168.1.10:5050/api/remote-commands/cmd_missing_rl/run", nil)
		req.RemoteAddr = "192.168.1.77:5555"
		rec = httptest.NewRecorder()
		env.api.Handler().ServeHTTP(rec, req)
		if rec.Code == http.StatusTooManyRequests {
			got429 = true
			break
		}
	}
	if !got429 {
		t.Fatalf("expected 429 rate limit response after exceeding burst")
	}

	// Verify audit trail has all expected event types
	seen := map[string]bool{}
	for _, ev := range env.sec.AuditLog() {
		seen[ev.Action] = true
	}
	for _, want := range []string{
		"remote_command_rejected",
		"remote_command_not_found",
		"remote_command_executed",
		"remote_command_timeout",
		"remote_command_rate_limited",
	} {
		if !seen[want] {
			t.Fatalf("expected audit event %q in %+v", want, seen)
		}
	}
}
