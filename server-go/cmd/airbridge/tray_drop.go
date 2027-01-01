package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/directpipe"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/tray"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

const (
	maxTrayDropInputPaths = 500
	maxTrayDropStageFiles = 20000
)

type trayDropDeps struct {
	ctx                context.Context
	store              *vault.Store
	directPipe         *directpipe.Manager
	signDirectPipeTok  func(pipeID, targetID string) string
	devices            func() []state.DeviceInfo
	hasActiveDevice    func(deviceID string) bool
	sendToDevice       func(targetID string, msg any) bool
	broadcast          func(msg any)
	hostName           string
	collisionPolicy    func() string
	roomAllowClipboard func() bool
	shareClipboardText func(text string)
	addDirectChatMsg   func(msg state.ChatMessage)
	setFeedback        func(msg string)
	refresh            func()
}

type trayStagedFile struct {
	sourcePath   string
	relativePath string
	fileName     string
	size         int64
}

type trayUploadedItem struct {
	Name         string `json:"name"`
	RelativePath string `json:"relativePath"`
	Size         int64  `json:"size"`
}

func hasRawTraversalSegment(inputPath string) bool {
	if inputPath == "" || strings.ContainsRune(inputPath, '\x00') {
		return true
	}
	normalized := strings.ReplaceAll(inputPath, "\\", "/")
	for _, seg := range strings.Split(normalized, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func isSameOrSubpath(parentReal, childReal string) bool {
	if parentReal == "" || childReal == "" {
		return false
	}
	cleanParent := filepath.Clean(parentReal)
	cleanChild := filepath.Clean(childReal)
	if cleanParent == cleanChild {
		return true
	}
	prefix := cleanParent
	if !strings.HasSuffix(prefix, string(filepath.Separator)) {
		prefix += string(filepath.Separator)
	}
	return strings.HasPrefix(cleanChild, prefix)
}

func walkTrayDropDir(dirPath, prefixPosix, realVaultDir string, fileCount *int) ([]trayStagedFile, error) {
	entries, err := os.ReadDir(dirPath)
	if err != nil {
		return nil, err
	}
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].Name() < entries[j].Name()
	})

	items := make([]trayStagedFile, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		if entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		fullPath := filepath.Join(dirPath, name)
		relPosix := prefixPosix + "/" + name
		info, lstatErr := os.Lstat(fullPath)
		if lstatErr != nil {
			return nil, lstatErr
		}
		if info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		if info.IsDir() {
			if realVaultDir != "" {
				if realEntry, evalErr := filepath.EvalSymlinks(fullPath); evalErr == nil {
					if isSameOrSubpath(realEntry, realVaultDir) || isSameOrSubpath(realVaultDir, realEntry) {
						return nil, errors.New("source path overlaps the AirBridge vault directory")
					}
				}
			}
			subItems, subErr := walkTrayDropDir(fullPath, relPosix, realVaultDir, fileCount)
			if subErr != nil {
				return nil, subErr
			}
			items = append(items, subItems...)
			continue
		}
		if !info.Mode().IsRegular() {
			continue
		}
		*fileCount++
		if *fileCount > maxTrayDropStageFiles {
			return nil, fmt.Errorf("staging limit exceeded (maximum %d files)", maxTrayDropStageFiles)
		}
		items = append(items, trayStagedFile{
			sourcePath:   fullPath,
			relativePath: relPosix,
			fileName:     name,
			size:         info.Size(),
		})
	}
	return items, nil
}

