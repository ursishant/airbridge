package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func (s *Server) registerPhase4Routes() {
	s.mux.HandleFunc("POST /api/office/configure", s.handleOfficeConfigure)
	s.mux.HandleFunc("POST /api/office/room-settings", s.handleOfficeRoomSettings)
	s.mux.HandleFunc("POST /api/office/verify-pin", s.handleOfficeVerifyPIN)
	s.mux.HandleFunc("GET /api/office/approval-status", s.handleOfficeApprovalStatus)
	s.mux.HandleFunc("POST /api/office/approve-device", s.handleOfficeApproveDevice)
	s.mux.HandleFunc("POST /api/office/kick-device", s.handleOfficeKickDevice)
	s.mux.HandleFunc("POST /api/office/pairing-code", s.handleOfficePairingCode)
	s.mux.HandleFunc("POST /api/office/redeem-code", s.handleOfficeRedeemCode)
	s.mux.HandleFunc("POST /api/office/join-ticket", s.handleOfficeJoinTicket)
	s.mux.HandleFunc("POST /api/office/redeem-ticket", s.handleOfficeRedeemTicket)
	s.mux.HandleFunc("GET /api/office/pairing-events", s.handleOfficePairingEvents)
	s.mux.HandleFunc("GET /api/office/security-audit", s.handleOfficeAudit)

	s.mux.HandleFunc("POST /api/share-links", s.handleShareCreate)
	s.mux.HandleFunc("GET /api/share-links", s.handleShareList)
	s.mux.HandleFunc("GET /api/share-links/{id}", s.handleShareGet)
	s.mux.HandleFunc("PATCH /api/share-links/{id}", s.handleSharePatch)
	s.mux.HandleFunc("DELETE /api/share-links/{id}", s.handleShareDelete)

	s.mux.HandleFunc("GET /api/share/{token}/meta", s.handleShareMeta)
	s.mux.HandleFunc("POST /api/share/{token}/verify", s.handleShareVerify)
	s.mux.HandleFunc("GET /api/share/{token}/encrypted-header", s.handleShareEncryptedHeader)
	s.mux.HandleFunc("GET /api/share/{token}/download", s.handleShareDownload)
	s.mux.HandleFunc("HEAD /api/share/{token}/download", s.handleShareDownload)
}

func (s *Server) requiresAuthPath(p string) bool {
	if !strings.HasPrefix(p, "/api/") {
		return false
	}
	if p == "/api/health" || p == "/api/info" || p == "/api/update/status" || p == "/api/office/tls-cert" {
		return false
	}
	if strings.HasPrefix(p, "/api/office/verify-pin") ||
		strings.HasPrefix(p, "/api/office/redeem-code") ||
		strings.HasPrefix(p, "/api/office/redeem-ticket") ||
		strings.HasPrefix(p, "/api/office/pairing-events") ||
		strings.HasPrefix(p, "/api/office/approval-status") ||
		strings.HasPrefix(p, "/api/share/") {
		return false
	}
	return true
}

func (s *Server) savePersistentState() {
	if s.cfg.DataDir == "" {
		return
	}
	rs := s.state.RoomSettings()
	_ = persist.Save(s.cfg.DataDir, persist.Snapshot{
		OfficeSecurity:  s.sec.OfficeStatus(),
		RoomSettings:    &rs,
		ApprovedDevices: s.sec.ApprovedList(),
		TargetedFiles:   s.sec.TargetedSnapshot(),
		Clipboard:       s.state.ClipboardHistory(),
		Chat:            s.state.AllChatHistory(),
	})
}

func (s *Server) isSecureCookie(r *http.Request) bool {
	return r.TLS != nil
}

