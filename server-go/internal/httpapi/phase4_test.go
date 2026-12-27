package httpapi

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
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

func dialTestWSWithHeaders(t *testing.T, serverURL, query string, headers map[string]string) *testWSClient {
	t.Helper()
	u, err := url.Parse(serverURL)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := net.DialTimeout("tcp", u.Host, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	keyBytes := make([]byte, 16)
	_, _ = rand.Read(keyBytes)
	key := base64.StdEncoding.EncodeToString(keyBytes)

	var sb strings.Builder
	fmt.Fprintf(&sb, "GET /%s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n", query, u.Host, key)
	for k, v := range headers {
		fmt.Fprintf(&sb, "%s: %s\r\n", k, v)
	}
	sb.WriteString("\r\n")
	if _, err := conn.Write([]byte(sb.String())); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101, got %d", resp.StatusCode)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return &testWSClient{conn: conn, br: br}
}

func tryReadJSONWithTimeout(c *testWSClient, timeout time.Duration) (map[string]any, error) {
	_ = c.conn.SetReadDeadline(time.Now().Add(timeout))
	var hdr [2]byte
	if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
		return nil, err
	}
	l := uint64(hdr[1] & 0x7F)
	switch l {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return nil, err
		}
		l = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return nil, err
		}
		l = binary.BigEndian.Uint64(ext[:])
	}
	payload := make([]byte, l)
	if _, err := io.ReadFull(c.br, payload); err != nil {
		return nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(payload, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func TestOfficeVerifyPINUsesDeviceNameAndFallbacks(t *testing.T) {
	srv, _, _, sec := newPhase4TestServer(t)

	cfgRes, _ := http.Post(srv.URL+"/api/office/configure", "application/json", strings.NewReader(`{"enabled":true,"requireApproval":true,"pin":"4829"}`))
	cfgRes.Body.Close()

	// 1. Frontend contract: { pin, deviceId, deviceName } without x-device-id header.
	req1, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","deviceId":"dev_phone","deviceName":"Alice iPhone"}`))
	req1.Header.Set("Content-Type", "application/json")
	req1.Header.Set("X-Airbridge-Simulated-Peer", "1")
	res1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	res1.Body.Close()
	if res1.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202, got %d", res1.StatusCode)
	}

	// 2. Legacy fallback: { pin, deviceId, name }.
	req2, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","deviceId":"dev_tab","name":"Bob iPad"}`))
	req2.Header.Set("Content-Type", "application/json")
	req2.Header.Set("X-Airbridge-Simulated-Peer", "1")
	res2, _ := http.DefaultClient.Do(req2)
	res2.Body.Close()
	if res2.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202, got %d", res2.StatusCode)
	}

	// 3. Default fallback: neither deviceName nor name -> "LAN Device".
	req3, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","deviceId":"dev_anon"}`))
	req3.Header.Set("Content-Type", "application/json")
	req3.Header.Set("X-Airbridge-Simulated-Peer", "1")
	res3, _ := http.DefaultClient.Do(req3)
	res3.Body.Close()
	if res3.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202, got %d", res3.StatusCode)
	}

	byID := map[string]string{}
	for _, p := range sec.PendingList() {
		byID[p.ID] = p.Name
	}
	if byID["dev_phone"] != "Alice iPhone" {
		t.Fatalf("expected Alice iPhone in pending queue, got %#v", byID)
	}
	if byID["dev_tab"] != "Bob iPad" {
		t.Fatalf("expected Bob iPad fallback in pending queue, got %#v", byID)
	}
	if byID["dev_anon"] != "LAN Device" {
		t.Fatalf("expected LAN Device default in pending queue, got %#v", byID)
	}
}

