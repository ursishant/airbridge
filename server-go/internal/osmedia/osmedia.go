package osmedia

import (
	"context"
	"encoding/json"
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
	PositionMs   *int64       `json:"positionMs"`
	DurationMs   *int64       `json:"durationMs"`
	CanSeek      bool         `json:"canSeek"`
	ActivePlayer *string      `json:"activePlayer"`
	Players      []string     `json:"players"`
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

// NormalizeSeekPositionMs validates a non-negative finite millisecond position.
func NormalizeSeekPositionMs(v float64) (int64, bool) {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0, false
	}
	return int64(math.Round(v)), true
}

// NormalizePlayerID trims and validates a player identifier without control characters.
func NormalizePlayerID(raw string) (string, bool) {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" || len([]rune(cleaned)) > 200 {
		return "", false
	}
	if strings.ContainsAny(cleaned, "\r\n\x00") {
		return "", false
	}
	return cleaned, true
}

func formatSeekSeconds(positionMs int64) string {
	if positionMs%1000 == 0 {
		return strconv.FormatInt(positionMs/1000, 10)
	}
	s := strconv.FormatFloat(float64(positionMs)/1000.0, 'f', 3, 64)
	s = strings.TrimRight(s, "0")
	s = strings.TrimRight(s, ".")
	return s
}

