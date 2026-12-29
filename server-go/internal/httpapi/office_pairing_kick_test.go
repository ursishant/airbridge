package httpapi

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
)

func TestOfficeKickOfflineDeviceBroadcastsDeviceRevokedAndKeepsOnlinePeer(t *testing.T) {
	srv, _, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()

	// Enable Office Security with Require Host Approval.
	cfgRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/configure", hostTok, `{"enabled":true,"requireApproval":true,"pin":"4821"}`)
	cfgRes.Body.Close()
	if cfgRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 configuring office mode, got %d", cfgRes.StatusCode)
	}

	// Register and approve Peer A (stays online) and Peer B (goes offline).
	approvePeer := func(name string) (string, []*http.Cookie) {
		vpReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4821","name":"`+name+`"}`))
		vpReq.Header.Set("Content-Type", "application/json")
		vpReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
		vpRes, err := http.DefaultClient.Do(vpReq)
		if err != nil {
			t.Fatal(err)
		}
		var out struct {
			DeviceID string `json:"deviceId"`
		}
		_ = json.NewDecoder(vpRes.Body).Decode(&out)
		cookies := vpRes.Cookies()
		vpRes.Body.Close()
		if out.DeviceID == "" {
			t.Fatalf("expected deviceId for %s", name)
		}

		appRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/approve-device", hostTok, `{"deviceId":"`+out.DeviceID+`","approved":true}`)
		appRes.Body.Close()
		if appRes.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 approving %s, got %d", name, appRes.StatusCode)
		}
		return out.DeviceID, cookies
	}

	peerAID, peerACookies := approvePeer("Online Laptop")
	peerBID, peerBCookies := approvePeer("Offline Laptop")

	cookieHeader := func(cookies []*http.Cookie) string {
		parts := make([]string, 0, len(cookies))
		for _, c := range cookies {
			parts = append(parts, c.Name+"="+c.Value)
		}
		return strings.Join(parts, "; ")
	}

	// Connect Host WS and Peer A WS; leave Peer B offline (no WS).
	hostWS, hostStatus := dialWSWithHeaders(t, srv.URL, "ws?name=HostMac", nil)
	if hostStatus != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101 for host WS, got %d", hostStatus)
	}
	waitForWSType(t, hostWS, "init")

	peerAWS, peerAStatus := dialWSWithHeaders(t, srv.URL, "ws?name=OnlineLaptop", map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
		"Cookie":                     cookieHeader(peerACookies),
	})
	if peerAStatus != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101 for Peer A WS, got %d", peerAStatus)
	}
	waitForWSType(t, peerAWS, "init")

	// Host kicks offline Peer B.
	kickRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/kick-device", hostTok, `{"deviceId":"`+peerBID+`"}`)
	kickRes.Body.Close()
	if kickRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 kicking offline peer B, got %d", kickRes.StatusCode)
	}

	// Host WS must receive device_revoked broadcast for Peer B.
	revokedMsg := waitForWSType(t, hostWS, "device_revoked")
	if gotID, _ := revokedMsg["deviceId"].(string); gotID != peerBID {
		t.Fatalf("expected device_revoked deviceId=%q, got %q", peerBID, gotID)
	}

	// Peer B's session is invalidated and it is removed from approvedDevices.
	if slices.Contains(sec.ApprovedList(), peerBID) {
		t.Fatalf("expected offline peer B (%s) to be removed from approvedDevices", peerBID)
	}
	checkB, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files", nil)
	checkB.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range peerBCookies {
		checkB.AddCookie(c)
	}
	resB, err := http.DefaultClient.Do(checkB)
	if err != nil {
		t.Fatal(err)
	}
	resB.Body.Close()
	if resB.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected revoked offline peer B to get 401, got %d", resB.StatusCode)
	}

	// Online Peer A remains approved and authorized.
	if !slices.Contains(sec.ApprovedList(), peerAID) {
		t.Fatalf("expected online peer A (%s) to remain approved", peerAID)
	}
	checkA, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files", nil)
	checkA.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range peerACookies {
		checkA.AddCookie(c)
	}
	resA, err := http.DefaultClient.Do(checkA)
	if err != nil {
		t.Fatal(err)
	}
	resA.Body.Close()
	if resA.StatusCode != http.StatusOK {
		t.Fatalf("expected online peer A to remain authorized (200), got %d", resA.StatusCode)
	}
}
