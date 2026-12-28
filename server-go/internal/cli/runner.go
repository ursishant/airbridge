package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// Deps bundles external dependencies for Run to make every CLI path unit-testable.
type Deps struct {
	Version            string
	Stdout             io.Writer
	Stderr             io.Writer
	GOOS               string
	HomeDir            func() (string, error)
	Getenv             func(string) string
	OpenBrowser        func(rawURL string) error
	NewClient          func(port int) *Client
	ResolveDefaultPort func() int
}

func (d Deps) withDefaults() Deps {
	if d.Stdout == nil {
		d.Stdout = os.Stdout
	}
	if d.Stderr == nil {
		d.Stderr = os.Stderr
	}
	if strings.TrimSpace(d.GOOS) == "" {
		d.GOOS = runtime.GOOS
	}
	if d.HomeDir == nil {
		d.HomeDir = os.UserHomeDir
	}
	if d.Getenv == nil {
		d.Getenv = os.Getenv
	}
	if d.NewClient == nil {
		d.NewClient = NewLoopbackClient
	}
	if d.ResolveDefaultPort == nil {
		d.ResolveDefaultPort = func() int { return 5050 }
	}
	return d
}

// Run parses CLI arguments and executes lifecycle commands before the server
// loads state or opens listeners. If shouldStart is true, the caller should
// boot the AirBridge server applying the returned StartOptions.
func Run(ctx context.Context, args []string, deps Deps) (startOpts StartOptions, exitCode int, shouldStart bool) {
	deps = deps.withDefaults()

	parsed, err := Parse(args)
	if err != nil {
		fmt.Fprintf(deps.Stderr, "Error: %v\nRun 'airbridge --help' for usage.\n", err)
		return StartOptions{}, 1, false
	}

	if parsed.UnportedCmd != "" {
		fmt.Fprint(deps.Stderr, FormatUnportedMessage(parsed.UnportedCmd))
		return StartOptions{}, 1, false
	}

	if parsed.UnknownCmd != "" {
		fmt.Fprintf(deps.Stderr, "Error: unknown command %q.\nRun 'airbridge --help' for usage.\n", parsed.UnknownCmd)
		return StartOptions{}, 1, false
	}

	if parsed.ShowHelp || parsed.Command == CmdHelp {
		fmt.Fprint(deps.Stdout, FormatHelp(deps.Version))
		return StartOptions{}, 0, false
	}

	if parsed.ShowVersion || parsed.Command == CmdVersion {
		fmt.Fprintf(deps.Stdout, "airbridge v%s\n", deps.Version)
		return StartOptions{}, 0, false
	}

	port := deps.ResolveDefaultPort()
	if parsed.Start.PortSet {
		port = parsed.Start.Port
	}
	client := deps.NewClient(port)

	switch parsed.Command {
	case CmdStatus:
		return StartOptions{}, runStatus(ctx, client, port, parsed.JSON, deps), false
	case CmdOpen:
		return StartOptions{}, runOpen(ctx, client, port, deps), false
	case CmdStop:
		return StartOptions{}, runStop(ctx, client, port, parsed.JSON, deps), false
	case CmdRestart:
		return StartOptions{}, runRestart(ctx, client, port, parsed.JSON, deps), false
	case CmdStart:
		return runStartPreflight(ctx, client, port, parsed.Start, deps)
	default:
		fmt.Fprintf(deps.Stderr, "Error: unsupported command %q.\n", parsed.Command)
		return StartOptions{}, 1, false
	}
}

func runStartPreflight(ctx context.Context, client *Client, port int, opts StartOptions, deps Deps) (StartOptions, int, bool) {
	probe, _ := client.Probe(ctx)
	if probe.Running {
		fmt.Fprintf(deps.Stdout, "AirBridge is already running.\n")
		fmt.Fprintf(deps.Stdout, "  Local URL: %s\n", probe.LocalURL)
		if probe.LANURL != "" {
			fmt.Fprintf(deps.Stdout, "  LAN URL:   %s\n", probe.LANURL)
		}
		if probe.HTTPSURL != "" {
			fmt.Fprintf(deps.Stdout, "  HTTPS URL: %s\n", probe.HTTPSURL)
		}
		if probe.Version != "" {
			fmt.Fprintf(deps.Stdout, "  Version:   v%s\n", probe.Version)
		}
		if shouldOpenBrowserOnRelaunch(opts, deps) && deps.OpenBrowser != nil {
			if err := deps.OpenBrowser(probe.LocalURL); err != nil {
				fmt.Fprintf(deps.Stderr, "Warning: failed to open browser for %s: %v\n", probe.LocalURL, err)
			}
		}
		return StartOptions{}, 0, false
	}

	if probe.NotAirBridge {
		fmt.Fprintf(deps.Stderr, "%s\n", FormatPortInUseError(port))
		return StartOptions{}, 1, false
	}

	return opts, 0, true
}

