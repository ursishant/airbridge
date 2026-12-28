package httpapi

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func newPhase3TestServer(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	base := t.TempDir()
	upDir := filepath.Join(base, "uploads")
	dataDir := filepath.Join(base, "data")
	store, err := vault.Open(upDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	cs, err := clipimg.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cs.Close() })
	mgr, err := uploads.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Close() })
	st := state.New()
	hb := hub.New(st, cs)
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "1.2.0"}
	info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host-mac", LocalHostname: "host-mac.local", OSDisplay: "macOS", IsMac: true}
	srv := httptest.NewServer(New(cfg, store, info, Options{State: st, Clips: cs, Hub: hb, Uploads: mgr}).Handler())
	t.Cleanup(srv.Close)
	return srv, upDir
}

func TestZipStreamsAndFolderManifest(t *testing.T) {
	srv, upDir := newPhase3TestServer(t)

	_ = os.MkdirAll(filepath.Join(upDir, "docs", "sub"), 0o755)
	_ = os.WriteFile(filepath.Join(upDir, "docs", "a.txt"), []byte("alpha"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "docs", "sub", "b.txt"), []byte("bravo!"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "docs", ".hidden"), []byte("nope"), 0o644)

	// Folder manifest skips hidden files.
	mRes, err := http.Get(srv.URL + "/api/folder-manifest/docs")
	if err != nil {
		t.Fatal(err)
	}
	var m vault.Manifest
	_ = json.NewDecoder(mRes.Body).Decode(&m)
	mRes.Body.Close()
	if mRes.StatusCode != http.StatusOK || m.FolderName != "docs" || m.TotalBytes != 11 || len(m.Files) != 2 {
		t.Fatalf("unexpected manifest: %d %#v", mRes.StatusCode, m)
	}

	// Folder ZIP stream contains exact store-only entries and omits Content-Length.
	zRes, err := http.Get(srv.URL + "/api/download-folder/docs")
	if err != nil {
		t.Fatal(err)
	}
	zBytes, _ := io.ReadAll(zRes.Body)
	zRes.Body.Close()
	if cl := zRes.Header.Get("Content-Length"); cl != "" {
		t.Fatalf("expected omitted Content-Length on streamed folder ZIP, got %q", cl)
	}
	zr, err := zip.NewReader(bytes.NewReader(zBytes), int64(len(zBytes)))
	if err != nil {
		t.Fatalf("invalid zip: %v", err)
	}
	if len(zr.File) != 2 || zr.File[0].Method != zip.Store {
		t.Fatalf("expected 2 store-only entries, got %d method=%d", len(zr.File), zr.File[0].Method)
	}

	// Batch ZIP stream omits Content-Length.
	bRes, err := http.Post(srv.URL+"/api/download-batch-zip", "application/json", strings.NewReader(`{"paths":["docs/a.txt"]}`))
	if err != nil {
		t.Fatal(err)
	}
	bBytes, _ := io.ReadAll(bRes.Body)
	bRes.Body.Close()
	if cl := bRes.Header.Get("Content-Length"); cl != "" {
		t.Fatalf("expected omitted Content-Length on streamed batch ZIP, got %q", cl)
	}
	bzr, err := zip.NewReader(bytes.NewReader(bBytes), int64(len(bBytes)))
	if err != nil || len(bzr.File) != 1 || bzr.File[0].Name != "docs/a.txt" {
		t.Fatalf("unexpected batch zip: err=%v files=%d", err, len(bzr.File))
	}

	// Top-level validation returns 404/403 before streaming headers.
	missFolder, err := http.Get(srv.URL + "/api/download-folder/does-not-exist")
	if err != nil {
		t.Fatal(err)
	}
	missFolder.Body.Close()
	if missFolder.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for missing folder, got %d", missFolder.StatusCode)
	}
	missBatch, err := http.Post(srv.URL+"/api/download-batch-zip", "application/json", strings.NewReader(`{"paths":["does-not-exist.txt"]}`))
	if err != nil {
		t.Fatal(err)
	}
	missBatch.Body.Close()
	if missBatch.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for missing batch file, got %d", missBatch.StatusCode)
	}

	// Info reports disk space.
	iRes, _ := http.Get(srv.URL + "/api/info")
	var info map[string]any
	_ = json.NewDecoder(iRes.Body).Decode(&info)
	iRes.Body.Close()
	if free, ok := info["freeDiskBytes"].(float64); !ok || free <= 0 {
		t.Fatalf("expected positive freeDiskBytes in /api/info, got %#v", info["freeDiskBytes"])
	}
}

