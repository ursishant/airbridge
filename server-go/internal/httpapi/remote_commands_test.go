package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/oscommands"
)

func TestRemoteHostCommandPresetsEndToEnd(t *testing.T) {
	env := newDesktopTestEnv(t)
	srv := env.srv
	apiSrv := env.api

	var executed []string
	now := time.Unix(1_700_000_000, 0)
	apiSrv.hostCmdNow = func() time.Time { return now }
	apiSrv.hostCmdCoolDur = 5 * time.Second
	apiSrv.hostCmdRateWin = 60 * time.Second
	apiSrv.hostCmdRateMax = 3
	apiSrv.hostCmdExec = &oscommands.Executor{
		GOOS: "linux",
		LookPath: func(file string) (string, error) {
			if file == "loginctl" || file == "systemctl" {
				return "/usr/bin/" + file, nil
			}
			return "", errors.New("missing")
		},
		Runner: func(_ context.Context, file string, args ...string) error {
			executed = append(executed, file)
			return nil
		},
	}

	postJSON := func(path string, body any, headers map[string]string) (*http.Response, map[string]any) {
		t.Helper()
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequest(http.MethodPost, srv.URL+path, bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(res.Body).Decode(&out)
		return res, out
	}

	// 1. Unverified request to update allowRemoteHostCommands fails with 403
	res, _ := postJSON("/api/office/room-settings", map[string]any{
		"allowRemoteHostCommands": true,
	}, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unverified room-settings update, got %d", res.StatusCode)
	}

	// 2. Preset request while allowRemoteHostCommands is false fails with 403
	res, payload := postJSON("/api/remote-commands/preset", map[string]any{
		"preset": "lock",
	}, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when remote host commands disabled, got %d (%v)", res.StatusCode, payload)
	}
	if payload["code"] != "REMOTE_HOST_COMMANDS_DISABLED" {
		t.Fatalf("expected REMOTE_HOST_COMMANDS_DISABLED, got %v", payload["code"])
	}

	// 3. Verified host enables remote host commands + lock & displayOff (sleep stays false)
	res, payload = postJSON("/api/office/room-settings", map[string]any{
		"allowRemoteHostCommands": true,
		"remoteHostCommandPresets": map[string]any{
			"lock":       true,
			"displayOff": true,
		},
	}, map[string]string{
		"x-airbridge-host-token": apiSrv.sec.HostSecret(),
	})
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for verified host room-settings update, got %d (%v)", res.StatusCode, payload)
	}
	rs := apiSrv.state.RoomSettings()
	if !rs.AllowRemoteHostCommands || !rs.RemoteHostCommandPresets.Lock || rs.RemoteHostCommandPresets.Sleep || !rs.RemoteHostCommandPresets.DisplayOff {
		t.Fatalf("unexpected roomSettings after update: %+v", rs)
	}

	// 4. Disabled preset (sleep) returns 403
	res, payload = postJSON("/api/remote-commands/preset", map[string]any{"preset": "sleep"}, nil)
	if res.StatusCode != http.StatusForbidden || payload["code"] != "PRESET_DISABLED" {
		t.Fatalf("expected 403 PRESET_DISABLED, got %d (%v)", res.StatusCode, payload)
	}

	// 5. Invalid preset returns 400
	res, payload = postJSON("/api/remote-commands/preset", map[string]any{"preset": "shutdown"}, nil)
	if res.StatusCode != http.StatusBadRequest || payload["code"] != "INVALID_PRESET" {
		t.Fatalf("expected 400 INVALID_PRESET, got %d (%v)", res.StatusCode, payload)
	}

	// 6. Enabled & supported preset (lock) returns 200 and dispatches executor
	res, payload = postJSON("/api/remote-commands/preset", map[string]any{"preset": "lock"}, nil)
	if res.StatusCode != http.StatusOK || payload["success"] != true {
		t.Fatalf("expected 200 success for lock preset, got %d (%v)", res.StatusCode, payload)
	}
	if len(executed) != 1 || executed[0] != "/usr/bin/loginctl" {
		t.Fatalf("expected /usr/bin/loginctl execution, got %#v", executed)
	}

	// 7. Immediate repeat within cooldown returns 429 PRESET_COOLDOWN
	now = now.Add(1 * time.Second)
	res, payload = postJSON("/api/remote-commands/preset", map[string]any{"preset": "lock"}, nil)
	if res.StatusCode != http.StatusTooManyRequests || payload["code"] != "PRESET_COOLDOWN" {
		t.Fatalf("expected 429 PRESET_COOLDOWN, got %d (%v)", res.StatusCode, payload)
	}
	if res.Header.Get("Retry-After") == "" {
		t.Fatal("expected Retry-After header on cooldown response")
	}

	// 8. Enabled but unsupported OS preset (display_off) returns 501
	now = now.Add(6 * time.Second)
	res, payload = postJSON("/api/remote-commands/preset", map[string]any{"preset": "display_off"}, nil)
	if res.StatusCode != http.StatusNotImplemented || payload["code"] != "PRESET_UNSUPPORTED" {
		t.Fatalf("expected 501 PRESET_UNSUPPORTED, got %d (%v)", res.StatusCode, payload)
	}

	// 9. 4th request within rate window returns 429 RATE_LIMITED
	now = now.Add(6 * time.Second)
	res, payload = postJSON("/api/remote-commands/preset", map[string]any{"preset": "lock"}, nil)
	if res.StatusCode != http.StatusTooManyRequests || payload["code"] != "RATE_LIMITED" {
		t.Fatalf("expected 429 RATE_LIMITED, got %d (%v)", res.StatusCode, payload)
	}

	// 10. Verify security audit log entries were recorded
	events := apiSrv.sec.AuditLog()
	var sawExecuted, sawRejected, sawRateLimited bool
	for _, ev := range events {
		switch ev.Action {
		case "remote_host_command_executed":
			sawExecuted = true
		case "remote_host_command_rejected":
			sawRejected = true
		case "remote_host_command_rate_limited":
			sawRateLimited = true
		}
	}
	if !sawExecuted || !sawRejected || !sawRateLimited {
		t.Fatalf("expected executed=%v rejected=%v rateLimited=%v in audit log", sawExecuted, sawRejected, sawRateLimited)
	}
}

