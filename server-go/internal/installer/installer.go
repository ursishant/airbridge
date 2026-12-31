package installer

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/autostart"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

// Options configures dependency-injectable OS interactions for install,
// uninstall, and autostart CLI subcommands.
type Options struct {
	Platform      string // "darwin", "win32", "linux" (defaults to normalized runtime.GOOS)
	HomeDir       string
	LocalAppData  string
	AppData       string
	XDGConfigHome string
	PathEnv       string
	ExecPath      string
	RunCmd        autostart.RunCmdFunc
	StartCmd      func(name string, args ...string) error
	CheckHealth   func(url string) bool
	OpenURL       func(target string) error
	Stdout        io.Writer
	Stderr        io.Writer
}

type unifiedConfigFile struct {
	Port             int                              `json:"port"`
	HTTPSPort        int                              `json:"httpsPort"`
	UploadsDir       string                           `json:"uploadsDir"`
	OfficeSecurity   security.OfficeConfig            `json:"officeSecurity"`
	ApprovedDevices  []string                         `json:"approvedDevices"`
	TargetedFiles    map[string]security.TargetedMeta `json:"targetedFiles"`
	ShareLinks       []share.PersistedLink            `json:"shareLinks,omitempty"`
	RoomSettings     *state.RoomSettings              `json:"roomSettings,omitempty"`
	NetworkSettings  *netinfo.NetworkSettings         `json:"networkSettings,omitempty"`
	VaultDestination string                           `json:"vaultDestination,omitempty"`
}

func normalizePlatform(p string) string {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case "windows", "win32":
		return "win32"
	case "darwin", "macos":
		return "darwin"
	case "linux":
		return "linux"
	case "":
		if runtime.GOOS == "windows" {
			return "win32"
		}
		return runtime.GOOS
	default:
		return strings.ToLower(strings.TrimSpace(p))
	}
}

func resolveDefaults(opts Options) Options {
	opts.Platform = normalizePlatform(opts.Platform)
	if opts.Stdout == nil {
		opts.Stdout = os.Stdout
	}
	if opts.Stderr == nil {
		opts.Stderr = os.Stderr
	}
	if strings.TrimSpace(opts.HomeDir) == "" {
		opts.HomeDir, _ = os.UserHomeDir()
	}
	if strings.TrimSpace(opts.LocalAppData) == "" {
		opts.LocalAppData = strings.TrimSpace(os.Getenv("LOCALAPPDATA"))
	}
	if strings.TrimSpace(opts.AppData) == "" {
		opts.AppData = strings.TrimSpace(os.Getenv("APPDATA"))
		if opts.AppData == "" && opts.HomeDir != "" {
			opts.AppData = filepath.Join(opts.HomeDir, "AppData", "Roaming")
		}
	}
	if strings.TrimSpace(opts.PathEnv) == "" {
		opts.PathEnv = os.Getenv("PATH")
	}
	if strings.TrimSpace(opts.ExecPath) == "" {
		if exe, err := os.Executable(); err == nil && strings.TrimSpace(exe) != "" {
			if resolved, symErr := filepath.EvalSymlinks(exe); symErr == nil && resolved != "" {
				exe = resolved
			}
			opts.ExecPath = exe
		}
	}
	return opts
}

func defaultRunCmd(name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	return string(out), err
}

func defaultStartCmd(name string, args ...string) error {
	return exec.Command(name, args...).Start()
}

func defaultCheckHealth(url string) bool {
	client := &http.Client{Timeout: 1 * time.Second}
	resp, err := client.Get(url)
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

func defaultOpenURL(platform, target string) error {
	var name string
	var args []string
	switch platform {
	case "darwin":
		name = "bash"
		args = []string{"-c", MacFocusOrOpenScript(), "airbridge-open", target}
	case "win32":
		name = "rundll32"
		args = []string{"url.dll,FileProtocolHandler", target}
	default:
		name = "xdg-open"
		args = []string{target}
	}
	return exec.Command(name, args...).Start()
}

func (o Options) runCmd(name string, args ...string) (string, error) {
	if o.RunCmd != nil {
		return o.RunCmd(name, args...)
	}
	return defaultRunCmd(name, args...)
}

func (o Options) startCmd(name string, args ...string) error {
	if o.StartCmd != nil {
		return o.StartCmd(name, args...)
	}
	return defaultStartCmd(name, args...)
}

func (o Options) checkHealth(url string) bool {
	if o.CheckHealth != nil {
		return o.CheckHealth(url)
	}
	return defaultCheckHealth(url)
}

func (o Options) openTarget(target string) error {
	if o.OpenURL != nil {
		return o.OpenURL(target)
	}
	return defaultOpenURL(o.Platform, target)
}

func defaultDataDir(opts Options) string {
	if env := strings.TrimSpace(os.Getenv("AIRBRIDGE_DATA_DIR")); env != "" {
		return env
	}
	if opts.Platform == "win32" && opts.LocalAppData != "" {
		return filepath.Join(opts.LocalAppData, "AirBridge", "data")
	}
	if opts.HomeDir != "" {
		return filepath.Join(opts.HomeDir, ".airbridge")
	}
	return ".airbridge"
}

func defaultUploadsDir(opts Options) string {
	if env := strings.TrimSpace(os.Getenv("AIRBRIDGE_UPLOADS_DIR")); env != "" {
		return env
	}
	if opts.HomeDir != "" {
		return filepath.Join(opts.HomeDir, "Downloads", "AirBridge")
	}
	return "uploads"
}

func writeUnifiedConfig(dataDir, uploadsDir string, port, httpsPort int) error {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return fmt.Errorf("create data directory %q: %w", dataDir, err)
	}

	var existing persist.Snapshot
	if snap, ok, err := persist.Load(dataDir); err == nil && ok {
		existing = snap
	}

	ns := netinfo.DefaultNetworkSettings()
	if existing.NetworkSettings != nil {
		ns = *existing.NetworkSettings
	}
	ns.HTTPPort = port
	ns.HTTPSPort = httpsPort
	ns = netinfo.NormalizeNetworkSettings(ns)

	approved := existing.ApprovedDevices
	if approved == nil {
		approved = []string{}
	}
	targeted := existing.TargetedFiles
	if targeted == nil {
		targeted = map[string]security.TargetedMeta{}
	}

	doc := unifiedConfigFile{
		Port:             port,
		HTTPSPort:        httpsPort,
		UploadsDir:       uploadsDir,
		OfficeSecurity:   existing.OfficeSecurity,
		ApprovedDevices:  approved,
		TargetedFiles:    targeted,
		ShareLinks:       existing.ShareLinks,
		RoomSettings:     existing.RoomSettings,
		NetworkSettings:  &ns,
		VaultDestination: existing.VaultDestination,
	}

	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal config.json: %w", err)
	}
	data = append(data, '\n')

	targetPath := persist.ConfigPath(dataDir)
	tmp, err := os.CreateTemp(dataDir, "config-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp config file: %w", err)
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return fmt.Errorf("write temp config file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("close temp config file: %w", err)
	}
	_ = os.Chmod(tmpPath, 0o600)
	if err := os.Rename(tmpPath, targetPath); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("replace config.json: %w", err)
	}
	return nil
}

