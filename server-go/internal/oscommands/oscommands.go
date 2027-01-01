package oscommands

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	PresetLock       = "lock"
	PresetSleep      = "sleep"
	PresetDisplayOff = "display_off"

	DefaultCommandTimeout = 5 * time.Second

	CustomCommandsFilename      = "custom-commands.json"
	MaxCustomCommands           = 32
	DefaultCustomCommandTimeout = 10 * time.Second
	MaxCustomCommandTimeout     = 30 * time.Second
	maxCustomCommandNameLength  = 100
)

var (
	ErrInvalidPreset         = errors.New("invalid host command preset")
	ErrPresetUnsupported     = errors.New("host command preset is not supported on this OS")
	ErrExecutionFailed       = errors.New("failed to execute host command preset")
	ErrCustomCommandNotFound = errors.New("custom host command not found")
	ErrCommandTimeout        = errors.New("custom host command timed out")
)

var (
	validPresets      = []string{PresetLock, PresetSleep, PresetDisplayOff}
	customCommandIDRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
)

// CustomCommand represents a validated local host command from custom-commands.json.
type CustomCommand struct {
	ID         string
	Name       string
	Executable string
	Args       []string
	Confirm    bool
	Timeout    time.Duration
}

// CustomCommandMeta is the read-only public metadata exposed to clients.
// It intentionally omits Executable, Args, and Timeout.
type CustomCommandMeta struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Confirm bool   `json:"confirm"`
}

// CustomCommandResult is the execution outcome returned for a custom command.
type CustomCommandResult struct {
	Success    bool   `json:"success"`
	CommandID  string `json:"commandId"`
	ExitCode   int    `json:"exitCode"`
	ExecutedAt int64  `json:"executedAt"`
}

// CustomRunner executes a configured binary with arguments and returns the process exit code and error.
type CustomRunner func(ctx context.Context, file string, args ...string) (int, error)

const (
	macCGSessionPath = "/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession"
	macLockScript    = `tell application "System Events" to keystroke "q" using {control down, command down}`
	winDisplayOffPS  = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class AirBridgeDisplay { [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam); }'; [AirBridgeDisplay]::SendMessage([IntPtr](-1), 0x0112, [IntPtr]0xF170, [IntPtr]2) | Out-Null`
)

// CmdSpec represents a fixed allowlisted executable invocation without shell interpolation.
type CmdSpec struct {
	File string
	Args []string
}

// LookPathFunc resolves an executable path on PATH (or an absolute executable path).
type LookPathFunc func(file string) (string, error)

// Runner executes a hardcoded binary with arguments and context timeout.
type Runner func(ctx context.Context, file string, args ...string) error

// Executor probes and runs built-in host command presets and local custom commands.
type Executor struct {
	GOOS               string
	LookPath           LookPathFunc
	Runner             Runner
	CustomRunner       CustomRunner
	Timeout            time.Duration
	CustomCommandsPath string
	Warn               func(string)

	customMu       sync.RWMutex
	customCommands []CustomCommand
	customByID     map[string]CustomCommand
}

// New creates a default Executor for the current host OS.
func New() *Executor {
	return NewWithDataDir("")
}

// NewWithDataDir creates an Executor that loads custom-commands.json from dataDir when non-empty.
func NewWithDataDir(dataDir string) *Executor {
	customPath := ""
	if strings.TrimSpace(dataDir) != "" {
		customPath = filepath.Join(dataDir, CustomCommandsFilename)
	}
	execer := &Executor{
		GOOS:               runtime.GOOS,
		LookPath:           defaultLookPath,
		Runner:             defaultRunner,
		CustomRunner:       defaultCustomRunner,
		Timeout:            DefaultCommandTimeout,
		CustomCommandsPath: customPath,
	}
	if customPath != "" {
		execer.ReloadCustomCommands()
	}
	return execer
}

func defaultLookPath(file string) (string, error) {
	if filepath.IsAbs(file) {
		info, err := os.Stat(file)
		if err != nil {
			return "", err
		}
		if info.IsDir() {
			return "", errors.New("path is directory")
		}
		if runtime.GOOS != "windows" && info.Mode()&0o111 == 0 {
			return "", errors.New("file is not executable")
		}
		return file, nil
	}
	return exec.LookPath(file)
}