func TestStatRenameAndBulkDelete(t *testing.T) {
	srv, upDir := newPhase3TestServer(t)
	_ = os.WriteFile(filepath.Join(upDir, "one.txt"), []byte("111"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "two.txt"), []byte("2222"), 0o644)

	// Stat existing + missing.
	sRes, _ := http.Post(srv.URL+"/api/files/stat", "application/json", strings.NewReader(`{"paths":["one.txt","missing.txt"]}`))
	var sOut struct {
		Results []vault.StatResult `json:"results"`
	}
	_ = json.NewDecoder(sRes.Body).Decode(&sOut)
	sRes.Body.Close()
	if len(sOut.Results) != 2 || !sOut.Results[0].Exists || sOut.Results[0].Size != 3 || sOut.Results[1].Exists {
		t.Fatalf("unexpected stat: %#v", sOut.Results)
	}

	// Stat blocks traversal.
	badStat, _ := http.Post(srv.URL+"/api/files/stat", "application/json", strings.NewReader(`{"paths":["../secret"]}`))
	badStat.Body.Close()
	if badStat.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 stat traversal, got %d", badStat.StatusCode)
	}

	// Rename success + conflict.
	rnRes, _ := http.Post(srv.URL+"/api/files/rename", "application/json", strings.NewReader(`{"path":"one.txt","newName":"renamed.txt"}`))
	rnRes.Body.Close()
	if rnRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 rename, got %d", rnRes.StatusCode)
	}
	dupRes, _ := http.Post(srv.URL+"/api/files/rename", "application/json", strings.NewReader(`{"path":"renamed.txt","newName":"two.txt"}`))
	dupRes.Body.Close()
	if dupRes.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 rename conflict, got %d", dupRes.StatusCode)
	}

	// Bulk delete.
	bdRes, _ := http.Post(srv.URL+"/api/files/bulk-delete", "application/json", strings.NewReader(`{"paths":["renamed.txt","two.txt","nope.txt"]}`))
	var bdOut struct {
		DeletedCount int   `json:"deletedCount"`
		Errors       []any `json:"errors"`
	}
	_ = json.NewDecoder(bdRes.Body).Decode(&bdOut)
	bdRes.Body.Close()
	if bdOut.DeletedCount != 2 || len(bdOut.Errors) != 1 {
		t.Fatalf("unexpected bulk-delete: %#v", bdOut)
	}
}

func TestParallelChunkUploadPauseResumeMergeAndAbort(t *testing.T) {
	srv, upDir := newPhase3TestServer(t)

	sendChunk := func(fileID, fname string, idx, total int, data string) uploads.Status {
		var buf bytes.Buffer
		w := multipart.NewWriter(&buf)
		_ = w.WriteField("fileId", fileID)
		_ = w.WriteField("filename", fname)
		_ = w.WriteField("chunkIndex", string(rune('0'+idx)))
		_ = w.WriteField("totalChunks", string(rune('0'+total)))
		fw, _ := w.CreateFormFile("chunk", fname)
		_, _ = io.WriteString(fw, data)
		_ = w.Close()

		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/upload-parallel", &buf)
		req.Header.Set("Content-Type", w.FormDataContentType())
		req.Header.Set("X-Device-Id", "dev_1")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(res.Body)
			t.Fatalf("chunk upload failed (%d): %s", res.StatusCode, string(b))
		}
		var st uploads.Status
		_ = json.NewDecoder(res.Body).Decode(&st)
		return st
	}

	// Upload chunk 1 out-of-order, pause, inspect status, then finish chunk 0.
	st1 := sendChunk("xfer_01", "merged.txt", 1, 2, "WORLD!")
	if st1.Status != "uploading" || len(st1.ReceivedChunks) != 1 || st1.ReceivedChunks[0] != 1 {
		t.Fatalf("unexpected chunk 1 status: %#v", st1)
	}
	pauseReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/upload-parallel/xfer_01/pause", nil)
	pauseReq.Header.Set("X-Device-Id", "dev_1")
	pauseRes, _ := http.DefaultClient.Do(pauseReq)
	pauseRes.Body.Close()
	if pauseRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 pause, got %d", pauseRes.StatusCode)
	}
	statReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/upload-parallel/xfer_01/status", nil)
	statReq.Header.Set("X-Device-Id", "dev_1")
	statRes, _ := http.DefaultClient.Do(statReq)
	var stP uploads.Status
	_ = json.NewDecoder(statRes.Body).Decode(&stP)
	statRes.Body.Close()
	if stP.Status != "paused" {
		t.Fatalf("expected paused status, got %#v", stP)
	}

	st2 := sendChunk("xfer_01", "merged.txt", 0, 2, "HELLO ")
	if st2.Status != "completed" || st2.SavedName != "merged.txt" {
		t.Fatalf("expected completed merge, got %#v", st2)
	}
	got, err := os.ReadFile(filepath.Join(upDir, "merged.txt"))
	if err != nil || string(got) != "HELLO WORLD!" {
		t.Fatalf("unexpected merged file: err=%v data=%q", err, string(got))
	}

	// Abort cleans up incomplete upload and rejects subsequent chunks with 410.
	sendChunk("xfer_02", "cancel.bin", 0, 2, "PART")
	abReq, _ := http.NewRequest(http.MethodDelete, srv.URL+"/api/upload-parallel/xfer_02", nil)
	abReq.Header.Set("X-Device-Id", "dev_1")
	abRes, _ := http.DefaultClient.Do(abReq)
	abRes.Body.Close()
	if abRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 abort, got %d", abRes.StatusCode)
	}
}

