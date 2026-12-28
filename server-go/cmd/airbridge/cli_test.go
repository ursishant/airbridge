package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
)

func TestParseCLIFlags(t *testing.T) {
	t.Run("help long and short", func(t *testing.T) {
		for _, arg := range []string{"--help", "-h"} {
			opts, err := parseCLI([]string{arg})
			if err != nil {
				t.Fatalf("%s: unexpected error: %v", arg, err)
			}
			if !opts.Help {
				t.Fatalf("%s: expected Help=true", arg)
			}
		}
	})

	t.Run("version long and short", func(t *testing.T) {
		for _, arg := range []string{"--version", "-v"} {
			opts, err := parseCLI([]string{arg})
			if err != nil {
				t.Fatalf("%s: unexpected error: %v", arg, err)
			}
			if !opts.Version {
				t.Fatalf("%s: expected Version=true", arg)
			}
		}
	})

	t.Run("all runtime flags", func(t *testing.T) {
		opts, err := parseCLI([]string{
			"--hidden",
			"--no-open",
			"--port", "6060",
			"--https-port", "6443",
			"--host", "127.0.0.1",
			"--data-dir", "/tmp/ab-data",
			"--uploads-dir", "/tmp/ab-uploads",
			"--public-dir", "/tmp/ab-public",
			"--disable-https",
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !opts.Hidden || !opts.NoOpen || !opts.DisableHTTPS {
			t.Fatalf("expected bool flags true, got %+v", opts)
		}
		if opts.Port != 6060 || opts.HTTPSPort != 6443 {
			t.Fatalf("unexpected ports: %+v", opts)
		}
		if opts.Host != "127.0.0.1" || opts.DataDir != "/tmp/ab-data" || opts.UploadsDir != "/tmp/ab-uploads" || opts.PublicDir != "/tmp/ab-public" {
			t.Fatalf("unexpected string flags: %+v", opts)
		}
	})
}

func TestParseCLIErrors(t *testing.T) {
	cases := []struct {
		name string
		args []string
	}{
		{name: "unknown flag", args: []string{"--foo"}},
		{name: "unexpected subcommand", args: []string{"send", "file.txt"}},
		{name: "negative port", args: []string{"--port", "-1"}},
		{name: "port above 65535", args: []string{"--port", "70000"}},
		{name: "negative https port", args: []string{"--https-port", "-5"}},
		{name: "https port above 65535", args: []string{"--https-port", "65536"}},
		{name: "empty host", args: []string{"--host", "   "}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := parseCLI(tc.args); err == nil {
				t.Fatalf("expected error for args %v, got nil", tc.args)
			}
		})
	}
}

func TestHiddenAndNoOpenDisableAutoOpen(t *testing.T) {
	t.Setenv("AUTO_OPEN", "")
	t.Setenv("AIRBRIDGE_DATA_DIR", t.TempDir())

	baseCfg := config.Load()
	if !baseCfg.AutoOpen {
		t.Fatalf("expected default AutoOpen=true from config.Load()")
	}

	for _, flagArg := range []string{"--hidden", "--no-open"} {
		t.Run(flagArg, func(t *testing.T) {
			cfg := baseCfg
			opts, err := parseCLI([]string{flagArg})
			if err != nil {
				t.Fatalf("parseCLI(%s): %v", flagArg, err)
			}
			applyCLIFlags(&cfg, opts)
			if cfg.AutoOpen {
				t.Fatalf("expected %s to set AutoOpen=false", flagArg)
			}
		})
	}
}

func TestCLIFlagsOverrideEnvAndConfigJSON(t *testing.T) {
	customDataDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(customDataDir, "config.json"), []byte(`{
		"port": 6001,
		"httpsPort": 6441,
		"uploadsDir": "/from-config",
		"autoOpen": true
	}`), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Setenv("PORT", "7001")
	t.Setenv("HTTPS_PORT", "7441")
	t.Setenv("HOST", "127.0.0.1")
	t.Setenv("AIRBRIDGE_UPLOADS_DIR", "/from-env")
	t.Setenv("AIRBRIDGE_PUBLIC_DIR", "/env-public")
	t.Setenv("AUTO_OPEN", "true")
	t.Setenv("DISABLE_HTTPS", "0")

	opts, err := parseCLI([]string{
		"--data-dir", customDataDir,
		"--port", "8001",
		"--https-port", "8441",
		"--host", "0.0.0.0",
		"--uploads-dir", "/from-cli",
		"--public-dir", "/cli-public",
		"--disable-https",
		"--hidden",
	})
	if err != nil {
		t.Fatalf("parseCLI failed: %v", err)
	}

	cfg := config.LoadWithDataDir(opts.DataDir)
	applyCLIFlags(&cfg, opts)

	if cfg.DataDir != customDataDir {
		t.Fatalf("expected DataDir=%q, got %q", customDataDir, cfg.DataDir)
	}
	if cfg.Port != 8001 {
		t.Fatalf("expected CLI Port=8001, got %d", cfg.Port)
	}
	if cfg.HTTPSPort != 8441 {
		t.Fatalf("expected CLI HTTPSPort=8441, got %d", cfg.HTTPSPort)
	}
	if cfg.Host != "0.0.0.0" {
		t.Fatalf("expected CLI Host=0.0.0.0, got %q", cfg.Host)
	}
	if cfg.UploadsDir != "/from-cli" {
		t.Fatalf("expected CLI UploadsDir=/from-cli, got %q", cfg.UploadsDir)
	}
	if cfg.PublicDir != "/cli-public" {
		t.Fatalf("expected CLI PublicDir=/cli-public, got %q", cfg.PublicDir)
	}
	if !cfg.DisableTLS {
		t.Fatalf("expected CLI --disable-https to set DisableTLS=true")
	}
	if cfg.AutoOpen {
		t.Fatalf("expected CLI --hidden to override AUTO_OPEN=true")
	}
}

func TestProbeRunningAirBridge(t *testing.T) {
	t.Run("healthy AirBridge /api/info", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/info" {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"primaryIp":      "192.168.1.42",
				"port":           5050,
				"downloadsDir":   "~/Downloads/AirBridge",
				"officeSecurity": map[string]any{"enabled": false},
			})
		}))
		defer srv.Close()

		info, ok := probeRunningAirBridge(srv.URL, 500*time.Millisecond)
		if !ok {
			t.Fatalf("expected probe to confirm running AirBridge")
		}
		if info.PrimaryIP != "192.168.1.42" || info.Port != 5050 {
			t.Fatalf("unexpected info: %+v", info)
		}
	})

	t.Run("non-AirBridge HTTP server", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		}))
		defer srv.Close()

		if _, ok := probeRunningAirBridge(srv.URL, 500*time.Millisecond); ok {
			t.Fatalf("expected non-AirBridge server to fail probe")
		}
	})

	t.Run("unresponsive listener times out quickly", func(t *testing.T) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()
		done := make(chan struct{})
		defer close(done)
		go func() {
			for {
				conn, acceptErr := ln.Accept()
				if acceptErr != nil {
					return
				}
				go func(c net.Conn) {
					defer c.Close()
					<-done
				}(conn)
			}
		}()

		start := time.Now()
		_, ok := probeRunningAirBridge("http://"+ln.Addr().String(), 200*time.Millisecond)
		elapsed := time.Since(start)
		if ok {
			t.Fatalf("expected unresponsive listener to fail probe")
		}
		if elapsed >= time.Second {
			t.Fatalf("expected probe timeout under 1s, took %v", elapsed)
		}
	})
}

