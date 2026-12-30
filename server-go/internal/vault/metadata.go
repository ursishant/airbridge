package vault

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"math"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const (
	// SafePosixModeMask keeps user/group/other rwx bits while stripping setuid
	// (0o4000), setgid (0o2000), sticky (0o1000), world-writable (0o002), and
	// file-type bits.
	SafePosixModeMask fs.FileMode = 0o775

	// MaxSafeMtimeMs clamps timestamps to 9999-12-31T23:59:59.000Z.
	MaxSafeMtimeMs int64 = 253402300799000
)

// FileMetadata carries optional validated client-supplied timestamp and POSIX mode.
type FileMetadata struct {
	MtimeMs *int64
	Mode    *fs.FileMode
}

// HasAny reports whether at least one metadata field is set.
func (m FileMetadata) HasAny() bool {
	return m.MtimeMs != nil || m.Mode != nil
}

// SanitizePosixMode strips setuid/setgid/sticky/world-writable and file-type bits.
// Returns (0, false) if owner-read (0o400) is absent.
func SanitizePosixMode(raw fs.FileMode) (fs.FileMode, bool) {
	safe := raw.Perm() & SafePosixModeMask
	if safe&0o400 == 0 {
		return 0, false
	}
	return safe, true
}

// FormatPosixModeOctal returns a zero-padded 4-digit octal string (e.g. "0755").
func FormatPosixModeOctal(raw fs.FileMode) (string, bool) {
	safe, ok := SanitizePosixMode(raw)
	if !ok {
		return "", false
	}
	return fmt.Sprintf("%04o", safe), true
}

// ParsePosixMode parses a POSIX mode from a string (e.g. "0755", "0o755", "493")
// or numeric JSON value, then sanitizes it.
func ParsePosixMode(raw any) (fs.FileMode, bool) {
	if raw == nil {
		return 0, false
	}
	var parsed uint64
	switch v := raw.(type) {
	case fs.FileMode:
		return SanitizePosixMode(v)
	case int:
		if v < 0 || v > 0o177777 {
			return 0, false
		}
		parsed = uint64(v)
	case int64:
		if v < 0 || v > 0o177777 {
			return 0, false
		}
		parsed = uint64(v)
	case uint32:
		if v > 0o177777 {
			return 0, false
		}
		parsed = uint64(v)
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 0o177777 || math.Trunc(v) != v {
			return 0, false
		}
		parsed = uint64(v)
	case json.Number:
		return ParsePosixMode(v.String())
	case string:
		trimmed := strings.TrimSpace(v)
		if trimmed == "" {
			return 0, false
		}
		var err error
		switch {
		case strings.HasPrefix(trimmed, "0o") || strings.HasPrefix(trimmed, "0O"):
			if len(trimmed) < 3 || len(trimmed) > 9 {
				return 0, false
			}
			parsed, err = strconv.ParseUint(trimmed[2:], 8, 32)
		case strings.HasPrefix(trimmed, "0") && len(trimmed) >= 2 && len(trimmed) <= 7:
			parsed, err = strconv.ParseUint(trimmed, 8, 32)
		default:
			if len(trimmed) > 6 {
				return 0, false
			}
			parsed, err = strconv.ParseUint(trimmed, 10, 32)
		}
		if err != nil || parsed > 0o177777 {
			return 0, false
		}
	default:
		return 0, false
	}
	return SanitizePosixMode(fs.FileMode(parsed))
}

// SanitizeMtimeMs validates and clamps a Unix millisecond timestamp.
func SanitizeMtimeMs(raw int64) (int64, bool) {
	if raw <= 0 {
		return 0, false
	}
	if raw > MaxSafeMtimeMs {
		return MaxSafeMtimeMs, true
	}
	return raw, true
}

// ParseMtimeMs parses a Unix millisecond timestamp from a string or numeric JSON value.
func ParseMtimeMs(raw any) (int64, bool) {
	if raw == nil {
		return 0, false
	}
	switch v := raw.(type) {
	case int:
		return SanitizeMtimeMs(int64(v))
	case int64:
		return SanitizeMtimeMs(v)
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
			return 0, false
		}
		if v > float64(MaxSafeMtimeMs) {
			return MaxSafeMtimeMs, true
		}
		return int64(math.Floor(v)), true
	case json.Number:
		return ParseMtimeMs(v.String())
	case string:
		trimmed := strings.TrimSpace(v)
		if trimmed == "" {
			return 0, false
		}
		if n, err := strconv.ParseInt(trimmed, 10, 64); err == nil {
			return SanitizeMtimeMs(n)
		}
		f, err := strconv.ParseFloat(trimmed, 64)
		if err != nil {
			return 0, false
		}
		return ParseMtimeMs(f)
	default:
		return 0, false
	}
}

// ApplyFileMetadata best-effort applies sanitized POSIX mode and modification time
// to a file strictly inside the vault root. Failures on non-POSIX or restricted
// filesystems are ignored.
func (s *Store) ApplyFileMetadata(relPosix string, meta FileMetadata) {
	if !meta.HasAny() {
		return
	}
	clean, err := normalizeRelPath(relPosix)
	if err != nil {
		return
	}
	targetOS := filepath.FromSlash(filepath.ToSlash(clean))
	changed := false
	if meta.Mode != nil && runtime.GOOS != "windows" {
		if safeMode, ok := SanitizePosixMode(*meta.Mode); ok {
			if err := s.root.Chmod(targetOS, safeMode); err == nil {
				changed = true
			}
		}
	}
	if meta.MtimeMs != nil {
		if safeMs, ok := SanitizeMtimeMs(*meta.MtimeMs); ok {
			ts := time.UnixMilli(safeMs)
			if err := s.root.Chtimes(targetOS, ts, ts); err == nil {
				changed = true
			}
		}
	}
	if changed {
		s.InvalidateListCache()
	}
}
