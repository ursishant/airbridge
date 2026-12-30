package httpapi

import (
	"archive/zip"
	"bytes"
	"io"
	"io/fs"
	"math"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func TestVaultMetadataSanitization(t *testing.T) {
	if got, ok := vault.ParsePosixMode("0755"); !ok || got != 0o755 {
		t.Fatalf("expected 0755, got %o (ok=%v)", got, ok)
	}
	if got, ok := vault.ParsePosixMode("04777"); !ok || got != 0o775 {
		t.Fatalf("expected 04777 -> 0775, got %o (ok=%v)", got, ok)
	}
	if got, ok := vault.ParsePosixMode("0o2777"); !ok || got != 0o775 {
		t.Fatalf("expected 0o2777 -> 0775, got %o (ok=%v)", got, ok)
	}
	if got, ok := vault.ParsePosixMode(0o1777); !ok || got != 0o775 {
		t.Fatalf("expected 01777 -> 0775, got %o (ok=%v)", got, ok)
	}
	if _, ok := vault.ParsePosixMode("0002"); ok {
		t.Fatalf("expected world-writable-only mode 0002 to be rejected")
	}
	if _, ok := vault.ParsePosixMode("not-a-mode"); ok {
		t.Fatalf("expected invalid mode string to be rejected")
	}

	if _, ok := vault.ParseMtimeMs(-1000); ok {
		t.Fatalf("expected negative mtime to be rejected")
	}
	if _, ok := vault.ParseMtimeMs(0); ok {
		t.Fatalf("expected zero mtime to be rejected")
	}
	if got, ok := vault.ParseMtimeMs(vault.MaxSafeMtimeMs + 5000); !ok || got != vault.MaxSafeMtimeMs {
		t.Fatalf("expected oversized mtime to clamp to %d, got %d (ok=%v)", vault.MaxSafeMtimeMs, got, ok)
	}
}

func TestGoUploadAndDownloadPreservesMetadataAndStripsUnsafeModes(t *testing.T) {
	srv, upDir := newPhase3TestServer(t)

	targetMtimeMs := int64(1700000000000) // 2023-11-14T22:13:20.000Z

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	_ = mw.WriteField("paths", `["script.sh","crafted.bin","bad-meta.txt"]`)
	_ = mw.WriteField("mtimes", `[1700000000000,1700000000000,-12345]`)
	_ = mw.WriteField("modes", `["0755","04777","invalid"]`)
	for _, item := range []struct {
		name string
		data string
	}{
		{"script.sh", "#!/bin/sh\necho ok\n"},
		{"crafted.bin", "payload"},
		{"bad-meta.txt", "still-uploaded"},
	} {
		fw, err := mw.CreateFormFile("files", item.name)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.WriteString(fw, item.data)
	}
	_ = mw.Close()

	res, err := http.Post(srv.URL+"/api/upload", mw.FormDataContentType(), &body)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/upload status = %d", res.StatusCode)
	}

	scriptInfo, err := os.Stat(filepath.Join(upDir, "script.sh"))
	if err != nil {
		t.Fatal(err)
	}
	if math.Abs(float64(scriptInfo.ModTime().UnixMilli()-targetMtimeMs)) > 1000 {
		t.Fatalf("script.sh mtime = %d, want ~%d", scriptInfo.ModTime().UnixMilli(), targetMtimeMs)
	}
	if runtime.GOOS != "windows" && scriptInfo.Mode().Perm() != 0o755 {
		t.Fatalf("script.sh mode = %04o, want 0755", scriptInfo.Mode().Perm())
	}

	craftedInfo, err := os.Stat(filepath.Join(upDir, "crafted.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		if craftedInfo.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
			t.Fatalf("crafted.bin kept special bits: %v", craftedInfo.Mode())
		}
		if craftedInfo.Mode().Perm()&0o002 != 0 {
			t.Fatalf("crafted.bin kept world-writable bit: %04o", craftedInfo.Mode().Perm())
		}
		if craftedInfo.Mode().Perm() != 0o775 {
			t.Fatalf("crafted.bin mode = %04o, want 0775", craftedInfo.Mode().Perm())
		}
	}

	// Single-file GET and HEAD emit Last-Modified, X-AirBridge-Mtime-Ms, X-AirBridge-Mode
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		req, _ := http.NewRequest(method, srv.URL+"/api/files/script.sh", nil)
		dlRes, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, dlRes.Body)
		_ = dlRes.Body.Close()
		if dlRes.StatusCode != http.StatusOK {
			t.Fatalf("%s /api/files/script.sh status = %d", method, dlRes.StatusCode)
		}
		if dlRes.Header.Get("Last-Modified") == "" {
			t.Fatalf("%s missing Last-Modified header", method)
		}
		gotMs, err := strconv.ParseInt(dlRes.Header.Get("X-AirBridge-Mtime-Ms"), 10, 64)
		if err != nil || math.Abs(float64(gotMs-targetMtimeMs)) > 1000 {
			t.Fatalf("%s X-AirBridge-Mtime-Ms = %q, want ~%d", method, dlRes.Header.Get("X-AirBridge-Mtime-Ms"), targetMtimeMs)
		}
		if runtime.GOOS != "windows" && dlRes.Header.Get("X-AirBridge-Mode") != "0755" {
			t.Fatalf("%s X-AirBridge-Mode = %q, want 0755", method, dlRes.Header.Get("X-AirBridge-Mode"))
		}
	}
}

