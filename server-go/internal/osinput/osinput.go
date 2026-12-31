package osinput

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

const DefaultCommandTimeout = 3500 * time.Millisecond

// Capabilities describes available host presenter and keyboard dispatch tools.
type Capabilities struct {
	Presenter bool    `json:"presenter"`
	Keyboard  bool    `json:"keyboard"`
	Platform  string  `json:"platform"`
	Tool      *string `json:"tool"`
}

// InputState matches the shared Node/Go wire payload for remote_input_state_update.
type InputState struct {
	Enabled      bool         `json:"enabled"`
	Capabilities Capabilities `json:"capabilities"`
	UpdatedAt    int64        `json:"updatedAt"`
}

// CommandError describes a structured remote_input_error response.
type CommandError struct {
	Code    string
	Reason  string
	Message string
}

func (e *CommandError) Error() string {
	return e.Message
}

// CmdSpec represents a fixed allowlisted executable invocation without shell interpolation.
type CmdSpec struct {
	File string
	Args []string
}

// Runner executes an OS command with context timeout and returns combined error details if it fails.
type Runner func(ctx context.Context, file string, args ...string) (string, error)

// LookPathFunc checks whether a binary exists on PATH.
type LookPathFunc func(file string) (string, error)

// Config configures a Controller instance.
type Config struct {
	GOOS           string
	LookPath       LookPathFunc
	Runner         Runner
	CommandTimeout time.Duration
	Now            func() time.Time
}

// Controller dispatches allowlisted presenter actions and discrete keyboard keys.
type Controller struct {
	caps    Capabilities
	runner  Runner
	timeout time.Duration
	now     func() time.Time
}

var presenterActionToCanonicalKey = map[string]string{
	"next_slide":         "right",
	"prev_slide":         "left",
	"start_presentation": "f5",
	"exit_presentation":  "escape",
	"blank_screen":       "b",
}

var macKeyCodes = map[string]int{
	"escape":    53,
	"space":     49,
	"enter":     36,
	"tab":       48,
	"backspace": 51,
	"up":        126,
	"down":      125,
	"left":      123,
	"right":     124,
	"f5":        96,
	"b":         11,
}

var winSendKeys = map[string]string{
	"escape":    "{ESC}",
	"space":     " ",
	"enter":     "{ENTER}",
	"tab":       "{TAB}",
	"backspace": "{BACKSPACE}",
	"up":        "{UP}",
	"down":      "{DOWN}",
	"left":      "{LEFT}",
	"right":     "{RIGHT}",
	"f5":        "{F5}",
	"b":         "b",
}

var linuxXdotoolKeys = map[string]string{
	"escape":    "Escape",
	"space":     "space",
	"enter":     "Return",
	"tab":       "Tab",
	"backspace": "BackSpace",
	"up":        "Up",
	"down":      "Down",
	"left":      "Left",
	"right":     "Right",
	"f5":        "F5",
	"b":         "b",
}

var linuxYdotoolKeycodes = map[string]int{
	"escape":    1,
	"backspace": 14,
	"tab":       15,
	"enter":     28,
	"b":         48,
	"space":     57,
	"f5":        63,
	"up":        103,
	"left":      105,
	"right":     106,
	"down":      108,
}

// NodePlatformName maps Go's runtime.GOOS to the shared platform identifier.
func NodePlatformName(goos string) string {
	if goos == "windows" {
		return "win32"
	}
	return goos
}

// NormalizePresenterAction validates allowlisted presenter actions.
func NormalizePresenterAction(raw string) (string, bool) {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	if _, ok := presenterActionToCanonicalKey[cleaned]; ok {
		return cleaned, true
	}
	return "", false
}

// NormalizeRemoteKey validates allowlisted discrete keyboard keys.
func NormalizeRemoteKey(raw string) (string, bool) {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	switch cleaned {
	case "escape", "space", "enter", "tab", "backspace", "up", "down", "left", "right":
		return cleaned, true
	default:
		return "", false
	}
}

func stringPtr(s string) *string {
	v := s
	return &v
}

// ProbeCapabilities inspects available OS key-dispatch binaries without returning errors.
func ProbeCapabilities(goos string, lookPath LookPathFunc) Capabilities {
	if lookPath == nil {
		lookPath = exec.LookPath
	}
	hasBin := func(name string) bool {
		_, err := lookPath(name)
		return err == nil
	}
	switch goos {
	case "darwin":
		if hasBin("osascript") {
			return Capabilities{
				Presenter: true,
				Keyboard:  true,
				Platform:  "darwin",
				Tool:      stringPtr("osascript"),
			}
		}
		return Capabilities{Presenter: false, Keyboard: false, Platform: "darwin", Tool: nil}
	case "linux":
		if hasBin("xdotool") {
			return Capabilities{
				Presenter: true,
				Keyboard:  true,
				Platform:  "linux",
				Tool:      stringPtr("xdotool"),
			}
		}
		if hasBin("ydotool") {
			return Capabilities{
				Presenter: true,
				Keyboard:  true,
				Platform:  "linux",
				Tool:      stringPtr("ydotool"),
			}
		}
		return Capabilities{Presenter: false, Keyboard: false, Platform: "linux", Tool: nil}
	case "windows", "win32":
		if hasBin("powershell.exe") {
			return Capabilities{
				Presenter: true,
				Keyboard:  true,
				Platform:  "win32",
				Tool:      stringPtr("powershell.exe"),
			}
		}
		if hasBin("powershell") {
			return Capabilities{
				Presenter: true,
				Keyboard:  true,
				Platform:  "win32",
				Tool:      stringPtr("powershell"),
			}
		}
		return Capabilities{Presenter: false, Keyboard: false, Platform: "win32", Tool: nil}
	default:
		return Capabilities{Presenter: false, Keyboard: false, Platform: NodePlatformName(goos), Tool: nil}
	}
}

