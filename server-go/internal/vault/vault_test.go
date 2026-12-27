package vault

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type failingReader struct {
	data []byte
	read bool
	err  error
}

func (f *failingReader) Read(p []byte) (int, error) {
	if !f.read && len(f.data) > 0 {
		f.read = true
		n := copy(p, f.data)
		return n, nil
	}
	return 0, f.err
}

func openTestStore(t *testing.T) (*Store, string) {
	t.Helper()
	dir := t.TempDir()
	store, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() {
		_ = store.Close()
	})
	return store, dir
}

func writeTestFile(t *testing.T, root, rel string, content []byte) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("MkdirAll %s: %v", rel, err)
	}
	if err := os.WriteFile(full, content, 0o644); err != nil {
		t.Fatalf("WriteFile %s: %v", rel, err)
	}
}

func TestGuardedMethodsRejectSymlinksAndHandleMissingPaths(t *testing.T) {
	store, dir := openTestStore(t)
	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("top-secret"), 0o644); err != nil {
		t.Fatalf("WriteFile outside: %v", err)
	}

	writeTestFile(t, dir, "real.txt", []byte("ok"))
	if err := os.MkdirAll(filepath.Join(dir, "realdir"), 0o755); err != nil {
		t.Fatalf("MkdirAll realdir: %v", err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(dir, "ext-link.txt")); err != nil {
		t.Fatalf("Symlink ext-link: %v", err)
	}
	if err := os.Symlink(filepath.Join(dir, "real.txt"), filepath.Join(dir, "int-link.txt")); err != nil {
		t.Fatalf("Symlink int-link: %v", err)
	}
	if err := os.Symlink(filepath.Join(dir, "realdir"), filepath.Join(dir, "dir-link")); err != nil {
		t.Fatalf("Symlink dir-link: %v", err)
	}

	// Symlink rejection across all 7 guarded methods.
	for _, sym := range []string{"ext-link.txt", "int-link.txt", "dir-link"} {
		if _, _, _, err := store.OpenFile(sym); !errors.Is(err, ErrForbidden) {
			t.Errorf("OpenFile(%q) = %v, want ErrForbidden", sym, err)
		}
		if err := store.Delete(sym); !errors.Is(err, ErrForbidden) {
			t.Errorf("Delete(%q) = %v, want ErrForbidden", sym, err)
		}
		if _, err := store.StatEntry(sym); !errors.Is(err, ErrForbidden) {
			t.Errorf("StatEntry(%q) = %v, want ErrForbidden", sym, err)
		}
		if _, _, err := store.Rename(sym, "renamed.txt"); !errors.Is(err, ErrForbidden) {
			t.Errorf("Rename(%q) = %v, want ErrForbidden", sym, err)
		}
		if _, err := store.FolderManifest(sym); !errors.Is(err, ErrForbidden) {
			t.Errorf("FolderManifest(%q) = %v, want ErrForbidden", sym, err)
		}
		if _, err := store.PlanBatchZip([]string{sym}); !errors.Is(err, ErrForbidden) {
			t.Errorf("PlanBatchZip(%q) = %v, want ErrForbidden", sym, err)
		}
		if _, err := store.ValidateBatchPaths([]string{sym}); !errors.Is(err, ErrForbidden) {
			t.Errorf("ValidateBatchPaths(%q) = %v, want ErrForbidden", sym, err)
		}
	}

	// Traversal and hidden-path rejection.
	for _, bad := range []string{"../escape.txt", ".hidden", "sub/.hidden", "a\\b.txt", "a\x00b.txt", ""} {
		if _, _, _, err := store.OpenFile(bad); !errors.Is(err, ErrForbidden) {
			t.Errorf("OpenFile(%q) = %v, want ErrForbidden", bad, err)
		}
		if err := store.Delete(bad); !errors.Is(err, ErrForbidden) {
			t.Errorf("Delete(%q) = %v, want ErrForbidden", bad, err)
		}
		if _, err := store.StatEntry(bad); !errors.Is(err, ErrForbidden) {
			t.Errorf("StatEntry(%q) = %v, want ErrForbidden", bad, err)
		}
		if _, err := store.PlanBatchZip([]string{bad}); !errors.Is(err, ErrForbidden) {
			t.Errorf("PlanBatchZip(%q) = %v, want ErrForbidden", bad, err)
		}
		if _, err := store.ValidateBatchPaths([]string{bad}); !errors.Is(err, ErrForbidden) {
			t.Errorf("ValidateBatchPaths(%q) = %v, want ErrForbidden", bad, err)
		}
	}

	// Missing paths across all 7 guarded methods.
	const missing = "does-not-exist/file.txt"
	if _, _, _, err := store.OpenFile(missing); !errors.Is(err, ErrNotFound) {
		t.Errorf("OpenFile(missing) = %v, want ErrNotFound", err)
	}
	if err := store.Delete(missing); !errors.Is(err, ErrNotFound) {
		t.Errorf("Delete(missing) = %v, want ErrNotFound", err)
	}
	statRes, err := store.StatEntry(missing)
	if err != nil {
		t.Errorf("StatEntry(missing) unexpected err = %v", err)
	}
	if statRes.Exists || statRes.Path != missing {
		t.Errorf("StatEntry(missing) = %+v, want {Path:%q Exists:false}", statRes, missing)
	}
	if _, _, err := store.Rename(missing, "newname.txt"); !errors.Is(err, ErrNotFound) {
		t.Errorf("Rename(missing) = %v, want ErrNotFound", err)
	}
	if _, err := store.FolderManifest(missing); !errors.Is(err, ErrNotFound) {
		t.Errorf("FolderManifest(missing) = %v, want ErrNotFound", err)
	}
	if _, err := store.PlanBatchZip([]string{missing}); !errors.Is(err, ErrNotFound) {
		t.Errorf("PlanBatchZip(missing) = %v, want ErrNotFound", err)
	}
	if _, err := store.ValidateBatchPaths([]string{missing}); !errors.Is(err, ErrNotFound) {
		t.Errorf("ValidateBatchPaths(missing) = %v, want ErrNotFound", err)
	}
}

