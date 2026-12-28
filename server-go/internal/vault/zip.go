package vault

import (
	"archive/zip"
	"bufio"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const streamBufSize = 1 << 20 // 1 MiB pooled buffer for high-throughput LAN & TLS streaming

var (
	errFoundPermitted = errors.New("found permitted file")
	copyBufPool       = sync.Pool{
		New: func() any {
			b := make([]byte, streamBufSize)
			return &b
		},
	}
	zipWriterBufPool = sync.Pool{
		New: func() any {
			return bufio.NewWriterSize(io.Discard, streamBufSize)
		},
	}
)

func copyWithPool(dst io.Writer, src io.Reader) (int64, error) {
	bufPtr := copyBufPool.Get().(*[]byte)
	n, err := io.CopyBuffer(dst, src, *bufPtr)
	copyBufPool.Put(bufPtr)
	return n, err
}

func flushZipFirstChunk(zw *zip.Writer, bw *bufio.Writer, dst io.Writer) error {
	if err := zw.Flush(); err != nil {
		return err
	}
	if err := bw.Flush(); err != nil {
		return err
	}
	if flusher, ok := dst.(interface{ Flush() }); ok {
		flusher.Flush()
	}
	return nil
}

// StoreZipEntry describes one file included in a deterministic store-only ZIP plan.
type StoreZipEntry struct {
	VaultRel    string
	ArchiveName string
	Size        int64
	ModTime     time.Time
}

// StoreZipPlan holds pre-computed entries and exact archive byte length for Content-Length.
type StoreZipPlan struct {
	Entries   []StoreZipEntry
	TotalSize int64
}

// BatchTarget describes a validated top-level path for a batch ZIP request.
type BatchTarget struct {
	VaultRel string
	IsDir    bool
}

func (s *Store) resolveFolderWalkRoot(relDir string) (walkRoot, prefixStrip string, err error) {
	if strings.TrimSpace(relDir) == "" {
		return ".", "", nil
	}
	clean, info, err := s.resolveSafeEntry(relDir)
	if err != nil {
		return "", "", err
	}
	if !info.IsDir() {
		return "", "", ErrForbidden
	}
	walkRoot = filepath.ToSlash(clean)
	return walkRoot, walkRoot + "/", nil
}

// ValidateFolderPath verifies that relDir (or vault root if empty) is an accessible directory
// without walking its descendants.
func (s *Store) ValidateFolderPath(relDir string) error {
	_, _, err := s.resolveFolderWalkRoot(relDir)
	return err
}

// ValidateBatchTargets validates top-level batch paths (regular files or directories)
// without walking directory descendants.
func (s *Store) ValidateBatchTargets(rawPaths []string) ([]BatchTarget, error) {
	targets := make([]BatchTarget, 0, len(rawPaths))
	for _, raw := range rawPaths {
		clean, info, err := s.resolveSafeEntry(strings.TrimSpace(raw))
		if err != nil {
			return nil, err
		}
		if !info.IsDir() && !info.Mode().IsRegular() {
			return nil, ErrForbidden
		}
		targets = append(targets, BatchTarget{
			VaultRel: filepath.ToSlash(clean),
			IsDir:    info.IsDir(),
		})
	}
	return targets, nil
}

// HasPermittedBatchFile reports whether at least one permitted regular file exists
// across targets, stopping on the first match.
func (s *Store) HasPermittedBatchFile(targets []BatchTarget, permit func(relPath string) bool) bool {
	for _, t := range targets {
		if !t.IsDir {
			if permit == nil || permit(t.VaultRel) {
				return true
			}
			continue
		}
		err := s.walkRegularFiles(t.VaultRel, func(p string, _ fs.FileInfo) error {
			if permit != nil && !permit(p) {
				return nil
			}
			return errFoundPermitted
		})
		if errors.Is(err, errFoundPermitted) {
			return true
		}
	}
	return false
}

// PlanFolderZip enumerates relDir (or vault root if empty) and computes the exact ZIP size
// matching Go's archive/zip writer for zip.Store without reading file contents.
func (s *Store) PlanFolderZip(relDir string) (StoreZipPlan, error) {
	return s.PlanFolderZipFiltered(relDir, nil)
}

// PlanFolderZipFiltered enumerates permitted files under relDir (or vault root
// if empty) in a single walk and computes the exact store-only ZIP size.
func (s *Store) PlanFolderZipFiltered(relDir string, permit func(relPath string) bool) (StoreZipPlan, error) {
	walkRoot, prefixStrip, err := s.resolveFolderWalkRoot(relDir)
	if err != nil {
		return StoreZipPlan{}, err
	}
	entries := make([]StoreZipEntry, 0)
	_ = s.walkRegularFiles(walkRoot, func(p string, info fs.FileInfo) error {
		if permit != nil && !permit(p) {
			return nil
		}
		archiveName := strings.TrimPrefix(strings.TrimPrefix(p, prefixStrip), "/")
		entries = append(entries, StoreZipEntry{
			VaultRel:    p,
			ArchiveName: archiveName,
			Size:        info.Size(),
			ModTime:     info.ModTime().UTC(),
		})
		return nil
	})
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].ArchiveName < entries[j].ArchiveName
	})
	return StoreZipPlan{
		Entries:   entries,
		TotalSize: calcStoreZipSize(entries),
	}, nil
}

