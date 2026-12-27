package httpapi

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/directpipe"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func newDirectTestServer(t *testing.T) (*httptest.Server, string) {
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
	st := state.New()
	hb := hub.New(st, cs)
	dp := directpipe.New()
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "2.0.0-beta.2"}
	info := netinfo.Info{PrimaryIP: "192.168.1.41", Hostname: "Mac"}
	srv := httptest.NewServer(New(cfg, store, info, Options{
		State:      st,
		Clips:      cs,
		Hub:        hb,
		Security:   security.New(),
		Shares:     share.New(),
		DirectPipe: dp,
	}).Handler())
	t.Cleanup(srv.Close)
	return srv, upDir
}

func TestDirectSignalPrivateRelayAndOfflineError(t *testing.T) {
	srv, _ := newDirectTestServer(t)

	alice := dialTestWS(t, srv.URL, "?id=alice&name=Alice")
	bob := dialTestWS(t, srv.URL, "?id=bob&name=Bob")
	_ = alice.readJSON(t) // init
	_ = bob.readJSON(t)   // init

	// Send signal strictly from Alice to Bob.
	alice.writeJSON(t, map[string]any{
		"type": "direct_signal",
		"payload": map[string]any{
			"targetId": "bob",
			"signal":   map[string]any{"kind": "offer", "name": "clip.mp4", "size": 42},
		},
	})

	var got map[string]any
	for i := 0; i < 6; i++ {
		msg := bob.readJSON(t)
		if msg["type"] == "direct_signal" {
			got = msg
			break
		}
	}
	if got == nil || got["fromId"] != "alice" || got["fromName"] != "Alice" {
		t.Fatalf("expected direct_signal from alice to bob, got %v", got)
	}

	// Sending to offline peer returns direct_signal_error to sender.
	alice.writeJSON(t, map[string]any{
		"type": "direct_signal",
		"payload": map[string]any{
			"targetId": "ghost",
			"signal":   map[string]any{"kind": "offer"},
		},
	})
	var errMsg map[string]any
	for i := 0; i < 6; i++ {
		msg := alice.readJSON(t)
		if msg["type"] == "direct_signal_error" {
			errMsg = msg
			break
		}
	}
	if errMsg == nil || errMsg["targetId"] != "ghost" || errMsg["reason"] != "peer_offline" {
		t.Fatalf("expected peer_offline error, got %v", errMsg)
	}
}

func TestDirectPipeStreamsZeroDiskAndEnforcesAuth(t *testing.T) {
	srv, upDir := newDirectTestServer(t)

	bob := dialTestWS(t, srv.URL, "?id=bob&name=Bob")
	_ = bob.readJSON(t) // init

	payload := bytes.Repeat([]byte("AIRDROP-DIRECT-"), 8192)
	offerReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/offer", strings.NewReader(
		`{"targetId":"bob","filename":"photo.jpg","size":`+jsonNum(len(payload))+`,"contentType":"image/jpeg","senderName":"Alice"}`,
	))
	offerReq.Header.Set("Content-Type", "application/json")
	offerReq.Header.Set("x-airbridge-device-id", "alice")
	offerRes, err := http.DefaultClient.Do(offerReq)
	if err != nil {
		t.Fatal(err)
	}
	var offerBody struct {
		Offer directpipe.Offer `json:"offer"`
	}
	_ = json.NewDecoder(offerRes.Body).Decode(&offerBody)
	offerRes.Body.Close()
	if offerRes.StatusCode != http.StatusCreated || offerBody.Offer.PipeID == "" {
		t.Fatalf("expected 201 offer, got %d %+v", offerRes.StatusCode, offerBody)
	}
	pipeID := offerBody.Offer.PipeID

	// Unauthorized third party cannot download.
	eveReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/direct-pipe/"+pipeID+"/download", nil)
	eveReq.Header.Set("x-airbridge-device-id", "eve")
	eveRes, _ := http.DefaultClient.Do(eveReq)
	eveRes.Body.Close()
	if eveRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unauthorized receiver, got %d", eveRes.StatusCode)
	}

	// Stream concurrently from Alice -> Bob.
	var wg sync.WaitGroup
	var upStatus int
	var gotBytes []byte
	var dlErr error
	wg.Add(2)
	go func() {
		defer wg.Done()
		uReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/"+pipeID+"/upload", bytes.NewReader(payload))
		uReq.Header.Set("x-airbridge-device-id", "alice")
		uRes, err := http.DefaultClient.Do(uReq)
		if err == nil {
			upStatus = uRes.StatusCode
			uRes.Body.Close()
		}
	}()
	go func() {
		defer wg.Done()
		time.Sleep(30 * time.Millisecond)
		dReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/direct-pipe/"+pipeID+"/download", nil)
		dReq.Header.Set("x-airbridge-device-id", "bob")
		dRes, err := http.DefaultClient.Do(dReq)
		if err != nil {
			dlErr = err
			return
		}
		defer dRes.Body.Close()
		gotBytes, dlErr = io.ReadAll(dRes.Body)
	}()
	wg.Wait()

	if upStatus != http.StatusOK || dlErr != nil || !bytes.Equal(gotBytes, payload) {
		t.Fatalf("stream mismatch: upStatus=%d dlErr=%v gotLen=%d wantLen=%d", upStatus, dlErr, len(gotBytes), len(payload))
	}

	// Zero files written to host vault directory.
	entries, _ := os.ReadDir(upDir)
	if len(entries) != 0 {
		t.Fatalf("expected 0 files written to host vault, got %d", len(entries))
	}

	// Receiver should get direct_pipe_offer and direct_pipe_done over WS.
	var sawOffer, sawDone bool
	for i := 0; i < 8; i++ {
		msg := bob.readJSON(t)
		switch msg["type"] {
		case "direct_pipe_offer":
			sawOffer = true
		case "direct_pipe_done":
			if msg["pipeId"] == pipeID {
				sawDone = true
			}
		}
		if sawOffer && sawDone {
			break
		}
	}
	if !sawOffer || !sawDone {
		t.Fatalf("expected direct_pipe_offer and direct_pipe_done, got offer=%v done=%v", sawOffer, sawDone)
	}
}