func shouldOpenBrowserOnRelaunch(opts StartOptions, deps Deps) bool {
	if opts.Hidden || opts.NoOpen {
		return false
	}
	if raw := strings.TrimSpace(deps.Getenv("AUTO_OPEN")); raw != "" {
		if strings.EqualFold(raw, "false") || raw == "0" {
			return false
		}
	}
	return true
}

// FormatPortInUseError formats an actionable message when a non-AirBridge process holds the port.
func FormatPortInUseError(port int) string {
	return fmt.Sprintf(
		"Error: Port %d is already in use by another application (not AirBridge).\n"+
			"Free port %d or start AirBridge on a different port with: airbridge --port <port>",
		port, port,
	)
}

func runStatus(ctx context.Context, client *Client, port int, asJSON bool, deps Deps) int {
	probe, _ := client.Probe(ctx)

	if asJSON {
		payload := map[string]any{
			"running": probe.Running,
			"port":    probe.Port,
		}
		if probe.Running {
			payload["localUrl"] = probe.LocalURL
			if probe.LANURL != "" {
				payload["lanUrl"] = probe.LANURL
			}
			if probe.HTTPSURL != "" {
				payload["httpsUrl"] = probe.HTTPSURL
			}
			if probe.HTTPSPort > 0 {
				payload["httpsPort"] = probe.HTTPSPort
			}
			if probe.Version != "" {
				payload["version"] = probe.Version
			}
			if probe.Engine != "" {
				payload["engine"] = probe.Engine
			}
			if probe.Hostname != "" {
				payload["hostname"] = probe.Hostname
			}
			payload["connectedCount"] = probe.ConnectedCount
		} else if probe.NotAirBridge {
			payload["portInUseByOther"] = true
			payload["error"] = fmt.Sprintf("Port %d is in use by another application", port)
		}
		writeIndentedJSON(deps.Stdout, payload)
		if probe.Running {
			return 0
		}
		return 1
	}

	if probe.Running {
		fmt.Fprintf(deps.Stdout, "AirBridge is running.\n")
		fmt.Fprintf(deps.Stdout, "  Local URL: %s\n", probe.LocalURL)
		if probe.LANURL != "" {
			fmt.Fprintf(deps.Stdout, "  LAN URL:   %s\n", probe.LANURL)
		}
		if probe.HTTPSURL != "" {
			fmt.Fprintf(deps.Stdout, "  HTTPS URL: %s\n", probe.HTTPSURL)
		}
		if probe.Version != "" {
			fmt.Fprintf(deps.Stdout, "  Version:   v%s\n", probe.Version)
		}
		fmt.Fprintf(deps.Stdout, "  Peers:     %d connected\n", probe.ConnectedCount)
		return 0
	}

	if probe.NotAirBridge {
		fmt.Fprintf(deps.Stderr, "%s\n", FormatPortInUseError(port))
		return 1
	}

	fmt.Fprintf(deps.Stdout, "AirBridge is not running on http://localhost:%d.\n", port)
	fmt.Fprintf(deps.Stdout, "Start it with: airbridge start\n")
	return 1
}

func runOpen(ctx context.Context, client *Client, port int, deps Deps) int {
	probe, _ := client.Probe(ctx)
	if !probe.Running {
		if probe.NotAirBridge {
			fmt.Fprintf(deps.Stderr, "%s\n", FormatPortInUseError(port))
			return 1
		}
		fmt.Fprintf(deps.Stderr, "AirBridge is not running on http://localhost:%d.\nStart it first with: airbridge start\n", port)
		return 1
	}

	if deps.OpenBrowser == nil {
		fmt.Fprintf(deps.Stdout, "Open AirBridge at: %s\n", probe.LocalURL)
		return 0
	}
	if err := deps.OpenBrowser(probe.LocalURL); err != nil {
		fmt.Fprintf(deps.Stderr, "Error: failed to open browser for %s: %v\n", probe.LocalURL, err)
		return 1
	}
	fmt.Fprintf(deps.Stdout, "Opened AirBridge in your browser: %s\n", probe.LocalURL)
	return 0
}

func runStop(ctx context.Context, client *Client, port int, asJSON bool, deps Deps) int {
	probe, _ := client.Probe(ctx)
	if !probe.Running {
		if probe.NotAirBridge {
			if asJSON {
				writeIndentedJSON(deps.Stdout, map[string]any{
					"stopped":          false,
					"running":          false,
					"port":             port,
					"portInUseByOther": true,
					"error":            fmt.Sprintf("Port %d is in use by another application", port),
				})
			} else {
				fmt.Fprintf(deps.Stderr, "%s\n", FormatPortInUseError(port))
			}
			return 1
		}
		if asJSON {
			writeIndentedJSON(deps.Stdout, map[string]any{
				"stopped": false,
				"running": false,
				"port":    port,
				"message": fmt.Sprintf("AirBridge is not running on http://localhost:%d", port),
			})
		} else {
			fmt.Fprintf(deps.Stderr, "AirBridge is not running on http://localhost:%d.\n", port)
		}
		return 1
	}

	if _, err := client.Stop(ctx, probe.HostToken); err != nil {
		if asJSON {
			writeIndentedJSON(deps.Stdout, map[string]any{
				"stopped": false,
				"running": true,
				"port":    probe.Port,
				"error":   err.Error(),
			})
		} else {
			fmt.Fprintf(deps.Stderr, "Error: failed to stop AirBridge: %v\n", err)
		}
		return 1
	}

	homeDir, _ := deps.HomeDir()
	notice := ServiceManagerNotice(deps.GOOS, homeDir, deps.Getenv("XDG_CONFIG_HOME"))

	if asJSON {
		payload := map[string]any{
			"stopped":  true,
			"port":     probe.Port,
			"localUrl": probe.LocalURL,
		}
		if notice != "" {
			payload["serviceManagerNote"] = notice
		}
		writeIndentedJSON(deps.Stdout, payload)
		return 0
	}

	fmt.Fprintf(deps.Stdout, "AirBridge server stopped (%s).\n", probe.LocalURL)
	if notice != "" {
		fmt.Fprintf(deps.Stdout, "Note: %s\n", notice)
	}
	return 0
}

