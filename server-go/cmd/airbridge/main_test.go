package main

import (
	"crypto/tls"
	"net"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

func envMap(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

func TestApplyStartupNetworkConfigPreservesConfigJSONPortsOnFirstBoot(t *testing.T) {
	cfg := config.Config{Port: 6060, HTTPSPort: 6443}
	st := state.New()

	applyStartupNetworkConfig(&cfg, st, false, envMap(map[string]string{}))

	if cfg.Port != 6060 || cfg.HTTPSPort != 6443 {
		t.Fatalf("expected config.json ports 6060/6443, got %d/%d", cfg.Port, cfg.HTTPSPort)
	}
	ns := st.NetworkSettings()
	if ns.HTTPPort != 6060 || ns.HTTPSPort != 6443 {
		t.Fatalf("expected seeded state NetworkSettings 6060/6443, got %d/%d", ns.HTTPPort, ns.HTTPSPort)
	}
}

func TestApplyStartupNetworkConfigEnvOverridesConfigJSON(t *testing.T) {
	cfg := config.Config{Port: 7070, HTTPSPort: 6443}
	st := state.New()

	applyStartupNetworkConfig(&cfg, st, false, envMap(map[string]string{
		"PORT": "7070",
	}))

	if cfg.Port != 7070 || cfg.HTTPSPort != 6443 {
		t.Fatalf("expected env PORT 7070 and config.json HTTPSPort 6443, got %d/%d", cfg.Port, cfg.HTTPSPort)
	}
	ns := st.NetworkSettings()
	if ns.HTTPPort != 5050 || ns.HTTPSPort != 6443 {
		t.Fatalf("expected env PORT not to overwrite default HTTPPort in state, got %d/%d", ns.HTTPPort, ns.HTTPSPort)
	}
}

func TestApplyStartupNetworkConfigPersistedStateOverridesConfigJSON(t *testing.T) {
	cfg := config.Config{Port: 6060, HTTPSPort: 6443}
	st := state.New()
	st.SetNetworkSettings(netinfo.NetworkSettings{
		HTTPPort:     8080,
		HTTPSEnabled: true,
		HTTPSPort:    8443,
	})

	applyStartupNetworkConfig(&cfg, st, true, envMap(map[string]string{}))

	if cfg.Port != 8080 || cfg.HTTPSPort != 8443 {
		t.Fatalf("expected persisted state.json ports 8080/8443, got %d/%d", cfg.Port, cfg.HTTPSPort)
	}
}

func TestApplyStartupNetworkConfigEnvOverridesPersistedState(t *testing.T) {
	cfg := config.Config{Port: 9090, HTTPSPort: 9443}
	st := state.New()
	st.SetNetworkSettings(netinfo.NetworkSettings{
		HTTPPort:     8080,
		HTTPSEnabled: true,
		HTTPSPort:    8443,
	})

	applyStartupNetworkConfig(&cfg, st, true, envMap(map[string]string{
		"PORT":       "9090",
		"HTTPS_PORT": "9443",
	}))

	if cfg.Port != 9090 || cfg.HTTPSPort != 9443 {
		t.Fatalf("expected env ports 9090/9443, got %d/%d", cfg.Port, cfg.HTTPSPort)
	}
}

func TestApplyStartupNetworkConfigDefaultsWhenUnset(t *testing.T) {
	cfg := config.Config{Port: 5050, HTTPSPort: 5443}
	st := state.New()

	applyStartupNetworkConfig(&cfg, st, false, envMap(map[string]string{}))

	if cfg.Port != 5050 || cfg.HTTPSPort != 5443 || cfg.DisableTLS {
		t.Fatalf("expected defaults 5050/5443 with TLS enabled, got %+v", cfg)
	}
}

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
