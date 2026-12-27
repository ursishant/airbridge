package hub

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/ws"
)

func TestDevicesDeduplicationAndSorting(t *testing.T) {
	h := New(state.New(), nil)

	// Empty hub returns a non-nil empty slice so JSON marshals as [] rather than null.
	empty := h.Devices()
	if empty == nil || len(empty) != 0 {
		t.Fatalf("expected non-nil empty slice, got %#v", empty)
	}

	h.mu.Lock()
	h.clients[&client{
		info: state.DeviceInfo{ID: "dev-c", Name: "Gamma", OS: "Linux", LastSeen: 150},
	}] = struct{}{}
	h.clients[&client{
		info: state.DeviceInfo{ID: "dev-b", Name: "Beta-Old", OS: "macOS", LastSeen: 100},
	}] = struct{}{}
	h.clients[&client{
		info: state.DeviceInfo{
			ID:       "dev-b",
			Name:     "Beta-New",
			OS:       "macOS",
			LastSeen: 300,
			Battery:  &state.Battery{Level: 85, Charging: true},
		},
	}] = struct{}{}
	h.clients[&client{
		info: state.DeviceInfo{ID: "dev-a", Name: "Alpha", OS: "iOS", LastSeen: 200},
	}] = struct{}{}
	h.mu.Unlock()

	got := h.Devices()
	if len(got) != 3 {
		t.Fatalf("expected 3 deduplicated devices, got %d: %#v", len(got), got)
	}
	wantIDs := []string{"dev-a", "dev-b", "dev-c"}
	for i, wantID := range wantIDs {
		if got[i].ID != wantID {
			t.Fatalf("index %d: got ID %q, want %q", i, got[i].ID, wantID)
		}
	}
	if got[1].Name != "Beta-New" || got[1].LastSeen != 300 || got[1].Battery == nil || got[1].Battery.Level != 85 {
		t.Fatalf("expected highest LastSeen entry for dev-b, got %#v", got[1])
	}
}

func TestRoomDirectoryDeduplicationAndMerge(t *testing.T) {
	h := New(state.New(), nil)
	alias := "Desk Mac"

	h.mu.Lock()
	h.roomDir["dev-offline"] = RoomDirectoryEntry{
		DeviceID:      "dev-offline",
		IsPinned:      true,
		LastKnownName: "Pinned Offline",
		OS:            "Windows",
		LastSeenAt:    50,
		Battery:       &state.Battery{Level: 40},
	}
	h.roomDir["dev-b"] = RoomDirectoryEntry{
		DeviceID:      "dev-b",
		RoomAlias:     &alias,
		LastKnownName: "Old Name",
		OS:            "macOS",
		LastSeenAt:    100,
	}
	h.clients[&client{
		info: state.DeviceInfo{ID: "dev-b", Name: "Stale Conn", OS: "macOS", LastSeen: 150, IP: "10.0.0.1"},
	}] = struct{}{}
	h.clients[&client{
		info: state.DeviceInfo{
			ID:       "dev-b",
			Name:     "Fresh Conn",
			OS:       "macOS",
			LastSeen: 400,
			IP:       "10.0.0.2",
			Battery:  &state.Battery{Level: 92, Charging: false},
		},
	}] = struct{}{}
	h.clients[&client{
		info: state.DeviceInfo{ID: "dev-a", Name: "Zebra Phone", OS: "Android", LastSeen: 250},
	}] = struct{}{}
	h.mu.Unlock()

	dir := h.RoomDirectory()
	if len(dir) != 3 {
		t.Fatalf("expected 3 room directory entries, got %d: %#v", len(dir), dir)
	}
	// Order: pinned first, then online sorted by alias/name ("desk mac" < "zebra phone").
	if dir[0].DeviceID != "dev-offline" || dir[0].IsOnline || dir[0].Battery != nil {
		t.Fatalf("unexpected pinned offline entry: %#v", dir[0])
	}
	if dir[1].DeviceID != "dev-b" || !dir[1].IsOnline || dir[1].LastKnownName != "Fresh Conn" || dir[1].LastSeenAt != 400 || dir[1].IP != "10.0.0.2" || dir[1].Battery == nil || dir[1].Battery.Level != 92 {
		t.Fatalf("expected merged latest live entry for dev-b, got %#v", dir[1])
	}
	if dir[2].DeviceID != "dev-a" || !dir[2].IsOnline || dir[2].LastKnownName != "Zebra Phone" {
		t.Fatalf("unexpected live-only entry for dev-a: %#v", dir[2])
	}
}

