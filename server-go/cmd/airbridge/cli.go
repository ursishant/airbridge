package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"strings"
	"syscall"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
)

const defaultProbeTimeout = 750 * time.Millisecond

type cliOptions struct {
	Help         bool
	Version      bool
	Hidden       bool
	NoOpen       bool
	Port         int
	HTTPSPort    int
	Host         string
	DataDir      string
	UploadsDir   string
	PublicDir    string
	DisableHTTPS bool

	setFlags map[string]bool
}

func (o cliOptions) has(name string) bool {
	return o.setFlags != nil && o.setFlags[name]
}

func parseCLI(args []string) (cliOptions, error) {
	var opts cliOptions
	fs := flag.NewFlagSet("airbridge", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	fs.BoolVar(&opts.Help, "h", false, "Show help message and exit")
	fs.BoolVar(&opts.Help, "help", false, "Show help message and exit")
	fs.BoolVar(&opts.Version, "v", false, "Show version and exit")
	fs.BoolVar(&opts.Version, "version", false, "Show version and exit")
	fs.BoolVar(&opts.Hidden, "hidden", false, "Run silently in the background without opening a browser")
	fs.BoolVar(&opts.NoOpen, "no-open", false, "Do not open the web interface in a browser on startup")
	fs.IntVar(&opts.Port, "port", 0, "HTTP listen port (overrides PORT)")
	fs.IntVar(&opts.HTTPSPort, "https-port", 0, "HTTPS listen port (overrides HTTPS_PORT)")
	fs.StringVar(&opts.Host, "host", "", "Bind host address (overrides HOST)")
	fs.StringVar(&opts.DataDir, "data-dir", "", "Data directory path (overrides AIRBRIDGE_DATA_DIR)")
	fs.StringVar(&opts.UploadsDir, "uploads-dir", "", "Downloads/uploads directory path (overrides AIRBRIDGE_UPLOADS_DIR)")
	fs.StringVar(&opts.PublicDir, "public-dir", "", "Web UI assets directory path (overrides AIRBRIDGE_PUBLIC_DIR)")
	fs.BoolVar(&opts.DisableHTTPS, "disable-https", false, "Disable the HTTPS listener (overrides DISABLE_HTTPS)")

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			opts.Help = true
			return opts, nil
		}
		return opts, err
	}

	opts.setFlags = make(map[string]bool)
	fs.Visit(func(f *flag.Flag) {
		opts.setFlags[f.Name] = true
	})

	if opts.Help || opts.Version {
		return opts, nil
	}

	if extra := fs.Args(); len(extra) > 0 {
		return opts, fmt.Errorf("unexpected argument %q (AirBridge server does not accept positional arguments or subcommands)", extra[0])
	}

	if opts.has("port") && (opts.Port < 0 || opts.Port > 65535) {
		return opts, fmt.Errorf("invalid value %d for --port: must be between 0 and 65535", opts.Port)
	}
	if opts.has("https-port") && (opts.HTTPSPort < 0 || opts.HTTPSPort > 65535) {
		return opts, fmt.Errorf("invalid value %d for --https-port: must be between 0 and 65535", opts.HTTPSPort)
	}
	if opts.has("host") && strings.TrimSpace(opts.Host) == "" {
		return opts, fmt.Errorf("invalid value for --host: host address cannot be empty")
	}

	opts.Host = strings.TrimSpace(opts.Host)
	opts.DataDir = strings.TrimSpace(opts.DataDir)
	opts.UploadsDir = strings.TrimSpace(opts.UploadsDir)
	opts.PublicDir = strings.TrimSpace(opts.PublicDir)

	return opts, nil
}

func writeUsage(w io.Writer) {
	fmt.Fprintln(w, "Usage: airbridge [flags]")
	fmt.Fprintln(w)
	fmt.Fprintln(w, "Start the AirBridge local network file transfer server.")
	fmt.Fprintln(w)
	fmt.Fprintln(w, "Flags:")
	fmt.Fprintln(w, "  -h, --help                 Show this help message and exit")
	fmt.Fprintln(w, "  -v, --version              Show version information and exit")
	fmt.Fprintln(w, "      --hidden               Start silently without opening a browser tab")
	fmt.Fprintln(w, "      --no-open              Do not open a browser tab on startup")
	fmt.Fprintln(w, "      --port <port>          HTTP listen port (default 5050, env PORT)")
	fmt.Fprintln(w, "      --https-port <port>    HTTPS listen port (default 5443, env HTTPS_PORT)")
	fmt.Fprintln(w, "      --host <address>       Bind host address (default 0.0.0.0, env HOST)")
	fmt.Fprintln(w, "      --data-dir <path>      Configuration and state directory (env AIRBRIDGE_DATA_DIR)")
	fmt.Fprintln(w, "      --uploads-dir <path>   File save directory (env AIRBRIDGE_UPLOADS_DIR)")
	fmt.Fprintln(w, "      --public-dir <path>    Web interface assets directory (env AIRBRIDGE_PUBLIC_DIR)")
	fmt.Fprintln(w, "      --disable-https        Disable the HTTPS listener (env DISABLE_HTTPS=1)")
}

func applyCLIFlags(cfg *config.Config, opts cliOptions) {
	if opts.has("port") {
		cfg.Port = opts.Port
	}
	if opts.has("https-port") {
		cfg.HTTPSPort = opts.HTTPSPort
	}
	if opts.has("host") {
		cfg.Host = opts.Host
	}
	if opts.has("data-dir") && opts.DataDir != "" {
		cfg.DataDir = opts.DataDir
	}
	if opts.has("uploads-dir") && opts.UploadsDir != "" {
		cfg.UploadsDir = opts.UploadsDir
	}
	if opts.has("public-dir") {
		cfg.PublicDir = opts.PublicDir
	}
	if opts.has("disable-https") {
		cfg.DisableTLS = opts.DisableHTTPS
	}
	if opts.Hidden || opts.NoOpen {
		cfg.AutoOpen = false
	}
}

