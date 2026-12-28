package persist

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

func TestSaveCompactJSONAndLoadCompatibility(t *testing.T) {
	dataDir := t.TempDir()
	rs := state.DefaultRoomSettings()
	rs.RoomName = "Studio"
	rs.MaxParticipants = 8
	ns := netinfo.DefaultNetworkSettings()
	ns.HTTPPort = 5060

	want := Snapshot{
		OfficeSecurity: security.OfficeConfig{
			Enabled:         true,
			RequireApproval: true,
			SessionVersion:  3,
		},
		ApprovedDevices: []string{"dev-1", "dev-2"},
		TargetedFiles: map[string]security.TargetedMeta{
			"report.pdf": {
				RecipientIDs:  []string{"dev-1"},
				DownloadCount: 1,
				ExpiresAt:     1700000000000,
			},
		},
		Clipboard: []state.ClipboardItem{
			{
				ID:        "clip-1",
				Kind:      "text",
				Text:      "https://example.com?a=1&b=2",
				From:      "Host",
				Timestamp: 1700000000000,
				IsURL:     true,
			},
		},
		Chat: []state.ChatMessage{
			{
				ID:        "msg-1",
				Text:      "hello",
				From:      "Host",
				Timestamp: 1700000000001,
			},
		},
		ShareLinks: []share.PersistedLink{
			{
				ID:    "share-1",
				Token: "tok-123",
				Mode:  "send",
				Path:  "report.pdf",
				Name:  "report.pdf",
			},
		},
		RoomSettings:     &rs,
		NetworkSettings:  &ns,
		VaultDestination: filepath.Join(dataDir, "vault"),
	}

	if err := Save(dataDir, want); err != nil {
		t.Fatalf("Save failed: %v", err)
	}

	fi, err := os.Stat(StatePath(dataDir))
	if err != nil {
		t.Fatalf("Stat state.json failed: %v", err)
	}
	if perm := fi.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected 0600 permissions, got %04o", perm)
	}

	raw, err := os.ReadFile(StatePath(dataDir))
	if err != nil {
		t.Fatalf("ReadFile state.json failed: %v", err)
	}
	if bytes.Contains(raw, []byte("\n  ")) {
		t.Fatalf("expected compact JSON without pretty-print indentation, got %d bytes", len(raw))
	}

	got, ok, err := Load(dataDir)
	if err != nil || !ok {
		t.Fatalf("Load failed: ok=%v err=%v", ok, err)
	}
	if !got.OfficeSecurity.Enabled || got.OfficeSecurity.SessionVersion != 3 {
		t.Fatalf("officeSecurity mismatch: %+v", got.OfficeSecurity)
	}
	if len(got.ApprovedDevices) != 2 || len(got.Clipboard) != 1 || len(got.Chat) != 1 || len(got.ShareLinks) != 1 {
		t.Fatalf("slice lengths mismatch: %+v", got)
	}
	if got.Clipboard[0].Text != "https://example.com?a=1&b=2" {
		t.Fatalf("clipboard text mismatch: %q", got.Clipboard[0].Text)
	}
	if got.RoomSettings == nil || got.RoomSettings.RoomName != "Studio" || got.RoomSettings.MaxParticipants != 8 {
		t.Fatalf("roomSettings mismatch: %+v", got.RoomSettings)
	}
	if got.NetworkSettings == nil || got.NetworkSettings.HTTPPort != 5060 {
		t.Fatalf("networkSettings mismatch: %+v", got.NetworkSettings)
	}
	if got.VaultDestination != want.VaultDestination {
		t.Fatalf("vaultDestination mismatch: got %q want %q", got.VaultDestination, want.VaultDestination)
	}

	// Verify legacy pretty-printed partial Node.js state.json still loads with defaults.
	legacyDir := t.TempDir()
	legacyJSON := "{\n  \"roomSettings\": {\n    \"roomName\": \"Legacy\"\n  }\n}\n"
	if err := os.WriteFile(StatePath(legacyDir), []byte(legacyJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	legacySnap, ok, err := Load(legacyDir)
	if err != nil || !ok || legacySnap.RoomSettings == nil {
		t.Fatalf("failed to load legacy state.json: ok=%v err=%v", ok, err)
	}
	if legacySnap.RoomSettings.RoomName != "Legacy" || !legacySnap.RoomSettings.AllowUploads {
		t.Fatalf("expected legacy defaults preserved, got %+v", legacySnap.RoomSettings)
	}
}

func TestWriterCoalescesRapidBurstAndPreservesLatestState(t *testing.T) {
	dataDir := t.TempDir()

	var mu sync.Mutex
	latest := 0
	var writes atomic.Int64

	w := NewWriter(dataDir, func() Snapshot {
		mu.Lock()
		n := latest
		mu.Unlock()
		return Snapshot{
			Clipboard: []state.ClipboardItem{
				{ID: fmt.Sprintf("clip-%d", n), Kind: "text", Text: fmt.Sprintf("value-%d", n)},
			},
		}
	}, WriterOptions{
		Debounce: 60 * time.Millisecond,
		MaxWait:  500 * time.Millisecond,
		saveFn: func(dir string, snap Snapshot) error {
			writes.Add(1)
			return Save(dir, snap)
		},
	})
	defer func() { _ = w.Close() }()

	for i := 1; i <= 20; i++ {
		mu.Lock()
		latest = i
		mu.Unlock()
		w.Schedule()
	}

	if err := w.Flush(); err != nil {
		t.Fatalf("Flush failed: %v", err)
	}

	gotWrites := writes.Load()
	if gotWrites < 1 || gotWrites > 2 {
		t.Fatalf("expected 20 rapid schedules to coalesce into 1 or 2 disk writes, got %d", gotWrites)
	}

	snap, ok, err := Load(dataDir)
	if err != nil || !ok || len(snap.Clipboard) != 1 || snap.Clipboard[0].Text != "value-20" {
		t.Fatalf("expected latest state value-20 persisted, ok=%v err=%v snap=%+v", ok, err, snap)
	}
}

func TestWriterMaxWaitCapFlushesDuringContinuousBurst(t *testing.T) {
	dataDir := t.TempDir()

	var writes atomic.Int64
	var seq atomic.Int64
	w := NewWriter(dataDir, func() Snapshot {
		n := seq.Load()
		return Snapshot{
			Clipboard: []state.ClipboardItem{{ID: fmt.Sprintf("c-%d", n), Kind: "text", Text: "burst"}},
		}
	}, WriterOptions{
		Debounce: 60 * time.Millisecond,
		MaxWait:  100 * time.Millisecond,
		saveFn: func(dir string, snap Snapshot) error {
			writes.Add(1)
			return Save(dir, snap)
		},
	})
	defer func() { _ = w.Close() }()

	// Schedule every 20ms for 240ms so debounce keeps resetting, forcing MaxWait to flush.
	deadline := time.Now().Add(240 * time.Millisecond)
	for time.Now().Before(deadline) {
		seq.Add(1)
		w.Schedule()
		time.Sleep(20 * time.Millisecond)
	}

	if writes.Load() < 1 {
		t.Fatalf("expected MaxWait cap to trigger at least 1 write during continuous burst, got %d", writes.Load())
	}
}

func TestWriterCloseFlushesPendingDirtyStateSynchronously(t *testing.T) {
	dataDir := t.TempDir()

	var mu sync.Mutex
	roomName := "BeforeClose"
	w := NewWriter(dataDir, func() Snapshot {
		mu.Lock()
		rn := roomName
		mu.Unlock()
		rs := state.DefaultRoomSettings()
		rs.RoomName = rn
		return Snapshot{RoomSettings: &rs}
	}, WriterOptions{
		Debounce: 5 * time.Second,
		MaxWait:  10 * time.Second,
	})

	mu.Lock()
	roomName = "AfterFinalMutation"
	mu.Unlock()
	w.Schedule()

	if err := w.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}

	// Must be durably written before Close returned.
	snap, ok, err := Load(dataDir)
	if err != nil || !ok || snap.RoomSettings == nil || snap.RoomSettings.RoomName != "AfterFinalMutation" {
		t.Fatalf("expected dirty state flushed synchronously on Close, ok=%v err=%v snap=%+v", ok, err, snap)
	}

	// Second Close and post-Close Schedule must be safe no-ops.
	w.Schedule()
	if err := w.Close(); err != nil {
		t.Fatalf("second Close failed: %v", err)
	}
}

