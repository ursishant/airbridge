package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestParseCommandRoutingAndFlags(t *testing.T) {
	t.Parallel()

	t.Run("default invocation", func(t *testing.T) {
		p, err := Parse(nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if p.Command != CmdStart {
			t.Fatalf("expected CmdStart, got %q", p.Command)
		}
		if p.Start.PortSet || p.Start.Hidden || p.Start.NoOpen {
			t.Fatalf("expected default start options, got %+v", p.Start)
		}
	})

	t.Run("start with flags", func(t *testing.T) {
		p, err := Parse([]string{"start", "--hidden", "--no-open", "--port", "6060", "--https-port", "6443", "--host", "127.0.0.1", "--disable-https"})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if p.Command != CmdStart {
			t.Fatalf("expected CmdStart, got %q", p.Command)
		}
		if !p.Start.Hidden || !p.Start.NoOpen || !p.Start.PortSet || p.Start.Port != 6060 ||
			!p.Start.HTTPSPortSet || p.Start.HTTPSPort != 6443 ||
			!p.Start.HostSet || p.Start.Host != "127.0.0.1" ||
			!p.Start.DisableHTTPSSet || !p.Start.DisableHTTPS {
			t.Fatalf("unexpected start options: %+v", p.Start)
		}
	})

	t.Run("flags before subcommand", func(t *testing.T) {
		p, err := Parse([]string{"--port", "5055", "status", "--json"})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if p.Command != CmdStatus {
			t.Fatalf("expected CmdStatus, got %q", p.Command)
		}
		if !p.Start.PortSet || p.Start.Port != 5055 || !p.JSON {
			t.Fatalf("unexpected parsed result: %+v", p)
		}
	})

	t.Run("short flags", func(t *testing.T) {
		p, err := Parse([]string{"-p", "5151", "--hidden"})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if p.Command != CmdStart || !p.Start.PortSet || p.Start.Port != 5151 || !p.Start.Hidden {
			t.Fatalf("unexpected parsed result: %+v", p)
		}
	})

	t.Run("help and version flags", func(t *testing.T) {
		for _, args := range [][]string{{"--help"}, {"-h"}, {"help"}, {"status", "--help"}, {"help", "status"}} {
			p, err := Parse(args)
			if err != nil {
				t.Fatalf("args %v: unexpected error: %v", args, err)
			}
			if !p.ShowHelp && p.Command != CmdHelp {
				t.Fatalf("args %v: expected help, got %+v", args, p)
			}
		}
		for _, args := range [][]string{{"--version"}, {"-v"}, {"version"}} {
			p, err := Parse(args)
			if err != nil {
				t.Fatalf("args %v: unexpected error: %v", args, err)
			}
			if !p.ShowVersion && p.Command != CmdVersion {
				t.Fatalf("args %v: expected version, got %+v", args, p)
			}
		}
	})

	t.Run("unknown flag and invalid port", func(t *testing.T) {
		if _, err := Parse([]string{"--nonexistent-flag"}); err == nil {
			t.Fatalf("expected error for unknown flag")
		}
		if _, err := Parse([]string{"start", "--port", "70000"}); err == nil {
			t.Fatalf("expected error for out-of-range port")
		}
		if _, err := Parse([]string{"start", "--https-port", "0"}); err == nil {
			t.Fatalf("expected error for invalid https-port")
		}
	})
}

func TestRunHelpVersionUnknownAndUnported(t *testing.T) {
	t.Parallel()

	t.Run("help exits 0 without starting server", func(t *testing.T) {
		for _, args := range [][]string{{"--help"}, {"-h"}, {"help"}} {
			var stdout, stderr bytes.Buffer
			_, code, shouldStart := Run(context.Background(), args, Deps{
				Version: "1.2.0",
				Stdout:  &stdout,
				Stderr:  &stderr,
			})
			if code != 0 || shouldStart {
				t.Fatalf("args %v: expected exit 0 and shouldStart=false, got code=%d shouldStart=%v", args, code, shouldStart)
			}
			out := stdout.String()
			if !strings.Contains(out, "AirBridge v1.2.0") || !strings.Contains(out, "status") || !strings.Contains(out, "--hidden") {
				t.Fatalf("args %v: unexpected help output:\n%s", args, out)
			}
			for _, forbidden := range []string{"Phase 5", "Side-by-Side", "-tags embed_ui"} {
				if strings.Contains(out, forbidden) {
					t.Fatalf("help output must not contain %q", forbidden)
				}
			}
		}
	})

	t.Run("version exits 0 without starting server", func(t *testing.T) {
		for _, args := range [][]string{{"--version"}, {"-v"}, {"version"}} {
			var stdout, stderr bytes.Buffer
			_, code, shouldStart := Run(context.Background(), args, Deps{
				Version: "1.2.0",
				Stdout:  &stdout,
				Stderr:  &stderr,
			})
			if code != 0 || shouldStart {
				t.Fatalf("args %v: expected exit 0 and shouldStart=false, got code=%d shouldStart=%v", args, code, shouldStart)
			}
			if strings.TrimSpace(stdout.String()) != "airbridge v1.2.0" {
				t.Fatalf("args %v: unexpected version output: %q", args, stdout.String())
			}
		}
	})

	t.Run("unported Node CLI subcommands exit non-zero with helpful message", func(t *testing.T) {
		unported := []string{"send", "ls", "get", "pull", "watch", "receive", "peers", "devices", "discover", "scan", "hosts", "clipboard", "paste"}
		for _, cmd := range unported {
			var stdout, stderr bytes.Buffer
			_, code, shouldStart := Run(context.Background(), []string{cmd, "extra-arg"}, Deps{
				Version: "1.2.0",
				Stdout:  &stdout,
				Stderr:  &stderr,
			})
			if code == 0 || shouldStart {
				t.Fatalf("cmd %q: expected non-zero exit and shouldStart=false, got code=%d shouldStart=%v", cmd, code, shouldStart)
			}
			if !strings.Contains(stderr.String(), "not available in this standalone AirBridge binary") {
				t.Fatalf("cmd %q: expected helpful unported message, got:\n%s", cmd, stderr.String())
			}
		}
	})

	t.Run("unknown flag exits non-zero", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		_, code, shouldStart := Run(context.Background(), []string{"--bogus"}, Deps{
			Version: "1.2.0",
			Stdout:  &stdout,
			Stderr:  &stderr,
		})
		if code == 0 || shouldStart {
			t.Fatalf("expected non-zero exit and shouldStart=false, got code=%d shouldStart=%v", code, shouldStart)
		}
		if !strings.Contains(stderr.String(), "Error:") {
			t.Fatalf("expected error output, got %q", stderr.String())
		}
	})

	t.Run("unknown command exits non-zero", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		_, code, shouldStart := Run(context.Background(), []string{"foobar"}, Deps{
			Version: "1.2.0",
			Stdout:  &stdout,
			Stderr:  &stderr,
		})
		if code == 0 || shouldStart {
			t.Fatalf("expected non-zero exit and shouldStart=false, got code=%d shouldStart=%v", code, shouldStart)
		}
		if !strings.Contains(stderr.String(), `unknown command "foobar"`) {
			t.Fatalf("expected unknown command message, got %q", stderr.String())
		}
	})
}

