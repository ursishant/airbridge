package httpapi

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/updater"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func newTestHostServer(t *testing.T, opts ...Options) (*Server, string, string) {
	t.Helper()
	uploadsDir := t.TempDir()
	dataDir := t.TempDir()
	store, err := vault.Open(uploadsDir)
	if err != nil {
		t.Fatalf("vault.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	cfg := config.Config{
		Version:    "1.5.0",
		Host:       "127.0.0.1",
		Port:       5050,
		HTTPSPort:  5443,
		UploadsDir: uploadsDir,
		DataDir:    dataDir,
	}
	info := netinfo.Info{
		PrimaryIP:     "192.168.1.42",
		AllIPs:        []string{"192.168.1.42"},
		Hostname:      "studio-host",
		LocalHostname: "studio-host.local",
		OSDisplay:     "Linux",
		IsLinux:       runtime.GOOS == "linux",
		IsMac:         runtime.GOOS == "darwin",
		IsWindows:     runtime.GOOS == "windows",
	}
	return New(cfg, store, info, opts...), uploadsDir, dataDir
}

func TestLoopbackEnforcementOnHostOnlyEndpoints(t *testing.T) {
	upd := updater.New("1.5.0", true)
	upd.SetStatusForTest(updater.Status{
		Status:            "ready",
		Enabled:           true,
		CurrentVersion:    "1.5.0",
		DownloadedVersion: "1.6.0",
	})
	api, _, _ := newTestHostServer(t, Options{Updater: upd})

	endpoints := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/office/room-settings", `{"allowUploads":false}`},
		{http.MethodPost, "/api/office/join-ticket", `{}`},
		{http.MethodPost, "/api/update/apply-restart", `{}`},
		{http.MethodPost, "/api/vault/destination", `{"destination":"/tmp"}`},
		{http.MethodPost, "/api/open-in-finder", `{}`},
		{http.MethodPost, "/api/diagnostics/open-firewall", `{}`},
		{http.MethodGet, "/api/network-settings", ""},
		{http.MethodGet, "/api/network-settings/autostart", ""},
	}

	for _, ep := range endpoints {
		req := httptest.NewRequest(ep.method, ep.path, strings.NewReader(ep.body))
		req.RemoteAddr = "192.168.1.99:54321"
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		api.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Errorf("%s %s from non-loopback: expected 403, got %d (%s)", ep.method, ep.path, rec.Code, rec.Body.String())
		}

		simReq := httptest.NewRequest(ep.method, ep.path, strings.NewReader(ep.body))
		simReq.RemoteAddr = "127.0.0.1:54321"
		simReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
		simReq.Header.Set("Content-Type", "application/json")
		simRec := httptest.NewRecorder()
		api.Handler().ServeHTTP(simRec, simReq)
		if simRec.Code != http.StatusForbidden {
			t.Errorf("%s %s with simulated peer header: expected 403, got %d (%s)", ep.method, ep.path, simRec.Code, simRec.Body.String())
		}
	}
}