func escapePowerShellSingleQuoted(s string) string {
	return strings.ReplaceAll(s, "'", "''")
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
		ok := hasBin("osascript")
		return Capabilities{Media: ok, Volume: ok, Platform: "darwin"}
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

var macAllowlistedPlayers = map[string]bool{
	"Spotify": true,
	"Music":   true,
}

var macActionVerbs = map[string]string{
	"play":       "play",
	"pause":      "pause",
	"play_pause": "playpause",
	"next":       "next track",
	"previous":   "previous track",
}

var macMediaScripts = map[string]string{
	"play":       "if application \"Spotify\" is running then\ntell application \"Spotify\" to play\nelse if application \"Music\" is running then\ntell application \"Music\" to play\nend if",
	"pause":      "if application \"Spotify\" is running then\ntell application \"Spotify\" to pause\nelse if application \"Music\" is running then\ntell application \"Music\" to pause\nend if",
	"play_pause": "if application \"Spotify\" is running then\ntell application \"Spotify\" to playpause\nelse if application \"Music\" is running then\ntell application \"Music\" to playpause\nend if",
	"next":       "if application \"Spotify\" is running then\ntell application \"Spotify\" to next track\nelse if application \"Music\" is running then\ntell application \"Music\" to next track\nend if",
	"previous":   "if application \"Spotify\" is running then\ntell application \"Spotify\" to previous track\nelse if application \"Music\" is running then\ntell application \"Music\" to previous track\nend if",
}

const macListPlayersScript = "set out to \"\"\n" +
	"if application \"Spotify\" is running then set out to out & \"Spotify\" & linefeed\n" +
	"if application \"Music\" is running then set out to out & \"Music\" & linefeed\n" +
	"return out"

func buildMacPlayerStateBlock(appName string, durationInMs bool) string {
	durExpr := "set durMs to (round (durVal * 1000)) as string"
	if durationInMs {
		durExpr = "set durMs to (round durVal) as string"
	}
	return fmt.Sprintf("  tell application %q\n", appName) +
		"    set st to player state as string\n" +
		"    set t to \"\"\n" +
		"    set a to \"\"\n" +
		"    set posMs to \"\"\n" +
		"    set durMs to \"\"\n" +
		"    set canSeek to \"false\"\n" +
		"    try\n" +
		"      set t to name of current track as string\n" +
		"      set a to artist of current track as string\n" +
		"    end try\n" +
		"    try\n" +
		"      set posVal to player position\n" +
		"      if posVal >= 0 then set posMs to (round (posVal * 1000)) as string\n" +
		"    end try\n" +
		"    try\n" +
		"      set durVal to duration of current track\n" +
		"      if durVal > 0 then\n" +
		"        " + durExpr + "\n" +
		"        set canSeek to \"true\"\n" +
		"      end if\n" +
		"    end try\n" +
		"    return st & tab & t & tab & a & tab & posMs & tab & durMs & tab & canSeek\n" +
		"  end tell"
}

var macMediaStateScript = "if application \"Spotify\" is running then\n" +
	buildMacPlayerStateBlock("Spotify", true) + "\n" +
	"else if application \"Music\" is running then\n" +
	buildMacPlayerStateBlock("Music", false) + "\n" +
	"else\n" +
	"  return \"stopped\t\t\t\t\tfalse\"\n" +
	"end if"

func buildMacMediaStateScript(player string) string {
	switch player {
	case "Spotify":
		return "if application \"Spotify\" is running then\n" +
			buildMacPlayerStateBlock("Spotify", true) + "\n" +
			"else\n" +
			"  return \"stopped\t\t\t\t\tfalse\"\n" +
			"end if"
	case "Music":
		return "if application \"Music\" is running then\n" +
			buildMacPlayerStateBlock("Music", false) + "\n" +
			"else\n" +
			"  return \"stopped\t\t\t\t\tfalse\"\n" +
			"end if"
	default:
		return macMediaStateScript
	}
}

func buildMacMediaCommandScript(action, player string) (string, bool) {
	verb, ok := macActionVerbs[action]
	if !ok {
		return "", false
	}
	if player != "" {
		if !macAllowlistedPlayers[player] {
			return "", false
		}
		return fmt.Sprintf("if application %q is running then\ntell application %q to %s\nend if", player, player, verb), true
	}
	s, ok := macMediaScripts[action]
	return s, ok
}

func buildMacMediaSeekScript(positionMs int64, player string) (string, bool) {
	seconds := formatSeekSeconds(positionMs)
	if player != "" {
		if !macAllowlistedPlayers[player] {
			return "", false
		}
		return fmt.Sprintf("if application %q is running then\ntell application %q to set player position to %s\nend if", player, player, seconds), true
	}
	return "if application \"Spotify\" is running then\n" +
		fmt.Sprintf("  tell application \"Spotify\" to set player position to %s\n", seconds) +
		"else if application \"Music\" is running then\n" +
		fmt.Sprintf("  tell application \"Music\" to set player position to %s\n", seconds) +
		"end if", true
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

func buildWinSessionSelector(player string) string {
	if player != "" {
		escaped := escapePowerShellSingleQuoted(player)
		return fmt.Sprintf("$target = '%s'; $sess = $mgr.GetSessions() | Where-Object { $_.SourceAppUserModelId -eq $target } | Select-Object -First 1", escaped)
	}
	return "$sess = $mgr.GetCurrentSession()"
}

const winListPlayersScript = "$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]; " +
	"$mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult(); " +
	"$cur = $mgr.GetCurrentSession(); " +
	"if ($cur -and $cur.SourceAppUserModelId) { Write-Output $cur.SourceAppUserModelId }; " +
	"$sessions = $mgr.GetSessions(); " +
	"if ($sessions) { foreach ($s in $sessions) { if ($s.SourceAppUserModelId) { Write-Output $s.SourceAppUserModelId } } }"

func buildWinMediaStateScript(player string) string {
	return "$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]; " +
		"$mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult(); " +
		buildWinSessionSelector(player) + "; " +
		"if (-not $sess) { Write-Output \"stopped`t`t`t`t`tfalse\"; exit 0 }; " +
		"$info = $sess.GetPlaybackInfo(); " +
		"$props = $sess.TryGetMediaPropertiesAsync().GetAwaiter().GetResult(); " +
		"$tl = $sess.GetTimelineProperties(); " +
		"$st = if ($info) { [string]$info.PlaybackStatus } else { \"unknown\" }; " +
		"$t = if ($props -and $props.Title) { ($props.Title -replace \"[`r`n`t]\", \" \") } else { \"\" }; " +
		"$a = if ($props -and $props.Artist) { ($props.Artist -replace \"[`r`n`t]\", \" \") } else { \"\" }; " +
		"$posMs = if ($tl) { [long][Math]::Max(0, [Math]::Round($tl.Position.TotalMilliseconds)) } else { \"\" }; " +
		"$durMs = if ($tl -and $tl.EndTime.TotalMilliseconds -gt 0) { [long][Math]::Round($tl.EndTime.TotalMilliseconds) } else { \"\" }; " +
		"$canSeek = if ($info -and $info.Controls -and $info.Controls.IsPlaybackPositionEnabled -and $durMs -ne \"\") { \"true\" } else { \"false\" }; " +
		"Write-Output \"$st`t$t`t$a`t$posMs`t$durMs`t$canSeek\""
}

func buildWinMediaSeekScript(positionMs int64, player string) string {
	ticks := positionMs * 10000
	return "$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]; " +
		"$mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult(); " +
		buildWinSessionSelector(player) + "; " +
		fmt.Sprintf("if ($sess) { $null = $sess.TryChangePlaybackPositionAsync([Int64]%d).GetAwaiter().GetResult() }", ticks)
}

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

// BuildListPlayersArgs returns fixed allowlisted command args for listing active media players.
func BuildListPlayersArgs(goos string) (CmdSpec, bool) {
	switch goos {
	case "darwin":
		return CmdSpec{File: "osascript", Args: []string{"-e", macListPlayersScript}}, true
	case "linux":
		return CmdSpec{File: "playerctl", Args: []string{"--list-all"}}, true
	case "windows", "win32":
		return CmdSpec{
			File: "powershell.exe",
			Args: []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", winListPlayersScript},
		}, true
	default:
		return CmdSpec{}, false
	}
}

// BuildMediaCommandArgs returns fixed allowlisted command args for a media transport action.
func BuildMediaCommandArgs(goos string, action string) (CmdSpec, bool) {
	return BuildMediaCommandArgsForPlayer(goos, action, "")
}

// BuildMediaCommandArgsForPlayer returns fixed allowlisted command args targeting an optional validated player.
func BuildMediaCommandArgsForPlayer(goos string, action string, player string) (CmdSpec, bool) {
	norm, ok := NormalizeMediaAction(action)
	if !ok {
		return CmdSpec{}, false
	}
	targetPlayer := ""
	if player != "" {
		var valid bool
		targetPlayer, valid = NormalizePlayerID(player)
		if !valid {
			return CmdSpec{}, false
		}
	}
	switch goos {
	case "darwin":
		script, ok := buildMacMediaCommandScript(norm, targetPlayer)
		if !ok {
			return CmdSpec{}, false
		}
		return CmdSpec{File: "osascript", Args: []string{"-e", script}}, true
	case "linux":
		if targetPlayer != "" {
			return CmdSpec{File: "playerctl", Args: []string{"--player", targetPlayer, linuxPlayerctlAction[norm]}}, true
		}
		return CmdSpec{File: "playerctl", Args: []string{linuxPlayerctlAction[norm]}}, true
	case "windows", "win32":
		method := winMediaMethods[norm]
		script := "$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]; " +
			"$mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult(); " +
			buildWinSessionSelector(targetPlayer) + "; " +
			fmt.Sprintf("if ($sess) { $null = $sess.%s().GetAwaiter().GetResult() }", method)
		return CmdSpec{
			File: "powershell.exe",
			Args: []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script},
		}, true
	default:
		return CmdSpec{}, false
	}
}

// BuildMediaSeekArgs returns fixed allowlisted command args for seeking playback position in milliseconds.
func BuildMediaSeekArgs(goos string, positionMs int64, player string) (CmdSpec, bool) {
	if positionMs < 0 {
		return CmdSpec{}, false
	}
	targetPlayer := ""
	if player != "" {
		var valid bool
		targetPlayer, valid = NormalizePlayerID(player)
		if !valid {
			return CmdSpec{}, false
		}
	}
	switch goos {
	case "darwin":
		script, ok := buildMacMediaSeekScript(positionMs, targetPlayer)
		if !ok {
			return CmdSpec{}, false
		}
		return CmdSpec{File: "osascript", Args: []string{"-e", script}}, true
	case "linux":
		seconds := formatSeekSeconds(positionMs)
		if targetPlayer != "" {
			return CmdSpec{File: "playerctl", Args: []string{"--player", targetPlayer, "position", seconds}}, true
		}
		return CmdSpec{File: "playerctl", Args: []string{"position", seconds}}, true
	case "windows", "win32":
		script := buildWinMediaSeekScript(positionMs, targetPlayer)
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
	return BuildMediaStateArgsForPlayer(goos, "")
}

// BuildMediaStateArgsForPlayer returns fixed allowlisted command args for reading media metadata for an optional player.
func BuildMediaStateArgsForPlayer(goos string, player string) (CmdSpec, bool) {
	targetPlayer := ""
	if player != "" {
		var valid bool
		targetPlayer, valid = NormalizePlayerID(player)
		if !valid {
			return CmdSpec{}, false
		}
	}
	switch goos {
	case "darwin":
		if targetPlayer != "" && !macAllowlistedPlayers[targetPlayer] {
			return CmdSpec{}, false
		}
		return CmdSpec{File: "osascript", Args: []string{"-e", buildMacMediaStateScript(targetPlayer)}}, true
	case "linux":
		format := "{{status}}\t{{title}}\t{{artist}}\t{{position}}\t{{mpris:length}}"
		if targetPlayer != "" {
			return CmdSpec{File: "playerctl", Args: []string{"--player", targetPlayer, "metadata", "--format", format}}, true
		}
		return CmdSpec{File: "playerctl", Args: []string{"metadata", "--format", format}}, true
	case "windows", "win32":
		return CmdSpec{
			File: "powershell.exe",
			Args: []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", buildWinMediaStateScript(targetPlayer)},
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

// ParsePlayerListOutput parses newline-separated active player identifiers.
func ParsePlayerListOutput(stdout string) []string {
	if strings.TrimSpace(stdout) == "" {
		return []string{}
	}
	seen := make(map[string]struct{})
	players := []string{}
	for _, line := range strings.Split(strings.ReplaceAll(stdout, "\r\n", "\n"), "\n") {
		cleaned, ok := NormalizePlayerID(line)
		if ok {
			if _, exists := seen[cleaned]; !exists {
				seen[cleaned] = struct{}{}
				players = append(players, cleaned)
			}
		}
	}
	return players
}

func parseOptionalTimeMs(raw string, divisor float64) *int64 {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	f, err := strconv.ParseFloat(trimmed, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f < 0 {
		return nil
	}
	ms := int64(math.Round(f / divisor))
	return &ms
}

// ParsedMediaState holds parsed metadata, timeline, and seekability fields.
type ParsedMediaState struct {
	Status     string
	Title      string
	Artist     string
	PositionMs *int64
	DurationMs *int64
	CanSeek    bool
}

// ParseMediaStateDetails parses tab-separated status, title, artist, and optional position, duration, canSeek fields.
func ParseMediaStateDetails(stdout string, microseconds bool) ParsedMediaState {
	trimmed := strings.TrimSpace(stdout)
	if trimmed == "" {
		return ParsedMediaState{Status: "stopped"}
	}
	firstLine := strings.Split(strings.ReplaceAll(stdout, "\r\n", "\n"), "\n")[0]
	parts := strings.Split(firstLine, "\t")
	res := ParsedMediaState{
		Status: NormalizePlaybackStatus(parts[0]),
	}
	if len(parts) > 1 {
		res.Title = truncateRunes(strings.TrimSpace(parts[1]), 200)
	}
	if len(parts) > 2 {
		res.Artist = truncateRunes(strings.TrimSpace(parts[2]), 200)
	}
	divisor := 1.0
	if microseconds {
		divisor = 1000.0
	}
	if len(parts) > 3 {
		res.PositionMs = parseOptionalTimeMs(parts[3], divisor)
	}
	if len(parts) > 4 {
		dur := parseOptionalTimeMs(parts[4], divisor)
		if dur != nil && *dur > 0 {
			res.DurationMs = dur
		}
	}
	if len(parts) > 5 && strings.TrimSpace(parts[5]) != "" {
		switch strings.ToLower(strings.TrimSpace(parts[5])) {
		case "true", "1", "yes":
			res.CanSeek = res.DurationMs != nil
		default:
			res.CanSeek = false
		}
	} else {
		res.CanSeek = res.DurationMs != nil
	}
	return res
}

// ParseMediaStateOutput parses a tab-separated "status\ttitle\tartist" line.
func ParseMediaStateOutput(stdout string) (status, title, artist string) {
	d := ParseMediaStateDetails(stdout, false)
	return d.Status, d.Title, d.Artist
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
	out, err := cmd.Output()
	return string(out), err
}

// Config configures a Controller.
type Config struct {
	GOOS     string
	LookPath LookPathFunc
	Runner   Runner
	Timeout  time.Duration
	Now      func() time.Time
}

// Controller executes OS media and volume operations safely.
type Controller struct {
	goos           string
	caps           Capabilities
	runner         Runner
	timeout        time.Duration
	now            func() time.Time
	mu             sync.Mutex
	selectedPlayer string
}

// New creates a new OS media Controller.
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
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Controller{
		goos:    goos,
		caps:    ProbeCapabilities(goos, cfg.LookPath),
		runner:  runner,
		timeout: timeout,
		now:     nowFn,
	}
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
		PositionMs:   nil,
		DurationMs:   nil,
		CanSeek:      false,
		ActivePlayer: nil,
		Players:      []string{},
		Capabilities: c.caps,
		UpdatedAt:    c.now().UnixMilli(),
	}
}

func containsPlayer(players []string, target string) bool {
	for _, p := range players {
		if p == target {
			return true
		}
	}
	return false
}

func (c *Controller) listActivePlayers(ctx context.Context) []string {
	if !c.caps.Media {
		return []string{}
	}
	spec, ok := BuildListPlayersArgs(c.goos)
	if !ok {
		return []string{}
	}
	cmdCtx, cancel := context.WithTimeout(ctx, c.timeout)
	out, err := c.runner(cmdCtx, spec.File, spec.Args...)
	cancel()
	if err != nil {
		return []string{}
	}
	players := ParsePlayerListOutput(out)
	if c.goos == "darwin" {
		filtered := []string{}
		for _, p := range players {
			if macAllowlistedPlayers[p] {
				filtered = append(filtered, p)
			}
		}
		return filtered
	}
	return players
}

func (c *Controller) resolveEffectivePlayer(players []string) (activePlayer *string, targetPlayer string) {
	c.mu.Lock()
	sel := c.selectedPlayer
	if sel != "" && !containsPlayer(players, sel) {
		c.selectedPlayer = ""
		sel = ""
	}
	c.mu.Unlock()

	if sel != "" {
		s := sel
		return &s, sel
	}
	if len(players) > 0 {
		s := players[0]
		return &s, ""
	}
	return nil, ""
}

func (c *Controller) resolveCommandTargetPlayer(ctx context.Context, rawPlayer *string) (string, *CommandError) {
	if rawPlayer != nil {
		norm, ok := NormalizePlayerID(*rawPlayer)
		if !ok {
			return "", &CommandError{
				Code:    "INVALID_ARGUMENT",
				Reason:  "invalid_player",
				Message: "Player identifier must be a non-empty string",
			}
		}
		players := c.listActivePlayers(ctx)
		if !containsPlayer(players, norm) {
			return "", &CommandError{
				Code:    "INVALID_ARGUMENT",
				Reason:  "unknown_player",
				Message: "Selected media player is not active on this host",
			}
		}
		return norm, nil
	}
	c.mu.Lock()
	sel := c.selectedPlayer
	c.mu.Unlock()
	if sel != "" {
		players := c.listActivePlayers(ctx)
		if containsPlayer(players, sel) {
			return sel, nil
		}
		c.mu.Lock()
		if c.selectedPlayer == sel {
			c.selectedPlayer = ""
		}
		c.mu.Unlock()
	}
	return "", nil
}

func (c *Controller) ReadState(ctx context.Context, enabled bool) MediaState {
	if !enabled {
		return c.DisabledState()
	}
	st := MediaState{
		Enabled:      true,
		Status:       "stopped",
		Players:      []string{},
		Capabilities: c.caps,
		UpdatedAt:    c.now().UnixMilli(),
	}
	if c.caps.Media {
		players := c.listActivePlayers(ctx)
		st.Players = players
		activePlayer, targetPlayer := c.resolveEffectivePlayer(players)
		st.ActivePlayer = activePlayer
		if spec, ok := BuildMediaStateArgsForPlayer(c.goos, targetPlayer); ok {
			cmdCtx, cancel := context.WithTimeout(ctx, c.timeout)
			out, err := c.runner(cmdCtx, spec.File, spec.Args...)
			cancel()
			if err == nil {
				d := ParseMediaStateDetails(out, c.goos == "linux")
				st.Status = d.Status
				st.Title = d.Title
				st.Artist = d.Artist
				st.PositionMs = d.PositionMs
				st.DurationMs = d.DurationMs
				st.CanSeek = d.CanSeek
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
	return c.ExecuteMediaCommandForPlayer(ctx, action, nil)
}

func (c *Controller) ExecuteMediaCommandForPlayer(ctx context.Context, action string, rawPlayer *string) (MediaState, *CommandError) {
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
	targetPlayer, cmdErr := c.resolveCommandTargetPlayer(ctx, rawPlayer)
	if cmdErr != nil {
		return MediaState{}, cmdErr
	}
	spec, ok := BuildMediaCommandArgsForPlayer(c.goos, norm, targetPlayer)
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Media playback control is unavailable on this host",
		}
	}
	cmdCtx, cancel := context.WithTimeout(ctx, c.timeout)
	_, err := c.runner(cmdCtx, spec.File, spec.Args...)
	cancel()
	if err != nil {
		return MediaState{}, &CommandError{
			Code:    "EXECUTION_FAILED",
			Reason:  "execution_failed",
			Message: "Failed to execute host media command",
		}
	}
	return c.ReadState(ctx, true), nil
}

func (c *Controller) Seek(ctx context.Context, rawPositionMs float64, rawPlayer *string) (MediaState, *CommandError) {
	positionMs, ok := NormalizeSeekPositionMs(rawPositionMs)
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_position",
			Message: "Seek position must be a non-negative number in milliseconds",
		}
	}
	if !c.caps.Media {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Media playback control is unavailable on this host",
		}
	}
	targetPlayer, cmdErr := c.resolveCommandTargetPlayer(ctx, rawPlayer)
	if cmdErr != nil {
		return MediaState{}, cmdErr
	}
	spec, ok := BuildMediaSeekArgs(c.goos, positionMs, targetPlayer)
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Media playback control is unavailable on this host",
		}
	}
	cmdCtx, cancel := context.WithTimeout(ctx, c.timeout)
	_, err := c.runner(cmdCtx, spec.File, spec.Args...)
	cancel()
	if err != nil {
		return MediaState{}, &CommandError{
			Code:    "EXECUTION_FAILED",
			Reason:  "execution_failed",
			Message: "Failed to seek host media playback",
		}
	}
	return c.ReadState(ctx, true), nil
}