func (s *Server) handleOfficeConfigure(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can configure office security"})
		return
	}
	var body struct {
		Enabled         bool   `json:"enabled"`
		RequireApproval bool   `json:"requireApproval"`
		PIN             string `json:"pin"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	cfg := s.sec.ConfigureOffice(body.Enabled, body.RequireApproval, body.PIN)
	peerCfg := s.sec.OfficeStatusPublic()
	s.sec.LogAudit("office_configured", clientIP(r), "Office security updated")
	s.savePersistentState()
	s.hub.BroadcastOfficeSecurity(cfg, peerCfg)
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "officeSecurity": cfg})
}

func (s *Server) handleOfficeVerifyPIN(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !isLoopbackRequest(r) && !s.sec.AllowRate("verify_pin", ip, 10, time.Minute) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many PIN attempts. Try again shortly."})
		return
	}
	var body struct {
		PIN  string `json:"pin"`
		Name string `json:"name"`
		OS   string `json:"os"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	if !s.sec.VerifyPIN(body.PIN) {
		s.sec.LogAudit("pin_failed", ip, "Incorrect room PIN")
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Invalid PIN"})
		return
	}

	devID := s.resolveClientDeviceID(r)
	if devID == "" {
		devID = state.GenerateID("dev")
	}
	if s.verifiedCookieDeviceID(r) == "" {
		s.sec.SetCookie(w, security.DeviceCookieName, s.sec.SignDeviceToken(devID), s.isSecureCookie(r))
	}
	off := s.sec.OfficeStatus()
	sid := security.NewSessionID()
	token := s.sec.SignSessionToken(devID, sid, off.SessionVersion)
	s.sec.SetCookie(w, security.SessionCookieName, token, s.isSecureCookie(r))

	if off.Enabled && off.RequireApproval && !isLoopbackRequest(r) {
		name := strings.TrimSpace(body.Name)
		if name == "" {
			name = "LAN Device"
		}
		osName := strings.TrimSpace(body.OS)
		if osName == "" {
			osName = sniffOSFromUA(r.UserAgent())
		}
		reqItem, accepted := s.sec.RequestApproval(devID, sid, name, ip, osName)
		if !accepted {
			writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many pending approval requests"})
			return
		}
		s.sec.LogAudit("approval_requested", ip, devID)
		s.hub.Broadcast(map[string]any{
			"type":    "device_approval_requested",
			"device":  reqItem,
			"request": reqItem,
		})
		writeJSON(w, http.StatusAccepted, map[string]any{
			"success":           true,
			"deviceId":          devID,
			"token":             token,
			"approved":          false,
			"pendingApproval":   true,
			"isPendingApproval": true,
			"requiresApproval":  true,
		})
		return
	}

	s.sec.LogAudit("pin_verified", ip, devID)
	writeJSON(w, http.StatusOK, map[string]any{
		"success":           true,
		"deviceId":          devID,
		"token":             token,
		"approved":          true,
		"pendingApproval":   false,
		"isPendingApproval": false,
	})
}

func (s *Server) handleOfficeApprovalStatus(w http.ResponseWriter, r *http.Request) {
	devID := s.resolveClientDeviceID(r)
	status, authed := s.sec.ApprovalStatus(r, isLoopbackRequest(r), devID)
	writeJSON(w, http.StatusOK, map[string]any{
		"status":     status,
		"authorized": authed,
		"approved":   authed,
		"pending":    status == "pending",
		"denied":     status == "denied",
		"expired":    status == "expired",
		"deviceId":   devID,
	})
}

func (s *Server) handleOfficeApproveDevice(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can approve devices"})
		return
	}
	var body struct {
		DeviceID string `json:"deviceId"`
		Approved *bool  `json:"approved"`
		Approve  *bool  `json:"approve"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil || strings.TrimSpace(body.DeviceID) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "deviceId is required"})
		return
	}
	var decision *bool
	if body.Approved != nil {
		decision = body.Approved
	} else if body.Approve != nil {
		decision = body.Approve
	}
	if decision == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "approved boolean is required"})
		return
	}
	approve := *decision
	devID := strings.TrimSpace(body.DeviceID)
	s.sec.DecideApproval(devID, approve)
	s.sec.LogAudit("approval_decision", clientIP(r), devID)
	s.savePersistentState()
	status := "denied"
	if approve {
		status = "approved"
	}
	s.hub.Broadcast(map[string]any{
		"type":     "device_approval_resolved",
		"deviceId": devID,
		"approved": approve,
		"status":   status,
	})
	if s.sse != nil {
		s.sse.emitApprovalResolved(devID, approve)
	}
	if !approve {
		s.hub.KickDevice(devID)
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "deviceId": devID, "approved": approve})
}

func (s *Server) handleOfficeKickDevice(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can kick devices"})
		return
	}
	var body struct {
		DeviceID string `json:"deviceId"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil || strings.TrimSpace(body.DeviceID) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "deviceId is required"})
		return
	}
	devID := strings.TrimSpace(body.DeviceID)
	s.sec.RevokeDevice(devID)
	s.sec.LogAudit("device_kicked", clientIP(r), devID)
	s.savePersistentState()
	s.hub.KickDevice(devID)
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "deviceId": devID})
}

