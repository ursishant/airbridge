package persist

import (
	"encoding/json"
	"fmt"
	"os"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

func intPtr(v int) *int { return &v }

func TestSQLitePermissionsAndWALMode(t *testing.T) {
	dir := t.TempDir()
	store, err := Open(dir)
	if err != nil {
		t.Fatalf("Open failed: %v", err)
	}

	ver, err := store.SchemaVersion()
	if err != nil || ver != SchemaVersion {
		t.Fatalf("expected schema version %d, got %d (err=%v)", SchemaVersion, ver, err)
	}

	var journalMode string
	if err := store.db.QueryRow("PRAGMA journal_mode;").Scan(&journalMode); err != nil {
		t.Fatalf("PRAGMA journal_mode failed: %v", err)
	}
	if !strings.EqualFold(journalMode, "wal") {
		t.Fatalf("expected journal_mode=wal, got %q", journalMode)
	}

	if err := store.UpsertClipboardItem(state.ClipboardItem{
		ID:        "clip_perm_1",
		Kind:      "text",
		Text:      "secret clipboard content",
		From:      "Host",
		Timestamp: time.Now().UnixMilli(),
	}); err != nil {
		t.Fatalf("UpsertClipboardItem failed: %v", err)
	}

	if runtime.GOOS != "windows" {
		for _, suffix := range []string{"", "-wal", "-shm"} {
			p := DBPath(dir) + suffix
			fi, statErr := os.Stat(p)
			if statErr != nil {
				t.Fatalf("expected %s to exist: %v", p, statErr)
			}
			if perm := fi.Mode().Perm(); perm != 0o600 {
				t.Fatalf("expected %s permissions 0600, got %04o", p, perm)
			}
		}
	}

	if err := store.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}

	if runtime.GOOS != "windows" {
		fi, err := os.Stat(DBPath(dir))
		if err != nil {
			t.Fatalf("expected state.db to exist after close: %v", err)
		}
		if perm := fi.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected state.db permissions 0600 after close, got %04o", perm)
		}
	}
}

