package osmedia

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	MinPollInterval       = 2 * time.Second
	DefaultCommandTimeout = 3500 * time.Millisecond
)

// Capabilities describes available host media and volume controls.
type Capabilities struct {
	Media    bool   `json:"media"`
	Volume   bool   `json:"volume"`
	Platform string `json:"platform"`
}

// MediaState matches the shared Node/Go wire payload for media_state_update.
type MediaState struct {
	Enabled      bool         `json:"enabled"`
	Title        string       `json:"title"`
	Artist       string       `json:"artist"`
	Status       string       `json:"status"`
	Volume       *int         `json:"volume"`
	Muted        *bool        `json:"muted"`
	Capabilities Capabilities `json:"capabilities"`
	UpdatedAt    int64        `json:"updatedAt"`
}

// CommandError describes a structured media_error response.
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

// Runner executes an OS command with context timeout and returns stdout.
type Runner func(ctx context.Context, file string, args ...string) (string, error)

// LookPathFunc checks whether a binary exists on PATH.
type LookPathFunc func(file string) (string, error)

var rePactlPct = regexp.MustCompile(`(\d{1,3})\s*%`)

// ClampVolume clamps a finite float64 to an integer in [0, 100].
func ClampVolume(v float64) (int, bool) {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, false
	}
	rounded := int(math.Round(v))
	if rounded < 0 {
		rounded = 0
	} else if rounded > 100 {
		rounded = 100
	}
	return rounded, true
}

// NormalizeMediaAction validates allowlisted transport actions.
func NormalizeMediaAction(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "play", "pause", "play_pause", "next", "previous":
		return strings.ToLower(strings.TrimSpace(raw)), true
	default:
		return "", false
	}
}

// NormalizePlaybackStatus maps platform status strings to playing|paused|stopped|unknown.
func NormalizePlaybackStatus(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "playing", "4":
		return "playing"
	case "paused", "5":
		return "paused"
	case "stopped", "closed", "0", "1", "2", "3":
		return "stopped"
	default:
		return "unknown"
	}
}

// NodePlatformName maps Go's runtime.GOOS to the shared platform identifier.
func NodePlatformName(goos string) string {
	if goos == "windows" {
		return "win32"
	}
	return goos
}

// ProbeCapabilities inspects available OS media and volume binaries without throwing.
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
		hasOsascript := hasBin("osascript")
		hasNowPlaying := hasBin("nowplaying-cli")
		return Capabilities{Media: hasNowPlaying || hasOsascript, Volume: hasOsascript, Platform: "darwin"}
	case "linux":
		return Capabilities{
			Media:    hasBin("playerctl"),
			Volume:   hasBin("pactl"),
			Platform: "linux",
		}
	case "windows", "win32":
		ok := hasBin("powershell.exe") || hasBin("powershell")
		return Capabilities{Media: ok, Volume: ok, Platform: "win32"}
	default:
		return Capabilities{Media: false, Volume: false, Platform: NodePlatformName(goos)}
	}
}

func buildMacMediaTransportScript(verb string) string {
	return strings.Join([]string{
		`set targetApp to ""`,
		`if application "Spotify" is running then`,
		`  try`,
		`    tell application "Spotify"`,
		`      if (player state as string) is "playing" then set targetApp to "Spotify"`,
		`    end tell`,
		`  end try`,
		`end if`,
		`if targetApp is "" and application "Music" is running then`,
		`  try`,
		`    tell application "Music"`,
		`      if (player state as string) is "playing" then set targetApp to "Music"`,
		`    end tell`,
		`  end try`,
		`end if`,
		`if targetApp is "" and application "Spotify" is running then`,
		`  try`,
		`    tell application "Spotify"`,
		`      if (player state as string) is "paused" then set targetApp to "Spotify"`,
		`    end tell`,
		`  end try`,
		`end if`,
		`if targetApp is "" and application "Music" is running then`,
		`  try`,
		`    tell application "Music"`,
		`      if (player state as string) is "paused" then set targetApp to "Music"`,
		`    end tell`,
		`  end try`,
		`end if`,
		`if targetApp is "" and application "Spotify" is running then`,
		`  set targetApp to "Spotify"`,
		`else if targetApp is "" and application "Music" is running then`,
		`  set targetApp to "Music"`,
		`end if`,
		`if targetApp is "Spotify" then`,
		`  tell application "Spotify" to ` + verb,
		`else if targetApp is "Music" then`,
		`  tell application "Music" to ` + verb,
		`else`,
		`  error "NO_ACTIVE_PLAYER" number 1001`,
		`end if`,
	}, "\n")
}

var macMediaScripts = map[string]string{
	"play":       buildMacMediaTransportScript("play"),
	"pause":      buildMacMediaTransportScript("pause"),
	"play_pause": buildMacMediaTransportScript("playpause"),
	"next":       buildMacMediaTransportScript("next track"),
	"previous":   buildMacMediaTransportScript("previous track"),
}