func (s *Server) handleOfficePairingCode(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can create pairing codes"})
		return
	}
	code, exp := s.sec.IssuePairingCode()
	writeJSON(w, http.StatusOK, map[string]any{
		"code":      code,
		"expiresAt": exp.UnixMilli(),
	})
}

func (s *Server) handleOfficeRedeemCode(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !isLoopbackRequest(r) && !s.sec.AllowRate("redeem_code", ip, 10, time.Minute) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many attempts"})
		return
	}
	var body struct {
		Code string `json:"code"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	if !s.sec.RedeemPairingCode(body.Code) {
		s.sec.LogAudit("pairing_code_failed", ip, "Invalid or reused code")
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Invalid or expired pairing code"})
		return
	}
	devID := s.resolveClientDeviceID(r)
	if devID == "" {
		devID = state.GenerateID("dev_pair")
	}
	if s.verifiedCookieDeviceID(r) == "" {
		s.sec.SetCookie(w, security.DeviceCookieName, s.sec.SignDeviceToken(devID), s.isSecureCookie(r))
	}
	off := s.sec.OfficeStatus()
	sid := security.NewSessionID()
	tok := s.sec.SignSessionToken(devID, sid, off.SessionVersion)
	s.sec.SetCookie(w, security.SessionCookieName, tok, s.isSecureCookie(r))
	// A host-issued single-use 6-digit pairing code grants session approval directly (matching Node).
	s.sec.ApproveSession(sid)
	s.sec.DecideApproval(devID, true)
	s.savePersistentState()
	s.sec.LogAudit("pairing_code_redeemed", ip, devID)
	if s.sse != nil {
		s.sse.emitCredentialConsumed("code", devID, "")
	}
	s.hub.Broadcast(map[string]any{
		"type":       "pairing_credential_consumed",
		"kind":       "code",
		"consumedAt": time.Now().UnixMilli(),
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"success":           true,
		"deviceId":          devID,
		"token":             tok,
		"approved":          true,
		"pendingApproval":   false,
		"isPendingApproval": false,
	})
}

func (s *Server) handleOfficeRoomSettings(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can customize room settings",
		})
		return
	}
	var patch state.RoomSettingsPatch
	if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&patch); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	rs, err := s.state.UpdateRoomSettings(patch)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	s.savePersistentState()
	if s.onStateChange != nil {
		s.onStateChange()
	}
	s.hub.Broadcast(map[string]any{
		"type":         "room_settings_updated",
		"roomSettings": rs,
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"success":      true,
		"roomSettings": rs,
	})
}

func (s *Server) handleOfficeJoinTicket(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can generate QR join tickets",
		})
		return
	}
	ticket, exp := s.sec.IssueJoinTicket()
	ttlMs := time.Until(exp).Milliseconds()
	if ttlMs < 0 {
		ttlMs = 0
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":     true,
		"ticket":      ticket,
		"expiresInMs": ttlMs,
		"expiresAt":   exp.UnixMilli(),
	})
}

func (s *Server) handleOfficeRedeemTicket(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !isLoopbackRequest(r) && !s.sec.AllowRate("redeem_ticket", ip, 10, time.Minute) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many verification attempts"})
		return
	}
	var body struct {
		Ticket     string `json:"ticket"`
		DeviceID   string `json:"deviceId"`
		DeviceName string `json:"deviceName"`
		Name       string `json:"name"`
		OS         string `json:"os"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	if !s.sec.RedeemJoinTicket(body.Ticket) {
		s.sec.LogAudit("ticket_rejected", ip, "Invalid, expired, or already-used QR join ticket")
		writeJSON(w, http.StatusUnauthorized, map[string]string{
			"error":     "QR join ticket is invalid, expired, or already used",
			"errorCode": "OFFICE_QR_TICKET_INVALID",
		})
		return
	}

	devID := s.verifiedCookieDeviceID(r)
	if devID == "" {
		devID = strings.TrimSpace(body.DeviceID)
	}
	if devID == "" {
		devID = requestDeviceID(r)
	}
	if devID == "" || len(devID) > 128 {
		devID = state.GenerateID("dev_pair")
	}

	deviceToken := ""
	if s.verifiedCookieDeviceID(r) == "" {
		deviceToken = s.sec.SignDeviceToken(devID)
		s.sec.SetCookie(w, security.DeviceCookieName, deviceToken, s.isSecureCookie(r))
	}

	devName := strings.TrimSpace(body.DeviceName)
	if devName == "" {
		devName = strings.TrimSpace(body.Name)
	}
	if devName == "" {
		devName = "LAN Device"
	}

	off := s.sec.OfficeStatus()
	sid := security.NewSessionID()
	tok := s.sec.SignSessionToken(devID, sid, off.SessionVersion)
	s.sec.SetCookie(w, security.SessionCookieName, tok, s.isSecureCookie(r))

	if s.sse != nil {
		s.sse.emitCredentialConsumed("ticket", devID, devName)
	}
	s.hub.Broadcast(map[string]any{
		"type":       "pairing_credential_consumed",
		"kind":       "ticket",
		"deviceName": devName,
		"consumedAt": time.Now().UnixMilli(),
	})

	if off.Enabled && off.RequireApproval && !isLoopbackRequest(r) {
		osName := strings.TrimSpace(body.OS)
		if osName == "" {
			osName = sniffOSFromUA(r.UserAgent())
		}
		reqItem, accepted := s.sec.RequestApproval(devID, sid, devName, ip, osName)
		if !accepted {
			writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many pending approval requests"})
			return
		}
		s.sec.LogAudit("approval_requested", ip, devID)
		s.hub.Broadcast(map[string]any{
			"type":    "device_approval_requested",
			"device":  reqItem,
			"request": reqItem,
		})
		resp := map[string]any{
			"success":           true,
			"deviceId":          devID,
			"token":             tok,
			"approved":          false,
			"pendingApproval":   true,
			"isPendingApproval": true,
			"requiresApproval":  true,
		}
		if deviceToken != "" {
			resp["deviceToken"] = deviceToken
		}
		writeJSON(w, http.StatusAccepted, resp)
		return
	}

	s.sec.ApproveSession(sid)
	s.sec.DecideApproval(devID, true)
	s.savePersistentState()
	s.sec.LogAudit("ticket_redeemed", ip, devID)
	resp := map[string]any{
		"success":           true,
		"deviceId":          devID,
		"token":             tok,
		"approved":          true,
		"pendingApproval":   false,
		"isPendingApproval": false,
	}
	if deviceToken != "" {
		resp["deviceToken"] = deviceToken
	}
	writeJSON(w, http.StatusOK, resp)
}