func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func psSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

const macLSRegisterPath = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

// MacFocusOrOpenScript returns a bash script (expecting the target URL as $1)
// that focuses an existing Chrome, Brave, Edge, or Safari window displaying
// AirBridge (across HTTP, HTTPS, localhost, 127.0.0.1, LAN IP, and mDNS
// hostnames), or opens a browser window/tab cleanly without spawning duplicate
// standalone app instances.
func MacFocusOrOpenScript() string {
	return `URL="${1:-}"
if [ -z "$URL" ]; then
  exit 1
fi
URL="${URL%/}"

parse_info_json() {
  awk '
BEGIN { buf = "" }
{ buf = buf $0 "\n" }
END {
  n = length(buf)
  i = 1
  depth = 0
  expect_val = 0
  cur_key = ""
  in_all_ips = 0
  all_ips_depth = 0
  while (i <= n) {
    c = substr(buf, i, 1)
    if (c == " " || c == "\t" || c == "\r" || c == "\n") { i++; continue }
    if (c == "{") {
      depth++
      if (expect_val && cur_key != "") {
        obj_key[depth] = cur_key
        expect_val = 0
        cur_key = ""
      } else {
        obj_key[depth] = ""
      }
      i++; continue
    }
    if (c == "}") {
      delete obj_key[depth]
      depth--
      if (depth < 0) depth = 0
      expect_val = 0
      cur_key = ""
      i++; continue
    }
    if (c == "[") {
      if (expect_val && cur_key == "allIps" && depth == 1) {
        in_all_ips = 1
        all_ips_depth = depth
      }
      expect_val = 0
      cur_key = ""
      i++; continue
    }
    if (c == "]") {
      if (in_all_ips && depth == all_ips_depth) in_all_ips = 0
      expect_val = 0
      cur_key = ""
      i++; continue
    }
    if (c == ":") { expect_val = 1; i++; continue }
    if (c == ",") { expect_val = 0; cur_key = ""; i++; continue }
    if (c == "\"") {
      i++
      val = ""
      while (i <= n) {
        ch = substr(buf, i, 1)
        if (ch == "\\" && i < n) {
          val = val substr(buf, i + 1, 1)
          i += 2
          continue
        }
        if (ch == "\"") { i++; break }
        val = val ch
        i++
      }
      if (expect_val) {
        if (depth == 1) {
          if (cur_key == "primaryIp" || cur_key == "localHostname" || cur_key == "url" || cur_key == "httpsUrl" || cur_key == "mdnsUrl" || cur_key == "mdnsHttpsUrl") {
            print cur_key "=" val
          }
        } else if (in_all_ips && cur_key == "address") {
          print "allIp=" val
        }
        expect_val = 0
        cur_key = ""
      } else if (in_all_ips && depth == all_ips_depth) {
        print "allIp=" val
      } else {
        cur_key = val
      }
      continue
    }
    tok = ""
    while (i <= n) {
      ch = substr(buf, i, 1)
      if (ch == " " || ch == "\t" || ch == "\r" || ch == "\n" || ch == "," || ch == "}" || ch == "]") break
      tok = tok ch
      i++
    }
    if (expect_val) {
      if (depth == 1 && (cur_key == "port" || cur_key == "httpsPort")) {
        print cur_key "=" tok
      }
      expect_val = 0
      cur_key = ""
    }
  }
}
'
}

MATCH_URLS=()
add_match_url() {
  local candidate="${1%/}"
  [ -n "$candidate" ] || return 0
  local existing
  if [ "${#MATCH_URLS[@]}" -gt 0 ]; then
    for existing in "${MATCH_URLS[@]}"; do
      if [ "$existing" = "$candidate" ]; then
        return 0
      fi
    done
  fi
  MATCH_URLS+=("$candidate")
}

add_host_urls() {
  local host="$1"
  local http_p="$2"
  local https_p="$3"
  [ -n "$host" ] || return 0
  if [ -n "$http_p" ]; then
    add_match_url "http://${host}:${http_p}"
    if [ "$http_p" = "80" ]; then
      add_match_url "http://${host}"
    fi
  fi
  if [ -n "$https_p" ]; then
    add_match_url "https://${host}:${https_p}"
    if [ "$https_p" = "443" ]; then
      add_match_url "https://${host}"
    fi
  fi
}

add_match_url "$URL"

URL_SCHEME=""
URL_REST=""
case "$URL" in
  http://*)
    URL_SCHEME="http"
    URL_REST="${URL#http://}"
    ;;
  https://*)
    URL_SCHEME="https"
    URL_REST="${URL#https://}"
    ;;
esac
URL_AUTHORITY="${URL_REST%%/*}"
URL_PORT=""
case "$URL_AUTHORITY" in
  *:[0-9]*)
    URL_PORT="${URL_AUTHORITY##*:}"
    ;;
esac

HTTP_PORT=""
HTTPS_PORT="${AIRBRIDGE_HTTPS_PORT:-}"
if [ "$URL_SCHEME" = "http" ] && [ -n "$URL_PORT" ]; then
  HTTP_PORT="$URL_PORT"
elif [ "$URL_SCHEME" = "https" ] && [ -n "$URL_PORT" ] && [ -z "$HTTPS_PORT" ]; then
  HTTPS_PORT="$URL_PORT"
fi

INFO_JSON=""
if [ -n "$HTTP_PORT" ]; then
  INFO_JSON="$(curl -sf --max-time 1 "http://127.0.0.1:${HTTP_PORT}/api/info" 2>/dev/null || true)"
elif [ -n "$URL_SCHEME" ]; then
  INFO_JSON="$(curl -sfk --max-time 1 "${URL}/api/info" 2>/dev/null || true)"
fi

INFO_HOSTS=()
if [ -n "$INFO_JSON" ]; then
  while IFS='=' read -r k v; do
    [ -n "$k" ] || continue
    case "$k" in
      port)
        case "$v" in ''|*[!0-9]*) ;; *) HTTP_PORT="$v" ;; esac
        ;;
      httpsPort)
        case "$v" in ''|*[!0-9]*) ;; *) if [ "$v" -gt 0 ]; then HTTPS_PORT="$v"; fi ;; esac
        ;;
      primaryIp|localHostname|allIp)
        if [ -n "$v" ]; then
          INFO_HOSTS+=("$v")
        fi
        ;;
      url|httpsUrl|mdnsUrl|mdnsHttpsUrl)
        add_match_url "$v"
        ;;
    esac
  done <<EOF
$(printf '%s' "$INFO_JSON" | parse_info_json)
EOF
fi

add_host_urls "localhost" "$HTTP_PORT" "$HTTPS_PORT"
add_host_urls "127.0.0.1" "$HTTP_PORT" "$HTTPS_PORT"
add_host_urls "[::1]" "$HTTP_PORT" "$HTTPS_PORT"
if [ "${#INFO_HOSTS[@]}" -gt 0 ]; then
  for info_host in "${INFO_HOSTS[@]}"; do
    add_host_urls "$info_host" "$HTTP_PORT" "$HTTPS_PORT"
  done
fi

focus_chromium_browser() {
  local app_name="$1"
  shift
  pgrep -f "${app_name}.app/Contents/MacOS/" >/dev/null 2>&1 || return 1
  local result
  result="$(osascript - "$app_name" "$@" <<'APPLESCRIPT' 2>/dev/null || true
on run argv
  set appName to item 1 of argv
  set matchURLs to items 2 thru -1 of argv
  try
    tell application appName
      repeat with w in windows
        set tabCount to count of tabs of w
        repeat with tIdx from 1 to tabCount
          set tabURL to URL of tab tIdx of w
          repeat with baseURL in matchURLs
            set b to baseURL as text
            if b is not "" then
              if (tabURL is b) or (tabURL starts with (b & "/")) or (tabURL starts with (b & "?")) or (tabURL starts with (b & "#")) then
                set active tab index of w to tIdx
                set index of w to 1
                activate
                return "focused"
              end if
            end if
          end repeat
        end repeat
      end repeat
    end tell
  end try
  return ""
end run
APPLESCRIPT
)"
  [ "$result" = "focused" ]
}

focus_safari_browser() {
  pgrep -f "Safari.app/Contents/MacOS/Safari" >/dev/null 2>&1 || return 1
  local result
  result="$(osascript - "$@" <<'APPLESCRIPT' 2>/dev/null || true
on run argv
  try
    tell application "Safari"
      repeat with w in windows
        repeat with t in tabs of w
          set tabURL to URL of t
          repeat with baseURL in argv
            set b to baseURL as text
            if b is not "" then
              if (tabURL is b) or (tabURL starts with (b & "/")) or (tabURL starts with (b & "?")) or (tabURL starts with (b & "#")) then
                set current tab of w to t
                set index of w to 1
                activate
                return "focused"
              end if
            end if
          end repeat
        end repeat
      end repeat
    end tell
  end try
  return ""
end run
APPLESCRIPT
)"
  [ "$result" = "focused" ]
}

if focus_chromium_browser "Google Chrome" "${MATCH_URLS[@]}" \
  || focus_chromium_browser "Brave Browser" "${MATCH_URLS[@]}" \
  || focus_chromium_browser "Microsoft Edge" "${MATCH_URLS[@]}" \
  || focus_safari_browser "${MATCH_URLS[@]}"; then
  exit 0
fi

CHROME_PROFILE="$HOME/Library/Application Support/AirBridge/chrome-profile"
mkdir -p "$CHROME_PROFILE"
APPS_DIR="${AIRBRIDGE_MAC_APPS_DIR:-/Applications}"

launch_chromium_browser() {
  local app_name="$1"
  local app_path="${APPS_DIR}/${app_name}.app"
  [ -d "$app_path" ] || return 1
  if pgrep -f "${app_name}.app/Contents/MacOS/" >/dev/null 2>&1; then
    open -a "$app_path" "$URL"
  else
    open -a "$app_path" --args --user-data-dir="$CHROME_PROFILE" --app="$URL" --window-size=1150,820
  fi
}

if launch_chromium_browser "Google Chrome" \
  || launch_chromium_browser "Brave Browser" \
  || launch_chromium_browser "Microsoft Edge"; then
  exit 0
fi

open "$URL"
`
}