func TestOfficeSecurityUpdateDowngradesPeerAndWSAuthenticate(t *testing.T) {
	srv, _, _, sec := newPhase4TestServer(t)

	// Connect host and simulated peer while Office Mode is initially disabled.
	hostWS := dialTestWS(t, srv.URL, "ws?id=host_dev")
	if m := hostWS.readJSON(t); m["type"] != "init" {
		t.Fatalf("host expected init, got %v", m["type"])
	}
	_ = hostWS.readJSON(t) // devices_update

	peerWS := dialTestWSWithHeaders(t, srv.URL, "ws?id=peer_dev", map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
	})
	if m := peerWS.readJSON(t); m["type"] != "init" {
		t.Fatalf("peer expected init, got %v", m["type"])
	}
	_ = peerWS.readJSON(t) // devices_update
	_ = hostWS.readJSON(t) // devices_update with peer_dev

	// Host enables Office Mode with PIN 4829.
	cfgRes, err := http.Post(srv.URL+"/api/office/configure", "application/json", strings.NewReader(`{"enabled":true,"requireApproval":false,"pin":"4829"}`))
	if err != nil {
		t.Fatal(err)
	}
	cfgRes.Body.Close()

	// Host receives office_security_updated with reauthenticate: true AND PIN.
	hostSecMsg := hostWS.readJSON(t)
	if hostSecMsg["type"] != "office_security_updated" || hostSecMsg["reauthenticate"] != true {
		t.Fatalf("host expected office_security_updated with reauthenticate=true, got %#v", hostSecMsg)
	}
	hostSecObj, _ := hostSecMsg["officeSecurity"].(map[string]any)
	if hostSecObj["pin"] != "4829" {
		t.Fatalf("host expected pin 4829, got %#v", hostSecObj)
	}

	// Peer receives office_security_updated with reauthenticate: true and NO PIN, followed by auth_required.
	peerSecMsg := peerWS.readJSON(t)
	if peerSecMsg["type"] != "office_security_updated" || peerSecMsg["reauthenticate"] != true {
		t.Fatalf("peer expected office_security_updated with reauthenticate=true, got %#v", peerSecMsg)
	}
	peerSecObj, _ := peerSecMsg["officeSecurity"].(map[string]any)
	if _, hasPin := peerSecObj["pin"]; hasPin {
		t.Fatalf("peer MUST NOT receive plaintext PIN, got %#v", peerSecObj)
	}
	authReq := peerWS.readJSON(t)
	if authReq["type"] != "auth_required" || authReq["officeSecurity"] != true || authReq["clientId"] != "peer_dev" {
		t.Fatalf("peer expected auth_required, got %#v", authReq)
	}

	// Room broadcasts must NOT reach the unauthenticated peer, while host still receives them.
	clipRes, _ := http.Post(srv.URL+"/api/clipboard", "application/json", strings.NewReader(`{"text":"host-secret-clip"}`))
	clipRes.Body.Close()
	hostClip := hostWS.readJSON(t)
	if hostClip["type"] != "clipboard_sync" {
		t.Fatalf("host expected clipboard_sync, got %#v", hostClip)
	}
	if leaked, err := tryReadJSONWithTimeout(peerWS, 150*time.Millisecond); err == nil {
		t.Fatalf("unauthenticated peer must not receive room events, got %#v", leaked)
	}

	// Non-authenticate messages from unauthenticated peer get auth_required.
	peerWS.writeJSON(t, map[string]any{
		"type":    "clipboard_sync",
		"payload": map[string]any{"text": "unauthorized-clip"},
	})
	gateMsg := peerWS.readJSON(t)
	if gateMsg["type"] != "auth_required" {
		t.Fatalf("expected auth_required for unauthenticated message, got %#v", gateMsg)
	}

	// Mismatched deviceId in authenticate fails with auth_failed.
	peerWS.writeJSON(t, map[string]any{
		"type":     "authenticate",
		"pin":      "4829",
		"deviceId": "other_dev",
	})
	mismatchMsg := peerWS.readJSON(t)
	if mismatchMsg["type"] != "auth_failed" {
		t.Fatalf("expected auth_failed on deviceId mismatch, got %#v", mismatchMsg)
	}

	// Wrong PIN fails with auth_failed.
	peerWS.writeJSON(t, map[string]any{
		"type":     "authenticate",
		"pin":      "0000",
		"deviceId": "peer_dev",
	})
	badPinMsg := peerWS.readJSON(t)
	if badPinMsg["type"] != "auth_failed" {
		t.Fatalf("expected auth_failed on wrong PIN, got %#v", badPinMsg)
	}

	// Valid PIN unlocks the socket and sends init.
	peerWS.writeJSON(t, map[string]any{
		"type":     "authenticate",
		"pin":      "4829",
		"deviceId": "peer_dev",
	})
	unlockedInit := peerWS.readJSON(t)
	if unlockedInit["type"] != "init" || unlockedInit["clientId"] != "peer_dev" {
		t.Fatalf("expected init after valid WS authenticate, got %#v", unlockedInit)
	}
	_ = peerWS.readJSON(t) // devices_update
	_ = hostWS.readJSON(t) // devices_update

	// Unlocked peer receives room broadcasts again.
	clipRes2, _ := http.Post(srv.URL+"/api/clipboard", "application/json", strings.NewReader(`{"text":"after-unlock"}`))
	clipRes2.Body.Close()
	peerClip := peerWS.readJSON(t)
	if peerClip["type"] != "clipboard_sync" {
		t.Fatalf("unlocked peer expected clipboard_sync, got %#v", peerClip)
	}
	_ = hostWS.readJSON(t)

	// Obtain a valid session token, then rotate PIN + enable requireApproval.
	oldTok := sec.SignSessionToken("peer_dev", security.NewSessionID(), sec.OfficeStatus().SessionVersion)
	rotRes, _ := http.Post(srv.URL+"/api/office/configure", "application/json", strings.NewReader(`{"enabled":true,"requireApproval":true,"pin":"9191"}`))
	rotRes.Body.Close()
	_ = hostWS.readJSON(t) // office_security_updated

	peerRot := peerWS.readJSON(t)
	if peerRot["type"] != "office_security_updated" || peerRot["reauthenticate"] != true {
		t.Fatalf("peer expected office_security_updated on PIN rotation, got %#v", peerRot)
	}
	peerRotAuth := peerWS.readJSON(t)
	if peerRotAuth["type"] != "auth_required" || peerRotAuth["requiresApproval"] != true {
		t.Fatalf("peer expected auth_required with requiresApproval=true, got %#v", peerRotAuth)
	}

	// Old session token from prior SessionVersion is rejected.
	peerWS.writeJSON(t, map[string]any{
		"type":     "authenticate",
		"token":    oldTok,
		"deviceId": "peer_dev",
	})
	staleMsg := peerWS.readJSON(t)
	if staleMsg["type"] != "auth_failed" {
		t.Fatalf("expected auth_failed for rotated session token, got %#v", staleMsg)
	}

	// PIN-only authenticate under requireApproval returns pending_approval.
	peerWS.writeJSON(t, map[string]any{
		"type":     "authenticate",
		"pin":      "9191",
		"deviceId": "peer_dev",
	})
	pendMsg := peerWS.readJSON(t)
	if pendMsg["type"] != "pending_approval" {
		t.Fatalf("expected pending_approval without approved session, got %#v", pendMsg)
	}

	// Approved session token unlocks the socket under requireApproval.
	newSid := security.NewSessionID()
	sec.ApproveSession(newSid)
	approvedTok := sec.SignSessionToken("peer_dev", newSid, sec.OfficeStatus().SessionVersion)
	peerWS.writeJSON(t, map[string]any{
		"type":     "authenticate",
		"token":    approvedTok,
		"deviceId": "peer_dev",
	})
	appInit := peerWS.readJSON(t)
	if appInit["type"] != "init" {
		t.Fatalf("expected init with approved session token, got %#v", appInit)
	}

	// Verify rate limiting triggers locked=true after repeated attempts.
	rotRes2, _ := http.Post(srv.URL+"/api/office/configure", "application/json", strings.NewReader(`{"enabled":true,"requireApproval":false,"pin":"7777"}`))
	rotRes2.Body.Close()
	// Drain rotation messages.
	for i := 0; i < 4; i++ {
		msg, err := tryReadJSONWithTimeout(peerWS, 150*time.Millisecond)
		if err != nil {
			break
		}
		if msg["type"] == "auth_required" {
			break
		}
	}
	gotLocked := false
	for i := 0; i < 15; i++ {
		peerWS.writeJSON(t, map[string]any{
			"type":     "authenticate",
			"pin":      "0000",
			"deviceId": "peer_dev",
		})
		resp := peerWS.readJSON(t)
		if resp["type"] == "auth_failed" && resp["locked"] == true {
			gotLocked = true
			break
		}
	}
	if !gotLocked {
		t.Fatalf("expected WS authenticate rate limit to return locked=true")
	}
}
