package osclip

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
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
	MaxTextBytes       = 256 * 1024
	MaxImageBytes      = 10 * 1024 * 1024
	DefaultPollEvery   = 600 * time.Millisecond
	DefaultWriteTimout = 4 * time.Second
)

var (
	reMacPNG  = regexp.MustCompile(`«class PNGf»,\s*(\d+)`)
	reMacJPEG = regexp.MustCompile(`(?:«class JPEG»|JPEG picture),\s*(\d+)`)
	reMacTIFF = regexp.MustCompile(`(?:«class TIFF»|TIFF picture),\s*(\d+)`)
)

// MacImageDesc describes an image flavor reported by macOS `clipboard info`.
type MacImageDesc struct {
	AppleClass string
	Ext        string
	MimeType   string
	Size       int64
	Signature  string
}

// ParseMacClipboardImageInfo extracts the preferred image flavor from `osascript -e 'clipboard info'`.
func ParseMacClipboardImageInfo(info string) (MacImageDesc, bool) {
	if strings.TrimSpace(info) == "" {
		return MacImageDesc{}, false
	}
	candidates := []struct {
		re         *regexp.Regexp
		appleClass string
		ext        string
		mime       string
	}{
		{reMacPNG, "PNGf", "png", "image/png"},
		{reMacJPEG, "JPEG", "jpg", "image/jpeg"},
		{reMacTIFF, "TIFF", "tiff", "image/tiff"},
	}
	for _, c := range candidates {
		m := c.re.FindStringSubmatch(info)
		if len(m) < 2 {
			continue
		}
		sz, err := strconv.ParseInt(m[1], 10, 64)
		if err != nil || sz <= 0 {
			continue
		}
		return MacImageDesc{
			AppleClass: c.appleClass,
			Ext:        c.ext,
			MimeType:   c.mime,
			Size:       sz,
			Signature:  fmt.Sprintf("%s:%d", c.appleClass, sz),
		}, true
	}
	return MacImageDesc{}, false
}

// FormatMacWatcherScript returns a JXA script emitting NSPasteboard changeCount updates.
func FormatMacWatcherScript(interval time.Duration) string {
	ms := interval.Milliseconds()
	if ms < 100 {
		ms = 100
	}
	secs := float64(ms) / 1000.0
	return strings.Join([]string{
		"ObjC.import('AppKit');",
		"ObjC.import('Foundation');",
		"const pb = $.NSPasteboard.generalPasteboard;",
		"const out = $.NSFileHandle.fileHandleWithStandardOutput;",
		"let last = Number(pb.changeCount);",
		"while (true) {",
		fmt.Sprintf("  $.NSThread.sleepForTimeInterval(%.3f);", secs),
		"  const count = Number(pb.changeCount);",
		"  if (count !== last) {",
		"    last = count;",
		"    const data = $(String(count) + '\\n').dataUsingEncoding($.NSUTF8StringEncoding);",
		"    out.writeData(data);",
		"  }",
		"}",
	}, "\n")
}

// FormatWinWatcherScript returns a PowerShell script emitting clipboard sequence bumps.
func FormatWinWatcherScript(interval time.Duration) string {
	ms := interval.Milliseconds()
	if ms < 100 {
		ms = 100
	}
	return strings.Join([]string{
		`Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class AirBridgeClipSeq { [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber(); }'`,
		`$last = [AirBridgeClipSeq]::GetClipboardSequenceNumber()`,
		`while ($true) {`,
		fmt.Sprintf(`  Start-Sleep -Milliseconds %d`, ms),
		`  $seq = [AirBridgeClipSeq]::GetClipboardSequenceNumber()`,
		`  if ($seq -ne $last) {`,
		`    $last = $seq`,
		`    [Console]::Out.WriteLine($seq)`,
		`    [Console]::Out.Flush()`,
		`  }`,
		`}`,
	}, "\n")
}

// Config configures the host OS clipboard watcher and writer.
type Config struct {
	Platform    string
	PollEvery   time.Duration
	SeedOnStart bool
	CanSync     func() bool
	OnText      func(text string)
	OnImage     func(data []byte, filename string)

	// Optional overrides for unit tests.
	readText      func() string
	readImageSig  func() string
	readImageData func(sig string) ([]byte, string, bool)
	getenv        func(string) string
	lookPath      func(string) (string, error)
}

