package httpapi

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func newPhase4TestServer(t *testing.T) (*httptest.Server, string, string, *security.Manager) {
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
	sec := security.New()
	sh := share.New()
	hb := hub.New(st, cs)
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "1.2.0"}
	info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host-mac", LocalHostname: "host-mac.local", OSDisplay: "macOS", IsMac: true}
	srv := httptest.NewServer(New(cfg, store, info, Options{State: st, Clips: cs, Hub: hb, Uploads: mgr, Security: sec, Shares: sh}).Handler())
	t.Cleanup(srv.Close)
	return srv, upDir, dataDir, sec
}

func makeAbenc2Fixture(metaCipherLen int) []byte {
	hdr := make([]byte, share.ABENC2FixedPrefixLen+metaCipherLen+64)
	copy(hdr[0:6], []byte("ABENC2"))
	binary.BigEndian.PutUint32(hdr[share.ABENC2HeaderBytes:share.ABENC2FixedPrefixLen], uint32(metaCipherLen))
	for i := share.ABENC2FixedPrefixLen; i < len(hdr); i++ {
		hdr[i] = byte(i & 0xff)
	}
	return hdr
}

func TestOfficePINApprovalPairingCodeAndPersistence(t *testing.T) {
	srv, _, dataDir, _ := newPhase4TestServer(t)

	// Host enables Office Security with PIN + approval required.
	cfgRes, _ := http.Post(srv.URL+"/api/office/configure", "application/json", strings.NewReader(`{"enabled":true,"requireApproval":true,"pin":"4829"}`))
	cfgRes.Body.Close()
	if cfgRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 configure, got %d", cfgRes.StatusCode)
	}

	// Non-host peer gets 401 on /api/files.
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files", nil)
	req.Header.Set("X-Airbridge-Simulated-Peer", "1")
	res, _ := http.DefaultClient.Do(req)
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without PIN, got %d", res.StatusCode)
	}

	// Wrong PIN fails with 401.
	badPin, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"0000"}`))
	badPin.Header.Set("Content-Type", "application/json")
	badPin.Header.Set("X-Airbridge-Simulated-Peer", "1")
	badRes, _ := http.DefaultClient.Do(badPin)
	badRes.Body.Close()
	if badRes.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 wrong PIN, got %d", badRes.StatusCode)
	}

	// Right PIN returns 202 pending approval + session cookie.
	okPin, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","name":"iPad"}`))
	okPin.Header.Set("Content-Type", "application/json")
	okPin.Header.Set("X-Airbridge-Simulated-Peer", "1")
	okPin.Header.Set("X-Device-Id", "dev_ipad")
	okRes, _ := http.DefaultClient.Do(okPin)
	cookies := okRes.Cookies()
	okRes.Body.Close()
	if okRes.StatusCode != http.StatusAccepted || len(cookies) == 0 {
		t.Fatalf("expected 202 pending + cookie, got %d cookies=%d", okRes.StatusCode, len(cookies))
	}

	// Still blocked (403) until host approves.
	waitReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files", nil)
	waitReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	waitReq.Header.Set("X-Device-Id", "dev_ipad")
	for _, c := range cookies {
		waitReq.AddCookie(c)
	}
	waitRes, _ := http.DefaultClient.Do(waitReq)
	waitRes.Body.Close()
	if waitRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 while pending approval, got %d", waitRes.StatusCode)
	}

	// Host approves device -> now 200.
	appRes, _ := http.Post(srv.URL+"/api/office/approve-device", "application/json", strings.NewReader(`{"deviceId":"dev_ipad","approve":true}`))
	appRes.Body.Close()
	if appRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 approve, got %d", appRes.StatusCode)
	}
	afterReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files", nil)
	afterReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	afterReq.Header.Set("X-Device-Id", "dev_ipad")
	for _, c := range cookies {
		afterReq.AddCookie(c)
	}
	afterRes, _ := http.DefaultClient.Do(afterReq)
	afterRes.Body.Close()
	if afterRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 after approval, got %d", afterRes.StatusCode)
	}

	// Verify state.json persisted office config + approved device.
	snap, ok, err := persist.Load(dataDir)
	if err != nil || !ok || !snap.OfficeSecurity.Enabled || len(snap.ApprovedDevices) != 1 {
		t.Fatalf("unexpected persisted state: ok=%v err=%v snap=%#v", ok, err, snap)
	}

	// Single-use 6-digit pairing code works once and rejects reuse.
	codeRes, _ := http.Post(srv.URL+"/api/office/pairing-code", "application/json", nil)
	var codeOut struct {
		Code string `json:"code"`
	}
	_ = json.NewDecoder(codeRes.Body).Decode(&codeOut)
	codeRes.Body.Close()
	r1, _ := http.Post(srv.URL+"/api/office/redeem-code", "application/json", strings.NewReader(`{"code":"`+codeOut.Code+`"}`))
	r1.Body.Close()
	r2, _ := http.Post(srv.URL+"/api/office/redeem-code", "application/json", strings.NewReader(`{"code":"`+codeOut.Code+`"}`))
	r2.Body.Close()
	if r1.StatusCode != http.StatusOK || r2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("pairing code single-use mismatch: r1=%d r2=%d", r1.StatusCode, r2.StatusCode)
	}
}

