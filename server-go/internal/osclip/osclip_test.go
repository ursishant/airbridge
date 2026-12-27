package osclip

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestParseMacClipboardImageInfo(t *testing.T) {
	// Real macOS `clipboard info` output with PNGf + JPEG picture + TIFF picture.
	realMac := `«class PNGf», 192172, «class AVIF», 47842, JPEG picture, 158958, TIFF picture, 12044054`
	desc, ok := ParseMacClipboardImageInfo(realMac)
	if !ok || desc.AppleClass != "PNGf" || desc.Size != 192172 || desc.Signature != "PNGf:192172" {
		t.Fatalf("unexpected PNGf parse: ok=%v desc=%+v", ok, desc)
	}

	jpegOnly := `«class utf8», 12, JPEG picture, 4096`
	desc, ok = ParseMacClipboardImageInfo(jpegOnly)
	if !ok || desc.AppleClass != "JPEG" || desc.Size != 4096 || desc.Ext != "jpg" {
		t.Fatalf("unexpected JPEG picture parse: ok=%v desc=%+v", ok, desc)
	}

	tiffOnly := `TIFF picture, 88888`
	desc, ok = ParseMacClipboardImageInfo(tiffOnly)
	if !ok || desc.AppleClass != "TIFF" || desc.Size != 88888 {
		t.Fatalf("unexpected TIFF picture parse: ok=%v desc=%+v", ok, desc)
	}

	if _, ok := ParseMacClipboardImageInfo(`«class utf8», 42, string, 42`); ok {
		t.Fatalf("expected text-only clipboard info to return false")
	}
}

func TestWatcherPrefersImageAndSuppressesEcho(t *testing.T) {
	var gotText []string
	var gotImg [][]byte
	curText := "caption.png"
	curSig := "PNGf:100"
	curImg := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3}

	w := New(Config{
		Platform: "darwin",
		OnText:   func(t string) { gotText = append(gotText, t) },
		OnImage:  func(d []byte, _ string) { gotImg = append(gotImg, d) },
		readText: func() string { return curText },
		readImageSig: func() string {
			return curSig
		},
		readImageData: func(_ string) ([]byte, string, bool) {
			return curImg, "shot.png", true
		},
	})

	// Even when text is also on the pasteboard, a new screenshot triggers OnImage only.
	w.CheckOnce()
	if len(gotImg) != 1 || len(gotText) != 0 {
		t.Fatalf("expected 1 image and 0 text, got img=%d text=%d", len(gotImg), len(gotText))
	}

	// Same image signature again produces zero duplicate events.
	w.CheckOnce()
	if len(gotImg) != 1 {
		t.Fatalf("expected duplicate screenshot suppressed, got %d", len(gotImg))
	}

	// Changing signature with same image bytes suppresses echo via SHA-256.
	curSig = "PNGf:200"
	w.CheckOnce()
	if len(gotImg) != 1 {
		t.Fatalf("expected echo suppressed by sha256, got %d", len(gotImg))
	}

	// New text with no new image syncs text.
	curSig = ""
	curText = "hello phone"
	w.CheckOnce()
	if len(gotText) != 1 || gotText[0] != "hello phone" {
		t.Fatalf("expected text sync, got %v", gotText)
	}

	// Echo suppression via SetLastText.
	w.SetLastText("from phone")
	curText = "from phone"
	w.CheckOnce()
	if len(gotText) != 1 {
		t.Fatalf("expected SetLastText echo suppression, got %v", gotText)
	}
}

