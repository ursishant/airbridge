package httpapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func newDesktopControlsTestServer(t *testing.T, revealFn func(string, bool) (string, error)) (*httptest.Server, string, string) {
	t.Helper()
	base := t.TempDir()
	uploads := filepath.Join(base, "uploads")
	dataDir := filepath.Join(base, "data")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	store, err := vault.Open(uploads)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	cfg := config.Config{
		Host:       "127.0.0.1",
		Port:       5050,
		UploadsDir: uploads,
		DataDir:    dataDir,
		ConfigPath: filepath.Join(dataDir, "config.json"),
		Version:    "1.2.0",
	}
	info := netinfo.Info{
		PrimaryIP:     "192.168.1.10",
		AllIPs:        []string{"192.168.1.10"},
		Hostname:      "test-host",
		LocalHostname: "test-host.local",
		OSDisplay:     "Linux",
		IsLinux:       true,
	}
	api := New(cfg, store, info, Options{
		RevealFunc: revealFn,
	})
	srv := httptest.NewServer(api.Handler())
	t.Cleanup(srv.Close)
	return srv, uploads, dataDir
}

func postJSON(t *testing.T, url string, payload any, extraHeaders map[string]string) *http.Response {
	t.Helper()
	var body io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(http.MethodPost, url, body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func TestRoomSettingsValidationPersistenceBroadcastAndCapacity(t *testing.T) {
	srv, _, dataDir := newDesktopControlsTestServer(t, nil)
	hostTok := fetchHostToken(t, srv.URL)
	hostHeaders := map[string]string{"X-AirBridge-Host-Token": hostTok}

	// 1. Non-host peer and loopback without host token are rejected with 403.
	res := postJSON(t, srv.URL+"/api/office/room-settings", map[string]any{
		"roomName":        "Hacked Room",
		"maxParticipants": 1,
	}, map[string]string{"X-Airbridge-Simulated-Peer": "1", "X-AirBridge-Host-Token": hostTok})
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-host room-settings, got %d", res.StatusCode)
	}
	res = postJSON(t, srv.URL+"/api/office/room-settings", map[string]any{
		"roomName": "Missing Token",
	}, nil)
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for room-settings without host token, got %d", res.StatusCode)
	}

	// 2. Invalid maxParticipants and collisionPolicy return 400.
	badPayloads := []map[string]any{
		{"maxParticipants": -1},
		{"maxParticipants": 101},
		{"maxParticipants": "not-a-number"},
		{"collisionPolicy": "destroy"},
	}
	for _, bad := range badPayloads {
		r := postJSON(t, srv.URL+"/api/office/room-settings", bad, hostHeaders)
		r.Body.Close()
		if r.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for payload %#v, got %d", bad, r.StatusCode)
		}
	}

	// 3. Connect host WS client to observe room_settings_updated broadcast.
	hostWS := dialTestWS(t, srv.URL, "")
	initMsg := hostWS.readJSON(t)
	if initMsg["type"] != "init" {
		t.Fatalf("expected init message, got %#v", initMsg)
	}

	// 4. Host updates room settings.
	res = postJSON(t, srv.URL+"/api/office/room-settings", map[string]any{
		"roomName":             "  Design Lab  ",
		"maxParticipants":      1,
		"allowUploads":         false,
		"allowChat":            true,
		"allowClipboard":       false,
		"collisionPolicy":      "overwrite",
		"requireReceiveReview": true,
	}, hostHeaders)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 updating room settings, got %d", res.StatusCode)
	}
	var updatedResp struct {
		Success      bool               `json:"success"`
		RoomSettings state.RoomSettings `json:"roomSettings"`
	}
	if err := json.NewDecoder(res.Body).Decode(&updatedResp); err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if !updatedResp.Success ||
		updatedResp.RoomSettings.RoomName != "Design Lab" ||
		updatedResp.RoomSettings.MaxParticipants != 1 ||
		updatedResp.RoomSettings.AllowUploads != false ||
		updatedResp.RoomSettings.AllowClipboard != false ||
		updatedResp.RoomSettings.CollisionPolicy != "overwrite" ||
		!updatedResp.RoomSettings.RequireReceiveReview {
		t.Fatalf("unexpected updated roomSettings: %#v", updatedResp)
	}

	// Verify room_settings_updated broadcast arrives on host WS.
	foundBroadcast := false
	for i := 0; i < 4; i++ {
		msg := hostWS.readJSON(t)
		if msg["type"] == "room_settings_updated" {
			rs, _ := msg["roomSettings"].(map[string]any)
			if rs["roomName"] == "Design Lab" && rs["collisionPolicy"] == "overwrite" && rs["maxParticipants"] == float64(1) {
				foundBroadcast = true
				break
			}
		}
	}
	if !foundBroadcast {
		t.Fatalf("did not receive room_settings_updated broadcast")
	}

	// Verify state.json persisted the updated roomSettings.
	snap, ok, err := persist.Load(dataDir)
	if err != nil || !ok || snap.RoomSettings == nil {
		t.Fatalf("expected persisted roomSettings in state.json, ok=%v err=%v snap=%+v", ok, err, snap)
	}
	if snap.RoomSettings.RoomName != "Design Lab" || snap.RoomSettings.MaxParticipants != 1 || snap.RoomSettings.CollisionPolicy != "overwrite" || !snap.RoomSettings.RequireReceiveReview {
		t.Fatalf("unexpected persisted roomSettings: %+v", snap.RoomSettings)
	}

	// 5. Enforce maxParticipants=1: hostWS is already 1 unique device, so a new peer is rejected with room_full.
	peerWS := dialTestWSWithHeaders(t, srv.URL, "", map[string]string{"X-Airbridge-Simulated-Peer": "1"})
	fullMsg := peerWS.readJSON(t)
	if fullMsg["type"] != "room_full" {
		t.Fatalf("expected room_full for peer exceeding maxParticipants=1, got %#v", fullMsg)
	}
	if fullMsg["maxParticipants"] != float64(1) || fullMsg["currentCount"] != float64(1) {
		t.Fatalf("unexpected room_full counts: %#v", fullMsg)
	}

	// Host is never blocked by maxParticipants.
	hostWS2 := dialTestWS(t, srv.URL, "")
	if m := hostWS2.readJSON(t); m["type"] != "init" {
		t.Fatalf("expected host connection to bypass maxParticipants, got %#v", m)
	}

	// Increasing maxParticipants to 5 allows a new peer to join.
	res = postJSON(t, srv.URL+"/api/office/room-settings", map[string]any{"maxParticipants": 5}, hostHeaders)
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 raising maxParticipants, got %d", res.StatusCode)
	}
	peerWS2 := dialTestWSWithHeaders(t, srv.URL, "", map[string]string{"X-Airbridge-Simulated-Peer": "1"})
	if m := peerWS2.readJSON(t); m["type"] != "init" {
		t.Fatalf("expected peer to join after raising maxParticipants, got %#v", m)
	}
}

