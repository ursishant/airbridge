package persist

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

type Snapshot struct {
	OfficeSecurity   security.OfficeConfig            `json:"officeSecurity"`
	ApprovedDevices  []string                         `json:"approvedDevices"`
	TargetedFiles    map[string]security.TargetedMeta `json:"targetedFiles"`
	Clipboard        []state.ClipboardItem            `json:"clipboardHistory"`
	Chat             []state.ChatMessage              `json:"chatHistory"`
	ShareLinks       []share.PersistedLink            `json:"shareLinks,omitempty"`
	RoomSettings     *state.RoomSettings              `json:"roomSettings,omitempty"`
	NetworkSettings  *netinfo.NetworkSettings         `json:"networkSettings,omitempty"`
	VaultDestination string                           `json:"vaultDestination,omitempty"`
}

// StatePath returns the legacy JSON snapshot file path.
func StatePath(dataDir string) string {
	return filepath.Join(dataDir, "state.json")
}

// MigratedStatePath returns the renamed path for a legacy state.json after import.
func MigratedStatePath(dataDir string) string {
	return filepath.Join(dataDir, "state.json.migrated")
}

// DBPath returns the embedded SQLite database path.
func DBPath(dataDir string) string {
	return filepath.Join(dataDir, "state.db")
}

// Load reads persisted state from state.db if present, otherwise falls back to legacy state.json.
func Load(dataDir string) (Snapshot, bool, error) {
	dbPath := DBPath(dataDir)
	if info, err := os.Stat(dbPath); err == nil && !info.IsDir() {
		db, err := sql.Open("sqlite", dbPath)
		if err != nil {
			return Snapshot{}, false, err
		}
		defer db.Close()
		db.SetMaxOpenConns(1)
		if _, err := db.Exec("PRAGMA busy_timeout = 5000;"); err != nil {
			return Snapshot{}, false, err
		}
		if _, err := db.Exec("PRAGMA query_only = ON;"); err != nil {
			return Snapshot{}, false, err
		}
		return loadSnapshotFromDB(db)
	}
	return loadLegacyJSON(StatePath(dataDir))
}

func loadLegacyJSON(p string) (Snapshot, bool, error) {
	raw, err := os.ReadFile(p)
	if err != nil {
		if os.IsNotExist(err) {
			return Snapshot{}, false, nil
		}
		return Snapshot{}, false, err
	}
	var rawMap map[string]json.RawMessage
	if err := json.Unmarshal(raw, &rawMap); err != nil {
		return Snapshot{}, false, err
	}
	var snap Snapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return Snapshot{}, false, err
	}
	// Preserve default values for omitted fields in partial Node.js or legacy Go state.json files.
	if rsRaw, ok := rawMap["roomSettings"]; ok && string(rsRaw) != "null" {
		rs := state.DefaultRoomSettings()
		if err := json.Unmarshal(rsRaw, &rs); err == nil {
			norm := state.NormalizeRoomSettings(rs)
			snap.RoomSettings = &norm
		}
	}
	if nsRaw, ok := rawMap["networkSettings"]; ok && string(nsRaw) != "null" {
		ns := netinfo.DefaultNetworkSettings()
		if err := json.Unmarshal(nsRaw, &ns); err == nil {
			norm := netinfo.NormalizeNetworkSettings(ns)
			snap.NetworkSettings = &norm
		}
	}
	return snap, true, nil
}