func (c *Controller) SelectPlayer(ctx context.Context, rawPlayer string) (MediaState, *CommandError) {
	norm, ok := NormalizePlayerID(rawPlayer)
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_player",
			Message: "Player identifier must be a non-empty string",
		}
	}
	if !c.caps.Media {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Media playback control is unavailable on this host",
		}
	}
	players := c.listActivePlayers(ctx)
	if !containsPlayer(players, norm) {
		return MediaState{}, &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "unknown_player",
			Message: "Selected media player is not active on this host",
		}
	}
	c.mu.Lock()
	c.selectedPlayer = norm
	c.mu.Unlock()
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

// StateSignature returns a comparable signature ignoring UpdatedAt and PositionMs.
func StateSignature(st MediaState) string {
	players := st.Players
	if players == nil {
		players = []string{}
	}
	type sig struct {
		Enabled      bool         `json:"enabled"`
		Title        string       `json:"title"`
		Artist       string       `json:"artist"`
		Status       string       `json:"status"`
		Volume       *int         `json:"volume"`
		Muted        *bool        `json:"muted"`
		DurationMs   *int64       `json:"durationMs"`
		CanSeek      bool         `json:"canSeek"`
		ActivePlayer *string      `json:"activePlayer"`
		Players      []string     `json:"players"`
		Caps         Capabilities `json:"capabilities"`
	}
	raw, _ := json.Marshal(sig{
		Enabled:      st.Enabled,
		Title:        st.Title,
		Artist:       st.Artist,
		Status:       st.Status,
		Volume:       st.Volume,
		Muted:        st.Muted,
		DurationMs:   st.DurationMs,
		CanSeek:      st.CanSeek,
		ActivePlayer: st.ActivePlayer,
		Players:      players,
		Caps:         st.Capabilities,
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
			return
		}
		if !p.shouldPoll() {
			stopTimer()
			p.emitIfChanged(MediaState{
				Enabled:      true,
				Status:       "stopped",
				Players:      []string{},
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