// Capabilities describes host OS clipboard sync support and diagnostics.
type Capabilities struct {
	Supported     bool     `json:"supported"`
	CanRead       bool     `json:"canRead"`
	CanWrite      bool     `json:"canWrite"`
	CanReadImage  bool     `json:"canReadImage"`
	CanWriteImage bool     `json:"canWriteImage"`
	WatchMode     string   `json:"watchMode"`
	DisplayServer string   `json:"displayServer"`
	ReadTool      string   `json:"readTool"`
	WriteTool     string   `json:"writeTool"`
	MissingTools  []string `json:"missingTools"`
	Hint          string   `json:"hint"`
}

// Watcher monitors the host OS clipboard for text and image changes (including screenshots)
// and supports echo-suppressed writes back to the host OS clipboard.
type Watcher struct {
	cfg Config

	linuxSession      string
	linuxCopyTool     string
	linuxCopyPath     string
	linuxPasteTool    string
	linuxPastePath    string
	linuxMissingTools []string
	linuxHint         string

	mu                 sync.Mutex
	lastText           string
	lastImageHash      string
	lastImageSig       string
	lastSeq            string
	cachedLinuxImgSig  string
	cachedLinuxImgData []byte
	cachedLinuxImgExt  string
	watcherCancel      context.CancelFunc
	watcherRunning     bool
	parentCtx          context.Context
	parentCancel       context.CancelFunc
	stopped            bool
	seedDone           bool
	checkMu            sync.Mutex
	notifyChangeCh     chan struct{}
	fallbackPolling    bool
}

type linuxToolProbe struct {
	session      string
	copyTool     string
	copyPath     string
	pasteTool    string
	pastePath    string
	missingTools []string
	hint         string
}

func probeLinuxClipboardTools(getenv func(string) string, lookPath func(string) (string, error)) linuxToolProbe {
	hasWayland := strings.TrimSpace(getenv("WAYLAND_DISPLAY")) != ""
	hasX11 := strings.TrimSpace(getenv("DISPLAY")) != ""
	if !hasWayland && !hasX11 {
		return linuxToolProbe{
			session:      "headless",
			missingTools: []string{},
			hint:         "No Linux display server detected (WAYLAND_DISPLAY or DISPLAY is unset).",
		}
	}

	probeX11 := func() (linuxToolProbe, bool) {
		if p, err := lookPath("xclip"); err == nil && p != "" {
			return linuxToolProbe{
				session:      "x11",
				copyTool:     "xclip",
				copyPath:     p,
				pasteTool:    "xclip",
				pastePath:    p,
				missingTools: []string{},
			}, true
		}
		if p, err := lookPath("xsel"); err == nil && p != "" {
			return linuxToolProbe{
				session:      "x11",
				copyTool:     "xsel",
				copyPath:     p,
				pasteTool:    "xsel",
				pastePath:    p,
				missingTools: []string{},
				hint:         "Install xclip to enable clipboard image sync on Linux X11.",
			}, true
		}
		return linuxToolProbe{
			session:      "x11",
			missingTools: []string{"xclip", "xsel"},
			hint:         "Install xclip (recommended for text and images) or xsel to enable Linux X11 clipboard sync.",
		}, false
	}

	if hasWayland {
		wlCopy, wlCopyErr := lookPath("wl-copy")
		wlPaste, wlPasteErr := lookPath("wl-paste")
		hasWlCopy := wlCopyErr == nil && wlCopy != ""
		hasWlPaste := wlPasteErr == nil && wlPaste != ""
		if hasWlCopy && hasWlPaste {
			return linuxToolProbe{
				session:      "wayland",
				copyTool:     "wl-copy",
				copyPath:     wlCopy,
				pasteTool:    "wl-paste",
				pastePath:    wlPaste,
				missingTools: []string{},
			}
		}
		// If Wayland tools are incomplete/missing and XWayland DISPLAY is available, fall back to X11.
		if hasX11 {
			if x11Probe, ok := probeX11(); ok {
				return x11Probe
			}
		}
		var missing []string
		var hint string
		var copyTool, copyPath, pasteTool, pastePath string
		if hasWlCopy {
			copyTool, copyPath = "wl-copy", wlCopy
		} else {
			missing = append(missing, "wl-copy")
		}
		if hasWlPaste {
			pasteTool, pastePath = "wl-paste", wlPaste
		} else {
			missing = append(missing, "wl-paste")
		}
		switch {
		case !hasWlCopy && !hasWlPaste:
			missing = []string{"wl-paste", "wl-copy"}
			hint = "Install wl-clipboard (wl-paste and wl-copy) to enable Linux Wayland clipboard sync."
		case !hasWlPaste:
			hint = "Install wl-clipboard (wl-paste) to enable Linux Wayland clipboard reading."
		default:
			hint = "Install wl-clipboard (wl-copy) to enable Linux Wayland clipboard writing."
		}
		return linuxToolProbe{
			session:      "wayland",
			copyTool:     copyTool,
			copyPath:     copyPath,
			pasteTool:    pasteTool,
			pastePath:    pastePath,
			missingTools: missing,
			hint:         hint,
		}
	}

	x11Probe, _ := probeX11()
	return x11Probe
}

