package hub

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/osmedia"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

func newTestMediaClient(id string, isHost bool) *client {
	return &client{
		isHost: isHost,
		info: state.DeviceInfo{
			ID:   id,
			Name: "Peer " + id,
			OS:   "iOS",
		},
		send: make(chan outboundMsg, 64),
		done: make(chan struct{}),
	}
}

func readOutboundJSON(t *testing.T, c *client) map[string]any {
	t.Helper()
	select {
	case msg := <-c.send:
		var out map[string]any
		if err := json.Unmarshal(msg.data, &out); err != nil {
			t.Fatalf("failed to unmarshal outbound message: %v", err)
		}
		return out
	default:
		t.Fatal("expected outbound WebSocket message, but queue was empty")
		return nil
	}
}

func TestHubRemoteMediaParity(t *testing.T) {
	st := state.New()
	h := New(st, nil)

	status := "playing"
	title := "Midnight City"
	artist := "M83"
	volume := 60
	muted := false
	execCount := 0

	mockCtrl := osmedia.New(osmedia.Config{
		GOOS: "linux",
		LookPath: func(bin string) (string, error) {
			return "/usr/bin/" + bin, nil
		},
		Runner: func(_ context.Context, file string, args ...string) (string, error) {
			execCount++
			if file == "playerctl" && len(args) > 0 && args[0] == "metadata" {
				return fmt.Sprintf("%s\t%s\t%s\n", status, title, artist), nil
			}
			if file == "playerctl" && len(args) > 0 {
				switch args[0] {
				case "pause":
					status = "paused"
				case "play":
					status = "playing"
				case "play-pause":
					if status == "playing" {
						status = "paused"
					} else {
						status = "playing"
					}
				case "next":
					title = "Next Track"
				case "previous":
					title = "Previous Track"
				}
				return "", nil
			}
			if file == "pactl" && len(args) > 0 {
				switch args[0] {
				case "get-sink-volume":
					return fmt.Sprintf("Volume: front-left: 32768 /  %d%% / -12 dB\n", volume), nil
				case "get-sink-mute":
					if muted {
						return "Mute: yes\n", nil
					}
					return "Mute: no\n", nil
				case "set-sink-volume":
					pct := strings.TrimSuffix(args[2], "%")
					if n, err := strconv.Atoi(pct); err == nil {
						volume = n
					}
					return "", nil
				case "set-sink-mute":
					switch args[2] {
					case "toggle":
						muted = !muted
					case "1":
						muted = true
					case "0":
						muted = false
					}
					return "", nil
				}
			}
			return "", nil
		},
	})
	h.SetMediaHooks(mockCtrl, nil, nil)

	c1 := newTestMediaClient("dev_phone_1", false)
	c2 := newTestMediaClient("dev_phone_2", false)
	h.mu.Lock()
	h.clients[c1] = struct{}{}
	h.clients[c2] = struct{}{}
	h.mu.Unlock()

	// 1. Disabled by default: media_state_request returns enabled=false, mutating commands return PERMISSION_DENIED.
	h.handleMessage(c1, []byte(`{"type":"media_state_request"}`))
	stateMsg := readOutboundJSON(t, c1)
	if stateMsg["type"] != "media_state_update" {
		t.Fatalf("expected media_state_update, got %+v", stateMsg)
	}
	payload := stateMsg["payload"].(map[string]any)
	if payload["enabled"] != false {
		t.Fatalf("expected enabled=false when disabled, got %+v", payload)
	}

	h.handleMessage(c1, []byte(`{"type":"media_command","action":"pause"}`))
	errMsg := readOutboundJSON(t, c1)
	if errMsg["type"] != "media_error" || errMsg["code"] != "PERMISSION_DENIED" || errMsg["reason"] != "disabled_by_host" {
		t.Fatalf("expected PERMISSION_DENIED error, got %+v", errMsg)
	}
	if execCount != 0 {
		t.Fatalf("expected zero OS executions while disabled, got %d", execCount)
	}

	// 2. Enable allowRemoteMediaControl and verify transport, clamped volume, and mute broadcast to all peers.
	rs := st.RoomSettings()
	rs.AllowRemoteMediaControl = true
	st.SetRoomSettings(rs)

	h.handleMessage(c1, []byte(`{"type":"media_command","action":"pause"}`))
	u1 := readOutboundJSON(t, c1)
	u2 := readOutboundJSON(t, c2)
	if u1["type"] != "media_state_update" || u2["type"] != "media_state_update" {
		t.Fatalf("expected broadcast media_state_update to both peers")
	}
	if u2["payload"].(map[string]any)["status"] != "paused" {
		t.Fatalf("expected paused status broadcast, got %+v", u2)
	}

	h.handleMessage(c1, []byte(`{"type":"volume_set","volume":145}`))
	_ = readOutboundJSON(t, c1)
	v2 := readOutboundJSON(t, c2)
	if v2["payload"].(map[string]any)["volume"].(float64) != 100 {
		t.Fatalf("expected clamped volume 100, got %+v", v2)
	}

	h.handleMessage(c1, []byte(`{"type":"volume_mute"}`))
	_ = readOutboundJSON(t, c1)
	m2 := readOutboundJSON(t, c2)
	if m2["payload"].(map[string]any)["muted"] != true {
		t.Fatalf("expected muted=true after toggle, got %+v", m2)
	}

	// 3. Invalid payload validation.
	h.handleMessage(c1, []byte(`{"type":"media_command","action":"stop; whoami"}`))
	bad := readOutboundJSON(t, c1)
	if bad["type"] != "media_error" || bad["code"] != "INVALID_ARGUMENT" {
		t.Fatalf("expected INVALID_ARGUMENT error, got %+v", bad)
	}

	// 4. Rate limiting (20 per 10s; c1 already sent 5 commands above -> send 15 more, then 16th hits RATE_LIMITED).
	for i := 0; i < 15; i++ {
		h.handleMessage(c1, []byte(`{"type":"volume_set","volume":50}`))
		_ = readOutboundJSON(t, c1)
		_ = readOutboundJSON(t, c2)
	}
	h.handleMessage(c1, []byte(`{"type":"volume_set","volume":55}`))
	rl := readOutboundJSON(t, c1)
	if rl["type"] != "media_error" || rl["code"] != "RATE_LIMITED" {
		t.Fatalf("expected RATE_LIMITED error, got %+v", rl)
	}

	// 5. Missing capability returns CAPABILITY_UNAVAILABLE cleanly.
	noCapCtrl := osmedia.New(osmedia.Config{
		GOOS: "linux",
		LookPath: func(string) (string, error) {
			return "", errors.New("not found")
		},
	})
	h.SetMediaHooks(noCapCtrl, nil, nil)
	h.handleMessage(c2, []byte(`{"type":"media_command","action":"play"}`))
	unavail := readOutboundJSON(t, c2)
	if unavail["type"] != "media_error" || unavail["code"] != "CAPABILITY_UNAVAILABLE" {
		t.Fatalf("expected CAPABILITY_UNAVAILABLE error, got %+v", unavail)
	}
}