func TestRenameErrorPrecedenceAndBehavior(t *testing.T) {
	store, dir := openTestStore(t)
	writeTestFile(t, dir, "sub/a.txt", []byte("alpha"))
	writeTestFile(t, dir, "sub/b.txt", []byte("beta"))

	// 1. Invalid old path takes precedence over invalid newLeaf.
	if _, _, err := store.Rename("../escape", ".invalid"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("Rename(invalid old, invalid new) = %v, want ErrForbidden", err)
	}

	// 2. Invalid newLeaf takes precedence over missing old path (ErrNotFound).
	invalidLeaves := []string{"", "   ", ".", "..", ".dotfile", "a/b", `a\b`, "a\x00b", strings.Repeat("x", 256)}
	for _, leaf := range invalidLeaves {
		if _, _, err := store.Rename("missing.txt", leaf); !errors.Is(err, ErrInvalidName) {
			t.Errorf("Rename(missing, %q) = %v, want ErrInvalidName", leaf, err)
		}
	}

	// 3. Valid old path and valid newLeaf, but missing old entry -> ErrNotFound.
	if _, _, err := store.Rename("missing.txt", "valid.txt"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Rename(missing, valid) = %v, want ErrNotFound", err)
	}

	// 4. Conflict with existing destination.
	if _, _, err := store.Rename("sub/a.txt", "b.txt"); !errors.Is(err, ErrConflict) {
		t.Fatalf("Rename(conflict) = %v, want ErrConflict", err)
	}

	// 5. Same name is a no-op success.
	gotPath, isDir, err := store.Rename("sub/a.txt", "a.txt")
	if err != nil || gotPath != "sub/a.txt" || isDir {
		t.Fatalf("Rename(same) = (%q, %v, %v), want (sub/a.txt, false, nil)", gotPath, isDir, err)
	}

	// 6. Successful rename within parent directory.
	gotPath, isDir, err = store.Rename("sub/a.txt", "c.txt")
	if err != nil || gotPath != "sub/c.txt" || isDir {
		t.Fatalf("Rename(valid) = (%q, %v, %v), want (sub/c.txt, false, nil)", gotPath, isDir, err)
	}
	if store.Exists("sub/a.txt") || !store.Exists("sub/c.txt") {
		t.Fatalf("expected sub/a.txt moved to sub/c.txt")
	}
}

