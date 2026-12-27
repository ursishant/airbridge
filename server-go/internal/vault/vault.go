package vault

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
)

var (
	ErrForbidden   = errors.New("forbidden vault path")
	ErrNotFound    = errors.New("vault item not found")
	ErrIsDir       = errors.New("vault path is a directory")
	ErrConflict    = errors.New("destination already exists")
	ErrInvalidName = errors.New("invalid filename")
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

type StatResult struct {
	Path        string `json:"path"`
	Exists      bool   `json:"exists"`
	IsDirectory bool   `json:"isDirectory"`
	Size        int64  `json:"size"`
	FileCount   int    `json:"fileCount,omitempty"`
	ModifiedAt  int64  `json:"modifiedAt,omitempty"`
}

type rootHandle struct {
	dir  string
	root *os.Root
	refs atomic.Int64
}

func (h *rootHandle) release() {
	if h == nil {
		return
	}
	if h.refs.Add(-1) == 0 && h.root != nil {
		_ = h.root.Close()
	}
}

// Store confines all vault operations inside an os.Root so symlinks and ".."
// segments cannot escape the configured uploads directory. Active handles are
// reference-counted behind mu so SwapDir can switch destinations safely while
// concurrent uploads or downloads finish against the previous os.Root.
type Store struct {
	mu     sync.RWMutex
	handle *rootHandle
}

func Open(dir string) (*Store, error) {
	h, err := openRootHandle(dir)
	if err != nil {
		return nil, err
	}
	return &Store{handle: h}, nil
}

func openRootHandle(dir string) (*rootHandle, error) {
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
	h := &rootHandle{dir: abs, root: root}
	h.refs.Store(1)
	return h, nil
}

func (s *Store) acquire() (*rootHandle, error) {
	s.mu.RLock()
	h := s.handle
	if h == nil {
		s.mu.RUnlock()
		return nil, os.ErrClosed
	}
	h.refs.Add(1)
	s.mu.RUnlock()
	return h, nil
}

// SwapDir opens a new os.Root for newDir and swaps it in atomically.
// In-flight operations holding a reference to the previous os.Root continue
// cleanly until they release it, at which point the old os.Root is closed.
func (s *Store) SwapDir(newDir string) (string, error) {
	next, err := openRootHandle(newDir)
	if err != nil {
		return "", err
	}
	s.mu.Lock()
	old := s.handle
	s.handle = next
	s.mu.Unlock()
	old.release()
	return next.dir, nil
}

// SwapRoot atomically replaces the active vault directory using a pre-opened,
// caller-validated os.Root handle. Ownership of root transfers to Store on
// success; the caller should close root only if SwapRoot returns an error.
func (s *Store) SwapRoot(dir string, root *os.Root) (string, error) {
	if root == nil {
		return "", errors.New("nil root")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	next := &rootHandle{dir: filepath.Clean(abs), root: root}
	next.refs.Store(1)
	s.mu.Lock()
	old := s.handle
	s.handle = next
	s.mu.Unlock()
	old.release()
	return next.dir, nil
}

func (s *Store) Dir() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.handle == nil {
		return ""
	}
	return s.handle.dir
}

func (s *Store) Close() error {
	s.mu.Lock()
	old := s.handle
	s.handle = nil
	s.mu.Unlock()
	old.release()
	return nil
}

// ResolveForReveal validates rawRel strictly inside the active os.Root,
// rejecting path traversal, dotfiles, and any intermediate or final symlinks,
// and returns the absolute filesystem path and whether it is a directory.
func (s *Store) ResolveForReveal(rawRel string) (string, bool, error) {
	if strings.Contains(rawRel, "..") || filepath.IsAbs(rawRel) {
		return "", false, ErrForbidden
	}
	clean, err := normalizeRelPath(rawRel)
	if err != nil {
		return "", false, err
	}
	h, err := s.acquire()
	if err != nil {
		return "", false, err
	}
	defer h.release()

	slash := filepath.ToSlash(clean)
	parts := strings.Split(slash, "/")
	curr := ""
	var finalInfo os.FileInfo
	for _, seg := range parts {
		if curr == "" {
			curr = seg
		} else {
			curr = curr + "/" + seg
		}
		info, statErr := h.root.Lstat(filepath.FromSlash(curr))
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				return "", false, ErrNotFound
			}
			return "", false, ErrForbidden
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", false, ErrForbidden
		}
		finalInfo = info
	}
	if finalInfo == nil {
		return "", false, ErrForbidden
	}
	return filepath.Join(h.dir, clean), finalInfo.IsDir(), nil
}