func TestVaultDestinationSwitchValidationPersistenceAndConcurrency(t *testing.T) {
	srv, origUploads, dataDir := newDesktopControlsTestServer(t, nil)
	hostTok := fetchHostToken(t, srv.URL)
	hostHeaders := map[string]string{"X-AirBridge-Host-Token": hostTok}
	nextDir := t.TempDir()

	// 1. Non-host and missing host token rejected with 403.
	res := postJSON(t, srv.URL+"/api/vault/destination", map[string]any{
		"destination": nextDir,
	}, map[string]string{"X-Airbridge-Simulated-Peer": "1", "X-AirBridge-Host-Token": hostTok})
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-host vault destination, got %d", res.StatusCode)
	}
	res = postJSON(t, srv.URL+"/api/vault/destination", map[string]any{
		"destination": nextDir,
	}, nil)
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for vault destination without host token, got %d", res.StatusCode)
	}

	// 2. Invalid destinations rejected with 400.
	nonExistent := filepath.Join(t.TempDir(), "does-not-exist")
	regularFile := filepath.Join(t.TempDir(), "not-a-dir.txt")
	if err := os.WriteFile(regularFile, []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	symlinkDir := filepath.Join(t.TempDir(), "link-dir")
	if err := os.Symlink(nextDir, symlinkDir); err != nil {
		t.Fatal(err)
	}
	invalidCases := []string{
		"",
		"bad\x00path",
		nonExistent,
		regularFile,
		symlinkDir,
	}
	if runtime.GOOS != "windows" {
		invalidCases = append(invalidCases, "/etc")
	}
	for _, badPath := range invalidCases {
		r := postJSON(t, srv.URL+"/api/vault/destination", map[string]any{"destination": badPath}, hostHeaders)
		r.Body.Close()
		if r.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for invalid destination %q, got %d", badPath, r.StatusCode)
		}
	}

	// 3. Connect WS client to observe vault_changed and room_settings_updated broadcasts.
	hostWS := dialTestWS(t, srv.URL, "")
	_ = hostWS.readJSON(t) // init

	// 4. Run concurrent uploads while switching vault destination to verify race safety.
	var wg sync.WaitGroup
	errCh := make(chan error, 16)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			var buf bytes.Buffer
			mw := multipart.NewWriter(&buf)
			part, err := mw.CreateFormFile("files", fmt.Sprintf("concurrent-%d.txt", idx))
			if err != nil {
				errCh <- err
				return
			}
			if _, err := part.Write([]byte(strings.Repeat("data", 1024))); err != nil {
				errCh <- err
				return
			}
			_ = mw.Close()
			req, err := http.NewRequest(http.MethodPost, srv.URL+"/api/upload", &buf)
			if err != nil {
				errCh <- err
				return
			}
			req.Header.Set("Content-Type", mw.FormDataContentType())
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				errCh <- err
				return
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				errCh <- fmt.Errorf("upload %d failed with status %d", idx, resp.StatusCode)
			}
		}(i)
	}

	// Swap destination concurrently with uploads.
	swapRes := postJSON(t, srv.URL+"/api/vault/destination", map[string]any{
		"destination": nextDir,
	}, hostHeaders)
	if swapRes.StatusCode != http.StatusOK {
		bodyBytes, _ := io.ReadAll(swapRes.Body)
		swapRes.Body.Close()
		t.Fatalf("expected 200 switching vault destination, got %d: %s", swapRes.StatusCode, string(bodyBytes))
	}
	var swapPayload struct {
		Success      bool   `json:"success"`
		DownloadsDir string `json:"downloadsDir"`
	}
	if err := json.NewDecoder(swapRes.Body).Decode(&swapPayload); err != nil {
		t.Fatal(err)
	}
	swapRes.Body.Close()
	if !swapPayload.Success || swapPayload.DownloadsDir == "" {
		t.Fatalf("unexpected swap payload: %#v", swapPayload)
	}

	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent upload error during vault swap: %v", err)
	}

	// Verify both vault_changed and room_settings_updated broadcasts were sent.
	gotVaultChanged := false
	gotRoomUpdated := false
	deadline := time.Now().Add(2 * time.Second)
	for (!gotVaultChanged || !gotRoomUpdated) && time.Now().Before(deadline) {
		msg := hostWS.readJSON(t)
		switch msg["type"] {
		case "vault_changed":
			if msg["fullRefresh"] == true && msg["downloadsDir"] == swapPayload.DownloadsDir {
				gotVaultChanged = true
			}
		case "room_settings_updated":
			if msg["downloadsDir"] == swapPayload.DownloadsDir {
				gotRoomUpdated = true
			}
		}
	}
	if !gotVaultChanged || !gotRoomUpdated {
		t.Fatalf("expected vault_changed (%v) and room_settings_updated (%v)", gotVaultChanged, gotRoomUpdated)
	}

	// Verify state.json persisted vaultDestination.
	snap, ok, err := persist.Load(dataDir)
	if err != nil || !ok {
		t.Fatalf("expected persisted state.json, ok=%v err=%v", ok, err)
	}
	wantCanonical, _ := filepath.EvalSymlinks(nextDir)
	if wantCanonical == "" {
		wantCanonical = nextDir
	}
	if snap.VaultDestination != wantCanonical {
		t.Fatalf("expected persisted vaultDestination %q, got %q", wantCanonical, snap.VaultDestination)
	}

	// Subsequent upload must land in nextDir, not origUploads.
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	part, _ := mw.CreateFormFile("files", "after-swap.txt")
	_, _ = part.Write([]byte("new-folder"))
	_ = mw.Close()
	upReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/upload", &buf)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upRes, err := http.DefaultClient.Do(upReq)
	if err != nil {
		t.Fatal(err)
	}
	upRes.Body.Close()
	if upRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 uploading after swap, got %d", upRes.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(nextDir, "after-swap.txt")); err != nil {
		t.Fatalf("expected after-swap.txt in new directory %q: %v", nextDir, err)
	}
	if _, err := os.Stat(filepath.Join(origUploads, "after-swap.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected after-swap.txt NOT in original directory %q", origUploads)
	}

	// Verify no temporary writability probe files were left behind in nextDir.
	entries, err := os.ReadDir(nextDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".airbridge-write-test-") {
			t.Fatalf("leftover writability probe file %q in %q", entry.Name(), nextDir)
		}
	}

	// Verify an intermediate symlink escaping outside allowed roots is rejected.
	if runtime.GOOS != "windows" {
		escapeParent := t.TempDir()
		escapeLink := filepath.Join(escapeParent, "escape")
		if err := os.Symlink("/etc", escapeLink); err == nil {
			escRes := postJSON(t, srv.URL+"/api/vault/destination", map[string]any{
				"destination": filepath.Join(escapeLink, "ssl"),
			}, hostHeaders)
			escRes.Body.Close()
			if escRes.StatusCode != http.StatusBadRequest {
				t.Fatalf("expected 400 for intermediate symlink escape, got %d", escRes.StatusCode)
			}
		}
	}

	// Verify switching directly to an exact allowed root (rel == ".") succeeds.
	backRes := postJSON(t, srv.URL+"/api/vault/destination", map[string]any{
		"destination": origUploads,
	}, hostHeaders)
	backRes.Body.Close()
	if backRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 switching back to exact allowed root %q, got %d", origUploads, backRes.StatusCode)
	}
}

