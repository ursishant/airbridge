package persist

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"

	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

type Snapshot struct {
	OfficeSecurity  security.OfficeConfig            `json:"officeSecurity"`
	ApprovedDevices []string                         `json:"approvedDevices"`
	TargetedFiles   map[string]security.TargetedMeta `json:"targetedFiles"`
	Clipboard       []state.ClipboardItem            `json:"clipboardHistory"`
	Chat            []state.ChatMessage              `json:"chatHistory"`
	ShareLinks      []share.PersistedLink            `json:"shareLinks,omitempty"`
}

func BuildSnapshot(sec *security.Manager, st *state.Store, sh *share.Store) Snapshot {
	var snap Snapshot
	if sec != nil {
		snap.OfficeSecurity = sec.OfficeStatus()
		snap.ApprovedDevices = sec.ApprovedList()
		snap.TargetedFiles = sec.TargetedSnapshot()
	}
	if st != nil {
		snap.Clipboard = st.ClipboardHistory()
		snap.Chat = st.AllChatHistory()
	}
	if sh != nil {
		snap.ShareLinks = sh.Snapshot()
	}
	return snap
}

// Saver builds and persists state snapshots behind a single mutex.
type Saver struct {
	mu      sync.Mutex
	dataDir string
	sec     *security.Manager
	state   *state.Store
	shares  *share.Store
}

func NewSaver(dataDir string, sec *security.Manager, st *state.Store, sh *share.Store) *Saver {
	return &Saver{
		dataDir: dataDir,
		sec:     sec,
		state:   st,
		shares:  sh,
	}
}

func (s *Saver) SaveSync() error {
	if s == nil || s.dataDir == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return Save(s.dataDir, BuildSnapshot(s.sec, s.state, s.shares))
}

func (s *Saver) SaveAsync() {
	if s == nil || s.dataDir == "" {
		return
	}
	go func() {
		_ = s.SaveSync()
	}()
}

func StatePath(dataDir string) string {
	return filepath.Join(dataDir, "state.json")
}

func Load(dataDir string) (Snapshot, bool, error) {
	p := StatePath(dataDir)
	raw, err := os.ReadFile(p)
	if err != nil {
		if os.IsNotExist(err) {
			return Snapshot{}, false, nil
		}
		return Snapshot{}, false, err
	}
	var snap Snapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return Snapshot{}, false, err
	}
	return snap, true, nil
}

// Save writes state.json atomically via temp file + chmod 0600 + rename.
func Save(dataDir string, snap Snapshot) error {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(snap, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dataDir, "state-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	_ = os.Chmod(tmpPath, 0o600)
	if err := os.Rename(tmpPath, StatePath(dataDir)); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}