func TestShareEncryptedHeaderDoesNotConsumeQuotaAndDenyMarkerPersists(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)

	// Write valid ABENC2 file and legacy ABENC1 file.
	abenc2 := makeAbenc2Fixture(48)
	_ = os.WriteFile(filepath.Join(upDir, "secret.abenc"), abenc2, 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "legacy.abenc"), []byte("ABENC1legacydata"), 0o644)

	// Create single-use PIN-protected share link for secret.abenc.
	cr, _ := http.Post(srv.URL+"/api/share-links", "application/json", strings.NewReader(`{"path":"secret.abenc","pin":"7777","singleUse":true}`))
	var created struct {
		Link share.Link `json:"link"`
	}
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	if cr.StatusCode != http.StatusCreated {
		t.Fatalf("create share failed: %d", cr.StatusCode)
	}
	tok := created.Link.Token

	// Verify PIN -> obtain accessToken.
	vr, _ := http.Post(srv.URL+"/api/share/"+tok+"/verify", "application/json", strings.NewReader(`{"pin":"7777"}`))
	var vOut struct {
		AccessToken string `json:"accessToken"`
	}
	_ = json.NewDecoder(vr.Body).Decode(&vOut)
	vr.Body.Close()

	// Call encrypted-header 3 times: must return exact prefix and NOT consume single-use quota.
	wantLen := share.ABENC2FixedPrefixLen + 48
	for i := 0; i < 3; i++ {
		hr, err := http.Get(srv.URL + "/api/share/" + tok + "/encrypted-header?access=" + vOut.AccessToken)
		if err != nil {
			t.Fatal(err)
		}
		got, _ := io.ReadAll(hr.Body)
		hr.Body.Close()
		if hr.StatusCode != http.StatusOK || !bytes.Equal(got, abenc2[:wantLen]) {
			t.Fatalf("attempt %d: expected %d prefix bytes, got %d len=%d", i, wantLen, hr.StatusCode, len(got))
		}
	}

	// Single download succeeds, second returns 410 Gone.
	d1, _ := http.Get(srv.URL + "/api/share/" + tok + "/download?access=" + vOut.AccessToken)
	d1.Body.Close()
	d2, _ := http.Get(srv.URL + "/api/share/" + tok + "/download?access=" + vOut.AccessToken)
	d2.Body.Close()
	if d1.StatusCode != http.StatusOK || d2.StatusCode != http.StatusGone {
		t.Fatalf("expected 200 then 410, got %d then %d", d1.StatusCode, d2.StatusCode)
	}

	// Legacy ABENC1 rejected with 415.
	cr2, _ := http.Post(srv.URL+"/api/share-links", "application/json", strings.NewReader(`{"path":"legacy.abenc"}`))
	var created2 struct {
		Link share.Link `json:"link"`
	}
	_ = json.NewDecoder(cr2.Body).Decode(&created2)
	cr2.Body.Close()
	legRes, _ := http.Get(srv.URL + "/api/share/" + created2.Link.Token + "/encrypted-header")
	legRes.Body.Close()
	if legRes.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for legacy ABENC1, got %d", legRes.StatusCode)
	}

	// Targeted-file expiry keeps non-recipients denied after pruning.
	maxDL := 5
	sec.SetTargetedFile("private.txt", security.TargetedMeta{
		RecipientIDs:  []string{"dev_alice"},
		MaxDownloads:  &maxDL,
		DownloadCount: 0,
		ExpiresAt:     time.Now().Add(-time.Second).UnixMilli(),
	})
	if sec.IsPermittedForFile("private.txt", false, "dev_bob") {
		t.Fatal("non-recipient must be denied before prune")
	}
	if n := sec.PruneExpiredTargeted(time.Now().UnixMilli()); n != 1 {
		t.Fatalf("expected 1 expired marker, got %d", n)
	}
	if sec.IsPermittedForFile("private.txt", false, "dev_bob") {
		t.Fatal("non-recipient must remain denied after prune")
	}
	if n := sec.PruneExpiredTargeted(time.Now().UnixMilli()); n != 0 {
		t.Fatalf("expected idempotent prune=0, got %d", n)
	}
}

