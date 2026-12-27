package vault

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
)

var (
	ErrForbidden = errors.New("forbidden vault path")
	ErrNotFound  = errors.New("vault item not found")
	ErrIsDir     = errors.New("vault path is a directory")
)

// Entry mirrors the JSON schema emitted by Node's GET /api/files endpoint.
type Entry struct {
	Name        string `json:"name"`
	IsDirectory bool   `json:"isDirectory"`
	FileCount   int    `json:"fileCount,omitempty"`
	Size        int64  `json:"size"`
	ModifiedAt  int64  `json:"modifiedAt"`
	Path        string `json:"path"`
}

// Store confines all vault operations inside an os.Root so symlinks and ".."
// segments cannot escape the configured uploads directory.
type Store struct {
	dir  string
	root *os.Root
}

func Open(dir string) (*Store, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(abs, 0o755); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(abs)
	if err != nil {
		return nil, err
	}
	return &Store{dir: abs, root: root}, nil
}

func (s *Store) Dir() string {
	return s.dir
}

func (s *Store) Close() error {
	if s.root == nil {
		return nil
	}
	return s.root.Close()
}

// List returns non-hidden files and directories sorted newest-first.
func (s *Store) List() ([]Entry, error) {
	dirEntries, err := os.ReadDir(s.dir)
	if err != nil {
		return nil, err
	}

	items := make([]Entry, 0, len(dirEntries))
	for _, de := range dirEntries {
		name := de.Name()
		if shouldSkipName(name) {
			continue
		}
		info, err := s.root.Lstat(name)
		if err != nil || info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		modMs := info.ModTime().UnixMilli()
		if info.IsDir() {
			count, total := s.dirStats(name)
			items = append(items, Entry{
				Name:        name,
				IsDirectory: true,
				FileCount:   count,
				Size:        total,
				ModifiedAt:  modMs,
				Path:        "/api/download-folder/" + encodeVaultSegment(name),
			})
			continue
		}
		if info.Mode().IsRegular() {
			items = append(items, Entry{
				Name:        name,
				IsDirectory: false,
				Size:        info.Size(),
				ModifiedAt:  modMs,
				Path:        "/api/files/" + encodeVaultSegment(name),
			})
		}
	}

	sort.Slice(items, func(i, j int) bool {
		return items[i].ModifiedAt > items[j].ModifiedAt
	})
	return items, nil
}

func (s *Store) lstatSafe(clean string) (os.FileInfo, error) {
	info, err := s.root.Lstat(clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrNotFound
		}
		return nil, ErrForbidden
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, ErrForbidden
	}
	return info, nil
}

func (s *Store) resolveSafeEntry(rawRel string) (string, os.FileInfo, error) {
	clean, err := normalizeRelPath(rawRel)
	if err != nil {
		return "", nil, err
	}
	info, err := s.lstatSafe(clean)
	if err != nil {
		return "", nil, err
	}
	return clean, info, nil
}

func (s *Store) walkRegularFiles(walkRoot string, fn func(p string, info fs.FileInfo)) {
	_ = fs.WalkDir(s.root.FS(), walkRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if p != walkRoot && shouldSkipName(d.Name()) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}
		info, err := d.Info()
		if err != nil || !info.Mode().IsRegular() {
			return nil
		}
		fn(p, info)
		return nil
	})
}

func (s *Store) dirStats(dirName string) (int, int64) {
	var count int
	var total int64
	s.walkRegularFiles(dirName, func(_ string, info fs.FileInfo) {
		count++
		total += info.Size()
	})
	return count, total
}

// OpenFile returns a regular file strictly inside the vault root.
func (s *Store) OpenFile(rawRel string) (*os.File, os.FileInfo, string, error) {
	clean, info, err := s.resolveSafeEntry(rawRel)
	if err != nil {
		return nil, nil, "", err
	}
	if info.IsDir() {
		return nil, nil, "", ErrIsDir
	}
	if !info.Mode().IsRegular() {
		return nil, nil, "", ErrForbidden
	}
	f, err := s.root.Open(clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil, "", ErrNotFound
		}
		return nil, nil, "", ErrForbidden
	}
	return f, info, filepath.Base(clean), nil
}