func New(cfg Config) *Watcher {
	if cfg.Platform == "" {
		cfg.Platform = runtime.GOOS
	}
	if cfg.PollEvery <= 0 {
		cfg.PollEvery = DefaultPollEvery
	}
	if cfg.getenv == nil {
		cfg.getenv = os.Getenv
	}
	if cfg.lookPath == nil {
		cfg.lookPath = exec.LookPath
	}
	w := &Watcher{
		cfg:            cfg,
		notifyChangeCh: make(chan struct{}, 1),
	}
	if w.cfg.Platform == "linux" {
		probe := probeLinuxClipboardTools(w.cfg.getenv, w.cfg.lookPath)
		w.linuxSession = probe.session
		w.linuxCopyTool = probe.copyTool
		w.linuxCopyPath = probe.copyPath
		w.linuxPasteTool = probe.pasteTool
		w.linuxPastePath = probe.pastePath
		w.linuxMissingTools = probe.missingTools
		w.linuxHint = probe.hint
		if w.linuxPasteTool != "" && w.linuxPasteTool != "wl-paste" {
			w.fallbackPolling = true
		}
	}
	if w.cfg.readText == nil {
		w.cfg.readText = w.defaultReadText
	}
	if w.cfg.readImageSig == nil {
		w.cfg.readImageSig = w.defaultReadImageSig
	}
	if w.cfg.readImageData == nil {
		w.cfg.readImageData = w.defaultReadImageData
	}
	return w
}

// Capabilities returns the host OS clipboard capability and diagnostic status.
func (w *Watcher) Capabilities() Capabilities {
	switch w.cfg.Platform {
	case "darwin":
		return Capabilities{
			Supported:     true,
			CanRead:       true,
			CanWrite:      true,
			CanReadImage:  true,
			CanWriteImage: true,
			WatchMode:     "watcher",
			DisplayServer: "",
			ReadTool:      "pbpaste",
			WriteTool:     "pbcopy",
			MissingTools:  []string{},
			Hint:          "",
		}
	case "windows":
		return Capabilities{
			Supported:     true,
			CanRead:       true,
			CanWrite:      true,
			CanReadImage:  true,
			CanWriteImage: true,
			WatchMode:     "watcher",
			DisplayServer: "",
			ReadTool:      "powershell",
			WriteTool:     "powershell",
			MissingTools:  []string{},
			Hint:          "",
		}
	case "linux":
		canRead := w.linuxPasteTool != ""
		canWrite := w.linuxCopyTool != ""
		canReadImage := w.linuxPasteTool == "wl-paste" || w.linuxPasteTool == "xclip"
		canWriteImage := w.linuxCopyTool == "wl-copy" || w.linuxCopyTool == "xclip"
		watchMode := "none"
		if canRead {
			if w.linuxPasteTool == "wl-paste" {
				watchMode = "watcher"
			} else {
				watchMode = "poll"
			}
		}
		missing := make([]string, len(w.linuxMissingTools))
		copy(missing, w.linuxMissingTools)
		return Capabilities{
			Supported:     canRead || canWrite,
			CanRead:       canRead,
			CanWrite:      canWrite,
			CanReadImage:  canReadImage,
			CanWriteImage: canWriteImage,
			WatchMode:     watchMode,
			DisplayServer: w.linuxSession,
			ReadTool:      w.linuxPasteTool,
			WriteTool:     w.linuxCopyTool,
			MissingTools:  missing,
			Hint:          w.linuxHint,
		}
	default:
		return Capabilities{
			Supported:     false,
			WatchMode:     "none",
			DisplayServer: "",
			MissingTools:  []string{},
			Hint:          "Host OS clipboard sync is not supported on this platform.",
		}
	}
}

func (w *Watcher) Supported() bool {
	if w.cfg.Platform == "darwin" || w.cfg.Platform == "windows" {
		return true
	}
	if w.cfg.Platform == "linux" {
		return w.linuxCopyTool != "" || w.linuxPasteTool != ""
	}
	return false
}

func (w *Watcher) watchSupported() bool {
	if w.cfg.Platform == "darwin" || w.cfg.Platform == "windows" {
		return true
	}
	if w.cfg.Platform == "linux" {
		return w.linuxPasteTool != ""
	}
	return false
}