var macMediaStateScript = strings.Join([]string{
	`set bestRank to 0`,
	"set bestLine to \"stopped\t\t\"",
	`if application "Spotify" is running then`,
	`  try`,
	`    tell application "Spotify"`,
	`      set st to player state as string`,
	`      set t to ""`,
	`      set a to ""`,
	`      try`,
	`        set t to name of current track as string`,
	`        set a to artist of current track as string`,
	`      end try`,
	`      set r to 1`,
	`      if st is "playing" then`,
	`        set r to 3`,
	`      else if st is "paused" then`,
	`        set r to 2`,
	`      end if`,
	`      if r > bestRank then`,
	`        set bestRank to r`,
	`        set bestLine to st & tab & t & tab & a`,
	`      end if`,
	`    end tell`,
	`  end try`,
	`end if`,
	`if bestRank < 3 and application "Music" is running then`,
	`  try`,
	`    tell application "Music"`,
	`      set st to player state as string`,
	`      set t to ""`,
	`      set a to ""`,
	`      try`,
	`        set t to name of current track as string`,
	`        set a to artist of current track as string`,
	`      end try`,
	`      set r to 1`,
	`      if st is "playing" then`,
	`        set r to 3`,
	`      else if st is "paused" then`,
	`        set r to 2`,
	`      end if`,
	`      if r > bestRank then`,
	`        set bestRank to r`,
	`        set bestLine to st & tab & t & tab & a`,
	`      end if`,
	`    end tell`,
	`  end try`,
	`end if`,
	`return bestLine`,
}, "\n")

var macNowPlayingAction = map[string]string{
	"play":       "play",
	"pause":      "pause",
	"play_pause": "togglePlayPause",
	"next":       "next",
	"previous":   "previous",
}

// BuildNowPlayingCommandArgs returns command args for macOS nowplaying-cli transport actions.
func BuildNowPlayingCommandArgs(action string) (CmdSpec, bool) {
	norm, ok := NormalizeMediaAction(action)
	if !ok {
		return CmdSpec{}, false
	}
	return CmdSpec{File: "nowplaying-cli", Args: []string{macNowPlayingAction[norm]}}, true
}

// BuildNowPlayingStateArgs returns command args for querying macOS Now Playing state.
func BuildNowPlayingStateArgs() CmdSpec {
	return CmdSpec{File: "nowplaying-cli", Args: []string{"get", "playbackRate", "title", "artist"}}
}

// ParseNowPlayingStateOutput parses 3-line output from `nowplaying-cli get playbackRate title artist`.
func ParseNowPlayingStateOutput(stdout string) (status, title, artist string, active bool) {
	if strings.TrimSpace(stdout) == "" {
		return "stopped", "", "", false
	}
	lines := strings.Split(strings.ReplaceAll(stdout, "\r\n", "\n"), "\n")
	cleanField := func(idx int) string {
		if idx >= len(lines) {
			return ""
		}
		trimmed := strings.TrimSpace(lines[idx])
		if trimmed == "" || strings.EqualFold(trimmed, "null") {
			return ""
		}
		return trimmed
	}
	rawRate := cleanField(0)
	title = truncateRunes(cleanField(1), 200)
	artist = truncateRunes(cleanField(2), 200)
	hasMetadata := title != "" || artist != ""
	if rawRate != "" {
		if rate, err := strconv.ParseFloat(rawRate, 64); err == nil {
			if rate > 0 {
				return "playing", title, artist, true
			}
			if rate == 0 && hasMetadata {
				return "paused", title, artist, true
			}
		}
	}
	if hasMetadata {
		return "paused", title, artist, true
	}
	return "stopped", "", "", false
}

const macVolumeStateScript = "set v to get volume settings\nreturn (output volume of v as string) & tab & (output muted of v as string)"

var linuxPlayerctlAction = map[string]string{
	"play":       "play",
	"pause":      "pause",
	"play_pause": "play-pause",
	"next":       "next",
	"previous":   "previous",
}

var winMediaMethods = map[string]string{
	"play":       "TryPlayAsync",
	"pause":      "TryPauseAsync",
	"play_pause": "TryTogglePlayPauseAsync",
	"next":       "TrySkipNextAsync",
	"previous":   "TrySkipPreviousAsync",
}

const winMediaStateScript = "$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]; " +
	"$mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult(); " +
	"$sess = $mgr.GetCurrentSession(); " +
	"if (-not $sess) { Write-Output \"stopped`t`t\"; exit 0 }; " +
	"$info = $sess.GetPlaybackInfo(); " +
	"$props = $sess.TryGetMediaPropertiesAsync().GetAwaiter().GetResult(); " +
	"$st = if ($info) { [string]$info.PlaybackStatus } else { \"unknown\" }; " +
	"$t = if ($props -and $props.Title) { ($props.Title -replace \"[`r`n`t]\", \" \") } else { \"\" }; " +
	"$a = if ($props -and $props.Artist) { ($props.Artist -replace \"[`r`n`t]\", \" \") } else { \"\" }; " +
	"Write-Output \"$st`t$t`t$a\""

