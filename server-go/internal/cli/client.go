package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

const (
	defaultClientTimeout = 2 * time.Second
	maxResponseBytes     = 1 << 20
)

// Client communicates with a local AirBridge server over loopback HTTP.
type Client struct {
	BaseURL    string
	Port       int
	HTTPClient *http.Client
}

// NewLoopbackClient constructs a Client targeting http://localhost:<port>.
func NewLoopbackClient(port int) *Client {
	return &Client{
		BaseURL: fmt.Sprintf("http://localhost:%d", port),
		Port:    port,
		HTTPClient: &http.Client{
			Timeout: defaultClientTimeout,
		},
	}
}

// ProbeResult describes the result of probing /api/info and /api/health.
type ProbeResult struct {
	Running        bool   `json:"running"`
	NotAirBridge   bool   `json:"-"`
	LocalURL       string `json:"localUrl,omitempty"`
	LANURL         string `json:"lanUrl,omitempty"`
	HTTPSURL       string `json:"httpsUrl,omitempty"`
	Port           int    `json:"port"`
	HTTPSPort      int    `json:"httpsPort,omitempty"`
	Version        string `json:"version,omitempty"`
	Engine         string `json:"engine,omitempty"`
	Hostname       string `json:"hostname,omitempty"`
	ConnectedCount int    `json:"connectedCount"`
	HostToken      string `json:"-"`
}

type apiInfoPayload struct {
	PrimaryIP      string         `json:"primaryIp"`
	Port           int            `json:"port"`
	HTTPSPort      *int           `json:"httpsPort"`
	URL            string         `json:"url"`
	HTTPSURL       string         `json:"httpsUrl"`
	Hostname       string         `json:"hostname"`
	ConnectedCount int            `json:"connectedCount"`
	OfficeSecurity map[string]any `json:"officeSecurity"`
	Capabilities   map[string]any `json:"capabilities"`
	HostToken      string         `json:"hostToken"`
}

type apiHealthPayload struct {
	Status  string `json:"status"`
	Engine  string `json:"engine"`
	Version string `json:"version"`
}

// StopResponse mirrors POST /api/network-settings/stop.
type StopResponse struct {
	Success  bool   `json:"success"`
	Stopping bool   `json:"stopping"`
	Error    string `json:"error,omitempty"`
}

// RestartResponse mirrors POST /api/network-settings/restart.
type RestartResponse struct {
	Success          bool   `json:"success"`
	Restarting       bool   `json:"restarting"`
	Staged           bool   `json:"staged"`
	Bound            bool   `json:"bound"`
	RedirectURL      string `json:"redirectUrl,omitempty"`
	PrimaryURL       string `json:"primaryUrl,omitempty"`
	HTTPSRedirectURL string `json:"httpsRedirectUrl,omitempty"`
	Error            string `json:"error,omitempty"`
}

func (c *Client) httpClient() *http.Client {
	if c.HTTPClient != nil {
		return c.HTTPClient
	}
	return &http.Client{Timeout: defaultClientTimeout}
}

func (c *Client) baseURL() string {
	if strings.TrimSpace(c.BaseURL) != "" {
		return strings.TrimRight(c.BaseURL, "/")
	}
	return fmt.Sprintf("http://localhost:%d", c.Port)
}