// PlanBatchZipPaths validates rawPaths, expands directories in a single pass,
// and computes the exact store-only ZIP byte size without re-statting files.
func (s *Store) PlanBatchZipPaths(rawPaths []string) (StoreZipPlan, error) {
	return s.PlanBatchZipFiltered(rawPaths, nil)
}

// PlanBatchZipFiltered validates rawPaths, expands directories in a single pass
// filtered through permit when non-nil, and computes the exact store-only ZIP byte size.
func (s *Store) PlanBatchZipFiltered(rawPaths []string, permit func(relPath string) bool) (StoreZipPlan, error) {
	entries := make([]StoreZipEntry, 0, len(rawPaths))
	seen := make(map[string]struct{}, len(rawPaths))
	for _, raw := range rawPaths {
		clean, info, err := s.resolveSafeEntry(strings.TrimSpace(raw))
		if err != nil {
			return StoreZipPlan{}, err
		}
		slash := filepath.ToSlash(clean)
		if info.IsDir() {
			_ = s.walkRegularFiles(slash, func(p string, fi fs.FileInfo) error {
				if permit != nil && !permit(p) {
					return nil
				}
				if _, dup := seen[p]; dup {
					return nil
				}
				seen[p] = struct{}{}
				entries = append(entries, StoreZipEntry{
					VaultRel:    p,
					ArchiveName: strings.TrimPrefix(p, "/"),
					Size:        fi.Size(),
					ModTime:     fi.ModTime().UTC(),
				})
				return nil
			})
			continue
		}
		if !info.Mode().IsRegular() {
			return StoreZipPlan{}, ErrForbidden
		}
		if permit != nil && !permit(slash) {
			continue
		}
		if _, dup := seen[slash]; dup {
			continue
		}
		seen[slash] = struct{}{}
		entries = append(entries, StoreZipEntry{
			VaultRel:    slash,
			ArchiveName: strings.TrimPrefix(slash, "/"),
			Size:        info.Size(),
			ModTime:     info.ModTime().UTC(),
		})
	}
	return StoreZipPlan{
		Entries:   entries,
		TotalSize: calcStoreZipSize(entries),
	}, nil
}

// PlanBatchZip computes the exact store-only ZIP byte size for already-validated vault paths.
func (s *Store) PlanBatchZip(validated []string) (StoreZipPlan, error) {
	entries := make([]StoreZipEntry, 0, len(validated))
	for _, rel := range validated {
		_, info, err := s.resolveSafeEntry(rel)
		if err != nil {
			return StoreZipPlan{}, err
		}
		if !info.Mode().IsRegular() {
			return StoreZipPlan{}, ErrForbidden
		}
		entries = append(entries, StoreZipEntry{
			VaultRel:    rel,
			ArchiveName: strings.TrimPrefix(rel, "/"),
			Size:        info.Size(),
			ModTime:     info.ModTime().UTC(),
		})
	}
	return StoreZipPlan{
		Entries:   entries,
		TotalSize: calcStoreZipSize(entries),
	}, nil
}

// StreamPlannedZip writes a deterministic store-only ZIP matching plan.TotalSize byte-for-byte.
func (s *Store) StreamPlannedZip(w io.Writer, plan StoreZipPlan) error {
	bw := zipWriterBufPool.Get().(*bufio.Writer)
	bw.Reset(w)
	zw := zip.NewWriter(bw)
	for _, e := range plan.Entries {
		if err := s.writePlannedZipEntry(zw, e); err != nil {
			_ = zw.Close()
			bw.Reset(io.Discard)
			zipWriterBufPool.Put(bw)
			return err
		}
	}
	zErr := zw.Close()
	fErr := bw.Flush()
	bw.Reset(io.Discard)
	zipWriterBufPool.Put(bw)
	if zErr != nil {
		return zErr
	}
	return fErr
}