func TestGoParallelUploadPreservesMetadataAndStripsUnsafeModes(t *testing.T) {
	srv, upDir := newPhase3TestServer(t)

	targetMtimeMs := int64(1690000000000)
	chunks := [][]byte{[]byte("chunk-zero-"), []byte("chunk-one")}
	for idx, data := range chunks {
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		_ = mw.WriteField("fileId", "meta_go_parallel_01")
		_ = mw.WriteField("chunkIndex", strconv.Itoa(idx))
		_ = mw.WriteField("totalChunks", strconv.Itoa(len(chunks)))
		_ = mw.WriteField("filename", "tool.sh")
		_ = mw.WriteField("relativePath", "tool.sh")
		_ = mw.WriteField("mtimeMs", strconv.FormatInt(targetMtimeMs, 10))
		_ = mw.WriteField("mode", "02755")
		fw, err := mw.CreateFormFile("chunk", "tool.sh")
		if err != nil {
			t.Fatal(err)
		}
		_, _ = fw.Write(data)
		_ = mw.Close()

		res, err := http.Post(srv.URL+"/api/upload-parallel", mw.FormDataContentType(), &body)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Fatalf("chunk %d status = %d", idx, res.StatusCode)
		}
	}

	st, err := os.Stat(filepath.Join(upDir, "tool.sh"))
	if err != nil {
		t.Fatal(err)
	}
	if math.Abs(float64(st.ModTime().UnixMilli()-targetMtimeMs)) > 1000 {
		t.Fatalf("tool.sh mtime = %d, want ~%d", st.ModTime().UnixMilli(), targetMtimeMs)
	}
	if runtime.GOOS != "windows" && st.Mode().Perm() != 0o755 {
		t.Fatalf("tool.sh mode = %04o, want 0755", st.Mode().Perm())
	}
}

func TestGoZipSanitizesModesAndPreservesTimestamps(t *testing.T) {
	srv, upDir := newPhase3TestServer(t)

	folder := filepath.Join(upDir, "pkg")
	if err := os.MkdirAll(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	scriptPath := filepath.Join(folder, "run.sh")
	if err := os.WriteFile(scriptPath, []byte("#!/bin/sh\necho ok\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(scriptPath, 0o755)
	}
	ts := time.Unix(1700000000, 0).UTC()
	if err := os.Chtimes(scriptPath, ts, ts); err != nil {
		t.Fatal(err)
	}

	res, err := http.Get(srv.URL + "/api/download-folder/pkg")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/download-folder/pkg status = %d", res.StatusCode)
	}
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatal(err)
	}
	if len(zr.File) != 1 {
		t.Fatalf("expected 1 zip entry, got %d", len(zr.File))
	}
	f := zr.File[0]
	if math.Abs(float64(f.Modified.Unix()-ts.Unix())) > 2 {
		t.Fatalf("zip entry Modified = %v, want ~%v", f.Modified, ts)
	}
	if runtime.GOOS != "windows" {
		if f.Mode()&(fs.ModeSetuid|fs.ModeSetgid|fs.ModeSticky) != 0 {
			t.Fatalf("zip entry has special bits: %v", f.Mode())
		}
		if f.Mode().Perm() != 0o755 {
			t.Fatalf("zip entry mode = %04o, want 0755", f.Mode().Perm())
		}
	}
}