func newMockAirBridgeServer(t *testing.T, stopCalled, restartCalled *atomic.Int32, stagedRestart bool) *httptest.Server {
	t.Helper()
	const hostToken = "test-host-secret-token"
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/info":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"primaryIp":      "192.168.1.42",
				"port":           5050,
				"httpsPort":      5443,
				"url":            "http://192.168.1.42:5050",
				"httpsUrl":       "https://192.168.1.42:5443",
				"hostname":       "test-host",
				"connectedCount": 2,
				"officeSecurity": map[string]any{"enabled": false},
				"hostToken":      hostToken,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/health":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":  "ok",
				"engine":  "go",
				"version": "1.2.0",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/network-settings/stop":
			if r.Header.Get("X-AirBridge-Host-Token") != hostToken {
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]string{"error": "forbidden"})
				return
			}
			if stopCalled != nil {
				stopCalled.Add(1)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success":  true,
				"stopping": true,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/network-settings/restart":
			if r.Header.Get("X-AirBridge-Host-Token") != hostToken {
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]string{"error": "forbidden"})
				return
			}
			if restartCalled != nil {
				restartCalled.Add(1)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success":     true,
				"restarting":  true,
				"staged":      stagedRestart,
				"bound":       stagedRestart,
				"redirectUrl": srv.URL,
				"primaryUrl":  "http://192.168.1.42:5050",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func clientForServer(srv *httptest.Server) func(int) *Client {
	return func(port int) *Client {
		return &Client{
			BaseURL:    srv.URL,
			Port:       port,
			HTTPClient: srv.Client(),
		}
	}
}

func TestIntegrationLifecycleCommands(t *testing.T) {
	t.Parallel()

	var stopCalls atomic.Int32
	var restartCalls atomic.Int32
	srv := newMockAirBridgeServer(t, &stopCalls, &restartCalls, false)

	t.Run("status plain text", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		_, code, shouldStart := Run(context.Background(), []string{"status"}, Deps{
			Version:   "1.2.0",
			Stdout:    &stdout,
			Stderr:    &stderr,
			NewClient: clientForServer(srv),
		})
		if code != 0 || shouldStart {
			t.Fatalf("expected exit 0 and shouldStart=false, got code=%d shouldStart=%v stderr=%s", code, shouldStart, stderr.String())
		}
		out := stdout.String()
		for _, want := range []string{"AirBridge is running.", srv.URL, "http://192.168.1.42:5050", "v1.2.0"} {
			if !strings.Contains(out, want) {
				t.Fatalf("status output missing %q:\n%s", want, out)
			}
		}
	})

	t.Run("status --json", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		_, code, shouldStart := Run(context.Background(), []string{"status", "--json"}, Deps{
			Version:   "1.2.0",
			Stdout:    &stdout,
			Stderr:    &stderr,
			NewClient: clientForServer(srv),
		})
		if code != 0 || shouldStart {
			t.Fatalf("expected exit 0, got code=%d stderr=%s", code, stderr.String())
		}
		var payload map[string]any
		if err := json.Unmarshal(stdout.Bytes(), &payload); err != nil {
			t.Fatalf("invalid JSON output: %v\n%s", err, stdout.String())
		}
		if payload["running"] != true || payload["lanUrl"] != "http://192.168.1.42:5050" || payload["version"] != "1.2.0" {
			t.Fatalf("unexpected status JSON: %#v", payload)
		}
		if _, leaked := payload["hostToken"]; leaked {
			t.Fatalf("status --json must never expose hostToken")
		}
	})

	t.Run("open launches browser to local URL", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		openedURL := ""
		_, code, shouldStart := Run(context.Background(), []string{"open"}, Deps{
			Version:   "1.2.0",
			Stdout:    &stdout,
			Stderr:    &stderr,
			NewClient: clientForServer(srv),
			OpenBrowser: func(u string) error {
				openedURL = u
				return nil
			},
		})
		if code != 0 || shouldStart {
			t.Fatalf("expected exit 0, got code=%d stderr=%s", code, stderr.String())
		}
		if openedURL != srv.URL {
			t.Fatalf("expected browser opened to %q, got %q", srv.URL, openedURL)
		}
	})

	t.Run("single-instance relaunch opens browser unless --hidden or --no-open", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		openedURL := ""
		_, code, shouldStart := Run(context.Background(), nil, Deps{
			Version:   "1.2.0",
			Stdout:    &stdout,
			Stderr:    &stderr,
			Getenv:    func(string) string { return "" },
			NewClient: clientForServer(srv),
			OpenBrowser: func(u string) error {
				openedURL = u
				return nil
			},
		})
		if code != 0 || shouldStart {
			t.Fatalf("expected exit 0 and shouldStart=false, got code=%d shouldStart=%v", code, shouldStart)
		}
		if openedURL != srv.URL {
			t.Fatalf("expected browser opened to %q on relaunch, got %q", srv.URL, openedURL)
		}

		// With --hidden, browser must NOT open.
		for _, args := range [][]string{{"--hidden"}, {"start", "--hidden"}, {"start", "--no-open"}} {
			stdout.Reset()
			stderr.Reset()
			openedURL = ""
			_, code, shouldStart = Run(context.Background(), args, Deps{
				Version:   "1.2.0",
				Stdout:    &stdout,
				Stderr:    &stderr,
				Getenv:    func(string) string { return "" },
				NewClient: clientForServer(srv),
				OpenBrowser: func(u string) error {
					openedURL = u
					return nil
				},
			})
			if code != 0 || shouldStart {
				t.Fatalf("args %v: expected exit 0 and shouldStart=false, got code=%d shouldStart=%v", args, code, shouldStart)
			}
			if openedURL != "" {
				t.Fatalf("args %v: expected browser NOT to open, got %q", args, openedURL)
			}
		}
	})

	t.Run("restart calls loopback lifecycle endpoint", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		_, code, shouldStart := Run(context.Background(), []string{"restart"}, Deps{
			Version:   "1.2.0",
			Stdout:    &stdout,
			Stderr:    &stderr,
			NewClient: clientForServer(srv),
		})
		if code != 0 || shouldStart {
			t.Fatalf("expected exit 0, got code=%d stderr=%s", code, stderr.String())
		}
		if restartCalls.Load() != 1 {
			t.Fatalf("expected 1 restart API call, got %d", restartCalls.Load())
		}
		if !strings.Contains(stdout.String(), "AirBridge server restarted.") {
			t.Fatalf("unexpected restart output:\n%s", stdout.String())
		}
	})

	t.Run("stop calls loopback lifecycle endpoint and notes LaunchAgent on macOS", func(t *testing.T) {
		tmpHome := t.TempDir()
		plistDir := filepath.Join(tmpHome, "Library", "LaunchAgents")
		if err := os.MkdirAll(plistDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(plistDir, "com.airbridge.server.plist"), []byte("<plist/>"), 0o644); err != nil {
			t.Fatal(err)
		}

		var stdout, stderr bytes.Buffer
		_, code, shouldStart := Run(context.Background(), []string{"stop"}, Deps{
			Version:   "1.2.0",
			Stdout:    &stdout,
			Stderr:    &stderr,
			GOOS:      "darwin",
			HomeDir:   func() (string, error) { return tmpHome, nil },
			Getenv:    func(string) string { return "" },
			NewClient: clientForServer(srv),
		})
		if code != 0 || shouldStart {
			t.Fatalf("expected exit 0, got code=%d stderr=%s", code, stderr.String())
		}
		if stopCalls.Load() != 1 {
			t.Fatalf("expected 1 stop API call, got %d", stopCalls.Load())
		}
		out := stdout.String()
		if !strings.Contains(out, "AirBridge server stopped") || !strings.Contains(out, "KeepAlive") {
			t.Fatalf("expected stop confirmation and LaunchAgent KeepAlive note, got:\n%s", out)
		}
	})
}

