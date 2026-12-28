package persist

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

const (
	SchemaVersion = 1

	settingOfficeSecurity   = "officeSecurity"
	settingRoomSettings     = "roomSettings"
	settingNetworkSettings  = "networkSettings"
	settingVaultDestination = "vaultDestination"
)

var ErrStoreClosed = errors.New("persist store is closed")

// Store provides ACID, incremental SQLite WAL persistence for AirBridge server state.
type Store struct {
	mu      sync.Mutex
	db      *sql.DB
	dbPath  string
	closed  bool
	walPerm bool
}

// Open opens (or creates) the embedded SQLite database in dataDir with WAL mode,
// 0600 file permissions, schema version tracking, and one-time legacy state.json import.
func Open(dataDir string) (*Store, error) {
	if strings.TrimSpace(dataDir) == "" {
		return nil, errors.New("data directory is required")
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, err
	}

	dbPath := DBPath(dataDir)
	if err := ensurePrivateFile(dbPath); err != nil {
		return nil, err
	}

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)

	pragmas := []string{
		"PRAGMA journal_mode = WAL;",
		"PRAGMA synchronous = NORMAL;",
		"PRAGMA busy_timeout = 5000;",
		"PRAGMA foreign_keys = ON;",
		"PRAGMA temp_store = MEMORY;",
	}
	for _, stmt := range pragmas {
		if _, err := db.Exec(stmt); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("apply pragma %q: %w", stmt, err)
		}
	}

	if err := initSchema(db); err != nil {
		_ = db.Close()
		return nil, err
	}

	s := &Store{
		db:     db,
		dbPath: dbPath,
	}

	if err := s.migrateLegacyIfNeeded(dataDir); err != nil {
		_ = db.Close()
		return nil, err
	}

	s.enforcePermissionsLocked()
	return s, nil
}

func ensurePrivateFile(filePath string) error {
	if _, err := os.Stat(filePath); err != nil {
		if !os.IsNotExist(err) {
			return err
		}
		f, createErr := os.OpenFile(filePath, os.O_CREATE|os.O_RDWR, 0o600)
		if createErr != nil {
			return createErr
		}
		if closeErr := f.Close(); closeErr != nil {
			return closeErr
		}
	}
	return os.Chmod(filePath, 0o600)
}

func (s *Store) enforcePermissionsLocked() {
	for _, suffix := range []string{"", "-wal", "-shm"} {
		p := s.dbPath + suffix
		if _, err := os.Stat(p); err == nil {
			_ = os.Chmod(p, 0o600)
			if suffix == "-wal" {
				s.walPerm = true
			}
		}
	}
}

func (s *Store) ensureWALPermissionsLocked() {
	if !s.walPerm {
		s.enforcePermissionsLocked()
	}
}