func defaultRunner(ctx context.Context, file string, args ...string) error {
	cmd := exec.CommandContext(ctx, file, args...)
	return cmd.Run()
}

func defaultCustomRunner(ctx context.Context, file string, args ...string) (int, error) {
	cmd := exec.CommandContext(ctx, file, args...)
	cmd.Stdout = nil
	cmd.Stderr = nil
	err := cmd.Run()
	if err == nil {
		return 0, nil
	}
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return -1, ErrCommandTimeout
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return exitErr.ExitCode(), nil
	}
	return -1, err
}

// NormalizeCustomCommandID validates a custom command identifier.
func NormalizeCustomCommandID(raw string) (string, bool) {
	cleaned := strings.TrimSpace(raw)
	if !customCommandIDRe.MatchString(cleaned) {
		return "", false
	}
	return cleaned, true
}

func emitWarn(warn func(string), msg string) {
	if warn != nil {
		warn(msg)
		return
	}
	log.Println(msg)
}

func validateCustomCommandEntry(raw map[string]any, index int, seen map[string]struct{}, warn func(string)) (CustomCommand, bool) {
	rawID, ok := raw["id"].(string)
	if !ok {
		emitWarn(warn, fmt.Sprintf("[oscommands] Skipping custom command at index %d: invalid or missing id", index))
		return CustomCommand{}, false
	}
	id, ok := NormalizeCustomCommandID(rawID)
	if !ok {
		emitWarn(warn, fmt.Sprintf("[oscommands] Skipping custom command at index %d: invalid or missing id", index))
		return CustomCommand{}, false
	}
	if _, exists := seen[id]; exists {
		emitWarn(warn, fmt.Sprintf("[oscommands] Skipping custom command %q: duplicate id", id))
		return CustomCommand{}, false
	}

	rawName, ok := raw["name"].(string)
	name := strings.TrimSpace(rawName)
	if !ok || name == "" || len(name) > maxCustomCommandNameLength {
		emitWarn(warn, fmt.Sprintf("[oscommands] Skipping custom command %q: invalid or missing name", id))
		return CustomCommand{}, false
	}

	rawExec, ok := raw["executable"].(string)
	executable := strings.TrimSpace(rawExec)
	if !ok || executable == "" || strings.ContainsRune(executable, '\x00') || !filepath.IsAbs(executable) {
		emitWarn(warn, fmt.Sprintf("[oscommands] Skipping custom command %q: executable must be an absolute path", id))
		return CustomCommand{}, false
	}

	rawArgsAny, exists := raw["args"]
	if !exists {
		emitWarn(warn, fmt.Sprintf("[oscommands] Skipping custom command %q: args must be a string array", id))
		return CustomCommand{}, false
	}
	rawArgsList, ok := rawArgsAny.([]any)
	if !ok {
		emitWarn(warn, fmt.Sprintf("[oscommands] Skipping custom command %q: args must be a string array", id))
		return CustomCommand{}, false
	}
	args := make([]string, 0, len(rawArgsList))
	for _, item := range rawArgsList {
		s, ok := item.(string)
		if !ok || strings.ContainsRune(s, '\x00') {
			emitWarn(warn, fmt.Sprintf("[oscommands] Skipping custom command %q: all args must be valid strings", id))
			return CustomCommand{}, false
		}
		args = append(args, s)
	}

	confirm := true
	if rawConfirm, hasConfirm := raw["confirm"]; hasConfirm {
		b, ok := rawConfirm.(bool)
		if !ok {
			emitWarn(warn, fmt.Sprintf("[oscommands] Skipping custom command %q: confirm must be a boolean", id))
			return CustomCommand{}, false
		}
		confirm = b
	}

	timeout := DefaultCustomCommandTimeout
	if rawTimeout, hasTimeout := raw["timeoutMs"]; hasTimeout {
		ms, ok := rawTimeout.(float64)
		if !ok || math.IsNaN(ms) || math.IsInf(ms, 0) || ms <= 0 {
			emitWarn(warn, fmt.Sprintf("[oscommands] Skipping custom command %q: timeoutMs must be a positive number", id))
			return CustomCommand{}, false
		}
		d := time.Duration(math.Round(ms)) * time.Millisecond
		if d > MaxCustomCommandTimeout {
			d = MaxCustomCommandTimeout
		}
		timeout = d
	}

	seen[id] = struct{}{}
	return CustomCommand{
		ID:         id,
		Name:       name,
		Executable: executable,
		Args:       args,
		Confirm:    confirm,
		Timeout:    timeout,
	}, true
}

