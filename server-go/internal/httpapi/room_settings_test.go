package httpapi

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func TestPatchRoomSettingsAuthPersistAndReload(t *testing.T) {
	uploadsDir := t.TempDir()
	dataDir := t.TempDir()
	store, err := vault.Open(uploadsDir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	cfg := config.Config{
		Port:       5050,
		UploadsDir: uploadsDir,
		DataDir:    dataDir,
		Version:    "test",
	}
	info := netinfo.Info{PrimaryIP: "127.0.0.1", AllIPs: []string{"127.0.0.1"}, Hostname: "test-host"}
	api := New(cfg, store, info)
	srv := httptest.NewServer(api.Handler())
	defer srv.Close()

	// 1. Non-host peer must be rejected with HTTP 403.
	peerReq, err := http.NewRequest(http.MethodPatch, srv.URL+"/api/room/settings", bytes.NewBufferString(`{"hostClipboardPaused":true}`))
	if err != nil {
		t.Fatal(err)
	}
	peerReq.Header.Set("Content-Type", "application/json")
	peerReq.Header.Set("X-Airbridge-Simulated-Peer", "true")
	peerRes, err := http.DefaultClient.Do(peerReq)
	if err != nil {
		t.Fatal(err)
	}
	peerRes.Body.Close()
	if peerRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-host PATCH /api/room/settings, got %d", peerRes.StatusCode)
	}

	// 2. Loopback request without host token must also be rejected with HTTP 403.
	noTokReq, err := http.NewRequest(http.MethodPatch, srv.URL+"/api/room/settings", bytes.NewBufferString(`{"hostClipboardPaused":true}`))
	if err != nil {
		t.Fatal(err)
	}
	noTokReq.Header.Set("Content-Type", "application/json")
	noTokRes, err := http.DefaultClient.Do(noTokReq)
	if err != nil {
		t.Fatal(err)
	}
	noTokRes.Body.Close()
	if noTokRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for missing host token on PATCH /api/room/settings, got %d", noTokRes.StatusCode)
	}

	// 3. Host with valid host token updates hostClipboardPaused, allowPasswordClips, and roomName.
	hostReq, err := http.NewRequest(http.MethodPatch, srv.URL+"/api/room/settings", bytes.NewBufferString(`{"roomName":"Privacy Room","hostClipboardPaused":true,"allowPasswordClips":true}`))
	if err != nil {
		t.Fatal(err)
	}
	hostReq.Header.Set("Content-Type", "application/json")
	hostReq.Header.Set("X-AirBridge-Host-Token", api.sec.HostSecret())
	hostRes, err := http.DefaultClient.Do(hostReq)
	if err != nil {
		t.Fatal(err)
	}
	var resp struct {
		Success      bool               `json:"success"`
		RoomSettings state.RoomSettings `json:"roomSettings"`
	}
	if err := json.NewDecoder(hostRes.Body).Decode(&resp); err != nil {
		hostRes.Body.Close()
		t.Fatal(err)
	}
	hostRes.Body.Close()
	if hostRes.StatusCode != http.StatusOK || !resp.Success {
		t.Fatalf("expected 200 success, got status=%d resp=%+v", hostRes.StatusCode, resp)
	}
	if resp.RoomSettings.RoomName != "Privacy Room" || !resp.RoomSettings.HostClipboardPaused || !resp.RoomSettings.AllowPasswordClips {
		t.Fatalf("unexpected updated roomSettings: %+v", resp.RoomSettings)
	}

	// 3. Verify persisted snapshot survives reload into a fresh state.Store.
	snap, ok, err := persist.Load(dataDir)
	if err != nil || !ok || snap.RoomSettings == nil {
		t.Fatalf("expected persisted roomSettings, ok=%v err=%v snap=%+v", ok, err, snap)
	}
	fresh := state.New()
	fresh.RestoreRoomSettings(snap.RoomSettings)
	got := fresh.RoomSettings()
	if got.RoomName != "Privacy Room" || !got.HostClipboardPaused || !got.AllowPasswordClips {
		t.Fatalf("restored roomSettings mismatch: %+v", got)
	}

	// 4. Manual host clipboard send still succeeds while hostClipboardPaused is true.
	clipReq, err := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard", bytes.NewBufferString(`{"text":"manual host clip"}`))
	if err != nil {
		t.Fatal(err)
	}
	clipReq.Header.Set("Content-Type", "application/json")
	clipRes, err := http.DefaultClient.Do(clipReq)
	if err != nil {
		t.Fatal(err)
	}
	clipRes.Body.Close()
	if clipRes.StatusCode != http.StatusCreated {
		t.Fatalf("expected manual host clipboard send to return 201 while paused, got %d", clipRes.StatusCode)
	}
}
