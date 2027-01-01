package main

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/directpipe"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/tray"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func TestHandleTrayDropRoomWideFilesAndFolder(t *testing.T) {
	vaultDir := t.TempDir()
	store, err := vault.Open(vaultDir)
	if err != nil {
		t.Fatalf("open vault: %v", err)
	}
	defer func() { _ = store.Close() }()

	srcDir := t.TempDir()
	singleFile := filepath.Join(srcDir, "notes.txt")
	if err := os.WriteFile(singleFile, []byte("hello room"), 0o644); err != nil {
		t.Fatal(err)
	}
	folderPath := filepath.Join(srcDir, "bundle")
	if err := os.MkdirAll(filepath.Join(folderPath, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folderPath, "sub", "doc.txt"), []byte("nested"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folderPath, ".hidden"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}

	var (
		feedback   string
		broadcasts []map[string]any
	)
	handleTrayDrop(tray.DropEvent{
		Paths: []string{singleFile, folderPath},
	}, trayDropDeps{
		store: store,
		broadcast: func(msg any) {
			if m, ok := msg.(map[string]any); ok {
				broadcasts = append(broadcasts, m)
			}
		},
		setFeedback: func(msg string) { feedback = msg },
	})

	if !strings.Contains(feedback, "Shared 2 files with Room") {
		t.Fatalf("unexpected feedback: %q", feedback)
	}
	if !store.Exists("notes.txt") {
		t.Fatalf("expected notes.txt to be staged in vault")
	}
	if !store.Exists("bundle/sub/doc.txt") {
		t.Fatalf("expected nested bundle/sub/doc.txt to be staged in vault")
	}
	if store.Exists("bundle/.hidden") {
		t.Fatalf("expected hidden dotfile to be skipped")
	}
	if len(broadcasts) != 1 || broadcasts[0]["type"] != "files_uploaded" {
		t.Fatalf("expected files_uploaded broadcast, got %+v", broadcasts)
	}
}

func TestHandleTrayDropRejectsTraversalHiddenAndVaultOverlap(t *testing.T) {
	vaultDir := t.TempDir()
	store, err := vault.Open(vaultDir)
	if err != nil {
		t.Fatalf("open vault: %v", err)
	}
	defer func() { _ = store.Close() }()

	insideVault := filepath.Join(vaultDir, "already.txt")
	if err := os.WriteFile(insideVault, []byte("vault"), 0o644); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name string
		path string
	}{
		{"traversal", "/tmp/../etc/passwd"},
		{"relative", "relative/file.txt"},
		{"hidden", filepath.Join(t.TempDir(), ".env")},
		{"vaultOverlap", insideVault},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var feedback string
			handleTrayDrop(tray.DropEvent{
				Paths: []string{tc.path},
			}, trayDropDeps{
				store:       store,
				setFeedback: func(msg string) { feedback = msg },
			})
			if !strings.HasPrefix(feedback, "Drop rejected:") {
				t.Fatalf("expected Drop rejected feedback for %s, got %q", tc.name, feedback)
			}
		})
	}
}

