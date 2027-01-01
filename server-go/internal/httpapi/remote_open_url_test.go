package httpapi

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestRemoteOpenURLEndToEnd(t *testing.T) {
	var launched []string
	env := newDesktopTestEnv(t, func(o *Options) {
		o.OpenBrowserURL = func(targetURL string) (string, error) {
			launched = append(launched, targetURL)
			return "macos", nil
		}
	})

	now := time.Unix(1_700_000_000, 0)
	env.api.openURLNow = func() time.Time { return now }
	env.api.openURLRateWin = 30 * time.Second
	env.api.openURLRateMax = 5

	// 1. Default-off in room settings and /api/info
	if env.api.state.RoomSettings().AllowRemoteOpenURL {
		t.Fatal("expected AllowRemoteOpenURL to default to false")
	}
	infoRes, err := http.Get(env.srv.URL + "/api/info")
	if err != nil {
		t.Fatal(err)
	}
	infoRes.Body.Close()
	if infoRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /api/info, got %d", infoRes.StatusCode)
	}

	// 2. Non-host request to toggle allowRemoteOpenUrl receives 403
	res, _ := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/office/room-settings", "", map[string]any{
		"allowRemoteOpenUrl": true,
	}, map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
	})
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-host room-settings toggle, got %d", res.StatusCode)
	}
	if env.api.state.RoomSettings().AllowRemoteOpenURL {
		t.Fatal("non-host toggle should not mutate AllowRemoteOpenURL")
	}

	// 3. When allowRemoteOpenUrl is false, paired peer POST /api/open-url returns 403 and does not launch
	peer1Cookie := "airbridge_device=" + env.api.sec.SignDeviceToken("dev_phone_1")
	peer2Cookie := "airbridge_device=" + env.api.sec.SignDeviceToken("dev_tablet_2")
	peerHeaders := map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
		"Cookie":                     peer1Cookie,
	}
	res, body := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-url", "", map[string]any{
		"url": "https://example.com/blocked",
	}, peerHeaders)
	if res.StatusCode != http.StatusForbidden || body["code"] != "REMOTE_OPEN_URL_DISABLED" {
		t.Fatalf("expected 403 REMOTE_OPEN_URL_DISABLED when disabled, got %d %v", res.StatusCode, body)
	}
	if len(launched) != 0 {
		t.Fatalf("browser should not launch when disabled, got %v", launched)
	}

	// 4. Verified host toggles allowRemoteOpenUrl on
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/office/room-settings", env.hostToken, map[string]any{
		"allowRemoteOpenUrl": true,
	}, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for verified host toggle, got %d %v", res.StatusCode, body)
	}
	if !env.api.state.RoomSettings().AllowRemoteOpenURL {
		t.Fatal("expected AllowRemoteOpenURL to be true after host toggle")
	}

	// 5. Paired peer opens valid http and https URLs directly
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-url", "", map[string]any{
		"url": "https://example.com/article",
	}, peerHeaders)
	if res.StatusCode != http.StatusOK || body["success"] != true || body["opened"] != "https://example.com/article" {
		t.Fatalf("expected 200 for remote open-url, got %d %v", res.StatusCode, body)
	}
	if len(launched) != 1 || launched[0] != "https://example.com/article" {
		t.Fatalf("expected launcher called with article URL, got %v", launched)
	}

	// 6. Disallowed schemes, empty hostnames, control chars, and oversized URLs return 400 without launching
	badURLs := []string{
		"",
		"   ",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"data:text/html,hi",
		"mailto:user@example.com",
		"ftp://example.com/a",
		"https://",
		"http://:8080/path",
		"https://example.com/bad\nline",
		"https://example.com/" + strings.Repeat("a", 2050),
	}
	beforeBad := len(launched)
	for _, bad := range badURLs {
		res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-url", "", map[string]any{
			"url": bad,
		}, peerHeaders)
		if res.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for invalid URL %q, got %d", bad, res.StatusCode)
		}
	}
	if len(launched) != beforeBad {
		t.Fatalf("launcher should not be invoked for invalid URLs, got %v", launched)
	}

	// 7. Per-peer rate limiting (5 per 30s): 4 more succeed, 6th returns 429 with Retry-After
	for i := 2; i <= 5; i++ {
		res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-url", "", map[string]any{
			"url": "http://example.com/ok",
		}, peerHeaders)
		if res.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 on request %d, got %d", i, res.StatusCode)
		}
	}
	beforeRateLimit := len(launched)
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-url", "", map[string]any{
		"url": "https://example.com/too-many",
	}, peerHeaders)
	if res.StatusCode != http.StatusTooManyRequests || body["code"] != "RATE_LIMITED" {
		t.Fatalf("expected 429 RATE_LIMITED on 6th request, got %d %v", res.StatusCode, body)
	}
	if res.Header.Get("Retry-After") == "" {
		t.Fatal("expected Retry-After header on 429 response")
	}
	if len(launched) != beforeRateLimit {
		t.Fatalf("launcher should not be invoked when rate limited, got %v", launched)
	}

	// 8. Different peer is unaffected by peer 1's rate limit
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-url", "", map[string]any{
		"url": "https://example.com/peer2",
	}, map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
		"Cookie":                     peer2Cookie,
	})
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for second peer, got %d", res.StatusCode)
	}

	// 9. After rate window elapses, peer 1 can launch again
	now = now.Add(31 * time.Second)
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-url", "", map[string]any{
		"url": "https://example.com/after-window",
	}, peerHeaders)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 after rate window elapsed, got %d", res.StatusCode)
	}

	// 10. Audit log contains executed, rejected, and rate_limited events with sender identity
	events := env.api.sec.AuditLog()
	var sawExecuted, sawRejected, sawRateLimited bool
	for _, ev := range events {
		switch ev.Action {
		case "remote_open_url_executed":
			if strings.Contains(ev.Detail, "dev_phone_1") {
				sawExecuted = true
			}
		case "remote_open_url_rejected":
			if strings.Contains(ev.Detail, "dev_phone_1") {
				sawRejected = true
			}
		case "remote_open_url_rate_limited":
			if strings.Contains(ev.Detail, "dev_phone_1") {
				sawRateLimited = true
			}
		}
	}
	if !sawExecuted || !sawRejected || !sawRateLimited {
		t.Fatalf("missing expected audit events: executed=%v rejected=%v rateLimited=%v", sawExecuted, sawRejected, sawRateLimited)
	}
}
