package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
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

func TestCustomHostCommandsEndToEnd(t *testing.T) {
	env := newDesktopTestEnv(t)
	srv := env.srv
	apiSrv := env.api

	tmpDir := t.TempDir()
	cfgPath := filepath.Join(tmpDir, oscommands.CustomCommandsFilename)
	rawCfg := `{"commands":[
		{"id":"ok_cmd","name":"Start Dev Server","executable":"/usr/bin/ok","args":["--port","3000"],"confirm":true,"timeoutMs":8000},
		{"id":"fail_cmd","name":"Failing Task","executable":"/usr/bin/fail","args":[],"confirm":false}
	]}`
	if err := os.WriteFile(cfgPath, []byte(rawCfg), 0o600); err != nil {
		t.Fatal(err)
	}

	var ranFiles []string
	var ranArgs [][]string
	now := time.Unix(1_700_000_000, 0)
	apiSrv.hostCmdNow = func() time.Time { return now }
	apiSrv.hostCmdCoolDur = 5 * time.Second
	apiSrv.hostCmdRateWin = 60 * time.Second
	apiSrv.hostCmdRateMax = 4
	apiSrv.hostCmdExec = &oscommands.Executor{
		GOOS:               "linux",
		CustomCommandsPath: cfgPath,
		CustomRunner: func(_ context.Context, file string, args ...string) (int, error) {
			ranFiles = append(ranFiles, file)
			ranArgs = append(ranArgs, args)
			if file == "/usr/bin/fail" {
				return 3, nil
			}
			return 0, nil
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

	// 1. Unauthenticated reload fails with 403 HOST_ONLY
	res, payload := postJSON("/api/remote-commands/custom/reload", map[string]any{}, nil)
	if res.StatusCode != http.StatusForbidden || payload["code"] != "HOST_ONLY" {
		t.Fatalf("expected 403 HOST_ONLY for unauth reload, got %d (%v)", res.StatusCode, payload)
	}

	// 2. Host reload succeeds and exposes only id, name, confirm
	res, payload = postJSON("/api/remote-commands/custom/reload", map[string]any{}, map[string]string{
		"x-airbridge-host-token": apiSrv.sec.HostSecret(),
	})
	if res.StatusCode != http.StatusOK || payload["success"] != true {
		t.Fatalf("expected 200 reload success, got %d (%v)", res.StatusCode, payload)
	}
	cmds, ok := payload["commands"].([]any)
	if !ok || len(cmds) != 2 {
		t.Fatalf("expected 2 reloaded commands, got %#v", payload["commands"])
	}
	firstCmd, _ := cmds[0].(map[string]any)
	if _, hasExec := firstCmd["executable"]; hasExec {
		t.Fatalf("reload response must not expose executable: %#v", firstCmd)
	}
	if _, hasArgs := firstCmd["args"]; hasArgs {
		t.Fatalf("reload response must not expose args: %#v", firstCmd)
	}

	// 3. GET /api/info includes customHostCommands without executable/args
	infoRes, err := http.Get(srv.URL + "/api/info")
	if err != nil {
		t.Fatal(err)
	}
	defer infoRes.Body.Close()
	var infoPayload map[string]any
	if err := json.NewDecoder(infoRes.Body).Decode(&infoPayload); err != nil {
		t.Fatal(err)
	}
	infoCmds, ok := infoPayload["customHostCommands"].([]any)
	if !ok || len(infoCmds) != 2 {
		t.Fatalf("expected 2 customHostCommands in /api/info, got %#v", infoPayload["customHostCommands"])
	}

	// 4. Running custom command while allowRemoteHostCommands is false returns 403
	res, payload = postJSON("/api/remote-commands/custom/ok_cmd/run", map[string]any{}, nil)
	if res.StatusCode != http.StatusForbidden || payload["code"] != "REMOTE_HOST_COMMANDS_DISABLED" {
		t.Fatalf("expected 403 REMOTE_HOST_COMMANDS_DISABLED, got %d (%v)", res.StatusCode, payload)
	}

	// Enable allowRemoteHostCommands via host room-settings
	res, _ = postJSON("/api/office/room-settings", map[string]any{
		"allowRemoteHostCommands": true,
	}, map[string]string{
		"x-airbridge-host-token": apiSrv.sec.HostSecret(),
	})
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 enabling remote host commands, got %d", res.StatusCode)
	}

	// 5. Unknown custom command returns 404
	res, payload = postJSON("/api/remote-commands/custom/missing/run", map[string]any{}, nil)
	if res.StatusCode != http.StatusNotFound || payload["code"] != "CUSTOM_COMMAND_NOT_FOUND" {
		t.Fatalf("expected 404 CUSTOM_COMMAND_NOT_FOUND, got %d (%v)", res.StatusCode, payload)
	}

	// 6. Valid custom command runs cleanly and returns exitCode 0
	res, payload = postJSON("/api/remote-commands/custom/ok_cmd/run", map[string]any{}, nil)
	if res.StatusCode != http.StatusOK || payload["success"] != true || payload["exitCode"] != float64(0) {
		t.Fatalf("expected 200 success exitCode=0, got %d (%v)", res.StatusCode, payload)
	}
	if len(ranFiles) != 1 || ranFiles[0] != "/usr/bin/ok" || len(ranArgs[0]) != 2 {
		t.Fatalf("unexpected execution args: files=%v args=%v", ranFiles, ranArgs)
	}

	// 7. Immediate repeat hits cooldown (429 COMMAND_COOLDOWN)
	now = now.Add(1 * time.Second)
	res, payload = postJSON("/api/remote-commands/custom/ok_cmd/run", map[string]any{}, nil)
	if res.StatusCode != http.StatusTooManyRequests || payload["code"] != "COMMAND_COOLDOWN" {
		t.Fatalf("expected 429 COMMAND_COOLDOWN, got %d (%v)", res.StatusCode, payload)
	}

	// 8. Non-zero exit code returns success=false and numeric exitCode=3
	res, payload = postJSON("/api/remote-commands/custom/fail_cmd/run", map[string]any{}, nil)
	if res.StatusCode != http.StatusOK || payload["success"] != false || payload["exitCode"] != float64(3) {
		t.Fatalf("expected 200 success=false exitCode=3, got %d (%v)", res.StatusCode, payload)
	}

	// 9. Audit log contains executed, failed, rejected, rate_limited
	events := apiSrv.sec.AuditLog()
	var sawExec, sawFail, sawRej, sawLimit bool
	for _, ev := range events {
		switch ev.Action {
		case "remote_host_command_executed":
			sawExec = true
		case "remote_host_command_failed":
			sawFail = true
		case "remote_host_command_rejected":
			sawRej = true
		case "remote_host_command_rate_limited":
			sawLimit = true
		}
	}
	if !sawExec || !sawFail || !sawRej || !sawLimit {
		t.Fatalf("expected audit events exec=%v fail=%v rej=%v limit=%v", sawExec, sawFail, sawRej, sawLimit)
	}
}
