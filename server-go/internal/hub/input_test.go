package hub

import (
	"context"
	"errors"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/osinput"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

func TestHubRemoteInputParity(t *testing.T) {
	st := state.New()
	h := New(st, nil)

	var calls []string
	mockCtrl := osinput.New(osinput.Config{
		GOOS: "linux",
		LookPath: func(bin string) (string, error) {
			if bin == "xdotool" {
				return "/usr/bin/xdotool", nil
			}
			return "", errors.New("not found")
		},
		Runner: func(_ context.Context, file string, args ...string) (string, error) {
			calls = append(calls, file+":"+args[len(args)-1])
			return "", nil
		},
	})
	h.SetInputController(mockCtrl)

	c1 := newTestMediaClient("dev_phone_input_1", false)
	h.mu.Lock()
	h.clients[c1] = struct{}{}
	h.mu.Unlock()

	// 1. Disabled by default: state reports enabled=false, commands return PERMISSION_DENIED with disabled_by_host.
	h.handleMessage(c1, []byte(`{"type":"remote_input_state_request"}`))
	stateMsg := readOutboundJSON(t, c1)
	if stateMsg["type"] != "remote_input_state_update" {
		t.Fatalf("expected remote_input_state_update, got %+v", stateMsg)
	}
	payload := stateMsg["payload"].(map[string]any)
	if payload["enabled"] != false {
		t.Fatalf("expected enabled=false by default, got %+v", payload)
	}

	h.handleMessage(c1, []byte(`{"type":"presenter_command","action":"next_slide"}`))
	errMsg := readOutboundJSON(t, c1)
	if errMsg["type"] != "remote_input_error" || errMsg["code"] != "PERMISSION_DENIED" || errMsg["reason"] != "disabled_by_host" {
		t.Fatalf("expected PERMISSION_DENIED/disabled_by_host, got %+v", errMsg)
	}

	h.handleMessage(c1, []byte(`{"type":"remote_key_action","key":"escape"}`))
	errMsg2 := readOutboundJSON(t, c1)
	if errMsg2["type"] != "remote_input_error" || errMsg2["code"] != "PERMISSION_DENIED" || errMsg2["reason"] != "disabled_by_host" {
		t.Fatalf("expected PERMISSION_DENIED/disabled_by_host for key action, got %+v", errMsg2)
	}
	if len(calls) != 0 {
		t.Fatalf("expected zero OS executions while disabled, got %d", len(calls))
	}

	// 2. Enable allowRemoteInput and verify allowlisted execution and INVALID_ARGUMENT rejections.
	rs := st.RoomSettings()
	rs.AllowRemoteInput = true
	st.SetRoomSettings(rs)

	h.handleMessage(c1, []byte(`{"type":"presenter_command","action":"next_slide"}`))
	ack1 := readOutboundJSON(t, c1)
	if ack1["type"] != "remote_input_ack" {
		t.Fatalf("expected remote_input_ack, got %+v", ack1)
	}
	if len(calls) != 1 || calls[0] != "xdotool:Right" {
		t.Fatalf("expected xdotool:Right execution, got %+v", calls)
	}

	h.handleMessage(c1, []byte(`{"type":"remote_key_action","key":"enter"}`))
	ack2 := readOutboundJSON(t, c1)
	if ack2["type"] != "remote_input_ack" {
		t.Fatalf("expected remote_input_ack, got %+v", ack2)
	}
	if len(calls) != 2 || calls[1] != "xdotool:Return" {
		t.Fatalf("expected xdotool:Return execution, got %+v", calls)
	}

	h.handleMessage(c1, []byte(`{"type":"presenter_command","action":"not_allowed"}`))
	inv1 := readOutboundJSON(t, c1)
	if inv1["type"] != "remote_input_error" || inv1["code"] != "INVALID_ARGUMENT" {
		t.Fatalf("expected INVALID_ARGUMENT for bad action, got %+v", inv1)
	}

	h.handleMessage(c1, []byte(`{"type":"remote_key_action","key":"ctrl+alt+del"}`))
	inv2 := readOutboundJSON(t, c1)
	if inv2["type"] != "remote_input_error" || inv2["code"] != "INVALID_ARGUMENT" {
		t.Fatalf("expected INVALID_ARGUMENT for bad key, got %+v", inv2)
	}
	if len(calls) != 2 {
		t.Fatalf("expected invalid commands not to execute OS binary, got %d calls", len(calls))
	}
}

func TestHubRemoteInputRateLimit(t *testing.T) {
	st := state.New()
	rs := st.RoomSettings()
	rs.AllowRemoteInput = true
	st.SetRoomSettings(rs)

	h := New(st, nil)
	execCount := 0
	mockCtrl := osinput.New(osinput.Config{
		GOOS: "linux",
		LookPath: func(bin string) (string, error) {
			if bin == "xdotool" {
				return "/usr/bin/xdotool", nil
			}
			return "", errors.New("not found")
		},
		Runner: func(context.Context, string, ...string) (string, error) {
			execCount++
			return "", nil
		},
	})
	h.SetInputController(mockCtrl)

	c := newTestMediaClient("dev_phone_ratelimit", false)
	h.mu.Lock()
	h.clients[c] = struct{}{}
	h.mu.Unlock()

	for i := 0; i < 20; i++ {
		h.handleMessage(c, []byte(`{"type":"presenter_command","action":"next_slide"}`))
		msg := readOutboundJSON(t, c)
		if msg["type"] != "remote_input_ack" {
			t.Fatalf("command %d: expected remote_input_ack, got %+v", i, msg)
		}
	}
	if execCount != 20 {
		t.Fatalf("expected 20 executions, got %d", execCount)
	}

	// 21st command within 10s must be rate-limited without invoking OS runner.
	h.handleMessage(c, []byte(`{"type":"presenter_command","action":"next_slide"}`))
	errMsg := readOutboundJSON(t, c)
	if errMsg["type"] != "remote_input_error" || errMsg["code"] != "RATE_LIMITED" || errMsg["reason"] != "rate_limited" {
		t.Fatalf("expected RATE_LIMITED error, got %+v", errMsg)
	}
	if execCount != 20 {
		t.Fatalf("expected rate-limited command not to invoke OS runner, got %d", execCount)
	}
}
