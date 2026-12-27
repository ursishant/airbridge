package persist

import (
	"sync"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

func TestBuildSnapshotAndSaverSync(t *testing.T) {
	sec := security.New()
	sec.ConfigureOffice(true, true, "4829")
	sec.DecideApproval("dev_1", true)
	sec.SetTargetedFile("secret.txt", security.TargetedMeta{
		RecipientIDs: []string{"dev_1"},
		ExpiresAt:    time.Now().Add(time.Hour).UnixMilli(),
	})

	st := state.New()
	st.AddClipboard(st.NewTextClip("hello clip", "host", "", 0))
	st.Restore(st.ClipboardHistory(), []state.ChatMessage{
		{ID: "msg_1", Text: "hello chat", From: "host", Timestamp: time.Now().UnixMilli()},
	})

	sh := share.New()
	link, err := sh.CreateFromOptions(share.CreateOptions{
		Mode: "receive",
		Name: "Inbox",
	})
	if err != nil {
		t.Fatalf("CreateFromOptions failed: %v", err)
	}

	dataDir := t.TempDir()
	saver := NewSaver(dataDir, sec, st, sh)
	if err := saver.SaveSync(); err != nil {
		t.Fatalf("SaveSync failed: %v", err)
	}

	loaded, ok, err := Load(dataDir)
	if err != nil || !ok {
		t.Fatalf("Load failed: ok=%v err=%v", ok, err)
	}
	if !loaded.OfficeSecurity.Enabled || !loaded.OfficeSecurity.RequireApproval {
		t.Fatalf("unexpected officeSecurity: %#v", loaded.OfficeSecurity)
	}
	if len(loaded.ApprovedDevices) != 1 || loaded.ApprovedDevices[0] != "dev_1" {
		t.Fatalf("unexpected approvedDevices: %#v", loaded.ApprovedDevices)
	}
	if _, exists := loaded.TargetedFiles["secret.txt"]; !exists {
		t.Fatalf("expected targeted file secret.txt, got %#v", loaded.TargetedFiles)
	}
	if len(loaded.Clipboard) != 1 || loaded.Clipboard[0].Text != "hello clip" {
		t.Fatalf("unexpected clipboard: %#v", loaded.Clipboard)
	}
	if len(loaded.Chat) != 1 || loaded.Chat[0].Text != "hello chat" {
		t.Fatalf("unexpected chat: %#v", loaded.Chat)
	}
	if len(loaded.ShareLinks) != 1 || loaded.ShareLinks[0].ID != link.ID {
		t.Fatalf("unexpected shareLinks: %#v", loaded.ShareLinks)
	}
}

func TestSaverConcurrentAsyncAndSync(t *testing.T) {
	sec := security.New()
	st := state.New()
	sh := share.New()
	dataDir := t.TempDir()
	saver := NewSaver(dataDir, sec, st, sh)

	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			st.AddClipboard(st.NewTextClip("concurrent", "host", "", 0))
			saver.SaveAsync()
			if err := saver.SaveSync(); err != nil {
				t.Errorf("SaveSync error: %v", err)
			}
		}()
	}
	wg.Wait()

	// Final synchronous save guarantees state.json is valid after all goroutines finish.
	if err := saver.SaveSync(); err != nil {
		t.Fatalf("final SaveSync error: %v", err)
	}
	loaded, ok, err := Load(dataDir)
	if err != nil || !ok || len(loaded.Clipboard) == 0 {
		t.Fatalf("unexpected state after concurrent saves: ok=%v err=%v clips=%d", ok, err, len(loaded.Clipboard))
	}
}

func TestSaverEmptyDataDirIsNoop(t *testing.T) {
	saver := NewSaver("", security.New(), state.New(), share.New())
	if err := saver.SaveSync(); err != nil {
		t.Fatalf("expected nil error for empty dataDir, got %v", err)
	}
	saver.SaveAsync()
}
