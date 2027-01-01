package osmedia

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	MinPollInterval        = 2 * time.Second
	DefaultCommandTimeout  = 3500 * time.Millisecond
	MaxArtworkBytes        = 512 * 1024
	MaxArtworkCacheEntries = 8
	MaxPositionMs          = int64(7 * 24 * 60 * 60 * 1000)
	MaxAudioOutputs        = 20
	MaxAudioOutputNameLen  = 128
)

var (
	rePactlPct         = regexp.MustCompile(`(\d{1,3})\s*%`)
	reArtworkHash      = regexp.MustCompile(`^[a-f0-9]{64}$`)
	reSafePlayerName   = regexp.MustCompile(`^[a-zA-Z0-9._!:@/ -]{1,128}$`)
	reSafeOutputID     = regexp.MustCompile(`^[a-zA-Z0-9{][a-zA-Z0-9._:{}\[\]()/@+ -]{0,255}$`)
	reDigitsOnly       = regexp.MustCompile(`^\d+$`)
	rePactlSinkHeader  = regexp.MustCompile(`(?m)^Sink #\d+`)
	macNowPlayingBins  = []string{"media-control", "airbridge-nowplaying"}
	macAudioSwitchBins = []string{"SwitchAudioSource"}
)

// AudioOutput describes a single host playback sink/endpoint.
type AudioOutput struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Volume       *int   `json:"volume"`
	Muted        *bool  `json:"muted"`
	IsDefault    bool   `json:"isDefault"`
	CanSetVolume bool   `json:"canSetVolume"`
	CanMute      bool   `json:"canMute"`
}

// Capabilities describes available host media and volume controls.
type Capabilities struct {
	Media         bool   `json:"media"`
	Volume        bool   `json:"volume"`
	OutputSwitch  bool   `json:"outputSwitch"`
	PerSinkVolume bool   `json:"perSinkVolume"`
	Platform      string `json:"platform"`
	NowPlaying    bool   `json:"nowPlaying,omitempty"`
}

// MediaState matches the shared Node/Go wire payload for media_state_update.
type MediaState struct {
	Enabled      bool          `json:"enabled"`
	Title        string        `json:"title"`
	Artist       string        `json:"artist"`
	Status       string        `json:"status"`
	PositionMs   *int64        `json:"positionMs"`
	DurationMs   *int64        `json:"durationMs"`
	CanSeek      bool          `json:"canSeek"`
	ActivePlayer string        `json:"activePlayer"`
	Players      []string      `json:"players"`
	ArtworkHash  *string       `json:"artworkHash"`
	Volume       *int          `json:"volume"`
	Muted        *bool         `json:"muted"`
	AudioOutputs []AudioOutput `json:"audioOutputs"`
	Capabilities Capabilities  `json:"capabilities"`
	UpdatedAt    int64         `json:"updatedAt"`
}

// ArtworkEntry represents a validated, cached album art image.
type ArtworkEntry struct {
	Hash     string
	MimeType string
	Data     []byte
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

// CommandOptions configures optional target player, audio output, and macOS helper binaries.
type CommandOptions struct {
	Player         string
	NowPlayingBin  string
	AudioSwitchBin string
	OutputID       string
}

// Runner executes an OS command with context timeout and returns stdout.
type Runner func(ctx context.Context, file string, args ...string) (string, error)

// LookPathFunc checks whether a binary exists on PATH.
type LookPathFunc func(file string) (string, error)

// ReadFileFunc reads a local artwork file up to maxBytes.
type ReadFileFunc func(filePath string, maxBytes int) ([]byte, bool)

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

// NormalizePositionMs validates a finite non-negative seek position in milliseconds.
func NormalizePositionMs(raw float64) (int64, bool) {
	if math.IsNaN(raw) || math.IsInf(raw, 0) || raw < 0 || raw > float64(MaxPositionMs) {
		return 0, false
	}
	return int64(math.Round(raw)), true
}

// NormalizePlayerName validates a safe player identifier (empty string clears selection).
func NormalizePlayerName(raw string) (string, bool) {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" {
		return "", true
	}
	if !reSafePlayerName.MatchString(cleaned) {
		return "", false
	}
	return cleaned, true
}

// NormalizeAudioOutputID validates a safe host audio output identifier.
func NormalizeAudioOutputID(raw string, required bool) (string, bool) {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" {
		if required {
			return "", false
		}
		return "", true
	}
	if !reSafeOutputID.MatchString(cleaned) {
		return "", false
	}
	return cleaned, true
}

// SanitizeAudioOutputName strips control characters and caps output names at 128 runes.
func SanitizeAudioOutputName(raw, fallback string) string {
	clean := func(s string) string {
		var b strings.Builder
		b.Grow(len(s))
		for _, r := range s {
			if r < 0x20 || r == 0x7f {
				b.WriteByte(' ')
			} else {
				b.WriteRune(r)
			}
		}
		fields := strings.Fields(b.String())
		return truncateRunes(strings.Join(fields, " "), MaxAudioOutputNameLen)
	}
	if name := clean(raw); name != "" {
		return name
	}
	return clean(fallback)
}

// IsValidArtworkHash checks whether hash is a 64-char lowercase SHA-256 hex digest.
func IsValidArtworkHash(hash string) bool {
	return reArtworkHash.MatchString(hash)
}

// DetectArtworkMimeType validates PNG, JPEG, or WebP magic bytes.
func DetectArtworkMimeType(data []byte) (string, bool) {
	if len(data) < 12 {
		return "", false
	}
	// PNG: 89 50 4E 47 0D 0A 1A 0A
	if bytes.Equal(data[:8], []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}) {
		return "image/png", true
	}
	// JPEG: FF D8 FF
	if data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF {
		return "image/jpeg", true
	}
	// WebP: RIFF????WEBP
	if bytes.Equal(data[:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")) {
		return "image/webp", true
	}
	return "", false
}