func TestOfficeRoomSettingsPersistAndValidate(t *testing.T) {
	api, _, dataDir := newTestHostServer(t)

	// Invalid maxParticipants -> 400
	badReq := httptest.NewRequest(http.MethodPost, "/api/office/room-settings", strings.NewReader(`{"maxParticipants":150}`))
	badReq.RemoteAddr = "127.0.0.1:50000"
	badRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid maxParticipants, got %d", badRec.Code)
	}

	// Invalid collisionPolicy -> 400
	badPolReq := httptest.NewRequest(http.MethodPost, "/api/office/room-settings", strings.NewReader(`{"collisionPolicy":"drop_all"}`))
	badPolReq.RemoteAddr = "127.0.0.1:50000"
	badPolRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(badPolRec, badPolReq)
	if badPolRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid collisionPolicy, got %d", badPolRec.Code)
	}

	// Valid host update -> 200 and persisted
	body := `{"roomName":"Design Room","maxParticipants":12,"allowUploads":false,"allowChat":true,"allowClipboard":false,"collisionPolicy":"skip","requireReceiveReview":true}`
	req := httptest.NewRequest(http.MethodPost, "/api/office/room-settings", strings.NewReader(body))
	req.RemoteAddr = "127.0.0.1:50000"
	rec := httptest.NewRecorder()
	api.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	var resp struct {
		Success      bool `json:"success"`
		RoomSettings struct {
			RoomName             string `json:"roomName"`
			MaxParticipants      int    `json:"maxParticipants"`
			AllowUploads         bool   `json:"allowUploads"`
			AllowChat            bool   `json:"allowChat"`
			AllowClipboard       bool   `json:"allowClipboard"`
			CollisionPolicy      string `json:"collisionPolicy"`
			RequireReceiveReview bool   `json:"requireReceiveReview"`
		} `json:"roomSettings"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !resp.Success || resp.RoomSettings.RoomName != "Design Room" || resp.RoomSettings.MaxParticipants != 12 ||
		resp.RoomSettings.AllowUploads || !resp.RoomSettings.AllowChat || resp.RoomSettings.AllowClipboard ||
		resp.RoomSettings.CollisionPolicy != "skip" || !resp.RoomSettings.RequireReceiveReview {
		t.Fatalf("unexpected roomSettings response: %+v", resp)
	}

	// Verify persistence snapshot saved room settings
	snap, ok, err := persist.Load(dataDir)
	if err != nil || !ok || snap.RoomSettings == nil {
		t.Fatalf("expected persisted roomSettings, ok=%v err=%v", ok, err)
	}
	if snap.RoomSettings.RoomName != "Design Room" || snap.RoomSettings.AllowUploads != false {
		t.Fatalf("unexpected persisted roomSettings: %+v", snap.RoomSettings)
	}
}

func TestJoinTicketRedeemAndPairingEventsSSE(t *testing.T) {
	api, _, _ := newTestHostServer(t)
	api.sec.ConfigureOffice(true, true, "1234")

	ts := httptest.NewServer(api.Handler())
	defer ts.Close()

	// 1. Open host SSE stream with hostToken
	hostCtx, cancelHost := context.WithCancel(context.Background())
	defer cancelHost()
	hostSSEReq, err := http.NewRequestWithContext(hostCtx, http.MethodGet, ts.URL+"/api/office/pairing-events?hostToken="+api.sec.HostSecret(), nil)
	if err != nil {
		t.Fatal(err)
	}
	hostSSEResp, err := http.DefaultClient.Do(hostSSEReq)
	if err != nil {
		t.Fatalf("host SSE connect: %v", err)
	}
	defer hostSSEResp.Body.Close()
	if hostSSEResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on host SSE, got %d", hostSSEResp.StatusCode)
	}

	hostReader := bufio.NewReader(hostSSEResp.Body)
	if line, err := hostReader.ReadString('\n'); err != nil || !strings.Contains(line, ": connected") {
		t.Fatalf("expected : connected on host SSE, got %q err=%v", line, err)
	}

	// 2. Host mints QR join ticket
	mintResp, err := http.Post(ts.URL+"/api/office/join-ticket", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("mint ticket: %v", err)
	}
	defer mintResp.Body.Close()
	if mintResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from join-ticket, got %d", mintResp.StatusCode)
	}
	var mintData struct {
		Success     bool   `json:"success"`
		Ticket      string `json:"ticket"`
		ExpiresInMs int64  `json:"expiresInMs"`
	}
	if err := json.NewDecoder(mintResp.Body).Decode(&mintData); err != nil {
		t.Fatal(err)
	}
	if !mintData.Success || mintData.Ticket == "" || mintData.ExpiresInMs <= 0 {
		t.Fatalf("unexpected join-ticket payload: %+v", mintData)
	}

	// 3. Simulated remote peer redeems ticket (requireApproval=true -> 202 pendingApproval)
	redeemReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/office/redeem-ticket",
		strings.NewReader(`{"ticket":"`+mintData.Ticket+`","deviceId":"dev_guest_1","deviceName":"Guest Phone"}`))
	redeemReq.Header.Set("Content-Type", "application/json")
	redeemReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	redeemResp, err := http.DefaultClient.Do(redeemReq)
	if err != nil {
		t.Fatalf("redeem ticket: %v", err)
	}
	defer redeemResp.Body.Close()
	if redeemResp.StatusCode != http.StatusAccepted {
		raw, _ := io.ReadAll(redeemResp.Body)
		t.Fatalf("expected 202 for pending approval redeem-ticket, got %d: %s", redeemResp.StatusCode, string(raw))
	}
	var redeemData struct {
		Success         bool   `json:"success"`
		DeviceID        string `json:"deviceId"`
		DeviceToken     string `json:"deviceToken"`
		Token           string `json:"token"`
		PendingApproval bool   `json:"pendingApproval"`
	}
	if err := json.NewDecoder(redeemResp.Body).Decode(&redeemData); err != nil {
		t.Fatal(err)
	}
	if !redeemData.Success || !redeemData.PendingApproval || redeemData.Token == "" || redeemData.DeviceID != "dev_guest_1" {
		t.Fatalf("unexpected redeem-ticket payload: %+v", redeemData)
	}

	// 4. Verify single-use: replaying the same ticket fails with 401
	replayReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/office/redeem-ticket",
		strings.NewReader(`{"ticket":"`+mintData.Ticket+`"}`))
	replayReq.Header.Set("Content-Type", "application/json")
	replayReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	replayResp, err := http.DefaultClient.Do(replayReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = replayResp.Body.Close()
	if replayResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on replayed ticket, got %d", replayResp.StatusCode)
	}

	// 5. Host SSE receives credential_consumed event
	evName, evData := readNextSSEEvent(t, hostReader, 2*time.Second)
	if evName != "credential_consumed" || !strings.Contains(evData, `"credentialType":"ticket"`) {
		t.Fatalf("expected credential_consumed ticket event, got %q %q", evName, evData)
	}

	// 6. Guest opens SSE stream to wait for approval_resolved
	peerCtx, cancelPeer := context.WithCancel(context.Background())
	defer cancelPeer()
	peerSSEReq, _ := http.NewRequestWithContext(peerCtx, http.MethodGet, ts.URL+"/api/office/pairing-events", nil)
	peerSSEReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	peerSSEReq.Header.Set("x-airbridge-device-token", redeemData.DeviceToken)
	peerSSEResp, err := http.DefaultClient.Do(peerSSEReq)
	if err != nil {
		t.Fatalf("peer SSE connect: %v", err)
	}
	defer peerSSEResp.Body.Close()
	if peerSSEResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on peer SSE, got %d", peerSSEResp.StatusCode)
	}
	peerReader := bufio.NewReader(peerSSEResp.Body)
	if line, err := peerReader.ReadString('\n'); err != nil || !strings.Contains(line, ": connected") {
		t.Fatalf("expected : connected on peer SSE, got %q err=%v", line, err)
	}

	// 7. Host approves guest -> peer SSE receives approval_resolved
	appResp, err := http.Post(ts.URL+"/api/office/approve-device", "application/json",
		strings.NewReader(`{"deviceId":"dev_guest_1","approved":true}`))
	if err != nil {
		t.Fatal(err)
	}
	_ = appResp.Body.Close()
	if appResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on approve-device, got %d", appResp.StatusCode)
	}

	peerEv, peerData := readNextSSEEvent(t, peerReader, 2*time.Second)
	if peerEv != "approval_resolved" || !strings.Contains(peerData, `"approved":true`) || !strings.Contains(peerData, `"deviceId":"dev_guest_1"`) {
		t.Fatalf("expected approval_resolved event, got %q %q", peerEv, peerData)
	}
}

func readNextSSEEvent(t *testing.T, r *bufio.Reader, timeout time.Duration) (string, string) {
	t.Helper()
	type res struct {
		name string
		data string
		err  error
	}
	ch := make(chan res, 1)
	go func() {
		var name, data string
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				ch <- res{err: err}
				return
			}
			line = strings.TrimRight(line, "\r\n")
			if line == "" {
				if name != "" || data != "" {
					ch <- res{name: name, data: data}
					return
				}
				continue
			}
			if strings.HasPrefix(line, "event:") {
				name = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			} else if strings.HasPrefix(line, "data:") {
				data = strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			}
		}
	}()
	select {
	case out := <-ch:
		if out.err != nil {
			t.Fatalf("SSE read error: %v", out.err)
		}
		return out.name, out.data
	case <-time.After(timeout):
		t.Fatalf("timed out waiting for SSE event")
		return "", ""
	}
}

func TestUpdateApplyRestart(t *testing.T) {
	// 1. No updater configured -> 503
	apiNoUpd, _, _ := newTestHostServer(t)
	req := httptest.NewRequest(http.MethodPost, "/api/update/apply-restart", strings.NewReader(`{}`))
	req.RemoteAddr = "127.0.0.1:50000"
	rec := httptest.NewRecorder()
	apiNoUpd.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when updater nil, got %d", rec.Code)
	}

	// 2. Updater disabled -> 400
	upd := updater.New("1.5.0", false)
	apiDisabled, _, _ := newTestHostServer(t, Options{Updater: upd})
	req2 := httptest.NewRequest(http.MethodPost, "/api/update/apply-restart", strings.NewReader(`{}`))
	req2.RemoteAddr = "127.0.0.1:50000"
	rec2 := httptest.NewRecorder()
	apiDisabled.Handler().ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 when updater disabled, got %d", rec2.Code)
	}

	// 3. Updater enabled but not ready -> 409
	updReady := updater.New("1.5.0", true)
	updReady.SetStatusForTest(updater.Status{Status: "up_to_date", Enabled: true, CurrentVersion: "1.5.0"})
	var restarted atomic.Bool
	restartedCh := make(chan struct{}, 1)
	api, _, _ := newTestHostServer(t, Options{
		Updater: updReady,
		OnRestart: func() error {
			restarted.Store(true)
			restartedCh <- struct{}{}
			return nil
		},
	})
	req3 := httptest.NewRequest(http.MethodPost, "/api/update/apply-restart", strings.NewReader(`{}`))
	req3.RemoteAddr = "127.0.0.1:50000"
	rec3 := httptest.NewRecorder()
	api.Handler().ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusConflict {
		t.Fatalf("expected 409 when update not ready, got %d", rec3.Code)
	}

	// 4. Updater ready -> 200 and triggers OnRestart; duplicate call returns 409
	updReady.SetStatusForTest(updater.Status{
		Status:            "ready",
		Enabled:           true,
		CurrentVersion:    "1.5.0",
		DownloadedVersion: "1.6.0",
	})
	req4 := httptest.NewRequest(http.MethodPost, "/api/update/apply-restart", strings.NewReader(`{}`))
	req4.RemoteAddr = "127.0.0.1:50000"
	rec4 := httptest.NewRecorder()
	api.Handler().ServeHTTP(rec4, req4)
	if rec4.Code != http.StatusOK {
		t.Fatalf("expected 200 when ready, got %d: %s", rec4.Code, rec4.Body.String())
	}

	reqDup := httptest.NewRequest(http.MethodPost, "/api/update/apply-restart", strings.NewReader(`{}`))
	reqDup.RemoteAddr = "127.0.0.1:50000"
	recDup := httptest.NewRecorder()
	api.Handler().ServeHTTP(recDup, reqDup)
	if recDup.Code != http.StatusConflict {
		t.Fatalf("expected 409 on duplicate apply-restart, got %d", recDup.Code)
	}

	select {
	case <-restartedCh:
	case <-time.After(1 * time.Second):
		t.Fatalf("expected OnRestart callback to fire")
	}
	if !restarted.Load() {
		t.Fatalf("expected restarted flag to be true")
	}
}

func TestVaultDestinationSwitchAndValidation(t *testing.T) {
	api, origDir, _ := newTestHostServer(t)

	// Traversal rejected
	travReq := httptest.NewRequest(http.MethodPost, "/api/vault/destination", strings.NewReader(`{"destination":"../etc"}`))
	travReq.RemoteAddr = "127.0.0.1:50000"
	travRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(travRec, travReq)
	if travRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for traversal destination, got %d", travRec.Code)
	}

	// Non-existent directory rejected
	missReq := httptest.NewRequest(http.MethodPost, "/api/vault/destination", strings.NewReader(`{"destination":"`+filepath.ToSlash(filepath.Join(origDir, "nope"))+`"}`))
	missReq.RemoteAddr = "127.0.0.1:50000"
	missRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(missRec, missReq)
	if missRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing destination, got %d", missRec.Code)
	}

	// Regular file rejected
	filePath := filepath.Join(origDir, "not-a-dir.txt")
	if err := os.WriteFile(filePath, []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	fileReq := httptest.NewRequest(http.MethodPost, "/api/vault/destination", strings.NewReader(`{"destination":"`+filepath.ToSlash(filePath)+`"}`))
	fileReq.RemoteAddr = "127.0.0.1:50000"
	fileRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(fileRec, fileReq)
	if fileRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for file destination, got %d", fileRec.Code)
	}

	// Symlink rejected
	newDir := t.TempDir()
	linkPath := filepath.Join(origDir, "sym-dir")
	if err := os.Symlink(newDir, linkPath); err == nil {
		symReq := httptest.NewRequest(http.MethodPost, "/api/vault/destination", strings.NewReader(`{"destination":"`+filepath.ToSlash(linkPath)+`"}`))
		symReq.RemoteAddr = "127.0.0.1:50000"
		symRec := httptest.NewRecorder()
		api.Handler().ServeHTTP(symRec, symReq)
		if symRec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for symlink destination, got %d", symRec.Code)
		}
	}

	// Valid switch succeeds and updates GET /api/info and GET /api/files
	if err := os.WriteFile(filepath.Join(newDir, "switched.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(map[string]string{"destination": newDir})
	swReq := httptest.NewRequest(http.MethodPost, "/api/vault/destination", strings.NewReader(string(payload)))
	swReq.RemoteAddr = "127.0.0.1:50000"
	swRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(swRec, swReq)
	if swRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid destination switch, got %d: %s", swRec.Code, swRec.Body.String())
	}

	infoReq := httptest.NewRequest(http.MethodGet, "/api/info", nil)
	infoReq.RemoteAddr = "127.0.0.1:50000"
	infoRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(infoRec, infoReq)
	var infoResp struct {
		DownloadsDir string `json:"downloadsDir"`
	}
	if err := json.NewDecoder(infoRec.Body).Decode(&infoResp); err != nil {
		t.Fatal(err)
	}
	if infoResp.DownloadsDir != newDir {
		t.Fatalf("expected downloadsDir %q, got %q", newDir, infoResp.DownloadsDir)
	}

	filesReq := httptest.NewRequest(http.MethodGet, "/api/files", nil)
	filesReq.RemoteAddr = "127.0.0.1:50000"
	filesRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(filesRec, filesReq)
	if !strings.Contains(filesRec.Body.String(), "switched.txt") {
		t.Fatalf("expected switched.txt in new vault listing, got %s", filesRec.Body.String())
	}
}

func TestOpenInFinderValidationAndCommandInvocation(t *testing.T) {
	var mu sync.Mutex
	var gotName string
	var gotArgs []string
	api, uploadsDir, _ := newTestHostServer(t, Options{
		ExecCommand: func(name string, args ...string) error {
			mu.Lock()
			defer mu.Unlock()
			gotName = name
			gotArgs = append([]string(nil), args...)
			return nil
		},
	})

	if err := os.WriteFile(filepath.Join(uploadsDir, "report.pdf"), []byte("pdf"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Traversal blocked with 403
	travReq := httptest.NewRequest(http.MethodPost, "/api/open-in-finder", strings.NewReader(`{"filename":"../../etc/passwd"}`))
	travReq.RemoteAddr = "127.0.0.1:50000"
	travRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(travRec, travReq)
	if travRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for traversal filename, got %d", travRec.Code)
	}

	// Missing file -> 404
	missReq := httptest.NewRequest(http.MethodPost, "/api/open-in-finder", strings.NewReader(`{"filename":"missing.txt"}`))
	missReq.RemoteAddr = "127.0.0.1:50000"
	missRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(missRec, missReq)
	if missRec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for missing file, got %d", missRec.Code)
	}

	// Valid file invokes OS command with explicit args
	okReq := httptest.NewRequest(http.MethodPost, "/api/open-in-finder", strings.NewReader(`{"filename":"report.pdf"}`))
	okReq.RemoteAddr = "127.0.0.1:50000"
	okRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(okRec, okReq)
	if okRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid file reveal, got %d: %s", okRec.Code, okRec.Body.String())
	}
	mu.Lock()
	defer mu.Unlock()
	if gotName == "" || len(gotArgs) == 0 {
		t.Fatalf("expected OS file manager command to be invoked, got name=%q args=%v", gotName, gotArgs)
	}
}

func TestNetworkSettingsDiagnosticsAndOpenFirewall(t *testing.T) {
	api, _, _ := newTestHostServer(t, Options{HTTPSPort: 5443, TLSFingerprint: "AA:BB:CC"})

	// 1. GET /api/network-settings
	nsReq := httptest.NewRequest(http.MethodGet, "/api/network-settings", nil)
	nsReq.RemoteAddr = "127.0.0.1:50000"
	nsRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(nsRec, nsReq)
	if nsRec.Code != http.StatusOK {
		t.Fatalf("expected 200 from network-settings, got %d", nsRec.Code)
	}
	var nsResp struct {
		NetworkSettings struct {
			HTTPPort     int  `json:"httpPort"`
			HTTPSEnabled bool `json:"httpsEnabled"`
			HTTPSPort    int  `json:"httpsPort"`
		} `json:"networkSettings"`
		ActiveRuntime struct {
			HTTPPort     int  `json:"httpPort"`
			HTTPSEnabled bool `json:"httpsEnabled"`
			HTTPSPort    *int `json:"httpsPort"`
		} `json:"activeRuntime"`
		Preview struct {
			PrimaryIP string `json:"primaryIp"`
			AllIPs    []any  `json:"allIps"`
		} `json:"preview"`
	}
	if err := json.NewDecoder(nsRec.Body).Decode(&nsResp); err != nil {
		t.Fatal(err)
	}
	if nsResp.NetworkSettings.HTTPPort != 5050 || !nsResp.NetworkSettings.HTTPSEnabled || nsResp.ActiveRuntime.HTTPSPort == nil || *nsResp.ActiveRuntime.HTTPSPort != 5443 {
		t.Fatalf("unexpected network-settings payload: %+v", nsResp)
	}

	// 2. GET /api/network-settings/autostart
	autoReq := httptest.NewRequest(http.MethodGet, "/api/network-settings/autostart", nil)
	autoReq.RemoteAddr = "127.0.0.1:50000"
	autoRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(autoRec, autoReq)
	if autoRec.Code != http.StatusOK {
		t.Fatalf("expected 200 from autostart, got %d", autoRec.Code)
	}
	var autoResp struct {
		Enabled   bool `json:"enabled"`
		Supported bool `json:"supported"`
	}
	if err := json.NewDecoder(autoRec.Body).Decode(&autoResp); err != nil {
		t.Fatal(err)
	}
	if autoResp.Enabled || autoResp.Supported {
		t.Fatalf("expected clean supported=false autostart response, got %+v", autoResp)
	}

	// 3. GET /api/diagnostics (host succeeds; unauthenticated peer blocked when Office Mode enabled)
	diagReq := httptest.NewRequest(http.MethodGet, "/api/diagnostics", nil)
	diagReq.RemoteAddr = "127.0.0.1:50000"
	diagRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(diagRec, diagReq)
	if diagRec.Code != http.StatusOK {
		t.Fatalf("expected 200 from diagnostics, got %d", diagRec.Code)
	}
	var diagResp struct {
		OK       bool   `json:"ok"`
		Hostname string `json:"hostname"`
		IsHost   bool   `json:"isHost"`
		Ports    struct {
			HTTP  int  `json:"http"`
			HTTPS *int `json:"https"`
		} `json:"ports"`
		Firewall struct {
			HostOS   string         `json:"hostOs"`
			Commands map[string]any `json:"commands"`
		} `json:"firewall"`
	}
	if err := json.NewDecoder(diagRec.Body).Decode(&diagResp); err != nil {
		t.Fatal(err)
	}
	if !diagResp.OK || !diagResp.IsHost || diagResp.Ports.HTTP != 5050 || diagResp.Ports.HTTPS == nil || *diagResp.Ports.HTTPS != 5443 || len(diagResp.Firewall.Commands) != 3 {
		t.Fatalf("unexpected diagnostics payload: %+v", diagResp)
	}

	api.sec.ConfigureOffice(true, false, "4321")
	peerDiagReq := httptest.NewRequest(http.MethodGet, "/api/diagnostics", nil)
	peerDiagReq.RemoteAddr = "192.168.1.99:50000"
	peerDiagRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(peerDiagRec, peerDiagReq)
	if peerDiagRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated peer on /api/diagnostics, got %d", peerDiagRec.Code)
	}

	// 4. POST /api/diagnostics/open-firewall
	fwReq := httptest.NewRequest(http.MethodPost, "/api/diagnostics/open-firewall", nil)
	fwReq.RemoteAddr = "127.0.0.1:50000"
	fwRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(fwRec, fwReq)
	if fwRec.Code != http.StatusOK {
		t.Fatalf("expected 200 from open-firewall, got %d: %s", fwRec.Code, fwRec.Body.String())
	}
	var fwResp struct {
		OK        bool   `json:"ok"`
		Supported bool   `json:"supported"`
		Platform  string `json:"platform"`
	}
	if err := json.NewDecoder(fwRec.Body).Decode(&fwResp); err != nil {
		t.Fatal(err)
	}
	if !fwResp.OK {
		t.Fatalf("expected ok=true from open-firewall, got %+v", fwResp)
	}
	if runtime.GOOS == "linux" && fwResp.Supported {
		t.Fatalf("expected supported=false on linux open-firewall, got %+v", fwResp)
	}
}

func TestUnmatchedAPIReturns501FeatureUnavailable(t *testing.T) {
	api, _, _ := newTestHostServer(t)

	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/nonexistent-route"},
		{http.MethodPost, "/api/nonexistent-route"},
		{http.MethodGet, "/api"},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		req.RemoteAddr = "127.0.0.1:50000"
		rec := httptest.NewRecorder()
		api.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusNotImplemented {
			t.Errorf("%s %s: expected 501, got %d", tc.method, tc.path, rec.Code)
		}
		var body map[string]string
		if err := json.NewDecoder(rec.Body).Decode(&body); err != nil {
			t.Fatalf("%s %s: decode JSON: %v", tc.method, tc.path, err)
		}
		if body["code"] != "FEATURE_UNAVAILABLE" || body["error"] != "This action is not available on this server." {
			t.Errorf("%s %s: unexpected body %+v", tc.method, tc.path, body)
		}
		if strings.Contains(strings.ToLower(body["error"]), "go server") {
			t.Errorf("%s %s: developer jargon leaked in error: %q", tc.method, tc.path, body["error"])
		}
	}
}