func TestHubRemoteMediaSeekAndPlayerSwitch(t *testing.T) {
	st := state.New()
	rs := st.RoomSettings()
	rs.AllowRemoteMediaControl = true
	st.SetRoomSettings(rs)
	h := New(st, nil)

	type track struct {
		status     string
		title      string
		artist     string
		positionUs int64
		durationUs int64
	}
	tracks := map[string]*track{
		"spotify": {status: "playing", title: "Midnight City", artist: "M83", positionUs: 30000000, durationUs: 240000000},
		"vlc":     {status: "paused", title: "Podcast Ep 1", artist: "Host", positionUs: 60000000, durationUs: 3600000000},
	}

	mockCtrl := osmedia.New(osmedia.Config{
		GOOS: "linux",
		LookPath: func(bin string) (string, error) {
			return "/usr/bin/" + bin, nil
		},
		Runner: func(_ context.Context, file string, args ...string) (string, error) {
			if file == "playerctl" && len(args) > 0 && args[0] == "--list-all" {
				return "spotify\nvlc\n", nil
			}
			if file == "playerctl" && len(args) > 0 {
				target := "spotify"
				rest := args
				if args[0] == "--player" && len(args) >= 3 {
					target = args[1]
					rest = args[2:]
				}
				tr := tracks[target]
				if tr == nil {
					tr = tracks["spotify"]
				}
				switch rest[0] {
				case "metadata":
					return fmt.Sprintf("%s\t%s\t%s\t%d\t%d\n", tr.status, tr.title, tr.artist, tr.positionUs, tr.durationUs), nil
				case "position":
					if sec, err := strconv.ParseFloat(rest[1], 64); err == nil {
						tr.positionUs = int64(sec * 1000000)
					}
					return "", nil
				}
			}
			return "", nil
		},
	})
	h.SetMediaHooks(mockCtrl, nil, nil)

	c1 := newTestMediaClient("dev_phone_1", false)
	c2 := newTestMediaClient("dev_phone_2", false)
	h.mu.Lock()
	h.clients[c1] = struct{}{}
	h.clients[c2] = struct{}{}
	h.mu.Unlock()

	// Switch player to vlc
	h.handleMessage(c1, []byte(`{"type":"media_select_player","player":"vlc"}`))
	u1 := readOutboundJSON(t, c1)
	u2 := readOutboundJSON(t, c2)
	p1 := u1["payload"].(map[string]any)
	p2 := u2["payload"].(map[string]any)
	if p1["activePlayer"] != "vlc" || p2["title"] != "Podcast Ep 1" || p2["canSeek"] != true {
		t.Fatalf("unexpected player switch broadcast: %+v", p2)
	}

	// Seek selected player
	h.handleMessage(c1, []byte(`{"type":"media_seek","positionMs":120000}`))
	_ = readOutboundJSON(t, c1)
	seekMsg := readOutboundJSON(t, c2)
	seekPayload := seekMsg["payload"].(map[string]any)
	if seekPayload["positionMs"].(float64) != 120000 || seekPayload["activePlayer"] != "vlc" {
		t.Fatalf("unexpected seek broadcast: %+v", seekPayload)
	}

	// Invalid positionMs
	h.handleMessage(c1, []byte(`{"type":"media_seek","positionMs":-50}`))
	badPos := readOutboundJSON(t, c1)
	if badPos["type"] != "media_error" || badPos["code"] != "INVALID_ARGUMENT" || badPos["reason"] != "invalid_position" {
		t.Fatalf("expected invalid_position error, got %+v", badPos)
	}

	// Unknown player
	h.handleMessage(c1, []byte(`{"type":"media_select_player","player":"unknown_app"}`))
	badPlayer := readOutboundJSON(t, c1)
	if badPlayer["type"] != "media_error" || badPlayer["code"] != "INVALID_ARGUMENT" || badPlayer["reason"] != "unknown_player" {
		t.Fatalf("expected unknown_player error, got %+v", badPlayer)
	}

	// Disabled host rejects media_seek
	rs.AllowRemoteMediaControl = false
	st.SetRoomSettings(rs)
	h.handleMessage(c1, []byte(`{"type":"media_seek","positionMs":5000}`))
	denied := readOutboundJSON(t, c1)
	if denied["type"] != "media_error" || denied["code"] != "PERMISSION_DENIED" || denied["reason"] != "disabled_by_host" {
		t.Fatalf("expected PERMISSION_DENIED error, got %+v", denied)
	}
}
