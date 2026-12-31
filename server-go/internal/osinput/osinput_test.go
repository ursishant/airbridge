package osinput

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestProbeCapabilities(t *testing.T) {
	macCaps := ProbeCapabilities("darwin", func(bin string) (string, error) {
		if bin == "osascript" {
			return "/usr/bin/osascript", nil
		}
		return "", errors.New("not found")
	})
	if !macCaps.Presenter || !macCaps.Keyboard || macCaps.Platform != "darwin" || macCaps.Tool == nil || *macCaps.Tool != "osascript" {
		t.Fatalf("unexpected macOS caps: %+v", macCaps)
	}

	linuxXdo := ProbeCapabilities("linux", func(bin string) (string, error) {
		if bin == "xdotool" {
			return "/usr/bin/xdotool", nil
		}
		return "", errors.New("not found")
	})
	if !linuxXdo.Presenter || !linuxXdo.Keyboard || linuxXdo.Tool == nil || *linuxXdo.Tool != "xdotool" {
		t.Fatalf("unexpected linux xdotool caps: %+v", linuxXdo)
	}

	linuxYdo := ProbeCapabilities("linux", func(bin string) (string, error) {
		if bin == "ydotool" {
			return "/usr/bin/ydotool", nil
		}
		return "", errors.New("not found")
	})
	if !linuxYdo.Presenter || !linuxYdo.Keyboard || linuxYdo.Tool == nil || *linuxYdo.Tool != "ydotool" {
		t.Fatalf("unexpected linux ydotool caps: %+v", linuxYdo)
	}

	linuxNone := ProbeCapabilities("linux", func(string) (string, error) {
		return "", errors.New("not found")
	})
	if linuxNone.Presenter || linuxNone.Keyboard || linuxNone.Tool != nil {
		t.Fatalf("unexpected linux unavailable caps: %+v", linuxNone)
	}

	winCaps := ProbeCapabilities("windows", func(bin string) (string, error) {
		if bin == "powershell.exe" {
			return `C:\Windows\powershell.exe`, nil
		}
		return "", errors.New("not found")
	})
	if !winCaps.Presenter || !winCaps.Keyboard || winCaps.Platform != "win32" || winCaps.Tool == nil || *winCaps.Tool != "powershell.exe" {
		t.Fatalf("unexpected windows caps: %+v", winCaps)
	}
}

func TestAllowlistValidationAndCommands(t *testing.T) {
	if got, ok := NormalizePresenterAction(" NEXT_SLIDE "); !ok || got != "next_slide" {
		t.Fatalf("expected next_slide to be valid, got %q (%v)", got, ok)
	}
	if _, ok := NormalizePresenterAction("exec_shell"); ok {
		t.Fatal("expected unknown presenter action to be rejected")
	}

	if got, ok := NormalizeRemoteKey(" escape "); !ok || got != "escape" {
		t.Fatalf("expected escape to be valid, got %q (%v)", got, ok)
	}
	if _, ok := NormalizeRemoteKey("ctrl+alt+del"); ok {
		t.Fatal("expected unsupported key to be rejected")
	}

	macTool := "osascript"
	macSpec, ok := BuildKeyCommand("right", Capabilities{Platform: "darwin", Tool: &macTool})
	if !ok || macSpec.File != "osascript" || len(macSpec.Args) != 2 || !strings.Contains(macSpec.Args[1], "key code 124") {
		t.Fatalf("unexpected mac CmdSpec: %+v", macSpec)
	}

	winTool := "powershell.exe"
	winSpec, ok := BuildKeyCommand("f5", Capabilities{Platform: "win32", Tool: &winTool})
	if !ok || winSpec.File != "powershell.exe" || !strings.Contains(winSpec.Args[3], "SendWait('{F5}')") {
		t.Fatalf("unexpected win CmdSpec: %+v", winSpec)
	}

	xdoTool := "xdotool"
	xdoSpec, ok := BuildKeyCommand("escape", Capabilities{Platform: "linux", Tool: &xdoTool})
	if !ok || xdoSpec.File != "xdotool" || len(xdoSpec.Args) != 3 || xdoSpec.Args[2] != "Escape" {
		t.Fatalf("unexpected xdotool CmdSpec: %+v", xdoSpec)
	}

	ydoTool := "ydotool"
	ydoSpec, ok := BuildKeyCommand("space", Capabilities{Platform: "linux", Tool: &ydoTool})
	if !ok || ydoSpec.File != "ydotool" || len(ydoSpec.Args) != 3 || ydoSpec.Args[1] != "57:1" || ydoSpec.Args[2] != "57:0" {
		t.Fatalf("unexpected ydotool CmdSpec: %+v", ydoSpec)
	}
}

func TestControllerErrorsAndAccessibilityGuidance(t *testing.T) {
	execCount := 0
	unavailableCtrl := New(Config{
		GOOS: "linux",
		LookPath: func(string) (string, error) {
			return "", errors.New("not found")
		},
		Runner: func(context.Context, string, ...string) (string, error) {
			execCount++
			return "", nil
		},
	})

	if _, _, cmdErr := unavailableCtrl.ExecutePresenterCommand(context.Background(), "invalid_action"); cmdErr == nil || cmdErr.Code != "INVALID_ARGUMENT" {
		t.Fatalf("expected INVALID_ARGUMENT, got %+v", cmdErr)
	}
	if _, _, cmdErr := unavailableCtrl.ExecuteKeyAction(context.Background(), "invalid_key"); cmdErr == nil || cmdErr.Code != "INVALID_ARGUMENT" {
		t.Fatalf("expected INVALID_ARGUMENT, got %+v", cmdErr)
	}
	if _, _, cmdErr := unavailableCtrl.ExecutePresenterCommand(context.Background(), "next_slide"); cmdErr == nil || cmdErr.Code != "CAPABILITY_UNAVAILABLE" {
		t.Fatalf("expected CAPABILITY_UNAVAILABLE, got %+v", cmdErr)
	}
	if execCount != 0 {
		t.Fatalf("expected 0 executions, got %d", execCount)
	}

	macCtrl := New(Config{
		GOOS: "darwin",
		LookPath: func(bin string) (string, error) {
			if bin == "osascript" {
				return "/usr/bin/osascript", nil
			}
			return "", errors.New("not found")
		},
		Runner: func(context.Context, string, ...string) (string, error) {
			return "osascript is not allowed assistive access. (-1719)", errors.New("exit status 1")
		},
	})

	_, _, cmdErr := macCtrl.ExecutePresenterCommand(context.Background(), "next_slide")
	if cmdErr == nil || cmdErr.Code != "PERMISSION_DENIED" || cmdErr.Reason != "accessibility_permission_required" {
		t.Fatalf("expected accessibility permission error, got %+v", cmdErr)
	}
}
