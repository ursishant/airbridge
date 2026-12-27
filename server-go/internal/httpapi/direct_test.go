package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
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

func newDirectTestEnv(t *testing.T) (*httptest.Server, *Server, *directpipe.Manager, string) {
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
	apiSrv := New(cfg, store, info, Options{
		State:      st,
		Clips:      cs,
		Hub:        hb,
		Security:   security.New(),
		Shares:     share.New(),
		DirectPipe: dp,
	})
	srv := httptest.NewServer(apiSrv.Handler())
	t.Cleanup(srv.Close)
	return srv, apiSrv, dp, upDir
}

func newDirectTestServer(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	srv, _, _, upDir := newDirectTestEnv(t)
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

func jsonNum(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func TestDirectPipeUploadContextCancelUnblocksAndNotifiesReceiver(t *testing.T) {
	srv, apiSrv, dp, _ := newDirectTestEnv(t)

	bob := dialTestWS(t, srv.URL, "?id=bob&name=Bob")
	_ = bob.readJSON(t) // init

	// Create offer from alice -> bob.
	offerReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/offer", strings.NewReader(
		`{"targetId":"bob","filename":"movie.mkv","size":1048576,"contentType":"video/x-matroska","senderName":"Alice"}`,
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

	// Consume the initial direct_pipe_offer on bob.
	var sawOffer bool
	for i := 0; i < 6; i++ {
		msg := bob.readJSON(t)
		if msg["type"] == "direct_pipe_offer" {
			sawOffer = true
			break
		}
	}
	if !sawOffer {
		t.Fatal("expected bob to receive direct_pipe_offer")
	}

	// Start upload with a cancellable request context and abort it before bob connects.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	started := time.Now()
	uploadDone := make(chan int, 1)
	go func() {
		uReq := httptest.NewRequest(http.MethodPost, "/api/direct-pipe/"+pipeID+"/upload", bytes.NewReader([]byte("partial-stream"))).WithContext(ctx)
		uReq.Header.Set("x-airbridge-device-id", "alice")
		rec := httptest.NewRecorder()
		apiSrv.Handler().ServeHTTP(rec, uReq)
		uploadDone <- rec.Code
	}()

	time.Sleep(40 * time.Millisecond)
	cancel()

	select {
	case code := <-uploadDone:
		if code != http.StatusRequestTimeout {
			t.Fatalf("expected 408 on canceled upload, got %d", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("upload did not unblock promptly after context cancellation")
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("expected upload to unblock immediately, took %v", elapsed)
	}

	// Pipe must be deleted from Manager.pipes immediately.
	if _, exists := dp.Get(pipeID); exists {
		t.Fatalf("expected pipe %s to be deleted from Manager.pipes after cancel", pipeID)
	}

	// Bob must receive direct_pipe_declined over WebSocket.
	var sawDeclined bool
	for i := 0; i < 6; i++ {
		msg := bob.readJSON(t)
		if msg["type"] == "direct_pipe_declined" && msg["pipeId"] == pipeID {
			sawDeclined = true
			break
		}
	}
	if !sawDeclined {
		t.Fatal("expected bob to receive direct_pipe_declined after sender canceled upload")
	}

	// Subsequent download returns 404.
	dReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/direct-pipe/"+pipeID+"/download", nil)
	dReq.Header.Set("x-airbridge-device-id", "bob")
	dRes, err := http.DefaultClient.Do(dReq)
	if err != nil {
		t.Fatal(err)
	}
	dRes.Body.Close()
	if dRes.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for deleted pipe after cancel, got %d", dRes.StatusCode)
	}

	// Also verify Manager.StreamUpload directly unblocks on ctx.Done() and removes pipe.
	mgr := directpipe.New()
	offer := mgr.Create("alice", "Alice", "bob", "clip.bin", "application/octet-stream", 1024)
	directCtx, directCancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(25 * time.Millisecond)
		directCancel()
	}()
	_, streamErr := mgr.StreamUpload(directCtx, offer.PipeID, "alice", bytes.NewReader([]byte("abc")))
	if !errors.Is(streamErr, context.Canceled) {
		t.Fatalf("expected context.Canceled from StreamUpload, got %v", streamErr)
	}
	if _, exists := mgr.Get(offer.PipeID); exists {
		t.Fatalf("expected pipe %s to be deleted after context cancel", offer.PipeID)
	}
}

func TestDirectPipeDeclineNotifiesCounterparty(t *testing.T) {
	srv, _ := newDirectTestServer(t)

	alice := dialTestWS(t, srv.URL, "?id=alice&name=Alice")
	bob := dialTestWS(t, srv.URL, "?id=bob&name=Bob")
	_ = alice.readJSON(t) // init
	_ = bob.readJSON(t)   // init

	createOffer := func() string {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/offer", strings.NewReader(
			`{"targetId":"bob","filename":"doc.pdf","size":128,"contentType":"application/pdf","senderName":"Alice"}`,
		))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("x-airbridge-device-id", "alice")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var body struct {
			Offer directpipe.Offer `json:"offer"`
		}
		_ = json.NewDecoder(res.Body).Decode(&body)
		return body.Offer.PipeID
	}

	// Case 1: Sender cancels -> receiver (bob) is notified.
	pipe1 := createOffer()
	cancelReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/"+pipe1+"/decline", nil)
	cancelReq.Header.Set("x-airbridge-device-id", "alice")
	cancelRes, err := http.DefaultClient.Do(cancelReq)
	if err != nil {
		t.Fatal(err)
	}
	cancelRes.Body.Close()
	if cancelRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on sender cancel, got %d", cancelRes.StatusCode)
	}
	var bobSawCancel bool
	for i := 0; i < 6; i++ {
		msg := bob.readJSON(t)
		if msg["type"] == "direct_pipe_declined" && msg["pipeId"] == pipe1 {
			bobSawCancel = true
			break
		}
	}
	if !bobSawCancel {
		t.Fatalf("expected bob to receive direct_pipe_declined for %s when alice canceled", pipe1)
	}

	// Case 2: Receiver declines -> sender (alice) is notified.
	pipe2 := createOffer()
	declineReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/"+pipe2+"/decline", nil)
	declineReq.Header.Set("x-airbridge-device-id", "bob")
	declineRes, err := http.DefaultClient.Do(declineReq)
	if err != nil {
		t.Fatal(err)
	}
	declineRes.Body.Close()
	if declineRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on receiver decline, got %d", declineRes.StatusCode)
	}
	var aliceSawDecline bool
	for i := 0; i < 6; i++ {
		msg := alice.readJSON(t)
		if msg["type"] == "direct_pipe_declined" && msg["pipeId"] == pipe2 {
			aliceSawDecline = true
			break
		}
	}
	if !aliceSawDecline {
		t.Fatalf("expected alice to receive direct_pipe_declined for %s when bob declined", pipe2)
	}
}