func collectTrayDropFiles(rawPaths []string, vaultDir string) ([]trayStagedFile, error) {
	if len(rawPaths) == 0 {
		return nil, errors.New("no files provided")
	}
	if len(rawPaths) > maxTrayDropInputPaths {
		return nil, fmt.Errorf("too many paths (maximum %d)", maxTrayDropInputPaths)
	}

	realVaultDir := ""
	if strings.TrimSpace(vaultDir) != "" {
		absVault, err := filepath.Abs(vaultDir)
		if err == nil {
			if resolved, evalErr := filepath.EvalSymlinks(absVault); evalErr == nil {
				realVaultDir = resolved
			} else {
				realVaultDir = absVault
			}
		}
	}

	collected := make([]trayStagedFile, 0, len(rawPaths))
	fileCount := 0
	for _, rawInput := range rawPaths {
		trimmed := strings.TrimSpace(rawInput)
		if trimmed == "" {
			return nil, errors.New("empty path is not allowed")
		}
		if hasRawTraversalSegment(trimmed) {
			return nil, errors.New("path traversal is not allowed")
		}
		if !filepath.IsAbs(trimmed) {
			return nil, errors.New("only absolute host paths are allowed")
		}
		resolved := filepath.Clean(trimmed)
		baseName := filepath.Base(resolved)
		if baseName == "" || baseName == "." || baseName == ".." || baseName == string(filepath.Separator) {
			return nil, errors.New("invalid source path")
		}
		if strings.HasPrefix(baseName, ".") {
			return nil, errors.New("hidden dot-prefixed paths are not allowed")
		}

		info, err := os.Lstat(resolved)
		if err != nil {
			return nil, err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		if realVaultDir != "" {
			if realSrc, evalErr := filepath.EvalSymlinks(resolved); evalErr == nil {
				if isSameOrSubpath(realSrc, realVaultDir) || isSameOrSubpath(realVaultDir, realSrc) {
					return nil, errors.New("source path overlaps the AirBridge vault directory")
				}
			}
		}

		if info.IsDir() {
			subItems, walkErr := walkTrayDropDir(resolved, baseName, realVaultDir, &fileCount)
			if walkErr != nil {
				return nil, walkErr
			}
			collected = append(collected, subItems...)
			continue
		}
		if !info.Mode().IsRegular() {
			continue
		}
		fileCount++
		if fileCount > maxTrayDropStageFiles {
			return nil, fmt.Errorf("staging limit exceeded (maximum %d files)", maxTrayDropStageFiles)
		}
		collected = append(collected, trayStagedFile{
			sourcePath:   resolved,
			relativePath: baseName,
			fileName:     baseName,
			size:         info.Size(),
		})
	}
	return collected, nil
}

func randomHexID(prefix string, byteLen int) string {
	b := make([]byte, byteLen)
	_, _ = rand.Read(b)
	return prefix + hex.EncodeToString(b)
}

func lookupOnlinePeer(targetID string, deps trayDropDeps) (*state.DeviceInfo, bool) {
	id := strings.TrimSpace(targetID)
	if id == "" {
		return nil, false
	}
	if deps.devices != nil {
		for _, d := range deps.devices() {
			if d.ID == id {
				cp := d
				if deps.hasActiveDevice != nil && !deps.hasActiveDevice(id) {
					return &cp, false
				}
				return &cp, true
			}
		}
	}
	if deps.hasActiveDevice != nil && deps.hasActiveDevice(id) {
		return &state.DeviceInfo{ID: id, Name: id}, true
	}
	return nil, false
}

func handleTrayDrop(evt tray.DropEvent, deps trayDropDeps) {
	setFeedback := func(msg string) {
		if deps.setFeedback != nil {
			deps.setFeedback(msg)
		}
	}
	refresh := func() {
		if deps.refresh != nil {
			deps.refresh()
		}
	}

	targetID := strings.TrimSpace(evt.TargetDeviceID)
	hostName := strings.TrimSpace(deps.hostName)
	if hostName == "" {
		hostName = "Host"
	}

	if len(evt.Paths) > 0 {
		vaultDir := ""
		if deps.store != nil {
			vaultDir = deps.store.Dir()
		}
		files, err := collectTrayDropFiles(evt.Paths, vaultDir)
		if err != nil {
			log.Printf("warning: tray drop validation failed: %v", err)
			setFeedback("Drop rejected: " + err.Error())
			refresh()
			return
		}
		if len(files) == 0 {
			setFeedback("No shareable files found")
			refresh()
			return
		}

		if targetID != "" {
			handleTrayTargetedFileDrop(targetID, hostName, files, deps, setFeedback, refresh)
			return
		}
		handleTrayRoomFileDrop(files, deps, setFeedback, refresh)
		return
	}

	// Handle URLs or plain text drop.
	isURLDrop := false
	textPayload := ""
	if len(evt.URLs) > 0 {
		cleanURLs := make([]string, 0, len(evt.URLs))
		for _, u := range evt.URLs {
			if trimmed := strings.TrimSpace(u); trimmed != "" {
				cleanURLs = append(cleanURLs, trimmed)
			}
		}
		if len(cleanURLs) > 0 {
			isURLDrop = true
			textPayload = strings.Join(cleanURLs, "\n")
		}
	}
	if textPayload == "" {
		textPayload = strings.TrimSpace(evt.Text)
	}
	if textPayload == "" {
		return
	}
	if len(textPayload) > state.MaxClipboardBytes {
		setFeedback("Dropped text is too large")
		refresh()
		return
	}

	if targetID != "" {
		peer, online := lookupOnlinePeer(targetID, deps)
		if !online || peer == nil || deps.sendToDevice == nil {
			if peer != nil && strings.TrimSpace(peer.Name) != "" {
				setFeedback(fmt.Sprintf("%s is offline", strings.TrimSpace(peer.Name)))
			} else {
				setFeedback("Peer is offline")
			}
			refresh()
			return
		}
		peerName := strings.TrimSpace(peer.Name)
		if peerName == "" {
			peerName = peer.ID
		}
		chatMsg := state.ChatMessage{
			ID:         randomHexID("msg_", 8),
			Text:       textPayload,
			From:       hostName,
			FromID:     "host",
			TargetID:   peer.ID,
			TargetName: peerName,
			Timestamp:  time.Now().UnixMilli(),
		}
		if deps.addDirectChatMsg != nil {
			deps.addDirectChatMsg(chatMsg)
		}
		sent := deps.sendToDevice(peer.ID, map[string]any{
			"type":    "chat_message",
			"payload": chatMsg,
		})
		if !sent {
			setFeedback(fmt.Sprintf("%s is offline", peerName))
			refresh()
			return
		}
		if isURLDrop {
			setFeedback(fmt.Sprintf("Sent link to %s", peerName))
		} else {
			setFeedback(fmt.Sprintf("Sent text to %s", peerName))
		}
		return
	}

	if deps.roomAllowClipboard != nil && !deps.roomAllowClipboard() {
		setFeedback("Room clipboard sync is disabled")
		refresh()
		return
	}
	if deps.shareClipboardText == nil {
		setFeedback("Room clipboard unavailable")
		refresh()
		return
	}
	deps.shareClipboardText(textPayload)
	if isURLDrop {
		setFeedback("Shared link to Room clipboard")
	} else {
		setFeedback("Shared text to Room clipboard")
	}
}

func handleTrayRoomFileDrop(files []trayStagedFile, deps trayDropDeps, setFeedback func(string), refresh func()) {
	if deps.store == nil {
		setFeedback("File vault unavailable")
		refresh()
		return
	}
	policy := "auto_suffix"
	if deps.collisionPolicy != nil {
		if p := strings.TrimSpace(deps.collisionPolicy()); p != "" {
			policy = p
		}
	}

	uploaded := make([]trayUploadedItem, 0, len(files))
	for _, f := range files {
		src, err := os.Open(f.sourcePath)
		if err != nil {
			log.Printf("warning: failed to open dropped file %q: %v", f.sourcePath, err)
			setFeedback("Failed to read dropped file")
			refresh()
			return
		}
		savedRel, written, skipped, saveErr := deps.store.SaveStreamRel(f.relativePath, policy, src)
		_ = src.Close()
		if saveErr != nil {
			log.Printf("warning: failed to stage dropped file %q: %v", f.relativePath, saveErr)
			setFeedback("Failed to stage dropped files")
			refresh()
			return
		}
		if skipped {
			continue
		}
		uploaded = append(uploaded, trayUploadedItem{
			Name:         path.Base(savedRel),
			RelativePath: savedRel,
			Size:         written,
		})
	}

	if len(uploaded) == 0 {
		setFeedback("Files already exist in Room")
		refresh()
		return
	}
	if deps.broadcast != nil {
		deps.broadcast(map[string]any{
			"type":  "files_uploaded",
			"files": uploaded,
		})
	}
	if len(uploaded) == 1 {
		setFeedback(fmt.Sprintf("Shared %s with Room", uploaded[0].Name))
	} else {
		setFeedback(fmt.Sprintf("Shared %d files with Room", len(uploaded)))
	}
}

func handleTrayTargetedFileDrop(
	targetID string,
	hostName string,
	files []trayStagedFile,
	deps trayDropDeps,
	setFeedback func(string),
	refresh func(),
) {
	peer, online := lookupOnlinePeer(targetID, deps)
	if !online || peer == nil || deps.directPipe == nil || deps.sendToDevice == nil || deps.signDirectPipeTok == nil {
		if peer != nil && strings.TrimSpace(peer.Name) != "" {
			setFeedback(fmt.Sprintf("%s is offline", strings.TrimSpace(peer.Name)))
		} else {
			setFeedback("Peer is offline")
		}
		refresh()
		return
	}

	peerName := strings.TrimSpace(peer.Name)
	if peerName == "" {
		peerName = peer.ID
	}

	batchID := ""
	if len(files) > 1 {
		batchID = randomHexID("batch_", 8)
	}

	baseCtx := deps.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}

	sendOneFile := func(idx int, f trayStagedFile) (directpipe.Offer, error) {
		ct := mime.TypeByExtension(filepath.Ext(f.fileName))
		if ct == "" {
			ct = "application/octet-stream"
		}
		var batch []directpipe.BatchMeta
		if batchID != "" || f.relativePath != f.fileName {
			meta := directpipe.BatchMeta{
				FileID:       randomHexID("file_", 6),
				RelativePath: f.relativePath,
			}
			if batchID != "" {
				meta.ID = batchID
				meta.Index = idx + 1
				meta.Total = len(files)
			}
			batch = []directpipe.BatchMeta{meta}
		}
		offer, err := deps.directPipe.Create("host", hostName, peer.ID, f.fileName, ct, f.size, batch...)
		if err != nil {
			return directpipe.Offer{}, err
		}
		dlTok := deps.signDirectPipeTok(offer.PipeID, peer.ID)
		sent := deps.sendToDevice(peer.ID, map[string]any{
			"type":          "direct_pipe_offer",
			"offer":         offer,
			"downloadToken": dlTok,
		})
		if !sent {
			_, _ = deps.directPipe.Cancel(offer.PipeID, "host", "canceled")
			return directpipe.Offer{}, errors.New("peer offline")
		}
		return offer, nil
	}

	streamFileToPipe := func(offer directpipe.Offer, f trayStagedFile) error {
		src, err := os.Open(f.sourcePath)
		if err != nil {
			_, _ = deps.directPipe.Cancel(offer.PipeID, "host", "canceled")
			return err
		}
		defer func() { _ = src.Close() }()
		_, err = deps.directPipe.StreamUpload(baseCtx, offer.PipeID, "host", io.Reader(src))
		if err != nil {
			return err
		}
		if pipe, ok := deps.directPipe.Get(offer.PipeID); ok && pipe != nil {
			_, _ = pipe.WaitDownload(baseCtx, directpipe.DownloadFinishWait)
		}
		return nil
	}

	// Create and dispatch the first offer synchronously so offline/busy errors
	// immediately surface in tray feedback.
	firstOffer, err := sendOneFile(0, files[0])
	if err != nil {
		if strings.Contains(err.Error(), "offline") {
			setFeedback(fmt.Sprintf("%s is offline", peerName))
		} else {
			setFeedback(fmt.Sprintf("Failed to send to %s", peerName))
		}
		refresh()
		return
	}

	if len(files) == 1 {
		setFeedback(fmt.Sprintf("Sent %s offer to %s", files[0].fileName, peerName))
	} else {
		setFeedback(fmt.Sprintf("Sent %d file offers to %s", len(files), peerName))
	}

	go func() {
		if err := streamFileToPipe(firstOffer, files[0]); err != nil {
			return
		}
		for i := 1; i < len(files); i++ {
			if baseCtx.Err() != nil {
				return
			}
			offer, offerErr := sendOneFile(i, files[i])
			if offerErr != nil {
				return
			}
			if streamErr := streamFileToPipe(offer, files[i]); streamErr != nil {
				return
			}
		}
	}()
}