// LoadCustomCommandsFromFile reads and validates an opt-in custom-commands.json file.
// Missing files return an empty slice without warning. Malformed files or entries log warnings and are skipped.
func LoadCustomCommandsFromFile(filePath string, warn func(string)) []CustomCommand {
	if strings.TrimSpace(filePath) == "" {
		return []CustomCommand{}
	}
	data, err := os.ReadFile(filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []CustomCommand{}
		}
		emitWarn(warn, fmt.Sprintf("[oscommands] Failed to read %s: %v", CustomCommandsFilename, err))
		return []CustomCommand{}
	}

	var parsed any
	if err := json.Unmarshal(data, &parsed); err != nil {
		emitWarn(warn, fmt.Sprintf("[oscommands] Malformed JSON in %s: %v", CustomCommandsFilename, err))
		return []CustomCommand{}
	}

	var rawList []any
	switch v := parsed.(type) {
	case []any:
		rawList = v
	case map[string]any:
		if cmds, ok := v["commands"].([]any); ok {
			rawList = cmds
		} else {
			emitWarn(warn, fmt.Sprintf("[oscommands] Invalid %s: expected a JSON array or {\"commands\": [...]}", CustomCommandsFilename))
			return []CustomCommand{}
		}
	default:
		emitWarn(warn, fmt.Sprintf("[oscommands] Invalid %s: expected a JSON array or {\"commands\": [...]}", CustomCommandsFilename))
		return []CustomCommand{}
	}

	seen := make(map[string]struct{}, len(rawList))
	out := make([]CustomCommand, 0, len(rawList))
	for i, item := range rawList {
		if len(out) >= MaxCustomCommands {
			emitWarn(warn, fmt.Sprintf("[oscommands] Maximum of %d custom commands reached; ignoring remaining entries", MaxCustomCommands))
			break
		}
		obj, ok := item.(map[string]any)
		if !ok {
			emitWarn(warn, fmt.Sprintf("[oscommands] Skipping custom command at index %d: entry must be an object", i))
			continue
		}
		if validated, ok := validateCustomCommandEntry(obj, i, seen, warn); ok {
			out = append(out, validated)
		}
	}
	return out
}

func toPublicCustomCommandMeta(cmds []CustomCommand) []CustomCommandMeta {
	out := make([]CustomCommandMeta, 0, len(cmds))
	for _, cmd := range cmds {
		out = append(out, CustomCommandMeta{
			ID:      cmd.ID,
			Name:    cmd.Name,
			Confirm: cmd.Confirm,
		})
	}
	return out
}

// NormalizePreset validates fixed allowlisted preset identifiers.
func NormalizePreset(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case PresetLock:
		return PresetLock, true
	case PresetSleep:
		return PresetSleep, true
	case PresetDisplayOff:
		return PresetDisplayOff, true
	default:
		return "", false
	}
}

// ValidPresets returns a copy of all valid preset identifiers.
func ValidPresets() []string {
	out := make([]string, len(validPresets))
	copy(out, validPresets)
	return out
}

func (e *Executor) goos() string {
	if e != nil && strings.TrimSpace(e.GOOS) != "" {
		return e.GOOS
	}
	return runtime.GOOS
}

func (e *Executor) findBin(name string) (string, bool) {
	look := defaultLookPath
	if e != nil && e.LookPath != nil {
		look = e.LookPath
	}
	resolved, err := look(name)
	if err != nil || strings.TrimSpace(resolved) == "" {
		return "", false
	}
	return resolved, true
}