func TestWriterConcurrentRaceFree(t *testing.T) {
	dataDir := t.TempDir()

	var mu sync.Mutex
	counter := 0

	w := NewWriter(dataDir, func() Snapshot {
		mu.Lock()
		c := counter
		mu.Unlock()
		return Snapshot{
			Clipboard: []state.ClipboardItem{
				{ID: "latest", Kind: "text", Text: fmt.Sprintf("count-%d", c)},
			},
		}
	}, WriterOptions{
		Debounce: 10 * time.Millisecond,
		MaxWait:  40 * time.Millisecond,
	})

	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 25; i++ {
				mu.Lock()
				counter++
				mu.Unlock()
				w.Schedule()
				if i%10 == 0 {
					_ = w.Flush()
				}
			}
		}(g)
	}
	wg.Wait()

	if err := w.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}

	snap, ok, err := Load(dataDir)
	if err != nil || !ok || len(snap.Clipboard) != 1 || snap.Clipboard[0].Text != "count-200" {
		t.Fatalf("expected final count-200 persisted, ok=%v err=%v snap=%+v", ok, err, snap)
	}
}

func makeBenchmarkFixture(targetBytes int) Snapshot {
	// Fill clipboard entries (up to 70 x 256 KiB) and chat messages (up to 200 x 16 KiB)
	// to approximate targetBytes of serialized JSON.
	const clipCount = 50
	const chatCount = 100
	perClip := (targetBytes * 85 / 100) / clipCount
	if perClip < 128 {
		perClip = 128
	}
	if perClip > state.MaxClipboardBytes {
		perClip = state.MaxClipboardBytes
	}
	perChat := (targetBytes * 15 / 100) / chatCount
	if perChat < 64 {
		perChat = 64
	}
	if perChat > state.MaxChatTextBytes {
		perChat = state.MaxChatTextBytes
	}

	clipText := strings.Repeat("a", perClip)
	chatText := strings.Repeat("b", perChat)

	clips := make([]state.ClipboardItem, clipCount)
	for i := range clips {
		clips[i] = state.ClipboardItem{
			ID:        fmt.Sprintf("clip-%03d", i),
			Kind:      "text",
			Text:      clipText,
			From:      "Host-MacBook",
			Timestamp: 1700000000000 + int64(i),
		}
	}
	chats := make([]state.ChatMessage, chatCount)
	for i := range chats {
		chats[i] = state.ChatMessage{
			ID:        fmt.Sprintf("chat-%03d", i),
			Text:      chatText,
			From:      "Host-MacBook",
			Timestamp: 1700000000000 + int64(i),
		}
	}
	rs := state.DefaultRoomSettings()
	ns := netinfo.DefaultNetworkSettings()
	return Snapshot{
		OfficeSecurity:   security.OfficeConfig{Enabled: true, RequireApproval: false, SessionVersion: 1},
		ApprovedDevices:  []string{"dev-1", "dev-2", "dev-3"},
		TargetedFiles:    map[string]security.TargetedMeta{},
		Clipboard:        clips,
		Chat:             chats,
		RoomSettings:     &rs,
		NetworkSettings:  &ns,
		VaultDestination: "/tmp/airbridge-vault",
	}
}

