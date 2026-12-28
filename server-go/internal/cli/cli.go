package cli

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"
)

// CommandName identifies a parsed CLI command.
type CommandName string

const (
	CmdStart   CommandName = "start"
	CmdStatus  CommandName = "status"
	CmdOpen    CommandName = "open"
	CmdStop    CommandName = "stop"
	CmdRestart CommandName = "restart"
	CmdVersion CommandName = "version"
	CmdHelp    CommandName = "help"
)

// UnportedNodeCommands lists Node.js CLI subcommands (and aliases) that are
// intentionally not ported into the standalone Go binary.
var UnportedNodeCommands = map[string]string{
	"send":      "send",
	"ls":        "ls",
	"get":       "get",
	"pull":      "get",
	"watch":     "watch",
	"receive":   "watch",
	"peers":     "peers",
	"devices":   "peers",
	"discover":  "discover",
	"scan":      "discover",
	"hosts":     "hosts",
	"clipboard": "clipboard",
	"paste":     "paste",
}

// StartOptions holds explicit CLI flag overrides passed when starting the server.
type StartOptions struct {
	Port            int
	PortSet         bool
	HTTPSPort       int
	HTTPSPortSet    bool
	Host            string
	HostSet         bool
	DisableHTTPS    bool
	DisableHTTPSSet bool
	Hidden          bool
	NoOpen          bool
}

// ParsedCommand represents the result of parsing os.Args[1:].
type ParsedCommand struct {
	Command     CommandName
	HelpTarget  string
	UnportedCmd string
	UnknownCmd  string

	ShowHelp    bool
	ShowVersion bool
	JSON        bool

	Start StartOptions
}

// Parse routes args into a command and parses flags using Go's standard flag.FlagSet.
func Parse(args []string) (ParsedCommand, error) {
	var parsed ParsedCommand

	if len(args) == 0 {
		parsed.Command = CmdStart
		return parsed, nil
	}

	first := strings.TrimSpace(args[0])
	if !strings.HasPrefix(first, "-") {
		cmd, rest, recognized := routeSubcommand(first, args[1:], &parsed)
		if !recognized {
			return parsed, nil
		}
		parsed.Command = cmd
		if err := parseFlagsForCommand(cmd, rest, &parsed); err != nil {
			return parsed, err
		}
		return parsed, nil
	}

	// Flags came first (default invocation or global flags like --help / --version,
	// or flags preceding a subcommand like --port 5055 status).
	parsed.Command = CmdStart
	fs := newFlagSet("airbridge", &parsed)
	if err := fs.Parse(args); err != nil {
		return parsed, err
	}
	applyVisitedFlags(fs, &parsed)

	if parsed.ShowHelp || parsed.ShowVersion {
		return parsed, nil
	}

	remaining := fs.Args()
	if len(remaining) == 0 {
		return parsed, validatePorts(&parsed)
	}

	sub := strings.TrimSpace(remaining[0])
	cmd, rest, recognized := routeSubcommand(sub, remaining[1:], &parsed)
	if !recognized {
		return parsed, nil
	}
	parsed.Command = cmd
	if len(rest) > 0 {
		if err := parseFlagsForCommand(cmd, rest, &parsed); err != nil {
			return parsed, err
		}
	}
	return parsed, validatePorts(&parsed)
}

func routeSubcommand(token string, rest []string, parsed *ParsedCommand) (CommandName, []string, bool) {
	lower := strings.ToLower(token)
	switch lower {
	case "start":
		return CmdStart, rest, true
	case "status":
		return CmdStatus, rest, true
	case "open":
		return CmdOpen, rest, true
	case "stop":
		return CmdStop, rest, true
	case "restart":
		return CmdRestart, rest, true
	case "version":
		return CmdVersion, rest, true
	case "help":
		if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
			parsed.HelpTarget = strings.ToLower(strings.TrimSpace(rest[0]))
			rest = rest[1:]
		}
		return CmdHelp, rest, true
	default:
		if canonical, ok := UnportedNodeCommands[lower]; ok {
			parsed.UnportedCmd = canonical
			return "", nil, false
		}
		parsed.UnknownCmd = token
		return "", nil, false
	}
}

func parseFlagsForCommand(cmd CommandName, args []string, parsed *ParsedCommand) error {
	fs := newFlagSet(string(cmd), parsed)
	if err := fs.Parse(args); err != nil {
		return err
	}
	applyVisitedFlags(fs, parsed)
	if parsed.ShowHelp || parsed.ShowVersion {
		return nil
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q for %q", fs.Arg(0), cmd)
	}
	return validatePorts(parsed)
}