const winAudioCSharp = `using System;
using System.Runtime.InteropServices;
public class AbAudio {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class DevEnum {}
  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator { int NotImpl(); int GetDefaultAudioEndpoint(int df, int role, out IMMDevice dev); }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice { int Activate(ref Guid id, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object iface); }
  [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioEndpointVolume {
    int _0(); int _1(); int _2(); int _3();
    int SetMasterVolumeLevelScalar(float level, Guid ctx);
    int _5(); int GetMasterVolumeLevelScalar(out float level);
    int _7(); int _8(); int _9(); int _10();
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool muted, Guid ctx);
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool muted);
  }
  static IAudioEndpointVolume Ep() {
    var en = (IMMDeviceEnumerator)(new DevEnum());
    IMMDevice dev; en.GetDefaultAudioEndpoint(0, 1, out dev);
    var iid = typeof(IAudioEndpointVolume).GUID;
    object o; dev.Activate(ref iid, 23, IntPtr.Zero, out o);
    return (IAudioEndpointVolume)o;
  }
  public static string Get() { var e = Ep(); float v; bool m; e.GetMasterVolumeLevelScalar(out v); e.GetMute(out m); return ((int)Math.Round(v * 100f)) + "\t" + (m ? "true" : "false"); }
  public static void SetVol(int pct) { Ep().SetMasterVolumeLevelScalar(Math.Max(0, Math.Min(100, pct)) / 100f, Guid.Empty); }
  public static void SetMute(bool m) { Ep().SetMute(m, Guid.Empty); }
  public static void ToggleMute() { var e = Ep(); bool m; e.GetMute(out m); e.SetMute(!m, Guid.Empty); }
}`

func buildWinAudioScript(callExpr string) string {
	return "Add-Type -TypeDefinition @'\n" + winAudioCSharp + "\n'@; " + callExpr
}

// BuildMediaCommandArgs returns fixed allowlisted command args for a media transport action.
func BuildMediaCommandArgs(goos string, action string) (CmdSpec, bool) {
	norm, ok := NormalizeMediaAction(action)
	if !ok {
		return CmdSpec{}, false
	}
	switch goos {
	case "darwin":
		return CmdSpec{File: "osascript", Args: []string{"-e", macMediaScripts[norm]}}, true
	case "linux":
		return CmdSpec{File: "playerctl", Args: []string{linuxPlayerctlAction[norm]}}, true
	case "windows", "win32":
		method := winMediaMethods[norm]
		script := "$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]; " +
			"$mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult(); " +
			"$sess = $mgr.GetCurrentSession(); " +
			fmt.Sprintf("if ($sess) { $null = $sess.%s().GetAwaiter().GetResult() } else { [Console]::Error.WriteLine(\"NO_ACTIVE_PLAYER\"); exit 3 }", method)
		return CmdSpec{
			File: "powershell.exe",
			Args: []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script},
		}, true
	default:
		return CmdSpec{}, false
	}
}

// BuildVolumeSetArgs returns fixed allowlisted command args for setting volume (clamped 0..100).
func BuildVolumeSetArgs(goos string, rawVolume float64) (CmdSpec, bool) {
	clamped, ok := ClampVolume(rawVolume)
	if !ok {
		return CmdSpec{}, false
	}
	switch goos {
	case "darwin":
		return CmdSpec{File: "osascript", Args: []string{"-e", fmt.Sprintf("set volume output volume %d", clamped)}}, true
	case "linux":
		return CmdSpec{File: "pactl", Args: []string{"set-sink-volume", "@DEFAULT_SINK@", fmt.Sprintf("%d%%", clamped)}}, true
	case "windows", "win32":
		return CmdSpec{
			File: "powershell.exe",
			Args: []string{
				"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
				buildWinAudioScript(fmt.Sprintf("[AbAudio]::SetVol(%d)", clamped)),
			},
		}, true
	default:
		return CmdSpec{}, false
	}
}

// BuildVolumeMuteArgs returns fixed allowlisted command args for setting or toggling mute.
func BuildVolumeMuteArgs(goos string, muted *bool) (CmdSpec, bool) {
	switch goos {
	case "darwin":
		script := "set volume output muted (not (output muted of (get volume settings)))"
		if muted != nil {
			if *muted {
				script = "set volume output muted true"
			} else {
				script = "set volume output muted false"
			}
		}
		return CmdSpec{File: "osascript", Args: []string{"-e", script}}, true
	case "linux":
		arg := "toggle"
		if muted != nil {
			if *muted {
				arg = "1"
			} else {
				arg = "0"
			}
		}
		return CmdSpec{File: "pactl", Args: []string{"set-sink-mute", "@DEFAULT_SINK@", arg}}, true
	case "windows", "win32":
		callExpr := "[AbAudio]::ToggleMute()"
		if muted != nil {
			if *muted {
				callExpr = "[AbAudio]::SetMute($true)"
			} else {
				callExpr = "[AbAudio]::SetMute($false)"
			}
		}
		return CmdSpec{
			File: "powershell.exe",
			Args: []string{
				"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
				buildWinAudioScript(callExpr),
			},
		}, true
	default:
		return CmdSpec{}, false
	}
}

