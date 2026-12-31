package osmedia

import (
	"context"
	"errors"
	"math"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestClampVolumeAndActions(t *testing.T) {
	cases := []struct {
		in   float64
		want int
		ok   bool
	}{
		{0, 0, true},
		{100, 100, true},
		{42.6, 43, true},
		{-25, 0, true},
		{150, 100, true},
		{math.NaN(), 0, false},
		{math.Inf(1), 0, false},
	}
	for _, tc := range cases {
		got, ok := ClampVolume(tc.in)
		if ok != tc.ok || got != tc.want {
			t.Fatalf("ClampVolume(%v) = (%d, %v), want (%d, %v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}

	for _, valid := range []string{"play", " PAUSE ", "play_pause", "next", "previous"} {
		if _, ok := NormalizeMediaAction(valid); !ok {
			t.Fatalf("expected action %q to be valid", valid)
		}
	}
	for _, invalid := range []string{"", "stop", "play; rm -rf /"} {
		if _, ok := NormalizeMediaAction(invalid); ok {
			t.Fatalf("expected action %q to be invalid", invalid)
		}
	}
}

func TestProbeCapabilitiesLinuxPartial(t *testing.T) {
	onlyVol := ProbeCapabilities("linux", func(bin string) (string, error) {
		if bin == "pactl" {
			return "/usr/bin/pactl", nil
		}
		return "", errors.New("not found")
	})
	if onlyVol.Media || !onlyVol.Volume || onlyVol.Platform != "linux" {
		t.Fatalf("unexpected onlyVol capabilities: %+v", onlyVol)
	}

	none := ProbeCapabilities("linux", func(string) (string, error) {
		return "", errors.New("not found")
	})
	if none.Media || none.Volume {
		t.Fatalf("expected both false when missing binaries: %+v", none)
	}
}

func TestBuildArgsCrossPlatform(t *testing.T) {
	macPlay, ok := BuildMediaCommandArgs("darwin", "play_pause")
	if !ok || macPlay.File != "osascript" || !strings.Contains(macPlay.Args[1], "playpause") {
		t.Fatalf("unexpected macOS play_pause spec: %+v", macPlay)
	}
	macVol, ok := BuildVolumeSetArgs("darwin", 120)
	if !ok || macVol.File != "osascript" || macVol.Args[1] != "set volume output volume 100" {
		t.Fatalf("unexpected macOS volume spec: %+v", macVol)
	}

	linPlay, ok := BuildMediaCommandArgs("linux", "play_pause")
	if !ok || linPlay.File != "playerctl" || linPlay.Args[0] != "play-pause" {
		t.Fatalf("unexpected Linux play_pause spec: %+v", linPlay)
	}
	linVol, ok := BuildVolumeSetArgs("linux", -5)
	if !ok || linVol.File != "pactl" || linVol.Args[2] != "0%" {
		t.Fatalf("unexpected Linux volume spec: %+v", linVol)
	}
	linToggle, ok := BuildVolumeMuteArgs("linux", nil)
	if !ok || linToggle.File != "pactl" || linToggle.Args[2] != "toggle" {
		t.Fatalf("unexpected Linux toggle mute spec: %+v", linToggle)
	}

	winNext, ok := BuildMediaCommandArgs("windows", "next")
	if !ok || winNext.File != "powershell.exe" || !strings.Contains(winNext.Args[5], "TrySkipNextAsync") {
		t.Fatalf("unexpected Windows next spec: %+v", winNext)
	}
	winVol, ok := BuildVolumeSetArgs("windows", 73)
	if !ok || winVol.File != "powershell.exe" || !strings.Contains(winVol.Args[5], "SetVol(73)") {
		t.Fatalf("unexpected Windows volume spec: %+v", winVol)
	}
	mutedTrue := true
	winMute, ok := BuildVolumeMuteArgs("windows", &mutedTrue)
	if !ok || winMute.File != "powershell.exe" || !strings.Contains(winMute.Args[5], "SetMute($true)") {
		t.Fatalf("unexpected Windows mute spec: %+v", winMute)
	}
}

func TestParsersAndControllerDegradation(t *testing.T) {
	st, title, artist := ParseMediaStateOutput("Playing\tBohemian Rhapsody\tQueen\n")
	if st != "playing" || title != "Bohemian Rhapsody" || artist != "Queen" {
		t.Fatalf("unexpected parsed media: %q %q %q", st, title, artist)
	}
	if v := ParsePactlVolumeOutput("Volume: front-left: 42598 /  65% / -11.23 dB"); v == nil || *v != 65 {
		t.Fatalf("unexpected pactl volume: %v", v)
	}
	if m := ParsePactlMuteOutput("Mute: yes\n"); m == nil || !*m {
		t.Fatalf("unexpected pactl mute: %v", m)
	}

	ctrl := New(Config{
		GOOS: "linux",
		LookPath: func(bin string) (string, error) {
			if bin == "pactl" {
				return "/usr/bin/pactl", nil
			}
			return "", errors.New("missing")
		},
		Runner: func(_ context.Context, file string, args ...string) (string, error) {
			if file == "pactl" && args[0] == "get-sink-volume" {
				return "Volume: front-left: 32768 /  50% / -18 dB\n", nil
			}
			if file == "pactl" && args[0] == "get-sink-mute" {
				return "Mute: no\n", nil
			}
			return "", nil
		},
	})

	if _, cmdErr := ctrl.ExecuteMediaCommand(context.Background(), "play"); cmdErr == nil || cmdErr.Code != "CAPABILITY_UNAVAILABLE" {
		t.Fatalf("expected CAPABILITY_UNAVAILABLE for missing playerctl, got %+v", cmdErr)
	}
	res, cmdErr := ctrl.SetVolume(context.Background(), 50)
	if cmdErr != nil {
		t.Fatalf("unexpected SetVolume error: %+v", cmdErr)
	}
	if res.Volume == nil || *res.Volume != 50 || res.Muted == nil || *res.Muted {
		t.Fatalf("unexpected volume state: %+v", res)
	}
}

func TestPollerEnforcesMinInterval(t *testing.T) {
	poller := NewPoller(PollerConfig{
		PollInterval: 200 * time.Millisecond,
	})
	if poller.EffectiveInterval() != MinPollInterval {
		t.Fatalf("expected clamped poll interval %v, got %v", MinPollInterval, poller.EffectiveInterval())
	}
}

func TestMacScriptsPreferPlayingPlayerAndErrorWhenIdle(t *testing.T) {
	stateSpec, ok := BuildMediaStateArgs("darwin")
	if !ok {
		t.Fatal("expected darwin media state spec")
	}
	stateScript := stateSpec.Args[1]
	playingIdx := strings.Index(stateScript, `if (player state as string) is "playing" then set targetApp to "Music"`)
	fallbackIdx := strings.Index(stateScript, `else if application "Music" is running then`)
	if playingIdx == -1 || fallbackIdx == -1 || playingIdx >= fallbackIdx {
		t.Fatalf("expected macOS state script to prefer playing Music before paused fallback:\n%s", stateScript)
	}
	if strings.Contains(stateScript, "NO_ACTIVE_PLAYER") {
		t.Fatalf("expected macOS state script to stay silent when idle, got:\n%s", stateScript)
	}
	if !strings.Contains(stateScript, "stopped\t\t") {
		t.Fatalf("expected macOS state script to return stopped when idle:\n%s", stateScript)
	}

	for _, action := range []string{"play", "pause", "play_pause", "next", "previous"} {
		spec, ok := BuildMediaCommandArgs("darwin", action)
		if !ok {
			t.Fatalf("expected darwin command spec for %q", action)
		}
		script := spec.Args[1]
		pIdx := strings.Index(script, `if (player state as string) is "playing" then set targetApp to "Music"`)
		fIdx := strings.Index(script, `else if application "Music" is running then`)
		if pIdx == -1 || fIdx == -1 || pIdx >= fIdx {
			t.Fatalf("expected macOS %q script to prefer playing Music over paused fallback:\n%s", action, script)
		}
		if !strings.Contains(script, `error "NO_ACTIVE_PLAYER"`) {
			t.Fatalf("expected macOS %q script to error with NO_ACTIVE_PLAYER when idle:\n%s", action, script)
		}
	}
}

func TestWindowsTransportScriptIncludesMissingSessionErrorBranch(t *testing.T) {
	for _, action := range []string{"play", "pause", "play_pause", "next", "previous"} {
		spec, ok := BuildMediaCommandArgs("windows", action)
		if !ok {
			t.Fatalf("expected windows command spec for %q", action)
		}
		script := spec.Args[5]
		if !strings.Contains(script, "else { [Console]::Error.WriteLine('NO_ACTIVE_PLAYER'); exit 1 }") {
			t.Fatalf("expected windows %q script to include missing-session error branch:\n%s", action, script)
		}
	}

	stateSpec, ok := BuildMediaStateArgs("windows")
	if !ok {
		t.Fatal("expected windows media state spec")
	}
	if strings.Contains(stateSpec.Args[5], "NO_ACTIVE_PLAYER") {
		t.Fatalf("expected windows state script to stay silent when no session exists:\n%s", stateSpec.Args[5])
	}
}

func TestExecuteMediaCommandMapsNoActivePlayerErrors(t *testing.T) {
	cases := []struct {
		name     string
		goos     string
		bin      string
		out      string
		err      error
		wantCode string
		wantReas string
	}{
		{
			name:     "macOS AppleScript error marker in ExitError stderr",
			goos:     "darwin",
			bin:      "osascript",
			err:      &exec.ExitError{Stderr: []byte("execution error: NO_ACTIVE_PLAYER (-2700)\n")},
			wantCode: "NO_ACTIVE_PLAYER",
			wantReas: "no_active_player",
		},
		{
			name:     "Windows PowerShell missing session marker in ExitError stderr",
			goos:     "windows",
			bin:      "powershell.exe",
			err:      &exec.ExitError{Stderr: []byte("NO_ACTIVE_PLAYER\r\n")},
			wantCode: "NO_ACTIVE_PLAYER",
			wantReas: "no_active_player",
		},
		{
			name:     "Linux playerctl No players found in ExitError stderr",
			goos:     "linux",
			bin:      "playerctl",
			err:      &exec.ExitError{Stderr: []byte("No players found\n")},
			wantCode: "NO_ACTIVE_PLAYER",
			wantReas: "no_active_player",
		},
		{
			name:     "Linux playerctl No player could handle this command",
			goos:     "linux",
			bin:      "playerctl",
			err:      errors.New("No player could handle this command"),
			wantCode: "NO_ACTIVE_PLAYER",
			wantReas: "no_active_player",
		},
		{
			name:     "Unexpected execution failure remains EXECUTION_FAILED",
			goos:     "linux",
			bin:      "playerctl",
			err:      &exec.ExitError{Stderr: []byte("GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown\n")},
			wantCode: "EXECUTION_FAILED",
			wantReas: "execution_failed",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctrl := New(Config{
				GOOS: tc.goos,
				LookPath: func(bin string) (string, error) {
					if bin == tc.bin {
						return "/usr/bin/" + bin, nil
					}
					return "", errors.New("missing")
				},
				Runner: func(_ context.Context, _ string, _ ...string) (string, error) {
					return tc.out, tc.err
				},
			})
			_, cmdErr := ctrl.ExecuteMediaCommand(context.Background(), "play")
			if cmdErr == nil {
				t.Fatalf("expected error, got nil")
			}
			if cmdErr.Code != tc.wantCode || cmdErr.Reason != tc.wantReas {
				t.Fatalf("got (%s, %s), want (%s, %s)", cmdErr.Code, cmdErr.Reason, tc.wantCode, tc.wantReas)
			}
		})
	}
}