func TestRemoteHostCustomCommandsEndToEnd(t *testing.T) {
	env := newDesktopTestEnv(t)
	srv := env.srv
	apiSrv := env.api

	now := time.Unix(1_700_000_000, 0)
	apiSrv.hostCmdNow = func() time.Time { return now }
	apiSrv.hostCmdCoolDur = 5 * time.Second
	apiSrv.hostCmdRateWin = 60 * time.Second
	apiSrv.hostCmdRateMax = 20
	apiSrv.hostCmdExec = oscommands.New()

	doJSON := func(method, path string, body any, headers map[string]string) (*http.Response, map[string]any) {
		t.Helper()
		var reader *bytes.Reader
		if body != nil {
			raw, err := json.Marshal(body)
			if err != nil {
				t.Fatal(err)
			}
			reader = bytes.NewReader(raw)
		} else {
			reader = bytes.NewReader(nil)
		}
		req, err := http.NewRequest(method, srv.URL+path, reader)
		if err != nil {
			t.Fatal(err)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(res.Body).Decode(&out)
		return res, out
	}

	hostHeaders := map[string]string{
		"x-airbridge-host-token": apiSrv.sec.HostSecret(),
	}

	// Enable remote host commands first
	res, _ := doJSON(http.MethodPost, "/api/office/room-settings", map[string]any{
		"allowRemoteHostCommands": true,
	}, hostHeaders)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("failed to enable remoteHostCommands: %d", res.StatusCode)
	}

	// 1. Non-host POST /custom rejected with 403 HOST_ONLY
	res, payload := doJSON(http.MethodPost, "/api/remote-commands/custom", map[string]any{
		"name":       "Sneaky",
		"executable": "/bin/echo",
		"args":       []string{"hi"},
	}, nil)
	if res.StatusCode != http.StatusForbidden || payload["code"] != "HOST_ONLY" {
		t.Fatalf("expected 403 HOST_ONLY, got %d (%v)", res.StatusCode, payload)
	}

	// 2. Host creates a shell-free argv command (metacharacters passed literally)
	res, payload = doJSON(http.MethodPost, "/api/remote-commands/custom", map[string]any{
		"name":           "Echo Literal",
		"executable":     "/bin/echo",
		"args":           []string{"-n", "hello; echo INJECTED"},
		"enabled":        true,
		"requireConfirm": true,
		"timeoutMs":      10000,
	}, hostHeaders)
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for create, got %d (%v)", res.StatusCode, payload)
	}
	cmdObj := payload["command"].(map[string]any)
	cmdID := cmdObj["id"].(string)

	// 3. Peer GET /custom returns sanitized enabled commands without executable/args
	res, payload = doJSON(http.MethodGet, "/api/remote-commands/custom", nil, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for peer GET /custom, got %d", res.StatusCode)
	}
	peerCmds := payload["commands"].([]any)
	if len(peerCmds) != 1 {
		t.Fatalf("expected 1 sanitized peer command, got %d", len(peerCmds))
	}
	peerCmd := peerCmds[0].(map[string]any)
	if _, hasExec := peerCmd["executable"]; hasExec {
		t.Fatalf("peer command leaked executable: %v", peerCmd)
	}
	if _, hasArgs := peerCmd["args"]; hasArgs {
		t.Fatalf("peer command leaked args: %v", peerCmd)
	}

	// 4. Run custom command: verifies literal argv, exitCode 0, stdout
	res, payload = doJSON(http.MethodPost, "/api/remote-commands/custom/"+cmdID+"/run", nil, nil)
	if res.StatusCode != http.StatusOK || payload["success"] != true {
		t.Fatalf("expected 200 success for run, got %d (%v)", res.StatusCode, payload)
	}
	if payload["stdout"] != "hello; echo INJECTED" {
		t.Fatalf("expected literal argv output, got %q", payload["stdout"])
	}
	if payload["exitCode"] != float64(0) {
		t.Fatalf("expected exitCode 0, got %v", payload["exitCode"])
	}

	// 5. Immediate repeat hits per-command cooldown
	now = now.Add(1 * time.Second)
	res, payload = doJSON(http.MethodPost, "/api/remote-commands/custom/"+cmdID+"/run", nil, nil)
	if res.StatusCode != http.StatusTooManyRequests || payload["code"] != "COMMAND_COOLDOWN" {
		t.Fatalf("expected 429 COMMAND_COOLDOWN, got %d (%v)", res.StatusCode, payload)
	}

	// 6. Output > 64 KiB is capped and sets truncated: true
	now = now.Add(6 * time.Second)
	res, payload = doJSON(http.MethodPost, "/api/remote-commands/custom", map[string]any{
		"name":           "Big Output",
		"executable":     "/usr/bin/head",
		"args":           []string{"-c", "70000", "/dev/zero"},
		"enabled":        true,
		"requireConfirm": false,
		"timeoutMs":      10000,
	}, hostHeaders)
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("failed to create big output command: %d (%v)", res.StatusCode, payload)
	}
	bigID := payload["command"].(map[string]any)["id"].(string)
	res, payload = doJSON(http.MethodPost, "/api/remote-commands/custom/"+bigID+"/run", nil, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for big output run, got %d (%v)", res.StatusCode, payload)
	}
	if payload["truncated"] != true {
		t.Fatalf("expected truncated=true, got %v", payload["truncated"])
	}
	if len(payload["stdout"].(string)) != 64*1024 {
		t.Fatalf("expected 65536 bytes stdout, got %d", len(payload["stdout"].(string)))
	}

	// 7. Timeout handling
	res, payload = doJSON(http.MethodPost, "/api/remote-commands/custom", map[string]any{
		"name":           "Slow Command",
		"executable":     "/bin/sleep",
		"args":           []string{"10"},
		"enabled":        true,
		"requireConfirm": false,
		"timeoutMs":      1000,
	}, hostHeaders)
	timeoutID := payload["command"].(map[string]any)["id"].(string)
	res, payload = doJSON(http.MethodPost, "/api/remote-commands/custom/"+timeoutID+"/run", nil, nil)
	if res.StatusCode != http.StatusOK || payload["timedOut"] != true || payload["success"] != false {
		t.Fatalf("expected timedOut=true, got %d (%v)", res.StatusCode, payload)
	}

	// 8. Process cancellation via POST /custom/{id}/stop
	res, payload = doJSON(http.MethodPost, "/api/remote-commands/custom", map[string]any{
		"name":           "Cancel Me",
		"executable":     "/bin/sleep",
		"args":           []string{"15"},
		"enabled":        true,
		"requireConfirm": false,
		"timeoutMs":      15000,
	}, hostHeaders)
	cancelID := payload["command"].(map[string]any)["id"].(string)

	runDone := make(chan map[string]any, 1)
	go func() {
		_, runPayload := doJSON(http.MethodPost, "/api/remote-commands/custom/"+cancelID+"/run", nil, nil)
		runDone <- runPayload
	}()
	time.Sleep(120 * time.Millisecond)
	res, payload = doJSON(http.MethodPost, "/api/remote-commands/custom/"+cancelID+"/stop", nil, nil)
	if res.StatusCode != http.StatusOK || payload["stopped"] != true {
		t.Fatalf("expected 200 stopped=true, got %d (%v)", res.StatusCode, payload)
	}
	cancelledPayload := <-runDone
	if cancelledPayload["cancelled"] != true || cancelledPayload["success"] != false {
		t.Fatalf("expected cancelled=true, got %v", cancelledPayload)
	}

	// 9. Host disables command -> peer execution immediately blocked (403)
	res, _ = doJSON(http.MethodPut, "/api/remote-commands/custom/"+cmdID, map[string]any{
		"enabled": false,
	}, hostHeaders)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for disable, got %d", res.StatusCode)
	}
	now = now.Add(6 * time.Second)
	res, payload = doJSON(http.MethodPost, "/api/remote-commands/custom/"+cmdID+"/run", nil, nil)
	if res.StatusCode != http.StatusForbidden || payload["code"] != "COMMAND_DISABLED" {
		t.Fatalf("expected 403 COMMAND_DISABLED, got %d (%v)", res.StatusCode, payload)
	}

	// 10. Non-host PUT / DELETE rejected with 403
	res, _ = doJSON(http.MethodPut, "/api/remote-commands/custom/"+cmdID, map[string]any{"enabled": true}, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unverified PUT, got %d", res.StatusCode)
	}
	res, _ = doJSON(http.MethodDelete, "/api/remote-commands/custom/"+cmdID, nil, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unverified DELETE, got %d", res.StatusCode)
	}

	// 11. Host deletes command -> 404 on subsequent run
	res, _ = doJSON(http.MethodDelete, "/api/remote-commands/custom/"+cmdID, nil, hostHeaders)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for host DELETE, got %d", res.StatusCode)
	}
	res, _ = doJSON(http.MethodPost, "/api/remote-commands/custom/"+cmdID+"/run", nil, nil)
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after delete, got %d", res.StatusCode)
	}

	// 12. Verify audit log events
	events := apiSrv.sec.AuditLog()
	var sawExecuted, sawCancelled, sawRejected, sawRateLimited, sawFailed bool
	for _, ev := range events {
		switch ev.Action {
		case "remote_host_command_executed":
			sawExecuted = true
		case "remote_host_command_cancelled":
			sawCancelled = true
		case "remote_host_command_rejected":
			sawRejected = true
		case "remote_host_command_rate_limited":
			sawRateLimited = true
		case "remote_host_command_failed":
			sawFailed = true
		}
	}
	if !sawExecuted || !sawCancelled || !sawRejected || !sawRateLimited || !sawFailed {
		t.Fatalf("expected all audit events: executed=%v cancelled=%v rejected=%v rateLimited=%v failed=%v",
			sawExecuted, sawCancelled, sawRejected, sawRateLimited, sawFailed)
	}
}