const (
	maxPairingSSETotal = 64
	maxPairingSSEPerIP = 8
)

type sseClient struct {
	isHost   bool
	deviceID string
	ip       string
	ch       chan string
}

type pairingSSEHub struct {
	mu          sync.Mutex
	hostClients map[*sseClient]struct{}
	peerClients map[string]map[*sseClient]struct{}
	countByIP   map[string]int
	total       int
}

func newPairingSSEHub() *pairingSSEHub {
	return &pairingSSEHub{
		hostClients: make(map[*sseClient]struct{}),
		peerClients: make(map[string]map[*sseClient]struct{}),
		countByIP:   make(map[string]int),
	}
}

func (h *pairingSSEHub) add(c *sseClient) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.total >= maxPairingSSETotal || h.countByIP[c.ip] >= maxPairingSSEPerIP {
		return false
	}
	h.total++
	h.countByIP[c.ip]++
	if c.isHost {
		h.hostClients[c] = struct{}{}
	} else {
		m := h.peerClients[c.deviceID]
		if m == nil {
			m = make(map[*sseClient]struct{})
			h.peerClients[c.deviceID] = m
		}
		m[c] = struct{}{}
	}
	return true
}

func (h *pairingSSEHub) remove(c *sseClient) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c.isHost {
		if _, ok := h.hostClients[c]; !ok {
			return
		}
		delete(h.hostClients, c)
	} else {
		m := h.peerClients[c.deviceID]
		if m == nil {
			return
		}
		if _, ok := m[c]; !ok {
			return
		}
		delete(m, c)
		if len(m) == 0 {
			delete(h.peerClients, c.deviceID)
		}
	}
	if h.total > 0 {
		h.total--
	}
	if h.countByIP[c.ip] <= 1 {
		delete(h.countByIP, c.ip)
	} else {
		h.countByIP[c.ip]--
	}
}