func TestHandleBindErrorBusyPortRunningAirBridge(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/info" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"primaryIp":      "192.168.1.25",
			"port":           srvPort(r.Host),
			"downloadsDir":   "~/Downloads/AirBridge",
			"officeSecurity": map[string]any{"enabled": false},
		})
	}))
	defer srv.Close()

	port := srv.Listener.Addr().(*net.TCPAddr).Port

	t.Run("opens browser when autoOpen is true", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		var openedURL string
		code := handleBindError(
			port,
			srv.Listener.Addr().String(),
			syscall.EADDRINUSE,
			true,
			&stdout,
			&stderr,
			probeRunningAirBridge,
			func(rawURL string) error {
				openedURL = rawURL
				return nil
			},
		)
		if code != 0 {
			t.Fatalf("expected exit code 0, got %d (stderr=%q)", code, stderr.String())
		}
		if !strings.Contains(stdout.String(), "AirBridge is already running") {
			t.Fatalf("expected already-running summary, got %q", stdout.String())
		}
		if !strings.Contains(openedURL, "http://localhost:") {
			t.Fatalf("expected browser open for localhost URL, got %q", openedURL)
		}
	})

	t.Run("skips browser when hidden/autoOpen is false", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		opened := false
		code := handleBindError(
			port,
			srv.Listener.Addr().String(),
			syscall.EADDRINUSE,
			false,
			&stdout,
			&stderr,
			probeRunningAirBridge,
			func(rawURL string) error {
				opened = true
				return nil
			},
		)
		if code != 0 {
			t.Fatalf("expected exit code 0, got %d (stderr=%q)", code, stderr.String())
		}
		if opened {
			t.Fatalf("expected browser not to open when hidden/autoOpen=false")
		}
	})
}

func TestHandleBindErrorBusyPortNonAirBridge(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	}))
	defer srv.Close()

	port := srv.Listener.Addr().(*net.TCPAddr).Port
	var stdout, stderr bytes.Buffer
	opened := false
	code := handleBindError(
		port,
		srv.Listener.Addr().String(),
		errors.New("listen tcp :5050: bind: address already in use"),
		true,
		&stdout,
		&stderr,
		probeRunningAirBridge,
		func(rawURL string) error {
			opened = true
			return nil
		},
	)
	if code != 1 {
		t.Fatalf("expected exit code 1, got %d", code)
	}
	if opened {
		t.Fatalf("expected browser not to open when port is held by another program")
	}
	errText := stderr.String()
	if !strings.Contains(errText, "already in use by another program") {
		t.Fatalf("expected plain-language port-in-use error, got %q", errText)
	}
	if !strings.Contains(errText, "--port") {
		t.Fatalf("expected --port suggestion, got %q", errText)
	}
}

func TestStartupBannerHasCleanCopy(t *testing.T) {
	var out bytes.Buffer
	writeStartupBanner(
		&out,
		config.Config{
			Version: "1.2.0",
			DataDir: "/tmp/data",
		},
		netinfo.Info{PrimaryIP: "192.168.1.10"},
		5050,
		5443,
		"AA:BB:CC",
		"/tmp/uploads",
		true,
	)

	text := out.String()
	if !strings.Contains(text, "AirBridge v1.2.0") {
		t.Fatalf("expected banner to contain AirBridge v1.2.0, got:\n%s", text)
	}
	for _, forbidden := range []string{"Phase 5", "Side-by-Side", "Go engine", "-tags embed_ui"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("banner must not contain %q, got:\n%s", forbidden, text)
		}
	}
}

func srvPort(hostPort string) int {
	_, portStr, err := net.SplitHostPort(hostPort)
	if err != nil {
		return 0
	}
	var p int
	for _, ch := range portStr {
		if ch < '0' || ch > '9' {
			return 0
		}
		p = p*10 + int(ch-'0')
	}
	return p
}