func newFlagSet(name string, parsed *ParsedCommand) *flag.FlagSet {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	fs.BoolVar(&parsed.ShowHelp, "help", parsed.ShowHelp, "Show help message")
	fs.BoolVar(&parsed.ShowHelp, "h", parsed.ShowHelp, "Show help message")
	fs.BoolVar(&parsed.ShowVersion, "version", parsed.ShowVersion, "Show version")
	fs.BoolVar(&parsed.ShowVersion, "v", parsed.ShowVersion, "Show version")

	fs.BoolVar(&parsed.Start.Hidden, "hidden", parsed.Start.Hidden, "Start without opening the browser")
	fs.BoolVar(&parsed.Start.NoOpen, "no-open", parsed.Start.NoOpen, "Do not open the browser automatically")
	fs.IntVar(&parsed.Start.Port, "port", parsed.Start.Port, "HTTP server port")
	fs.IntVar(&parsed.Start.Port, "p", parsed.Start.Port, "HTTP server port")
	fs.IntVar(&parsed.Start.HTTPSPort, "https-port", parsed.Start.HTTPSPort, "HTTPS server port")
	fs.StringVar(&parsed.Start.Host, "host", parsed.Start.Host, "Bind host address")
	fs.BoolVar(&parsed.JSON, "json", parsed.JSON, "Output in JSON format")
	fs.BoolVar(&parsed.Start.DisableHTTPS, "disable-https", parsed.Start.DisableHTTPS, "Disable HTTPS listener")

	return fs
}

func applyVisitedFlags(fs *flag.FlagSet, parsed *ParsedCommand) {
	fs.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "port", "p":
			parsed.Start.PortSet = true
		case "https-port":
			parsed.Start.HTTPSPortSet = true
		case "host":
			parsed.Start.HostSet = true
		case "disable-https":
			parsed.Start.DisableHTTPSSet = true
		}
	})
}

func validatePorts(parsed *ParsedCommand) error {
	if parsed.Start.PortSet && (parsed.Start.Port < 1 || parsed.Start.Port > 65535) {
		return fmt.Errorf("invalid --port value %d: expected integer between 1 and 65535", parsed.Start.Port)
	}
	if parsed.Start.HTTPSPortSet && (parsed.Start.HTTPSPort < 1 || parsed.Start.HTTPSPort > 65535) {
		return fmt.Errorf("invalid --https-port value %d: expected integer between 1 and 65535", parsed.Start.HTTPSPort)
	}
	return nil
}

// FormatHelp returns clean, user-facing CLI usage documentation.
func FormatHelp(version string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "AirBridge v%s - Local Network File Transfer Server\n\n", version)
	b.WriteString("Usage:\n")
	b.WriteString("  airbridge [flags]             Start AirBridge (or open existing instance)\n")
	b.WriteString("  airbridge <command> [flags]   Run a lifecycle command\n\n")
	b.WriteString("Commands:\n")
	b.WriteString("  start       Start the local AirBridge server (or open if already running)\n")
	b.WriteString("  status      Show running state, local URL, LAN URL, and version\n")
	b.WriteString("  open        Open the running AirBridge web UI in your browser\n")
	b.WriteString("  stop        Stop the running local AirBridge server\n")
	b.WriteString("  restart     Restart the running local AirBridge server\n")
	b.WriteString("  version     Print the AirBridge version\n")
	b.WriteString("  help        Show this help message\n\n")
	b.WriteString("Flags:\n")
	b.WriteString("  -h, --help            Show this help message\n")
	b.WriteString("  -v, --version         Show AirBridge version\n")
	b.WriteString("      --hidden          Start in background mode without opening a browser\n")
	b.WriteString("      --no-open         Do not automatically open the browser\n")
	b.WriteString("  -p, --port <port>     HTTP server port (default: 5050 or PORT env)\n")
	b.WriteString("      --https-port <n>  HTTPS server port (default: 5443 or HTTPS_PORT env)\n")
	b.WriteString("      --host <addr>     Bind host address (default: 0.0.0.0 or HOST env)\n")
	b.WriteString("      --disable-https   Disable the HTTPS listener\n")
	b.WriteString("      --json            Print machine-readable JSON output (status/stop/restart)\n")
	return b.String()
}

// FormatUnportedMessage returns a clear message for Node.js CLI commands not in the Go binary.
func FormatUnportedMessage(cmd string) string {
	return fmt.Sprintf(
		"Command %q is a file-transfer/client subcommand and is not available in this standalone AirBridge binary.\n"+
			"Available commands: start, status, open, stop, restart, version, help.\n"+
			"Run 'airbridge --help' for usage.\n",
		cmd,
	)
}

// IsFlagError reports whether err came from flag parsing.
func IsFlagError(err error) bool {
	return err != nil && !errors.Is(err, flag.ErrHelp)
}
