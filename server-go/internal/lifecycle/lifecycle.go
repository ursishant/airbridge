package lifecycle

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/tlscert"
)

const (
	WSCloseServerRestarting = 4005
	WSCloseServerStopping   = 4006
)

// RebindResult mirrors the Node.js serverLifecycle.rebind() contract.
type RebindResult struct {
	OK            bool
	StatusCode    int
	Code          string
	Error         string
	RolledBack    bool
	ActiveRuntime netinfo.RuntimePorts
	Teardown      func()
}

// Config configures the reloadable HTTP/HTTPS server lifecycle manager.
type Config struct {
	Host             string
	DataDir          string
	HostToken        string
	Handler          http.Handler
	GetHostname      func() string
	GetIPs           func() []string
	WrapListener     func(net.Listener) net.Listener
	NewTLSConfig     func(tls.Certificate) *tls.Config
	HTTPSErrorLog    *log.Logger
	OnRuntimeUpdated func(httpPort, httpsPort int, bundle *tlscert.Bundle, tlsStatus, tlsErr string)
	OnDrainWS        func(payload map[string]any, closeCode uint16, reason string)
	OnStop           func()
}

// Manager owns the active HTTP and HTTPS listeners/servers and supports staged port rebinding,
// rollback on bind conflict, and graceful shutdown.
type Manager struct {
	cfg Config

	mu               sync.Mutex
	httpSrv          *http.Server
	httpLn           net.Listener
	httpPort         int
	httpsSrv         *http.Server
	httpsLn          net.Listener
	httpsPort        int
	tlsBundle        *tlscert.Bundle
	writtenTokenPort int
	rebinding        bool
	stopping         bool
	stopCh           chan struct{}
	stopOnce         sync.Once
}

func New(cfg Config) *Manager {
	if strings.TrimSpace(cfg.Host) == "" {
		cfg.Host = "0.0.0.0"
	}
	return &Manager{
		cfg:    cfg,
		stopCh: make(chan struct{}),
	}
}

// StopChan is closed when Stop() completes so main() can exit cleanly.
func (m *Manager) StopChan() <-chan struct{} {
	return m.stopCh
}

// AttachInitial binds already-created startup servers/listeners to the manager.
func (m *Manager) AttachInitial(httpSrv *http.Server, httpLn net.Listener, httpPort int, httpsSrv *http.Server, httpsLn net.Listener, httpsPort int, bundle *tlscert.Bundle) {
	m.mu.Lock()
	m.httpSrv = httpSrv
	m.httpLn = httpLn
	m.httpPort = httpPort
	m.httpsSrv = httpsSrv
	m.httpsLn = httpsLn
	m.httpsPort = httpsPort
	m.tlsBundle = bundle
	m.mu.Unlock()

	m.rotateRuntimeToken(0, httpPort)
}

func (m *Manager) ActiveRuntime() netinfo.RuntimePorts {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.activeRuntimeLocked()
}

func (m *Manager) IsRebinding() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.rebinding
}

func (m *Manager) IsStopping() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.stopping
}

// CanStageRebind reports whether target ports do not overlap currently bound ports,
// allowing new listeners to be bound before tearing down old ones.
func (m *Manager) CanStageRebind(target netinfo.NetworkSettings) bool {
	norm := netinfo.NormalizeNetworkSettings(target)
	m.mu.Lock()
	curHTTP := m.httpPort
	curHTTPS := m.httpsPort
	m.mu.Unlock()

	if norm.HTTPPort == curHTTP || (curHTTPS > 0 && norm.HTTPPort == curHTTPS) {
		return false
	}
	if norm.HTTPSEnabled {
		if norm.HTTPSPort == curHTTP || (curHTTPS > 0 && norm.HTTPSPort == curHTTPS) {
			return false
		}
	}
	return true
}

// CheckPortsAvailable probes any target ports not currently held by this manager.
func (m *Manager) CheckPortsAvailable(target netinfo.NetworkSettings) (code string, protocol string, port int, errMsg string, ok bool) {
	norm := netinfo.NormalizeNetworkSettings(target)
	m.mu.Lock()
	curHTTP := m.httpPort
	curHTTPS := m.httpsPort
	m.mu.Unlock()

	if norm.HTTPPort != curHTTP && (curHTTPS <= 0 || norm.HTTPPort != curHTTPS) {
		if ln, err := net.Listen("tcp", fmt.Sprintf("%s:%d", m.cfg.Host, norm.HTTPPort)); err != nil {
			c, msg := formatBindError(err, norm.HTTPPort, "HTTP")
			return c, "HTTP", norm.HTTPPort, msg, false
		} else {
			_ = ln.Close()
		}
	}
	if norm.HTTPSEnabled && norm.HTTPSPort != curHTTP && (curHTTPS <= 0 || norm.HTTPSPort != curHTTPS) {
		if ln, err := net.Listen("tcp", fmt.Sprintf("%s:%d", m.cfg.Host, norm.HTTPSPort)); err != nil {
			c, msg := formatBindError(err, norm.HTTPSPort, "HTTPS")
			return c, "HTTPS", norm.HTTPSPort, msg, false
		} else {
			_ = ln.Close()
		}
	}
	return "", "", 0, "", true
}