// BuildKeyCommand maps a canonical key and platform capabilities to a fixed CmdSpec.
func BuildKeyCommand(canonicalKey string, caps Capabilities) (CmdSpec, bool) {
	if caps.Tool == nil || *caps.Tool == "" {
		return CmdSpec{}, false
	}
	tool := *caps.Tool
	switch caps.Platform {
	case "darwin":
		code, ok := macKeyCodes[canonicalKey]
		if !ok {
			return CmdSpec{}, false
		}
		return CmdSpec{
			File: "osascript",
			Args: []string{"-e", fmt.Sprintf(`tell application "System Events" to key code %d`, code)},
		}, true
	case "win32":
		token, ok := winSendKeys[canonicalKey]
		if !ok {
			return CmdSpec{}, false
		}
		file := "powershell.exe"
		if tool == "powershell" {
			file = "powershell"
		}
		script := fmt.Sprintf("Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('%s')", token)
		return CmdSpec{
			File: file,
			Args: []string{"-NoProfile", "-NonInteractive", "-Command", script},
		}, true
	case "linux":
		if tool == "xdotool" {
			sym, ok := linuxXdotoolKeys[canonicalKey]
			if !ok {
				return CmdSpec{}, false
			}
			return CmdSpec{
				File: "xdotool",
				Args: []string{"key", "--clearmodifiers", sym},
			}, true
		}
		if tool == "ydotool" {
			code, ok := linuxYdotoolKeycodes[canonicalKey]
			if !ok {
				return CmdSpec{}, false
			}
			return CmdSpec{
				File: "ydotool",
				Args: []string{"key", fmt.Sprintf("%d:1", code), fmt.Sprintf("%d:0", code)},
			}, true
		}
	}
	return CmdSpec{}, false
}

func defaultRunner(ctx context.Context, file string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, file, args...)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	err := cmd.Run()
	if err != nil {
		combined := strings.TrimSpace(out.String())
		if combined != "" {
			return combined, fmt.Errorf("%w: %s", err, combined)
		}
		return "", err
	}
	return out.String(), nil
}

func isMacAccessibilityError(err error, output string, platform string) bool {
	if platform != "darwin" || err == nil {
		return false
	}
	combined := strings.ToLower(err.Error() + " " + output)
	return strings.Contains(combined, "not allowed assistive access") ||
		strings.Contains(combined, "assistive") ||
		strings.Contains(combined, "accessibility") ||
		strings.Contains(combined, "1002")
}

// New creates a new OS input controller with a startup capability probe.
func New(cfg Config) *Controller {
	goos := cfg.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	runner := cfg.Runner
	if runner == nil {
		runner = defaultRunner
	}
	timeout := cfg.CommandTimeout
	if timeout <= 0 {
		timeout = DefaultCommandTimeout
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Controller{
		caps:    ProbeCapabilities(goos, cfg.LookPath),
		runner:  runner,
		timeout: timeout,
		now:     nowFn,
	}
}

// Capabilities returns the probed platform capabilities.
func (c *Controller) Capabilities() Capabilities {
	return c.caps
}

// State returns the current remote_input_state_update payload.
func (c *Controller) State(enabled bool) InputState {
	return InputState{
		Enabled:      enabled,
		Capabilities: c.caps,
		UpdatedAt:    c.now().UnixMilli(),
	}
}

// DisabledState returns a disabled state payload.
func (c *Controller) DisabledState() InputState {
	return c.State(false)
}

func (c *Controller) dispatchCanonicalKey(ctx context.Context, canonicalKey string) (int64, *CommandError) {
	if !c.caps.Presenter && !c.caps.Keyboard {
		return 0, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Host input control tools are not available on this system",
		}
	}
	spec, ok := BuildKeyCommand(canonicalKey, c.caps)
	if !ok {
		return 0, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Host input control is not supported on this platform",
		}
	}
	runCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	out, err := c.runner(runCtx, spec.File, spec.Args...)
	if err != nil {
		if isMacAccessibilityError(err, out, c.caps.Platform) {
			return 0, &CommandError{
				Code:    "PERMISSION_DENIED",
				Reason:  "accessibility_permission_required",
				Message: "macOS Accessibility permission is required. Grant access in System Settings > Privacy & Security > Accessibility.",
			}
		}
		return 0, &CommandError{
			Code:    "EXECUTION_FAILED",
			Reason:  "execution_failed",
			Message: "Failed to dispatch remote input command on host",
		}
	}
	return c.now().UnixMilli(), nil
}

// ExecutePresenterCommand validates and executes an allowlisted presenter action.
func (c *Controller) ExecutePresenterCommand(ctx context.Context, rawAction string) (string, int64, *CommandError) {
	action, ok := NormalizePresenterAction(rawAction)
	if !ok {
		return "", 0, &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_action",
			Message: "Unsupported presenter action",
		}
	}
	canonicalKey := presenterActionToCanonicalKey[action]
	updatedAt, cmdErr := c.dispatchCanonicalKey(ctx, canonicalKey)
	if cmdErr != nil {
		return "", 0, cmdErr
	}
	return action, updatedAt, nil
}

// ExecuteKeyAction validates and executes an allowlisted discrete keyboard key.
func (c *Controller) ExecuteKeyAction(ctx context.Context, rawKey string) (string, int64, *CommandError) {
	key, ok := NormalizeRemoteKey(rawKey)
	if !ok {
		return "", 0, &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_key",
			Message: "Unsupported remote key identifier",
		}
	}
	updatedAt, cmdErr := c.dispatchCanonicalKey(ctx, key)
	if cmdErr != nil {
		return "", 0, cmdErr
	}
	return key, updatedAt, nil
}