func (w *Watcher) SetLastText(text string) {
	w.mu.Lock()
	w.lastText = text
	w.mu.Unlock()
}

func (w *Watcher) SetLastImageHash(sha string) {
	w.mu.Lock()
	w.lastImageHash = strings.ToLower(strings.TrimSpace(sha))
	w.mu.Unlock()
}

func (w *Watcher) canSync() bool {
	if w.cfg.CanSync == nil {
		return true
	}
	return w.cfg.CanSync()
}

// Start seeds current clipboard state (if enabled) and begins watching lazily.
func (w *Watcher) Start(ctx context.Context) {
	if !w.watchSupported() {
		return
	}
	pCtx, pCancel := context.WithCancel(ctx)
	w.mu.Lock()
	if w.parentCtx != nil || w.stopped {
		w.mu.Unlock()
		pCancel()
		return
	}
	w.parentCtx = pCtx
	w.parentCancel = pCancel
	w.mu.Unlock()

	go func() {
		if w.cfg.SeedOnStart {
			if txt := w.cfg.readText(); txt != "" {
				w.SetLastText(txt)
			}
			if sig := w.cfg.readImageSig(); sig != "" {
				w.mu.Lock()
				w.lastImageSig = sig
				w.mu.Unlock()
				if data, _, ok := w.cfg.readImageData(sig); ok && len(data) > 0 {
					w.SetLastImageHash(sha256Hex(data))
				}
			}
		}
		w.mu.Lock()
		w.seedDone = true
		w.mu.Unlock()
		w.NotifyStateChanged()
	}()
}

// Stop terminates any active OS watcher subprocess cleanly.
func (w *Watcher) Stop() {
	w.mu.Lock()
	w.stopped = true
	pCancel := w.parentCancel
	wCancel := w.watcherCancel
	w.watcherCancel = nil
	w.watcherRunning = false
	w.mu.Unlock()
	if wCancel != nil {
		wCancel()
	}
	if pCancel != nil {
		pCancel()
	}
}

// NotifyStateChanged starts or stops the persistent watcher based on connected clients and room settings.
func (w *Watcher) NotifyStateChanged() {
	if !w.watchSupported() {
		return
	}
	w.mu.Lock()
	if w.stopped || !w.seedDone || w.parentCtx == nil {
		w.mu.Unlock()
		return
	}
	wantRun := w.canSync()
	running := w.watcherRunning
	pCtx := w.parentCtx
	if !wantRun {
		wCancel := w.watcherCancel
		w.watcherCancel = nil
		w.watcherRunning = false
		w.mu.Unlock()
		if wCancel != nil {
			wCancel()
		}
		return
	}
	if running {
		w.mu.Unlock()
		return
	}
	wCtx, wCancel := context.WithCancel(pCtx)
	w.watcherCancel = wCancel
	w.watcherRunning = true
	useFallback := w.fallbackPolling
	w.mu.Unlock()

	if useFallback {
		go w.runFallbackPoll(wCtx)
		return
	}
	go w.runPersistentWatcher(wCtx)
}

func (w *Watcher) runPersistentWatcher(ctx context.Context) {
	restarts := 0
	for {
		if ctx.Err() != nil {
			return
		}
		startedAt := time.Now()
		err := w.execWatcherOnce(ctx)
		if ctx.Err() != nil {
			return
		}
		if time.Since(startedAt) >= 30*time.Second {
			restarts = 0
		}
		restarts++
		if restarts >= 3 {
			w.mu.Lock()
			w.fallbackPolling = true
			w.mu.Unlock()
			w.runFallbackPoll(ctx)
			return
		}
		delay := time.Duration(restarts) * time.Second
		if err != nil {
			delay = time.Duration(restarts*2) * time.Second
		}
		t := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-t.C:
		}
	}
}