func TestOpenInFinderConfinementAndCommands(t *testing.T) {
	var mu sync.Mutex
	var lastTarget string
	var lastIsDir bool
	mockReveal := func(targetPath string, isDir bool) (string, error) {
		mu.Lock()
		lastTarget = targetPath
		lastIsDir = isDir
		mu.Unlock()
		return "linux", nil
	}

	srv, uploads, _ := newDesktopControlsTestServer(t, mockReveal)
	hostTok := fetchHostToken(t, srv.URL)
	hostHeaders := map[string]string{"X-AirBridge-Host-Token": hostTok}

	// Prepare a file, nested directory, outside file, and symlink escapes inside uploads.
	if err := os.MkdirAll(filepath.Join(uploads, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(uploads, "docs", "report.pdf"), []byte("pdf"), 0o644); err != nil {
		t.Fatal(err)
	}
	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(uploads, "escape-file.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(uploads, "escape-dir")); err != nil {
		t.Fatal(err)
	}

	// 1. Non-host and missing host token rejected with 403.
	res := postJSON(t, srv.URL+"/api/open-in-finder", map[string]any{"filename": "docs/report.pdf"}, map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
		"X-AirBridge-Host-Token":     hostTok,
	})
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-host open-in-finder, got %d", res.StatusCode)
	}
	res = postJSON(t, srv.URL+"/api/open-in-finder", map[string]any{"filename": "docs/report.pdf"}, nil)
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for open-in-finder without host token, got %d", res.StatusCode)
	}

	// 2. Empty filename reveals vault root directory.
	res = postJSON(t, srv.URL+"/api/open-in-finder", map[string]any{}, hostHeaders)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for root reveal, got %d", res.StatusCode)
	}
	res.Body.Close()
	if lastTarget != uploads || !lastIsDir {
		t.Fatalf("expected root reveal target=%q isDir=true, got target=%q isDir=%v", uploads, lastTarget, lastIsDir)
	}

	// 3. Valid file inside vault reveals exact file path.
	res = postJSON(t, srv.URL+"/api/open-in-finder", map[string]any{"filename": "docs/report.pdf"}, hostHeaders)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for file reveal, got %d", res.StatusCode)
	}
	var revealResp map[string]any
	if err := json.NewDecoder(res.Body).Decode(&revealResp); err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if revealResp["success"] != true || revealResp["opened"] != "report.pdf" || revealResp["platform"] != "linux" {
		t.Fatalf("unexpected reveal response: %#v", revealResp)
	}
	if lastTarget != filepath.Join(uploads, "docs", "report.pdf") || lastIsDir {
		t.Fatalf("unexpected reveal target: %q isDir=%v", lastTarget, lastIsDir)
	}

	// 4. Valid directory inside vault reveals directory with isDir=true.
	res = postJSON(t, srv.URL+"/api/open-in-finder", map[string]any{"filename": "docs"}, hostHeaders)
	res.Body.Close()
	if res.StatusCode != http.StatusOK || lastTarget != filepath.Join(uploads, "docs") || !lastIsDir {
		t.Fatalf("expected directory reveal 200 target=%q isDir=true, got status=%d target=%q isDir=%v",
			filepath.Join(uploads, "docs"), res.StatusCode, lastTarget, lastIsDir)
	}

	// 5. Missing file returns 404.
	res = postJSON(t, srv.URL+"/api/open-in-finder", map[string]any{"filename": "docs/missing.txt"}, hostHeaders)
	res.Body.Close()
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for missing file reveal, got %d", res.StatusCode)
	}

	// 6. Traversal, absolute paths, dotfiles, and symlink escapes return 403.
	blocked := []string{
		"../secret.txt",
		"docs/../../etc/passwd",
		outsideFile,
		".hidden",
		"escape-file.txt",
		"escape-dir",
		"escape-dir/secret.txt",
	}
	for _, bad := range blocked {
		r := postJSON(t, srv.URL+"/api/open-in-finder", map[string]any{"filename": bad}, hostHeaders)
		r.Body.Close()
		if r.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 blocking %q, got %d", bad, r.StatusCode)
		}
	}

	// 7. Verify cross-platform command construction (macOS, Windows, Linux).
	cmd, args, plat := buildRevealCommand("darwin", "/tmp/vault/a.txt", false)
	if cmd != "open" || plat != "macos" || len(args) != 2 || args[0] != "-R" || args[1] != "/tmp/vault/a.txt" {
		t.Fatalf("unexpected macOS file reveal cmd: %q %v (%s)", cmd, args, plat)
	}
	cmd, args, plat = buildRevealCommand("darwin", "/tmp/vault/docs", true)
	if cmd != "open" || plat != "macos" || len(args) != 1 || args[0] != "/tmp/vault/docs" {
		t.Fatalf("unexpected macOS dir reveal cmd: %q %v (%s)", cmd, args, plat)
	}
	cmd, args, plat = buildRevealCommand("windows", `C:\Users\me\a.txt`, false)
	if cmd != "explorer.exe" || plat != "windows" || len(args) != 1 || args[0] != `/select,C:\Users\me\a.txt` {
		t.Fatalf("unexpected Windows file reveal cmd: %q %v (%s)", cmd, args, plat)
	}
	cmd, args, plat = buildRevealCommand("windows", `C:\Users\me\docs`, true)
	if cmd != "explorer.exe" || plat != "windows" || len(args) != 1 || args[0] != `C:\Users\me\docs` {
		t.Fatalf("unexpected Windows dir reveal cmd: %q %v (%s)", cmd, args, plat)
	}
	cmd, args, plat = buildRevealCommand("linux", "/tmp/vault/a.txt", false)
	if cmd != "xdg-open" || plat != "linux" || len(args) != 1 || args[0] != "/tmp/vault" {
		t.Fatalf("unexpected Linux file reveal cmd: %q %v (%s)", cmd, args, plat)
	}
	cmd, args, plat = buildRevealCommand("linux", "/tmp/vault/docs", true)
	if cmd != "xdg-open" || plat != "linux" || len(args) != 1 || args[0] != "/tmp/vault/docs" {
		t.Fatalf("unexpected Linux dir reveal cmd: %q %v (%s)", cmd, args, plat)
	}
}