func TestShareCapabilitiesAndUnsupportedModeGating(t *testing.T) {
	srv, upDir, _, _ := newPhase4TestServer(t)
	_ = os.WriteFile(filepath.Join(upDir, "a.txt"), []byte("alpha"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "b.txt"), []byte("beta"), 0o644)

	// 1. /api/info advertises shareCapabilities with all five flags false on Go.
	infoRes, err := http.Get(srv.URL + "/api/info")
	if err != nil {
		t.Fatal(err)
	}
	var infoOut struct {
		ShareCapabilities struct {
			Bundles        *bool `json:"bundles"`
			Receive        *bool `json:"receive"`
			ManualApproval *bool `json:"manualApproval"`
			Preview        *bool `json:"preview"`
			Events         *bool `json:"events"`
		} `json:"shareCapabilities"`
	}
	_ = json.NewDecoder(infoRes.Body).Decode(&infoOut)
	infoRes.Body.Close()
	if infoRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 /api/info, got %d", infoRes.StatusCode)
	}
	caps := infoOut.ShareCapabilities
	if caps.Bundles == nil || *caps.Bundles ||
		caps.Receive == nil || *caps.Receive ||
		caps.ManualApproval == nil || *caps.ManualApproval ||
		caps.Preview == nil || *caps.Preview ||
		caps.Events == nil || *caps.Events {
		t.Fatalf("expected all 5 shareCapabilities flags to be explicitly false, got %#v", caps)
	}

	// 2. Multi-file paths array -> 501 SHARE_BUNDLE_UNSUPPORTED and creates no link.
	cases := []struct {
		name     string
		body     string
		wantCode string
	}{
		{
			name:     "multi-file bundle",
			body:     `{"mode":"send","paths":["a.txt","b.txt"]}`,
			wantCode: "SHARE_BUNDLE_UNSUPPORTED",
		},
		{
			name:     "receive mode",
			body:     `{"mode":"receive"}`,
			wantCode: "SHARE_RECEIVE_UNSUPPORTED",
		},
		{
			name:     "manual approval on create",
			body:     `{"mode":"send","path":"a.txt","autoAccept":false}`,
			wantCode: "SHARE_MANUAL_APPROVAL_UNSUPPORTED",
		},
	}
	for _, tc := range cases {
		res, err := http.Post(srv.URL+"/api/share-links", "application/json", strings.NewReader(tc.body))
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		var errOut struct {
			Error     string `json:"error"`
			ErrorCode string `json:"errorCode"`
		}
		_ = json.NewDecoder(res.Body).Decode(&errOut)
		res.Body.Close()
		if res.StatusCode != http.StatusNotImplemented {
			t.Fatalf("%s: expected 501, got %d (%+v)", tc.name, res.StatusCode, errOut)
		}
		if errOut.ErrorCode != tc.wantCode {
			t.Fatalf("%s: expected errorCode %q, got %q", tc.name, tc.wantCode, errOut.ErrorCode)
		}
	}

	// Ensure none of the rejected requests created partial records.
	listRes, _ := http.Get(srv.URL + "/api/share-links")
	var listOut struct {
		Links []map[string]any `json:"links"`
	}
	_ = json.NewDecoder(listRes.Body).Decode(&listOut)
	listRes.Body.Close()
	if len(listOut.Links) != 0 {
		t.Fatalf("expected 0 links after rejected creates, got %d", len(listOut.Links))
	}

	// 3. Valid single-item send link succeeds, and PATCH autoAccept:false returns 501 without modifying link.
	cr, _ := http.Post(srv.URL+"/api/share-links", "application/json", strings.NewReader(`{"mode":"send","path":"a.txt","autoAccept":true}`))
	var created struct {
		ID         string `json:"id"`
		AutoAccept bool   `json:"autoAccept"`
	}
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	if cr.StatusCode != http.StatusCreated || !created.AutoAccept {
		t.Fatalf("expected 201 single-item send link, got %d (%+v)", cr.StatusCode, created)
	}

	patchReq, _ := http.NewRequest(http.MethodPatch, srv.URL+"/api/share-links/"+created.ID, strings.NewReader(`{"autoAccept":false}`))
	patchReq.Header.Set("Content-Type", "application/json")
	patchRes, err := http.DefaultClient.Do(patchReq)
	if err != nil {
		t.Fatal(err)
	}
	var patchErr struct {
		ErrorCode string `json:"errorCode"`
	}
	_ = json.NewDecoder(patchRes.Body).Decode(&patchErr)
	patchRes.Body.Close()
	if patchRes.StatusCode != http.StatusNotImplemented || patchErr.ErrorCode != "SHARE_MANUAL_APPROVAL_UNSUPPORTED" {
		t.Fatalf("expected 501 SHARE_MANUAL_APPROVAL_UNSUPPORTED on PATCH, got %d (%+v)", patchRes.StatusCode, patchErr)
	}
}