func buildMacAppInfoPlist(version string, hasIcon bool) string {
	return buildMacAppInfoPlistWithExecutable(version, hasIcon, "AirBridge")
}

func buildMacAppInfoPlistWithExecutable(version string, hasIcon bool, executable string) string {
	iconEntry := ""
	if hasIcon {
		iconEntry = "    <key>CFBundleIconFile</key>\n    <string>AirBridge</string>\n"
	}
	if strings.TrimSpace(version) == "" {
		version = "2.0.0"
	}
	if strings.TrimSpace(executable) == "" {
		executable = "AirBridge"
	}
	return strings.Join([]string{
		`<?xml version="1.0" encoding="UTF-8"?>`,
		`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
		`<plist version="1.0">`,
		`<dict>`,
		`    <key>CFBundleExecutable</key>`,
		`    <string>` + autostart.EscapeXML(executable) + `</string>`,
		iconEntry + `    <key>CFBundleIdentifier</key>`,
		`    <string>com.airbridge.go</string>`,
		`    <key>CFBundleName</key>`,
		`    <string>AirBridge</string>`,
		`    <key>CFBundleDisplayName</key>`,
		`    <string>AirBridge</string>`,
		`    <key>CFBundlePackageType</key>`,
		`    <string>APPL</string>`,
		`    <key>CFBundleShortVersionString</key>`,
		`    <string>` + autostart.EscapeXML(version) + `</string>`,
		`    <key>CFBundleVersion</key>`,
		`    <string>1</string>`,
		`    <key>LSMinimumSystemVersion</key>`,
		`    <string>12.0</string>`,
		`    <key>NSHighResolutionCapable</key>`,
		`    <true/>`,
		`    <key>CFBundleDocumentTypes</key>`,
		`    <array>`,
		`        <dict>`,
		`            <key>CFBundleTypeName</key>`,
		`            <string>AirBridge Files and Folders</string>`,
		`            <key>CFBundleTypeRole</key>`,
		`            <string>Viewer</string>`,
		`            <key>LSHandlerRank</key>`,
		`            <string>Alternate</string>`,
		`            <key>LSItemContentTypes</key>`,
		`            <array>`,
		`                <string>public.data</string>`,
		`                <string>public.content</string>`,
		`                <string>public.folder</string>`,
		`            </array>`,
		`        </dict>`,
		`    </array>`,
		`    <key>NSServices</key>`,
		`    <array>`,
		`        <dict>`,
		`            <key>NSMenuItem</key>`,
		`            <dict>`,
		`                <key>default</key>`,
		`                <string>Send to AirBridge</string>`,
		`            </dict>`,
		`            <key>NSMessage</key>`,
		`            <string>sendToAirBridge</string>`,
		`            <key>NSPortName</key>`,
		`            <string>AirBridge</string>`,
		`            <key>NSSendTypes</key>`,
		`            <array>`,
		`                <string>NSStringPboardType</string>`,
		`                <string>public.utf8-plain-text</string>`,
		`            </array>`,
		`        </dict>`,
		`    </array>`,
		`</dict>`,
		`</plist>`,
		``,
	}, "\n")
}

func buildMacAppAppleScript() string {
	return `on launchAirBridge(extraArgs)
	set bundlePath to POSIX path of (path to me)
	set launcherPath to bundlePath & "Contents/MacOS/AirBridge"
	do shell script (quoted form of launcherPath) & extraArgs
end launchAirBridge

on run
	my launchAirBridge("")
end run

on reopen
	my launchAirBridge("")
end reopen

on open droppedItems
	set argString to ""
	repeat with itemRef in droppedItems
		set argString to argString & " " & quoted form of (POSIX path of itemRef)
	end repeat
	my launchAirBridge(argString)
end open

on sendToAirBridge(theWindow, userData, errorString)
	try
		set sharedText to userData as text
		if sharedText is not "" then
			my launchAirBridge(" --clipboard-text " & quoted form of sharedText)
		else
			my launchAirBridge("")
		end if
	on error
		my launchAirBridge("")
	end try
end sendToAirBridge
`
}

func buildMacAppLauncher(binPath, dataDir, uploadsDir string, port int) string {
	return fmt.Sprintf(`#!/usr/bin/env bash
set -euo pipefail
ENGINE=%s
DATA_DIR=%s
UPLOADS_DIR=%s
DEFAULT_PORT=%d
LOG_DIR="$HOME/Library/Logs/AirBridge"
mkdir -p "$LOG_DIR" "$DATA_DIR" "$UPLOADS_DIR"
chmod 700 "$LOG_DIR"

log_error() {
  printf '[%%s] [launcher] %%s\n' "$(date '+%%Y-%%m-%%d %%H:%%M:%%S')" "$1" >> "$LOG_DIR/airbridge.log"
}

notify_macos() {
  local title="$1"
  local message="$2"
  osascript - "$title" "$message" <<'APPLESCRIPT' >/dev/null 2>&1 || true
on run argv
  set notifTitle to item 1 of argv
  set notifMsg to item 2 of argv
  display notification notifMsg with title notifTitle
end run
APPLESCRIPT
}

parse_config_ports() {
  awk '
BEGIN { buf = "" }
{ buf = buf $0 "\n" }
END {
  n = length(buf)
  i = 1
  depth = 0
  expect_val = 0
  cur_key = ""
  while (i <= n) {
    c = substr(buf, i, 1)
    if (c == " " || c == "\t" || c == "\r" || c == "\n") { i++; continue }
    if (c == "{") {
      depth++
      if (expect_val && cur_key != "") {
        obj_key[depth] = cur_key
        expect_val = 0
        cur_key = ""
      } else {
        obj_key[depth] = ""
      }
      i++; continue
    }
    if (c == "}") {
      delete obj_key[depth]
      depth--
      if (depth < 0) depth = 0
      expect_val = 0
      cur_key = ""
      i++; continue
    }
    if (c == "[" || c == "]") { expect_val = 0; cur_key = ""; i++; continue }
    if (c == ":") { expect_val = 1; i++; continue }
    if (c == ",") { expect_val = 0; cur_key = ""; i++; continue }
    if (c == "\"") {
      i++
      val = ""
      while (i <= n) {
        ch = substr(buf, i, 1)
        if (ch == "\\" && i < n) {
          val = val substr(buf, i + 1, 1)
          i += 2
          continue
        }
        if (ch == "\"") { i++; break }
        val = val ch
        i++
      }
      if (expect_val) {
        if (depth == 1 && (cur_key == "port" || cur_key == "httpsPort")) {
          print cur_key "=" val
        } else if (depth == 2 && obj_key[2] == "networkSettings" && (cur_key == "httpPort" || cur_key == "httpsPort")) {
          print "networkSettings." cur_key "=" val
        }
        expect_val = 0
        cur_key = ""
      } else {
        cur_key = val
      }
      continue
    }
    tok = ""
    while (i <= n) {
      ch = substr(buf, i, 1)
      if (ch == " " || ch == "\t" || ch == "\r" || ch == "\n" || ch == "," || ch == "}" || ch == "]") break
      tok = tok ch
      i++
    }
    if (expect_val) {
      if (depth == 1 && (cur_key == "port" || cur_key == "httpsPort")) {
        print cur_key "=" tok
      } else if (depth == 2 && obj_key[2] == "networkSettings" && (cur_key == "httpPort" || cur_key == "httpsPort" || cur_key == "httpsEnabled")) {
        print "networkSettings." cur_key "=" tok
      }
      expect_val = 0
      cur_key = ""
    }
  }
}
' "$1"
}

is_valid_port() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$1" -ge 1 ] && [ "$1" -le 65535 ]
}

CONFIG_FILE="${DATA_DIR}/config.json"
CFG_NET_HTTP_PORT=""
CFG_TOP_PORT=""
CFG_NET_HTTPS_PORT=""
CFG_NET_HTTPS_ENABLED=""
CFG_TOP_HTTPS_PORT=""
if [ -f "$CONFIG_FILE" ]; then
  while IFS='=' read -r k v; do
    [ -n "$k" ] || continue
    case "$k" in
      networkSettings.httpPort) CFG_NET_HTTP_PORT="$v" ;;
      port) CFG_TOP_PORT="$v" ;;
      networkSettings.httpsPort) CFG_NET_HTTPS_PORT="$v" ;;
      networkSettings.httpsEnabled) CFG_NET_HTTPS_ENABLED="$v" ;;
      httpsPort) CFG_TOP_HTTPS_PORT="$v" ;;
    esac
  done <<EOF