func initSchema(db *sql.DB) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	ddl := []string{
		`CREATE TABLE IF NOT EXISTS schema_meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);`,
		`CREATE TABLE IF NOT EXISTS clipboard_items (
			id TEXT PRIMARY KEY,
			seq INTEGER NOT NULL,
			kind TEXT NOT NULL,
			text TEXT NOT NULL,
			image_id TEXT NOT NULL DEFAULT '',
			image_url TEXT NOT NULL DEFAULT '',
			mime_type TEXT NOT NULL DEFAULT '',
			size INTEGER NOT NULL DEFAULT 0,
			filename TEXT NOT NULL DEFAULT '',
			sha256 TEXT NOT NULL DEFAULT '',
			from_name TEXT NOT NULL DEFAULT '',
			from_id TEXT NOT NULL DEFAULT '',
			timestamp INTEGER NOT NULL DEFAULT 0,
			is_url INTEGER NOT NULL DEFAULT 0,
			is_phone INTEGER NOT NULL DEFAULT 0,
			pinned INTEGER NOT NULL DEFAULT 0,
			pinned_at INTEGER NOT NULL DEFAULT 0
		);`,
		`CREATE INDEX IF NOT EXISTS idx_clipboard_pinned_seq ON clipboard_items(pinned DESC, seq DESC);`,
		`CREATE TABLE IF NOT EXISTS chat_messages (
			seq INTEGER PRIMARY KEY AUTOINCREMENT,
			id TEXT NOT NULL UNIQUE,
			text TEXT NOT NULL,
			from_name TEXT NOT NULL DEFAULT '',
			from_id TEXT NOT NULL DEFAULT '',
			target_id TEXT NOT NULL DEFAULT '',
			target_name TEXT NOT NULL DEFAULT '',
			timestamp INTEGER NOT NULL DEFAULT 0,
			attachments_json TEXT NOT NULL DEFAULT ''
		);`,
		`CREATE INDEX IF NOT EXISTS idx_chat_target ON chat_messages(target_id);`,
		`CREATE TABLE IF NOT EXISTS share_links (
			id TEXT PRIMARY KEY,
			token TEXT NOT NULL UNIQUE,
			share_path TEXT NOT NULL,
			mode TEXT NOT NULL,
			path TEXT NOT NULL DEFAULT '',
			items_json TEXT NOT NULL DEFAULT '[]',
			is_bundle INTEGER NOT NULL DEFAULT 0,
			drop_folder TEXT NOT NULL DEFAULT '',
			name TEXT NOT NULL DEFAULT '',
			is_directory INTEGER NOT NULL DEFAULT 0,
			size INTEGER NOT NULL DEFAULT 0,
			file_count INTEGER,
			requires_pin INTEGER NOT NULL DEFAULT 0,
			pin TEXT NOT NULL DEFAULT '',
			pin_version INTEGER NOT NULL DEFAULT 1,
			max_downloads INTEGER NOT NULL DEFAULT 0,
			download_count INTEGER NOT NULL DEFAULT 0,
			upload_count INTEGER NOT NULL DEFAULT 0,
			single_use INTEGER NOT NULL DEFAULT 0,
			auto_accept INTEGER NOT NULL DEFAULT 0,
			expires_in TEXT NOT NULL DEFAULT '',
			expires_at INTEGER NOT NULL DEFAULT 0,
			revoked INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL DEFAULT 0
		);`,
		`CREATE INDEX IF NOT EXISTS idx_share_links_created ON share_links(created_at DESC);`,
		`CREATE TABLE IF NOT EXISTS targeted_files (
			rel_path TEXT PRIMARY KEY,
			recipient_ids_json TEXT NOT NULL DEFAULT '[]',
			max_downloads INTEGER,
			download_count INTEGER NOT NULL DEFAULT 0,
			expires_at INTEGER NOT NULL DEFAULT 0
		);`,
		`CREATE TABLE IF NOT EXISTS approved_devices (
			device_id TEXT PRIMARY KEY,
			approved_at INTEGER NOT NULL DEFAULT 0
		);`,
		`CREATE TABLE IF NOT EXISTS settings (
			key TEXT PRIMARY KEY,
			value_json TEXT NOT NULL,
			updated_at INTEGER NOT NULL DEFAULT 0
		);`,
	}

	for _, stmt := range ddl {
		if _, err := tx.Exec(stmt); err != nil {
			return fmt.Errorf("init schema: %w", err)
		}
	}

	if _, err := tx.Exec(
		`INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', ?)`,
		strconv.Itoa(SchemaVersion),
	); err != nil {
		return err
	}

	if err := tx.Commit(); err != nil {
		return err
	}

	_, err = db.Exec(fmt.Sprintf("PRAGMA user_version = %d;", SchemaVersion))
	return err
}

