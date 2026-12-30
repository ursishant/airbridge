package mediactl

import (
	"context"
	"errors"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

const (
	ActionPlayPause  = "play_pause"
	ActionNext       = "next"
	ActionPrevious   = "previous"
	ActionVolumeUp   = "volume_up"
	ActionVolumeDown = "volume_down"
	ActionVolumeMute = "volume_mute"

	VolumeStepPercent     = 5
	DefaultCommandTimeout = 4 * time.Second
)

var (
	ErrInvalidAction       = errors.New("unsupported media action")
	ErrUnsupportedPlatform = errors.New("remote media control is not supported on this host platform")
)

// CommandSpec describes a single OS command invocation with zero shell interpolation.
type CommandSpec struct {
	Command string
	Args    []string
}

// Runner executes a command specification.
type Runner func(ctx context.Context, command string, args ...string) error

// Controller executes stateless media transport and host volume commands.
type Controller struct {
	goos    string
	runner  Runner
	timeout time.Duration
}

// Config configures a Controller. Zero values use runtime defaults.
type Config struct {
	GOOS    string
	Runner  Runner
	Timeout time.Duration
}

func defaultRunner(ctx context.Context, command string, args ...string) error {
	cmd := exec.CommandContext(ctx, command, args...)
	return cmd.Run()
}

// New creates a stateless media controller.
func New(cfg Config) *Controller {
	goos := cfg.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	runner := cfg.Runner
	if runner == nil {
		runner = defaultRunner
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = DefaultCommandTimeout
	}
	return &Controller{
		goos:    goos,
		runner:  runner,
		timeout: timeout,
	}
}

// NormalizeAction trims and validates an action name against the fixed allowlist.
func NormalizeAction(raw string) (string, bool) {
	action := strings.ToLower(strings.TrimSpace(raw))
	switch action {
	case ActionPlayPause, ActionNext, ActionPrevious, ActionVolumeUp, ActionVolumeDown, ActionVolumeMute:
		return action, true
	default:
		return "", false
	}
}

// BuildCommand maps an allowlisted action and GOOS to a fixed OS command without shell interpolation.
func BuildCommand(rawAction, goos string) (CommandSpec, error) {
	action, ok := NormalizeAction(rawAction)
	if !ok {
		return CommandSpec{}, ErrInvalidAction
	}

	switch goos {
	case "darwin":
		switch action {
		case ActionPlayPause:
			return CommandSpec{
				Command: "osascript",
				Args: []string{
					"-e",
					"if application \"Spotify\" is running then\ntell application \"Spotify\" to playpause\nelse if application \"Music\" is running then\ntell application \"Music\" to playpause\nelse\ntell application \"System Events\" to key code 49\nend if",
				},
			}, nil
		case ActionNext:
			return CommandSpec{
				Command: "osascript",
				Args: []string{
					"-e",
					"if application \"Spotify\" is running then\ntell application \"Spotify\" to next track\nelse if application \"Music\" is running then\ntell application \"Music\" to next track\nelse\ntell application \"System Events\" to key code 124 using {command down}\nend if",
				},
			}, nil
		case ActionPrevious:
			return CommandSpec{
				Command: "osascript",
				Args: []string{
					"-e",
					"if application \"Spotify\" is running then\ntell application \"Spotify\" to previous track\nelse if application \"Music\" is running then\ntell application \"Music\" to previous track\nelse\ntell application \"System Events\" to key code 123 using {command down}\nend if",
				},
			}, nil
		case ActionVolumeUp:
			return CommandSpec{
				Command: "osascript",
				Args:    []string{"-e", "set volume output volume ((output volume of (get volume settings)) + 5)"},
			}, nil
		case ActionVolumeDown:
			return CommandSpec{
				Command: "osascript",
				Args:    []string{"-e", "set volume output volume ((output volume of (get volume settings)) - 5)"},
			}, nil
		case ActionVolumeMute:
			return CommandSpec{
				Command: "osascript",
				Args:    []string{"-e", "set volume output muted (not (output muted of (get volume settings)))"},
			}, nil
		}

	case "linux":
		switch action {
		case ActionPlayPause:
			return CommandSpec{Command: "playerctl", Args: []string{"play-pause"}}, nil
		case ActionNext:
			return CommandSpec{Command: "playerctl", Args: []string{"next"}}, nil
		case ActionPrevious:
			return CommandSpec{Command: "playerctl", Args: []string{"previous"}}, nil
		case ActionVolumeUp:
			return CommandSpec{Command: "pactl", Args: []string{"set-sink-volume", "@DEFAULT_SINK@", "+5%"}}, nil
		case ActionVolumeDown:
			return CommandSpec{Command: "pactl", Args: []string{"set-sink-volume", "@DEFAULT_SINK@", "-5%"}}, nil
		case ActionVolumeMute:
			return CommandSpec{Command: "pactl", Args: []string{"set-sink-mute", "@DEFAULT_SINK@", "toggle"}}, nil
		}

	case "windows":
		switch action {
		case ActionPlayPause:
			return CommandSpec{
				Command: "powershell",
				Args:    []string{"-NoProfile", "-NonInteractive", "-Command", "(New-Object -ComObject WScript.Shell).SendKeys([char]179)"},
			}, nil
		case ActionNext:
			return CommandSpec{
				Command: "powershell",
				Args:    []string{"-NoProfile", "-NonInteractive", "-Command", "(New-Object -ComObject WScript.Shell).SendKeys([char]176)"},
			}, nil
		case ActionPrevious:
			return CommandSpec{
				Command: "powershell",
				Args:    []string{"-NoProfile", "-NonInteractive", "-Command", "(New-Object -ComObject WScript.Shell).SendKeys([char]177)"},
			}, nil
		case ActionVolumeUp:
			return CommandSpec{
				Command: "powershell",
				Args:    []string{"-NoProfile", "-NonInteractive", "-Command", "(New-Object -ComObject WScript.Shell).SendKeys([char]175)"},
			}, nil
		case ActionVolumeDown:
			return CommandSpec{
				Command: "powershell",
				Args:    []string{"-NoProfile", "-NonInteractive", "-Command", "(New-Object -ComObject WScript.Shell).SendKeys([char]174)"},
			}, nil
		case ActionVolumeMute:
			return CommandSpec{
				Command: "powershell",
				Args:    []string{"-NoProfile", "-NonInteractive", "-Command", "(New-Object -ComObject WScript.Shell).SendKeys([char]173)"},
			}, nil
		}
	}

	return CommandSpec{}, ErrUnsupportedPlatform
}

// Execute runs the OS command for the given action with a bounded timeout.
func (c *Controller) Execute(ctx context.Context, rawAction string) error {
	spec, err := BuildCommand(rawAction, c.goos)
	if err != nil {
		return err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	runCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	return c.runner(runCtx, spec.Command, spec.Args...)
}

// DefaultController is the package-level default controller using runtime.GOOS.
var DefaultController = New(Config{})

// Execute runs an action using DefaultController.
func Execute(ctx context.Context, rawAction string) error {
	return DefaultController.Execute(ctx, rawAction)
}
