package httpapi

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"crypto/sha1"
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

	// Right PIN returns 202 pending approval + session cookie + server-assigned deviceId.
	okPin, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","name":"iPad"}`))
	okPin.Header.Set("Content-Type", "application/json")
	okPin.Header.Set("X-Airbridge-Simulated-Peer", "1")
	okPin.Header.Set("X-Device-Id", "dev_ipad")
	okRes, _ := http.DefaultClient.Do(okPin)
	cookies := okRes.Cookies()
	var okBody struct {
		DeviceID string `json:"deviceId"`
	}
	_ = json.NewDecoder(okRes.Body).Decode(&okBody)
	okRes.Body.Close()
	if okRes.StatusCode != http.StatusAccepted || len(cookies) == 0 {
		t.Fatalf("expected 202 pending + cookie, got %d cookies=%d", okRes.StatusCode, len(cookies))
	}
	if okBody.DeviceID == "" || okBody.DeviceID == "dev_ipad" {
		t.Fatalf("expected fresh server-assigned deviceId, got %q", okBody.DeviceID)
	}

	// Still blocked (403) until host approves.
	waitReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files", nil)
	waitReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	waitReq.Header.Set("X-Device-Id", okBody.DeviceID)
	for _, c := range cookies {
		waitReq.AddCookie(c)
	}
	waitRes, _ := http.DefaultClient.Do(waitReq)
	waitRes.Body.Close()
	if waitRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 while pending approval, got %d", waitRes.StatusCode)
	}

	// Host approves device -> now 200.
	appRes, _ := http.Post(srv.URL+"/api/office/approve-device", "application/json", strings.NewReader(`{"deviceId":"`+okBody.DeviceID+`","approve":true}`))
	appRes.Body.Close()
	if appRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 approve, got %d", appRes.StatusCode)
	}
	afterReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files", nil)
	afterReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	afterReq.Header.Set("X-Device-Id", okBody.DeviceID)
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
		_ = conn.Close()
		t.Fatalf("expected 101 Switching Protocols, got %d", resp.StatusCode)
	}
	h := sha1.New()
	_, _ = io.WriteString(h, key+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
	wantAccept := base64.StdEncoding.EncodeToString(h.Sum(nil))
	if got := resp.Header.Get("Sec-WebSocket-Accept"); got != wantAccept {
		_ = conn.Close()
		t.Fatalf("bad accept header: got %q want %q", got, wantAccept)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return &testWSClient{conn: conn, br: br}
}

func cookieHeaderFromSlice(cookies []*http.Cookie) string {
	parts := make([]string, 0, len(cookies))
	for _, c := range cookies {
		parts = append(parts, c.Name+"="+c.Value)
	}
	return strings.Join(parts, "; ")
}

func findCookie(cookies []*http.Cookie, name string) *http.Cookie {
	for _, c := range cookies {
		if c.Name == name {
			return c
		}
	}
	return nil
}

func TestVerifyPINAndRedeemCodeDoNotMintCookieForCallerSuppliedDeviceID(t *testing.T) {
	srv, _, _, sec := newPhase4TestServer(t)

	// 1. Connect victim peer WebSocket with target ID.
	const victimID = "dev_target_marker"
	victimWS := dialTestWSWithHeaders(t, srv.URL, "ws?deviceId="+victimID, map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
	})
	victimInit := victimWS.readJSON(t)
	if victimInit["type"] != "init" || victimInit["clientId"] != victimID {
		t.Fatalf("expected victim init.clientId=%q, got %#v", victimID, victimInit)
	}

	// 2. Office Security disabled: POST /api/office/verify-pin with attacker-supplied X-Device-Id must NOT sign victimID.
	reqOff, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":""}`))
	reqOff.Header.Set("Content-Type", "application/json")
	reqOff.Header.Set("X-Airbridge-Simulated-Peer", "1")
	reqOff.Header.Set("X-Device-Id", victimID)
	resOff, err := http.DefaultClient.Do(reqOff)
	if err != nil {
		t.Fatal(err)
	}
	offCookies := resOff.Cookies()
	var offBody map[string]any
	_ = json.NewDecoder(resOff.Body).Decode(&offBody)
	resOff.Body.Close()
	if resOff.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 when office security disabled, got %d", resOff.StatusCode)
	}
	assignedOff, _ := offBody["deviceId"].(string)
	if assignedOff == "" || assignedOff == victimID {
		t.Fatalf("verify-pin (disabled) must not bind caller-supplied ID %q, got %q", victimID, assignedOff)
	}
	devCookieOff := findCookie(offCookies, security.DeviceCookieName)
	if devCookieOff == nil {
		t.Fatalf("expected %s cookie to be minted", security.DeviceCookieName)
	}
	if verifiedID, ok := sec.VerifyDeviceToken(devCookieOff.Value); !ok || verifiedID != assignedOff || verifiedID == victimID {
		t.Fatalf("minted device cookie verified to %q (ok=%v), want %q (and != %q)", verifiedID, ok, assignedOff, victimID)
	}

	// Second /ws connection with the minted cookies and ?deviceId=dev_target_marker must NOT register as victimID.
	attackerWSOff := dialTestWSWithHeaders(t, srv.URL, "ws?deviceId="+victimID, map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
		"Cookie":                     cookieHeaderFromSlice(offCookies),
	})
	attackerInitOff := attackerWSOff.readJSON(t)
	if attackerInitOff["clientId"] == victimID || attackerInitOff["clientId"] != assignedOff {
		t.Fatalf("attacker WS hijacked victim ID: got clientId=%v, want %q", attackerInitOff["clientId"], assignedOff)
	}

	// 3. Office Security enabled with PIN + RequireApproval: verify-pin must mint cookie only for fresh server-generated ID.
	sec.ConfigureOffice(true, true, "4829")
	reqPend, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","name":"Attacker"}`))
	reqPend.Header.Set("Content-Type", "application/json")
	reqPend.Header.Set("X-Airbridge-Simulated-Peer", "1")
	reqPend.Header.Set("X-Device-Id", victimID)
	resPend, err := http.DefaultClient.Do(reqPend)
	if err != nil {
		t.Fatal(err)
	}
	pendCookies := resPend.Cookies()
	var pendBody map[string]any
	_ = json.NewDecoder(resPend.Body).Decode(&pendBody)
	resPend.Body.Close()
	if resPend.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 pending approval, got %d", resPend.StatusCode)
	}
	assignedPend, _ := pendBody["deviceId"].(string)
	if assignedPend == "" || assignedPend == victimID {
		t.Fatalf("verify-pin (requireApproval) must not bind caller-supplied ID %q, got %q", victimID, assignedPend)
	}
	devCookiePend := findCookie(pendCookies, security.DeviceCookieName)
	if devCookiePend == nil {
		t.Fatalf("expected %s cookie on pending approval response", security.DeviceCookieName)
	}
	if verifiedID, ok := sec.VerifyDeviceToken(devCookiePend.Value); !ok || verifiedID != assignedPend || verifiedID == victimID {
		t.Fatalf("minted pending device cookie verified to %q (ok=%v), want %q", verifiedID, ok, assignedPend)
	}

	// 4. Office Security enabled with PIN (no approval): verify-pin must mint cookie only for fresh server-generated ID.
	sec.ConfigureOffice(true, false, "4829")
	reqPin, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","name":"Attacker"}`))
	reqPin.Header.Set("Content-Type", "application/json")
	reqPin.Header.Set("X-Airbridge-Simulated-Peer", "1")
	reqPin.Header.Set("X-Device-Id", victimID)
	resPin, err := http.DefaultClient.Do(reqPin)
	if err != nil {
		t.Fatal(err)
	}
	pinCookies := resPin.Cookies()
	var pinBody map[string]any
	_ = json.NewDecoder(resPin.Body).Decode(&pinBody)
	resPin.Body.Close()
	if resPin.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 verify-pin, got %d", resPin.StatusCode)
	}
	assignedPin, _ := pinBody["deviceId"].(string)
	if assignedPin == "" || assignedPin == victimID {
		t.Fatalf("verify-pin (enabled) must not bind caller-supplied ID %q, got %q", victimID, assignedPin)
	}
	devCookiePin := findCookie(pinCookies, security.DeviceCookieName)
	if devCookiePin == nil {
		t.Fatalf("expected %s cookie on verify-pin response", security.DeviceCookieName)
	}
	if verifiedID, ok := sec.VerifyDeviceToken(devCookiePin.Value); !ok || verifiedID != assignedPin || verifiedID == victimID {
		t.Fatalf("minted pin device cookie verified to %q (ok=%v), want %q", verifiedID, ok, assignedPin)
	}
	attackerWSPin := dialTestWSWithHeaders(t, srv.URL, "ws?deviceId="+victimID, map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
		"Cookie":                     cookieHeaderFromSlice(pinCookies),
	})
	attackerInitPin := attackerWSPin.readJSON(t)
	if attackerInitPin["clientId"] == victimID || attackerInitPin["clientId"] != assignedPin {
		t.Fatalf("attacker WS after verify-pin hijacked victim ID: got clientId=%v, want %q", attackerInitPin["clientId"], assignedPin)
	}

	// 5. POST /api/office/redeem-code with attacker-supplied X-Device-Id must NOT sign victimID.
	codeRes, err := http.Post(srv.URL+"/api/office/pairing-code", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	var codeOut struct {
		Code string `json:"code"`
	}
	_ = json.NewDecoder(codeRes.Body).Decode(&codeOut)
	codeRes.Body.Close()

	reqRedeem, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/redeem-code", strings.NewReader(`{"code":"`+codeOut.Code+`"}`))
	reqRedeem.Header.Set("Content-Type", "application/json")
	reqRedeem.Header.Set("X-Airbridge-Simulated-Peer", "1")
	reqRedeem.Header.Set("X-Device-Id", victimID)
	resRedeem, err := http.DefaultClient.Do(reqRedeem)
	if err != nil {
		t.Fatal(err)
	}
	redeemCookies := resRedeem.Cookies()
	var redeemBody map[string]any
	_ = json.NewDecoder(resRedeem.Body).Decode(&redeemBody)
	resRedeem.Body.Close()
	if resRedeem.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 redeem-code, got %d", resRedeem.StatusCode)
	}
	assignedRedeem, _ := redeemBody["deviceId"].(string)
	if assignedRedeem == "" || assignedRedeem == victimID {
		t.Fatalf("redeem-code must not bind caller-supplied ID %q, got %q", victimID, assignedRedeem)
	}
	devCookieRedeem := findCookie(redeemCookies, security.DeviceCookieName)
	if devCookieRedeem == nil {
		t.Fatalf("expected %s cookie on redeem-code response", security.DeviceCookieName)
	}
	if verifiedID, ok := sec.VerifyDeviceToken(devCookieRedeem.Value); !ok || verifiedID != assignedRedeem || verifiedID == victimID {
		t.Fatalf("minted redeem device cookie verified to %q (ok=%v), want %q", verifiedID, ok, assignedRedeem)
	}
	attackerWSRedeem := dialTestWSWithHeaders(t, srv.URL, "ws?deviceId="+victimID, map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
		"Cookie":                     cookieHeaderFromSlice(redeemCookies),
	})
	attackerInitRedeem := attackerWSRedeem.readJSON(t)
	if attackerInitRedeem["clientId"] == victimID || attackerInitRedeem["clientId"] != assignedRedeem {
		t.Fatalf("attacker WS after redeem-code hijacked victim ID: got clientId=%v, want %q", attackerInitRedeem["clientId"], assignedRedeem)
	}

	// 6. Existing verified airbridge_device cookie is preserved across verify-pin and redeem-code.
	reusePinReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829"}`))
	reusePinReq.Header.Set("Content-Type", "application/json")
	reusePinReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	reusePinReq.Header.Set("X-Device-Id", victimID)
	reusePinReq.AddCookie(devCookiePin)
	reusePinRes, err := http.DefaultClient.Do(reusePinReq)
	if err != nil {
		t.Fatal(err)
	}
	var reusePinBody map[string]any
	_ = json.NewDecoder(reusePinRes.Body).Decode(&reusePinBody)
	reusePinCookies := reusePinRes.Cookies()
	reusePinRes.Body.Close()
	if reusePinBody["deviceId"] != assignedPin {
		t.Fatalf("expected verified cookie deviceId %q to be preserved on verify-pin, got %v", assignedPin, reusePinBody["deviceId"])
	}
	if findCookie(reusePinCookies, security.DeviceCookieName) != nil {
		t.Fatalf("did not expect replacement %s cookie when verified cookie already present", security.DeviceCookieName)
	}

	codeRes2, _ := http.Post(srv.URL+"/api/office/pairing-code", "application/json", nil)
	var codeOut2 struct {
		Code string `json:"code"`
	}
	_ = json.NewDecoder(codeRes2.Body).Decode(&codeOut2)
	codeRes2.Body.Close()
	reuseRedeemReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/redeem-code", strings.NewReader(`{"code":"`+codeOut2.Code+`"}`))
	reuseRedeemReq.Header.Set("Content-Type", "application/json")
	reuseRedeemReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	reuseRedeemReq.Header.Set("X-Device-Id", victimID)
	reuseRedeemReq.AddCookie(devCookieRedeem)
	reuseRedeemRes, err := http.DefaultClient.Do(reuseRedeemReq)
	if err != nil {
		t.Fatal(err)
	}
	var reuseRedeemBody map[string]any
	_ = json.NewDecoder(reuseRedeemRes.Body).Decode(&reuseRedeemBody)
	reuseRedeemCookies := reuseRedeemRes.Cookies()
	reuseRedeemRes.Body.Close()
	if reuseRedeemBody["deviceId"] != assignedRedeem {
		t.Fatalf("expected verified cookie deviceId %q to be preserved on redeem-code, got %v", assignedRedeem, reuseRedeemBody["deviceId"])
	}
	if findCookie(reuseRedeemCookies, security.DeviceCookieName) != nil {
		t.Fatalf("did not expect replacement %s cookie on redeem-code when verified cookie already present", security.DeviceCookieName)
	}
}