func TestShareListFilteringAndPersistenceAcrossRestart(t *testing.T) {
	base := t.TempDir()
	upDir := filepath.Join(base, "uploads")
	dataDir := filepath.Join(base, "data")
	if err := os.MkdirAll(upDir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(upDir, "alpha.txt"), []byte("alpha-data"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "beta.txt"), []byte("beta-data"), 0o644)

	startServer := func(restore bool) *httptest.Server {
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
		sec := security.New()
		sh := share.New()
		if restore {
			snap, ok, err := persist.Load(dataDir)
			if err != nil || !ok {
				t.Fatalf("expected persisted state on restart: ok=%v err=%v", ok, err)
			}
			sh.Restore(snap.ShareLinks)
		}
		hb := hub.New(st, cs)
		cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "1.2.0"}
		info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host-mac", LocalHostname: "host-mac.local", OSDisplay: "macOS", IsMac: true}
		srv := httptest.NewServer(New(cfg, store, info, Options{State: st, Clips: cs, Hub: hb, Uploads: mgr, Security: sec, Shares: sh}).Handler())
		t.Cleanup(srv.Close)
		return srv
	}

	srv1 := startServer(false)

	// Create two links for different files, one with PIN + expiry + maxDownloads.
	cr1, _ := http.Post(srv1.URL+"/api/share-links", "application/json", strings.NewReader(`{"path":"alpha.txt","pin":"2468","requirePin":true,"maxDownloads":3,"expiresIn":"24h"}`))
	var link1 struct {
		ID        string `json:"id"`
		Token     string `json:"token"`
		ExpiresAt int64  `json:"expiresAt"`
		PIN       string `json:"pin"`
	}
	_ = json.NewDecoder(cr1.Body).Decode(&link1)
	cr1.Body.Close()
	if cr1.StatusCode != http.StatusCreated || link1.PIN != "2468" || link1.ExpiresAt == 0 {
		t.Fatalf("unexpected link1 create response: %d %+v", cr1.StatusCode, link1)
	}

	cr2, _ := http.Post(srv1.URL+"/api/share-links", "application/json", strings.NewReader(`{"path":"beta.txt","expiresIn":"1h"}`))
	var link2 struct {
		ID string `json:"id"`
	}
	_ = json.NewDecoder(cr2.Body).Decode(&link2)
	cr2.Body.Close()
	if cr2.StatusCode != http.StatusCreated {
		t.Fatalf("unexpected link2 create response: %d", cr2.StatusCode)
	}

	// Verify list filtering by path and mode.
	listAlpha, _ := http.Get(srv1.URL + "/api/share-links?path=alpha.txt&mode=send")
	var alphaOut struct {
		Links []struct {
			ID   string `json:"id"`
			Path string `json:"path"`
		} `json:"links"`
	}
	_ = json.NewDecoder(listAlpha.Body).Decode(&alphaOut)
	listAlpha.Body.Close()
	if len(alphaOut.Links) != 1 || alphaOut.Links[0].ID != link1.ID || alphaOut.Links[0].Path != "alpha.txt" {
		t.Fatalf("expected only alpha.txt link, got %+v", alphaOut.Links)
	}

	listRecv, _ := http.Get(srv1.URL + "/api/share-links?mode=receive")
	var recvOut struct {
		Links []map[string]any `json:"links"`
	}
	_ = json.NewDecoder(listRecv.Body).Decode(&recvOut)
	listRecv.Body.Close()
	if len(recvOut.Links) != 0 {
		t.Fatalf("expected 0 receive links, got %d", len(recvOut.Links))
	}

	// Verify PIN and perform one download on link1 so downloadCount=1 is persisted.
	vr, _ := http.Post(srv1.URL+"/api/share/"+link1.Token+"/verify", "application/json", strings.NewReader(`{"pin":"2468"}`))
	var vOut struct {
		AccessToken string `json:"accessToken"`
	}
	_ = json.NewDecoder(vr.Body).Decode(&vOut)
	vr.Body.Close()
	if vr.StatusCode != http.StatusOK || vOut.AccessToken == "" {
		t.Fatalf("expected PIN verify ok, got %d", vr.StatusCode)
	}
	dlRes, _ := http.Get(srv1.URL + "/api/share/" + link1.Token + "/download?access=" + vOut.AccessToken)
	dlBody, _ := io.ReadAll(dlRes.Body)
	dlRes.Body.Close()
	if dlRes.StatusCode != http.StatusOK || string(dlBody) != "alpha-data" {
		t.Fatalf("expected download 200 alpha-data, got %d %q", dlRes.StatusCode, string(dlBody))
	}

	// Verify state.json exists with 0600 permissions.
	stInfo, err := os.Stat(persist.StatePath(dataDir))
	if err != nil {
		t.Fatalf("expected state.json to exist: %v", err)
	}
	if perm := stInfo.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected state.json perm 0600, got %o", perm)
	}

	// Restart server from persisted state.json.
	srv1.Close()
	srv2 := startServer(true)

	// Verify restored link1 preserves PIN, expiresAt, downloadCount, and list filtering.
	getRes, _ := http.Get(srv2.URL + "/api/share-links?path=alpha.txt&mode=send")
	var restoredOut struct {
		Links []struct {
			ID            string `json:"id"`
			PIN           string `json:"pin"`
			ExpiresAt     int64  `json:"expiresAt"`
			DownloadCount int    `json:"downloadCount"`
			MaxDownloads  int    `json:"maxDownloads"`
		} `json:"links"`
	}
	_ = json.NewDecoder(getRes.Body).Decode(&restoredOut)
	getRes.Body.Close()
	if len(restoredOut.Links) != 1 {
		t.Fatalf("expected 1 restored alpha.txt link, got %d", len(restoredOut.Links))
	}
	got := restoredOut.Links[0]
	if got.ID != link1.ID || got.PIN != "2468" || got.ExpiresAt != link1.ExpiresAt || got.DownloadCount != 1 || got.MaxDownloads != 3 {
		t.Fatalf("restored link mismatch: got %+v, want id=%s pin=2468 exp=%d dl=1 max=3", got, link1.ID, link1.ExpiresAt)
	}

	// PIN verification must still work against restored link1.
	vr2, _ := http.Post(srv2.URL+"/api/share/"+link1.Token+"/verify", "application/json", strings.NewReader(`{"pin":"2468"}`))
	vr2.Body.Close()
	if vr2.StatusCode != http.StatusOK {
		t.Fatalf("expected PIN verify 200 after restart, got %d", vr2.StatusCode)
	}
	vrBad, _ := http.Post(srv2.URL+"/api/share/"+link1.Token+"/verify", "application/json", strings.NewReader(`{"pin":"0000"}`))
	vrBad.Body.Close()
	if vrBad.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected bad PIN 401 after restart, got %d", vrBad.StatusCode)
	}

	// Deleting link2 persists the deletion across restart.
	delReq, _ := http.NewRequest(http.MethodDelete, srv2.URL+"/api/share-links/"+link2.ID, nil)
	delRes, _ := http.DefaultClient.Do(delReq)
	delRes.Body.Close()
	if delRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 delete, got %d", delRes.StatusCode)
	}
	snap, ok, err := persist.Load(dataDir)
	if err != nil || !ok || len(snap.ShareLinks) != 1 || snap.ShareLinks[0].ID != link1.ID {
		t.Fatalf("expected only link1 in persisted snapshot after delete, got ok=%v err=%v links=%+v", ok, err, snap.ShareLinks)
	}
}