$(parse_config_ports "$CONFIG_FILE" 2>/dev/null || true)
EOF
fi

if [ -n "${PORT:-}" ]; then
  RESOLVED_PORT="$PORT"
elif is_valid_port "$CFG_NET_HTTP_PORT"; then
  RESOLVED_PORT="$CFG_NET_HTTP_PORT"
elif is_valid_port "$CFG_TOP_PORT"; then
  RESOLVED_PORT="$CFG_TOP_PORT"
else
  RESOLVED_PORT="$DEFAULT_PORT"
fi
PORT="$RESOLVED_PORT"

RESOLVED_HTTPS_PORT=""
if [ -n "${HTTPS_PORT:-}" ] && is_valid_port "$HTTPS_PORT"; then
  RESOLVED_HTTPS_PORT="$HTTPS_PORT"
elif [ "$CFG_NET_HTTPS_ENABLED" != "false" ] && is_valid_port "$CFG_NET_HTTPS_PORT"; then
  RESOLVED_HTTPS_PORT="$CFG_NET_HTTPS_PORT"
elif [ "$CFG_NET_HTTPS_ENABLED" != "false" ] && is_valid_port "$CFG_TOP_HTTPS_PORT"; then
  RESOLVED_HTTPS_PORT="$CFG_TOP_HTTPS_PORT"