func (s *Store) migrateLegacyIfNeeded(dataDir string) error {
	legacyPath := StatePath(dataDir)
	info, err := os.Stat(legacyPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if info.IsDir() {
		return nil
	}

	var migrated string
	err = s.db.QueryRow(`SELECT value FROM schema_meta WHERE key = 'legacy_migrated'`).Scan(&migrated)
	if err == nil && migrated == "1" {
		_ = os.Rename(legacyPath, MigratedStatePath(dataDir))
		return nil
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	snap, ok, err := loadLegacyJSON(legacyPath)
	if err != nil {
		return fmt.Errorf("load legacy state.json: %w", err)
	}
	if !ok {
		return nil
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	nowMs := time.Now().UnixMilli()

	// 1. officeSecurity
	if err := saveSettingTx(tx, settingOfficeSecurity, snap.OfficeSecurity, nowMs); err != nil {
		return err
	}

	// 2. approvedDevices
	for _, devID := range snap.ApprovedDevices {
		devID = strings.TrimSpace(devID)
		if devID == "" {
			continue
		}
		if _, err := tx.Exec(
			`INSERT OR REPLACE INTO approved_devices (device_id, approved_at) VALUES (?, ?)`,
			devID, nowMs,
		); err != nil {
			return err
		}
	}

	// 3. targetedFiles
	for relPath, meta := range snap.TargetedFiles {
		if err := upsertTargetedFileTx(tx, relPath, meta); err != nil {
			return err
		}
	}

	// 4. clipboardHistory (preserve original order: index 0 is newest -> highest seq)
	totalClips := len(snap.Clipboard)
	for i, item := range snap.Clipboard {
		if strings.TrimSpace(item.ID) == "" {
			continue
		}
		seq := int64(totalClips - i)
		if err := upsertClipboardItemTx(tx, item, seq); err != nil {
			return err
		}
	}
	if err := trimClipboardTx(tx); err != nil {
		return err
	}

	// 5. chatHistory (oldest first)
	chatItems := snap.Chat
	if len(chatItems) > state.MaxChatHistory {
		chatItems = chatItems[len(chatItems)-state.MaxChatHistory:]
	}
	for _, msg := range chatItems {
		if strings.TrimSpace(msg.ID) == "" {
			continue
		}
		if err := insertChatMessageTx(tx, msg); err != nil {
			return err
		}
	}

	// 6. shareLinks
	for _, link := range snap.ShareLinks {
		if strings.TrimSpace(link.ID) == "" || strings.TrimSpace(link.Token) == "" {
			continue
		}
		if err := upsertShareLinkTx(tx, link); err != nil {
			return err
		}
	}

	// 7. roomSettings
	if snap.RoomSettings != nil {
		if err := saveSettingTx(tx, settingRoomSettings, *snap.RoomSettings, nowMs); err != nil {
			return err
		}
	}

	// 8. networkSettings
	if snap.NetworkSettings != nil {
		if err := saveSettingTx(tx, settingNetworkSettings, *snap.NetworkSettings, nowMs); err != nil {
			return err
		}
	}

	// 9. vaultDestination
	if dest := strings.TrimSpace(snap.VaultDestination); dest != "" {
		if err := saveSettingTx(tx, settingVaultDestination, dest, nowMs); err != nil {
			return err
		}
	}

	if _, err := tx.Exec(`INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('legacy_migrated', '1')`); err != nil {
		return err
	}

	if err := tx.Commit(); err != nil {
		return err
	}

	if err := os.Rename(legacyPath, MigratedStatePath(dataDir)); err != nil {
		return fmt.Errorf("rename migrated state.json: %w", err)
	}
	return nil
}

// Close checkpoints the WAL file cleanly, closes the SQLite handle, and enforces 0600 permissions.
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	_, _ = s.db.Exec("PRAGMA wal_checkpoint(TRUNCATE);")
	err := s.db.Close()
	s.enforcePermissionsLocked()
	return err
}

// SchemaVersion returns the persisted schema version recorded in schema_meta.
func (s *Store) SchemaVersion() (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return 0, ErrStoreClosed
	}
	var raw string
	if err := s.db.QueryRow(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).Scan(&raw); err != nil {
		return 0, err
	}
	return strconv.Atoi(raw)
}

// LoadSnapshot reads all persisted state domains from SQLite.
func (s *Store) LoadSnapshot() (Snapshot, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return Snapshot{}, false, ErrStoreClosed
	}
	return loadSnapshotFromDB(s.db)
}