func TestHandleTrayDropTargetedPeerOfferAndOfflineFallback(t *testing.T) {
	vaultDir := t.TempDir()
	store, err := vault.Open(vaultDir)
	if err != nil {
		t.Fatalf("open vault: %v", err)
	}
	defer func() { _ = store.Close() }()

	srcDir := t.TempDir()
	payloadPath := filepath.Join(srcDir, "photo.jpg")
	wantBytes := []byte("direct-peer-bytes-12345")
	if err := os.WriteFile(payloadPath, wantBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	dp := directpipe.New()
	var (
		mu       sync.Mutex
		sentMsgs []map[string]any
		feedback string
	)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	handleTrayDrop(tray.DropEvent{
		Paths:          []string{payloadPath},
		TargetDeviceID: "dev_iphone",
	}, trayDropDeps{
		ctx:        ctx,
		store:      store,
		directPipe: dp,
		signDirectPipeTok: func(pipeID, targetID string) string {
			return "tok_" + pipeID + "_" + targetID
		},
		devices: func() []state.DeviceInfo {
			return []state.DeviceInfo{{ID: "dev_iphone", Name: "Alice iPhone", OS: "iOS"}}
		},
		hasActiveDevice: func(id string) bool { return id == "dev_iphone" },
		sendToDevice: func(targetID string, msg any) bool {
			if targetID != "dev_iphone" {
				return false
			}
			mu.Lock()
			if m, ok := msg.(map[string]any); ok {
				sentMsgs = append(sentMsgs, m)
			}
			mu.Unlock()
			return true
		},
		hostName:    "Studio Mac",
		setFeedback: func(msg string) { feedback = msg },
	})

	if feedback != "Sent photo.jpg offer to Alice iPhone" {
		t.Fatalf("unexpected targeted feedback: %q", feedback)
	}
	if store.Exists("photo.jpg") {
		t.Fatalf("targeted drop must not stage file into shared room vault")
	}

	mu.Lock()
	if len(sentMsgs) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 direct_pipe_offer, got %d", len(sentMsgs))
	}
	msg := sentMsgs[0]
	mu.Unlock()

	if msg["type"] != "direct_pipe_offer" {
		t.Fatalf("expected direct_pipe_offer, got %v", msg["type"])
	}
	offer, ok := msg["offer"].(directpipe.Offer)
	if !ok {
		t.Fatalf("expected directpipe.Offer payload, got %T", msg["offer"])
	}
	if offer.TargetID != "dev_iphone" || offer.Filename != "photo.jpg" || offer.Size != int64(len(wantBytes)) {
		t.Fatalf("unexpected offer metadata: %+v", offer)
	}

	// Receiver accepts the offer and reads the streamed bytes.
	_, rc, err := dp.BeginDownload(offer.PipeID, "dev_iphone")
	if err != nil {
		t.Fatalf("BeginDownload failed: %v", err)
	}
	gotBytes, err := io.ReadAll(rc)
	_ = rc.Close()
	if err != nil {
		t.Fatalf("ReadAll failed: %v", err)
	}
	if string(gotBytes) != string(wantBytes) {
		t.Fatalf("expected %q, got %q", string(wantBytes), string(gotBytes))
	}

	// Offline peer fallback.
	feedback = ""
	handleTrayDrop(tray.DropEvent{
		Paths:          []string{payloadPath},
		TargetDeviceID: "dev_offline",
	}, trayDropDeps{
		store:           store,
		directPipe:      dp,
		devices:         func() []state.DeviceInfo { return nil },
		hasActiveDevice: func(string) bool { return false },
		setFeedback:     func(msg string) { feedback = msg },
	})
	if feedback != "Peer is offline" {
		t.Fatalf("expected offline feedback, got %q", feedback)
	}
	if store.Exists("photo.jpg") {
		t.Fatalf("offline targeted drop must not stage file into shared room vault")
	}
}

func TestHandleTrayDropURLsAndTextRoomVsTargeted(t *testing.T) {
	var (
		sharedClip string
		feedback   string
		sentDirect map[string]any
	)

	// Room-wide URL drop -> room clipboard.
	handleTrayDrop(tray.DropEvent{
		URLs: []string{"https://airbridge.local/docs"},
	}, trayDropDeps{
		roomAllowClipboard: func() bool { return true },
		shareClipboardText: func(text string) { sharedClip = text },
		setFeedback:        func(msg string) { feedback = msg },
	})
	if sharedClip != "https://airbridge.local/docs" {
		t.Fatalf("expected URL shared to room clipboard, got %q", sharedClip)
	}
	if feedback != "Shared link to Room clipboard" {
		t.Fatalf("unexpected feedback: %q", feedback)
	}

	// Room clipboard disabled -> rejected cleanly.
	sharedClip = ""
	feedback = ""
	handleTrayDrop(tray.DropEvent{
		Text: "hello world",
	}, trayDropDeps{
		roomAllowClipboard: func() bool { return false },
		shareClipboardText: func(text string) { sharedClip = text },
		setFeedback:        func(msg string) { feedback = msg },
	})
	if sharedClip != "" || feedback != "Room clipboard sync is disabled" {
		t.Fatalf("expected disabled clipboard feedback, got clip=%q feedback=%q", sharedClip, feedback)
	}

	// Oversized text -> rejected cleanly.
	feedback = ""
	handleTrayDrop(tray.DropEvent{
		Text: strings.Repeat("x", state.MaxClipboardBytes+1),
	}, trayDropDeps{
		roomAllowClipboard: func() bool { return true },
		shareClipboardText: func(text string) { sharedClip = text },
		setFeedback:        func(msg string) { feedback = msg },
	})
	if feedback != "Dropped text is too large" {
		t.Fatalf("expected oversized text feedback, got %q", feedback)
	}

	// Targeted text drop -> 1:1 chat_message to online peer.
	feedback = ""
	handleTrayDrop(tray.DropEvent{
		Text:           "check this link",
		TargetDeviceID: "dev_pixel",
	}, trayDropDeps{
		devices: func() []state.DeviceInfo {
			return []state.DeviceInfo{{ID: "dev_pixel", Name: "Pixel 9", OS: "Android"}}
		},
		hasActiveDevice: func(id string) bool { return id == "dev_pixel" },
		sendToDevice: func(targetID string, msg any) bool {
			if targetID == "dev_pixel" {
				sentDirect, _ = msg.(map[string]any)
				return true
			}
			return false
		},
		hostName:    "Studio Mac",
		setFeedback: func(msg string) { feedback = msg },
	})
	if sentDirect == nil || sentDirect["type"] != "chat_message" {
		t.Fatalf("expected direct chat_message event, got %+v", sentDirect)
	}
	if feedback != "Sent text to Pixel 9" {
		t.Fatalf("unexpected targeted text feedback: %q", feedback)
	}
}