// BuildMediaStateArgs returns fixed allowlisted command args for reading media metadata.
func BuildMediaStateArgs(goos string) (CmdSpec, bool) {
	switch goos {
	case "darwin":
		return CmdSpec{File: "osascript", Args: []string{"-e", macMediaStateScript}}, true
	case "linux":
		return CmdSpec{File: "playerctl", Args: []string{"metadata", "--format", "{{status}}\t{{title}}\t{{artist}}"}}, true
	case "windows", "win32":
		return CmdSpec{
			File: "powershell.exe",
			Args: []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", winMediaStateScript},
		}, true
	default:
		return CmdSpec{}, false
	}
}

// BuildVolumeStateArgs returns fixed allowlisted commands for reading host volume & mute.
func BuildVolumeStateArgs(goos string) []CmdSpec {
	switch goos {
	case "darwin":
		return []CmdSpec{{File: "osascript", Args: []string{"-e", macVolumeStateScript}}}
	case "linux":
		return []CmdSpec{
			{File: "pactl", Args: []string{"get-sink-volume", "@DEFAULT_SINK@"}},
			{File: "pactl", Args: []string{"get-sink-mute", "@DEFAULT_SINK@"}},
		}
	case "windows", "win32":
		return []CmdSpec{{
			File: "powershell.exe",
			Args: []string{
				"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
				buildWinAudioScript("Write-Output ([AbAudio]::Get())"),
			},
		}}
	default:
		return nil
	}
}

// ParseMediaStateOutput parses a tab-separated "status\ttitle\tartist" line.
func ParseMediaStateOutput(stdout string) (status, title, artist string) {
	trimmed := strings.TrimSpace(stdout)
	if trimmed == "" {
		return "stopped", "", ""
	}
	firstLine := strings.Split(strings.ReplaceAll(stdout, "\r\n", "\n"), "\n")[0]
	parts := strings.Split(firstLine, "\t")
	status = NormalizePlaybackStatus(parts[0])
	if len(parts) > 1 {
		title = truncateRunes(strings.TrimSpace(parts[1]), 200)
	}
	if len(parts) > 2 {
		artist = truncateRunes(strings.TrimSpace(parts[2]), 200)
	}
	return status, title, artist
}

// ParseTabVolumeOutput parses a tab-separated "<volume>\t<muted>" line.
func ParseTabVolumeOutput(stdout string) (*int, *bool) {
	trimmed := strings.TrimSpace(stdout)
	if trimmed == "" {
		return nil, nil
	}
	firstLine := strings.Split(strings.ReplaceAll(trimmed, "\r\n", "\n"), "\n")[0]
	parts := strings.Split(firstLine, "\t")
	var volPtr *int
	var mutePtr *bool
	if len(parts) > 0 {
		if f, err := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64); err == nil {
			if clamped, ok := ClampVolume(f); ok {
				volPtr = &clamped
			}
		}
	}
	if len(parts) > 1 {
		switch strings.ToLower(strings.TrimSpace(parts[1])) {
		case "true", "yes", "1":
			b := true
			mutePtr = &b
		case "false", "no", "0":
			b := false
			mutePtr = &b
		}
	}
	return volPtr, mutePtr
}

// ParsePactlVolumeOutput extracts the first percentage from pactl get-sink-volume output.
func ParsePactlVolumeOutput(stdout string) *int {
	m := rePactlPct.FindStringSubmatch(stdout)
	if len(m) < 2 {
		return nil
	}
	n, err := strconv.Atoi(m[1])
	if err != nil {
		return nil
	}
	clamped, ok := ClampVolume(float64(n))
	if !ok {
		return nil
	}
	return &clamped
}

// ParsePactlMuteOutput parses "Mute: yes" / "Mute: no".
func ParsePactlMuteOutput(stdout string) *bool {
	lower := strings.ToLower(stdout)
	if strings.Contains(lower, "yes") {
		b := true
		return &b
	}
	if strings.Contains(lower, "no") {
		b := false
		return &b
	}
	return nil
}

func truncateRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max])
}

func defaultRunner(ctx context.Context, file string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, file, args...)
	configureHiddenProcess(cmd)
	out, err := cmd.Output()
	return string(out), err
}