// ResolveCommandSpec returns the hardcoded OS-native binary and args for a preset.
func (e *Executor) ResolveCommandSpec(preset string) (CmdSpec, bool) {
	normalized, ok := NormalizePreset(preset)
	if !ok {
		return CmdSpec{}, false
	}

	switch e.goos() {
	case "darwin":
		switch normalized {
		case PresetLock:
			if p, ok := e.findBin(macCGSessionPath); ok {
				return CmdSpec{File: p, Args: []string{"-suspend"}}, true
			}
			if p, ok := e.findBin("osascript"); ok {
				return CmdSpec{File: p, Args: []string{"-e", macLockScript}}, true
			}
		case PresetSleep:
			if p, ok := e.findBin("pmset"); ok {
				return CmdSpec{File: p, Args: []string{"sleepnow"}}, true
			}
		case PresetDisplayOff:
			if p, ok := e.findBin("pmset"); ok {
				return CmdSpec{File: p, Args: []string{"displaysleepnow"}}, true
			}
		}
	case "windows":
		switch normalized {
		case PresetLock:
			if p, ok := e.findBin("rundll32.exe"); ok {
				return CmdSpec{File: p, Args: []string{"user32.dll,LockWorkStation"}}, true
			}
			if p, ok := e.findBin("rundll32"); ok {
				return CmdSpec{File: p, Args: []string{"user32.dll,LockWorkStation"}}, true
			}
		case PresetSleep:
			if p, ok := e.findBin("rundll32.exe"); ok {
				return CmdSpec{File: p, Args: []string{"powrprof.dll,SetSuspendState", "0,1,0"}}, true
			}
			if p, ok := e.findBin("rundll32"); ok {
				return CmdSpec{File: p, Args: []string{"powrprof.dll,SetSuspendState", "0,1,0"}}, true
			}
		case PresetDisplayOff:
			if p, ok := e.findBin("powershell.exe"); ok {
				return CmdSpec{
					File: p,
					Args: []string{"-NoProfile", "-NonInteractive", "-Command", winDisplayOffPS},
				}, true
			}
			if p, ok := e.findBin("powershell"); ok {
				return CmdSpec{
					File: p,
					Args: []string{"-NoProfile", "-NonInteractive", "-Command", winDisplayOffPS},
				}, true
			}
		}
	case "linux":
		switch normalized {
		case PresetLock:
			if p, ok := e.findBin("loginctl"); ok {
				return CmdSpec{File: p, Args: []string{"lock-session"}}, true
			}
			if p, ok := e.findBin("xdg-screensaver"); ok {
				return CmdSpec{File: p, Args: []string{"lock"}}, true
			}
			if p, ok := e.findBin("gnome-screensaver-command"); ok {
				return CmdSpec{File: p, Args: []string{"-l"}}, true
			}
			if p, ok := e.findBin("dm-tool"); ok {
				return CmdSpec{File: p, Args: []string{"lock"}}, true
			}
		case PresetSleep:
			if p, ok := e.findBin("systemctl"); ok {
				return CmdSpec{File: p, Args: []string{"suspend"}}, true
			}
			if p, ok := e.findBin("loginctl"); ok {
				return CmdSpec{File: p, Args: []string{"suspend"}}, true
			}
		case PresetDisplayOff:
			if p, ok := e.findBin("xset"); ok {
				return CmdSpec{File: p, Args: []string{"dpms", "force", "off"}}, true
			}
			if p, ok := e.findBin("hyprctl"); ok {
				return CmdSpec{File: p, Args: []string{"dispatch", "dpms", "off"}}, true
			}
			if p, ok := e.findBin("swaymsg"); ok {
				return CmdSpec{File: p, Args: []string{"output", "*", "dpms", "off"}}, true
			}
		}
	}

	return CmdSpec{}, false
}

// SupportedPresets returns the allowlisted presets supported on the host OS.
func (e *Executor) SupportedPresets() []string {
	supported := make([]string, 0, len(validPresets))
	for _, preset := range validPresets {
		if _, ok := e.ResolveCommandSpec(preset); ok {
			supported = append(supported, preset)
		}
	}
	return supported
}