func (m *Manager) newHTTPServer() *http.Server {
	return &http.Server{
		Handler:           m.cfg.Handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       300 * time.Second,
	}
}

func (m *Manager) newHTTPSServer() *http.Server {
	srv := &http.Server{
		Handler:           m.cfg.Handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       300 * time.Second,
	}
	if m.cfg.HTTPSErrorLog != nil {
		srv.ErrorLog = m.cfg.HTTPSErrorLog
	}
	return srv
}

func (m *Manager) wrapListener(ln net.Listener) net.Listener {
	if m.cfg.WrapListener != nil {
		return m.cfg.WrapListener(ln)
	}
	return ln
}

func (m *Manager) buildTLSConfig(cert tls.Certificate) *tls.Config {
	if m.cfg.NewTLSConfig != nil {
		return m.cfg.NewTLSConfig(cert)
	}
	return &tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS12,
		MaxVersion:   tls.VersionTLS13,
	}
}

type boundListeners struct {
	httpSrv   *http.Server
	httpLn    net.Listener
	httpPort  int
	httpsSrv  *http.Server
	httpsLn   net.Listener
	httpsPort int
	bundle    *tlscert.Bundle
}

type bindError struct {
	code       string
	statusCode int
	message    string
}

func bindErrorStatusCode(code string) int {
	if code == "EADDRINUSE" {
		return http.StatusConflict
	}
	return http.StatusInternalServerError
}

func (m *Manager) bindTarget(target netinfo.NetworkSettings) (boundListeners, *bindError) {
	rawHTTP, err := net.Listen("tcp", fmt.Sprintf("%s:%d", m.cfg.Host, target.HTTPPort))
	if err != nil {
		code, msg := formatBindError(err, target.HTTPPort, "HTTP")
		return boundListeners{}, &bindError{
			code:       code,
			statusCode: bindErrorStatusCode(code),
			message:    msg,
		}
	}
	bound := boundListeners{
		httpSrv:  m.newHTTPServer(),
		httpLn:   m.wrapListener(rawHTTP),
		httpPort: target.HTTPPort,
	}
	if tcp, ok := rawHTTP.Addr().(*net.TCPAddr); ok {
		bound.httpPort = tcp.Port
	}

	if target.HTTPSEnabled {
		hostname := "airbridge-host"
		if m.cfg.GetHostname != nil {
			hostname = m.cfg.GetHostname()
		}
		var ips []string
		if m.cfg.GetIPs != nil {
			ips = m.cfg.GetIPs()
		}
		b, tlsErr := tlscert.LoadOrCreate(m.cfg.DataDir, hostname, ips)
		if tlsErr != nil {
			_ = bound.httpLn.Close()
			return boundListeners{}, &bindError{
				code:       "TLS_ERROR",
				statusCode: http.StatusInternalServerError,
				message:    fmt.Sprintf("Failed to prepare TLS certificate: %v", tlsErr),
			}
		}
		rawHTTPS, lnErr := net.Listen("tcp", fmt.Sprintf("%s:%d", m.cfg.Host, target.HTTPSPort))
		if lnErr != nil {
			_ = bound.httpLn.Close()
			code, msg := formatBindError(lnErr, target.HTTPSPort, "HTTPS")
			return boundListeners{}, &bindError{
				code:       code,
				statusCode: bindErrorStatusCode(code),
				message:    msg,
			}
		}
		bound.httpsPort = target.HTTPSPort
		if tcp, ok := rawHTTPS.Addr().(*net.TCPAddr); ok {
			bound.httpsPort = tcp.Port
		}
		bound.httpsLn = tls.NewListener(m.wrapListener(rawHTTPS), m.buildTLSConfig(b.Cert))
		bound.httpsSrv = m.newHTTPSServer()
		bound.bundle = b
	}

	return bound, nil
}

func (m *Manager) drainAndShutdownPrevious(prev boundListeners, activeRuntime *netinfo.RuntimePorts) {
	if m.cfg.OnDrainWS != nil {
		payload := map[string]any{
			"type": "server_restarting",
		}
		if activeRuntime != nil {
			payload["activeRuntime"] = *activeRuntime
		}
		m.cfg.OnDrainWS(payload, WSCloseServerRestarting, "Server restarting")
	}
	shutdownServer(prev.httpsSrv, prev.httpsLn)
	shutdownServer(prev.httpSrv, prev.httpLn)
}