func dialTestWSConn(t *testing.T) (*ws.Conn, net.Conn, *bufio.Reader) {
	t.Helper()
	serverConnCh := make(chan *ws.Conn, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := ws.Upgrade(w, r, ws.DefaultMaxSize)
		if err != nil {
			return
		}
		serverConnCh <- c
	}))
	t.Cleanup(srv.Close)

	addr := srv.Listener.Addr().String()
	rawConn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("dial ws test server: %v", err)
	}
	t.Cleanup(func() { _ = rawConn.Close() })

	req := "GET / HTTP/1.1\r\n" +
		"Host: " + addr + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := rawConn.Write([]byte(req)); err != nil {
		t.Fatalf("write ws upgrade request: %v", err)
	}
	br := bufio.NewReader(rawConn)
	resp, err := http.ReadResponse(br, nil)
	if err != nil {
		t.Fatalf("read ws upgrade response: %v", err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101 Switching Protocols, got %d", resp.StatusCode)
	}

	select {
	case sc := <-serverConnCh:
		t.Cleanup(func() { _ = sc.Close() })
		return sc, rawConn, br
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for server ws.Conn")
		return nil, nil, nil
	}
}

func readServerTextFrame(t *testing.T, br *bufio.Reader) []byte {
	t.Helper()
	var hdr [2]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil {
		t.Fatalf("read frame header: %v", err)
	}
	if opcode := hdr[0] & 0x0f; opcode != 0x1 {
		t.Fatalf("expected text frame opcode 1, got %d", opcode)
	}
	n := uint64(hdr[1] & 0x7f)
	switch n {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			t.Fatalf("read 16-bit length: %v", err)
		}
		n = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			t.Fatalf("read 64-bit length: %v", err)
		}
		n = binary.BigEndian.Uint64(ext[:])
	}
	payload := make([]byte, n)
	if _, err := io.ReadFull(br, payload); err != nil {
		t.Fatalf("read frame payload: %v", err)
	}
	return payload
}

func TestBroadcastDevicesParityAndSuppression(t *testing.T) {
	h := New(state.New(), nil)

	ws1, raw1, br1 := dialTestWSConn(t)
	ws2, raw2, br2 := dialTestWSConn(t)
	ws3, raw3, br3 := dialTestWSConn(t)

	h.mu.Lock()
	h.roomDir["dev-offline"] = RoomDirectoryEntry{
		DeviceID:      "dev-offline",
		LastKnownName: "Offline Laptop",
		OS:            "Linux",
		LastSeenAt:    10,
	}
	h.clients[&client{
		conn: ws1,
		info: state.DeviceInfo{ID: "dev-dup", Name: "Dup-Old", OS: "macOS", LastSeen: 100},
	}] = struct{}{}
	h.clients[&client{
		conn: ws2,
		info: state.DeviceInfo{ID: "dev-dup", Name: "Dup-New", OS: "macOS", LastSeen: 250},
	}] = struct{}{}
	h.clients[&client{
		conn: ws3,
		info: state.DeviceInfo{ID: "dev-alpha", Name: "Alpha", OS: "iOS", LastSeen: 200},
	}] = struct{}{}
	h.mu.Unlock()

	h.BroadcastDevices()

	wantDevices := h.Devices()
	wantDir := h.RoomDirectory()

	for idx, pair := range []struct {
		raw net.Conn
		br  *bufio.Reader
	}{
		{raw1, br1},
		{raw2, br2},
		{raw3, br3},
	} {
		_ = pair.raw.SetReadDeadline(time.Now().Add(2 * time.Second))
		frame := readServerTextFrame(t, pair.br)

		var msg struct {
			Type          string               `json:"type"`
			Devices       []state.DeviceInfo   `json:"devices"`
			RoomDirectory []RoomDirectoryEntry `json:"roomDirectory"`
		}
		if err := json.Unmarshal(frame, &msg); err != nil {
			t.Fatalf("client %d: unmarshal broadcast frame: %v", idx, err)
		}
		if msg.Type != "devices_update" {
			t.Fatalf("client %d: got type %q, want devices_update", idx, msg.Type)
		}
		if !reflect.DeepEqual(msg.Devices, wantDevices) {
			t.Fatalf("client %d: devices mismatch\ngot:  %#v\nwant: %#v", idx, msg.Devices, wantDevices)
		}
		if !reflect.DeepEqual(msg.RoomDirectory, wantDir) {
			t.Fatalf("client %d: roomDirectory mismatch\ngot:  %#v\nwant: %#v", idx, msg.RoomDirectory, wantDir)
		}
	}

	// Second call with identical state must be suppressed by lastDevices.
	h.BroadcastDevices()
	_ = raw1.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
	var b [1]byte
	_, err := br1.Read(b[:])
	var netErr net.Error
	if !errors.As(err, &netErr) || !netErr.Timeout() {
		t.Fatalf("expected read timeout (no duplicate broadcast), got err=%v", err)
	}
}