// ExecutePreset runs the hardcoded OS command for the given preset without a shell.
func (e *Executor) ExecutePreset(ctx context.Context, rawPreset string) error {
	preset, ok := NormalizePreset(rawPreset)
	if !ok {
		return ErrInvalidPreset
	}
	spec, ok := e.ResolveCommandSpec(preset)
	if !ok {
		return ErrPresetUnsupported
	}
	timeout := DefaultCommandTimeout
	if e != nil && e.Timeout > 0 {
		timeout = e.Timeout
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	runner := defaultRunner
	if e != nil && e.Runner != nil {
		runner = e.Runner
	}
	if err := runner(runCtx, spec.File, spec.Args...); err != nil {
		return ErrExecutionFailed
	}
	return nil
}

// ReloadCustomCommands re-reads CustomCommandsPath and returns the read-only public metadata.
func (e *Executor) ReloadCustomCommands() []CustomCommandMeta {
	if e == nil {
		return []CustomCommandMeta{}
	}
	loaded := LoadCustomCommandsFromFile(e.CustomCommandsPath, e.Warn)
	byID := make(map[string]CustomCommand, len(loaded))
	for _, cmd := range loaded {
		byID[cmd.ID] = cmd
	}
	e.customMu.Lock()
	e.customCommands = loaded
	e.customByID = byID
	e.customMu.Unlock()
	return toPublicCustomCommandMeta(loaded)
}

// CustomCommands returns a copy of read-only metadata for all loaded custom commands.
func (e *Executor) CustomCommands() []CustomCommandMeta {
	if e == nil {
		return []CustomCommandMeta{}
	}
	e.customMu.RLock()
	cmds := e.customCommands
	e.customMu.RUnlock()
	return toPublicCustomCommandMeta(cmds)
}

// HasCustomCommand reports whether a custom command with the given ID is loaded.
func (e *Executor) HasCustomCommand(rawID string) bool {
	_, ok := e.lookupCustomCommand(rawID)
	return ok
}

func (e *Executor) lookupCustomCommand(rawID string) (CustomCommand, bool) {
	if e == nil {
		return CustomCommand{}, false
	}
	id, ok := NormalizeCustomCommandID(rawID)
	if !ok {
		return CustomCommand{}, false
	}
	e.customMu.RLock()
	cmd, found := e.customByID[id]
	e.customMu.RUnlock()
	return cmd, found
}

// ExecuteCustomCommand runs a configured custom command without a shell and returns its exit code.
func (e *Executor) ExecuteCustomCommand(ctx context.Context, rawID string) (CustomCommandResult, error) {
	cmd, ok := e.lookupCustomCommand(rawID)
	if !ok {
		return CustomCommandResult{}, ErrCustomCommandNotFound
	}

	timeout := cmd.Timeout
	if timeout <= 0 {
		timeout = DefaultCustomCommandTimeout
	}
	if timeout > MaxCustomCommandTimeout {
		timeout = MaxCustomCommandTimeout
	}

	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	runner := defaultCustomRunner
	if e != nil && e.CustomRunner != nil {
		runner = e.CustomRunner
	}

	argsCopy := make([]string, len(cmd.Args))
	copy(argsCopy, cmd.Args)

	exitCode, err := runner(runCtx, cmd.Executable, argsCopy...)
	executedAt := time.Now().UnixMilli()
	if err != nil {
		if errors.Is(err, ErrCommandTimeout) || errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return CustomCommandResult{
				Success:    false,
				CommandID:  cmd.ID,
				ExitCode:   -1,
				ExecutedAt: executedAt,
			}, ErrCommandTimeout
		}
		return CustomCommandResult{
			Success:    false,
			CommandID:  cmd.ID,
			ExitCode:   -1,
			ExecutedAt: executedAt,
		}, ErrExecutionFailed
	}

	return CustomCommandResult{
		Success:    exitCode == 0,
		CommandID:  cmd.ID,
		ExitCode:   exitCode,
		ExecutedAt: executedAt,
	}, nil
}