func formatSSEEvent(eventName string, payload any) string {
	raw, err := json.Marshal(payload)
	if err != nil {
		return ""
	}
	return fmt.Sprintf("event: %s\ndata: %s\n\n", eventName, raw)
}

func (h *pairingSSEHub) emitCredentialConsumed(credentialType, deviceID, deviceName string) {
	payload := map[string]any{
		"credentialType": credentialType,
		"consumedAt":     time.Now().UnixMilli(),
	}
	if deviceID != "" {
		payload["deviceId"] = deviceID
	}
	if deviceName != "" {
		payload["deviceName"] = deviceName
	}
	frame := formatSSEEvent("credential_consumed", payload)
	if frame == "" {
		return
	}
	h.mu.Lock()
	targets := make([]*sseClient, 0, len(h.hostClients))
	for c := range h.hostClients {
		targets = append(targets, c)
	}
	h.mu.Unlock()
	for _, c := range targets {
		select {
		case c.ch <- frame:
		default:
		}
	}
}

func (h *pairingSSEHub) emitApprovalResolved(deviceID string, approved bool) {
	status := "denied"
	if approved {
		status = "approved"
	}
	frame := formatSSEEvent("approval_resolved", map[string]any{
		"deviceId":   deviceID,
		"approved":   approved,
		"status":     status,
		"resolvedAt": time.Now().UnixMilli(),
	})
	if frame == "" {
		return
	}
	h.mu.Lock()
	m := h.peerClients[deviceID]
	targets := make([]*sseClient, 0, len(m))
	for c := range m {
		targets = append(targets, c)
	}
	h.mu.Unlock()
	for _, c := range targets {
		select {
		case c.ch <- frame:
		default:
		}
	}
}

func (s *Server) handleOfficePairingEvents(w http.ResponseWriter, r *http.Request) {
	hostToken := strings.TrimSpace(r.URL.Query().Get("hostToken"))
	isHost := false
	if hostToken != "" {
		if !isLoopbackRequest(r) || !s.sec.VerifyHostToken(hostToken) {
			writeJSON(w, http.StatusUnauthorized, map[string]string{
				"error": "Verified device identity or host authentication required",
			})
			return
		}
		isHost = true
	} else if isLoopbackRequest(r) {
		isHost = true
	}

	devID := ""
	if !isHost {
		devID = s.resolveClientDeviceID(r)
		if devID == "" {
			writeJSON(w, http.StatusUnauthorized, map[string]string{
				"error": "Verified device identity or host authentication required",
			})
			return
		}
	}

	client := &sseClient{
		isHost:   isHost,
		deviceID: devID,
		ip:       clientIP(r),
		ch:       make(chan string, 16),
	}
	if !s.sse.add(client) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{
			"error": "Too many active pairing event streams",
		})
		return
	}
	defer s.sse.remove(client)

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate, private")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	flusher, canFlush := w.(http.Flusher)
	if _, err := io.WriteString(w, ": connected\n\n"); err != nil {
		return
	}
	if canFlush {
		flusher.Flush()
	}

	// Immediately resolve any race where approval/denial completed before SSE connected.
	if !isHost && devID != "" {
		status, authed := s.sec.ApprovalStatus(r, false, devID)
		if authed || status == "denied" {
			frame := formatSSEEvent("approval_resolved", map[string]any{
				"deviceId":   devID,
				"approved":   authed,
				"status":     status,
				"resolvedAt": time.Now().UnixMilli(),
			})
			if frame != "" {
				if _, err := io.WriteString(w, frame); err != nil {
					return
				}
				if canFlush {
					flusher.Flush()
				}
			}
		}
	}

	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	ctx := r.Context()
	for {
		select {
		case <-ctx.Done():
			return
		case msg := <-client.ch:
			if _, err := io.WriteString(w, msg); err != nil {
				return
			}
			if canFlush {
				flusher.Flush()
			}
		case <-heartbeat.C:
			if _, err := io.WriteString(w, ": heartbeat\n\n"); err != nil {
				return
			}
			if canFlush {
				flusher.Flush()
			}
		}
	}
}

func (s *Server) handleOfficeAudit(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can view security audit logs"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"events": s.sec.AuditLog()})
}

