package clipimg

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/state"
)

func TestPruneForClipboardNilReceiver(t *testing.T) {
	var s *Store
	s.PruneForClipboard(nil)
	s.PruneForClipboard([]state.ClipboardItem{
		{ID: "c1", Kind: "text", Text: "hello"},
		{ID: "c2", Kind: "image", ImageID: "clipimg_1_abcd"},
	})
}

func TestPruneForClipboard(t *testing.T) {
	dataDir := t.TempDir()
	store, err := Open(dataDir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer store.Close()

	pngBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00}

	kept, err := store.Save(pngBytes, "kept.png")
	if err != nil {
		t.Fatalf("Save kept: %v", err)
	}
	orphanOld, err := store.Save(pngBytes, "orphan-old.png")
	if err != nil {
		t.Fatalf("Save orphanOld: %v", err)
	}
	orphanRecent, err := store.Save(pngBytes, "orphan-recent.png")
	if err != nil {
		t.Fatalf("Save orphanRecent: %v", err)
	}

	// Non-matching filename should be ignored by pruning.
	unrelatedPath := filepath.Join(dataDir, "clipboard-images", "notes.txt")
	if err := os.WriteFile(unrelatedPath, []byte("keep"), 0o600); err != nil {
		t.Fatalf("write unrelated file: %v", err)
	}

	// Backdate kept and orphanOld past the 30-second grace cutoff.
	oldTime := time.Now().Add(-2 * time.Minute)
	if err := os.Chtimes(kept.FilePath, oldTime, oldTime); err != nil {
		t.Fatalf("Chtimes kept: %v", err)
	}
	if err := os.Chtimes(orphanOld.FilePath, oldTime, oldTime); err != nil {
		t.Fatalf("Chtimes orphanOld: %v", err)
	}
	if err := os.Chtimes(unrelatedPath, oldTime, oldTime); err != nil {
		t.Fatalf("Chtimes unrelated: %v", err)
	}

	store.PruneForClipboard([]state.ClipboardItem{
		{ID: "txt-1", Kind: "text", Text: "ignore empty ImageID"},
		{ID: kept.ID, Kind: "image", ImageID: kept.ImageID},
	})

	// Referenced image must remain even when older than grace cutoff.
	resKept, err := store.Resolve(kept.ImageID)
	if err != nil {
		t.Fatalf("expected kept image %q to remain, got err: %v", kept.ImageID, err)
	}
	_ = resKept.File.Close()

	// Unreferenced old image must be pruned.
	if res, err := store.Resolve(orphanOld.ImageID); !errors.Is(err, ErrNotFound) {
		if res != nil {
			_ = res.File.Close()
		}
		t.Fatalf("expected orphanOld %q to be pruned (ErrNotFound), got err=%v", orphanOld.ImageID, err)
	}

	// Unreferenced recent image within 30s grace window must remain.
	resRecent, err := store.Resolve(orphanRecent.ImageID)
	if err != nil {
		t.Fatalf("expected orphanRecent %q within grace cutoff to remain, got err: %v", orphanRecent.ImageID, err)
	}
	_ = resRecent.File.Close()

	// Non-clipimg file must remain untouched.
	if _, err := os.Stat(unrelatedPath); err != nil {
		t.Fatalf("expected unrelated file to remain, got err: %v", err)
	}
}
