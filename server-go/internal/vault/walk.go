package vault

import (
	"cmp"
	"io/fs"
	"path"
	"path/filepath"
	"slices"
	"strings"
)

type ManifestFile struct {
	RelativePath string `json:"relativePath"`
	Size         int64  `json:"size"`
	URL          string `json:"url"`
}

type ManifestDirectory struct {
	RelativePath string `json:"relativePath"`
}

type Manifest struct {
	FolderName  string              `json:"folderName"`
	TotalBytes  int64               `json:"totalBytes"`
	Files       []ManifestFile      `json:"files"`
	Directories []ManifestDirectory `json:"directories"`
}

// List returns non-hidden files and directories sorted newest-first.
func (s *Store) List() ([]Entry, error) {
	return s.ListFiltered(nil)
}

// ListFiltered returns non-hidden files and directories sorted newest-first,
// omitting files for which permit(relPath) returns false and directories that
// contain only unpermitted files.
func (s *Store) ListFiltered(permit func(relPath string) bool) ([]Entry, error) {
	snap, err := s.getListSnapshot()
	if err != nil {
		return nil, err
	}
	return filterListSnapshot(snap, permit), nil
}

func (s *Store) dirStatsFiltered(dirName string, permit func(relPath string) bool) (int, int64, int) {
	var count int
	var total int64
	var excluded int
	_ = s.walkRegularFiles(dirName, func(p string, info fs.FileInfo) error {
		if permit != nil && !permit(p) {
			excluded++
			return nil
		}
		count++
		total += info.Size()
		return nil
	})
	return count, total, excluded
}

func markAncestorDirs(relPath string, target map[string]bool) {
	idx := strings.IndexByte(relPath, '/')
	for idx > 0 {
		target[relPath[:idx]] = true
		next := strings.IndexByte(relPath[idx+1:], '/')
		if next < 0 {
			break
		}
		idx = idx + 1 + next
	}
}

// FolderManifestFiltered enumerates non-hidden regular files and subdirectories
// under relDir (or vault root if empty) for which permit(vaultRel) returns true.
func (s *Store) FolderManifestFiltered(relDir string, permit func(relPath string) bool) (Manifest, error) {
	walkRoot := "."
	folderName := "AirBridge_Files"
	prefixStrip := ""

	if strings.TrimSpace(relDir) != "" {
		clean, info, err := s.resolveSafeEntry(relDir)
		if err != nil {
			return Manifest{}, err
		}
		if !info.IsDir() {
			return Manifest{}, ErrForbidden
		}
		walkRoot = filepath.ToSlash(clean)
		folderName = path.Base(walkRoot)
		prefixStrip = walkRoot + "/"
	}

	files := make([]ManifestFile, 0)
	allDirs := make([]string, 0)
	dirsWithAnyFile := make(map[string]bool)
	dirsWithPermittedFile := make(map[string]bool)
	var totalBytes int64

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
			if p != walkRoot {
				rel := strings.TrimPrefix(p, prefixStrip)
				if rel != "" && rel != "." {
					allDirs = append(allDirs, rel)
				}
			}
			return nil
		}
		info, err := d.Info()
		if err != nil || !info.Mode().IsRegular() {
			return nil
		}
		rel := strings.TrimPrefix(p, prefixStrip)
		if permit != nil {
			markAncestorDirs(rel, dirsWithAnyFile)
			if !permit(p) {
				return nil
			}
			markAncestorDirs(rel, dirsWithPermittedFile)
		}
		segs := strings.Split(p, "/")
		for i, seg := range segs {
			segs[i] = encodeVaultSegment(seg)
		}
		files = append(files, ManifestFile{
			RelativePath: rel,
			Size:         info.Size(),
			URL:          "/api/files/" + strings.Join(segs, "/"),
		})
		totalBytes += info.Size()
		return nil
	})

	directories := make([]ManifestDirectory, 0, len(allDirs))
	for _, dirRel := range allDirs {
		if permit != nil && dirsWithAnyFile[dirRel] && !dirsWithPermittedFile[dirRel] {
			continue
		}
		directories = append(directories, ManifestDirectory{RelativePath: dirRel})
	}

	slices.SortFunc(files, func(a, b ManifestFile) int {
		return cmp.Compare(a.RelativePath, b.RelativePath)
	})
	slices.SortFunc(directories, func(a, b ManifestDirectory) int {
		return cmp.Compare(a.RelativePath, b.RelativePath)
	})
	return Manifest{
		FolderName:  folderName,
		TotalBytes:  totalBytes,
		Files:       files,
		Directories: directories,
	}, nil
}

func (s *Store) walkRegularFiles(walkRoot string, visit func(p string, info fs.FileInfo) error) error {
	return fs.WalkDir(s.root.FS(), walkRoot, func(p string, d fs.DirEntry, err error) error {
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
		return visit(p, info)
	})
}
