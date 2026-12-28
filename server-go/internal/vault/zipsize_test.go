package vault

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io"
	"os"
	"path/filepath"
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

func TestSinglePassPlanAndDirectStreamParity(t *testing.T) {
	dir := t.TempDir()
	store, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer store.Close()

	files := map[string][]byte{
		"alpha.txt":          []byte("hello airbridge"),
		"docs/one.txt":       []byte("first doc"),
		"docs/sub/two.txt":   []byte("second doc"),
		"docs/.hidden":       []byte("skip me"),
		"docs/restricted.md": []byte("secret"),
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

	permit := func(rel string) bool {
		return !strings.HasSuffix(rel, "restricted.md")
	}

	// Folder single-pass plan vs direct stream.
	folderPlan, err := store.PlanFolderZipFiltered("docs", permit)
	if err != nil {
		t.Fatalf("PlanFolderZipFiltered: %v", err)
	}
	var folderStreamBuf bytes.Buffer
	if err := store.StreamFolderZipFiltered(&folderStreamBuf, "docs", permit); err != nil {
		t.Fatalf("StreamFolderZipFiltered: %v", err)
	}
	if int64(folderStreamBuf.Len()) != folderPlan.TotalSize {
		t.Fatalf("folder stream len=%d want plan.TotalSize=%d", folderStreamBuf.Len(), folderPlan.TotalSize)
	}
	fzr, err := zip.NewReader(bytes.NewReader(folderStreamBuf.Bytes()), int64(folderStreamBuf.Len()))
	if err != nil {
		t.Fatalf("folder zip.NewReader: %v", err)
	}
	if len(fzr.File) != 2 {
		t.Fatalf("expected 2 permitted entries in docs zip, got %d", len(fzr.File))
	}

	// Batch single-pass plan vs direct stream with directory expansion and deduplication.
	rawPaths := []string{"docs", "docs/one.txt", "alpha.txt"}
	batchPlan, err := store.PlanBatchZipFiltered(rawPaths, permit)
	if err != nil {
		t.Fatalf("PlanBatchZipFiltered: %v", err)
	}
	var batchStreamBuf bytes.Buffer
	if err := store.StreamBatchZipFiltered(&batchStreamBuf, rawPaths, permit); err != nil {
		t.Fatalf("StreamBatchZipFiltered: %v", err)
	}
	if int64(batchStreamBuf.Len()) != batchPlan.TotalSize {
		t.Fatalf("batch stream len=%d want plan.TotalSize=%d", batchStreamBuf.Len(), batchPlan.TotalSize)
	}
	bzr, err := zip.NewReader(bytes.NewReader(batchStreamBuf.Bytes()), int64(batchStreamBuf.Len()))
	if err != nil {
		t.Fatalf("batch zip.NewReader: %v", err)
	}
	if len(bzr.File) != 3 {
		t.Fatalf("expected 3 deduplicated permitted batch entries, got %d", len(bzr.File))
	}
}

type ttfbWriter struct {
	start     time.Time
	firstByte time.Duration
	wrote     bool
	n         int64
}

func (w *ttfbWriter) Write(p []byte) (int, error) {
	if !w.wrote && len(p) > 0 {
		w.firstByte = time.Since(w.start)
		w.wrote = true
	}
	w.n += int64(len(p))
	return len(p), nil
}

func populateManyFiles(tb testing.TB, dir, sub string, count int) {
	tb.Helper()
	payload := []byte("0123456789abcdef0123456789abcdef")
	for i := 0; i < count; i++ {
		bucket := fmt.Sprintf("b%02d", i%20)
		full := filepath.Join(dir, sub, bucket, fmt.Sprintf("f%04d.txt", i))
		if i < 20 {
			if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
				tb.Fatalf("MkdirAll: %v", err)
			}
		}
		if err := os.WriteFile(full, payload, 0o644); err != nil {
			tb.Fatalf("WriteFile: %v", err)
		}
	}
}

func BenchmarkStreamFolderZipTTFB2000Files(b *testing.B) {
	dir := b.TempDir()
	populateManyFiles(b, dir, "big2000", 2000)
	store, err := Open(dir)
	if err != nil {
		b.Fatalf("Open: %v", err)
	}
	defer store.Close()

	var totalTTFB time.Duration
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		w := &ttfbWriter{start: time.Now()}
		if err := store.StreamFolderZipFiltered(w, "big2000", nil); err != nil {
			b.Fatalf("StreamFolderZipFiltered: %v", err)
		}
		if !w.wrote {
			b.Fatal("no bytes written")
		}
		totalTTFB += w.firstByte
	}
	b.ReportMetric(float64(totalTTFB.Microseconds())/float64(b.N)/1000.0, "ttfb_ms/op")
}

func BenchmarkStreamBatchZipTTFB2000Files(b *testing.B) {
	dir := b.TempDir()
	populateManyFiles(b, dir, "big2000", 2000)
	store, err := Open(dir)
	if err != nil {
		b.Fatalf("Open: %v", err)
	}
	defer store.Close()

	var totalTTFB time.Duration
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		w := &ttfbWriter{start: time.Now()}
		if err := store.StreamBatchZipFiltered(w, []string{"big2000"}, nil); err != nil {
			b.Fatalf("StreamBatchZipFiltered: %v", err)
		}
		if !w.wrote {
			b.Fatal("no bytes written")
		}
		totalTTFB += w.firstByte
	}
	b.ReportMetric(float64(totalTTFB.Microseconds())/float64(b.N)/1000.0, "ttfb_ms/op")
}