func readLocalFileBounded(filePath string, maxBytes int) ([]byte, bool) {
	f, err := os.Open(filePath)
	if err != nil {
		return nil, false
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > int64(maxBytes) {
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(f, int64(maxBytes)+1))
	if err != nil || len(data) == 0 || len(data) > maxBytes {
		return nil, false
	}
	return data, true
}

// ArtworkCache stores bounded, magic-byte-validated album artwork keyed by SHA-256 hash.
type ArtworkCache struct {
	mu         sync.RWMutex
	maxBytes   int
	maxEntries int
	readFile   ReadFileFunc
	order      []string
	entries    map[string]ArtworkEntry
}

// NewArtworkCache constructs a bounded artwork cache.
func NewArtworkCache(maxBytes, maxEntries int, readFile ReadFileFunc) *ArtworkCache {
	if maxBytes <= 0 {
		maxBytes = MaxArtworkBytes
	}
	if maxEntries <= 0 {
		maxEntries = MaxArtworkCacheEntries
	}
	if readFile == nil {
		readFile = readLocalFileBounded
	}
	return &ArtworkCache{
		maxBytes:   maxBytes,
		maxEntries: maxEntries,
		readFile:   readFile,
		entries:    make(map[string]ArtworkEntry),
	}
}

func (c *ArtworkCache) Store(data []byte) string {
	if c == nil || len(data) == 0 || len(data) > c.maxBytes {
		return ""
	}
	mimeType, ok := DetectArtworkMimeType(data)
	if !ok {
		return ""
	}
	sum := sha256.Sum256(data)
	hash := hex.EncodeToString(sum[:])
	copied := make([]byte, len(data))
	copy(copied, data)

	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.entries[hash]; exists {
		for i, k := range c.order {
			if k == hash {
				c.order = append(c.order[:i], c.order[i+1:]...)
				break
			}
		}
	}
	c.entries[hash] = ArtworkEntry{
		Hash:     hash,
		MimeType: mimeType,
		Data:     copied,
	}
	c.order = append(c.order, hash)
	for len(c.order) > c.maxEntries {
		oldest := c.order[0]
		c.order = c.order[1:]
		delete(c.entries, oldest)
	}
	return hash
}

func (c *ArtworkCache) StoreBase64(raw string) string {
	if c == nil {
		return ""
	}
	cleaned := strings.Map(func(r rune) rune {
		if r == ' ' || r == '\n' || r == '\r' || r == '\t' {
			return -1
		}
		return r
	}, strings.TrimSpace(raw))
	if cleaned == "" {
		return ""
	}
	maxB64 := (c.maxBytes*4)/3 + 16
	if len(cleaned) > maxB64 {
		return ""
	}
	data, err := base64.StdEncoding.DecodeString(cleaned)
	if err != nil {
		return ""
	}
	return c.Store(data)
}

func (c *ArtworkCache) StoreLocalFileURL(artURL string) string {
	if c == nil {
		return ""
	}
	trimmed := strings.TrimSpace(artURL)
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || !strings.EqualFold(u.Scheme, "file") {
		return ""
	}
	if u.Host != "" && !strings.EqualFold(u.Host, "localhost") {
		return ""
	}
	p := u.Path
	if runtime.GOOS == "windows" && len(p) >= 3 && p[0] == '/' && p[2] == ':' {
		p = p[1:]
	}
	p = filepath.Clean(filepath.FromSlash(p))
	if !filepath.IsAbs(p) {
		return ""
	}
	data, ok := c.readFile(p, c.maxBytes)
	if !ok {
		return ""
	}
	return c.Store(data)
}

func (c *ArtworkCache) Get(hash string) (ArtworkEntry, bool) {
	if c == nil || !IsValidArtworkHash(hash) {
		return ArtworkEntry{}, false
	}
	c.mu.RLock()
	entry, ok := c.entries[hash]
	c.mu.RUnlock()
	return entry, ok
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

func findMacNowPlayingBin(lookPath LookPathFunc) string {
	if lookPath == nil {
		lookPath = exec.LookPath
	}
	for _, bin := range macNowPlayingBins {
		if _, err := lookPath(bin); err == nil {
			return bin
		}
	}
	return ""
}

func findMacAudioSwitchBin(lookPath LookPathFunc) string {
	if lookPath == nil {
		lookPath = exec.LookPath
	}
	for _, bin := range macAudioSwitchBins {
		if _, err := lookPath(bin); err == nil {
			return bin
		}
	}
	return ""
}

func isAllowedMacAudioSwitchBin(bin string) bool {
	for _, allowed := range macAudioSwitchBins {
		if bin == allowed {
			return true
		}
	}
	return false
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
		npBin := findMacNowPlayingBin(lookPath)
		switchBin := findMacAudioSwitchBin(lookPath)
		hasOsascript := hasBin("osascript")
		return Capabilities{
			Media:         npBin != "" || hasOsascript,
			Volume:        hasOsascript,
			OutputSwitch:  switchBin != "",
			PerSinkVolume: false,
			Platform:      "darwin",
			NowPlaying:    npBin != "",
		}
	case "linux":
		hasPactl := hasBin("pactl")
		return Capabilities{
			Media:         hasBin("playerctl"),
			Volume:        hasPactl,
			OutputSwitch:  hasPactl,
			PerSinkVolume: hasPactl,
			Platform:      "linux",
		}
	case "windows", "win32":
		ok := hasBin("powershell.exe") || hasBin("powershell")
		return Capabilities{
			Media:         ok,
			Volume:        ok,
			OutputSwitch:  ok,
			PerSinkVolume: ok,
			Platform:      "win32",
		}
	default:
		return Capabilities{
			Media:         false,
			Volume:        false,
			OutputSwitch:  false,
			PerSinkVolume: false,
			Platform:      NodePlatformName(goos),
		}
	}
}

var macNowPlayingAction = map[string]string{
	"play":       "play",
	"pause":      "pause",
	"play_pause": "toggle-play-pause",
	"next":       "next-track",
	"previous":   "previous-track",
}

var macAppleScriptAction = map[string]string{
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

func buildMacAppleScriptCommand(action, player string) (string, bool) {
	verb, ok := macAppleScriptAction[action]
	if !ok {
		return "", false
	}
	if player == "Spotify" || player == "Music" {
		return fmt.Sprintf("if application %q is running then\ntell application %q to %s\nend if", player, player, verb), true
	}
	script, ok := macMediaScripts[action]
	return script, ok
}

func buildMacAppleScriptSeek(secondsStr, player string) string {
	if player == "Spotify" || player == "Music" {
		return fmt.Sprintf("if application %q is running then\ntell application %q to set player position to %s\nend if", player, player, secondsStr)
	}
	return fmt.Sprintf(
		"if application \"Spotify\" is running then\n  tell application \"Spotify\" to set player position to %s\nelse if application \"Music\" is running then\n  tell application \"Music\" to set player position to %s\nend if",
		secondsStr, secondsStr,
	)
}

func buildMacMediaStateScript(player string) string {
	spotifyBlock := "  tell application \"Spotify\"\n" +
		"    set st to player state as string\n" +
		"    set t to \"\"\n" +
		"    set a to \"\"\n" +
		"    set posMs to \"\"\n" +
		"    set durMs to \"\"\n" +
		"    try\n" +
		"      set t to name of current track as string\n" +
		"      set a to artist of current track as string\n" +
		"      set posMs to (round ((player position) * 1000)) as string\n" +
		"      set durMs to (round (duration of current track)) as string\n" +
		"    end try\n" +
		"    return st & tab & t & tab & a & tab & posMs & tab & durMs & tab & \"Spotify\" & tab & runningList\n" +
		"  end tell\n"
	musicBlock := "  tell application \"Music\"\n" +
		"    set st to player state as string\n" +
		"    set t to \"\"\n" +
		"    set a to \"\"\n" +
		"    set posMs to \"\"\n" +
		"    set durMs to \"\"\n" +
		"    try\n" +
		"      set t to name of current track as string\n" +
		"      set a to artist of current track as string\n" +
		"      set posMs to (round ((player position) * 1000)) as string\n" +
		"      set durMs to (round ((duration of current track) * 1000)) as string\n" +
		"    end try\n" +
		"    return st & tab & t & tab & a & tab & posMs & tab & durMs & tab & \"Music\" & tab & runningList\n" +
		"  end tell\n"
	header := "set runningList to \"\"\n" +
		"if application \"Spotify\" is running then set runningList to \"Spotify\"\n" +
		"if application \"Music\" is running then\n" +
		"  if runningList is \"\" then\n" +
		"    set runningList to \"Music\"\n" +
		"  else\n" +
		"    set runningList to runningList & \",Music\"\n" +
		"  end if\n" +
		"end if\n"
	if player == "Music" {
		return header +
			"if application \"Music\" is running then\n" + musicBlock +
			"else if application \"Spotify\" is running then\n" + spotifyBlock +
			"else\n  return \"stopped\t\t\t\t\t\t\"\nend if"
	}
	return header +
		"if application \"Spotify\" is running then\n" + spotifyBlock +
		"else if application \"Music\" is running then\n" + musicBlock +
		"else\n  return \"stopped\t\t\t\t\t\t\"\nend if"
}

const macVolumeStateScript = "set v to get volume settings\nreturn (output volume of v as string) & tab & (output muted of v as string)"

var linuxPlayerctlAction = map[string]string{
	"play":       "play",
	"pause":      "pause",
	"play_pause": "play-pause",
	"next":       "next",
	"previous":   "previous",
}

const linuxPlayerctlFormat = "{{status}}\t{{title}}\t{{artist}}\t{{position}}\t{{mpris:length}}\t{{playerName}}\t{{mpris:artUrl}}"

var winMediaMethods = map[string]string{
	"play":       "TryPlayAsync",
	"pause":      "TryPauseAsync",
	"play_pause": "TryTogglePlayPauseAsync",
	"next":       "TrySkipNextAsync",
	"previous":   "TrySkipPreviousAsync",
}

func buildWinSessionLookup(player string) string {
	safePlayer, ok := NormalizePlayerName(player)
	if !ok {
		safePlayer = ""
	}
	parts := []string{
		"$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]",
		"$mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult()",
		"$sessions = @($mgr.GetSessions())",
		"$sess = $null",
	}
	if safePlayer != "" {
		parts = append(parts, fmt.Sprintf("$sess = $sessions | Where-Object { $_.SourceAppUserModelId -eq '%s' } | Select-Object -First 1", safePlayer))
	}
	parts = append(parts, "if (-not $sess) { $sess = $mgr.GetCurrentSession() }")
	return strings.Join(parts, "; ")
}

func buildWinMediaStateScript(player string) string {
	return strings.Join([]string{
		buildWinSessionLookup(player),
		"$players = @($sessions | ForEach-Object { $_.SourceAppUserModelId } | Where-Object { $_ } | Select-Object -Unique)",
		"if (-not $sess) { [pscustomobject]@{ status = \"stopped\"; title = \"\"; artist = \"\"; positionMs = $null; durationMs = $null; canSeek = $false; activePlayer = \"\"; players = $players; artworkBase64 = \"\" } | ConvertTo-Json -Compress; exit 0 }",
		"$info = $sess.GetPlaybackInfo()",
		"$tl = $sess.GetTimelineProperties()",
		"$props = $sess.TryGetMediaPropertiesAsync().GetAwaiter().GetResult()",
		"$st = if ($info) { [string]$info.PlaybackStatus } else { \"unknown\" }",
		"$canSeek = if ($info -and $info.Controls) { [bool]$info.Controls.IsPlaybackPositionEnabled } else { $false }",
		"$posMs = if ($tl) { [int64][Math]::Max(0, [Math]::Round($tl.Position.TotalMilliseconds)) } else { $null }",
		"$durMs = if ($tl -and $tl.EndTime.TotalMilliseconds -gt 0) { [int64][Math]::Round($tl.EndTime.TotalMilliseconds) } else { $null }",
		"$t = if ($props -and $props.Title) { [string]$props.Title } else { \"\" }",
		"$a = if ($props -and $props.Artist) { [string]$props.Artist } else { \"\" }",
		"$artB64 = \"\"",
		fmt.Sprintf("try { if ($props -and $props.Thumbnail) { $stream = $props.Thumbnail.OpenReadAsync().GetAwaiter().GetResult(); if ($stream -and $stream.Size -gt 0 -and $stream.Size -le %d) { $null = [Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType=WindowsRuntime]; $reader = [Windows.Storage.Streams.DataReader]::new($stream.GetInputStreamAt(0)); $null = $reader.LoadAsync([uint32]$stream.Size).GetAwaiter().GetResult(); $bytes = New-Object byte[] ([int]$stream.Size); $reader.ReadBytes($bytes); $artB64 = [Convert]::ToBase64String($bytes); $reader.Dispose(); $stream.Dispose() } } } catch {}", MaxArtworkBytes),
		"[pscustomobject]@{ status = $st; title = $t; artist = $a; positionMs = $posMs; durationMs = $durMs; canSeek = $canSeek; activePlayer = [string]$sess.SourceAppUserModelId; players = $players; artworkBase64 = $artB64 } | ConvertTo-Json -Compress",
	}, "; ")
}

const winAudioCSharp = `using System;
using System.Text;
using System.Runtime.InteropServices;
public class AbAudio {
  [StructLayout(LayoutKind.Sequential)] struct PropertyKey { public Guid fmtid; public uint pid; }
  [StructLayout(LayoutKind.Sequential)] struct PropVariant { public ushort vt; public ushort r1; public ushort r2; public ushort r3; public IntPtr p; public IntPtr p2; }
  [DllImport("ole32.dll")] static extern int PropVariantClear(ref PropVariant pvar);
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class DevEnum {}
  [ComImport, Guid("294935CE-F637-4E7C-A41B-AB255460B862")] class PolicyConfigVistaClient {}
  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int df, int stateMask, out IMMDeviceCollection devices);
    int GetDefaultAudioEndpoint(int df, int role, out IMMDevice dev);
    int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice dev);
  }
  [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceCollection { int GetCount(out uint count); int Item(uint index, out IMMDevice device); }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    int Activate(ref Guid id, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
    int OpenPropertyStore(int stgmAccess, out IPropertyStore props);
    int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
  }
  [ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore { int GetCount(out uint c); int GetAt(uint i, out PropertyKey k); int GetValue(ref PropertyKey k, out PropVariant v); }
  [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioEndpointVolume {
    int _0(); int _1(); int _2(); int _3();
    int SetMasterVolumeLevelScalar(float level, Guid ctx);
    int _5(); int GetMasterVolumeLevelScalar(out float level);
    int _7(); int _8(); int _9(); int _10();
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool muted, Guid ctx);
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool muted);
  }
  [ComImport, Guid("568b9108-44bf-40b4-9006-86afe5b5a620"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPolicyConfigVista {
    int _0(); int _1(); int _2(); int _3(); int _4(); int _5(); int _6(); int _7(); int _8();
    int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string wszDeviceId, int role);
  }
  static IAudioEndpointVolume EpFor(IMMDevice dev) {
    var iid = typeof(IAudioEndpointVolume).GUID;
    object o; dev.Activate(ref iid, 23, IntPtr.Zero, out o);
    return (IAudioEndpointVolume)o;
  }
  static IAudioEndpointVolume Ep(string id) {
    var en = (IMMDeviceEnumerator)(new DevEnum());
    IMMDevice dev;
    if (string.IsNullOrEmpty(id)) en.GetDefaultAudioEndpoint(0, 1, out dev);
    else en.GetDevice(id, out dev);
    return EpFor(dev);
  }
  static string FriendlyName(IMMDevice dev, string fallback) {
    try {
      IPropertyStore ps; dev.OpenPropertyStore(0, out ps);
      var pk = new PropertyKey { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14 };
      PropVariant pv; ps.GetValue(ref pk, out pv);
      try { if (pv.vt == 31 && pv.p != IntPtr.Zero) return Marshal.PtrToStringUni(pv.p); } finally { PropVariantClear(ref pv); }
    } catch {}
    return fallback;
  }
  static string Clean(string s) { return string.IsNullOrEmpty(s) ? "" : s.Replace("\t", " ").Replace("\r", " ").Replace("\n", " ").Trim(); }
  public static string Get() { var e = Ep(null); float v; bool m; e.GetMasterVolumeLevelScalar(out v); e.GetMute(out m); return ((int)Math.Round(v * 100f)) + "\t" + (m ? "true" : "false"); }
  public static string List() {
    var en = (IMMDeviceEnumerator)(new DevEnum());
    string defId = "";
    try { IMMDevice defDev; en.GetDefaultAudioEndpoint(0, 1, out defDev); if (defDev != null) defDev.GetId(out defId); } catch {}
    IMMDeviceCollection col; en.EnumAudioEndpoints(0, 1, out col);
    uint count = 0; col.GetCount(out count);
    var sb = new StringBuilder();
    for (uint i = 0; i < count && i < 20; i++) {
      try {
        IMMDevice dev; col.Item(i, out dev);
        string id; dev.GetId(out id);
        string name = Clean(FriendlyName(dev, id));
        var ep = EpFor(dev);
        float v; bool m; ep.GetMasterVolumeLevelScalar(out v); ep.GetMute(out m);
        int pct = Math.Max(0, Math.Min(100, (int)Math.Round(v * 100f)));
        bool isDef = !string.IsNullOrEmpty(defId) && string.Equals(id, defId, StringComparison.OrdinalIgnoreCase);
        sb.Append(Clean(id)).Append("\t").Append(name).Append("\t").Append(pct).Append("\t").Append(m ? "true" : "false").Append("\t").Append(isDef ? "true" : "false").Append("\n");
      } catch {}
    }
    return sb.ToString();
  }
  public static void SetVol(int pct) { Ep(null).SetMasterVolumeLevelScalar(Math.Max(0, Math.Min(100, pct)) / 100f, Guid.Empty); }
  public static void SetVolFor(string id, int pct) { Ep(id).SetMasterVolumeLevelScalar(Math.Max(0, Math.Min(100, pct)) / 100f, Guid.Empty); }
  public static void SetMute(bool m) { Ep(null).SetMute(m, Guid.Empty); }
  public static void SetMuteFor(string id, bool m) { Ep(id).SetMute(m, Guid.Empty); }
  public static void ToggleMute() { var e = Ep(null); bool m; e.GetMute(out m); e.SetMute(!m, Guid.Empty); }
  public static void ToggleMuteFor(string id) { var e = Ep(id); bool m; e.GetMute(out m); e.SetMute(!m, Guid.Empty); }
  public static void SetDefault(string id) { var p = (IPolicyConfigVista)(new PolicyConfigVistaClient()); p.SetDefaultEndpoint(id, 0); p.SetDefaultEndpoint(id, 1); p.SetDefaultEndpoint(id, 2); }
}`

func buildWinAudioScript(callExpr string) string {
	return "Add-Type -TypeDefinition @'\n" + winAudioCSharp + "\n'@; " + callExpr
}

func powershellSpec(script string) CmdSpec {
	return CmdSpec{
		File: "powershell.exe",
		Args: []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script},
	}
}

// BuildMediaCommandArgs returns fixed allowlisted command args for a media transport action.
func BuildMediaCommandArgs(goos string, action string) (CmdSpec, bool) {
	return BuildMediaCommandArgsWithOptions(goos, action, CommandOptions{})
}

// BuildMediaCommandArgsWithOptions builds transport command args with optional player and Now Playing helper.
func BuildMediaCommandArgsWithOptions(goos string, action string, opts CommandOptions) (CmdSpec, bool) {
	norm, ok := NormalizeMediaAction(action)
	if !ok {
		return CmdSpec{}, false
	}
	player, _ := NormalizePlayerName(opts.Player)
	switch goos {
	case "darwin":
		if opts.NowPlayingBin != "" {
			return CmdSpec{File: opts.NowPlayingBin, Args: []string{macNowPlayingAction[norm]}}, true
		}
		script, ok := buildMacAppleScriptCommand(norm, player)
		if !ok {
			return CmdSpec{}, false
		}
		return CmdSpec{File: "osascript", Args: []string{"-e", script}}, true
	case "linux":
		if player != "" {
			return CmdSpec{File: "playerctl", Args: []string{"-p", player, linuxPlayerctlAction[norm]}}, true
		}
		return CmdSpec{File: "playerctl", Args: []string{linuxPlayerctlAction[norm]}}, true
	case "windows", "win32":
		method := winMediaMethods[norm]
		script := buildWinSessionLookup(player) + "; " +
			fmt.Sprintf("if ($sess) { $null = $sess.%s().GetAwaiter().GetResult() }", method)
		return powershellSpec(script), true
	default:
		return CmdSpec{}, false
	}
}

// BuildMediaSeekArgs builds fixed allowlisted command args for seeking playback position.
func BuildMediaSeekArgs(goos string, rawPositionMs float64, opts CommandOptions) (CmdSpec, bool) {
	posMs, ok := NormalizePositionMs(rawPositionMs)
	if !ok {
		return CmdSpec{}, false
	}
	player, _ := NormalizePlayerName(opts.Player)
	secondsStr := fmt.Sprintf("%.3f", float64(posMs)/1000.0)
	switch goos {
	case "darwin":
		if opts.NowPlayingBin != "" {
			return CmdSpec{File: opts.NowPlayingBin, Args: []string{"seek", secondsStr}}, true
		}
		return CmdSpec{File: "osascript", Args: []string{"-e", buildMacAppleScriptSeek(secondsStr, player)}}, true
	case "linux":
		if player != "" {
			return CmdSpec{File: "playerctl", Args: []string{"-p", player, "position", secondsStr}}, true
		}
		return CmdSpec{File: "playerctl", Args: []string{"position", secondsStr}}, true
	case "windows", "win32":
		ticks := posMs * 10000
		script := buildWinSessionLookup(player) + "; " +
			fmt.Sprintf("if ($sess) { $null = $sess.TryChangePlaybackPositionAsync([int64]%d).GetAwaiter().GetResult() }", ticks)
		return powershellSpec(script), true
	default:
		return CmdSpec{}, false
	}
}

// BuildVolumeSetArgs returns fixed allowlisted command args for setting volume (clamped 0..100).
func BuildVolumeSetArgs(goos string, rawVolume float64) (CmdSpec, bool) {
	return BuildVolumeSetArgsWithOptions(goos, rawVolume, CommandOptions{})
}

// BuildVolumeSetArgsWithOptions returns command args for setting volume on the default or a specific output sink.
func BuildVolumeSetArgsWithOptions(goos string, rawVolume float64, opts CommandOptions) (CmdSpec, bool) {
	clamped, ok := ClampVolume(rawVolume)
	if !ok {
		return CmdSpec{}, false
	}
	outputID, ok := NormalizeAudioOutputID(opts.OutputID, false)
	if !ok {
		return CmdSpec{}, false
	}
	switch goos {
	case "darwin":
		if outputID != "" {
			return CmdSpec{}, false
		}
		return CmdSpec{File: "osascript", Args: []string{"-e", fmt.Sprintf("set volume output volume %d", clamped)}}, true
	case "linux":
		target := "@DEFAULT_SINK@"
		if outputID != "" {
			target = outputID
		}
		return CmdSpec{File: "pactl", Args: []string{"set-sink-volume", target, fmt.Sprintf("%d%%", clamped)}}, true
	case "windows", "win32":
		callExpr := fmt.Sprintf("[AbAudio]::SetVol(%d)", clamped)
		if outputID != "" {
			callExpr = fmt.Sprintf("[AbAudio]::SetVolFor('%s', %d)", outputID, clamped)
		}
		return powershellSpec(buildWinAudioScript(callExpr)), true
	default:
		return CmdSpec{}, false
	}
}

// BuildVolumeMuteArgs returns fixed allowlisted command args for setting or toggling mute.
func BuildVolumeMuteArgs(goos string, muted *bool) (CmdSpec, bool) {
	return BuildVolumeMuteArgsWithOptions(goos, muted, CommandOptions{})
}

// BuildVolumeMuteArgsWithOptions returns command args for muting/toggling the default or a specific output sink.
func BuildVolumeMuteArgsWithOptions(goos string, muted *bool, opts CommandOptions) (CmdSpec, bool) {
	outputID, ok := NormalizeAudioOutputID(opts.OutputID, false)
	if !ok {
		return CmdSpec{}, false
	}
	switch goos {
	case "darwin":
		if outputID != "" {
			return CmdSpec{}, false
		}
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
		target := "@DEFAULT_SINK@"
		if outputID != "" {
			target = outputID
		}
		return CmdSpec{File: "pactl", Args: []string{"set-sink-mute", target, arg}}, true
	case "windows", "win32":
		var callExpr string
		if outputID != "" {
			callExpr = fmt.Sprintf("[AbAudio]::ToggleMuteFor('%s')", outputID)
			if muted != nil {
				if *muted {
					callExpr = fmt.Sprintf("[AbAudio]::SetMuteFor('%s', $true)", outputID)
				} else {
					callExpr = fmt.Sprintf("[AbAudio]::SetMuteFor('%s', $false)", outputID)
				}
			}
		} else {
			callExpr = "[AbAudio]::ToggleMute()"
			if muted != nil {
				if *muted {
					callExpr = "[AbAudio]::SetMute($true)"
				} else {
					callExpr = "[AbAudio]::SetMute($false)"
				}
			}
		}
		return powershellSpec(buildWinAudioScript(callExpr)), true
	default:
		return CmdSpec{}, false
	}
}

// BuildAudioOutputSelectArgs returns command args for switching the host default playback output.
func BuildAudioOutputSelectArgs(goos string, rawOutputID string, opts CommandOptions) (CmdSpec, bool) {
	outputID, ok := NormalizeAudioOutputID(rawOutputID, true)
	if !ok {
		return CmdSpec{}, false
	}
	switch goos {
	case "linux":
		return CmdSpec{File: "pactl", Args: []string{"set-default-sink", outputID}}, true
	case "windows", "win32":
		return powershellSpec(buildWinAudioScript(fmt.Sprintf("[AbAudio]::SetDefault('%s')", outputID))), true
	case "darwin":
		if !isAllowedMacAudioSwitchBin(opts.AudioSwitchBin) {
			return CmdSpec{}, false
		}
		flag := "-s"
		if reDigitsOnly.MatchString(outputID) {
			flag = "-i"
		}
		return CmdSpec{File: opts.AudioSwitchBin, Args: []string{"-t", "output", flag, outputID}}, true
	default:
		return CmdSpec{}, false
	}
}

// BuildAudioOutputsStateArgs returns commands for enumerating host audio output sinks.
func BuildAudioOutputsStateArgs(goos string, opts CommandOptions) []CmdSpec {
	switch goos {
	case "linux":
		return []CmdSpec{
			{File: "pactl", Args: []string{"list", "sinks"}},
			{File: "pactl", Args: []string{"get-default-sink"}},
		}
	case "windows", "win32":
		return []CmdSpec{powershellSpec(buildWinAudioScript("Write-Output ([AbAudio]::List())"))}
	case "darwin":
		if !isAllowedMacAudioSwitchBin(opts.AudioSwitchBin) {
			return nil
		}
		return []CmdSpec{
			{File: opts.AudioSwitchBin, Args: []string{"-a", "-t", "output", "-f", "json"}},
			{File: opts.AudioSwitchBin, Args: []string{"-c", "-t", "output", "-f", "json"}},
		}
	default:
		return nil
	}
}

// BuildMediaStateArgs returns fixed allowlisted command args for reading media metadata.
func BuildMediaStateArgs(goos string) (CmdSpec, bool) {
	return BuildMediaStateArgsWithOptions(goos, CommandOptions{})
}

// BuildMediaStateArgsWithOptions returns command args for reading media metadata with options.
func BuildMediaStateArgsWithOptions(goos string, opts CommandOptions) (CmdSpec, bool) {
	player, _ := NormalizePlayerName(opts.Player)
	switch goos {
	case "darwin":
		if opts.NowPlayingBin != "" {
			return CmdSpec{File: opts.NowPlayingBin, Args: []string{"get"}}, true
		}
		return CmdSpec{File: "osascript", Args: []string{"-e", buildMacMediaStateScript(player)}}, true
	case "linux":
		if player != "" {
			return CmdSpec{File: "playerctl", Args: []string{"-p", player, "metadata", "--format", linuxPlayerctlFormat}}, true
		}
		return CmdSpec{File: "playerctl", Args: []string{"metadata", "--format", linuxPlayerctlFormat}}, true
	case "windows", "win32":
		return powershellSpec(buildWinMediaStateScript(player)), true
	default:
		return CmdSpec{}, false
	}
}

// BuildListPlayersArgs returns the command to list available media players on platforms that need a separate call.
func BuildListPlayersArgs(goos string) (CmdSpec, bool) {
	if goos == "linux" {
		return CmdSpec{File: "playerctl", Args: []string{"--list-all"}}, true
	}
	return CmdSpec{}, false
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
		return []CmdSpec{powershellSpec(buildWinAudioScript("Write-Output ([AbAudio]::Get())"))}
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

// ParsePlayerListOutput parses newline-separated player identifiers.
func ParsePlayerListOutput(stdout string) []string {
	trimmed := strings.TrimSpace(stdout)
	if trimmed == "" {
		return []string{}
	}
	seen := make(map[string]struct{})
	players := make([]string, 0)
	for _, line := range strings.Split(strings.ReplaceAll(stdout, "\r\n", "\n"), "\n") {
		cleaned, ok := NormalizePlayerName(line)
		if !ok || cleaned == "" {
			continue
		}
		if _, exists := seen[cleaned]; !exists {
			seen[cleaned] = struct{}{}
			players = append(players, cleaned)
			if len(players) >= 20 {
				break
			}
		}
	}
	return players
}

func normalizePlayersSlice(raw []string, active string) []string {
	seen := make(map[string]struct{})
	out := make([]string, 0, len(raw)+1)
	for _, item := range raw {
		cleaned, ok := NormalizePlayerName(item)
		if !ok || cleaned == "" {
			continue
		}
		if _, exists := seen[cleaned]; !exists {
			seen[cleaned] = struct{}{}
			out = append(out, cleaned)
			if len(out) >= 20 {
				break
			}
		}
	}
	if active != "" {
		if _, exists := seen[active]; !exists {
			out = append([]string{active}, out...)
		}
	}
	return out
}

// RichMediaInfo holds parsed extended media metadata before merging into MediaState.
type RichMediaInfo struct {
	Status       string
	Title        string
	Artist       string
	PositionMs   *int64
	DurationMs   *int64
	CanSeek      bool
	ActivePlayer string
	Players      []string
	ArtworkHash  *string
}

func parseNonNegativeInt64(raw string) *int64 {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f < 0 {
		return nil
	}
	v := int64(math.Round(f))
	return &v
}

// ParseRichMediaStateOutput parses JSON (macOS Now Playing / Windows SMTC) or extended TSV output.
func ParseRichMediaStateOutput(stdout string, goos string, cache *ArtworkCache) RichMediaInfo {
	empty := RichMediaInfo{
		Status:  "stopped",
		Players: []string{},
	}
	trimmed := strings.TrimSpace(stdout)
	if trimmed == "" {
		return empty
	}

	if strings.HasPrefix(trimmed, "{") {
		var raw struct {
			Status           string   `json:"status"`
			Playing          *bool    `json:"playing"`
			Title            string   `json:"title"`
			Artist           string   `json:"artist"`
			PositionMs       *float64 `json:"positionMs"`
			ElapsedTime      *float64 `json:"elapsedTime"`
			DurationMs       *float64 `json:"durationMs"`
			Duration         *float64 `json:"duration"`
			CanSeek          *bool    `json:"canSeek"`
			ActivePlayer     string   `json:"activePlayer"`
			BundleIdentifier string   `json:"bundleIdentifier"`
			Player           string   `json:"player"`
			Players          []string `json:"players"`
			ArtworkBase64    string   `json:"artworkBase64"`
			ArtworkData      string   `json:"artworkData"`
		}
		if err := json.Unmarshal([]byte(trimmed), &raw); err != nil {
			return empty
		}
		info := RichMediaInfo{
			Title:   truncateRunes(strings.TrimSpace(raw.Title), 200),
			Artist:  truncateRunes(strings.TrimSpace(raw.Artist), 200),
			Players: []string{},
		}
		if raw.PositionMs != nil && !math.IsNaN(*raw.PositionMs) && !math.IsInf(*raw.PositionMs, 0) && *raw.PositionMs >= 0 {
			v := int64(math.Round(*raw.PositionMs))
			info.PositionMs = &v
		} else if raw.ElapsedTime != nil && !math.IsNaN(*raw.ElapsedTime) && !math.IsInf(*raw.ElapsedTime, 0) && *raw.ElapsedTime >= 0 {
			v := int64(math.Round(*raw.ElapsedTime * 1000.0))
			info.PositionMs = &v
		}
		if raw.DurationMs != nil && !math.IsNaN(*raw.DurationMs) && !math.IsInf(*raw.DurationMs, 0) && *raw.DurationMs > 0 {
			v := int64(math.Round(*raw.DurationMs))
			info.DurationMs = &v
		} else if raw.Duration != nil && !math.IsNaN(*raw.Duration) && !math.IsInf(*raw.Duration, 0) && *raw.Duration > 0 {
			v := int64(math.Round(*raw.Duration * 1000.0))
			info.DurationMs = &v
		}

		if strings.TrimSpace(raw.Status) != "" {
			info.Status = NormalizePlaybackStatus(raw.Status)
		} else if raw.Playing != nil {
			if *raw.Playing {
				info.Status = "playing"
			} else if info.Title != "" || (info.DurationMs != nil && *info.DurationMs > 0) {
				info.Status = "paused"
			} else {
				info.Status = "stopped"
			}
		} else if info.Title == "" && info.DurationMs == nil {
			info.Status = "stopped"
		} else {
			info.Status = "unknown"
		}

		rawActive := raw.ActivePlayer
		if rawActive == "" {
			rawActive = raw.BundleIdentifier
		}
		if rawActive == "" {
			rawActive = raw.Player
		}
		if cleaned, ok := NormalizePlayerName(rawActive); ok {
			info.ActivePlayer = cleaned
		}
		info.Players = normalizePlayersSlice(raw.Players, info.ActivePlayer)

		if raw.CanSeek != nil {
			info.CanSeek = *raw.CanSeek
		} else {
			info.CanSeek = info.DurationMs != nil && *info.DurationMs > 0 && (info.Status == "playing" || info.Status == "paused")
		}

		b64 := raw.ArtworkBase64
		if b64 == "" {
			b64 = raw.ArtworkData
		}
		if cache != nil && strings.TrimSpace(b64) != "" {
			if h := cache.StoreBase64(b64); h != "" {
				info.ArtworkHash = &h
			}
		}
		return info
	}

	firstLine := strings.Split(strings.ReplaceAll(stdout, "\r\n", "\n"), "\n")[0]
	parts := strings.Split(firstLine, "\t")
	info := RichMediaInfo{
		Status:  NormalizePlaybackStatus(parts[0]),
		Players: []string{},
	}
	if len(parts) > 1 {
		info.Title = truncateRunes(strings.TrimSpace(parts[1]), 200)
	}
	if len(parts) > 2 {
		info.Artist = truncateRunes(strings.TrimSpace(parts[2]), 200)
	}
	if len(parts) > 3 {
		if v := parseNonNegativeInt64(parts[3]); v != nil {
			if goos == "linux" {
				ms := *v / 1000
				info.PositionMs = &ms
			} else {
				info.PositionMs = v
			}
		}
	}
	if len(parts) > 4 {
		if v := parseNonNegativeInt64(parts[4]); v != nil && *v > 0 {
			if goos == "linux" {
				ms := *v / 1000
				if ms > 0 {
					info.DurationMs = &ms
				}
			} else {
				info.DurationMs = v
			}
		}
	}
	if len(parts) > 5 {
		if cleaned, ok := NormalizePlayerName(parts[5]); ok {
			info.ActivePlayer = cleaned
		}
	}
	if info.ActivePlayer != "" {
		info.Players = []string{info.ActivePlayer}
	}
	if len(parts) > 6 {
		if goos == "linux" {
			if cache != nil {
				if h := cache.StoreLocalFileURL(parts[6]); h != "" {
					info.ArtworkHash = &h
				}
			}
		} else if goos == "darwin" {
			csv := strings.Split(parts[6], ",")
			info.Players = normalizePlayersSlice(csv, info.ActivePlayer)
		}
	}
	info.CanSeek = info.DurationMs != nil && *info.DurationMs > 0 && (info.Status == "playing" || info.Status == "paused")
	return info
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

// ParsePactlSinksOutput parses "pactl list sinks" and "pactl get-default-sink" stdout into AudioOutput entries.
func ParsePactlSinksOutput(listStdout, defaultSinkStdout string) []AudioOutput {
	if strings.TrimSpace(listStdout) == "" {
		return []AudioOutput{}
	}
	defaultSink := ""
	if defLines := strings.Split(strings.ReplaceAll(defaultSinkStdout, "\r\n", "\n"), "\n"); len(defLines) > 0 {
		defaultSink = strings.TrimSpace(defLines[0])
	}
	normalized := strings.ReplaceAll(listStdout, "\r\n", "\n")
	locs := rePactlSinkHeader.FindAllStringIndex(normalized, -1)
	if len(locs) == 0 {
		return []AudioOutput{}
	}

	seen := make(map[string]struct{})
	outputs := make([]AudioOutput, 0, len(locs))
	for i, loc := range locs {
		start := loc[0]
		end := len(normalized)
		if i+1 < len(locs) {
			end = locs[i+1][0]
		}
		block := normalized[start:end]
		var (
			id          string
			description string
			volume      *int
			muted       *bool
		)
		for _, rawLine := range strings.Split(block, "\n") {
			line := strings.TrimSpace(rawLine)
			switch {
			case strings.HasPrefix(line, "Name:"):
				if cleaned, ok := NormalizeAudioOutputID(strings.TrimPrefix(line, "Name:"), false); ok {
					id = cleaned
				}
			case strings.HasPrefix(line, "Description:"):
				description = strings.TrimSpace(strings.TrimPrefix(line, "Description:"))
			case strings.HasPrefix(line, "Mute:"):
				muted = ParsePactlMuteOutput(strings.TrimPrefix(line, "Mute:"))
			case strings.HasPrefix(line, "Volume:") && volume == nil:
				volume = ParsePactlVolumeOutput(strings.TrimPrefix(line, "Volume:"))
			}
		}
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		outputs = append(outputs, AudioOutput{
			ID:           id,
			Name:         SanitizeAudioOutputName(description, id),
			Volume:       volume,
			Muted:        muted,
			IsDefault:    defaultSink != "" && id == defaultSink,
			CanSetVolume: true,
			CanMute:      true,
		})
		if len(outputs) >= MaxAudioOutputs {
			break
		}
	}
	return outputs
}

// ParseWinAudioOutputs parses tab-separated lines emitted by AbAudio.List().
func ParseWinAudioOutputs(stdout string) []AudioOutput {
	if strings.TrimSpace(stdout) == "" {
		return []AudioOutput{}
	}
	seen := make(map[string]struct{})
	outputs := make([]AudioOutput, 0)
	for _, rawLine := range strings.Split(strings.ReplaceAll(stdout, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		parts := strings.Split(line, "\t")
		if len(parts) < 5 {
			continue
		}
		id, ok := NormalizeAudioOutputID(parts[0], true)
		if !ok {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		name := SanitizeAudioOutputName(parts[1], id)
		var volPtr *int
		if f, err := strconv.ParseFloat(strings.TrimSpace(parts[2]), 64); err == nil {
			if clamped, ok := ClampVolume(f); ok {
				volPtr = &clamped
			}
		}
		var mutePtr *bool
		switch strings.ToLower(strings.TrimSpace(parts[3])) {
		case "true", "1":
			b := true
			mutePtr = &b
		case "false", "0":
			b := false
			mutePtr = &b
		}
		isDefault := strings.EqualFold(strings.TrimSpace(parts[4]), "true")
		outputs = append(outputs, AudioOutput{
			ID:           id,
			Name:         name,
			Volume:       volPtr,
			Muted:        mutePtr,
			IsDefault:    isDefault,
			CanSetVolume: true,
			CanMute:      true,
		})
		if len(outputs) >= MaxAudioOutputs {
			break
		}
	}
	return outputs
}

func parseMacSwitchAudioLine(line string) (id string, name string, ok bool) {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" {
		return "", "", false
	}
	if strings.HasPrefix(trimmed, "{") {
		var obj struct {
			ID   json.RawMessage `json:"id"`
			Name string          `json:"name"`
		}
		if err := json.Unmarshal([]byte(trimmed), &obj); err != nil {
			return "", "", false
		}
		rawID := ""
		if len(obj.ID) > 0 && string(obj.ID) != "null" {
			var s string
			if err := json.Unmarshal(obj.ID, &s); err == nil {
				rawID = strings.TrimSpace(s)
			} else {
				var n int64
				if err := json.Unmarshal(obj.ID, &n); err == nil {
					rawID = strconv.FormatInt(n, 10)
				}
			}
		}
		if rawID == "" {
			rawID = strings.TrimSpace(obj.Name)
		}
		validID, valid := NormalizeAudioOutputID(rawID, true)
		if !valid {
			return "", "", false
		}
		return validID, SanitizeAudioOutputName(obj.Name, validID), true
	}
	validID, valid := NormalizeAudioOutputID(trimmed, true)
	if !valid {
		return "", "", false
	}
	return validID, SanitizeAudioOutputName(trimmed, validID), true
}

// ParseMacAudioOutputs parses SwitchAudioSource output listings and merges master volume/mute for the active default.
func ParseMacAudioOutputs(listStdout, currentStdout string, masterVolume *int, masterMuted *bool) []AudioOutput {
	if strings.TrimSpace(listStdout) == "" {
		return []AudioOutput{}
	}
	var curID, curName string
	var hasCur bool
	if curLines := strings.Split(strings.ReplaceAll(currentStdout, "\r\n", "\n"), "\n"); len(curLines) > 0 {
		curID, curName, hasCur = parseMacSwitchAudioLine(curLines[0])
	}
	seen := make(map[string]struct{})
	outputs := make([]AudioOutput, 0)
	for _, rawLine := range strings.Split(strings.ReplaceAll(listStdout, "\r\n", "\n"), "\n") {
		id, name, ok := parseMacSwitchAudioLine(rawLine)
		if !ok {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		isDef := hasCur && (id == curID || name == curName)
		var vol *int
		var mut *bool
		if isDef {
			vol = masterVolume
			mut = masterMuted
		}
		outputs = append(outputs, AudioOutput{
			ID:           id,
			Name:         name,
			Volume:       vol,
			Muted:        mut,
			IsDefault:    isDef,
			CanSetVolume: isDef,
			CanMute:      isDef,
		})
		if len(outputs) >= MaxAudioOutputs {
			break
		}
	}
	return outputs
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

// Config configures a Controller.
type Config struct {
	GOOS            string
	LookPath        LookPathFunc
	Runner          Runner
	ReadArtworkFile ReadFileFunc
	Timeout         time.Duration
	Now             func() time.Time
}

// Controller executes OS media and volume operations safely.
type Controller struct {
	goos           string
	caps           Capabilities
	nowPlayingBin  string
	audioSwitchBin string
	runner         Runner
	timeout        time.Duration
	now            func() time.Time
	artwork        *ArtworkCache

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
	npBin := ""
	switchBin := ""
	if goos == "darwin" {
		npBin = findMacNowPlayingBin(cfg.LookPath)
		switchBin = findMacAudioSwitchBin(cfg.LookPath)
	}
	return &Controller{
		goos:           goos,
		caps:           ProbeCapabilities(goos, cfg.LookPath),
		nowPlayingBin:  npBin,
		audioSwitchBin: switchBin,
		runner:         runner,
		timeout:        timeout,
		now:            nowFn,
		artwork:        NewArtworkCache(MaxArtworkBytes, MaxArtworkCacheEntries, cfg.ReadArtworkFile),
	}
}

func (c *Controller) Capabilities() Capabilities {
	return c.caps
}

func (c *Controller) commandOptions() CommandOptions {
	c.mu.Lock()
	player := c.selectedPlayer
	c.mu.Unlock()
	return CommandOptions{
		Player:         player,
		NowPlayingBin:  c.nowPlayingBin,
		AudioSwitchBin: c.audioSwitchBin,
	}
}

func (c *Controller) GetArtwork(hash string) (ArtworkEntry, bool) {
	return c.artwork.Get(hash)
}

func (c *Controller) StoreArtwork(data []byte) string {
	return c.artwork.Store(data)
}

func (c *Controller) DisabledState() MediaState {
	return MediaState{
		Enabled:      false,
		Title:        "",
		Artist:       "",
		Status:       "stopped",
		PositionMs:   nil,
		DurationMs:   nil,
		CanSeek:      false,
		ActivePlayer: "",
		Players:      []string{},
		ArtworkHash:  nil,
		Volume:       nil,
		Muted:        nil,
		AudioOutputs: []AudioOutput{},
		Capabilities: c.caps,
		UpdatedAt:    c.now().UnixMilli(),
	}
}

func (c *Controller) runSpec(ctx context.Context, spec CmdSpec) (string, error) {
	cmdCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	return c.runner(cmdCtx, spec.File, spec.Args...)
}

func (c *Controller) executeMutation(
	ctx context.Context,
	capable bool,
	buildSpec func() (CmdSpec, bool),
	unavailableMsg string,
	execFailedMsg string,
) (MediaState, *CommandError) {
	if !capable {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: unavailableMsg,
		}
	}
	spec, ok := buildSpec()
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: unavailableMsg,
		}
	}
	if _, err := c.runSpec(ctx, spec); err != nil {
		return MediaState{}, &CommandError{
			Code:    "EXECUTION_FAILED",
			Reason:  "execution_failed",
			Message: execFailedMsg,
		}
	}
	return c.ReadState(ctx, true), nil
}

func (c *Controller) ReadState(ctx context.Context, enabled bool) MediaState {
	if !enabled {
		return c.DisabledState()
	}
	st := MediaState{
		Enabled:      true,
		Status:       "stopped",
		Players:      []string{},
		AudioOutputs: []AudioOutput{},
		Capabilities: c.caps,
		UpdatedAt:    c.now().UnixMilli(),
	}
	if c.caps.Media {
		var listedPlayers []string
		if listSpec, ok := BuildListPlayersArgs(c.goos); ok {
			if listOut, listErr := c.runSpec(ctx, listSpec); listErr == nil {
				listedPlayers = ParsePlayerListOutput(listOut)
				c.mu.Lock()
				if c.selectedPlayer != "" {
					found := false
					for _, p := range listedPlayers {
						if p == c.selectedPlayer {
							found = true
							break
						}
					}
					if !found {
						c.selectedPlayer = ""
					}
				}
				c.mu.Unlock()
			}
		}

		opts := c.commandOptions()
		if spec, ok := BuildMediaStateArgsWithOptions(c.goos, opts); ok {
			if out, err := c.runSpec(ctx, spec); err == nil {
				info := ParseRichMediaStateOutput(out, c.goos, c.artwork)
				st.Status = info.Status
				st.Title = info.Title
				st.Artist = info.Artist
				st.PositionMs = info.PositionMs
				st.DurationMs = info.DurationMs
				st.CanSeek = info.CanSeek
				st.ActivePlayer = info.ActivePlayer
				st.Players = info.Players
				st.ArtworkHash = info.ArtworkHash
			}
		}

		if len(listedPlayers) > 0 {
			active := st.ActivePlayer
			if active == "" {
				active = opts.Player
			}
			st.Players = normalizePlayersSlice(listedPlayers, active)
		}
		if st.ActivePlayer == "" && opts.Player != "" {
			st.ActivePlayer = opts.Player
		}
		if st.Players == nil {
			st.Players = []string{}
		}
	}
	if c.caps.Volume || c.caps.OutputSwitch {
		if c.goos == "linux" && c.caps.OutputSwitch {
			listSpecs := BuildAudioOutputsStateArgs(c.goos, CommandOptions{})
			if len(listSpecs) == 2 {
				if listOut, err := c.runSpec(ctx, listSpecs[0]); err == nil && strings.TrimSpace(listOut) != "" {
					defaultOut, _ := c.runSpec(ctx, listSpecs[1])
					st.AudioOutputs = ParsePactlSinksOutput(listOut, defaultOut)
				}
			}
		} else if (c.goos == "windows" || c.goos == "win32") && c.caps.OutputSwitch {
			listSpecs := BuildAudioOutputsStateArgs(c.goos, CommandOptions{})
			if len(listSpecs) >= 1 {
				if listOut, err := c.runSpec(ctx, listSpecs[0]); err == nil {
					st.AudioOutputs = ParseWinAudioOutputs(listOut)
				}
			}
		}

		for _, out := range st.AudioOutputs {
			if out.IsDefault {
				st.Volume = out.Volume
				st.Muted = out.Muted
				break
			}
		}

		if c.caps.Volume && (st.Volume == nil || st.Muted == nil) {
			specs := BuildVolumeStateArgs(c.goos)
			if c.goos == "linux" && len(specs) == 2 {
				if st.Volume == nil {
					if volOut, err := c.runSpec(ctx, specs[0]); err == nil {
						st.Volume = ParsePactlVolumeOutput(volOut)
					}
				}
				if st.Muted == nil {
					if muteOut, err := c.runSpec(ctx, specs[1]); err == nil {
						st.Muted = ParsePactlMuteOutput(muteOut)
					}
				}
			} else if len(specs) >= 1 {
				if out, err := c.runSpec(ctx, specs[0]); err == nil {
					vol, mut := ParseTabVolumeOutput(out)
					if st.Volume == nil {
						st.Volume = vol
					}
					if st.Muted == nil {
						st.Muted = mut
					}
				}
			}
		}

		if c.goos == "darwin" && c.caps.OutputSwitch {
			listSpecs := BuildAudioOutputsStateArgs(c.goos, CommandOptions{AudioSwitchBin: c.audioSwitchBin})
			if len(listSpecs) == 2 {
				if listOut, err := c.runSpec(ctx, listSpecs[0]); err == nil {
					currentOut, _ := c.runSpec(ctx, listSpecs[1])
					st.AudioOutputs = ParseMacAudioOutputs(listOut, currentOut, st.Volume, st.Muted)
				}
			}
		}
	}
	if st.AudioOutputs == nil {
		st.AudioOutputs = []AudioOutput{}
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
	return c.executeMutation(
		ctx,
		c.caps.Media,
		func() (CmdSpec, bool) { return BuildMediaCommandArgsWithOptions(c.goos, norm, c.commandOptions()) },
		"Media playback control is unavailable on this host",
		"Failed to execute host media command",
	)
}

func (c *Controller) Seek(ctx context.Context, rawPositionMs float64) (MediaState, *CommandError) {
	posMs, ok := NormalizePositionMs(rawPositionMs)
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
	spec, ok := BuildMediaSeekArgs(c.goos, float64(posMs), c.commandOptions())
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Media seeking is unavailable on this host",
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
	cleaned, ok := NormalizePlayerName(rawPlayer)
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_player",
			Message: "Invalid media player identifier",
		}
	}
	if !c.caps.Media {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Media playback control is unavailable on this host",
		}
	}
	c.mu.Lock()
	c.selectedPlayer = cleaned
	c.mu.Unlock()
	return c.ReadState(ctx, true), nil
}

func (c *Controller) SetVolume(ctx context.Context, rawVolume float64) (MediaState, *CommandError) {
	return c.SetVolumeForOutput(ctx, rawVolume, "")
}

func (c *Controller) SetVolumeForOutput(ctx context.Context, rawVolume float64, rawOutputID string) (MediaState, *CommandError) {
	clamped, ok := ClampVolume(rawVolume)
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_volume",
			Message: "Volume must be a number between 0 and 100",
		}
	}
	outputID, ok := NormalizeAudioOutputID(rawOutputID, false)
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_output_id",
			Message: "Invalid audio output identifier",
		}
	}
	if outputID != "" && !c.caps.PerSinkVolume {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Per-output volume control is unavailable on this host",
		}
	}
	return c.executeMutation(
		ctx,
		c.caps.Volume,
		func() (CmdSpec, bool) {
			return BuildVolumeSetArgsWithOptions(c.goos, float64(clamped), CommandOptions{OutputID: outputID})
		},
		"Volume control is unavailable on this host",
		"Failed to update host volume",
	)
}