func (m *Manager) rollbackPrevious(prev boundListeners, prevTokenPort int, bindErr *bindError) RebindResult {
	prevSettings := netinfo.NetworkSettings{
		HTTPPort:     prev.httpPort,
		HTTPSEnabled: prev.httpsPort > 0,
		HTTPSPort:    prev.httpsPort,
	}
	if prevSettings.HTTPSPort <= 0 {
		prevSettings.HTTPSPort = netinfo.DefaultHTTPSPort
	}
	rbBound, rbErr := m.bindTarget(prevSettings)
	if rbErr == nil {
		cur := m.activateListeners("rollback", rbBound, prev.bundle, prevTokenPort)
		return RebindResult{
			OK:            false,
			StatusCode:    bindErr.statusCode,
			Code:          bindErr.code,
			Error:         bindErr.message,
			RolledBack:    true,
			ActiveRuntime: cur,
		}
	}
	m.cleanupRuntimeToken(prevTokenPort)
	return RebindResult{
		OK:            false,
		StatusCode:    bindErr.statusCode,
		Code:          bindErr.code,
		Error:         bindErr.message,
		RolledBack:    false,
		ActiveRuntime: m.ActiveRuntime(),
	}
}

// Rebind switches active HTTP/HTTPS listeners to target ports, rolling back on bind failure.
func (m *Manager) Rebind(target netinfo.NetworkSettings, deferTeardown bool) RebindResult {
	norm := netinfo.NormalizeNetworkSettings(target)

	m.mu.Lock()
	if m.rebinding || m.stopping {
		cur := m.activeRuntimeLocked()
		m.mu.Unlock()
		return RebindResult{
			OK:            false,
			StatusCode:    http.StatusConflict,
			Code:          "CONFLICT",
			Error:         "Server is already restarting or stopping",
			ActiveRuntime: cur,
		}
	}
	m.rebinding = true
	prev := boundListeners{
		httpSrv:   m.httpSrv,
		httpLn:    m.httpLn,
		httpPort:  m.httpPort,
		httpsSrv:  m.httpsSrv,
		httpsLn:   m.httpsLn,
		httpsPort: m.httpsPort,
		bundle:    m.tlsBundle,
	}
	prevTokenPort := m.writtenTokenPort
	if prevTokenPort <= 0 {
		prevTokenPort = prev.httpPort
	}
	canStage := m.canStageLocked(norm)
	m.mu.Unlock()

	clearRebinding := func() {
		m.mu.Lock()
		m.rebinding = false
		m.mu.Unlock()
	}
	clearOnReturn := true
	defer func() {
		if clearOnReturn {
			clearRebinding()
		}
	}()

	if !canStage {
		m.drainAndShutdownPrevious(prev, nil)
	}

	bound, bindErr := m.bindTarget(norm)
	if bindErr != nil {
		if !canStage {
			return m.rollbackPrevious(prev, prevTokenPort, bindErr)
		}
		return RebindResult{
			OK:            false,
			StatusCode:    bindErr.statusCode,
			Code:          bindErr.code,
			Error:         bindErr.message,
			RolledBack:    true,
			ActiveRuntime: m.ActiveRuntime(),
		}
	}

	newRuntime := m.activateListeners("rebound", bound, nil, prevTokenPort)

	var teardown func()
	if canStage {
		if deferTeardown {
			clearOnReturn = false
			teardown = func() {
				defer clearRebinding()
				m.drainAndShutdownPrevious(prev, &newRuntime)
			}
		} else {
			m.drainAndShutdownPrevious(prev, &newRuntime)
		}
	}

	return RebindResult{
		OK:            true,
		StatusCode:    http.StatusOK,
		ActiveRuntime: newRuntime,
		Teardown:      teardown,
	}
}

// Stop gracefully drains WebSockets, shuts down HTTP/HTTPS servers, and closes StopChan.
func (m *Manager) Stop() error {
	m.mu.Lock()
	if m.stopping {
		m.mu.Unlock()
		return nil
	}
	m.stopping = true
	httpSrv := m.httpSrv
	httpLn := m.httpLn
	httpsSrv := m.httpsSrv
	httpsLn := m.httpsLn
	tokenPort := m.writtenTokenPort
	if tokenPort <= 0 {
		tokenPort = m.httpPort
	}
	m.mu.Unlock()

	if m.cfg.OnDrainWS != nil {
		m.cfg.OnDrainWS(map[string]any{
			"type": "server_stopping",
		}, WSCloseServerStopping, "Server stopping")
	}
	if m.cfg.OnStop != nil {
		m.cfg.OnStop()
	}
	shutdownServer(httpsSrv, httpsLn)
	shutdownServer(httpSrv, httpLn)
	m.cleanupRuntimeToken(tokenPort)
	m.stopOnce.Do(func() {
		close(m.stopCh)
	})
	return nil
}

