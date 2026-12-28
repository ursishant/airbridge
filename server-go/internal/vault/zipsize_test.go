package vault

import (
	"archive/zip"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestPlanFolderZipMatchesActualByteLength(t *testing.T) {
	dir := t.TempDir()
	store, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer store.Close()

	// Empty vault root ZIP size must match too.
	emptyPlan, err := store.PlanFolderZip("")
	if err != nil {
		t.Fatalf("PlanFolderZip empty: %v", err)
	}
	var emptyBuf bytes.Buffer
	if err := store.StreamPlannedZip(&emptyBuf, emptyPlan); err != nil {
		t.Fatalf("StreamPlannedZip empty: %v", err)
	}
	if int64(emptyBuf.Len()) != emptyPlan.TotalSize {
		t.Fatalf("empty zip size mismatch: predicted=%d actual=%d", emptyPlan.TotalSize, emptyBuf.Len())
	}

	files := map[string][]byte{
		"alpha.txt":              []byte("hello airbridge"),
		"empty.bin":              {},
		"nested/sub/report.json": []byte(`{"ok":true}`),
		"nested/unicode-naam-फाइल-123.txt": []byte("utf8 entry name test payload"),
	}
	for rel, data := range files {
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		if err := os.WriteFile(full, data, 0o644); err != nil {
			t.Fatalf("WriteFile %s: %v", rel, err)
		}
	}

	plan, err := store.PlanFolderZip("")
	if err != nil {
		t.Fatalf("PlanFolderZip: %v", err)
	}
	var buf bytes.Buffer
	if err := store.StreamPlannedZip(&buf, plan); err != nil {
		t.Fatalf("StreamPlannedZip: %v", err)
	}
	if int64(buf.Len()) != plan.TotalSize {
		t.Fatalf("zip size mismatch: predicted=%d actual=%d", plan.TotalSize, buf.Len())
	}

	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}
	if len(zr.File) != len(files) {
		t.Fatalf("zip entry count mismatch: got=%d want=%d", len(zr.File), len(files))
	}
	for _, zf := range zr.File {
		rc, err := zf.Open()
		if err != nil {
			t.Fatalf("open %s: %v", zf.Name, err)
		}
		got, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("read %s: %v", zf.Name, err)
		}
		want := files[zf.Name]
		if !bytes.Equal(got, want) {
			t.Fatalf("content mismatch for %s: got=%q want=%q", zf.Name, got, want)
		}
	}

	// Verify subfolder + batch plan sizing as well.
	subPlan, err := store.PlanFolderZip("nested")
	if err != nil {
		t.Fatalf("PlanFolderZip nested: %v", err)
	}
	var subBuf bytes.Buffer
	if err := store.StreamPlannedZip(&subBuf, subPlan); err != nil {
		t.Fatalf("StreamPlannedZip nested: %v", err)
	}
	if int64(subBuf.Len()) != subPlan.TotalSize {
		t.Fatalf("nested zip size mismatch: predicted=%d actual=%d", subPlan.TotalSize, subBuf.Len())
	}

	batchPlan, err := store.PlanBatchZip([]string{"alpha.txt", "nested/sub/report.json"})
	if err != nil {
		t.Fatalf("PlanBatchZip: %v", err)
	}
	var batchBuf bytes.Buffer
	if err := store.StreamPlannedZip(&batchBuf, batchPlan); err != nil {
		t.Fatalf("StreamPlannedZip batch: %v", err)
	}
	if int64(batchBuf.Len()) != batchPlan.TotalSize {
		t.Fatalf("batch zip size mismatch: predicted=%d actual=%d", batchPlan.TotalSize, batchBuf.Len())
	}
}

func TestCalcStoreZipSizeZip64Math(t *testing.T) {
	now := time.Now().UTC()
	entries := []StoreZipEntry{
		{ArchiveName: "big.bin", Size: 5 << 30, ModTime: now},
		{ArchiveName: "after.txt", Size: 100, ModTime: now},
	}
	got := calcStoreZipSize(entries)
	// First entry: 30 + 7 + 9 + 5GiB + 24 (zip64 dd)
	// Second entry: 30 + 9 + 9 + 100 + 16
	// CD entry 1: 46 + 7 + 9 + (4 + 16) (size >= uint32max)
	// CD entry 2: 46 + 9 + 9 + (4 + 8) (offset >= uint32max)
	// EOCD64 + Loc + EOCD: 56 + 20 + 22
	want := int64(30+7+9+(5<<30)+24) +
		int64(30+9+9+100+16) +
		int64(46+7+9+20) +
		int64(46+9+9+12) +
		int64(56+20+22)
	if got != want {
		t.Fatalf("zip64 size mismatch: got=%d want=%d", got, want)
	}
}