func TestDownloadZipSetsExactContentLength(t *testing.T) {
	srv, upDir := newDirectTestServer(t)
	if err := os.MkdirAll(filepath.Join(upDir, "album"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(upDir, "album", "pic.txt"), []byte("hello zip"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, ep := range []string{"/api/download-zip", "/api/download-folder/album"} {
		res, err := http.Get(srv.URL + ep)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != http.StatusOK {
			t.Fatalf("%s returned %d", ep, res.StatusCode)
		}
		cl := res.Header.Get("Content-Length")
		if cl == "" || cl != jsonNum(len(body)) {
			t.Fatalf("%s Content-Length mismatch: header=%q actual=%d", ep, cl, len(body))
		}
	}
}

func TestServerInfoDirectDropCapability(t *testing.T) {
	// With DirectPipe configured, both /api/info and WS init report directDropSupported: true.
	srvWithDirect, _ := newDirectTestServer(t)

	res, err := http.Get(srvWithDirect.URL + "/api/info")
	if err != nil {
		t.Fatal(err)
	}
	var info map[string]any
	if err := json.NewDecoder(res.Body).Decode(&info); err != nil {
		res.Body.Close()
		t.Fatal(err)
	}
	res.Body.Close()
	if got, ok := info["directDropSupported"].(bool); !ok || !got {
		t.Fatalf("expected /api/info directDropSupported=true when DirectPipe is configured, got %v", info["directDropSupported"])
	}

	wsWithDirect := dialTestWS(t, srvWithDirect.URL, "?id=cap_alice&name=Alice")
	initMsg := wsWithDirect.readJSON(t)
	serverInfo, _ := initMsg["serverInfo"].(map[string]any)
	if got, ok := serverInfo["directDropSupported"].(bool); !ok || !got {
		t.Fatalf("expected WS init serverInfo.directDropSupported=true when DirectPipe is configured, got %v", serverInfo["directDropSupported"])
	}

	// Without DirectPipe configured, both /api/info and WS init report directDropSupported: false.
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
	st := state.New()
	hb := hub.New(st, cs)
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "2.0.0-beta.2"}
	netInfo := netinfo.Info{PrimaryIP: "192.168.1.41", Hostname: "Mac"}
	srvWithoutDirect := httptest.NewServer(New(cfg, store, netInfo, Options{
		State:    st,
		Clips:    cs,
		Hub:      hb,
		Security: security.New(),
		Shares:   share.New(),
	}).Handler())
	t.Cleanup(srvWithoutDirect.Close)

	res2, err := http.Get(srvWithoutDirect.URL + "/api/info")
	if err != nil {
		t.Fatal(err)
	}
	var info2 map[string]any
	if err := json.NewDecoder(res2.Body).Decode(&info2); err != nil {
		res2.Body.Close()
		t.Fatal(err)
	}
	res2.Body.Close()
	if got, ok := info2["directDropSupported"].(bool); !ok || got {
		t.Fatalf("expected /api/info directDropSupported=false when DirectPipe is nil, got %v", info2["directDropSupported"])
	}

	wsWithoutDirect := dialTestWS(t, srvWithoutDirect.URL, "?id=cap_bob&name=Bob")
	initMsg2 := wsWithoutDirect.readJSON(t)
	serverInfo2, _ := initMsg2["serverInfo"].(map[string]any)
	if got, ok := serverInfo2["directDropSupported"].(bool); !ok || got {
		t.Fatalf("expected WS init serverInfo.directDropSupported=false when DirectPipe is nil, got %v", serverInfo2["directDropSupported"])
	}
}

func jsonNum(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}