func (w *Watcher) execWatcherOnce(ctx context.Context) error {
	var cmd *exec.Cmd
	dedupSeq := true
	if w.cfg.Platform == "darwin" {
		cmd = exec.CommandContext(ctx, "osascript", "-l", "JavaScript", "-e", FormatMacWatcherScript(w.cfg.PollEvery))
		cmd.Env = macUTF8Env()
	} else if w.cfg.Platform == "linux" {
		if w.linuxPasteTool != "wl-paste" || w.linuxPastePath == "" {
			return errors.New("wayland wl-paste watcher unavailable")
		}
		cmd = exec.CommandContext(ctx, w.linuxPastePath, "--watch", "echo", "change")
		dedupSeq = false
	} else {
		cmd = exec.CommandContext(ctx, "powershell", "-STA", "-NoProfile", "-Command", FormatWinWatcherScript(w.cfg.PollEvery))
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	scanner := bufio.NewScanner(stdout)
	for scanner.Scan() {
		seq := strings.TrimSpace(scanner.Text())
		if seq == "" {
			continue
		}
		if dedupSeq {
			w.mu.Lock()
			if seq == w.lastSeq {
				w.mu.Unlock()
				continue
			}
			w.lastSeq = seq
			w.mu.Unlock()
		}
		if !w.canSync() {
			w.NotifyStateChanged()
			_ = cmd.Process.Kill()
			break
		}
		w.CheckOnce()
	}
	return cmd.Wait()
}

func (w *Watcher) runFallbackPoll(ctx context.Context) {
	ticker := time.NewTicker(w.cfg.PollEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if !w.canSync() {
				w.NotifyStateChanged()
				return
			}
			w.CheckOnce()
		}
	}
}

// CheckOnce inspects the host clipboard, preferring changed images (screenshots) before text.
func (w *Watcher) CheckOnce() {
	w.checkMu.Lock()
	defer w.checkMu.Unlock()

	if !w.canSync() {
		return
	}

	if sig := w.cfg.readImageSig(); sig != "" {
		w.mu.Lock()
		prevSig := w.lastImageSig
		w.mu.Unlock()
		if sig != prevSig {
			data, filename, ok := w.cfg.readImageData(sig)
			w.mu.Lock()
			w.lastImageSig = sig
			w.mu.Unlock()
			if ok && len(data) > 0 && len(data) <= MaxImageBytes {
				hash := sha256Hex(data)
				w.mu.Lock()
				dup := hash == w.lastImageHash
				if !dup {
					w.lastImageHash = hash
				}
				w.mu.Unlock()
				if !dup && w.canSync() && w.cfg.OnImage != nil {
					w.cfg.OnImage(data, filename)
				}
			}
		}
		return
	}
	w.mu.Lock()
	w.lastImageSig = ""
	w.mu.Unlock()

	txt := w.cfg.readText()
	if txt == "" || strings.TrimSpace(txt) == "" || len(txt) > MaxTextBytes {
		return
	}
	w.mu.Lock()
	dup := txt == w.lastText
	if !dup {
		w.lastText = txt
	}
	w.mu.Unlock()
	if !dup && w.canSync() && w.cfg.OnText != nil {
		w.cfg.OnText(txt)
	}
}

// WriteText writes text to the host OS clipboard and suppresses watcher echo.
func (w *Watcher) WriteText(text string) error {
	if text == "" || len(text) > MaxTextBytes {
		return nil
	}
	w.SetLastText(text)
	if !w.Supported() {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), DefaultWriteTimout)
	defer cancel()

	var cmd *exec.Cmd
	if w.cfg.Platform == "darwin" {
		cmd = exec.CommandContext(ctx, "pbcopy")
		cmd.Env = macUTF8Env()
	} else if w.cfg.Platform == "linux" {
		switch w.linuxCopyTool {
		case "wl-copy":
			cmd = exec.CommandContext(ctx, w.linuxCopyPath)
		case "xclip":
			cmd = exec.CommandContext(ctx, w.linuxCopyPath, "-selection", "clipboard", "-i")
		case "xsel":
			cmd = exec.CommandContext(ctx, w.linuxCopyPath, "--clipboard", "--input")
		default:
			return nil
		}
		// Keep stdout/stderr unbound (os.DevNull) so forked clipboard daemons never hang write timeouts.
		cmd.Stdout = nil
		cmd.Stderr = nil
	} else {
		cmd = exec.CommandContext(ctx, "powershell", "-NoProfile", "-Command",
			"[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())")
	}
	cmd.Stdin = strings.NewReader(text)
	return cmd.Run()
}