func (m *Manager) activateListeners(
	label string,
	bound boundListeners,
	fallbackBundle *tlscert.Bundle,
	prevTokenPort int,
) netinfo.RuntimePorts {
	go func() {
		if err := bound.httpSrv.Serve(bound.httpLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("%s HTTP server error: %v", label, err)
		}
	}()
	if bound.httpsSrv != nil && bound.httpsLn != nil {
		go func() {
			if err := bound.httpsSrv.Serve(bound.httpsLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Printf("%s HTTPS server error: %v", label, err)
			}
		}()
	}

	m.mu.Lock()
	m.httpSrv = bound.httpSrv
	m.httpLn = bound.httpLn
	m.httpPort = bound.httpPort
	m.httpsSrv = bound.httpsSrv
	m.httpsLn = bound.httpsLn
	m.httpsPort = bound.httpsPort
	if bound.bundle != nil {
		m.tlsBundle = bound.bundle
	} else {
		m.tlsBundle = fallbackBundle
	}
	rt := m.activeRuntimeLocked()
	m.mu.Unlock()

	m.rotateRuntimeToken(prevTokenPort, bound.httpPort)
	m.notifyRuntimeUpdated(bound.httpPort, bound.httpsPort, bound.bundle)
	return rt
}

func (m *Manager) rotateRuntimeToken(oldPort, newPort int) {
	if strings.TrimSpace(m.cfg.HostToken) == "" || strings.TrimSpace(m.cfg.DataDir) == "" {
		return
	}
	pid := os.Getpid()
	if newPort > 0 {
		if _, err := security.WriteHostRuntimeToken(m.cfg.DataDir, newPort, m.cfg.HostToken, pid); err != nil {
			log.Printf("warning: failed to write host runtime token for port %d: %v", newPort, err)
		} else {
			m.mu.Lock()
			m.writtenTokenPort = newPort
			m.mu.Unlock()
		}
	}
	if oldPort > 0 && oldPort != newPort {
		_ = security.RemoveHostRuntimeToken(m.cfg.DataDir, oldPort, pid)
	}
}

func (m *Manager) cleanupRuntimeToken(port int) {
	if strings.TrimSpace(m.cfg.DataDir) == "" || port <= 0 {
		return
	}
	_ = security.RemoveHostRuntimeToken(m.cfg.DataDir, port, os.Getpid())
	m.mu.Lock()
	if m.writtenTokenPort == port {
		m.writtenTokenPort = 0
	}
	m.mu.Unlock()
}

func (m *Manager) activeRuntimeLocked() netinfo.RuntimePorts {
	var httpsPtr *int
	if m.httpsPort > 0 {
		p := m.httpsPort
		httpsPtr = &p
	}
	return netinfo.RuntimePorts{
		HTTPPort:     m.httpPort,
		HTTPSPort:    httpsPtr,
		HTTPSEnabled: m.httpsPort > 0,
	}
}

func (m *Manager) canStageLocked(norm netinfo.NetworkSettings) bool {
	if norm.HTTPPort == m.httpPort || (m.httpsPort > 0 && norm.HTTPPort == m.httpsPort) {
		return false
	}
	if norm.HTTPSEnabled {
		if norm.HTTPSPort == m.httpPort || (m.httpsPort > 0 && norm.HTTPSPort == m.httpsPort) {
			return false
		}
	}
	return true
}

func (m *Manager) notifyRuntimeUpdated(httpPort, httpsPort int, bundle *tlscert.Bundle) {
	if m.cfg.OnRuntimeUpdated == nil {
		return
	}
	status := "disabled"
	if httpsPort > 0 && bundle != nil {
		status = "ready"
	}
	m.cfg.OnRuntimeUpdated(httpPort, httpsPort, bundle, status, "")
}

func shutdownServer(srv *http.Server, ln net.Listener) {
	if srv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = srv.Shutdown(ctx)
		cancel()
		_ = srv.Close()
	}
	if ln != nil {
		_ = ln.Close()
	}
}

func formatBindError(err error, port int, label string) (code string, msg string) {
	if isAddrInUse(err) {
		return "EADDRINUSE", fmt.Sprintf("%s port %d is already in use by another application.", label, port)
	}
	if errors.Is(err, os.ErrPermission) || errors.Is(err, syscall.EACCES) {
		return "EACCES", fmt.Sprintf("Permission denied when binding %s port %d. Choose a port between 1024 and 65535.", label, port)
	}
	return "BIND_FAILED", fmt.Sprintf("Failed to bind %s port %d: %v", label, port, err)
}

func isAddrInUse(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.EADDRINUSE) {
		return true
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "address already in use") ||
		strings.Contains(low, "only one usage of each socket address")
}