func TestStartSeedsClipboardWhenCanSyncIsFalse(t *testing.T) {
	var canSync atomic.Bool
	var gotText []string
	var gotImg [][]byte

	curText := "pre-existing secret"
	curSig := "PNGf:128"
	curImg := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 9, 8, 7}

	w := New(Config{
		Platform:    "darwin",
		SeedOnStart: true,
		CanSync:     func() bool { return canSync.Load() },
		OnText:      func(text string) { gotText = append(gotText, text) },
		OnImage:     func(data []byte, _ string) { gotImg = append(gotImg, data) },
		readText:    func() string { return curText },
		readImageSig: func() string {
			return curSig
		},
		readImageData: func(_ string) ([]byte, string, bool) {
			return curImg, "boot.png", true
		},
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w.Start(ctx)
	defer w.Stop()

	deadline := time.Now().Add(2 * time.Second)
	for {
		w.mu.Lock()
		done := w.seedDone
		w.mu.Unlock()
		if done {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for startup seed to complete")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Simulate first peer connecting later.
	canSync.Store(true)

	// Pre-existing image must be suppressed as stale.
	w.CheckOnce()
	if len(gotImg) != 0 || len(gotText) != 0 {
		t.Fatalf("expected stale boot image suppressed, got img=%d text=%d", len(gotImg), len(gotText))
	}

	// Even if image signature changes to same bytes, hash must still suppress it.
	curSig = "PNGf:999"
	w.CheckOnce()
	if len(gotImg) != 0 {
		t.Fatalf("expected stale boot image suppressed by seeded hash, got img=%d", len(gotImg))
	}

	// Clearing image reveals pre-existing text, which must also be suppressed by seeded lastText.
	curSig = ""
	w.CheckOnce()
	if len(gotText) != 0 {
		t.Fatalf("expected stale boot text suppressed by seeded lastText, got %v", gotText)
	}

	// Brand-new text copied after boot must sync normally.
	curText = "fresh text after peer joined"
	w.CheckOnce()
	if len(gotText) != 1 || gotText[0] != curText {
		t.Fatalf("expected fresh text to sync, got %v", gotText)
	}
}

func TestLinuxCapabilityProbe(t *testing.T) {
	notFound := func(name string) (string, error) {
		return "", errors.New("not found: " + name)
	}
	mapEnv := func(m map[string]string) func(string) string {
		return func(k string) string { return m[k] }
	}
	mapLook := func(m map[string]string) func(string) (string, error) {
		return func(name string) (string, error) {
			if p, ok := m[name]; ok {
				return p, nil
			}
			return "", errors.New("not found: " + name)
		}
	}

	cases := []struct {
		name          string
		env           map[string]string
		bins          map[string]string
		supported     bool
		watch         bool
		wantTool      string
		wantPasteTool string
		wantSession   string
		wantWatchMode string
		wantImgRead   bool
		wantImgWrite  bool
		wantMissing   int
	}{
		{
			name:          "headless without display",
			env:           map[string]string{},
			bins:          map[string]string{"wl-copy": "/usr/bin/wl-copy", "wl-paste": "/usr/bin/wl-paste", "xclip": "/usr/bin/xclip"},
			supported:     false,
			watch:         false,
			wantTool:      "",
			wantPasteTool: "",
			wantSession:   "headless",
			wantWatchMode: "none",
			wantImgRead:   false,
			wantImgWrite:  false,
			wantMissing:   0,
		},
		{
			name:          "wayland with wl-copy and wl-paste",
			env:           map[string]string{"WAYLAND_DISPLAY": "wayland-0"},
			bins:          map[string]string{"wl-copy": "/usr/bin/wl-copy", "wl-paste": "/usr/bin/wl-paste"},
			supported:     true,
			watch:         true,
			wantTool:      "wl-copy",
			wantPasteTool: "wl-paste",
			wantSession:   "wayland",
			wantWatchMode: "watcher",
			wantImgRead:   true,
			wantImgWrite:  true,
			wantMissing:   0,
		},
		{
			name:          "wayland with wl-copy only",
			env:           map[string]string{"WAYLAND_DISPLAY": "wayland-0"},
			bins:          map[string]string{"wl-copy": "/usr/bin/wl-copy"},
			supported:     true,
			watch:         false,
			wantTool:      "wl-copy",
			wantPasteTool: "",
			wantSession:   "wayland",
			wantWatchMode: "none",
			wantImgRead:   false,
			wantImgWrite:  true,
			wantMissing:   1,
		},
		{
			name:          "wayland missing wl-copy falls back to x11 xclip",
			env:           map[string]string{"WAYLAND_DISPLAY": "wayland-0", "DISPLAY": ":0"},
			bins:          map[string]string{"xclip": "/usr/bin/xclip"},
			supported:     true,
			watch:         true,
			wantTool:      "xclip",
			wantPasteTool: "xclip",
			wantSession:   "x11",
			wantWatchMode: "poll",
			wantImgRead:   true,
			wantImgWrite:  true,
			wantMissing:   0,
		},
		{
			name:          "x11 with xclip",
			env:           map[string]string{"DISPLAY": ":0"},
			bins:          map[string]string{"xclip": "/usr/bin/xclip"},
			supported:     true,
			watch:         true,
			wantTool:      "xclip",
			wantPasteTool: "xclip",
			wantSession:   "x11",
			wantWatchMode: "poll",
			wantImgRead:   true,
			wantImgWrite:  true,
			wantMissing:   0,
		},
		{
			name:          "x11 with xsel",
			env:           map[string]string{"DISPLAY": ":0"},
			bins:          map[string]string{"xsel": "/usr/bin/xsel"},
			supported:     true,
			watch:         true,
			wantTool:      "xsel",
			wantPasteTool: "xsel",
			wantSession:   "x11",
			wantWatchMode: "poll",
			wantImgRead:   false,
			wantImgWrite:  false,
			wantMissing:   0,
		},
		{
			name:          "x11 without xclip or xsel",
			env:           map[string]string{"DISPLAY": ":0"},
			bins:          map[string]string{},
			supported:     false,
			watch:         false,
			wantTool:      "",
			wantPasteTool: "",
			wantSession:   "x11",
			wantWatchMode: "none",
			wantImgRead:   false,
			wantImgWrite:  false,
			wantMissing:   2,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			lp := notFound
			if len(tc.bins) > 0 {
				lp = mapLook(tc.bins)
			}
			w := New(Config{
				Platform: "linux",
				getenv:   mapEnv(tc.env),
				lookPath: lp,
			})
			if w.Supported() != tc.supported {
				t.Fatalf("Supported()=%v want %v", w.Supported(), tc.supported)
			}
			if w.watchSupported() != tc.watch {
				t.Fatalf("watchSupported()=%v want %v", w.watchSupported(), tc.watch)
			}
			if w.linuxCopyTool != tc.wantTool {
				t.Fatalf("linuxCopyTool=%q want %q", w.linuxCopyTool, tc.wantTool)
			}
			if w.linuxPasteTool != tc.wantPasteTool {
				t.Fatalf("linuxPasteTool=%q want %q", w.linuxPasteTool, tc.wantPasteTool)
			}
			caps := w.Capabilities()
			if caps.DisplayServer != tc.wantSession {
				t.Fatalf("DisplayServer=%q want %q", caps.DisplayServer, tc.wantSession)
			}
			if caps.WatchMode != tc.wantWatchMode {
				t.Fatalf("WatchMode=%q want %q", caps.WatchMode, tc.wantWatchMode)
			}
			if caps.CanReadImage != tc.wantImgRead || caps.CanWriteImage != tc.wantImgWrite {
				t.Fatalf("image caps=(%v,%v) want (%v,%v)", caps.CanReadImage, caps.CanWriteImage, tc.wantImgRead, tc.wantImgWrite)
			}
			if len(caps.MissingTools) != tc.wantMissing {
				t.Fatalf("MissingTools=%v want len %d", caps.MissingTools, tc.wantMissing)
			}
		})
	}
}

func TestLinuxWriteImageFile(t *testing.T) {
	imgBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x42, 0x43}
	tmpDir := t.TempDir()
	imgPath := filepath.Join(tmpDir, "clip.png")
	if err := os.WriteFile(imgPath, imgBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	// Headless Linux must be a clean no-op.
	headless := New(Config{
		Platform: "linux",
		getenv:   func(string) string { return "" },
		lookPath: func(string) (string, error) { return "/usr/bin/wl-copy", nil },
	})
	if err := headless.WriteImageFile(imgPath, "image/png", "abc123"); err != nil {
		t.Fatalf("expected headless WriteImageFile no-op, got err: %v", err)
	}

	if runtime.GOOS == "windows" {
		t.Skip("shell stub verification requires POSIX sh")
	}

	makeStub := func(t *testing.T, name string) (stubPath, argsOut, stdinOut string) {
		t.Helper()
		stubPath = filepath.Join(tmpDir, name)
		argsOut = filepath.Join(tmpDir, name+".args")
		stdinOut = filepath.Join(tmpDir, name+".stdin")
		script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"" + argsOut + "\"\ncat > \"" + stdinOut + "\"\n"
		if err := os.WriteFile(stubPath, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		return stubPath, argsOut, stdinOut
	}

	// Wayland + wl-copy
	wlStub, wlArgsFile, wlStdinFile := makeStub(t, "wl-copy")
	wlWatcher := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "WAYLAND_DISPLAY" {
				return "wayland-0"
			}
			return ""
		},
		lookPath: func(bin string) (string, error) {
			if bin == "wl-copy" {
				return wlStub, nil
			}
			return "", errors.New("not found")
		},
	})
	if err := wlWatcher.WriteImageFile(imgPath, "image/png", "deadbeef"); err != nil {
		t.Fatalf("wl-copy WriteImageFile failed: %v", err)
	}
	wlArgs, err := os.ReadFile(wlArgsFile)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(wlArgs)); got != "--type\nimage/png" {
		t.Fatalf("unexpected wl-copy args: %q", got)
	}
	wlStdin, err := os.ReadFile(wlStdinFile)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(wlStdin, imgBytes) {
		t.Fatalf("wl-copy stdin mismatch: got %x want %x", wlStdin, imgBytes)
	}

	// X11 + xclip
	xcStub, xcArgsFile, xcStdinFile := makeStub(t, "xclip")
	xcWatcher := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "DISPLAY" {
				return ":0"
			}
			return ""
		},
		lookPath: func(bin string) (string, error) {
			if bin == "xclip" {
				return xcStub, nil
			}
			return "", errors.New("not found")
		},
	})
	if err := xcWatcher.WriteImageFile(imgPath, "image/jpeg", "cafebabe"); err != nil {
		t.Fatalf("xclip WriteImageFile failed: %v", err)
	}
	xcArgs, err := os.ReadFile(xcArgsFile)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(xcArgs)); got != "-selection\nclipboard\n-t\nimage/jpeg\n-i" {
		t.Fatalf("unexpected xclip args: %q", got)
	}
	xcStdin, err := os.ReadFile(xcStdinFile)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(xcStdin, imgBytes) {
		t.Fatalf("xclip stdin mismatch: got %x want %x", xcStdin, imgBytes)
	}
}