func TestIntegrationPortOccupiedByNonAirBridge(t *testing.T) {
	t.Parallel()

	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte("<html><body>Other App</body></html>"))
	}))
	defer other.Close()

	var stdout, stderr bytes.Buffer
	_, code, shouldStart := Run(context.Background(), []string{"--port", "5050"}, Deps{
		Version:   "1.2.0",
		Stdout:    &stdout,
		Stderr:    &stderr,
		NewClient: clientForServer(other),
	})
	if code != 1 || shouldStart {
		t.Fatalf("expected exit code 1 and shouldStart=false when port is occupied by non-AirBridge, got code=%d shouldStart=%v", code, shouldStart)
	}
	if !strings.Contains(stderr.String(), "already in use by another application") {
		t.Fatalf("expected actionable port-in-use error, got:\n%s", stderr.String())
	}
}

func TestIntegrationNoServerRunningGuidance(t *testing.T) {
	t.Parallel()

	// Closed httptest server guarantees immediate connection refused.
	closed := httptest.NewServer(http.NotFoundHandler())
	closed.Close()

	for _, cmd := range []string{"status", "open", "stop", "restart"} {
		var stdout, stderr bytes.Buffer
		_, code, shouldStart := Run(context.Background(), []string{cmd}, Deps{
			Version:   "1.2.0",
			Stdout:    &stdout,
			Stderr:    &stderr,
			NewClient: clientForServer(closed),
		})
		if code != 1 || shouldStart {
			t.Fatalf("cmd %q: expected exit 1 and shouldStart=false when no server running, got code=%d shouldStart=%v", cmd, code, shouldStart)
		}
		combined := stdout.String() + stderr.String()
		if !strings.Contains(combined, "not running") {
			t.Fatalf("cmd %q: expected not-running guidance, got:\n%s", cmd, combined)
		}
	}

	// Default invocation when no server is running proceeds to start the server.
	var stdout, stderr bytes.Buffer
	opts, code, shouldStart := Run(context.Background(), []string{"start", "--hidden", "--port", "5099"}, Deps{
		Version:   "1.2.0",
		Stdout:    &stdout,
		Stderr:    &stderr,
		NewClient: clientForServer(closed),
	})
	if code != 0 || !shouldStart || !opts.Hidden || !opts.PortSet || opts.Port != 5099 {
		t.Fatalf("expected shouldStart=true with --hidden --port 5099, got code=%d shouldStart=%v opts=%+v", code, shouldStart, opts)
	}
}

func TestServiceManagerNoticeLinuxSystemd(t *testing.T) {
	t.Parallel()

	tmpConfig := t.TempDir()
	unitDir := filepath.Join(tmpConfig, "systemd", "user")
	if err := os.MkdirAll(unitDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(unitDir, "airbridge.service"), []byte("[Unit]\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	note := ServiceManagerNotice("linux", "/tmp/unused", tmpConfig)
	if !strings.Contains(note, "airbridge.service") || !strings.Contains(note, "Restart=on-failure") {
		t.Fatalf("expected Linux systemd notice, got %q", note)
	}
}