// WriteImageFile writes an image file to the host OS clipboard and suppresses watcher echo.
func (w *Watcher) WriteImageFile(filePath, mimeType, sha string) error {
	if !filepath.IsAbs(filePath) {
		return errors.New("image path must be absolute")
	}
	if sha != "" {
		w.SetLastImageHash(sha)
	}
	if !w.Supported() {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), DefaultWriteTimout)
	defer cancel()

	if w.cfg.Platform == "darwin" {
		srcPath := filePath
		if mimeType != "image/png" {
			tmpDir, err := os.MkdirTemp("", "airbridge-clip-w-*")
			if err != nil {
				return err
			}
			defer os.RemoveAll(tmpDir)
			_ = os.Chmod(tmpDir, 0o700)
			tmpPng := filepath.Join(tmpDir, "write.png")
			sips := exec.CommandContext(ctx, "/usr/bin/sips", "-s", "format", "png", filePath, "--out", tmpPng)
			sips.Env = macUTF8Env()
			if err := sips.Run(); err != nil {
				return err
			}
			srcPath = tmpPng
		}
		script := strings.Join([]string{
			"on run argv",
			"set srcPath to item 1 of argv",
			"set the clipboard to (read (POSIX file srcPath) as «class PNGf»)",
			"end run",
		}, "\n")
		cmd := exec.CommandContext(ctx, "osascript", "-e", script, "--", srcPath)
		cmd.Env = macUTF8Env()
		return cmd.Run()
	}

	if w.cfg.Platform == "linux" {
		if w.linuxCopyTool == "" {
			return nil
		}
		mt := strings.TrimSpace(mimeType)
		if mt == "" {
			mt = "image/png"
		}
		f, err := os.Open(filePath)
		if err != nil {
			return err
		}
		defer f.Close()
		var cmd *exec.Cmd
		switch w.linuxCopyTool {
		case "wl-copy":
			cmd = exec.CommandContext(ctx, w.linuxCopyPath, "--type", mt)
		case "xclip":
			cmd = exec.CommandContext(ctx, w.linuxCopyPath, "-selection", "clipboard", "-t", mt, "-i")
		default:
			return nil
		}
		cmd.Stdin = f
		// Keep stdout/stderr unbound (os.DevNull) so forked clipboard daemons never hang write timeouts.
		cmd.Stdout = nil
		cmd.Stderr = nil
		return cmd.Run()
	}

	cmd := exec.CommandContext(ctx, "powershell", "-STA", "-NoProfile", "-Command",
		`Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $img = [System.Drawing.Image]::FromFile($env:AB_CLIP_IN); try { [System.Windows.Forms.Clipboard]::SetImage($img) } finally { $img.Dispose() }`)
	cmd.Env = append(os.Environ(), "AB_CLIP_IN="+filePath)
	return cmd.Run()
}

func (w *Watcher) defaultReadText() string {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	if w.cfg.Platform == "darwin" {
		data, err := runCommandBounded(ctx, "pbpaste", nil, macUTF8Env(), MaxTextBytes)
		if err != nil {
			return ""
		}
		return string(data)
	}
	if w.cfg.Platform == "windows" {
		data, err := runCommandBounded(ctx, "powershell", []string{
			"-NoProfile", "-Command",
			"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw",
		}, nil, MaxTextBytes)
		if err != nil {
			return ""
		}
		return string(data)
	}
	if w.cfg.Platform == "linux" {
		var data []byte
		var err error
		switch w.linuxPasteTool {
		case "wl-paste":
			data, err = runCommandBounded(ctx, w.linuxPastePath, []string{"--no-newline"}, nil, MaxTextBytes)
		case "xclip":
			data, err = runCommandBounded(ctx, w.linuxPastePath, []string{"-selection", "clipboard", "-t", "UTF8_STRING", "-o"}, nil, MaxTextBytes)
			if err != nil {
				data, err = runCommandBounded(ctx, w.linuxPastePath, []string{"-selection", "clipboard", "-o"}, nil, MaxTextBytes)
			}
		case "xsel":
			data, err = runCommandBounded(ctx, w.linuxPastePath, []string{"--clipboard", "--output"}, nil, MaxTextBytes)
		default:
			return ""
		}
		if err != nil || len(data) == 0 || bytes.IndexByte(data, 0) >= 0 {
			return ""
		}
		return string(data)
	}
	return ""
}

func parseLinuxImageMime(targetsOutput string) (mimeType, ext string, ok bool) {
	if strings.TrimSpace(targetsOutput) == "" {
		return "", "", false
	}
	offered := make(map[string]struct{})
	for _, line := range strings.Split(targetsOutput, "\n") {
		mt := strings.ToLower(strings.TrimSpace(line))
		if mt != "" {
			offered[mt] = struct{}{}
		}
	}
	preferred := []struct {
		mime string
		ext  string
	}{
		{"image/png", "png"},
		{"image/jpeg", "jpg"},
		{"image/webp", "webp"},
		{"image/gif", "gif"},
		{"image/bmp", "bmp"},
	}
	for _, c := range preferred {
		if _, found := offered[c.mime]; found {
			return c.mime, c.ext, true
		}
	}
	return "", "", false
}

func linuxImageExtForMime(mimeType string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(mimeType)) {
	case "image/png":
		return "png", true
	case "image/jpeg":
		return "jpg", true
	case "image/webp":
		return "webp", true
	case "image/gif":
		return "gif", true
	case "image/bmp":
		return "bmp", true
	default:
		return "", false
	}
}