fi
if [ -n "$RESOLVED_HTTPS_PORT" ]; then
  export AIRBRIDGE_HTTPS_PORT="$RESOLVED_HTTPS_PORT"
fi

CLIPBOARD_TEXT=""
DROP_PATHS=()
EXPECT_CLIPBOARD_TEXT=0
for arg in "$@"; do
  if [ "$EXPECT_CLIPBOARD_TEXT" -eq 1 ]; then
    CLIPBOARD_TEXT="$arg"
    EXPECT_CLIPBOARD_TEXT=0
    continue
  fi
  case "$arg" in
    --clipboard-text)
      EXPECT_CLIPBOARD_TEXT=1
      ;;
    -psn_*)
      ;;
    *)
      DROP_PATHS+=("$arg")
      ;;
  esac
done

SERVER_READY=0
if curl -sf "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
  SERVER_READY=1
else
  AIRBRIDGE_UPLOADS_DIR="$UPLOADS_DIR" \
    AIRBRIDGE_DATA_DIR="$DATA_DIR" \
    AUTO_OPEN=false \
    nohup "$ENGINE" --hidden >> "$LOG_DIR/airbridge.log" 2>&1 &
  MAX_ATTEMPTS="${AIRBRIDGE_STARTUP_ATTEMPTS:-24}"
  SLEEP_INTERVAL="${AIRBRIDGE_STARTUP_SLEEP:-0.25}"
  attempt=1
  while [ "$attempt" -le "$MAX_ATTEMPTS" ]; do
    if curl -sf "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
      SERVER_READY=1
      break
    fi
    sleep "$SLEEP_INTERVAL"
    attempt=$((attempt + 1))
  done
fi

if [ "$SERVER_READY" -ne 1 ]; then
  log_error "AirBridge server failed to respond on port ${PORT} within startup timeout."
  if [ "${#DROP_PATHS[@]}" -gt 0 ]; then
    notify_macos "AirBridge Startup Timeout" "AirBridge did not respond on port ${PORT}; ${#DROP_PATHS[@]} dropped item(s) could not be uploaded. Check ~/Library/Logs/AirBridge/airbridge.log."
  else
    notify_macos "AirBridge Startup Timeout" "AirBridge did not respond on port ${PORT}. Check ~/Library/Logs/AirBridge/airbridge.log."
  fi
  exit 1
fi

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%%s' "$s"
}

curl_form_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%%s' "$s"
}

TOTAL_UPLOADS=0
FAILED_UPLOADS=0
FIRST_FAILED_ITEM=""

upload_file_to_airbridge() {
  local abs_path="$1"
  local rel_path="$2"
  local json_rel form_abs resp_file http_code curl_rc resp_body
  TOTAL_UPLOADS=$((TOTAL_UPLOADS + 1))
  json_rel="$(json_escape "$rel_path")"
  form_abs="$(curl_form_escape "$abs_path")"
  resp_file="$(mktemp "${TMPDIR:-/tmp}/airbridge-upload.XXXXXX")"
  http_code=""
  curl_rc=0
  http_code="$(curl -sS -o "$resp_file" -w '%%{http_code}' -X POST \
    --form-string "paths=[\"${json_rel}\"]" \
    -F "files=@\"${form_abs}\"" \
    "http://127.0.0.1:${PORT}/api/upload" 2>>"$resp_file")" || curl_rc=$?
  resp_body="$(tr '\r\n' ' ' < "$resp_file" | cut -c1-400)"
  rm -f "$resp_file"
  case "$http_code" in
    2[0-9][0-9])
      if [ "$curl_rc" -eq 0 ]; then
        return 0
      fi
      ;;
  esac
  log_error "Upload failed for '${rel_path}' (curl_exit=${curl_rc}, http_status=${http_code:-none}): ${resp_body:-no response body}"
  FAILED_UPLOADS=$((FAILED_UPLOADS + 1))
  if [ -z "$FIRST_FAILED_ITEM" ]; then
    FIRST_FAILED_ITEM="$rel_path"
  fi
  return 1
}

if [ -n "$CLIPBOARD_TEXT" ]; then
  ESCAPED_TEXT="$(json_escape "$CLIPBOARD_TEXT")"
  CLIP_RESP_FILE="$(mktemp "${TMPDIR:-/tmp}/airbridge-clip.XXXXXX")"
  CLIP_RC=0
  CLIP_HTTP_CODE="$(curl -sS -o "$CLIP_RESP_FILE" -w '%%{http_code}' -X POST \
    -H "Content-Type: application/json" \
    -d "{\"text\":\"${ESCAPED_TEXT}\",\"from\":\"macOS Services\"}" \
    "http://127.0.0.1:${PORT}/api/clipboard" 2>>"$CLIP_RESP_FILE")" || CLIP_RC=$?
  CLIP_BODY="$(tr '\r\n' ' ' < "$CLIP_RESP_FILE" | cut -c1-400)"
  rm -f "$CLIP_RESP_FILE"
  case "$CLIP_HTTP_CODE" in
    2[0-9][0-9])
      if [ "$CLIP_RC" -ne 0 ]; then
        log_error "Clipboard share failed (curl_exit=${CLIP_RC}, http_status=${CLIP_HTTP_CODE:-none}): ${CLIP_BODY:-no response body}"
        notify_macos "AirBridge Clipboard Error" "Failed to send clipboard text (curl exit ${CLIP_RC}). Check ~/Library/Logs/AirBridge/airbridge.log."
      fi
      ;;
    *)
      log_error "Clipboard share failed (curl_exit=${CLIP_RC}, http_status=${CLIP_HTTP_CODE:-none}): ${CLIP_BODY:-no response body}"
      notify_macos "AirBridge Clipboard Error" "Failed to send clipboard text (HTTP ${CLIP_HTTP_CODE:-err}). Check ~/Library/Logs/AirBridge/airbridge.log."
      ;;
  esac