// calcStoreZipSize mirrors archive/zip/writer.go framing for non-raw zip.Store entries.
func calcStoreZipSize(entries []StoreZipEntry) int64 {
	const (
		fileHeaderLen      = 30
		dataDescriptorLen  = 16
		dataDescriptor64   = 24
		directoryHeaderLen = 46
		directoryEndLen    = 22
		directory64EndLen  = 56
		directory64LocLen  = 20
		extTimeExtraLen    = 9
		uint32Max          = uint64(0xFFFFFFFF)
		uint16Max          = uint64(0xFFFF)
	)
	var offset uint64
	var cdSize uint64
	usedZip64 := false
	for _, e := range entries {
		nameLen := uint64(len(e.ArchiveName))
		extLen := uint64(0)
		if !e.ModTime.IsZero() {
			extLen = extTimeExtraLen
		}
		sz := uint64(0)
		if e.Size > 0 {
			sz = uint64(e.Size)
		}
		entryOffset := offset
		ddLen := uint64(dataDescriptorLen)
		if sz > uint32Max {
			ddLen = dataDescriptor64
		}
		offset += fileHeaderLen + nameLen + extLen + sz + ddLen

		cdExtraLen := extLen
		if sz >= uint32Max || entryOffset >= uint32Max {
			usedZip64 = true
			z64Fields := uint64(0)
			if sz >= uint32Max {
				z64Fields += 16 // uncompressed + compressed size (both equal for zip.Store)
			}
			if entryOffset >= uint32Max {
				z64Fields += 8
			}
			cdExtraLen += 4 + z64Fields
		}
		cdSize += directoryHeaderLen + nameLen + cdExtraLen
	}
	records := uint64(len(entries))
	total := offset + cdSize
	if usedZip64 || records >= uint16Max || cdSize >= uint32Max || offset >= uint32Max {
		total += directory64EndLen + directory64LocLen
	}
	total += directoryEndLen
	return int64(total)
}

// StreamFolderZip writes a store-only ZIP of relDir (or vault root if empty) directly to w.
func (s *Store) StreamFolderZip(w io.Writer, relDir string) error {
	return s.StreamFolderZipFiltered(w, relDir, nil)
}

// StreamFolderZipFiltered streams permitted regular files under relDir (or vault root
// if empty) directly into a store-only ZIP archive in a single walk.
func (s *Store) StreamFolderZipFiltered(w io.Writer, relDir string, permit func(relPath string) bool) error {
	walkRoot, prefixStrip, err := s.resolveFolderWalkRoot(relDir)
	if err != nil {
		return err
	}
	bw := zipWriterBufPool.Get().(*bufio.Writer)
	bw.Reset(w)
	zw := zip.NewWriter(bw)
	defer func() {
		bw.Reset(io.Discard)
		zipWriterBufPool.Put(bw)
	}()

	flushedFirst := false
	walkErr := s.walkRegularFiles(walkRoot, func(p string, info fs.FileInfo) error {
		if permit != nil && !permit(p) {
			return nil
		}
		archiveName := strings.TrimPrefix(strings.TrimPrefix(p, prefixStrip), "/")
		if err := s.writeStreamedZipEntry(zw, p, archiveName, info); err != nil {
			return err
		}
		if !flushedFirst {
			flushedFirst = true
			if err := flushZipFirstChunk(zw, bw, w); err != nil {
				return err
			}
		}
		return nil
	})
	if walkErr != nil {
		_ = zw.Close()
		return walkErr
	}
	zErr := zw.Close()
	fErr := bw.Flush()
	if zErr != nil {
		return zErr
	}
	return fErr
}