// OpenFile returns a regular file strictly inside the vault root.
func (s *Store) OpenFile(rawRel string) (*os.File, os.FileInfo, string, error) {
	h, err := s.acquire()
	if err != nil {
		return nil, nil, "", err
	}
	defer h.release()
	return h.openFile(rawRel)
}

func (h *rootHandle) openFile(rawRel string) (*os.File, os.FileInfo, string, error) {
	clean, info, err := h.resolveSafeEntry(rawRel)
	if err != nil {
		return nil, nil, "", err
	}
	if info.IsDir() {
		return nil, nil, "", ErrIsDir
	}
	if !info.Mode().IsRegular() {
		return nil, nil, "", ErrForbidden
	}
	f, err := h.root.Open(clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil, "", ErrNotFound
		}
		return nil, nil, "", ErrForbidden
	}
	return f, info, filepath.Base(clean), nil
}

// Delete removes a non-symlink file or directory inside the vault root.
func (s *Store) Delete(rawRel string) error {
	h, err := s.acquire()
	if err != nil {
		return err
	}
	defer h.release()

	clean, info, err := h.resolveSafeEntry(rawRel)
	if err != nil {
		return err
	}
	if info.IsDir() {
		return h.root.RemoveAll(clean)
	}
	return h.root.Remove(clean)
}

// Exists reports whether a safe relative path already exists in the vault.
func (s *Store) Exists(rawRel string) bool {
	clean, err := normalizeRelPath(rawRel)
	if err != nil {
		return false
	}
	h, err := s.acquire()
	if err != nil {
		return false
	}
	defer h.release()

	_, err = h.root.Lstat(clean)
	return err == nil
}

// StatEntry inspects a relative vault path strictly inside os.Root.
func (s *Store) StatEntry(rawRel string) (StatResult, error) {
	return s.StatEntryFiltered(rawRel, nil)
}

// StatEntryFiltered inspects a relative vault path strictly inside os.Root,
// filtering directory size calculations with permit when non-nil.
func (s *Store) StatEntryFiltered(rawRel string, permit func(relPath string) bool) (StatResult, error) {
	h, err := s.acquire()
	if err != nil {
		return StatResult{}, err
	}
	defer h.release()

	clean, info, err := h.resolveSafeEntry(rawRel)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return StatResult{Path: rawRel, Exists: false}, nil
		}
		return StatResult{}, err
	}
	size := info.Size()
	fileCount := 0
	if info.IsDir() {
		count, total, excluded := h.dirStatsFiltered(filepath.ToSlash(clean), permit)
		if excluded > 0 && count == 0 {
			return StatResult{}, ErrForbidden
		}
		fileCount = count
		size = total
	}
	return StatResult{
		Path:        filepath.ToSlash(clean),
		Exists:      true,
		IsDirectory: info.IsDir(),
		Size:        size,
		FileCount:   fileCount,
		ModifiedAt:  info.ModTime().UnixMilli(),
	}, nil
}

// Rename renames a vault entry within its parent directory without escaping os.Root.
func (s *Store) Rename(rawOldRel, rawNewLeaf string) (string, bool, error) {
	oldClean, err := normalizeRelPath(rawOldRel)
	if err != nil {
		return "", false, err
	}
	newLeaf := strings.TrimSpace(rawNewLeaf)
	if newLeaf == "" || newLeaf == "." || newLeaf == ".." ||
		strings.ContainsRune(newLeaf, '\x00') ||
		strings.ContainsAny(newLeaf, `/\`) ||
		strings.HasPrefix(newLeaf, ".") ||
		len(newLeaf) > 255 {
		return "", false, ErrInvalidName
	}

	h, err := s.acquire()
	if err != nil {
		return "", false, err
	}
	defer h.release()

	info, err := h.lstatSafe(oldClean)
	if err != nil {
		return "", false, err
	}

	parent := filepath.Dir(oldClean)
	newClean := newLeaf
	if parent != "." {
		newClean = filepath.Join(parent, newLeaf)
	}
	if newClean == oldClean {
		return filepath.ToSlash(newClean), info.IsDir(), nil
	}
	if newInfo, err := h.root.Lstat(newClean); err == nil {
		if !os.SameFile(info, newInfo) {
			return "", false, ErrConflict
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", false, ErrForbidden
	}

	if err := h.root.Rename(oldClean, newClean); err != nil {
		return "", false, err
	}
	return filepath.ToSlash(newClean), info.IsDir(), nil
}