func (c *Controller) SetMute(ctx context.Context, muted *bool) (MediaState, *CommandError) {
	return c.SetMuteForOutput(ctx, muted, "")
}

func (c *Controller) SetMuteForOutput(ctx context.Context, muted *bool, rawOutputID string) (MediaState, *CommandError) {
	outputID, ok := NormalizeAudioOutputID(rawOutputID, false)
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_output_id",
			Message: "Invalid audio output identifier",
		}
	}
	if outputID != "" && !c.caps.PerSinkVolume {
		return MediaState{}, &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Per-output mute control is unavailable on this host",
		}
	}
	return c.executeMutation(
		ctx,
		c.caps.Volume,
		func() (CmdSpec, bool) {
			return BuildVolumeMuteArgsWithOptions(c.goos, muted, CommandOptions{OutputID: outputID})
		},
		"Volume mute control is unavailable on this host",
		"Failed to toggle host mute",
	)
}

func (c *Controller) SelectAudioOutput(ctx context.Context, rawOutputID string) (MediaState, *CommandError) {
	outputID, ok := NormalizeAudioOutputID(rawOutputID, true)
	if !ok {
		return MediaState{}, &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_output_id",
			Message: "Invalid audio output identifier",
		}
	}
	return c.executeMutation(
		ctx,
		c.caps.OutputSwitch,
		func() (CmdSpec, bool) {
			return BuildAudioOutputSelectArgs(c.goos, outputID, CommandOptions{AudioSwitchBin: c.audioSwitchBin})
		},
		"Audio output switching is unavailable on this host",
		"Failed to switch host audio output",
	)
}