func TestLinuxWaylandReadImageAndEchoSuppression(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell stub verification requires POSIX sh")
	}
	tmpDir := t.TempDir()
	typesFile := filepath.Join(tmpDir, "types.txt")
	textFile := filepath.Join(tmpDir, "text.txt")
	imgFile := filepath.Join(tmpDir, "image.png")

	wlPaste := filepath.Join(tmpDir, "wl-paste")
	pasteScript := `#!/bin/sh
if [ "$1" = "--list-types" ]; then
  cat "` + typesFile + `"
  exit 0
fi
if [ "$1" = "--type" ] && [ "$2" = "image/png" ]; then
  cat "` + imgFile + `"
  exit 0
fi
if [ "$1" = "--no-newline" ]; then
  cat "` + textFile + `"
  exit 0
fi
exit 1
`
	if err := os.WriteFile(wlPaste, []byte(pasteScript), 0o700); err != nil {
		t.Fatal(err)
	}

	wlCopy := filepath.Join(tmpDir, "wl-copy")
	copyOut := filepath.Join(tmpDir, "copy.out")
	// Fork a background sleep to verify closed stdout/stderr descriptors do not hang writes.
	copyScript := "#!/bin/sh\ncat > \"" + copyOut + "\"\nsleep 10 &\n"
	if err := os.WriteFile(wlCopy, []byte(copyScript), 0o700); err != nil {
		t.Fatal(err)
	}

	var gotTexts []string
	var gotImgs [][]byte
	w := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "WAYLAND_DISPLAY" {
				return "wayland-0"
			}
			return ""
		},
		lookPath: func(bin string) (string, error) {
			switch bin {
			case "wl-paste":
				return wlPaste, nil
			case "wl-copy":
				return wlCopy, nil
			default:
				return "", errors.New("not found")
			}
		},
		OnText:  func(s string) { gotTexts = append(gotTexts, s) },
		OnImage: func(b []byte, _ string) { gotImgs = append(gotImgs, append([]byte(nil), b...)) },
	})

	// 1. Text read
	if err := os.WriteFile(typesFile, []byte("text/plain;charset=utf-8\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(textFile, []byte("hello wayland 🌍"), 0o600); err != nil {
		t.Fatal(err)
	}
	w.CheckOnce()
	if len(gotTexts) != 1 || gotTexts[0] != "hello wayland 🌍" {
		t.Fatalf("expected wayland text sync, got %v", gotTexts)
	}

	// 2. WriteText suppresses echo and does not hang on forked daemon.
	startWrite := time.Now()
	if err := w.WriteText("from phone"); err != nil {
		t.Fatalf("WriteText failed: %v", err)
	}
	if time.Since(startWrite) > 2*time.Second {
		t.Fatalf("WriteText hung on forked daemon: took %v", time.Since(startWrite))
	}
	if err := os.WriteFile(textFile, []byte("from phone"), 0o600); err != nil {
		t.Fatal(err)
	}
	w.CheckOnce()
	if len(gotTexts) != 1 {
		t.Fatalf("expected WriteText echo suppressed, got %v", gotTexts)
	}

	// 3. Repeated PNG screenshots with identical MIME target name both sync because SHA-256 differs.
	shot1 := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 1, 1}
	shot2 := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 2, 2, 2}
	if err := os.WriteFile(typesFile, []byte("image/png\ntext/html\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(imgFile, shot1, 0o600); err != nil {
		t.Fatal(err)
	}
	w.CheckOnce()
	w.CheckOnce() // duplicate must be suppressed
	if len(gotImgs) != 1 || !bytes.Equal(gotImgs[0], shot1) {
		t.Fatalf("expected 1 image matching shot1, got %d", len(gotImgs))
	}

	if err := os.WriteFile(imgFile, shot2, 0o600); err != nil {
		t.Fatal(err)
	}
	w.CheckOnce()
	if len(gotImgs) != 2 || !bytes.Equal(gotImgs[1], shot2) {
		t.Fatalf("expected 2nd distinct PNG screenshot to sync, got %d", len(gotImgs))
	}

	// 4. Oversized text exceeding MaxTextBytes must be rejected.
	if err := os.WriteFile(typesFile, []byte("text/plain\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(textFile, bytes.Repeat([]byte("a"), MaxTextBytes+16), 0o600); err != nil {
		t.Fatal(err)
	}
	w.CheckOnce()
	if len(gotTexts) != 1 {
		t.Fatalf("expected oversized text rejected, got %d texts", len(gotTexts))
	}
}

func TestLinuxX11XclipAndXselAndWatchers(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell stub verification requires POSIX sh")
	}
	tmpDir := t.TempDir()

	// X11 xclip text + image + fallback polling
	xclipBin := filepath.Join(tmpDir, "xclip")
	xclipText := filepath.Join(tmpDir, "xclip.txt")
	xclipTargets := filepath.Join(tmpDir, "xclip.targets")
	xclipImg := filepath.Join(tmpDir, "xclip.png")
	xclipScript := `#!/bin/sh
args="$*"
case "$args" in
  *"-t TARGETS"*)
    cat "` + xclipTargets + `"
    exit 0
    ;;
  *"-t image/png"*)
    cat "` + xclipImg + `"
    exit 0
    ;;
  *"-o"*)
    cat "` + xclipText + `"
    exit 0
    ;;
  *"-i"*)
    cat > "` + xclipText + `"
    sleep 10 &
    exit 0
    ;;
esac
exit 1
`
	if err := os.WriteFile(xclipBin, []byte(xclipScript), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(xclipTargets, []byte("UTF8_STRING\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(xclipText, []byte("x11 polled clip"), 0o600); err != nil {
		t.Fatal(err)
	}

	gotCh := make(chan string, 4)
	xcWatcher := New(Config{
		Platform:  "linux",
		PollEvery: 30 * time.Millisecond,
		getenv: func(k string) string {
			if k == "DISPLAY" {
				return ":0"
			}
			return ""
		},
		lookPath: func(bin string) (string, error) {
			if bin == "xclip" {
				return xclipBin, nil
			}
			return "", errors.New("not found")
		},
		OnText: func(s string) { gotCh <- s },
	})
	if !xcWatcher.fallbackPolling {
		t.Fatal("expected X11 xclip watcher to use fallbackPolling")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	xcWatcher.Start(ctx)
	select {
	case got := <-gotCh:
		if got != "x11 polled clip" {
			t.Fatalf("unexpected xclip polled text: %q", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for X11 fallback poll text")
	}
	xcWatcher.Stop()

	// X11 xsel text read/write
	xselBin := filepath.Join(tmpDir, "xsel")
	xselStore := filepath.Join(tmpDir, "xsel.txt")
	xselScript := `#!/bin/sh
case "$*" in
  *"--input"*)
    cat > "` + xselStore + `"
    exit 0
    ;;
  *"--output"*)
    cat "` + xselStore + `"
    exit 0
    ;;
esac
exit 1
`
	if err := os.WriteFile(xselBin, []byte(xselScript), 0o700); err != nil {
		t.Fatal(err)
	}
	var xselGot []string
	xselWatcher := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "DISPLAY" {
				return ":0"
			}
			return ""
		},
		lookPath: func(bin string) (string, error) {
			if bin == "xsel" {
				return xselBin, nil
			}
			return "", errors.New("not found")
		},
		OnText: func(s string) { xselGot = append(xselGot, s) },
	})
	if err := xselWatcher.WriteText("written via xsel"); err != nil {
		t.Fatalf("xsel WriteText failed: %v", err)
	}
	if err := os.WriteFile(xselStore, []byte("copied on xsel"), 0o600); err != nil {
		t.Fatal(err)
	}
	xselWatcher.CheckOnce()
	if len(xselGot) != 1 || xselGot[0] != "copied on xsel" {
		t.Fatalf("expected xsel text read, got %v", xselGot)
	}

	// Wayland wl-paste --watch event-driven watcher
	wlWatchBin := filepath.Join(tmpDir, "wl-paste-watch")
	wlWatchText := filepath.Join(tmpDir, "wl-watch.txt")
	wlWatchScript := `#!/bin/sh
if [ "$1" = "--watch" ]; then
  echo "change"
  sleep 0.05
  echo "change"
  sleep 5
  exit 0
fi
if [ "$1" = "--list-types" ]; then
  echo "text/plain;charset=utf-8"
  exit 0
fi
if [ "$1" = "--no-newline" ]; then
  cat "` + wlWatchText + `"
  exit 0
fi
exit 1
`
	if err := os.WriteFile(wlWatchBin, []byte(wlWatchScript), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(wlWatchText, []byte("wayland watched event"), 0o600); err != nil {
		t.Fatal(err)
	}
	wlCh := make(chan string, 4)
	wlWatcher := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "WAYLAND_DISPLAY" {
				return "wayland-0"
			}
			return ""
		},
		lookPath: func(bin string) (string, error) {
			if bin == "wl-paste" {
				return wlWatchBin, nil
			}
			return "", errors.New("not found")
		},
		OnText: func(s string) { wlCh <- s },
	})
	if wlWatcher.fallbackPolling {
		t.Fatal("expected Wayland wl-paste watcher to use persistent watcher, not fallbackPolling")
	}
	wlCtx, wlCancel := context.WithCancel(context.Background())
	defer wlCancel()
	wlWatcher.Start(wlCtx)
	select {
	case got := <-wlCh:
		if got != "wayland watched event" {
			t.Fatalf("unexpected wl-paste --watch text: %q", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for wl-paste --watch text event")
	}
	wlWatcher.Stop()
}