func (w *Watcher) readLinuxImageBytes(ctx context.Context, mimeType string) ([]byte, bool) {
	var data []byte
	var err error
	switch w.linuxPasteTool {
	case "wl-paste":
		data, err = runCommandBounded(ctx, w.linuxPastePath, []string{"--type", mimeType}, nil, MaxImageBytes)
	case "xclip":
		data, err = runCommandBounded(ctx, w.linuxPastePath, []string{"-selection", "clipboard", "-t", mimeType, "-o"}, nil, MaxImageBytes)
	default:
		return nil, false
	}
	if err != nil || len(data) == 0 || int64(len(data)) > MaxImageBytes {
		return nil, false
	}
	return data, true
}

func (w *Watcher) defaultReadImageSig() string {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	if w.cfg.Platform == "darwin" {
		cmd := exec.CommandContext(ctx, "osascript", "-e", "clipboard info")
		cmd.Env = macUTF8Env()
		out, err := cmd.Output()
		if err != nil {
			return ""
		}
		desc, ok := ParseMacClipboardImageInfo(string(out))
		if !ok {
			return ""
		}
		return desc.Signature
	}
	if w.cfg.Platform == "windows" {
		cmd := exec.CommandContext(ctx, "powershell", "-STA", "-NoProfile", "-Command",
			`Add-Type -AssemblyName System.Windows.Forms; if ([System.Windows.Forms.Clipboard]::ContainsImage()) { $img = [System.Windows.Forms.Clipboard]::GetImage(); if ($img) { Write-Output ("WIN:" + $img.Width + "x" + $img.Height + ":" + $img.RawFormat.Guid.ToString()); $img.Dispose() } }`)
		out, err := cmd.Output()
		if err != nil {
			return ""
		}
		return strings.TrimSpace(string(out))
	}
	if w.cfg.Platform == "linux" {
		var listOut []byte
		var err error
		switch w.linuxPasteTool {
		case "wl-paste":
			listOut, err = runCommandBounded(ctx, w.linuxPastePath, []string{"--list-types"}, nil, 64*1024)
		case "xclip":
			listOut, err = runCommandBounded(ctx, w.linuxPastePath, []string{"-selection", "clipboard", "-t", "TARGETS", "-o"}, nil, 64*1024)
		default:
			return ""
		}
		if err != nil {
			w.clearLinuxImageCache()
			return ""
		}
		mimeType, ext, ok := parseLinuxImageMime(string(listOut))
		if !ok {
			w.clearLinuxImageCache()
			return ""
		}
		imgCtx, imgCancel := context.WithTimeout(context.Background(), DefaultWriteTimout)
		defer imgCancel()
		data, ok := w.readLinuxImageBytes(imgCtx, mimeType)
		if !ok {
			w.clearLinuxImageCache()
			return ""
		}
		sig := fmt.Sprintf("LINUX:%s:%s", mimeType, sha256Hex(data))
		w.mu.Lock()
		if sig != w.lastImageSig {
			w.cachedLinuxImgSig = sig
			w.cachedLinuxImgData = data
			w.cachedLinuxImgExt = ext
		} else {
			w.cachedLinuxImgSig = ""
			w.cachedLinuxImgData = nil
			w.cachedLinuxImgExt = ""
		}
		w.mu.Unlock()
		return sig
	}
	return ""
}

func (w *Watcher) clearLinuxImageCache() {
	w.mu.Lock()
	w.cachedLinuxImgSig = ""
	w.cachedLinuxImgData = nil
	w.cachedLinuxImgExt = ""
	w.mu.Unlock()
}