// StreamBatchZipFiltered streams the requested vault files and expanded directories
// directly into a store-only ZIP archive in a single pass, filtering through permit when non-nil.
func (s *Store) StreamBatchZipFiltered(w io.Writer, rawPaths []string, permit func(relPath string) bool) error {
	bw := zipWriterBufPool.Get().(*bufio.Writer)
	bw.Reset(w)
	zw := zip.NewWriter(bw)
	defer func() {
		bw.Reset(io.Discard)
		zipWriterBufPool.Put(bw)
	}()

	seen := make(map[string]struct{}, len(rawPaths))
	flushedFirst := false
	for _, raw := range rawPaths {
		clean, info, err := s.resolveSafeEntry(strings.TrimSpace(raw))
		if err != nil {
			_ = zw.Close()
			return err
		}
		slash := filepath.ToSlash(clean)
		if info.IsDir() {
			walkErr := s.walkRegularFiles(slash, func(p string, fi fs.FileInfo) error {
				if permit != nil && !permit(p) {
					return nil
				}
				if _, dup := seen[p]; dup {
					return nil
				}
				seen[p] = struct{}{}
				if err := s.writeStreamedZipEntry(zw, p, strings.TrimPrefix(p, "/"), fi); err != nil {
					return err
				}
				if !flushedFirst {
					flushedFirst = true
					if err := flushZipFirstChunk(zw, bw, w); err != nil {
						return err
					}
				}
				return nil
			})
			if walkErr != nil {
				_ = zw.Close()
				return walkErr
			}
			continue
		}
		if !info.Mode().IsRegular() {
			_ = zw.Close()
			return ErrForbidden
		}
		if permit != nil && !permit(slash) {
			continue
		}
		if _, dup := seen[slash]; dup {
			continue
		}
		seen[slash] = struct{}{}
		if err := s.writeStreamedZipEntry(zw, slash, strings.TrimPrefix(slash, "/"), info); err != nil {
			_ = zw.Close()
			return err
		}
		if !flushedFirst {
			flushedFirst = true
			if err := flushZipFirstChunk(zw, bw, w); err != nil {
				_ = zw.Close()
				return err
			}
		}
	}
	zErr := zw.Close()
	fErr := bw.Flush()
	if zErr != nil {
		return zErr
	}
	return fErr
}

// ValidateBatchPaths validates a list of vault relative paths and returns normalized paths.
func (s *Store) ValidateBatchPaths(rawPaths []string) ([]string, error) {
	return s.ValidateBatchPathsFiltered(rawPaths, nil)
}

// ValidateBatchPathsFiltered validates a list of vault relative paths, filtering
// expanded directory contents through permit when non-nil.
func (s *Store) ValidateBatchPathsFiltered(rawPaths []string, permit func(relPath string) bool) ([]string, error) {
	out := make([]string, 0, len(rawPaths))
	seen := make(map[string]struct{}, len(rawPaths))
	for _, raw := range rawPaths {
		clean, info, err := s.resolveSafeEntry(strings.TrimSpace(raw))
		if err != nil {
			return nil, err
		}
		slash := filepath.ToSlash(clean)
		if info.IsDir() {
			m, err := s.FolderManifestFiltered(slash, permit)
			if err != nil {
				return nil, err
			}
			for _, f := range m.Files {
				entry := slash + "/" + f.RelativePath
				if _, dup := seen[entry]; !dup {
					seen[entry] = struct{}{}
					out = append(out, entry)
				}
			}
			continue
		}
		if !info.Mode().IsRegular() {
			return nil, ErrForbidden
		}
		if _, dup := seen[slash]; !dup {
			seen[slash] = struct{}{}
			out = append(out, slash)
		}
	}
	return out, nil
}

func (s *Store) writeStreamedZipEntry(zw *zip.Writer, vaultRel, archiveName string, info fs.FileInfo) error {
	f, err := s.root.Open(filepath.FromSlash(vaultRel))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer f.Close()

	hdr, err := zip.FileInfoHeader(info)
	if err != nil {
		return err
	}
	hdr.Name = archiveName
	hdr.Method = zip.Store
	hdr.Modified = info.ModTime().UTC()
	ew, err := zw.CreateHeader(hdr)
	if err != nil {
		return err
	}
	_, err = copyWithPool(ew, f)
	return err
}

func (s *Store) writePlannedZipEntry(zw *zip.Writer, entry StoreZipEntry) error {
	f, info, _, err := s.OpenFile(entry.VaultRel)
	if err != nil {
		return err
	}
	defer f.Close()

	hdr, err := zip.FileInfoHeader(info)
	if err != nil {
		return err
	}
	hdr.Name = entry.ArchiveName
	hdr.Method = zip.Store
	hdr.Modified = entry.ModTime
	ew, err := zw.CreateHeader(hdr)
	if err != nil {
		return err
	}
	_, err = copyWithPool(ew, io.LimitReader(f, entry.Size))
	return err
}