func (s *Server) handleShareCreate(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can create share links"})
		return
	}
	var body struct {
		Path           string   `json:"path"`
		Paths          []string `json:"paths"`
		PIN            string   `json:"pin"`
		RequirePIN     *bool    `json:"requirePin"`
		MaxDownloads   *int     `json:"maxDownloads"`
		SingleUse      bool     `json:"singleUse"`
		AutoAccept     *bool    `json:"autoAccept"`
		ExpiresIn      string   `json:"expiresIn"`
		ExpiresMinutes int      `json:"expiresMinutes"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	targetPath := strings.TrimSpace(body.Path)
	if targetPath == "" && len(body.Paths) > 0 {
		targetPath = strings.TrimSpace(body.Paths[0])
	}
	if targetPath == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "path is required"})
		return
	}
	st, err := s.currentStore().StatEntry(targetPath)
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	if !st.Exists {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "File or folder not found"})
		return
	}
	requirePIN := strings.TrimSpace(body.PIN) != ""
	if body.RequirePIN != nil {
		requirePIN = *body.RequirePIN
	}
	maxDL := 0
	if body.MaxDownloads != nil {
		maxDL = *body.MaxDownloads
	}
	autoAccept := true
	if body.AutoAccept != nil {
		autoAccept = *body.AutoAccept
	}
	link := s.shares.CreateWithOptions(targetPath, "", st.IsDirectory, st.Size, strings.TrimSpace(body.PIN), requirePIN, maxDL, body.SingleUse, autoAccept, body.ExpiresIn, body.ExpiresMinutes)
	writeJSON(w, http.StatusCreated, shareLinkResponse(*link))
}

func shareLinkResponse(l share.Link) map[string]any {
	var maxDL any
	if l.MaxDownloads > 0 {
		maxDL = l.MaxDownloads
	}
	return map[string]any{
		"success":         true,
		"link":            l,
		"id":              l.ID,
		"token":           l.Token,
		"sharePath":       l.SharePath,
		"mode":            l.Mode,
		"path":            l.Path,
		"items":           l.Items(),
		"isBundle":        false,
		"dropFolder":      nil,
		"name":            l.Name,
		"isDirectory":     l.IsDirectory,
		"size":            l.Size,
		"fileCount":       nil,
		"createdAt":       l.CreatedAt,
		"expiresAt":       l.ExpiresAt,
		"expiresIn":       l.ExpiresIn,
		"requiresPin":     l.RequiresPIN,
		"requirePin":      l.RequiresPIN,
		"pin":             l.HostPIN(),
		"maxDownloads":    maxDL,
		"singleUse":       l.SingleUse,
		"autoAccept":      l.AutoAccept,
		"downloadCount":   l.DownloadCount,
		"uploadCount":     0,
		"pendingRequests": []any{},
		"revoked":         l.Revoked,
	}
}

func (s *Server) handleShareList(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can list share links"})
		return
	}
	raw := s.shares.List()
	links := make([]map[string]any, 0, len(raw))
	for _, l := range raw {
		links = append(links, shareLinkResponse(l))
	}
	writeJSON(w, http.StatusOK, map[string]any{"links": links})
}

func (s *Server) handleShareGet(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	l, ok := s.shares.GetByID(r.PathValue("id"))
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Share link not found"})
		return
	}
	writeJSON(w, http.StatusOK, shareLinkResponse(l))
}

func (s *Server) handleSharePatch(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	var body struct {
		Revoked       *bool   `json:"revoked"`
		ExpiresIn     *string `json:"expiresIn"`
		RequirePIN    *bool   `json:"requirePin"`
		RegeneratePIN bool    `json:"regeneratePin"`
		MaxDownloads  *int    `json:"maxDownloads"`
		SingleUse     *bool   `json:"singleUse"`
		AutoAccept    *bool   `json:"autoAccept"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	updated, ok := s.shares.Update(r.PathValue("id"), share.UpdateParams{
		Revoked:       body.Revoked,
		ExpiresIn:     body.ExpiresIn,
		RequirePIN:    body.RequirePIN,
		RegeneratePIN: body.RegeneratePIN,
		MaxDownloads:  body.MaxDownloads,
		SingleUse:     body.SingleUse,
		AutoAccept:    body.AutoAccept,
	})
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Share link not found"})
		return
	}
	writeJSON(w, http.StatusOK, shareLinkResponse(updated))
}

func (s *Server) handleShareDelete(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	if !s.shares.Delete(r.PathValue("id")) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Share link not found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true})
}