// StateSignature returns a comparable signature ignoring UpdatedAt.
func StateSignature(st MediaState) string {
	type sig struct {
		Enabled      bool          `json:"enabled"`
		Title        string        `json:"title"`
		Artist       string        `json:"artist"`
		Status       string        `json:"status"`
		PositionMs   *int64        `json:"positionMs"`
		DurationMs   *int64        `json:"durationMs"`
		CanSeek      bool          `json:"canSeek"`
		ActivePlayer string        `json:"activePlayer"`
		Players      []string      `json:"players"`
		ArtworkHash  *string       `json:"artworkHash"`
		Volume       *int          `json:"volume"`
		Muted        *bool         `json:"muted"`
		AudioOutputs []AudioOutput `json:"audioOutputs"`
		Caps         Capabilities  `json:"capabilities"`
	}
	players := st.Players
	if players == nil {
		players = []string{}
	}
	outputs := st.AudioOutputs
	if outputs == nil {
		outputs = []AudioOutput{}
	}
	raw, _ := json.Marshal(sig{
		Enabled:      st.Enabled,
		Title:        st.Title,
		Artist:       st.Artist,
		Status:       st.Status,
		PositionMs:   st.PositionMs,
		DurationMs:   st.DurationMs,
		CanSeek:      st.CanSeek,
		ActivePlayer: st.ActivePlayer,
		Players:      players,
		ArtworkHash:  st.ArtworkHash,
		Volume:       st.Volume,
		Muted:        st.Muted,
		AudioOutputs: outputs,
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
				AudioOutputs: []AudioOutput{},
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