func isNoActivePlayerError(goos string, err error, output string) bool {
	var cmdErr *CommandError
	if errors.As(err, &cmdErr) {
		if strings.EqualFold(cmdErr.Code, "NO_ACTIVE_PLAYER") || strings.EqualFold(cmdErr.Reason, "no_active_player") {
			return true
		}
	}
	var b strings.Builder
	b.WriteString(output)
	if err != nil {
		b.WriteByte('\n')
		b.WriteString(err.Error())
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && len(exitErr.Stderr) > 0 {
			b.WriteByte('\n')
			b.Write(exitErr.Stderr)
		}
	}
	combined := strings.ToLower(b.String())
	if strings.Contains(combined, "no_active_player") || strings.Contains(combined, "no active media player") {
		return true
	}
	if goos == "linux" && (strings.Contains(combined, "no players found") ||
		strings.Contains(combined, "no player could handle this command") ||
		strings.Contains(combined, "no players were found")) {
		return true
	}
	return false
}

func newNoActivePlayerError() *CommandError {
	return &CommandError{
		Code:    "NO_ACTIVE_PLAYER",
		Reason:  "no_active_player",
		Message: "No active media player found",
	}
}

// Config configures a Controller.
type Config struct {
	GOOS                    string
	LookPath                LookPathFunc
	Runner                  Runner
	WinWorkerFactory        WinWorkerFactory
	WinWorkerInitialBackoff time.Duration
	WinWorkerMaxBackoff     time.Duration
	Timeout                 time.Duration
	Now                     func() time.Time
}

// Controller executes OS media and volume operations safely.
type Controller struct {
	goos          string
	caps          Capabilities
	hasNowPlaying bool
	hasOsascript  bool
	runner        Runner
	winWorker     *winWorkerManager
	timeout       time.Duration
	now           func() time.Time
}