func TestSaveStreamRelPoliciesAndSaveStream(t *testing.T) {
	store, dir := openTestStore(t)

	// auto_suffix (default) with nested path.
	p1, n1, skipped1, err := store.SaveStreamRel("docs/report.txt", "", strings.NewReader("v1"))
	if err != nil || p1 != "docs/report.txt" || n1 != 2 || skipped1 {
		t.Fatalf("SaveStreamRel #1 = (%q, %d, %v, %v)", p1, n1, skipped1, err)
	}
	p2, n2, skipped2, err := store.SaveStreamRel("docs/report.txt", "auto_suffix", strings.NewReader("v2"))
	if err != nil || p2 != "docs/report (1).txt" || n2 != 2 || skipped2 {
		t.Fatalf("SaveStreamRel #2 = (%q, %d, %v, %v)", p2, n2, skipped2, err)
	}

	// skip policy leaves existing file untouched.
	pSkip, nSkip, skipped, err := store.SaveStreamRel("docs/report.txt", "skip", strings.NewReader("new"))
	if err != nil || pSkip != "docs/report.txt" || nSkip != 0 || !skipped {
		t.Fatalf("SaveStreamRel skip existing = (%q, %d, %v, %v)", pSkip, nSkip, skipped, err)
	}
	got, err := os.ReadFile(filepath.Join(dir, "docs", "report.txt"))
	if err != nil || string(got) != "v1" {
		t.Fatalf("skip modified existing content: got=%q err=%v", got, err)
	}

	// skip policy creates new file when absent.
	pNew, nNew, skippedNew, err := store.SaveStreamRel("docs/fresh.txt", "skip", strings.NewReader("fresh"))
	if err != nil || pNew != "docs/fresh.txt" || nNew != 5 || skippedNew {
		t.Fatalf("SaveStreamRel skip fresh = (%q, %d, %v, %v)", pNew, nNew, skippedNew, err)
	}

	// overwrite policy replaces content.
	pOver, nOver, skippedOver, err := store.SaveStreamRel("docs/report.txt", "overwrite", strings.NewReader("updated"))
	if err != nil || pOver != "docs/report.txt" || nOver != 7 || skippedOver {
		t.Fatalf("SaveStreamRel overwrite = (%q, %d, %v, %v)", pOver, nOver, skippedOver, err)
	}
	got, err = os.ReadFile(filepath.Join(dir, "docs", "report.txt"))
	if err != nil || string(got) != "updated" {
		t.Fatalf("overwrite content mismatch: got=%q err=%v", got, err)
	}

	// overwrite rejects symlinks and directories.
	if err := os.Symlink(filepath.Join(dir, "docs", "report.txt"), filepath.Join(dir, "sym.txt")); err != nil {
		t.Fatalf("Symlink: %v", err)
	}
	if _, _, _, err := store.SaveStreamRel("sym.txt", "overwrite", strings.NewReader("x")); !errors.Is(err, ErrForbidden) {
		t.Fatalf("SaveStreamRel overwrite symlink = %v, want ErrForbidden", err)
	}
	if _, _, _, err := store.SaveStreamRel("docs", "overwrite", strings.NewReader("x")); !errors.Is(err, ErrForbidden) {
		t.Fatalf("SaveStreamRel overwrite dir = %v, want ErrForbidden", err)
	}

	// SaveStream flattens path, strips null bytes, and auto-suffixes collisions.
	s1, sn1, err := store.SaveStream("nested/dir/no\x00te.txt", strings.NewReader("one"))
	if err != nil || s1 != "note.txt" || sn1 != 3 {
		t.Fatalf("SaveStream #1 = (%q, %d, %v)", s1, sn1, err)
	}
	s2, sn2, err := store.SaveStream("other/note.txt", strings.NewReader("two"))
	if err != nil || s2 != "note (1).txt" || sn2 != 3 {
		t.Fatalf("SaveStream #2 = (%q, %d, %v)", s2, sn2, err)
	}
}