type runningServerInfo struct {
	PrimaryIP      string          `json:"primaryIp"`
	Port           int             `json:"port"`
	URL            string          `json:"url"`
	HTTPSPort      int             `json:"httpsPort"`
	HTTPSURL       string          `json:"httpsUrl"`
	DownloadsDir   string          `json:"downloadsDir"`
	OfficeSecurity json.RawMessage `json:"officeSecurity"`
}

func probeRunningAirBridge(baseURL string, timeout time.Duration) (runningServerInfo, bool) {
	if timeout <= 0 {
		timeout = defaultProbeTimeout
	}
	client := &http.Client{Timeout: timeout}
	req, err := http.NewRequest(http.MethodGet, strings.TrimRight(baseURL, "/")+"/api/info", nil)
	if err != nil {
		return runningServerInfo{}, false
	}
	resp, err := client.Do(req)
	if err != nil {
		return runningServerInfo{}, false
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return runningServerInfo{}, false
	}

	var info runningServerInfo
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&info); err != nil {
		return runningServerInfo{}, false
	}

	trimmedOffice := strings.TrimSpace(string(info.OfficeSecurity))
	if trimmedOffice == "" || trimmedOffice == "null" {
		return runningServerInfo{}, false
	}
	if info.PrimaryIP == "" && info.Port <= 0 && info.URL == "" {
		return runningServerInfo{}, false
	}
	return info, true
}

func handleBindError(
	port int,
	addr string,
	bindErr error,
	autoOpen bool,
	stdout io.Writer,
	stderr io.Writer,
	probeFn func(baseURL string, timeout time.Duration) (runningServerInfo, bool),
	openFn func(rawURL string) error,
) int {
	if port > 0 && probeFn != nil {
		localURL := fmt.Sprintf("http://localhost:%d", port)
		if info, ok := probeFn(localURL, defaultProbeTimeout); ok {
			fmt.Fprintln(stdout, "============================================================")
			fmt.Fprintln(stdout, "   AirBridge is already running")
			fmt.Fprintln(stdout, "============================================================")
			fmt.Fprintf(stdout, "  Localhost:         %s\n", localURL)
			if info.PrimaryIP != "" {
				lanPort := port
				if info.Port > 0 {
					lanPort = info.Port
				}
				fmt.Fprintf(stdout, "  Network (LAN IP):  http://%s:%d\n", info.PrimaryIP, lanPort)
			}
			if info.DownloadsDir != "" {
				fmt.Fprintf(stdout, "  Save Directory:    %s\n", info.DownloadsDir)
			}
			if autoOpen {
				fmt.Fprintln(stdout, "  Opening in your browser...")
			}
			fmt.Fprintln(stdout, "============================================================")
			if autoOpen && openFn != nil {
				if err := openFn(localURL); err != nil {
					fmt.Fprintf(stderr, "warning: failed to open browser for %s: %v\n", localURL, err)
				}
			}
			return 0
		}
	}

	suggestedPort := 5051
	if port == suggestedPort {
		suggestedPort = 5052
	}
	if isAddrInUseError(bindErr) {
		fmt.Fprintf(stderr, "Error: Port %d is already in use by another program.\n", port)
		fmt.Fprintf(stderr, "Choose a different port with --port %d (for example: airbridge --port %d).\n", suggestedPort, suggestedPort)
	} else {
		fmt.Fprintf(stderr, "Error: Could not listen on %s: %v\n", addr, bindErr)
		fmt.Fprintf(stderr, "Try a different port with --port %d (for example: airbridge --port %d).\n", suggestedPort, suggestedPort)
	}
	return 1
}

func isAddrInUseError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.EADDRINUSE) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "address already in use") ||
		strings.Contains(msg, "only one usage of each socket address")
}

func writeStartupBanner(
	w io.Writer,
	cfg config.Config,
	info netinfo.Info,
	listenPort int,
	httpsPort int,
	tlsFingerprint string,
	saveDir string,
	hasEmbeddedUI bool,
) {
	fmt.Fprintln(w, "============================================================")
	fmt.Fprintf(w, "   AirBridge v%s\n", cfg.Version)
	fmt.Fprintln(w, "============================================================")
	fmt.Fprintf(w, "  Default (LAN IP):  http://%s:%d\n", info.PrimaryIP, listenPort)
	fmt.Fprintf(w, "  Localhost:         http://localhost:%d\n", listenPort)
	if httpsPort > 0 && tlsFingerprint != "" {
		fmt.Fprintf(w, "  HTTPS (LAN IP):    https://%s:%d\n", info.PrimaryIP, httpsPort)
		fmt.Fprintf(w, "  TLS Fingerprint:   %s\n", tlsFingerprint)
	}
	fmt.Fprintf(w, "  Save Directory:    %s\n", saveDir)
	fmt.Fprintf(w, "  Data Directory:    %s\n", cfg.DataDir)
	if cfg.PublicDir != "" {
		fmt.Fprintf(w, "  Public Dir:        %s\n", cfg.PublicDir)
	} else if hasEmbeddedUI {
		fmt.Fprintf(w, "  UI Bundle:         embedded\n")
	}
	fmt.Fprintln(w, "============================================================")
}