// New creates a new OS media Controller.
func New(cfg Config) *Controller {
	goos := cfg.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	lookPath := cfg.LookPath
	if lookPath == nil {
		lookPath = exec.LookPath
	}
	hasBin := func(name string) bool {
		_, err := lookPath(name)
		return err == nil
	}
	runner := cfg.Runner
	if runner == nil {
		runner = defaultRunner
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = DefaultCommandTimeout
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	caps := ProbeCapabilities(goos, lookPath)

	var winWorker *winWorkerManager
	if (goos == "windows" || goos == "win32") && (caps.Media || caps.Volume) {
		if cfg.WinWorkerFactory != nil || cfg.Runner == nil {
			psBin := "powershell.exe"
			if !hasBin("powershell.exe") && hasBin("powershell") {
				psBin = "powershell"
			}
			winWorker = newWinWorkerManager(winWorkerConfig{
				binary:         psBin,
				factory:        cfg.WinWorkerFactory,
				timeout:        timeout,
				now:            nowFn,
				initialBackoff: cfg.WinWorkerInitialBackoff,
				maxBackoff:     cfg.WinWorkerMaxBackoff,
			})
		}
	}

	return &Controller{
		goos:          goos,
		caps:          caps,
		hasNowPlaying: goos == "darwin" && hasBin("nowplaying-cli"),
		hasOsascript:  goos == "darwin" && hasBin("osascript"),
		runner:        runner,
		winWorker:     winWorker,
		timeout:       timeout,
		now:           nowFn,
	}
}

// Stop shuts down any persistent background worker process.
func (c *Controller) Stop() {
	if c.winWorker != nil {
		c.winWorker.Stop()
	}
}

// HasRunningWorker reports whether a persistent Windows worker process is currently running.
func (c *Controller) HasRunningWorker() bool {
	return c.winWorker != nil && c.winWorker.IsRunning()
}

func (c *Controller) Capabilities() Capabilities {
	return c.caps
}

func (c *Controller) DisabledState() MediaState {
	return MediaState{
		Enabled:      false,
		Title:        "",
		Artist:       "",
		Status:       "stopped",
		Volume:       nil,
		Muted:        nil,
		Capabilities: c.caps,
		UpdatedAt:    c.now().UnixMilli(),
	}
}

func (c *Controller) ReadState(ctx context.Context, enabled bool) MediaState {
	if !enabled {
		return c.DisabledState()
	}
	st := MediaState{
		Enabled:      true,
		Status:       "stopped",
		Capabilities: c.caps,
		UpdatedAt:    c.now().UnixMilli(),
	}
	if c.winWorker != nil {
		resp, err := c.winWorker.Send(ctx, winWorkerRequest{Op: "state"})
		if err == nil && resp.OK {
			if c.caps.Media {
				st.Status = NormalizePlaybackStatus(resp.Status)
				st.Title = truncateRunes(strings.TrimSpace(resp.Title), 200)
				st.Artist = truncateRunes(strings.TrimSpace(resp.Artist), 200)
			}
			if c.caps.Volume {
				if resp.Volume != nil {
					if clamped, ok := ClampVolume(float64(*resp.Volume)); ok {
						st.Volume = &clamped
					}
				}
				if resp.Muted != nil {
					b := *resp.Muted
					st.Muted = &b
				}
			}
		}
		st.UpdatedAt = c.now().UnixMilli()
		return st
	}
	if c.caps.Media {
		if c.goos == "darwin" && c.hasNowPlaying {
			npSpec := BuildNowPlayingStateArgs()
			cmdCtx, cancel := context.WithTimeout(ctx, c.timeout)
			out, err := c.runner(cmdCtx, npSpec.File, npSpec.Args...)
			cancel()
			if err == nil {
				st.Status, st.Title, st.Artist, _ = ParseNowPlayingStateOutput(out)
			} else if c.hasOsascript {
				if spec, ok := BuildMediaStateArgs(c.goos); ok {
					fbCtx, fbCancel := context.WithTimeout(ctx, c.timeout)
					fbOut, fbErr := c.runner(fbCtx, spec.File, spec.Args...)
					fbCancel()
					if fbErr == nil {
						st.Status, st.Title, st.Artist = ParseMediaStateOutput(fbOut)
					}
				}
			}
		} else if spec, ok := BuildMediaStateArgs(c.goos); ok {
			cmdCtx, cancel := context.WithTimeout(ctx, c.timeout)
			out, err := c.runner(cmdCtx, spec.File, spec.Args...)
			cancel()
			if err == nil {
				st.Status, st.Title, st.Artist = ParseMediaStateOutput(out)
			}
		}
	}
	if c.caps.Volume {
		specs := BuildVolumeStateArgs(c.goos)
		if c.goos == "linux" && len(specs) == 2 {
			cmdCtx1, cancel1 := context.WithTimeout(ctx, c.timeout)
			volOut, err1 := c.runner(cmdCtx1, specs[0].File, specs[0].Args...)
			cancel1()
			if err1 == nil {
				st.Volume = ParsePactlVolumeOutput(volOut)
			}
			cmdCtx2, cancel2 := context.WithTimeout(ctx, c.timeout)
			muteOut, err2 := c.runner(cmdCtx2, specs[1].File, specs[1].Args...)
			cancel2()
			if err2 == nil {
				st.Muted = ParsePactlMuteOutput(muteOut)
			}
		} else if len(specs) >= 1 {
			cmdCtx, cancel := context.WithTimeout(ctx, c.timeout)
			out, err := c.runner(cmdCtx, specs[0].File, specs[0].Args...)
			cancel()
			if err == nil {
				st.Volume, st.Muted = ParseTabVolumeOutput(out)
			}
		}
	}
	st.UpdatedAt = c.now().UnixMilli()
	return st
}

func (c *Controller) ExecuteMediaCommand(ctx context.Context, action string) (MediaState, *CommandError) {
	norm, ok := NormalizeMediaAction(action)
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_action",
			Message: "Unsupported media command action",
		}
	}
	if !c.caps.Media {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Media playback control is unavailable on this host",
		}
	}
	if c.winWorker != nil {
		resp, err := c.winWorker.Send(ctx, winWorkerRequest{Op: "media", Action: norm})
		if err != nil {
			if isNoActivePlayerError(c.goos, err, "") {
				return MediaState{}, newNoActivePlayerError()
			}
			return MediaState{}, &CommandError{
				Code:    "EXECUTION_FAILED",
				Reason:  "execution_failed",
				Message: "Failed to execute host media command",
			}
		}
		if !resp.OK {
			if strings.EqualFold(resp.Code, "NO_ACTIVE_PLAYER") || strings.EqualFold(resp.Reason, "no_active_player") {
				return MediaState{}, newNoActivePlayerError()
			}
			code := resp.Code
			if code == "" {
				code = "EXECUTION_FAILED"
			}
			reason := resp.Reason
			if reason == "" {
				reason = "execution_failed"
			}
			msg := resp.Message
			if msg == "" {
				msg = "Failed to execute host media command"
			}
			return MediaState{}, &CommandError{Code: code, Reason: reason, Message: msg}
		}
		return c.ReadState(ctx, true), nil
	}

	if c.goos == "darwin" && c.hasNowPlaying {
		npStateSpec := BuildNowPlayingStateArgs()
		stCtx, stCancel := context.WithTimeout(ctx, c.timeout)
		npOut, npErr := c.runner(stCtx, npStateSpec.File, npStateSpec.Args...)
		stCancel()
		if npErr == nil {
			_, _, _, active := ParseNowPlayingStateOutput(npOut)
			if active {
				if npCmd, ok := BuildNowPlayingCommandArgs(norm); ok {
					cmdCtx, cancel := context.WithTimeout(ctx, c.timeout)
					out, err := c.runner(cmdCtx, npCmd.File, npCmd.Args...)
					cancel()
					if err == nil {
						if isNoActivePlayerError(c.goos, nil, out) {
							return MediaState{}, newNoActivePlayerError()
						}
						return c.ReadState(ctx, true), nil
					}
					if isNoActivePlayerError(c.goos, err, out) {
						return MediaState{}, newNoActivePlayerError()
					}
					if !c.hasOsascript {
						return MediaState{}, &CommandError{
							Code:    "EXECUTION_FAILED",
							Reason:  "execution_failed",
							Message: "Failed to execute host media command",
						}
					}
				}
			} else if !c.hasOsascript {
				return MediaState{}, newNoActivePlayerError()
			}
		} else if !c.hasOsascript {
			if isNoActivePlayerError(c.goos, npErr, npOut) {
				return MediaState{}, newNoActivePlayerError()
			}
			return MediaState{}, &CommandError{
				Code:    "EXECUTION_FAILED",
				Reason:  "execution_failed",
				Message: "Failed to execute host media command",
			}
		}
		// Fall through to osascript when available and nowplaying-cli was idle or failed.
	}

	spec, ok := BuildMediaCommandArgs(c.goos, norm)
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Media playback control is unavailable on this host",
		}
	}
	cmdCtx, cancel := context.WithTimeout(ctx, c.timeout)
	out, err := c.runner(cmdCtx, spec.File, spec.Args...)
	cancel()
	if err != nil {
		if isNoActivePlayerError(c.goos, err, out) {
			return MediaState{}, newNoActivePlayerError()
		}
		return MediaState{}, &CommandError{
			Code:    "EXECUTION_FAILED",
			Reason:  "execution_failed",
			Message: "Failed to execute host media command",
		}
	}
	if isNoActivePlayerError(c.goos, nil, out) {
		return MediaState{}, newNoActivePlayerError()
	}
	return c.ReadState(ctx, true), nil
}