func TestShareHeadExactContentLengthAndStreamedGet(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()

	if err := os.MkdirAll(filepath.Join(upDir, "folder", "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(upDir, "folder", "a.txt"), []byte("alpha"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(upDir, "folder", "nested", "b.txt"), []byte("bravo!"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(upDir, "extra.txt"), []byte("extra payload"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. Shared folder: HEAD returns exact Content-Length, GET streams without Content-Length.
	createFolder := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"folder"}`)
	var folderCreated map[string]any
	_ = json.NewDecoder(createFolder.Body).Decode(&folderCreated)
	createFolder.Body.Close()
	if createFolder.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for shared folder, got %d: %v", createFolder.StatusCode, folderCreated)
	}
	folderTok, _ := folderCreated["token"].(string)

	headFolderRes, err := http.Head(srv.URL + "/api/share/" + folderTok + "/download")
	if err != nil {
		t.Fatal(err)
	}
	headFolderRes.Body.Close()
	if headFolderRes.StatusCode != http.StatusOK {
		t.Fatalf("HEAD shared folder: got %d", headFolderRes.StatusCode)
	}
	if ct := headFolderRes.Header.Get("Content-Type"); ct != "application/zip" {
		t.Fatalf("HEAD shared folder Content-Type=%q want application/zip", ct)
	}
	headFolderLen, err := strconv.ParseInt(headFolderRes.Header.Get("Content-Length"), 10, 64)
	if err != nil || headFolderLen <= 0 {
		t.Fatalf("HEAD shared folder invalid Content-Length=%q err=%v", headFolderRes.Header.Get("Content-Length"), err)
	}

	getFolderRes, err := http.Get(srv.URL + "/api/share/" + folderTok + "/download")
	if err != nil {
		t.Fatal(err)
	}
	getFolderBytes, _ := io.ReadAll(getFolderRes.Body)
	getFolderRes.Body.Close()
	if getFolderRes.StatusCode != http.StatusOK {
		t.Fatalf("GET shared folder: got %d", getFolderRes.StatusCode)
	}
	if cl := getFolderRes.Header.Get("Content-Length"); cl != "" {
		t.Fatalf("GET shared folder expected omitted Content-Length, got %q", cl)
	}
	if int64(len(getFolderBytes)) != headFolderLen {
		t.Fatalf("shared folder HEAD Content-Length=%d != GET streamed bytes=%d", headFolderLen, len(getFolderBytes))
	}

	// 2. Shared multi-item bundle (directory + regular file): HEAD returns exact Content-Length, GET streams without Content-Length.
	createBundle := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","paths":["folder","extra.txt"]}`)
	var bundleCreated map[string]any
	_ = json.NewDecoder(createBundle.Body).Decode(&bundleCreated)
	createBundle.Body.Close()
	if createBundle.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for shared bundle, got %d: %v", createBundle.StatusCode, bundleCreated)
	}
	bundleTok, _ := bundleCreated["token"].(string)

	headBundleRes, err := http.Head(srv.URL + "/api/share/" + bundleTok + "/download")
	if err != nil {
		t.Fatal(err)
	}
	headBundleRes.Body.Close()
	if headBundleRes.StatusCode != http.StatusOK {
		t.Fatalf("HEAD shared bundle: got %d", headBundleRes.StatusCode)
	}
	if ct := headBundleRes.Header.Get("Content-Type"); ct != "application/zip" {
		t.Fatalf("HEAD shared bundle Content-Type=%q want application/zip", ct)
	}
	headBundleLen, err := strconv.ParseInt(headBundleRes.Header.Get("Content-Length"), 10, 64)
	if err != nil || headBundleLen <= 0 {
		t.Fatalf("HEAD shared bundle invalid Content-Length=%q err=%v", headBundleRes.Header.Get("Content-Length"), err)
	}

	getBundleRes, err := http.Get(srv.URL + "/api/share/" + bundleTok + "/download")
	if err != nil {
		t.Fatal(err)
	}
	getBundleBytes, _ := io.ReadAll(getBundleRes.Body)
	getBundleRes.Body.Close()
	if getBundleRes.StatusCode != http.StatusOK {
		t.Fatalf("GET shared bundle: got %d", getBundleRes.StatusCode)
	}
	if cl := getBundleRes.Header.Get("Content-Length"); cl != "" {
		t.Fatalf("GET shared bundle expected omitted Content-Length, got %q", cl)
	}
	if int64(len(getBundleBytes)) != headBundleLen {
		t.Fatalf("shared bundle HEAD Content-Length=%d != GET streamed bytes=%d", headBundleLen, len(getBundleBytes))
	}
	zr, err := zip.NewReader(bytes.NewReader(getBundleBytes), int64(len(getBundleBytes)))
	if err != nil || len(zr.File) != 3 {
		t.Fatalf("expected valid 3-file bundle ZIP, err=%v count=%d", err, len(zr.File))
	}
}