func TestStreamErrorCleanupByPolicy(t *testing.T) {
	store, dir := openTestStore(t)
	boom := errors.New("stream interrupted")

	// skip: removes partial file on stream error.
	_, _, _, err := store.SaveStreamRel("skip-err.txt", "skip", &failingReader{data: []byte("part"), err: boom})
	if !errors.Is(err, boom) {
		t.Fatalf("skip stream error = %v, want %v", err, boom)
	}
	if store.Exists("skip-err.txt") {
		t.Fatalf("skip-err.txt should have been removed on stream error")
	}

	// auto_suffix: removes partial file on stream error.
	_, _, _, err = store.SaveStreamRel("nested/auto-err.txt", "auto_suffix", &failingReader{data: []byte("part"), err: boom})
	if !errors.Is(err, boom) {
		t.Fatalf("auto_suffix stream error = %v, want %v", err, boom)
	}
	if store.Exists("nested/auto-err.txt") {
		t.Fatalf("nested/auto-err.txt should have been removed on stream error")
	}

	// SaveStream: removes partial file on stream error.
	_, _, err = store.SaveStream("flat-err.txt", &failingReader{data: []byte("part"), err: boom})
	if !errors.Is(err, boom) {
		t.Fatalf("SaveStream stream error = %v, want %v", err, boom)
	}
	if store.Exists("flat-err.txt") {
		t.Fatalf("flat-err.txt should have been removed on stream error")
	}

	// overwrite: does NOT remove target file on stream error (removeOnErr=false).
	writeTestFile(t, dir, "over-err.txt", []byte("original"))
	_, _, _, err = store.SaveStreamRel("over-err.txt", "overwrite", &failingReader{data: []byte("part"), err: boom})
	if !errors.Is(err, boom) {
		t.Fatalf("overwrite stream error = %v, want %v", err, boom)
	}
	if !store.Exists("over-err.txt") {
		t.Fatalf("over-err.txt should NOT be removed on overwrite stream error")
	}
}

func TestSanitizationAndTruncation(t *testing.T) {
	// Null byte handling difference: SaveStreamRel rejects, SaveStream strips.
	if _, err := sanitizeUploadRelPath("dir/bad\x00name.txt"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("sanitizeUploadRelPath null byte = %v, want ErrForbidden", err)
	}
	if got := sanitizeFilename("dir/bad\x00name.txt"); got != "badname.txt" {
		t.Fatalf("sanitizeFilename null byte = %q, want badname.txt", got)
	}

	// Fallbacks to upload.bin and leading-dot stripping.
	for _, raw := range []string{"", "   ", ".", "..", "..."} {
		gotRel, err := sanitizeUploadRelPath(raw)
		if err != nil || gotRel != "upload.bin" {
			t.Errorf("sanitizeUploadRelPath(%q) = (%q, %v), want (upload.bin, nil)", raw, gotRel, err)
		}
		if gotFlat := sanitizeFilename(raw); gotFlat != "upload.bin" {
			t.Errorf("sanitizeFilename(%q) = %q, want upload.bin", raw, gotFlat)
		}
	}
	if gotRel, err := sanitizeUploadRelPath(".hidden"); err != nil || gotRel != "hidden" {
		t.Errorf("sanitizeUploadRelPath(.hidden) = (%q, %v), want (hidden, nil)", gotRel, err)
	}
	if gotFlat := sanitizeFilename(".hidden"); gotFlat != "hidden" {
		t.Errorf("sanitizeFilename(.hidden) = %q, want hidden", gotFlat)
	}

	// 200-rune truncation preserving extension <= 16 runes.
	longStem := strings.Repeat("a", 220)
	longWithExt := longStem + ".tar.gz"
	gotFlat := sanitizeFilename(longWithExt)
	if len([]rune(gotFlat)) != 200 || !strings.HasSuffix(gotFlat, ".gz") {
		t.Fatalf("sanitizeFilename long ext: len=%d suffix=%q", len([]rune(gotFlat)), gotFlat[len(gotFlat)-10:])
	}

	// Extension > 16 runes is dropped during truncation.
	longExt := "." + strings.Repeat("z", 20)
	gotDrop := truncateSegment(strings.Repeat("b", 210)+longExt, true)
	if len([]rune(gotDrop)) != 200 || strings.HasSuffix(gotDrop, longExt) {
		t.Fatalf("truncateSegment long ext not dropped: len=%d", len([]rune(gotDrop)))
	}

	// Non-leaf directory segment truncates to 200 runes without preserving extension,
	// while leaf segment preserves extension.
	longDir := strings.Repeat("d", 205) + ".dir"
	longLeaf := strings.Repeat("f", 205) + ".txt"
	gotRel, err := sanitizeUploadRelPath(longDir + "/" + longLeaf)
	if err != nil {
		t.Fatalf("sanitizeUploadRelPath long nested: %v", err)
	}
	parts := strings.Split(gotRel, "/")
	if len(parts) != 2 {
		t.Fatalf("expected 2 segments, got %d", len(parts))
	}
	if len([]rune(parts[0])) != 200 || strings.HasSuffix(parts[0], ".dir") {
		t.Fatalf("dir segment should truncate without preserving ext: len=%d", len([]rune(parts[0])))
	}
	if len([]rune(parts[1])) != 200 || !strings.HasSuffix(parts[1], ".txt") {
		t.Fatalf("leaf segment should truncate preserving .txt: len=%d", len([]rune(parts[1])))
	}

	// Multi-byte UTF-8 rune truncation stays valid UTF-8 and 200 runes.
	unicodeName := strings.Repeat("क", 210) + ".txt"
	gotUni := sanitizeFilename(unicodeName)
	if len([]rune(gotUni)) != 200 || !strings.HasSuffix(gotUni, ".txt") {
		t.Fatalf("unicode sanitizeFilename: runeLen=%d got=%q", len([]rune(gotUni)), gotUni)
	}
}