// Probe queries /api/info and /api/health to detect whether a healthy AirBridge
// instance is listening at BaseURL.
func (c *Client) Probe(ctx context.Context) (ProbeResult, error) {
	base := c.baseURL()
	res := ProbeResult{
		Port:     c.Port,
		LocalURL: base,
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/info", nil)
	if err != nil {
		return res, err
	}
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient().Do(req)
	if err != nil {
		return res, err
	}
	defer resp.Body.Close()

	body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if readErr != nil {
		res.NotAirBridge = true
		return res, nil
	}

	if resp.StatusCode != http.StatusOK {
		res.NotAirBridge = true
		return res, nil
	}

	var info apiInfoPayload
	if err := json.Unmarshal(body, &info); err != nil {
		res.NotAirBridge = true
		return res, nil
	}

	if !looksLikeAirBridgeInfo(info) {
		res.NotAirBridge = true
		return res, nil
	}

	res.Running = true
	res.Hostname = strings.TrimSpace(info.Hostname)
	res.ConnectedCount = info.ConnectedCount
	res.HostToken = strings.TrimSpace(info.HostToken)

	if info.Port > 0 {
		res.Port = info.Port
		if strings.TrimSpace(c.BaseURL) == "" {
			res.LocalURL = fmt.Sprintf("http://localhost:%d", info.Port)
		}
	}
	if strings.TrimSpace(info.URL) != "" {
		res.LANURL = strings.TrimSpace(info.URL)
	} else if strings.TrimSpace(info.PrimaryIP) != "" && res.Port > 0 {
		res.LANURL = fmt.Sprintf("http://%s:%d", strings.TrimSpace(info.PrimaryIP), res.Port)
	}
	if info.HTTPSPort != nil && *info.HTTPSPort > 0 {
		res.HTTPSPort = *info.HTTPSPort
	}
	if strings.TrimSpace(info.HTTPSURL) != "" {
		res.HTTPSURL = strings.TrimSpace(info.HTTPSURL)
	}

	// Query /api/health to enrich version and engine metadata.
	if health, ok := c.fetchHealth(ctx, base); ok {
		res.Version = strings.TrimSpace(health.Version)
		res.Engine = strings.TrimSpace(health.Engine)
	}

	return res, nil
}

func looksLikeAirBridgeInfo(info apiInfoPayload) bool {
	if info.OfficeSecurity != nil || info.Capabilities != nil {
		return true
	}
	if strings.TrimSpace(info.PrimaryIP) != "" && (info.Port > 0 || strings.TrimSpace(info.URL) != "") {
		return true
	}
	return false
}

func (c *Client) fetchHealth(ctx context.Context, base string) (apiHealthPayload, bool) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/health", nil)
	if err != nil {
		return apiHealthPayload{}, false
	}
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient().Do(req)
	if err != nil {
		return apiHealthPayload{}, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return apiHealthPayload{}, false
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return apiHealthPayload{}, false
	}
	var payload apiHealthPayload
	if err := json.Unmarshal(body, &payload); err != nil {
		return apiHealthPayload{}, false
	}
	if !strings.EqualFold(strings.TrimSpace(payload.Status), "ok") {
		return apiHealthPayload{}, false
	}
	return payload, true
}

// Stop requests graceful shutdown via POST /api/network-settings/stop.
func (c *Client) Stop(ctx context.Context, hostToken string) (StopResponse, error) {
	var out StopResponse
	if strings.TrimSpace(hostToken) == "" {
		return out, errors.New("missing host authorization token from local server")
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL()+"/api/network-settings/stop", nil)
	if err != nil {
		return out, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-AirBridge-Host-Token", hostToken)

	resp, err := c.httpClient().Do(req)
	if err != nil {
		return out, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return out, err
	}
	_ = json.Unmarshal(body, &out)
	if resp.StatusCode != http.StatusOK || !out.Success {
		msg := strings.TrimSpace(out.Error)
		if msg == "" {
			msg = fmt.Sprintf("server returned HTTP %d", resp.StatusCode)
		}
		return out, errors.New(msg)
	}
	return out, nil
}

// Restart requests a runtime listener restart via POST /api/network-settings/restart.
func (c *Client) Restart(ctx context.Context, hostToken string) (RestartResponse, error) {
	var out RestartResponse
	if strings.TrimSpace(hostToken) == "" {
		return out, errors.New("missing host authorization token from local server")
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL()+"/api/network-settings/restart", nil)
	if err != nil {
		return out, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-AirBridge-Host-Token", hostToken)

	resp, err := c.httpClient().Do(req)
	if err != nil {
		return out, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return out, err
	}
	_ = json.Unmarshal(body, &out)
	if resp.StatusCode != http.StatusOK || !out.Success {
		msg := strings.TrimSpace(out.Error)
		if msg == "" {
			msg = fmt.Sprintf("server returned HTTP %d", resp.StatusCode)
		}
		return out, errors.New(msg)
	}
	return out, nil
}

// WaitHealthy polls GET /api/health until the server responds with status ok or timeout elapses.
func (c *Client) WaitHealthy(ctx context.Context, targetBaseURL string, timeout time.Duration) bool {
	base := strings.TrimRight(strings.TrimSpace(targetBaseURL), "/")
	if base == "" {
		base = c.baseURL()
	}
	if timeout <= 0 {
		timeout = 2 * time.Second
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if _, ok := c.fetchHealth(ctx, base); ok {
			return true
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(50 * time.Millisecond):
		}
	}
	return false
}