func (c *Controller) SetVolume(ctx context.Context, rawVolume float64) (MediaState, *CommandError) {
	clamped, ok := ClampVolume(rawVolume)
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_volume",
			Message: "Volume must be a number between 0 and 100",
		}
	}
	if !c.caps.Volume {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Volume control is unavailable on this host",
		}
	}
	if c.winWorker != nil {
		vol := clamped
		resp, err := c.winWorker.Send(ctx, winWorkerRequest{Op: "volume_set", Volume: &vol})
		if err != nil || !resp.OK {
			code := "EXECUTION_FAILED"
			reason := "execution_failed"
			msg := "Failed to update host volume"
			if err == nil {
				if resp.Code != "" {
					code = resp.Code
				}
				if resp.Reason != "" {
					reason = resp.Reason
				}
				if resp.Message != "" {
					msg = resp.Message
				}
			}
			return MediaState{}, &CommandError{Code: code, Reason: reason, Message: msg}
		}
		return c.ReadState(ctx, true), nil
	}
	spec, ok := BuildVolumeSetArgs(c.goos, float64(clamped))
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Volume control is unavailable on this host",
		}
	}
	cmdCtx, cancel := context.WithTimeout(ctx, c.timeout)
	_, err := c.runner(cmdCtx, spec.File, spec.Args...)
	cancel()
	if err != nil {
		return MediaState{}, &CommandError{
			Code:    "EXECUTION_FAILED",
			Reason:  "execution_failed",
			Message: "Failed to update host volume",
		}
	}
	return c.ReadState(ctx, true), nil
}

func (c *Controller) SetMute(ctx context.Context, muted *bool) (MediaState, *CommandError) {
	if !c.caps.Volume {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Volume mute control is unavailable on this host",
		}
	}
	if c.winWorker != nil {
		resp, err := c.winWorker.Send(ctx, winWorkerRequest{Op: "volume_mute", Muted: muted})
		if err != nil || !resp.OK {
			code := "EXECUTION_FAILED"
			reason := "execution_failed"
			msg := "Failed to toggle host mute"
			if err == nil {
				if resp.Code != "" {
					code = resp.Code
				}
				if resp.Reason != "" {
					reason = resp.Reason
				}
				if resp.Message != "" {
					msg = resp.Message
				}
			}
			return MediaState{}, &CommandError{Code: code, Reason: reason, Message: msg}
		}
		return c.ReadState(ctx, true), nil
	}
	spec, ok := BuildVolumeMuteArgs(c.goos, muted)
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Volume mute control is unavailable on this host",
		}
	}
	cmdCtx, cancel := context.WithTimeout(ctx, c.timeout)
	_, err := c.runner(cmdCtx, spec.File, spec.Args...)
	cancel()
	if err != nil {
		return MediaState{}, &CommandError{
			Code:    "EXECUTION_FAILED",
			Reason:  "execution_failed",
			Message: "Failed to toggle host mute",
		}
	}
	return c.ReadState(ctx, true), nil
}