// Delete removes a non-symlink file or empty directory inside the vault root.
func (s *Store) Delete(rawRel string) error {
	clean, info, err := s.resolveSafeEntry(rawRel)
	if err != nil {
		return err
	}
	if info.IsDir() {
		return s.root.RemoveAll(clean)
	}
	return s.root.Remove(clean)
}

// Exists reports whether a safe relative path already exists in the vault.
func (s *Store) Exists(rawRel string) bool {
	clean, err := normalizeRelPath(rawRel)
	if err != nil {
		return false
	}
	_, err = s.root.Lstat(clean)
	return err == nil
}

// SaveStreamRel writes an uploaded file preserving safe nested relative directories.
// Supported policies: "auto_suffix" (default), "overwrite", and "skip".
// Returns (savedRelPosix, writtenBytes, skipped, err).
func (s *Store) SaveStreamRel(rawRel, policy string, r io.Reader) (string, int64, bool, error) {
	relPosix, err := sanitizeUploadRelPath(rawRel)
	if err != nil {
		return "", 0, false, err
	}
	dirPosix := path.Dir(relPosix)
	base := path.Base(relPosix)
	if dirPosix != "." && dirPosix != "" {
		if err := s.mkdirAllRoot(dirPosix); err != nil {
			return "", 0, false, err
		}
	}

	normPolicy := strings.ToLower(strings.TrimSpace(policy))
	if normPolicy == "skip" {
		targetOS := filepath.FromSlash(relPosix)
		f, err := s.root.OpenFile(targetOS, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if errors.Is(err, os.ErrExist) {
			return relPosix, 0, true, nil
		}
		if err != nil {
			return "", 0, false, err
		}
		written, err := s.writeStreamToFile(f, targetOS, r, true)
		if err != nil {
			return "", 0, false, err
		}
		return relPosix, written, false, nil
	}

	if normPolicy == "overwrite" {
		targetOS := filepath.FromSlash(relPosix)
		if info, statErr := s.root.Lstat(targetOS); statErr == nil && (info.Mode()&os.ModeSymlink != 0 || info.IsDir()) {
			return "", 0, false, ErrForbidden
		}
		f, err := s.root.OpenFile(targetOS, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
		if err != nil {
			return "", 0, false, err
		}
		written, err := s.writeStreamToFile(f, targetOS, r, false)
		if err != nil {
			return "", 0, false, err
		}
		return relPosix, written, false, nil
	}

	f, targetPosix, err := s.createUniqueFile(dirPosix, base)
	if err != nil {
		return "", 0, false, err
	}
	written, err := s.writeStreamToFile(f, filepath.FromSlash(targetPosix), r, true)
	if err != nil {
		return "", 0, false, err
	}
	return targetPosix, written, false, nil
}

func (s *Store) writeStreamToFile(f *os.File, targetOS string, r io.Reader, removeOnErr bool) (int64, error) {
	written, copyErr := copyWithPool(f, r)
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil {
		if removeOnErr {
			_ = s.root.Remove(targetOS)
		}
		if copyErr != nil {
			return 0, copyErr
		}
		return 0, closeErr
	}
	return written, nil
}

func (s *Store) createUniqueFile(dirPosix, base string) (*os.File, string, error) {
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	for attempt := 0; attempt < 1000; attempt++ {
		name := base
		if attempt > 0 {
			name = fmt.Sprintf("%s (%d)%s", stem, attempt, ext)
		}
		targetPosix := name
		if dirPosix != "." && dirPosix != "" {
			targetPosix = dirPosix + "/" + name
		}
		f, err := s.root.OpenFile(filepath.FromSlash(targetPosix), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err == nil {
			return f, targetPosix, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return nil, "", err
		}
	}
	return nil, "", errors.New("could not allocate unique filename")
}

func (s *Store) mkdirAllRoot(dirPosix string) error {
	curr := ""
	for _, seg := range strings.Split(dirPosix, "/") {
		if seg == "" || seg == "." {
			continue
		}
		if curr == "" {
			curr = seg
		} else {
			curr = curr + "/" + seg
		}
		targetOS := filepath.FromSlash(curr)
		if err := s.root.Mkdir(targetOS, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		info, err := s.root.Lstat(targetOS)
		if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return ErrForbidden
		}
	}
	return nil
}

func sanitizeUploadRelPath(raw string) (string, error) {
	if strings.ContainsRune(raw, '\x00') {
		return "", ErrForbidden
	}
	normalized := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	normalized = strings.TrimLeft(normalized, "/")
	if normalized == "" {
		return "upload.bin", nil
	}
	parts := strings.Split(normalized, "/")
	clean := make([]string, 0, len(parts))
	for i, part := range parts {
		part = strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(part), ". "))
		if part == "" || part == "." || part == ".." || strings.HasPrefix(part, ".") {
			if i == len(parts)-1 && len(clean) == 0 {
				return "upload.bin", nil
			}
			continue
		}
		part = truncateSegment(part, i == len(parts)-1)
		clean = append(clean, part)
	}
	if len(clean) == 0 {
		return "upload.bin", nil
	}
	return strings.Join(clean, "/"), nil
}

// SaveStream writes an uploaded file with collision auto-suffixing without buffering it in memory.
func (s *Store) SaveStream(rawName string, r io.Reader) (string, int64, error) {
	base := sanitizeFilename(rawName)
	f, target, err := s.createUniqueFile("", base)
	if err != nil {
		return "", 0, err
	}
	written, err := s.writeStreamToFile(f, target, r, true)
	if err != nil {
		return "", 0, err
	}
	return target, written, nil
}

func copyWithPool(dst io.Writer, src io.Reader) (int64, error) {
	bufPtr := copyBufPool.Get().(*[]byte)
	n, err := io.CopyBuffer(dst, src, *bufPtr)
	copyBufPool.Put(bufPtr)
	return n, err
}

func normalizeRelPath(raw string) (string, error) {
	if raw == "" || strings.ContainsRune(raw, '\x00') || strings.ContainsRune(raw, '\\') {
		return "", ErrForbidden
	}
	// Reject leading slashes and dot-segments before joining.
	cleaned := path.Clean("/" + raw)
	cleaned = strings.TrimPrefix(cleaned, "/")
	if cleaned == "" || cleaned == "." {
		return "", ErrForbidden
	}
	parts := strings.Split(cleaned, "/")
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || strings.HasPrefix(part, ".") {
			return "", ErrForbidden
		}
	}
	// Verify raw input did not try to traverse upwards (e.g. "../secret").
	for _, part := range strings.Split(raw, "/") {
		if part == ".." {
			return "", ErrForbidden
		}
	}
	return filepath.FromSlash(cleaned), nil
}

func truncateSegment(segment string, preserveExt bool) string {
	runes := []rune(segment)
	if len(runes) <= 200 {
		return segment
	}
	if !preserveExt {
		return string(runes[:200])
	}
	extRunes := []rune(path.Ext(segment))
	if len(extRunes) > 16 {
		extRunes = nil
	}
	return string(runes[:200-len(extRunes)]) + string(extRunes)
}

func sanitizeFilename(raw string) string {
	raw = strings.ReplaceAll(raw, "\\", "/")
	raw = path.Base(strings.TrimSpace(raw))
	raw = strings.ReplaceAll(raw, "\x00", "")
	raw = strings.TrimLeft(raw, ".")
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "." || raw == ".." {
		return "upload.bin"
	}
	return truncateSegment(raw, true)
}

func shouldSkipName(name string) bool {
	return name == "" || strings.HasPrefix(name, ".")
}

func encodeVaultSegment(name string) string {
	return url.PathEscape(name)
}