func runRestart(ctx context.Context, client *Client, port int, asJSON bool, deps Deps) int {
	probe, _ := client.Probe(ctx)
	if !probe.Running {
		if probe.NotAirBridge {
			if asJSON {
				writeIndentedJSON(deps.Stdout, map[string]any{
					"restarted":        false,
					"running":          false,
					"port":             port,
					"portInUseByOther": true,
					"error":            fmt.Sprintf("Port %d is in use by another application", port),
				})
			} else {
				fmt.Fprintf(deps.Stderr, "%s\n", FormatPortInUseError(port))
			}
			return 1
		}
		if asJSON {
			writeIndentedJSON(deps.Stdout, map[string]any{
				"restarted": false,
				"running":   false,
				"port":      port,
				"message":   fmt.Sprintf("AirBridge is not running on http://localhost:%d", port),
			})
		} else {
			fmt.Fprintf(deps.Stderr, "AirBridge is not running on http://localhost:%d.\nStart it with: airbridge start\n", port)
		}
		return 1
	}

	resp, err := client.Restart(ctx, probe.HostToken)
	if err != nil {
		if asJSON {
			writeIndentedJSON(deps.Stdout, map[string]any{
				"restarted": false,
				"running":   true,
				"port":      probe.Port,
				"error":     err.Error(),
			})
		} else {
			fmt.Fprintf(deps.Stderr, "Error: failed to restart AirBridge: %v\n", err)
		}
		return 1
	}

	targetURL := resp.RedirectURL
	if targetURL == "" {
		targetURL = probe.LocalURL
	}
	if !resp.Bound {
		// Give a non-staged listener rebind a moment to come back up.
		_ = client.WaitHealthy(ctx, targetURL, 2*time.Second)
	}

	if asJSON {
		payload := map[string]any{
			"restarted": true,
			"localUrl":  targetURL,
			"staged":    resp.Staged,
		}
		if resp.PrimaryURL != "" {
			payload["lanUrl"] = resp.PrimaryURL
		}
		if resp.HTTPSRedirectURL != "" {
			payload["httpsUrl"] = resp.HTTPSRedirectURL
		}
		writeIndentedJSON(deps.Stdout, payload)
		return 0
	}

	fmt.Fprintf(deps.Stdout, "AirBridge server restarted.\n")
	fmt.Fprintf(deps.Stdout, "  Local URL: %s\n", targetURL)
	if resp.PrimaryURL != "" {
		fmt.Fprintf(deps.Stdout, "  LAN URL:   %s\n", resp.PrimaryURL)
	}
	return 0
}

// ServiceManagerNotice checks (read-only) whether a background service manager
// configuration is installed and returns user guidance if it may restart AirBridge.
func ServiceManagerNotice(goos, homeDir, xdgConfigHome string) string {
	homeDir = strings.TrimSpace(homeDir)
	switch goos {
	case "darwin":
		if homeDir == "" {
			return ""
		}
		plistPath := filepath.Join(homeDir, "Library", "LaunchAgents", "com.airbridge.server.plist")
		if _, err := os.Stat(plistPath); err == nil {
			return fmt.Sprintf(
				"macOS LaunchAgent (com.airbridge.server) is installed and may restart AirBridge automatically if KeepAlive is enabled. To keep it stopped, run: launchctl unload %s",
				plistPath,
			)
		}
	case "linux":
		configRoot := strings.TrimSpace(xdgConfigHome)
		if configRoot == "" && homeDir != "" {
			configRoot = filepath.Join(homeDir, ".config")
		}
		if configRoot == "" {
			return ""
		}
		unitPath := filepath.Join(configRoot, "systemd", "user", "airbridge.service")
		if _, err := os.Stat(unitPath); err == nil {
			return "Linux systemd user service (airbridge.service) is installed and may restart AirBridge automatically (Restart=on-failure). To manage the service directly, run: systemctl --user stop airbridge.service"
		}
	}
	return ""
}

func writeIndentedJSON(w io.Writer, v any) {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}