func TestWalkRegularFilesSkipsHiddenAndSymlinks(t *testing.T) {
	store, dir := openTestStore(t)

	writeTestFile(t, dir, "album/a.txt", []byte("1234"))
	writeTestFile(t, dir, "album/sub/b.txt", []byte("567890"))
	writeTestFile(t, dir, "album/.hidden.txt", []byte("secret"))
	writeTestFile(t, dir, "album/.hiddendir/nested.txt", []byte("secret2"))
	writeTestFile(t, dir, "outside-in-vault.txt", []byte("ignored-via-symlink"))

	if err := os.Symlink(filepath.Join(dir, "outside-in-vault.txt"), filepath.Join(dir, "album", "link.txt")); err != nil {
		t.Fatalf("Symlink file: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "targetdir"), 0o755); err != nil {
		t.Fatalf("MkdirAll targetdir: %v", err)
	}
	writeTestFile(t, dir, "targetdir/c.txt", []byte("should-not-walk"))
	if err := os.Symlink(filepath.Join(dir, "targetdir"), filepath.Join(dir, "album", "dirlink")); err != nil {
		t.Fatalf("Symlink dir: %v", err)
	}

	// Verify dirStats via List.
	entries, err := store.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	var foundAlbum *Entry
	for i := range entries {
		if entries[i].Name == "album" {
			foundAlbum = &entries[i]
			break
		}
	}
	if foundAlbum == nil {
		t.Fatalf("album entry not found in List")
	}
	if !foundAlbum.IsDirectory || foundAlbum.FileCount != 2 || foundAlbum.Size != 10 {
		t.Fatalf("album dirStats mismatch: %+v, want FileCount=2 Size=10", *foundAlbum)
	}

	// Verify FolderManifest matches dirStats exactly.
	manifest, err := store.FolderManifest("album")
	if err != nil {
		t.Fatalf("FolderManifest: %v", err)
	}
	if manifest.FolderName != "album" || manifest.TotalBytes != 10 || len(manifest.Files) != 2 {
		t.Fatalf("FolderManifest mismatch: %+v", manifest)
	}
	if manifest.Files[0].RelativePath != "a.txt" || manifest.Files[1].RelativePath != "sub/b.txt" {
		t.Fatalf("FolderManifest files = %+v, want [a.txt, sub/b.txt]", manifest.Files)
	}

	// Verify OpenFile works on regular file and returns ErrIsDir on directory.
	f, info, base, err := store.OpenFile("album/a.txt")
	if err != nil {
		t.Fatalf("OpenFile regular: %v", err)
	}
	data, readErr := io.ReadAll(f)
	_ = f.Close()
	if readErr != nil || !bytes.Equal(data, []byte("1234")) || info.Size() != 4 || base != "a.txt" {
		t.Fatalf("OpenFile mismatch: data=%q size=%d base=%q err=%v", data, info.Size(), base, readErr)
	}
	if _, _, _, err := store.OpenFile("album"); !errors.Is(err, ErrIsDir) {
		t.Fatalf("OpenFile dir = %v, want ErrIsDir", err)
	}
}
