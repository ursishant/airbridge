package httpapi

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func TestFolderManagementMkdirManifestAndNestedDelete(t *testing.T) {
	srv, upDir := newPhase3TestServer(t)

	if err := os.MkdirAll(filepath.Join(upDir, "Photos"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(upDir, "Photos", "sunset 1.jpg"), []byte("image-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. POST /api/files/mkdir creates a nested subfolder.
	mkdirBody := `{"parentPath":"Photos","name":"Raw Shots"}`
	res, err := http.Post(srv.URL+"/api/files/mkdir", "application/json", bytes.NewBufferString(mkdirBody))
	if err != nil {
		t.Fatal(err)
	}
	var created map[string]any
	_ = json.NewDecoder(res.Body).Decode(&created)
	res.Body.Close()
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 Created, got %d: %#v", res.StatusCode, created)
	}
	if created["path"] != "Photos/Raw Shots" || created["isDirectory"] != true {
		t.Fatalf("unexpected mkdir response: %#v", created)
	}
	if info, err := os.Stat(filepath.Join(upDir, "Photos", "Raw Shots")); err != nil || !info.IsDir() {
		t.Fatalf("expected directory on disk, err=%v", err)
	}

	// 2. Duplicate folder name returns 409 Conflict.
	dupRes, err := http.Post(srv.URL+"/api/files/mkdir", "application/json", bytes.NewBufferString(mkdirBody))
	if err != nil {
		t.Fatal(err)
	}
	dupRes.Body.Close()
	if dupRes.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 Conflict for duplicate folder, got %d", dupRes.StatusCode)
	}

	// 3. Invalid names return 400 Bad Request.
	for _, bad := range []string{"..", ".hidden", "a/b", "   ", "CON"} {
		payload, _ := json.Marshal(map[string]string{"parentPath": "Photos", "name": bad})
		badRes, err := http.Post(srv.URL+"/api/files/mkdir", "application/json", bytes.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		badRes.Body.Close()
		if badRes.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for invalid name %q, got %d", bad, badRes.StatusCode)
		}
	}

	// 4. Folder manifest includes the newly created empty subfolder in directories[].
	mRes, err := http.Get(srv.URL + "/api/folder-manifest/Photos")
	if err != nil {
		t.Fatal(err)
	}
	var m vault.Manifest
	_ = json.NewDecoder(mRes.Body).Decode(&m)
	mRes.Body.Close()
	if mRes.StatusCode != http.StatusOK || len(m.Files) != 1 || len(m.Directories) != 1 {
		t.Fatalf("unexpected manifest: status=%d %#v", mRes.StatusCode, m)
	}
	if m.Directories[0].RelativePath != "Raw Shots" {
		t.Fatalf("expected directory Raw Shots, got %#v", m.Directories)
	}

	// 5. Nested DELETE /api/files/{encoded_path} deletes a single nested file.
	delReq, _ := http.NewRequest(http.MethodDelete, srv.URL+"/api/files/Photos/sunset%201.jpg", nil)
	delRes, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	delRes.Body.Close()
	if delRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 deleting nested file, got %d", delRes.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(upDir, "Photos", "sunset 1.jpg")); !os.IsNotExist(err) {
		t.Fatalf("expected nested file deleted, err=%v", err)
	}

	// 6. Nested DELETE /api/files/{encoded_path} deletes the empty subfolder.
	delDirReq, _ := http.NewRequest(http.MethodDelete, srv.URL+"/api/files/Photos/Raw%20Shots", nil)
	delDirRes, err := http.DefaultClient.Do(delDirReq)
	if err != nil {
		t.Fatal(err)
	}
	delDirRes.Body.Close()
	if delDirRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 deleting empty subfolder, got %d", delDirRes.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(upDir, "Photos", "Raw Shots")); !os.IsNotExist(err) {
		t.Fatalf("expected empty subfolder deleted, err=%v", err)
	}
}

func TestFolderManagementPermissionsAndTargetedVisibility(t *testing.T) {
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
	sec := security.New()
	sec.SetTargetedFile("Shared/secret-sub/vip.txt", security.TargetedMeta{
		RecipientIDs: []string{"alice-device"},
	})
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "1.2.0"}
	info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host-mac", LocalHostname: "host-mac.local", OSDisplay: "macOS", IsMac: true}
	handler := New(cfg, store, info, Options{State: st, Clips: cs, Hub: hb, Uploads: mgr, Security: sec}).Handler()

	_ = os.MkdirAll(filepath.Join(upDir, "Shared", "public-sub"), 0o755)
	_ = os.MkdirAll(filepath.Join(upDir, "Shared", "secret-sub"), 0o755)
	_ = os.WriteFile(filepath.Join(upDir, "Shared", "public-sub", "open.txt"), []byte("open"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "Shared", "secret-sub", "vip.txt"), []byte("secret"), 0o644)

	// Non-host peer manifest should hide secret-sub and show public-sub.
	mReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:5050/api/folder-manifest/Shared", nil)
	mReq.RemoteAddr = "192.168.1.50:54321"
	mReq.Header.Set("X-Device-Id", "bob-device")
	mRec := httptest.NewRecorder()
	handler.ServeHTTP(mRec, mReq)
	if mRec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", mRec.Code, mRec.Body.String())
	}
	var m vault.Manifest
	_ = json.Unmarshal(mRec.Body.Bytes(), &m)
	dirPaths := make([]string, 0, len(m.Directories))
	for _, d := range m.Directories {
		dirPaths = append(dirPaths, d.RelativePath)
	}
	if !slices.Equal(dirPaths, []string{"public-sub"}) {
		t.Fatalf("expected only [public-sub] for non-host peer, got %v", dirPaths)
	}

	// Non-host peer cannot delete another recipient's nested targeted file.
	delReq := httptest.NewRequest(http.MethodDelete, "http://127.0.0.1:5050/api/files/Shared/secret-sub/vip.txt", nil)
	delReq.RemoteAddr = "192.168.1.50:54321"
	delReq.Header.Set("X-Device-Id", "bob-device")
	delRec := httptest.NewRecorder()
	handler.ServeHTTP(delRec, delReq)
	if delRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 deleting other recipient's file, got %d", delRec.Code)
	}

	// When AllowUploads is false, non-host peer cannot mkdir.
	rs := st.RoomSettings()
	rs.AllowUploads = false
	st.SetRoomSettings(rs)
	mkReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/files/mkdir", bytes.NewBufferString(`{"parentPath":"Shared","name":"Blocked"}`))
	mkReq.RemoteAddr = "192.168.1.50:54321"
	mkReq.Header.Set("Content-Type", "application/json")
	mkReq.Header.Set("X-Device-Id", "bob-device")
	mkRec := httptest.NewRecorder()
	handler.ServeHTTP(mkRec, mkReq)
	if mkRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when AllowUploads is false, got %d", mkRec.Code)
	}
}