func loadSnapshotFromDB(db *sql.DB) (Snapshot, bool, error) {
	tx, err := db.Begin()
	if err != nil {
		return Snapshot{}, false, err
	}
	defer func() { _ = tx.Rollback() }()

	var snap Snapshot
	hasData := false

	// Settings
	rows, err := tx.Query(`SELECT key, value_json FROM settings`)
	if err != nil {
		return Snapshot{}, false, err
	}
	for rows.Next() {
		var key, valJSON string
		if err := rows.Scan(&key, &valJSON); err != nil {
			_ = rows.Close()
			return Snapshot{}, false, err
		}
		hasData = true
		switch key {
		case settingOfficeSecurity:
			var cfg security.OfficeConfig
			if err := json.Unmarshal([]byte(valJSON), &cfg); err == nil {
				snap.OfficeSecurity = cfg
			}
		case settingRoomSettings:
			rs := state.DefaultRoomSettings()
			if err := json.Unmarshal([]byte(valJSON), &rs); err == nil {
				norm := state.NormalizeRoomSettings(rs)
				snap.RoomSettings = &norm
			}
		case settingNetworkSettings:
			ns := netinfo.DefaultNetworkSettings()
			if err := json.Unmarshal([]byte(valJSON), &ns); err == nil {
				norm := netinfo.NormalizeNetworkSettings(ns)
				snap.NetworkSettings = &norm
			}
		case settingVaultDestination:
			var dest string
			if err := json.Unmarshal([]byte(valJSON), &dest); err == nil {
				snap.VaultDestination = dest
			}
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return Snapshot{}, false, err
	}
	_ = rows.Close()

	// Approved devices
	rows, err = tx.Query(`SELECT device_id FROM approved_devices ORDER BY device_id ASC`)
	if err != nil {
		return Snapshot{}, false, err
	}
	for rows.Next() {
		var devID string
		if err := rows.Scan(&devID); err != nil {
			_ = rows.Close()
			return Snapshot{}, false, err
		}
		hasData = true
		snap.ApprovedDevices = append(snap.ApprovedDevices, devID)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return Snapshot{}, false, err
	}
	_ = rows.Close()

	// Targeted files
	rows, err = tx.Query(`SELECT rel_path, recipient_ids_json, max_downloads, download_count, expires_at FROM targeted_files`)
	if err != nil {
		return Snapshot{}, false, err
	}
	for rows.Next() {
		var relPath, recJSON string
		var maxDL sql.NullInt64
		var dlCount int
		var expiresAt int64
		if err := rows.Scan(&relPath, &recJSON, &maxDL, &dlCount, &expiresAt); err != nil {
			_ = rows.Close()
			return Snapshot{}, false, err
		}
		hasData = true
		if snap.TargetedFiles == nil {
			snap.TargetedFiles = make(map[string]security.TargetedMeta)
		}
		recIDs := []string{}
		_ = json.Unmarshal([]byte(recJSON), &recIDs)
		var maxDLPtr *int
		if maxDL.Valid {
			v := int(maxDL.Int64)
			maxDLPtr = &v
		}
		snap.TargetedFiles[relPath] = security.TargetedMeta{
			RecipientIDs:  recIDs,
			MaxDownloads:  maxDLPtr,
			DownloadCount: dlCount,
			ExpiresAt:     expiresAt,
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return Snapshot{}, false, err
	}
	_ = rows.Close()

	// Clipboard items
	rows, err = tx.Query(`SELECT id, kind, text, image_id, image_url, mime_type, size, filename, sha256,
		from_name, from_id, timestamp, is_url, is_phone, pinned, pinned_at
		FROM clipboard_items ORDER BY pinned DESC, seq DESC`)
	if err != nil {
		return Snapshot{}, false, err
	}
	for rows.Next() {
		var item state.ClipboardItem
		var isURL, isPhone, pinned int
		if err := rows.Scan(
			&item.ID, &item.Kind, &item.Text, &item.ImageID, &item.ImageURL, &item.MimeType,
			&item.Size, &item.Filename, &item.SHA256, &item.From, &item.FromID,
			&item.Timestamp, &isURL, &isPhone, &pinned, &item.PinnedAt,
		); err != nil {
			_ = rows.Close()
			return Snapshot{}, false, err
		}
		item.IsURL = isURL != 0
		item.IsPhone = isPhone != 0
		item.Pinned = pinned != 0
		hasData = true
		snap.Clipboard = append(snap.Clipboard, item)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return Snapshot{}, false, err
	}
	_ = rows.Close()

	// Chat messages
	rows, err = tx.Query(`SELECT id, text, from_name, from_id, target_id, target_name, timestamp, attachments_json
		FROM chat_messages ORDER BY seq ASC`)
	if err != nil {
		return Snapshot{}, false, err
	}
	for rows.Next() {
		var msg state.ChatMessage
		var attJSON string
		if err := rows.Scan(
			&msg.ID, &msg.Text, &msg.From, &msg.FromID, &msg.TargetID, &msg.TargetName,
			&msg.Timestamp, &attJSON,
		); err != nil {
			_ = rows.Close()
			return Snapshot{}, false, err
		}
		if attJSON != "" {
			var atts []state.ChatAttachment
			if err := json.Unmarshal([]byte(attJSON), &atts); err == nil && len(atts) > 0 {
				msg.Attachments = atts
			}
		}
		hasData = true
		snap.Chat = append(snap.Chat, msg)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return Snapshot{}, false, err
	}
	_ = rows.Close()

	// Share links
	rows, err = tx.Query(`SELECT id, token, share_path, mode, path, items_json, is_bundle, drop_folder,
		name, is_directory, size, file_count, requires_pin, pin, pin_version,
		max_downloads, download_count, upload_count, single_use, auto_accept,
		expires_in, expires_at, revoked, created_at
		FROM share_links ORDER BY created_at DESC`)
	if err != nil {
		return Snapshot{}, false, err
	}
	for rows.Next() {
		var link share.PersistedLink
		var itemsJSON string
		var isBundle, isDir, reqPIN, singleUse, autoAccept, revoked int
		var fileCount sql.NullInt64
		if err := rows.Scan(
			&link.ID, &link.Token, &link.SharePath, &link.Mode, &link.Path, &itemsJSON,
			&isBundle, &link.DropFolder, &link.Name, &isDir, &link.Size, &fileCount,
			&reqPIN, &link.PIN, &link.PINVersion, &link.MaxDownloads, &link.DownloadCount,
			&link.UploadCount, &singleUse, &autoAccept, &link.ExpiresIn, &link.ExpiresAt,
			&revoked, &link.CreatedAt,
		); err != nil {
			_ = rows.Close()
			return Snapshot{}, false, err
		}
		link.IsBundle = isBundle != 0
		link.IsDirectory = isDir != 0
		link.RequiresPIN = reqPIN != 0
		link.SingleUse = singleUse != 0
		link.AutoAccept = autoAccept != 0
		link.Revoked = revoked != 0
		if fileCount.Valid {
			v := int(fileCount.Int64)
			link.FileCount = &v
		}
		if itemsJSON != "" {
			var items []share.LinkItem
			if err := json.Unmarshal([]byte(itemsJSON), &items); err == nil && len(items) > 0 {
				link.Items = items
			}
		}
		hasData = true
		snap.ShareLinks = append(snap.ShareLinks, link)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return Snapshot{}, false, err
	}
	_ = rows.Close()

	return snap, hasData, nil
}

// UpsertClipboardItem inserts a clipboard item and enforces the pinned/unpinned retention limits.
func (s *Store) UpsertClipboardItem(item state.ClipboardItem) error {
	if strings.TrimSpace(item.ID) == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var nextSeq int64
	if err := tx.QueryRow(`SELECT COALESCE(MAX(seq), 0) + 1 FROM clipboard_items`).Scan(&nextSeq); err != nil {
		return err
	}
	if err := upsertClipboardItemTx(tx, item, nextSeq); err != nil {
		return err
	}
	if err := trimClipboardTx(tx); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

// UpdateClipboardPin updates the pinned state of an existing clipboard item and enforces retention limits.
func (s *Store) UpdateClipboardPin(item state.ClipboardItem) error {
	if strings.TrimSpace(item.ID) == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.Exec(
		`UPDATE clipboard_items SET pinned = ?, pinned_at = ? WHERE id = ?`,
		boolToInt(item.Pinned), item.PinnedAt, item.ID,
	); err != nil {
		return err
	}
	if err := trimClipboardTx(tx); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

// DeleteClipboardItem deletes a single clipboard item by ID.
func (s *Store) DeleteClipboardItem(id string) error {
	if strings.TrimSpace(id) == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	if _, err := s.db.Exec(`DELETE FROM clipboard_items WHERE id = ?`, id); err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

// ClearClipboard removes unpinned clips (or all clips when includePinned is true).
func (s *Store) ClearClipboard(includePinned bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	var err error
	if includePinned {
		_, err = s.db.Exec(`DELETE FROM clipboard_items`)
	} else {
		_, err = s.db.Exec(`DELETE FROM clipboard_items WHERE pinned = 0`)
	}
	if err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

// InsertChatMessage inserts a single chat message and enforces MaxChatHistory.
func (s *Store) InsertChatMessage(msg state.ChatMessage) error {
	if strings.TrimSpace(msg.ID) == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if err := insertChatMessageTx(tx, msg); err != nil {
		return err
	}
	if _, err := tx.Exec(
		`DELETE FROM chat_messages WHERE seq NOT IN (SELECT seq FROM chat_messages ORDER BY seq DESC LIMIT ?)`,
		state.MaxChatHistory,
	); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

// ClearBroadcastChat deletes broadcast chat messages while preserving private 1:1 messages.
func (s *Store) ClearBroadcastChat() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	if _, err := s.db.Exec(`DELETE FROM chat_messages WHERE TRIM(target_id) = ''`); err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

// UpsertShareLink inserts or updates a single share link record.
func (s *Store) UpsertShareLink(link share.PersistedLink) error {
	if strings.TrimSpace(link.ID) == "" || strings.TrimSpace(link.Token) == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if err := upsertShareLinkTx(tx, link); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

// DeleteShareLink removes a share link by ID.
func (s *Store) DeleteShareLink(id string) error {
	if strings.TrimSpace(id) == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	if _, err := s.db.Exec(`DELETE FROM share_links WHERE id = ?`, id); err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

// UpsertTargetedFile inserts or updates targeted access metadata for a single relative path.
func (s *Store) UpsertTargetedFile(relPath string, meta security.TargetedMeta) error {
	key := normalizeTargetedKey(relPath)
	if key == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if err := upsertTargetedFileTx(tx, key, meta); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

// RenameTargetedFiles moves targeted metadata from oldRel to newRel (including nested entries when isDir is true).
func (s *Store) RenameTargetedFiles(oldRel, newRel string, isDir bool) error {
	oldKey := normalizeTargetedKey(oldRel)
	newKey := normalizeTargetedKey(newRel)
	if oldKey == "" || newKey == "" || oldKey == newKey {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.Exec(`UPDATE OR REPLACE targeted_files SET rel_path = ? WHERE rel_path = ?`, newKey, oldKey); err != nil {
		return err
	}

	if isDir {
		oldPrefix := oldKey + "/"
		newPrefix := newKey + "/"
		rows, err := tx.Query(
			`SELECT rel_path, recipient_ids_json, max_downloads, download_count, expires_at
			 FROM targeted_files WHERE instr(rel_path, ?) = 1`,
			oldPrefix,
		)
		if err != nil {
			return err
		}
		type rowRec struct {
			oldPath string
			newPath string
			recJSON string
			maxDL   sql.NullInt64
			dlCount int
			exp     int64
		}
		var moves []rowRec
		for rows.Next() {
			var r rowRec
			if err := rows.Scan(&r.oldPath, &r.recJSON, &r.maxDL, &r.dlCount, &r.exp); err != nil {
				_ = rows.Close()
				return err
			}
			r.newPath = newPrefix + strings.TrimPrefix(r.oldPath, oldPrefix)
			moves = append(moves, r)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return err
		}
		_ = rows.Close()

		for _, m := range moves {
			if _, err := tx.Exec(`DELETE FROM targeted_files WHERE rel_path = ?`, m.oldPath); err != nil {
				return err
			}
		}
		for _, m := range moves {
			if _, err := tx.Exec(
				`INSERT OR REPLACE INTO targeted_files (rel_path, recipient_ids_json, max_downloads, download_count, expires_at)
				 VALUES (?, ?, ?, ?, ?)`,
				m.newPath, m.recJSON, m.maxDL, m.dlCount, m.exp,
			); err != nil {
				return err
			}
		}
	}

	if err := tx.Commit(); err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

// DeleteTargetedFile removes targeted metadata for relPath and any nested entries under relPath/.
func (s *Store) DeleteTargetedFile(relPath string) error {
	key := normalizeTargetedKey(relPath)
	if key == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	if _, err := s.db.Exec(
		`DELETE FROM targeted_files WHERE rel_path = ? OR instr(rel_path, ?) = 1`,
		key, key+"/",
	); err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

// PruneExpiredTargeted converts expired targeted rows into empty deny markers.
func (s *Store) PruneExpiredTargeted(nowMs int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	if _, err := s.db.Exec(
		`UPDATE targeted_files
		 SET recipient_ids_json = '[]', max_downloads = NULL, download_count = 0
		 WHERE expires_at > 0 AND expires_at <= ?
		   AND NOT (recipient_ids_json = '[]' AND max_downloads IS NULL AND download_count = 0)`,
		nowMs,
	); err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

// ApproveDevice records a single approved device ID.
func (s *Store) ApproveDevice(deviceID string) error {
	deviceID = strings.TrimSpace(deviceID)
	if deviceID == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	if _, err := s.db.Exec(
		`INSERT OR REPLACE INTO approved_devices (device_id, approved_at) VALUES (?, ?)`,
		deviceID, time.Now().UnixMilli(),
	); err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

// RevokeDevice removes a single approved device ID.
func (s *Store) RevokeDevice(deviceID string) error {
	deviceID = strings.TrimSpace(deviceID)
	if deviceID == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	if _, err := s.db.Exec(`DELETE FROM approved_devices WHERE device_id = ?`, deviceID); err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

// SaveOfficeSecurity persists the officeSecurity configuration row.
func (s *Store) SaveOfficeSecurity(cfg security.OfficeConfig) error {
	return s.saveSetting(settingOfficeSecurity, cfg)
}

// SaveRoomSettings persists the roomSettings configuration row.
func (s *Store) SaveRoomSettings(rs state.RoomSettings) error {
	return s.saveSetting(settingRoomSettings, rs)
}

// SaveNetworkSettings persists the networkSettings configuration row.
func (s *Store) SaveNetworkSettings(ns netinfo.NetworkSettings) error {
	return s.saveSetting(settingNetworkSettings, ns)
}

// SaveVaultDestination persists the vaultDestination configuration row.
func (s *Store) SaveVaultDestination(dir string) error {
	return s.saveSetting(settingVaultDestination, strings.TrimSpace(dir))
}

func (s *Store) saveSetting(key string, val any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStoreClosed
	}
	raw, err := json.Marshal(val)
	if err != nil {
		return err
	}
	if _, err := s.db.Exec(
		`INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)`,
		key, string(raw), time.Now().UnixMilli(),
	); err != nil {
		return err
	}
	s.ensureWALPermissionsLocked()
	return nil
}

func saveSettingTx(tx *sql.Tx, key string, val any, nowMs int64) error {
	raw, err := json.Marshal(val)
	if err != nil {
		return err
	}
	_, err = tx.Exec(
		`INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)`,
		key, string(raw), nowMs,
	)
	return err
}

func upsertClipboardItemTx(tx *sql.Tx, item state.ClipboardItem, seq int64) error {
	_, err := tx.Exec(
		`INSERT OR REPLACE INTO clipboard_items (
			id, seq, kind, text, image_id, image_url, mime_type, size, filename, sha256,
			from_name, from_id, timestamp, is_url, is_phone, pinned, pinned_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		item.ID, seq, item.Kind, item.Text, item.ImageID, item.ImageURL, item.MimeType,
		item.Size, item.Filename, item.SHA256, item.From, item.FromID, item.Timestamp,
		boolToInt(item.IsURL), boolToInt(item.IsPhone), boolToInt(item.Pinned), item.PinnedAt,
	)
	return err
}

func trimClipboardTx(tx *sql.Tx) error {
	if _, err := tx.Exec(
		`DELETE FROM clipboard_items
		 WHERE pinned = 0 AND id NOT IN (
		     SELECT id FROM clipboard_items WHERE pinned = 0 ORDER BY seq DESC LIMIT ?
		 )`,
		state.MaxUnpinnedClips,
	); err != nil {
		return err
	}
	_, err := tx.Exec(
		`DELETE FROM clipboard_items
		 WHERE pinned = 1 AND id NOT IN (
		     SELECT id FROM clipboard_items WHERE pinned = 1 ORDER BY seq DESC LIMIT ?
		 )`,
		state.MaxPinnedClips,
	)
	return err
}

func insertChatMessageTx(tx *sql.Tx, msg state.ChatMessage) error {
	attJSON := ""
	if len(msg.Attachments) > 0 {
		raw, err := json.Marshal(msg.Attachments)
		if err != nil {
			return err
		}
		attJSON = string(raw)
	}
	_, err := tx.Exec(
		`INSERT OR REPLACE INTO chat_messages (
			id, text, from_name, from_id, target_id, target_name, timestamp, attachments_json
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		msg.ID, msg.Text, msg.From, msg.FromID, msg.TargetID, msg.TargetName, msg.Timestamp, attJSON,
	)
	return err
}

func upsertShareLinkTx(tx *sql.Tx, link share.PersistedLink) error {
	items := link.Items
	if items == nil {
		items = []share.LinkItem{}
	}
	itemsRaw, err := json.Marshal(items)
	if err != nil {
		return err
	}
	var fileCount any
	if link.FileCount != nil {
		fileCount = *link.FileCount
	}
	_, err = tx.Exec(
		`INSERT OR REPLACE INTO share_links (
			id, token, share_path, mode, path, items_json, is_bundle, drop_folder,
			name, is_directory, size, file_count, requires_pin, pin, pin_version,
			max_downloads, download_count, upload_count, single_use, auto_accept,
			expires_in, expires_at, revoked, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		link.ID, link.Token, link.SharePath, link.Mode, link.Path, string(itemsRaw),
		boolToInt(link.IsBundle), link.DropFolder, link.Name, boolToInt(link.IsDirectory),
		link.Size, fileCount, boolToInt(link.RequiresPIN), link.PIN, link.PINVersion,
		link.MaxDownloads, link.DownloadCount, link.UploadCount, boolToInt(link.SingleUse),
		boolToInt(link.AutoAccept), link.ExpiresIn, link.ExpiresAt, boolToInt(link.Revoked),
		link.CreatedAt,
	)
	return err
}

func upsertTargetedFileTx(tx *sql.Tx, relPath string, meta security.TargetedMeta) error {
	key := normalizeTargetedKey(relPath)
	if key == "" {
		return nil
	}
	recIDs := meta.RecipientIDs
	if recIDs == nil {
		recIDs = []string{}
	}
	recRaw, err := json.Marshal(recIDs)
	if err != nil {
		return err
	}
	var maxDL any
	if meta.MaxDownloads != nil {
		maxDL = *meta.MaxDownloads
	}
	_, err = tx.Exec(
		`INSERT OR REPLACE INTO targeted_files (
			rel_path, recipient_ids_json, max_downloads, download_count, expires_at
		) VALUES (?, ?, ?, ?, ?)`,
		key, string(recRaw), maxDL, meta.DownloadCount, meta.ExpiresAt,
	)
	return err
}

func normalizeTargetedKey(relPath string) string {
	s := strings.TrimSpace(relPath)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, "\\", "/")
	cleaned := path.Clean("/" + s)
	cleaned = strings.TrimPrefix(cleaned, "/")
	if cleaned == "" || cleaned == "." {
		return ""
	}
	return cleaned
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