// StateSignature returns a comparable signature ignoring UpdatedAt.
func StateSignature(st MediaState) string {
	type sig struct {
		Enabled bool         `json:"enabled"`
		Title   string       `json:"title"`
		Artist  string       `json:"artist"`
		Status  string       `json:"status"`
		Volume  *int         `json:"volume"`
		Muted   *bool        `json:"muted"`
		Caps    Capabilities `json:"capabilities"`
	}
	raw, _ := json.Marshal(sig{
		Enabled: st.Enabled,
		Title:   st.Title,
		Artist:  st.Artist,
		Status:  st.Status,
		Volume:  st.Volume,
		Muted:   st.Muted,
		Caps:    st.Capabilities,
	})
	return string(raw)
}

// PollerConfig configures a throttled host media state poller.
type PollerConfig struct {
	Controller   *Controller
	IsEnabled    func() bool
	HasClients   func() bool
	OnUpdate     func(MediaState)
	PollInterval time.Duration
}

// Poller polls host media/volume state only when enabled and peers are connected.
type Poller struct {
	ctrl     *Controller
	enabled  func() bool
	clients  func() bool
	onUpdate func(MediaState)
	interval time.Duration

	mu      sync.Mutex
	lastSig string
	wakeCh  chan struct{}
	cancel  context.CancelFunc
	done    chan struct{}
	started bool
}

// NewPoller creates a throttled Poller enforcing MinPollInterval (2s).
func NewPoller(cfg PollerConfig) *Poller {
	interval := cfg.PollInterval
	if interval < MinPollInterval {
		interval = MinPollInterval
	}
	return &Poller{
		ctrl:     cfg.Controller,
		enabled:  cfg.IsEnabled,
		clients:  cfg.HasClients,
		onUpdate: cfg.OnUpdate,
		interval: interval,
		wakeCh:   make(chan struct{}, 1),
	}
}

func (p *Poller) EffectiveInterval() time.Duration {
	return p.interval
}

func (p *Poller) RecordBroadcastState(st MediaState) {
	p.mu.Lock()
	p.lastSig = StateSignature(st)
	p.mu.Unlock()
}

func (p *Poller) NotifyStateChanged() {
	select {
	case p.wakeCh <- struct{}{}:
	default:
	}
}

func (p *Poller) Start(parent context.Context) {
	p.mu.Lock()
	if p.started {
		p.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(parent)
	p.cancel = cancel
	p.done = make(chan struct{})
	p.started = true
	p.mu.Unlock()

	go p.loop(ctx)
}

func (p *Poller) Stop() {
	p.mu.Lock()
	if !p.started {
		p.mu.Unlock()
		return
	}
	cancel := p.cancel
	done := p.done
	p.started = false
	p.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
	if p.ctrl != nil {
		p.ctrl.Stop()
	}
}

func (p *Poller) shouldPoll() bool {
	if p.ctrl == nil || p.enabled == nil || p.clients == nil {
		return false
	}
	if !p.enabled() || !p.clients() {
		return false
	}
	caps := p.ctrl.Capabilities()
	return caps.Media || caps.Volume
}

func (p *Poller) emitIfChanged(st MediaState) {
	sig := StateSignature(st)
	p.mu.Lock()
	changed := sig != p.lastSig
	if changed {
		p.lastSig = sig
	}
	p.mu.Unlock()
	if changed && p.onUpdate != nil {
		p.onUpdate(st)
	}
}

func (p *Poller) loop(ctx context.Context) {
	defer close(p.done)
	var timer *time.Timer
	stopTimer := func() {
		if timer != nil {
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer = nil
		}
	}
	defer stopTimer()

	pollOnce := func() {
		if p.ctrl == nil || p.enabled == nil || p.clients == nil {
			return
		}
		if !p.enabled() {
			stopTimer()
			p.ctrl.Stop()
			p.mu.Lock()
			hadSig := p.lastSig != ""
			p.mu.Unlock()
			if p.clients() && hadSig {
				p.emitIfChanged(p.ctrl.DisabledState())
			}
			return
		}
		if !p.clients() {
			stopTimer()
			p.ctrl.Stop()
			return
		}
		if !p.shouldPoll() {
			stopTimer()
			p.ctrl.Stop()
			p.emitIfChanged(MediaState{
				Enabled:      true,
				Status:       "stopped",
				Capabilities: p.ctrl.Capabilities(),
				UpdatedAt:    time.Now().UnixMilli(),
			})
			return
		}
		st := p.ctrl.ReadState(ctx, true)
		if ctx.Err() == nil && p.enabled() {
			p.emitIfChanged(st)
		}
		if p.shouldPoll() {
			stopTimer()
			timer = time.NewTimer(p.interval)
		} else {
			p.ctrl.Stop()
		}
	}

	pollOnce()
	for {
		var timerCh <-chan time.Time
		if timer != nil {
			timerCh = timer.C
		}
		select {
		case <-ctx.Done():
			return
		case <-p.wakeCh:
			pollOnce()
		case <-timerCh:
			timer = nil
			pollOnce()
		}
	}
}