func TestPlanFolderZipFilteredGuardsAndFiltering(t *testing.T) {
	store, dir := openTestStore(t)

	writeVaultFile(t, dir, "docs/a/file.txt", []byte("from-a"))
	writeVaultFile(t, dir, "docs/a-b/file.txt", []byte("from-a-b"))
	writeVaultFile(t, dir, "docs/secret.txt", []byte("restricted"))
	writeVaultFile(t, dir, "docs/.hidden", []byte("hidden"))
	writeVaultFile(t, dir, "docs/.hidden-dir/file.txt", []byte("hidden-dir"))

	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "outside.txt")
	if err := os.WriteFile(outsideFile, []byte("outside"), 0o600); err != nil {
		t.Fatalf("WriteFile outside: %v", err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(dir, "docs", "link.txt")); err != nil {
		t.Fatalf("Symlink file: %v", err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(dir, "linkdir")); err != nil {
		t.Fatalf("Symlink dir: %v", err)
	}

	// Missing directory returns ErrNotFound.
	if _, err := store.PlanFolderZipFiltered("does-not-exist", nil); !errors.Is(err, ErrNotFound) {
		t.Fatalf("PlanFolderZipFiltered(missing) = %v, want ErrNotFound", err)
	}

	// Regular file, symlinks, hidden paths, and traversal return ErrForbidden.
	for _, bad := range []string{
		"docs/secret.txt",
		"linkdir",
		"docs/link.txt",
		"../outside",
		"docs/.hidden-dir",
		"docs\\a",
		"bad\x00dir",
	} {
		if _, err := store.PlanFolderZipFiltered(bad, nil); !errors.Is(err, ErrForbidden) {
			t.Errorf("PlanFolderZipFiltered(%q) = %v, want ErrForbidden", bad, err)
		}
	}

	// Permit filtering excludes restricted files and sorts deterministically by ArchiveName.
	permit := func(rel string) bool {
		return !strings.HasSuffix(rel, "secret.txt")
	}
	plan, err := store.PlanFolderZipFiltered("docs", permit)
	if err != nil {
		t.Fatalf("PlanFolderZipFiltered(docs): %v", err)
	}
	wantNames := []string{"a-b/file.txt", "a/file.txt"}
	if len(plan.Entries) != len(wantNames) {
		t.Fatalf("entries = %+v, want %v", plan.Entries, wantNames)
	}
	for i, want := range wantNames {
		if plan.Entries[i].ArchiveName != want {
			t.Errorf("entry[%d].ArchiveName = %q, want %q", i, plan.Entries[i].ArchiveName, want)
		}
		if plan.Entries[i].VaultRel != "docs/"+want {
			t.Errorf("entry[%d].VaultRel = %q, want %q", i, plan.Entries[i].VaultRel, "docs/"+want)
		}
	}

	var buf bytes.Buffer
	if err := store.StreamPlannedZip(&buf, plan); err != nil {
		t.Fatalf("StreamPlannedZip: %v", err)
	}
	if int64(buf.Len()) != plan.TotalSize {
		t.Fatalf("size mismatch: predicted=%d actual=%d", plan.TotalSize, buf.Len())
	}
}

func TestPlanBatchZipRawMatchesTwoPassAndGuards(t *testing.T) {
	store, dir := openTestStore(t)

	writeVaultFile(t, dir, "visible.txt", []byte("12345"))
	writeVaultFile(t, dir, "album/a/one.txt", []byte("one"))
	writeVaultFile(t, dir, "album/a-b/two.txt", []byte("two-2"))
	writeVaultFile(t, dir, "album/secret.txt", []byte("secret"))
	writeVaultFile(t, dir, "album/.DS_Store", []byte("hidden"))
	writeVaultFile(t, dir, "album/.git/config", []byte("hidden"))

	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "outside.txt")
	if err := os.WriteFile(outsideFile, []byte("outside"), 0o600); err != nil {
		t.Fatalf("WriteFile outside: %v", err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(dir, "link.txt")); err != nil {
		t.Fatalf("Symlink file: %v", err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(dir, "linkdir")); err != nil {
		t.Fatalf("Symlink dir: %v", err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(dir, "album", "nested-link.txt")); err != nil {
		t.Fatalf("Symlink nested file: %v", err)
	}

	// Rejects forbidden paths and symlinks.
	for _, bad := range []string{
		"",
		"../outside.txt",
		"album/../../outside.txt",
		"album\\a\\one.txt",
		"bad\x00name.txt",
		".hidden",
		"album/.DS_Store",
		"link.txt",
		"linkdir",
		"album/nested-link.txt",
	} {
		if _, err := store.PlanBatchZipRaw([]string{bad}); !errors.Is(err, ErrForbidden) {
			t.Errorf("PlanBatchZipRaw([%q]) = %v, want ErrForbidden", bad, err)
		}
	}

	// Rejects missing paths.
	if _, err := store.PlanBatchZipRaw([]string{"missing.txt"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("PlanBatchZipRaw(missing) = %v, want ErrNotFound", err)
	}

	// Verify exact parity with legacy two-pass ValidateBatchPathsFiltered + PlanBatchZip
	// across overlapping directory/file inputs and permit filtering.
	permit := func(rel string) bool {
		return !strings.HasSuffix(rel, "secret.txt")
	}
	cases := [][]string{
		{"album", "album/a/one.txt", "visible.txt"},
		{"album/a/one.txt", "album", "visible.txt", "album"},
		{"  visible.txt  ", "album"},
	}
	for _, rawPaths := range cases {
		validated, err := store.ValidateBatchPathsFiltered(rawPaths, permit)
		if err != nil {
			t.Fatalf("ValidateBatchPathsFiltered(%v): %v", rawPaths, err)
		}
		legacyPlan, err := store.PlanBatchZip(validated)
		if err != nil {
			t.Fatalf("PlanBatchZip(%v): %v", validated, err)
		}
		singlePlan, err := store.PlanBatchZipRawFiltered(rawPaths, permit)
		if err != nil {
			t.Fatalf("PlanBatchZipRawFiltered(%v): %v", rawPaths, err)
		}
		if !reflect.DeepEqual(singlePlan, legacyPlan) {
			t.Fatalf("plan mismatch for %v:\ngot:  %+v\nwant: %+v", rawPaths, singlePlan, legacyPlan)
		}

		var legacyBuf, singleBuf bytes.Buffer
		if err := store.StreamPlannedZip(&legacyBuf, legacyPlan); err != nil {
			t.Fatalf("StreamPlannedZip legacy: %v", err)
		}
		if err := store.StreamPlannedZip(&singleBuf, singlePlan); err != nil {
			t.Fatalf("StreamPlannedZip single: %v", err)
		}
		if !bytes.Equal(singleBuf.Bytes(), legacyBuf.Bytes()) {
			t.Fatalf("zip bytes differ for %v: single=%d legacy=%d", rawPaths, singleBuf.Len(), legacyBuf.Len())
		}
		if int64(singleBuf.Len()) != singlePlan.TotalSize {
			t.Fatalf("size mismatch for %v: predicted=%d actual=%d", rawPaths, singlePlan.TotalSize, singleBuf.Len())
		}
	}
}

func setup2000FileVault(b *testing.B) *Store {
	b.Helper()
	dir := b.TempDir()
	payload := []byte("airbridge benchmark payload")
	for d := range 20 {
		sub := filepath.Join(dir, "bundle", fmt.Sprintf("dir-%02d", d))
		if err := os.MkdirAll(sub, 0o755); err != nil {
			b.Fatalf("MkdirAll: %v", err)
		}
		for f := range 100 {
			p := filepath.Join(sub, fmt.Sprintf("file-%03d.txt", f))
			if err := os.WriteFile(p, payload, 0o644); err != nil {
				b.Fatalf("WriteFile: %v", err)
			}
		}
	}
	store, err := Open(dir)
	if err != nil {
		b.Fatalf("Open: %v", err)
	}
	b.Cleanup(func() { _ = store.Close() })
	return store
}

func BenchmarkPlanFolderZip2000Files(b *testing.B) {
	store := setup2000FileVault(b)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		plan, err := store.PlanFolderZip("bundle")
		if err != nil {
			b.Fatal(err)
		}
		if len(plan.Entries) != 2000 {
			b.Fatalf("got %d entries, want 2000", len(plan.Entries))
		}
	}
}

func BenchmarkPlanBatchZipRaw2000Files(b *testing.B) {
	store := setup2000FileVault(b)
	paths := []string{"bundle"}
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		plan, err := store.PlanBatchZipRaw(paths)
		if err != nil {
			b.Fatal(err)
		}
		if len(plan.Entries) != 2000 {
			b.Fatalf("got %d entries, want 2000", len(plan.Entries))
		}
	}
}

func BenchmarkPlanBatchZipLegacyTwoPass2000Files(b *testing.B) {
	store := setup2000FileVault(b)
	paths := []string{"bundle"}
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		validated, err := store.ValidateBatchPaths(paths)
		if err != nil {
			b.Fatal(err)
		}
		plan, err := store.PlanBatchZip(validated)
		if err != nil {
			b.Fatal(err)
		}
		if len(plan.Entries) != 2000 {
			b.Fatalf("got %d entries, want 2000", len(plan.Entries))
		}
	}
}