func saveLegacyPretty(dataDir string, snap Snapshot) (int64, error) {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return 0, err
	}
	data, err := json.MarshalIndent(snap, "", "  ")
	if err != nil {
		return 0, err
	}
	tmp, err := os.CreateTemp(dataDir, "state-*.tmp")
	if err != nil {
		return 0, err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return 0, err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return 0, err
	}
	_ = os.Chmod(tmpPath, 0o600)
	if err := os.Rename(tmpPath, StatePath(dataDir)); err != nil {
		_ = os.Remove(tmpPath)
		return 0, err
	}
	return int64(len(data)), nil
}

func bench20BurstUncoalescedPretty(b *testing.B, targetBytes int) {
	snap := makeBenchmarkFixture(targetBytes)
	dir := b.TempDir()
	var totalBytes int64
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for j := 0; j < 20; j++ {
			n, err := saveLegacyPretty(dir, snap)
			if err != nil {
				b.Fatal(err)
			}
			totalBytes += n
		}
	}
	b.StopTimer()
	b.ReportMetric(float64(totalBytes)/float64(b.N), "disk-B/op")
	b.ReportMetric(20, "writes/op")
}

func bench20BurstCoalescedWriter(b *testing.B, targetBytes int) {
	snap := makeBenchmarkFixture(targetBytes)
	dir := b.TempDir()
	var writes atomic.Int64
	var totalBytes atomic.Int64
	w := NewWriter(dir, func() Snapshot { return snap }, WriterOptions{
		Debounce: DefaultDebounce,
		MaxWait:  DefaultMaxWait,
		saveFn: func(dataDir string, s Snapshot) error {
			writes.Add(1)
			if err := Save(dataDir, s); err != nil {
				return err
			}
			if fi, err := os.Stat(StatePath(dataDir)); err == nil {
				totalBytes.Add(fi.Size())
			}
			return nil
		},
	})
	defer func() { _ = w.Close() }()

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for j := 0; j < 20; j++ {
			w.Schedule()
		}
		if err := w.Flush(); err != nil {
			b.Fatal(err)
		}
	}
	b.StopTimer()
	b.ReportMetric(float64(totalBytes.Load())/float64(b.N), "disk-B/op")
	b.ReportMetric(float64(writes.Load())/float64(b.N), "writes/op")
}

func BenchmarkSave20Burst_UncoalescedPretty_0_93MiB(b *testing.B) {
	bench20BurstUncoalescedPretty(b, 930*1024)
}

func BenchmarkSave20Burst_CoalescedWriter_0_93MiB(b *testing.B) {
	bench20BurstCoalescedWriter(b, 930*1024)
}

func BenchmarkSave20Burst_UncoalescedPretty_8_90MiB(b *testing.B) {
	bench20BurstUncoalescedPretty(b, 8900*1024)
}

func BenchmarkSave20Burst_CoalescedWriter_8_90MiB(b *testing.B) {
	bench20BurstCoalescedWriter(b, 8900*1024)
}