func (w *Watcher) defaultReadImageData(sig string) ([]byte, string, bool) {
	if w.cfg.Platform == "linux" {
		w.mu.Lock()
		if sig != "" && w.cachedLinuxImgSig == sig && len(w.cachedLinuxImgData) > 0 {
			data := w.cachedLinuxImgData
			ext := w.cachedLinuxImgExt
			w.cachedLinuxImgSig = ""
			w.cachedLinuxImgData = nil
			w.cachedLinuxImgExt = ""
			w.mu.Unlock()
			if ext == "" {
				ext = "png"
			}
			return data, fmt.Sprintf("screenshot_%d.%s", time.Now().UnixMilli(), ext), true
		}
		w.mu.Unlock()

		mimeType := strings.TrimSpace(sig)
		if strings.HasPrefix(mimeType, "LINUX:") {
			parts := strings.SplitN(mimeType, ":", 3)
			if len(parts) >= 2 {
				mimeType = parts[1]
			}
		}
		ext, ok := linuxImageExtForMime(mimeType)
		if !ok {
			return nil, "", false
		}
		ctx, cancel := context.WithTimeout(context.Background(), DefaultWriteTimout)
		defer cancel()
		data, ok := w.readLinuxImageBytes(ctx, mimeType)
		if !ok {
			return nil, "", false
		}
		return data, fmt.Sprintf("screenshot_%d.%s", time.Now().UnixMilli(), ext), true
	}

	tmpDir, err := os.MkdirTemp("", "airbridge-clip-r-*")
	if err != nil {
		return nil, "", false
	}
	defer os.RemoveAll(tmpDir)
	_ = os.Chmod(tmpDir, 0o700)
	tmpRaw := filepath.Join(tmpDir, "read.raw")
	tmpPng := filepath.Join(tmpDir, "read.png")

	ctx, cancel := context.WithTimeout(context.Background(), DefaultWriteTimout)
	defer cancel()

	if w.cfg.Platform == "darwin" {
		parts := strings.SplitN(sig, ":", 2)
		appleClass := parts[0]
		if appleClass != "PNGf" && appleClass != "JPEG" && appleClass != "TIFF" {
			return nil, "", false
		}
		script := strings.Join([]string{
			"on run argv",
			"set targetPath to item 1 of argv",
			"set fRef to open for access (POSIX file targetPath) with write permission",
			"try",
			"set eof fRef to 0",
			fmt.Sprintf("set imgData to the clipboard as «class %s»", appleClass),
			"write imgData to fRef",
			"close access fRef",
			"on error errMsg number errNum",
			"try",
			"close access fRef",
			"end try",
			"error errMsg number errNum",
			"end try",
			"end run",
		}, "\n")
		cmd := exec.CommandContext(ctx, "osascript", "-e", script, "--", tmpRaw)
		cmd.Env = macUTF8Env()
		if err := cmd.Run(); err != nil {
			return nil, "", false
		}
		target := tmpRaw
		ext := "png"
		if appleClass == "JPEG" {
			ext = "jpg"
		} else if appleClass == "TIFF" {
			sips := exec.CommandContext(ctx, "/usr/bin/sips", "-s", "format", "png", tmpRaw, "--out", tmpPng)
			sips.Env = macUTF8Env()
			if err := sips.Run(); err != nil {
				return nil, "", false
			}
			target = tmpPng
		}
		data, ok := readBoundedFile(target, MaxImageBytes)
		if !ok {
			return nil, "", false
		}
		return data, fmt.Sprintf("screenshot_%d.%s", time.Now().UnixMilli(), ext), true
	}

	if w.cfg.Platform == "windows" {
		cmd := exec.CommandContext(ctx, "powershell", "-STA", "-NoProfile", "-Command",
			`Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; if ([System.Windows.Forms.Clipboard]::ContainsImage()) { $img = [System.Windows.Forms.Clipboard]::GetImage(); if ($img) { $img.Save($env:AB_CLIP_OUT, [System.Drawing.Imaging.ImageFormat]::Png); $img.Dispose() } }`)
		cmd.Env = append(os.Environ(), "AB_CLIP_OUT="+tmpPng)
		if err := cmd.Run(); err != nil {
			return nil, "", false
		}
		data, ok := readBoundedFile(tmpPng, MaxImageBytes)
		if !ok {
			return nil, "", false
		}
		return data, fmt.Sprintf("screenshot_%d.png", time.Now().UnixMilli()), true
	}

	return nil, "", false
}

var errOutputTooLarge = errors.New("clipboard output exceeded limit")

func runCommandBounded(ctx context.Context, name string, args []string, env []string, maxBytes int64) ([]byte, error) {
	cmdCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := exec.CommandContext(cmdCtx, name, args...)
	if len(env) > 0 {
		cmd.Env = env
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	data, readErr := io.ReadAll(io.LimitReader(stdout, maxBytes+1))
	if int64(len(data)) > maxBytes {
		cancel()
		_ = cmd.Wait()
		return nil, errOutputTooLarge
	}
	waitErr := cmd.Wait()
	if readErr != nil {
		return nil, readErr
	}
	if waitErr != nil {
		return nil, waitErr
	}
	return data, nil
}

func readBoundedFile(filePath string, maxBytes int64) ([]byte, bool) {
	f, err := os.Open(filePath)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxBytes {
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil || int64(len(data)) > maxBytes || len(data) == 0 {
		return nil, false
	}
	return data, true
}

func macUTF8Env() []string {
	return append(os.Environ(), "LANG=en_US.UTF-8", "LC_CTYPE=UTF-8")
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