func TestAllDomainsIncrementalCRUDAndRestart(t *testing.T) {
	dir := t.TempDir()
	store, err := Open(dir)
	if err != nil {
		t.Fatalf("Open failed: %v", err)
	}

	// 1. OfficeSecurity
	offCfg := security.OfficeConfig{
		Enabled:         true,
		PIN:             "4829",
		RequireApproval: true,
		SessionVersion:  3,
	}
	if err := store.SaveOfficeSecurity(offCfg); err != nil {
		t.Fatal(err)
	}

	// 2. ApprovedDevices
	if err := store.ApproveDevice("dev_a"); err != nil {
		t.Fatal(err)
	}
	if err := store.ApproveDevice("dev_b"); err != nil {
		t.Fatal(err)
	}
	if err := store.RevokeDevice("dev_a"); err != nil {
		t.Fatal(err)
	}

	// 3. TargetedFiles (upsert, rename single, rename dir, delete, prune expired)
	nowMs := time.Now().UnixMilli()
	if err := store.UpsertTargetedFile("docs/report.pdf", security.TargetedMeta{
		RecipientIDs:  []string{"dev_b"},
		MaxDownloads:  intPtr(3),
		DownloadCount: 1,
		ExpiresAt:     nowMs + 60_000,
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertTargetedFile("old_dir/nested.txt", security.TargetedMeta{
		RecipientIDs: []string{"dev_b"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertTargetedFile("to_delete/file.txt", security.TargetedMeta{
		RecipientIDs: []string{"dev_b"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertTargetedFile("expired.txt", security.TargetedMeta{
		RecipientIDs:  []string{"dev_b"},
		MaxDownloads:  intPtr(5),
		DownloadCount: 2,
		ExpiresAt:     nowMs - 1000,
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.RenameTargetedFiles("old_dir", "new_dir", true); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteTargetedFile("to_delete"); err != nil {
		t.Fatal(err)
	}
	if err := store.PruneExpiredTargeted(nowMs); err != nil {
		t.Fatal(err)
	}

	// 4. Clipboard (insert, pin, delete, clear unpinned)
	clip1 := state.ClipboardItem{ID: "clip_1", Kind: "text", Text: "first", From: "Host", Timestamp: 1000, IsURL: false}
	clip2 := state.ClipboardItem{ID: "clip_2", Kind: "text", Text: "https://example.com", From: "Phone", FromID: "dev_b", Timestamp: 2000, IsURL: true}
	clip3 := state.ClipboardItem{ID: "clip_3", Kind: "image", ImageID: "img_1", ImageURL: "/api/clipboard/image/img_1", MimeType: "image/png", Size: 1234, Filename: "shot.png", SHA256: "abc", From: "Host", Timestamp: 3000}
	for _, c := range []state.ClipboardItem{clip1, clip2, clip3} {
		if err := store.UpsertClipboardItem(c); err != nil {
			t.Fatal(err)
		}
	}
	clip1.Pinned = true
	clip1.PinnedAt = 5000
	if err := store.UpdateClipboardPin(clip1); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteClipboardItem("clip_2"); err != nil {
		t.Fatal(err)
	}
	if err := store.ClearClipboard(false); err != nil {
		t.Fatal(err)
	}
	// Re-insert clip3 so we have 1 pinned (clip1) and 1 unpinned (clip3).
	if err := store.UpsertClipboardItem(clip3); err != nil {
		t.Fatal(err)
	}

	// 5. Chat (broadcast + DM + clear broadcast preserves DM)
	if err := store.InsertChatMessage(state.ChatMessage{
		ID:        "msg_broadcast",
		Text:      "hello room",
		From:      "Host",
		FromID:    "host",
		Timestamp: 1000,
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.InsertChatMessage(state.ChatMessage{
		ID:         "msg_dm",
		Text:       "private note",
		From:       "Alice",
		FromID:     "dev_a",
		TargetID:   "dev_b",
		TargetName: "Bob",
		Timestamp:  2000,
		Attachments: []state.ChatAttachment{
			{Name: "doc.txt", RelativePath: "doc.txt", Path: "/api/files/doc.txt", Size: 42, MimeType: "text/plain"},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.ClearBroadcastChat(); err != nil {
		t.Fatal(err)
	}

	// 6. ShareLinks (upsert, update, delete)
	link1 := share.PersistedLink{
		ID:            "sh_1",
		Token:         "tok_1",
		SharePath:     "/share/tok_1",
		Mode:          "send",
		Path:          "docs/report.pdf",
		Items:         []share.LinkItem{{Index: 0, RelPath: "docs/report.pdf", Name: "report.pdf", Size: 512}},
		Name:          "report.pdf",
		Size:          512,
		FileCount:     intPtr(1),
		RequiresPIN:   true,
		PIN:           "9876",
		PINVersion:    2,
		MaxDownloads:  5,
		DownloadCount: 2,
		ExpiresIn:     "24h",
		ExpiresAt:     nowMs + 86_400_000,
		CreatedAt:     nowMs,
	}
	link2 := share.PersistedLink{
		ID:         "sh_2",
		Token:      "tok_2",
		SharePath:  "/share/tok_2",
		Mode:       "receive",
		DropFolder: "Shared Uploads/Drop",
		Name:       "Drop",
		CreatedAt:  nowMs + 1,
	}
	if err := store.UpsertShareLink(link1); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertShareLink(link2); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteShareLink("sh_2"); err != nil {
		t.Fatal(err)
	}

	// 7-9. Settings
	rs := state.RoomSettings{
		RoomName:             "Studio",
		MaxParticipants:      12,
		AllowUploads:         true,
		AllowChat:            false,
		AllowClipboard:       true,
		CollisionPolicy:      "overwrite",
		RequireReceiveReview: true,
	}
	if err := store.SaveRoomSettings(rs); err != nil {
		t.Fatal(err)
	}
	ns := netinfo.NetworkSettings{
		HTTPPort:                     5055,
		HTTPSPort:                    5445,
		HTTPSEnabled:                 true,
		InterfaceFilterMode:          "allowlist",
		InterfacePatterns:            []string{"en0", "wlan*"},
		TransferRateLimitBytesPerSec: 10 * 1024 * 1024,
	}
	if err := store.SaveNetworkSettings(ns); err != nil {
		t.Fatal(err)
	}
	if err := store.SaveVaultDestination("/tmp/airbridge-vault"); err != nil {
		t.Fatal(err)
	}

	if err := store.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}

	// Reopen and verify all 9 domains survived restart.
	reopened, err := Open(dir)
	if err != nil {
		t.Fatalf("reopen failed: %v", err)
	}
	defer reopened.Close()

	snap, ok, err := reopened.LoadSnapshot()
	if err != nil || !ok {
		t.Fatalf("LoadSnapshot failed: ok=%v err=%v", ok, err)
	}

	if snap.OfficeSecurity != offCfg {
		t.Fatalf("officeSecurity mismatch: got %+v want %+v", snap.OfficeSecurity, offCfg)
	}
	if len(snap.ApprovedDevices) != 1 || snap.ApprovedDevices[0] != "dev_b" {
		t.Fatalf("approvedDevices mismatch: %+v", snap.ApprovedDevices)
	}
	if len(snap.TargetedFiles) != 3 {
		t.Fatalf("expected 3 targeted files, got %+v", snap.TargetedFiles)
	}
	if _, ok := snap.TargetedFiles["new_dir/nested.txt"]; !ok {
		t.Fatalf("expected renamed nested targeted file, got %+v", snap.TargetedFiles)
	}
	if expMeta, ok := snap.TargetedFiles["expired.txt"]; !ok || len(expMeta.RecipientIDs) != 0 || expMeta.MaxDownloads != nil || expMeta.DownloadCount != 0 {
		t.Fatalf("expected expired.txt deny marker, got %+v", expMeta)
	}
	if len(snap.Clipboard) != 2 || snap.Clipboard[0].ID != "clip_1" || !snap.Clipboard[0].Pinned || snap.Clipboard[1].ID != "clip_3" || snap.Clipboard[1].ImageID != "img_1" {
		t.Fatalf("clipboard mismatch: %+v", snap.Clipboard)
	}
	if len(snap.Chat) != 1 || snap.Chat[0].ID != "msg_dm" || len(snap.Chat[0].Attachments) != 1 || snap.Chat[0].Attachments[0].Name != "doc.txt" {
		t.Fatalf("chat mismatch: %+v", snap.Chat)
	}
	if len(snap.ShareLinks) != 1 || snap.ShareLinks[0].ID != "sh_1" || snap.ShareLinks[0].PIN != "9876" || snap.ShareLinks[0].DownloadCount != 2 || snap.ShareLinks[0].FileCount == nil || *snap.ShareLinks[0].FileCount != 1 {
		t.Fatalf("shareLinks mismatch: %+v", snap.ShareLinks)
	}
	if snap.RoomSettings == nil || *snap.RoomSettings != rs {
		t.Fatalf("roomSettings mismatch: got %+v want %+v", snap.RoomSettings, rs)
	}
	if snap.NetworkSettings == nil || snap.NetworkSettings.HTTPPort != 5055 || snap.NetworkSettings.InterfaceFilterMode != "allowlist" || len(snap.NetworkSettings.InterfacePatterns) != 2 {
		t.Fatalf("networkSettings mismatch: %+v", snap.NetworkSettings)
	}
	if snap.VaultDestination != "/tmp/airbridge-vault" {
		t.Fatalf("vaultDestination mismatch: %q", snap.VaultDestination)
	}
}

func TestLegacyStateJSONMigrationAllNineDomains(t *testing.T) {
	dir := t.TempDir()
	nowMs := time.Now().UnixMilli()

	legacyPayload := map[string]any{
		"officeSecurity": map[string]any{
			"enabled":         true,
			"pin":             "7331",
			"requireApproval": true,
			"sessionVersion":  4,
		},
		"approvedDevices": []string{"dev_1", "dev_2"},
		"targetedFiles": map[string]any{
			"secret/plan.pdf": map[string]any{
				"recipientIds":  []string{"dev_1"},
				"maxDownloads":  2,
				"downloadCount": 1,
				"expiresAt":     nowMs + 3600_000,
			},
		},
		"clipboardHistory": []map[string]any{
			{"id": "clip_pinned", "kind": "text", "text": "pinned note", "from": "Host", "timestamp": 1000, "pinned": true, "pinnedAt": 1500},
			{"id": "clip_recent", "kind": "text", "text": "https://airbridge.local", "from": "Phone", "fromId": "dev_1", "timestamp": 2000, "isUrl": true},
			{"id": "clip_older", "kind": "text", "text": "older clip", "from": "Laptop", "timestamp": 1500},
		},
		"chatHistory": []map[string]any{
			{"id": "m1", "text": "broadcast hi", "from": "Host", "fromId": "host", "timestamp": 1000},
			{
				"id": "m2", "text": "dm hi", "from": "Alice", "fromId": "dev_1", "targetId": "dev_2", "targetName": "Bob", "timestamp": 2000,
				"attachments": []map[string]any{
					{"name": "spec.md", "relativePath": "spec.md", "path": "/api/files/spec.md", "size": 100, "mimetype": "text/markdown"},
				},
			},
		},
		"shareLinks": []map[string]any{
			{
				"id":            "sh_legacy",
				"token":         "tok_legacy",
				"sharePath":     "/share/tok_legacy",
				"mode":          "send",
				"path":          "secret/plan.pdf",
				"items":         []map[string]any{{"index": 0, "relPath": "secret/plan.pdf", "name": "plan.pdf", "size": 2048}},
				"name":          "plan.pdf",
				"size":          2048,
				"requiresPin":   true,
				"pin":           "2468",
				"pinVersion":    1,
				"maxDownloads":  10,
				"downloadCount": 3,
				"expiresIn":     "7d",
				"expiresAt":     nowMs + 86_400_000,
				"createdAt":     nowMs,
			},
		},
		// Partial roomSettings & networkSettings to verify defaults are preserved on import.
		"roomSettings": map[string]any{
			"roomName":        "Legacy Room",
			"collisionPolicy": "skip",
		},
		"networkSettings": map[string]any{
			"httpPort": 5060,
		},
		"vaultDestination": "/tmp/legacy-vault",
	}

	raw, err := json.MarshalIndent(legacyPayload, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(StatePath(dir), raw, 0o600); err != nil {
		t.Fatal(err)
	}

	// First startup: imports legacy state.json in one transaction and renames it to state.json.migrated.
	store, err := Open(dir)
	if err != nil {
		t.Fatalf("Open with legacy state.json failed: %v", err)
	}

	if _, err := os.Stat(StatePath(dir)); !os.IsNotExist(err) {
		t.Fatalf("expected legacy state.json to be renamed away, stat err=%v", err)
	}
	if _, err := os.Stat(MigratedStatePath(dir)); err != nil {
		t.Fatalf("expected state.json.migrated to exist: %v", err)
	}

	verifySnapshot := func(s Snapshot) {
		t.Helper()
		if !s.OfficeSecurity.Enabled || s.OfficeSecurity.PIN != "7331" || !s.OfficeSecurity.RequireApproval || s.OfficeSecurity.SessionVersion != 4 {
			t.Fatalf("migrated officeSecurity mismatch: %+v", s.OfficeSecurity)
		}
		if len(s.ApprovedDevices) != 2 || s.ApprovedDevices[0] != "dev_1" || s.ApprovedDevices[1] != "dev_2" {
			t.Fatalf("migrated approvedDevices mismatch: %+v", s.ApprovedDevices)
		}
		if meta, ok := s.TargetedFiles["secret/plan.pdf"]; !ok || meta.DownloadCount != 1 || meta.MaxDownloads == nil || *meta.MaxDownloads != 2 {
			t.Fatalf("migrated targetedFiles mismatch: %+v", s.TargetedFiles)
		}
		if len(s.Clipboard) != 3 || s.Clipboard[0].ID != "clip_pinned" || s.Clipboard[1].ID != "clip_recent" || s.Clipboard[2].ID != "clip_older" {
			t.Fatalf("migrated clipboard order/content mismatch: %+v", s.Clipboard)
		}
		if len(s.Chat) != 2 || s.Chat[0].ID != "m1" || s.Chat[1].ID != "m2" || len(s.Chat[1].Attachments) != 1 {
			t.Fatalf("migrated chat mismatch: %+v", s.Chat)
		}
		if len(s.ShareLinks) != 1 || s.ShareLinks[0].ID != "sh_legacy" || s.ShareLinks[0].PIN != "2468" || s.ShareLinks[0].DownloadCount != 3 {
			t.Fatalf("migrated shareLinks mismatch: %+v", s.ShareLinks)
		}
		if s.RoomSettings == nil || s.RoomSettings.RoomName != "Legacy Room" || s.RoomSettings.CollisionPolicy != "skip" || !s.RoomSettings.AllowUploads {
			t.Fatalf("migrated roomSettings mismatch: %+v", s.RoomSettings)
		}
		if s.NetworkSettings == nil || s.NetworkSettings.HTTPPort != 5060 || s.NetworkSettings.HTTPSPort != 5443 {
			t.Fatalf("migrated networkSettings mismatch: %+v", s.NetworkSettings)
		}
		if s.VaultDestination != "/tmp/legacy-vault" {
			t.Fatalf("migrated vaultDestination mismatch: %q", s.VaultDestination)
		}
	}

	snap1, ok, err := store.LoadSnapshot()
	if err != nil || !ok {
		t.Fatalf("LoadSnapshot after migration failed: ok=%v err=%v", ok, err)
	}
	verifySnapshot(snap1)

	if err := store.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}

	// Second startup: all 9 domains survive restart cleanly.
	store2, err := Open(dir)
	if err != nil {
		t.Fatalf("second Open failed: %v", err)
	}
	defer store2.Close()

	snap2, ok, err := store2.LoadSnapshot()
	if err != nil || !ok {
		t.Fatalf("LoadSnapshot after restart failed: ok=%v err=%v", ok, err)
	}
	verifySnapshot(snap2)
}

func TestClipboardAndChatRetentionBounds(t *testing.T) {
	dir := t.TempDir()
	store, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	for i := 0; i < state.MaxUnpinnedClips+15; i++ {
		if err := store.UpsertClipboardItem(state.ClipboardItem{
			ID:        fmt.Sprintf("clip_u_%03d", i),
			Kind:      "text",
			Text:      fmt.Sprintf("text-%d", i),
			From:      "Host",
			Timestamp: int64(1000 + i),
		}); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < state.MaxPinnedClips+5; i++ {
		if err := store.UpsertClipboardItem(state.ClipboardItem{
			ID:        fmt.Sprintf("clip_p_%03d", i),
			Kind:      "text",
			Text:      fmt.Sprintf("pinned-%d", i),
			From:      "Host",
			Timestamp: int64(2000 + i),
			Pinned:    true,
			PinnedAt:  int64(2000 + i),
		}); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < state.MaxChatHistory+25; i++ {
		if err := store.InsertChatMessage(state.ChatMessage{
			ID:        fmt.Sprintf("msg_%03d", i),
			Text:      fmt.Sprintf("chat-%d", i),
			From:      "Host",
			Timestamp: int64(3000 + i),
		}); err != nil {
			t.Fatal(err)
		}
	}

	snap, ok, err := store.LoadSnapshot()
	if err != nil || !ok {
		t.Fatalf("LoadSnapshot failed: ok=%v err=%v", ok, err)
	}
	pinnedCount, unpinnedCount := 0, 0
	for _, c := range snap.Clipboard {
		if c.Pinned {
			pinnedCount++
		} else {
			unpinnedCount++
		}
	}
	if pinnedCount != state.MaxPinnedClips || unpinnedCount != state.MaxUnpinnedClips {
		t.Fatalf("expected %d pinned and %d unpinned clips, got %d and %d",
			state.MaxPinnedClips, state.MaxUnpinnedClips, pinnedCount, unpinnedCount)
	}
	if len(snap.Chat) != state.MaxChatHistory {
		t.Fatalf("expected %d chat messages, got %d", state.MaxChatHistory, len(snap.Chat))
	}
	if snap.Chat[0].ID != "msg_025" || snap.Chat[len(snap.Chat)-1].ID != fmt.Sprintf("msg_%03d", state.MaxChatHistory+24) {
		t.Fatalf("unexpected chat retention window: first=%s last=%s", snap.Chat[0].ID, snap.Chat[len(snap.Chat)-1].ID)
	}
}

func TestConcurrentIncrementalWritesUnderRace(t *testing.T) {
	dir := t.TempDir()
	store, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	var wg sync.WaitGroup
	for g := 0; g < 6; g++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := 0; i < 15; i++ {
				if err := store.UpsertClipboardItem(state.ClipboardItem{
					ID:        fmt.Sprintf("w%d_clip_%d", worker, i),
					Kind:      "text",
					Text:      "concurrent clip",
					From:      "Host",
					Timestamp: time.Now().UnixMilli(),
				}); err != nil {
					t.Errorf("UpsertClipboardItem failed: %v", err)
				}
				if err := store.InsertChatMessage(state.ChatMessage{
					ID:        fmt.Sprintf("w%d_msg_%d", worker, i),
					Text:      "concurrent chat",
					From:      "Host",
					Timestamp: time.Now().UnixMilli(),
				}); err != nil {
					t.Errorf("InsertChatMessage failed: %v", err)
				}
				if err := store.ApproveDevice(fmt.Sprintf("dev_%d_%d", worker, i)); err != nil {
					t.Errorf("ApproveDevice failed: %v", err)
				}
			}
		}(g)
	}
	wg.Wait()
}

func populate890MiBStore(tb testing.TB, store *Store) {
	tb.Helper()
	// Populate ~8.90 MiB of clipboard + chat state (34 x 256 KiB clips + 25 x 16 KiB chat messages).
	bigClip := strings.Repeat("A", 256*1024)
	for i := 0; i < 34; i++ {
		if err := store.UpsertClipboardItem(state.ClipboardItem{
			ID:        fmt.Sprintf("seed_clip_%02d", i),
			Kind:      "text",
			Text:      bigClip,
			From:      "Host",
			Timestamp: int64(1000 + i),
		}); err != nil {
			tb.Fatal(err)
		}
	}
	bigChat := strings.Repeat("B", 16*1024)
	for i := 0; i < 25; i++ {
		if err := store.InsertChatMessage(state.ChatMessage{
			ID:        fmt.Sprintf("seed_chat_%02d", i),
			Text:      bigChat,
			From:      "Host",
			Timestamp: int64(2000 + i),
		}); err != nil {
			tb.Fatal(err)
		}
	}
	if err := store.SaveOfficeSecurity(security.OfficeConfig{
		Enabled:        true,
		PIN:            "1234",
		SessionVersion: 1,
	}); err != nil {
		tb.Fatal(err)
	}
	if err := store.SaveRoomSettings(state.DefaultRoomSettings()); err != nil {
		tb.Fatal(err)
	}
}

func BenchmarkSequentialClipboardInserts20(b *testing.B) {
	dir := b.TempDir()
	store, err := Open(dir)
	if err != nil {
		b.Fatal(err)
	}
	defer store.Close()

	populate890MiBStore(b, store)
	// Checkpoint seeded data so WAL delta measures only the 20 benchmark inserts.
	_, _ = store.db.Exec("PRAGMA wal_checkpoint(TRUNCATE);")

	clipText := strings.Repeat("C", 1024)
	walPath := DBPath(dir) + "-wal"
	var totalWALBytes int64

	b.ReportAllocs()
	b.ResetTimer()
	for n := 0; n < b.N; n++ {
		b.StopTimer()
		_, _ = store.db.Exec("PRAGMA wal_checkpoint(TRUNCATE);")
		var before int64
		if fi, err := os.Stat(walPath); err == nil {
			before = fi.Size()
		}
		b.StartTimer()

		for i := 0; i < 20; i++ {
			if err := store.UpsertClipboardItem(state.ClipboardItem{
				ID:        fmt.Sprintf("bench_%d_%02d", n, i),
				Kind:      "text",
				Text:      clipText,
				From:      "BenchHost",
				Timestamp: int64(10_000 + n*20 + i),
			}); err != nil {
				b.Fatal(err)
			}
		}

		b.StopTimer()
		var after int64
		if fi, err := os.Stat(walPath); err == nil {
			after = fi.Size()
		}
		if after > before {
			totalWALBytes += after - before
		}
		b.StartTimer()
	}
	b.ReportMetric(float64(totalWALBytes)/float64(b.N)/1024.0, "KiB-WAL/op")
}
