package main

import (
	"crypto/tls"
	"net"
	"strings"
	"syscall"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/cli"
	"github.com/ursishant/airbridge/server-go/internal/config"
)

func TestNewHTTPSConfigEnablesTLS13AndSessionResumption(t *testing.T) {
	cfg := newHTTPSConfig(tls.Certificate{})
	if cfg.MinVersion != tls.VersionTLS12 {
		t.Fatalf("expected MinVersion TLS 1.2 (0x%x), got 0x%x", tls.VersionTLS12, cfg.MinVersion)
	}
	if cfg.MaxVersion != tls.VersionTLS13 {
		t.Fatalf("expected MaxVersion TLS 1.3 (0x%x), got 0x%x", tls.VersionTLS13, cfg.MaxVersion)
	}
	if cfg.SessionTicketsDisabled {
		t.Fatalf("expected TLS session tickets to remain enabled for session resumption")
	}
	if len(cfg.Certificates) != 1 {
		t.Fatalf("expected 1 certificate in TLS config, got %d", len(cfg.Certificates))
	}
}

func TestTunedListenerAcceptsTCPConnection(t *testing.T) {
	rawLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen failed: %v", err)
	}
	ln := &tunedListener{Listener: rawLn}
	defer ln.Close()

	done := make(chan error, 1)
	go func() {
		conn, acceptErr := ln.Accept()
		if acceptErr != nil {
			done <- acceptErr
			return
		}
		_ = conn.Close()
		done <- nil
	}()

	client, err := net.Dial("tcp", rawLn.Addr().String())
	if err != nil {
		t.Fatalf("dial failed: %v", err)
	}
	_ = client.Close()

	if acceptErr := <-done; acceptErr != nil {
		t.Fatalf("tunedListener.Accept failed: %v", acceptErr)
	}
}

func TestFormatStartupBannerHasCleanCopy(t *testing.T) {
	cfg := config.Config{
		Version: "1.2.0",
		DataDir: "/tmp/airbridge-data",
	}
	banner := formatStartupBanner(cfg, "192.168.1.10", 5050, 5443, "AA:BB:CC", "/tmp/uploads", true)
	if !strings.Contains(banner, "AirBridge v1.2.0") {
		t.Fatalf("expected clean version header in banner:\n%s", banner)
	}
	for _, forbidden := range []string{"Phase 5", "Side-by-Side", "-tags embed_ui"} {
		if strings.Contains(banner, forbidden) {
			t.Fatalf("startup banner must not contain %q:\n%s", forbidden, banner)
		}
	}
}

func TestApplyStartOptionsPrecedence(t *testing.T) {
	cfg := config.Config{
		Host:       "0.0.0.0",
		Port:       5050,
		HTTPSPort:  5443,
		AutoOpen:   true,
		DisableTLS: false,
	}
	applyStartOptions(&cfg, cli.StartOptions{
		Port:            6060,
		PortSet:         true,
		HTTPSPort:       6443,
		HTTPSPortSet:    true,
		Host:            "127.0.0.1",
		HostSet:         true,
		DisableHTTPS:    true,
		DisableHTTPSSet: true,
		Hidden:          true,
	})
	if cfg.Port != 6060 || cfg.HTTPSPort != 6443 || cfg.Host != "127.0.0.1" || !cfg.DisableTLS || cfg.AutoOpen {
		t.Fatalf("unexpected config after applyStartOptions: %+v", cfg)
	}

	cfg2 := config.Config{AutoOpen: true}
	applyStartOptions(&cfg2, cli.StartOptions{NoOpen: true})
	if cfg2.AutoOpen {
		t.Fatalf("expected --no-open to suppress AutoOpen")
	}
}

func TestFormatListenErrorBusyPort(t *testing.T) {
	msg := formatListenError(syscall.EADDRINUSE, 5050, "0.0.0.0:5050")
	if !strings.Contains(msg, "already in use by another application") || !strings.Contains(msg, "--port") {
		t.Fatalf("expected actionable busy-port error, got: %s", msg)
	}
}
