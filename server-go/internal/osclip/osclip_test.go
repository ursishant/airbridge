package osclip

import (
	"context"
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

func TestSeedOnStartRecordsBaselineWhenCanSyncFalse(t *testing.T) {
	var allowSync atomic.Bool
	allowSync.Store(false)

	var gotText []string
	var gotImg [][]byte
	curText := "pre-existing-boot-secret"
	curSig := "PNGf:128"
	curImg := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 9, 8, 7}

	w := New(Config{
		Platform:    "darwin",
		SeedOnStart: true,
		CanSync:     func() bool { return allowSync.Load() },
		OnText:      func(txt string) { gotText = append(gotText, txt) },
		OnImage:     func(d []byte, _ string) { gotImg = append(gotImg, d) },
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

	// Wait for background startup seeding to complete while CanSync is false.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		w.mu.Lock()
		done := w.seedDone
		w.mu.Unlock()
		if done {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	w.mu.Lock()
	seededText := w.lastText
	seededHash := w.lastImageHash
	seededSig := w.lastImageSig
	done := w.seedDone
	w.mu.Unlock()

	if !done {
		t.Fatal("expected seedDone to become true")
	}
	if seededText != curText {
		t.Fatalf("expected lastText=%q, got %q", curText, seededText)
	}
	if seededHash != sha256Hex(curImg) || seededSig != curSig {
		t.Fatalf("expected lastImageHash=%q sig=%q, got hash=%q sig=%q", sha256Hex(curImg), curSig, seededHash, seededSig)
	}
	if len(gotText) != 0 || len(gotImg) != 0 {
		t.Fatalf("startup seeding must be read-only, got text=%d img=%d", len(gotText), len(gotImg))
	}

	// Once a peer connects (CanSync=true) and fallback polling runs CheckOnce(),
	// pre-existing clipboard image and text must NOT be emitted.
	allowSync.Store(true)
	w.CheckOnce()
	curSig = ""
	w.CheckOnce()
	if len(gotText) != 0 || len(gotImg) != 0 {
		t.Fatalf("pre-existing clipboard must not emit after CanSync becomes true, got text=%v img=%d", gotText, len(gotImg))
	}

	// A genuinely new copy after boot IS emitted.
	curText = "fresh-copy"
	w.CheckOnce()
	if len(gotText) != 1 || gotText[0] != "fresh-copy" {
		t.Fatalf("expected fresh-copy to emit, got %v", gotText)
	}
}

func TestWriteImageFileLinux(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell script stubs require non-Windows host")
	}

	imgDir := t.TempDir()
	imgPath := filepath.Join(imgDir, "clip.png")
	imgBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 42, 43}
	if err := os.WriteFile(imgPath, imgBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	writeStub := func(binDir, name, logPath, dataPath string) {
		t.Helper()
		script := "#!/bin/sh\nprintf '%s:%s\\n' '" + name + "' \"$*\" >> '" + logPath + "'\n/bin/cat > '" + dataPath + "'\n"
		p := filepath.Join(binDir, name)
		if err := os.WriteFile(p, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	w := New(Config{Platform: "linux"})
	if !w.SupportsImageWrite() {
		t.Fatal("expected SupportsImageWrite()=true on linux")
	}

	t.Run("prefers wl-copy when WAYLAND_DISPLAY is set", func(t *testing.T) {
		binDir := t.TempDir()
		logPath := filepath.Join(binDir, "calls.log")
		dataPath := filepath.Join(binDir, "stdin.bin")
		writeStub(binDir, "wl-copy", logPath, dataPath)
		writeStub(binDir, "xclip", logPath, dataPath)

		t.Setenv("PATH", binDir)
		t.Setenv("WAYLAND_DISPLAY", "wayland-0")
		t.Setenv("DISPLAY", ":0")

		if err := w.WriteImageFile(imgPath, "image/png", "abc123"); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		logBytes, _ := os.ReadFile(logPath)
		if !strings.HasPrefix(string(logBytes), "wl-copy:--type image/png") {
			t.Fatalf("expected wl-copy invocation, got %q", string(logBytes))
		}
		gotData, _ := os.ReadFile(dataPath)
		if string(gotData) != string(imgBytes) {
			t.Fatalf("expected exact image bytes on stdin, got %x", gotData)
		}
	})

	t.Run("falls back to xclip when WAYLAND_DISPLAY is set but wl-copy is missing", func(t *testing.T) {
		binDir := t.TempDir()
		logPath := filepath.Join(binDir, "calls.log")
		dataPath := filepath.Join(binDir, "stdin.bin")
		writeStub(binDir, "xclip", logPath, dataPath)

		t.Setenv("PATH", binDir)
		t.Setenv("WAYLAND_DISPLAY", "wayland-0")
		t.Setenv("DISPLAY", ":0")

		if err := w.WriteImageFile(imgPath, "image/png", ""); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		logBytes, _ := os.ReadFile(logPath)
		if !strings.HasPrefix(string(logBytes), "xclip:-selection clipboard -t image/png -i") {
			t.Fatalf("expected xclip fallback invocation, got %q", string(logBytes))
		}
	})

	t.Run("invokes xclip when only DISPLAY is set", func(t *testing.T) {
		binDir := t.TempDir()
		logPath := filepath.Join(binDir, "calls.log")
		dataPath := filepath.Join(binDir, "stdin.bin")
		writeStub(binDir, "wl-copy", logPath, dataPath)
		writeStub(binDir, "xclip", logPath, dataPath)

		t.Setenv("PATH", binDir)
		t.Setenv("WAYLAND_DISPLAY", "")
		t.Setenv("DISPLAY", ":0")

		if err := w.WriteImageFile(imgPath, "image/jpeg", ""); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		logBytes, _ := os.ReadFile(logPath)
		if !strings.HasPrefix(string(logBytes), "xclip:-selection clipboard -t image/jpeg -i") {
			t.Fatalf("expected xclip invocation on X11, got %q", string(logBytes))
		}
		gotData, _ := os.ReadFile(dataPath)
		if string(gotData) != string(imgBytes) {
			t.Fatalf("expected exact image bytes on stdin, got %x", gotData)
		}
	})

	t.Run("returns clean error when neither utility is available", func(t *testing.T) {
		emptyBin := t.TempDir()
		t.Setenv("PATH", emptyBin)
		t.Setenv("WAYLAND_DISPLAY", "wayland-0")
		t.Setenv("DISPLAY", ":0")

		err := w.WriteImageFile(imgPath, "image/png", "")
		if err == nil || !strings.Contains(err.Error(), "wl-copy") || !strings.Contains(err.Error(), "xclip") {
			t.Fatalf("expected clean error mentioning wl-copy and xclip, got %v", err)
		}
	})

	t.Run("returns clean error when neither WAYLAND_DISPLAY nor DISPLAY is set", func(t *testing.T) {
		t.Setenv("WAYLAND_DISPLAY", "")
		t.Setenv("DISPLAY", "")

		err := w.WriteImageFile(imgPath, "image/png", "")
		if err == nil || !strings.Contains(err.Error(), "WAYLAND_DISPLAY") {
			t.Fatalf("expected clean error mentioning display env vars, got %v", err)
		}
	})
}