func (s *Server) handleShareMeta(w http.ResponseWriter, r *http.Request) {
	tok := r.PathValue("token")
	meta, err := s.shares.Meta(tok)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Share link not found"})
		return
	}
	if link, ok := s.shares.GetLinkByToken(tok); ok && meta.RequiresPIN {
		meta.Verified = s.checkShareAccess(r, link)
	}
	writeJSON(w, http.StatusOK, meta)
}

func (s *Server) handleShareVerify(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !isLoopbackRequest(r) && !s.sec.AllowRate("share_verify", ip, 10, time.Minute) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many PIN attempts"})
		return
	}
	var body struct {
		PIN string `json:"pin"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	link, err := s.shares.VerifyPIN(r.PathValue("token"), body.PIN)
	if err != nil {
		writeShareErr(w, err)
		return
	}
	accessTok := s.sec.SignToken("share:"+link.ID, link.Token, 1)
	s.sec.SetCookie(w, "airbridge_share_"+link.ID, accessTok, s.isSecureCookie(r))
	writeJSON(w, http.StatusOK, map[string]any{
		"success":     true,
		"verified":    true,
		"accessToken": accessTok,
	})
}

func (s *Server) checkShareAccess(r *http.Request, link share.Link) bool {
	if !link.RequiresPIN {
		return true
	}
	tok := r.URL.Query().Get("access")
	if tok == "" {
		tok = r.Header.Get("x-airbridge-share-access")
	}
	if tok == "" {
		tok = r.Header.Get("X-Share-Access-Token")
	}
	if tok == "" {
		if c, err := r.Cookie("airbridge_share_" + link.ID); err == nil {
			tok = c.Value
		}
	}
	subj, _, ok := s.sec.VerifyToken(tok, "share:"+link.ID)
	return ok && subj == link.Token
}

func (s *Server) handleShareEncryptedHeader(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !isLoopbackRequest(r) && !s.sec.AllowRate("enc_hdr", ip, 30, time.Minute) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Rate limit exceeded"})
		return
	}
	link, err := s.shares.ValidateActive(r.PathValue("token"))
	if err != nil {
		writeShareErr(w, err)
		return
	}
	if !s.checkShareAccess(r, link) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Share PIN verification required"})
		return
	}
	prefix, err := share.ReadABENC2HeaderPrefix(s.currentStore(), link)
	if err != nil {
		switch {
		case errors.Is(err, share.ErrIsDir), errors.Is(err, share.ErrCorruptHdr):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		case errors.Is(err, share.ErrNotAbenc), errors.Is(err, share.ErrNotAbenc2):
			writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": err.Error()})
		case errors.Is(err, vault.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
		default:
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to read encrypted header"})
		}
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(prefix)
}

func (s *Server) handleShareDownload(w http.ResponseWriter, r *http.Request) {
	tok := r.PathValue("token")
	link, err := s.shares.ValidateActive(tok)
	if err != nil {
		writeShareErr(w, err)
		return
	}
	if !s.checkShareAccess(r, link) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Share PIN verification required"})
		return
	}
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	store := s.currentStore()
	if link.IsDirectory {
		if _, err := store.FolderManifest(link.Path); err != nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
			return
		}
		consumed, err := s.shares.ConsumeDownload(tok)
		if err != nil {
			writeShareErr(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", `attachment; filename="`+strings.ReplaceAll(consumed.Name, `"`, "_")+`.zip"`)
		w.Header().Set("Cache-Control", "no-store")
		_ = store.StreamFolderZip(w, consumed.Path)
		return
	}
	f, info, baseName, err := store.OpenFile(link.Path)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
		return
	}
	defer f.Close()
	if _, err := s.shares.ConsumeDownload(tok); err != nil {
		writeShareErr(w, err)
		return
	}
	w.Header().Set("Content-Disposition", `attachment; filename="`+strings.ReplaceAll(baseName, `"`, "_")+`"`)
	http.ServeContent(w, r, baseName, info.ModTime(), f)
}

func writeShareErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, share.ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error()})
	case errors.Is(err, share.ErrExpired), errors.Is(err, share.ErrExhausted), errors.Is(err, share.ErrRevoked):
		writeJSON(w, http.StatusGone, map[string]string{"error": err.Error()})
	case errors.Is(err, share.ErrBadPIN):
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": err.Error()})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Share error"})
	}
}