fi

if [ "${#DROP_PATHS[@]}" -gt 0 ]; then
  for item in "${DROP_PATHS[@]}"; do
    if [ -f "$item" ]; then
      if ! upload_file_to_airbridge "$item" "$(basename "$item")"; then
        :
      fi
    elif [ -d "$item" ]; then
      clean_dir="${item%%/}"
      base_dir="$(basename "$clean_dir")"
      while IFS= read -r -d '' file_path; do
        sub_rel="${file_path#"$clean_dir"/}"
        if ! upload_file_to_airbridge "$file_path" "${base_dir}/${sub_rel}"; then
          :
        fi
      done < <(find "$clean_dir" -type f -print0)
    fi
  done
  if [ "$FAILED_UPLOADS" -gt 0 ]; then
    if [ "$FAILED_UPLOADS" -eq 1 ]; then
      notify_macos "AirBridge Upload Failed" "1 of ${TOTAL_UPLOADS} file failed to upload (${FIRST_FAILED_ITEM}). Check ~/Library/Logs/AirBridge/airbridge.log."
    else
      notify_macos "AirBridge Upload Failed" "${FAILED_UPLOADS} of ${TOTAL_UPLOADS} files failed to upload (e.g. ${FIRST_FAILED_ITEM}). Check ~/Library/Logs/AirBridge/airbridge.log."
    fi
  fi
fi

focus_or_open_airbridge() {
%s
}

