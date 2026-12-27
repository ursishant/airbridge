package netinfo

import (
	"net"
	"os"
	"runtime"
	"strings"
)

type Info struct {
	PrimaryIP     string
	AllIPs        []string
	Hostname      string
	LocalHostname string
	OSDisplay     string
	IsWindows     bool
	IsMac         bool
	IsLinux       bool
}

// Detect returns local LAN IPv4 addresses and sanitized host metadata.
func Detect() Info {
	return DetectWithFilter("none", nil)
}

// DetectWithFilter returns local LAN IPv4 addresses filtered by an optional
// interfaceFilterMode ("none", "allowlist", or "blocklist") and wildcard
// patterns matching either interface names (e.g. "docker0") or IPv4 addresses
// (e.g. "192.168.*").
func DetectWithFilter(filterMode string, patterns []string) Info {
	type ifaceAddr struct {
		ifaceName string
		ip        net.IP
	}
	var candidates []ifaceAddr
	ifaces, err := net.Interfaces()
	if err == nil {
		for _, iface := range ifaces {
			if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
				continue
			}
			addrs, err := iface.Addrs()
			if err != nil {
				continue
			}
			for _, addr := range addrs {
				ip := extractIPv4(addr)
				if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
					continue
				}
				candidates = append(candidates, ifaceAddr{ifaceName: iface.Name, ip: ip})
			}
		}
	}

	mode := strings.ToLower(strings.TrimSpace(filterMode))
	hasFilter := (mode == "allowlist" || mode == "blocklist") && len(patterns) > 0

	var preferred []string
	var fallback []string
	seen := make(map[string]struct{})
	for _, cand := range candidates {
		s := cand.ip.String()
		if hasFilter {
			matched := MatchesAnyPattern(cand.ifaceName, s, patterns)
			if mode == "allowlist" && !matched {
				continue
			}
			if mode == "blocklist" && matched {
				continue
			}
		}
		if _, exists := seen[s]; exists {
			continue
		}
		seen[s] = struct{}{}
		if isPrivateLAN(cand.ip) {
			preferred = append(preferred, s)
		} else {
			fallback = append(fallback, s)
		}
	}

	all := append(preferred, fallback...)
	primary := "127.0.0.1"
	if len(all) > 0 {
		primary = all[0]
	}

	rawHost, _ := os.Hostname()
	host := sanitizeHostname(rawHost)
	localHost := host
	if !strings.HasSuffix(strings.ToLower(localHost), ".local") {
		localHost = localHost + ".local"
	}

	isWin := runtime.GOOS == "windows"
	isMac := runtime.GOOS == "darwin"
	isLinux := runtime.GOOS == "linux"
	osDisplay := "macOS"
	if isWin {
		osDisplay = "Windows"
	} else if isLinux {
		osDisplay = "Linux"
	}

	return Info{
		PrimaryIP:     primary,
		AllIPs:        all,
		Hostname:      host,
		LocalHostname: localHost,
		OSDisplay:     osDisplay,
		IsWindows:     isWin,
		IsMac:         isMac,
		IsLinux:       isLinux,
	}
}

// MatchesAnyPattern reports whether either ifaceName or address matches any
// wildcard pattern in patterns (case-insensitive '*' matching).
func MatchesAnyPattern(ifaceName, address string, patterns []string) bool {
	for _, raw := range patterns {
		p := strings.TrimSpace(raw)
		if p == "" {
			continue
		}
		if MatchWildcard(address, p) || MatchWildcard(ifaceName, p) {
			return true
		}
	}
	return false
}

// MatchWildcard performs linear-time case-insensitive '*' wildcard matching.
func MatchWildcard(text, pattern string) bool {
	s := strings.ToLower(text)
	p := strings.ToLower(strings.TrimSpace(pattern))
	if p == "" {
		return false
	}
	si, pi := 0, 0
	starIdx, matchIdx := -1, 0
	for si < len(s) {
		if pi < len(p) && p[pi] == s[si] {
			si++
			pi++
		} else if pi < len(p) && p[pi] == '*' {
			starIdx = pi
			matchIdx = si
			pi++
		} else if starIdx != -1 {
			pi = starIdx + 1
			matchIdx++
			si = matchIdx
		} else {
			return false
		}
	}
	for pi < len(p) && p[pi] == '*' {
		pi++
	}
	return pi == len(p)
}

func extractIPv4(addr net.Addr) net.IP {
	switch v := addr.(type) {
	case *net.IPNet:
		return v.IP.To4()
	case *net.IPAddr:
		return v.IP.To4()
	default:
		return nil
	}
}

func isPrivateLAN(ip net.IP) bool {
	if ip4 := ip.To4(); ip4 != nil {
		if ip4[0] == 192 && ip4[1] == 168 {
			return true
		}
		if ip4[0] == 10 {
			return true
		}
		if ip4[0] == 172 && ip4[1] >= 16 && ip4[1] <= 31 {
			return true
		}
	}
	return false
}

func sanitizeHostname(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "airbridge-host"
	}
	var b strings.Builder
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '.' {
			b.WriteRune(r)
		}
	}
	out := strings.Trim(b.String(), ".-")
	if out == "" {
		return "airbridge-host"
	}
	if len(out) > 63 {
		out = out[:63]
	}
	return out
}
