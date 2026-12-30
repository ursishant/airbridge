package mediactl

import (
	"context"
	"errors"
	"reflect"
	"testing"
)

func TestNormalizeAction(t *testing.T) {
	valid := []string{
		"play_pause",
		"next",
		"previous",
		"volume_up",
		"volume_down",
		"volume_mute",
		"  PLAY_PAUSE  ",
	}
	for _, raw := range valid {
		got, ok := NormalizeAction(raw)
		if !ok || got == "" {
			t.Fatalf("expected %q to be valid, got (%q, %v)", raw, got, ok)
		}
	}

	invalid := []string{
		"",
		"   ",
		"play; rm -rf /",
		"set_volume",
		"mute",
		"volume_100",
	}
	for _, raw := range invalid {
		if got, ok := NormalizeAction(raw); ok {
			t.Fatalf("expected %q to be invalid, got %q", raw, got)
		}
	}
}

func TestBuildCommandCrossPlatform(t *testing.T) {
	actions := []string{
		ActionPlayPause,
		ActionNext,
		ActionPrevious,
		ActionVolumeUp,
		ActionVolumeDown,
		ActionVolumeMute,
	}

	for _, action := range actions {
		spec, err := BuildCommand(action, "darwin")
		if err != nil {
			t.Fatalf("darwin %s error: %v", action, err)
		}
		if spec.Command != "osascript" || len(spec.Args) != 2 || spec.Args[0] != "-e" {
			t.Fatalf("unexpected darwin spec for %s: %+v", action, spec)
		}

		winSpec, err := BuildCommand(action, "windows")
		if err != nil {
			t.Fatalf("windows %s error: %v", action, err)
		}
		if winSpec.Command != "powershell" || len(winSpec.Args) != 4 || winSpec.Args[0] != "-NoProfile" {
			t.Fatalf("unexpected windows spec for %s: %+v", action, winSpec)
		}
	}

	linuxExpected := map[string]CommandSpec{
		ActionPlayPause:  {Command: "playerctl", Args: []string{"play-pause"}},
		ActionNext:       {Command: "playerctl", Args: []string{"next"}},
		ActionPrevious:   {Command: "playerctl", Args: []string{"previous"}},
		ActionVolumeUp:   {Command: "pactl", Args: []string{"set-sink-volume", "@DEFAULT_SINK@", "+5%"}},
		ActionVolumeDown: {Command: "pactl", Args: []string{"set-sink-volume", "@DEFAULT_SINK@", "-5%"}},
		ActionVolumeMute: {Command: "pactl", Args: []string{"set-sink-mute", "@DEFAULT_SINK@", "toggle"}},
	}
	for action, want := range linuxExpected {
		got, err := BuildCommand(action, "linux")
		if err != nil {
			t.Fatalf("linux %s error: %v", action, err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("linux %s mismatch: got %+v, want %+v", action, got, want)
		}
	}

	if _, err := BuildCommand(ActionPlayPause, "plan9"); !errors.Is(err, ErrUnsupportedPlatform) {
		t.Fatalf("expected ErrUnsupportedPlatform, got %v", err)
	}
	if _, err := BuildCommand("invalid", "linux"); !errors.Is(err, ErrInvalidAction) {
		t.Fatalf("expected ErrInvalidAction, got %v", err)
	}
}

func TestControllerExecute(t *testing.T) {
	var calledCmd string
	var calledArgs []string
	ctrl := New(Config{
		GOOS: "linux",
		Runner: func(_ context.Context, command string, args ...string) error {
			calledCmd = command
			calledArgs = append([]string{}, args...)
			return nil
		},
	})

	if err := ctrl.Execute(context.Background(), ActionVolumeUp); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if calledCmd != "pactl" || !reflect.DeepEqual(calledArgs, []string{"set-sink-volume", "@DEFAULT_SINK@", "+5%"}) {
		t.Fatalf("unexpected command execution: %s %v", calledCmd, calledArgs)
	}

	boom := errors.New("no pulseaudio")
	failCtrl := New(Config{
		GOOS: "linux",
		Runner: func(_ context.Context, _ string, _ ...string) error {
			return boom
		},
	})
	if err := failCtrl.Execute(context.Background(), ActionVolumeMute); !errors.Is(err, boom) {
		t.Fatalf("expected runner error, got %v", err)
	}
}