focus_or_open_airbridge "http://localhost:${PORT}"
`, shellSingleQuote(binPath), shellSingleQuote(dataDir), shellSingleQuote(uploadsDir), port, MacFocusOrOpenScript())
}

func createMacAppBundle(opts Options, appDir, appName, binPath, dataDir, uploadsDir, iconPath string, port int) (string, error) {
	appBundle := filepath.Join(appDir, appName)
	macosDir := filepath.Join(appBundle, "Contents", "MacOS")
	resDir := filepath.Join(appBundle, "Contents", "Resources")
	if err := os.MkdirAll(macosDir, 0o755); err != nil {
		return "", fmt.Errorf("create app bundle MacOS dir: %w", err)
	}
	if err := os.MkdirAll(resDir, 0o755); err != nil {
		return "", fmt.Errorf("create app bundle Resources dir: %w", err)
	}

	// Remove any stale duplicate binary from older dual-binary installs.
	_ = os.Remove(filepath.Join(macosDir, "airbridge-engine"))

	// Compile an AppleScript applet wrapper so macOS delivers `on open`
	// AppleEvents for Dock drag-and-drop and Finder Open With.
	osaCompiled := false
	if tmpScript, err := os.CreateTemp("", "airbridge-applet-*.applescript"); err == nil {
		tmpScriptPath := tmpScript.Name()
		_, writeErr := tmpScript.WriteString(buildMacAppAppleScript())
		closeErr := tmpScript.Close()
		defer func() { _ = os.Remove(tmpScriptPath) }()
		if writeErr == nil && closeErr == nil {
			if _, cmdErr := opts.runCmd("osacompile", "-o", appBundle, tmpScriptPath); cmdErr == nil {
				osaCompiled = true
			}
		}
	}

	hasIcon := false
	if strings.TrimSpace(iconPath) != "" {
		if raw, err := os.ReadFile(iconPath); err == nil && len(raw) > 0 {
			if err := os.WriteFile(filepath.Join(resDir, "AirBridge.icns"), raw, 0o644); err == nil {
				hasIcon = true
			}
		}
	}

	launcher := buildMacAppLauncher(binPath, dataDir, uploadsDir, port)
	launcherPath := filepath.Join(macosDir, "AirBridge")
	if err := os.WriteFile(launcherPath, []byte(launcher), 0o755); err != nil {
		return "", fmt.Errorf("write macOS app launcher: %w", err)
	}
	_ = os.Chmod(launcherPath, 0o755)

	executable := "AirBridge"
	if osaCompiled {
		if info, err := os.Stat(filepath.Join(macosDir, "applet")); err == nil && !info.IsDir() {
			executable = "applet"
		}
	}

	infoPlist := buildMacAppInfoPlistWithExecutable(config.Version, hasIcon, executable)
	if err := os.WriteFile(filepath.Join(appBundle, "Contents", "Info.plist"), []byte(infoPlist), 0o644); err != nil {
		return "", fmt.Errorf("write Info.plist: %w", err)
	}

	_, _ = opts.runCmd("xattr", "-dr", "com.apple.quarantine", appBundle)
	_, _ = opts.runCmd("codesign", "--force", "--deep", "--sign", "-", appBundle)
	_, _ = opts.runCmd(macLSRegisterPath, "-f", appBundle)
	return appBundle, nil
}

func windowsShortcutPaths(opts Options) (startMenu, desktop string) {
	startMenu = filepath.Join(opts.AppData, "Microsoft", "Windows", "Start Menu", "Programs", "AirBridge.lnk")
	desktop = filepath.Join(opts.HomeDir, "Desktop", "AirBridge.lnk")
	return startMenu, desktop
}

func createWindowsShortcuts(opts Options, binPath string) error {
	startMenu, desktop := windowsShortcutPaths(opts)
	workDir := filepath.Dir(binPath)
	for _, shortcutPath := range []string{startMenu, desktop} {
		if err := os.MkdirAll(filepath.Dir(shortcutPath), 0o755); err != nil {
			return fmt.Errorf("create shortcut directory for %q: %w", shortcutPath, err)
		}
		script := fmt.Sprintf(
			"$s = (New-Object -ComObject WScript.Shell).CreateShortcut(%s); $s.TargetPath = %s; $s.WorkingDirectory = %s; $s.Description = 'AirBridge Local File Transfer'; $s.Save()",
			psSingleQuote(shortcutPath),
			psSingleQuote(binPath),
			psSingleQuote(workDir),
		)
		if out, err := opts.runCmd("powershell", "-NoProfile", "-NonInteractive", "-Command", script); err != nil {
			return fmt.Errorf("create shortcut %q: %w (%s)", shortcutPath, err, strings.TrimSpace(out))
		}
	}
	return nil
}

func dirInPath(dir, pathEnv, platform string) bool {
	if strings.TrimSpace(dir) == "" || strings.TrimSpace(pathEnv) == "" {
		return false
	}
	cleanDir := filepath.Clean(dir)
	for _, entry := range filepath.SplitList(pathEnv) {
		if strings.TrimSpace(entry) == "" {
			continue
		}
		cleanEntry := filepath.Clean(entry)
		if platform == "win32" {
			if strings.EqualFold(cleanEntry, cleanDir) {
				return true
			}
		} else if cleanEntry == cleanDir {
			return true
		}
	}
	return false
}

// RunInstall executes the `airbridge install` CLI subcommand.
func RunInstall(args []string, opts Options) error {
	opts = resolveDefaults(opts)

	fs := flag.NewFlagSet("install", flag.ContinueOnError)
	fs.SetOutput(opts.Stderr)

	port := fs.Int("port", 5050, "HTTP port")
	httpsPort := fs.Int("https-port", 5443, "HTTPS port")
	dataDir := fs.String("data-dir", defaultDataDir(opts), "Data directory")
	uploadsDir := fs.String("uploads-dir", defaultUploadsDir(opts), "Saved files directory")
	binPath := fs.String("bin-path", opts.ExecPath, "Installed AirBridge binary path")
	appDir := fs.String("app-dir", "/Applications", "macOS .app install directory")
	appName := fs.String("app-name", "AirBridge.app", "macOS .app bundle name")
	iconPath := fs.String("icon", "", "Optional path to AirBridge.icns on macOS")
	noAutostart := fs.Bool("no-autostart", false, "Do not register login auto-start service")
	noOpen := fs.Bool("no-open", false, "Do not open the browser after install")
	uninstallCmd := fs.String("uninstall-cmd", "", "Uninstall command hint to display")

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}

	if *port < 1 || *port > 65535 {
		return fmt.Errorf("invalid --port value %d (must be 1-65535)", *port)
	}
	if *httpsPort < 1 || *httpsPort > 65535 {
		return fmt.Errorf("invalid --https-port value %d (must be 1-65535)", *httpsPort)
	}
	if *port == *httpsPort {
		return fmt.Errorf("--port and --https-port must be different (both set to %d)", *port)
	}
	if strings.TrimSpace(*binPath) == "" {
		return errors.New("could not determine AirBridge binary path; pass --bin-path")
	}

	if err := os.MkdirAll(*dataDir, 0o700); err != nil {
		return fmt.Errorf("create data directory: %w", err)
	}
	if err := os.MkdirAll(*uploadsDir, 0o755); err != nil {
		return fmt.Errorf("create uploads directory: %w", err)
	}

	if err := writeUnifiedConfig(*dataDir, *uploadsDir, *port, *httpsPort); err != nil {
		return err
	}

	var appBundle string
	switch opts.Platform {
	case "darwin":
		bundle, err := createMacAppBundle(opts, *appDir, *appName, *binPath, *dataDir, *uploadsDir, *iconPath, *port)
		if err != nil {
			return err
		}
		appBundle = bundle
		fmt.Fprintf(opts.Stdout, "Created macOS app bundle: %s\n", appBundle)
	case "win32":
		if err := createWindowsShortcuts(opts, *binPath); err != nil {
			return err
		}
	}

	serviceStarted := false
	autostartMethod := ""
	if !*noAutostart {
		launchctlLoadOK := true
		wrappedRunCmd := func(name string, cmdArgs ...string) (string, error) {
			out, err := opts.runCmd(name, cmdArgs...)
			if name == "launchctl" && len(cmdArgs) > 0 && cmdArgs[0] == "load" && err != nil {
				launchctlLoadOK = false
			}
			return out, err
		}

		autoOpts := autostart.Options{
			Platform:      opts.Platform,
			HomeDir:       opts.HomeDir,
			AppDataDir:    opts.AppData,
			XDGConfigHome: opts.XDGConfigHome,
			ExecPath:      *binPath,
			WorkDir:       filepath.Dir(*binPath),
			RunCmd:        wrappedRunCmd,
		}
		st, err := autostart.Enable(autoOpts)
		if err != nil {
			return fmt.Errorf("enable autostart: %w", err)
		}
		if st.Method != nil {
			autostartMethod = *st.Method
		}

		switch opts.Platform {
		case "darwin":
			serviceStarted = launchctlLoadOK
			if st.Path != nil {
				fmt.Fprintf(opts.Stdout, "Enabled background LaunchAgent: %s\n", *st.Path)
			}
		case "linux":
			if autostartMethod == "systemd" {
				if _, err := opts.runCmd("systemctl", "--user", "restart", autostart.LinuxSystemdUnitName); err == nil {
					serviceStarted = true
					fmt.Fprintf(opts.Stdout, "Enabled and started systemd user service: %s\n", autostart.LinuxSystemdUnitName)
				} else {
					fmt.Fprintf(opts.Stdout, "Enabled systemd user service: %s (not started in current session)\n", autostart.LinuxSystemdUnitName)
				}
			} else if st.Path != nil {
				fmt.Fprintf(opts.Stdout, "Enabled XDG autostart entry: %s\n", *st.Path)
			}
		case "win32":
			if st.Path != nil {
				fmt.Fprintf(opts.Stdout, "Enabled Windows startup launcher: %s\n", *st.Path)
			}
		}
	}

	if opts.Platform == "win32" && !*noOpen {
		if err := opts.startCmd(*binPath); err == nil {
			serviceStarted = true
		}
	}

	uninstallHint := strings.TrimSpace(*uninstallCmd)
	if uninstallHint == "" {
		uninstallHint = fmt.Sprintf("%s uninstall", *binPath)
		if dirInPath(filepath.Dir(*binPath), opts.PathEnv, opts.Platform) {
			uninstallHint = "airbridge uninstall"
		}
	}

	binDir := filepath.Dir(*binPath)
	inPath := dirInPath(binDir, opts.PathEnv, opts.Platform)
	startCmdHint := *binPath
	if inPath {
		startCmdHint = "airbridge"
	}

	fmt.Fprintln(opts.Stdout, "")
	fmt.Fprintln(opts.Stdout, "============================================================")
	fmt.Fprintln(opts.Stdout, "   AirBridge installed successfully (no Node.js required)")
	fmt.Fprintln(opts.Stdout, "============================================================")
	fmt.Fprintf(opts.Stdout, "  Binary:    %s\n", *binPath)
	if appBundle != "" {
		fmt.Fprintf(opts.Stdout, "  App:       %s\n", appBundle)
	}
	fmt.Fprintf(opts.Stdout, "  Config:    %s\n", persist.ConfigPath(*dataDir))
	fmt.Fprintf(opts.Stdout, "  Save Dir:  %s\n", *uploadsDir)
	if serviceStarted {
		fmt.Fprintf(opts.Stdout, "  Status:    Running\n")
		fmt.Fprintf(opts.Stdout, "  Host URL:  http://localhost:%d\n", *port)
	} else {
		fmt.Fprintf(opts.Stdout, "  Status:    Not running\n")
		fmt.Fprintf(opts.Stdout, "  Start:     %s\n", startCmdHint)
		if !inPath && opts.Platform != "win32" {
			fmt.Fprintf(opts.Stdout, "  PATH:      export PATH=\"%s:$PATH\"  # add to ~/.bashrc or ~/.zshrc\n", binDir)
		}
		fmt.Fprintf(opts.Stdout, "  Host URL:  http://localhost:%d (once started)\n", *port)
	}
	fmt.Fprintf(opts.Stdout, "  Uninstall: %s\n", uninstallHint)
	fmt.Fprintln(opts.Stdout, "============================================================")

	if !*noOpen {
		switch opts.Platform {
		case "darwin":
			if appBundle != "" {
				if err := opts.openTarget(appBundle); err != nil && serviceStarted {
					_ = opts.openTarget(fmt.Sprintf("http://localhost:%d", *port))
				}
			} else if serviceStarted {
				_ = opts.openTarget(fmt.Sprintf("http://localhost:%d", *port))
			}
		case "linux":
			if serviceStarted {
				healthURL := fmt.Sprintf("http://127.0.0.1:%d/api/health", *port)
				healthy := false
				for range 12 {
					if opts.checkHealth(healthURL) {
						healthy = true
						break
					}
					time.Sleep(250 * time.Millisecond)
				}
				if healthy {
					_ = opts.openTarget(fmt.Sprintf("http://localhost:%d", *port))
				}
			}
		}
	}

	return nil
}

// RunUninstall executes the `airbridge uninstall` CLI subcommand.
func RunUninstall(args []string, opts Options) error {
	opts = resolveDefaults(opts)

	fs := flag.NewFlagSet("uninstall", flag.ContinueOnError)
	fs.SetOutput(opts.Stderr)

	binPath := fs.String("bin-path", opts.ExecPath, "Installed AirBridge binary path")
	appDir := fs.String("app-dir", "/Applications", "macOS .app install directory")
	appName := fs.String("app-name", "AirBridge.app", "macOS .app bundle name")
	_ = fs.String("data-dir", defaultDataDir(opts), "Data directory")
	uploadsDir := fs.String("uploads-dir", defaultUploadsDir(opts), "Saved files directory (preserved)")
	keepBinary := fs.Bool("keep-binary", false, "Skip deleting the binary (handled by caller)")

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}

	fmt.Fprintln(opts.Stdout, "Uninstalling AirBridge...")

	if opts.Platform == "linux" {
		_, _ = opts.runCmd("systemctl", "--user", "stop", autostart.LinuxSystemdUnitName)
	}

	autoOpts := autostart.Options{
		Platform:      opts.Platform,
		HomeDir:       opts.HomeDir,
		AppDataDir:    opts.AppData,
		XDGConfigHome: opts.XDGConfigHome,
		ExecPath:      *binPath,
		WorkDir:       filepath.Dir(*binPath),
		RunCmd:        opts.runCmd,
	}
	if _, err := autostart.Disable(autoOpts); err != nil {
		return fmt.Errorf("disable autostart: %w", err)
	}

	switch opts.Platform {
	case "darwin":
		if strings.TrimSpace(*appDir) != "" && strings.TrimSpace(*appName) != "" {
			appBundle := filepath.Join(*appDir, *appName)
			if err := os.RemoveAll(appBundle); err != nil {
				return fmt.Errorf("remove macOS app bundle %q: %w", appBundle, err)
			}
		}
	case "win32":
		startMenu, desktop := windowsShortcutPaths(opts)
		for _, p := range []string{startMenu, desktop} {
			if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
				return fmt.Errorf("remove shortcut %q: %w", p, err)
			}
		}
	}

	if !*keepBinary && strings.TrimSpace(*binPath) != "" {
		if err := os.Remove(*binPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			if opts.Platform == "win32" {
				// On Windows, a running binary cannot unlink itself; schedule deferred deletion.
				cmdLine := fmt.Sprintf(`ping -n 2 127.0.0.1 >nul & del /f /q "%s"`, *binPath)
				_ = opts.startCmd("cmd", "/C", cmdLine)
			} else {
				return fmt.Errorf("remove binary %q: %w", *binPath, err)
			}
		}
	}

	fmt.Fprintf(opts.Stdout, "Removed AirBridge service, shortcuts, and binary. Saved files in %s were kept.\n", *uploadsDir)
	return nil
}

// RunAutostart executes the `airbridge autostart [status|enable|disable]` CLI subcommand.
func RunAutostart(args []string, opts Options) error {
	opts = resolveDefaults(opts)

	action := "status"
	flagArgs := args
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		action = strings.ToLower(strings.TrimSpace(args[0]))
		flagArgs = args[1:]
	}

	fs := flag.NewFlagSet("autostart", flag.ContinueOnError)
	fs.SetOutput(opts.Stderr)

	jsonOut := fs.Bool("json", false, "Output status as JSON")
	binPath := fs.String("bin-path", opts.ExecPath, "AirBridge binary path")

	if err := fs.Parse(flagArgs); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}

	autoOpts := autostart.Options{
		Platform:      opts.Platform,
		HomeDir:       opts.HomeDir,
		AppDataDir:    opts.AppData,
		XDGConfigHome: opts.XDGConfigHome,
		ExecPath:      *binPath,
		WorkDir:       filepath.Dir(*binPath),
		RunCmd:        opts.runCmd,
	}

	var st autostart.Status
	var err error
	switch action {
	case "status":
		st, err = autostart.GetStatus(autoOpts)
	case "enable":
		st, err = autostart.Enable(autoOpts)
	case "disable":
		st, err = autostart.Disable(autoOpts)
	default:
		return fmt.Errorf("unknown autostart action %q (expected status, enable, or disable)", action)
	}
	if err != nil {
		return err
	}

	if *jsonOut {
		enc := json.NewEncoder(opts.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(st)
	}

	stateLabel := "disabled"
	if st.Enabled {
		stateLabel = "enabled"
	}
	method := "unsupported"
	if st.Method != nil {
		method = *st.Method
	}
	pathStr := ""
	if st.Path != nil {
		pathStr = *st.Path
	}
	fmt.Fprintf(opts.Stdout, "Autostart: %s (platform=%s, method=%s", stateLabel, st.Platform, method)
	if pathStr != "" {
		fmt.Fprintf(opts.Stdout, ", path=%s", pathStr)
	}
	fmt.Fprintln(opts.Stdout, ")")
	return nil
}