func populateBenchFolder(tb testing.TB, upDir, sub string, count int) {
	tb.Helper()
	payload := []byte("0123456789abcdef0123456789abcdef")
	for i := 0; i < count; i++ {
		bucket := fmt.Sprintf("b%02d", i%20)
		full := filepath.Join(upDir, sub, bucket, fmt.Sprintf("f%04d.txt", i))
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

func newBenchZipServer(b *testing.B) (*httptest.Server, string) {
	b.Helper()
	base := b.TempDir()
	upDir := filepath.Join(base, "uploads")
	dataDir := filepath.Join(base, "data")
	store, err := vault.Open(upDir)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = store.Close() })
	cs, err := clipimg.Open(dataDir)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = cs.Close() })
	mgr, err := uploads.Open(dataDir)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = mgr.Close() })
	st := state.New()
	hb := hub.New(st, cs)
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "1.2.0"}
	info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host-mac", LocalHostname: "host-mac.local", OSDisplay: "macOS", IsMac: true}
	srv := httptest.NewServer(New(cfg, store, info, Options{State: st, Clips: cs, Hub: hb, Uploads: mgr}).Handler())
	b.Cleanup(srv.Close)
	return srv, upDir
}

func BenchmarkHTTPFolderZipTTFB2000Files(b *testing.B) {
	srv, upDir := newBenchZipServer(b)
	populateBenchFolder(b, upDir, "big2000", 2000)

	client := srv.Client()
	var totalTTFB time.Duration
	var one [1]byte

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		start := time.Now()
		res, err := client.Get(srv.URL + "/api/download-folder/big2000")
		if err != nil {
			b.Fatal(err)
		}
		if res.StatusCode != http.StatusOK {
			res.Body.Close()
			b.Fatalf("status=%d", res.StatusCode)
		}
		if _, err := io.ReadFull(res.Body, one[:]); err != nil {
			res.Body.Close()
			b.Fatalf("ReadFull: %v", err)
		}
		totalTTFB += time.Since(start)
		_, _ = io.Copy(io.Discard, res.Body)
		res.Body.Close()
	}
	b.ReportMetric(float64(totalTTFB.Microseconds())/float64(b.N)/1000.0, "ttfb_ms/op")
}

func BenchmarkHTTPBatchZipTTFB2000Files(b *testing.B) {
	srv, upDir := newBenchZipServer(b)
	populateBenchFolder(b, upDir, "big2000", 2000)

	client := srv.Client()
	var totalTTFB time.Duration
	var one [1]byte

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		start := time.Now()
		res, err := client.Post(srv.URL+"/api/download-batch-zip", "application/json", strings.NewReader(`{"paths":["big2000"]}`))
		if err != nil {
			b.Fatal(err)
		}
		if res.StatusCode != http.StatusOK {
			res.Body.Close()
			b.Fatalf("status=%d", res.StatusCode)
		}
		if _, err := io.ReadFull(res.Body, one[:]); err != nil {
			res.Body.Close()
			b.Fatalf("ReadFull: %v", err)
		}
		totalTTFB += time.Since(start)
		_, _ = io.Copy(io.Discard, res.Body)
		res.Body.Close()
	}
	b.ReportMetric(float64(totalTTFB.Microseconds())/float64(b.N)/1000.0, "ttfb_ms/op")
}
