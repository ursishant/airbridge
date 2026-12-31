package osmedia

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"
	"time"
)

const (
	defaultWinWorkerInitialBackoff = 250 * time.Millisecond
	defaultWinWorkerMaxBackoff     = 5 * time.Second
)

// WorkerProcess abstracts a persistent newline-delimited JSON worker process for testing.
type WorkerProcess interface {
	Stdin() io.WriteCloser
	Stdout() io.ReadCloser
	Kill() error
	Wait() error
}

// WinWorkerFactory spawns a WorkerProcess for the given binary and arguments.
type WinWorkerFactory func(file string, args []string) (WorkerProcess, error)

type execWorkerProcess struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout io.ReadCloser
}

func (p *execWorkerProcess) Stdin() io.WriteCloser { return p.stdin }
func (p *execWorkerProcess) Stdout() io.ReadCloser { return p.stdout }
func (p *execWorkerProcess) Kill() error {
	if p.cmd != nil && p.cmd.Process != nil {
		return p.cmd.Process.Kill()
	}
	return nil
}
func (p *execWorkerProcess) Wait() error {
	if p.cmd != nil {
		return p.cmd.Wait()
	}
	return nil
}

func defaultWinWorkerFactory(file string, args []string) (WorkerProcess, error) {
	cmd := exec.Command(file, args...)
	configureHiddenProcess(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}
	cmd.Stderr = io.Discard
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return nil, err
	}
	return &execWorkerProcess{
		cmd:    cmd,
		stdin:  stdin,
		stdout: stdout,
	}, nil
}

var winWorkerScript = strings.Join([]string{
	"[Console]::InputEncoding = [System.Text.Encoding]::UTF8",
	"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
	"$abAudioReady = $false",
	"try { Add-Type -TypeDefinition @'\n" + winAudioCSharp + "\n'@; $abAudioReady = $true } catch {}",
	"$smtcReady = $false",
	"try { $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]; $smtcReady = $true } catch {}",
	"function Get-AbMediaState {",
	"  $st = \"stopped\"; $t = \"\"; $a = \"\"",
	"  if ($smtcReady) {",
	"    try {",
	"      $mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult()",
	"      $sess = if ($mgr) { $mgr.GetCurrentSession() } else { $null }",
	"      if ($sess) {",
	"        $info = $sess.GetPlaybackInfo()",
	"        $props = $sess.TryGetMediaPropertiesAsync().GetAwaiter().GetResult()",
	"        $st = if ($info) { [string]$info.PlaybackStatus } else { \"unknown\" }",
	"        $t = if ($props -and $props.Title) { ($props.Title -replace \"[`r`n`t]\", \" \") } else { \"\" }",
	"        $a = if ($props -and $props.Artist) { ($props.Artist -replace \"[`r`n`t]\", \" \") } else { \"\" }",
	"      }",
	"    } catch {}",
	"  }",
	"  return @{ status = $st; title = $t; artist = $a }",
	"}",
	"function Get-AbVolumeState {",
	"  $vol = $null; $muted = $null",
	"  if ($abAudioReady) {",
	"    try {",
	"      $raw = [AbAudio]::Get()",
	"      if ($raw) {",
	"        $parts = $raw.Split(\"`t\")",
	"        if ($parts.Length -ge 1) { $vol = [int]$parts[0] }",
	"        if ($parts.Length -ge 2) { $muted = ($parts[1].ToLower() -eq \"true\") }",
	"      }",
	"    } catch {}",
	"  }",
	"  return @{ volume = $vol; muted = $muted }",
	"}",
	"while (($line = [Console]::In.ReadLine()) -ne $null) {",
	"  if ([string]::IsNullOrWhiteSpace($line)) { continue }",
	"  $req = $null",
	"  try { $req = $line | ConvertFrom-Json } catch { [Console]::Out.WriteLine((@{ id = 0; ok = $false; code = \"INVALID_ARGUMENT\"; reason = \"invalid_json\"; message = \"Invalid worker request\" } | ConvertTo-Json -Compress)); [Console]::Out.Flush(); continue }",
	"  $id = if ($null -ne $req.id) { $req.id } else { 0 }",
	"  $op = [string]$req.op",
	"  if ($op -eq \"exit\") { break }",
	"  $resp = @{ id = $id; ok = $true }",
	"  try {",
	"    if ($op -eq \"state\") {",
	"      $m = Get-AbMediaState",
	"      $v = Get-AbVolumeState",
	"      $resp.status = $m.status; $resp.title = $m.title; $resp.artist = $m.artist",
	"      $resp.volume = $v.volume; $resp.muted = $v.muted",
	"    } elseif ($op -eq \"media_state\") {",
	"      $m = Get-AbMediaState",
	"      $resp.status = $m.status; $resp.title = $m.title; $resp.artist = $m.artist",
	"    } elseif ($op -eq \"volume_state\") {",
	"      $v = Get-AbVolumeState",
	"      $resp.volume = $v.volume; $resp.muted = $v.muted",
	"    } elseif ($op -eq \"media\") {",
	"      $methodMap = @{ play = \"TryPlayAsync\"; pause = \"TryPauseAsync\"; play_pause = \"TryTogglePlayPauseAsync\"; next = \"TrySkipNextAsync\"; previous = \"TrySkipPreviousAsync\" }",
	"      $method = $methodMap[[string]$req.action]",
	"      if (-not $method) {",
	"        $resp = @{ id = $id; ok = $false; code = \"INVALID_ARGUMENT\"; reason = \"invalid_action\"; message = \"Unsupported media command action\" }",
	"      } elseif (-not $smtcReady) {",
	"        $resp = @{ id = $id; ok = $false; code = \"CAPABILITY_UNAVAILABLE\"; reason = \"capability_unavailable\"; message = \"Media playback control is unavailable on this host\" }",
	"      } else {",
	"        $mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult()",
	"        $sess = if ($mgr) { $mgr.GetCurrentSession() } else { $null }",
	"        if (-not $sess) {",
	"          $resp = @{ id = $id; ok = $false; code = \"NO_ACTIVE_PLAYER\"; reason = \"no_active_player\"; message = \"No active media player found\" }",
	"        } else {",
	"          $null = $sess.$method().GetAwaiter().GetResult()",
	"        }",
	"      }",
	"    } elseif ($op -eq \"volume_set\") {",
	"      if (-not $abAudioReady) {",
	"        $resp = @{ id = $id; ok = $false; code = \"CAPABILITY_UNAVAILABLE\"; reason = \"capability_unavailable\"; message = \"Volume control is unavailable on this host\" }",
	"      } else {",
	"        [AbAudio]::SetVol([int]$req.volume)",
	"      }",
	"    } elseif ($op -eq \"volume_mute\") {",
	"      if (-not $abAudioReady) {",
	"        $resp = @{ id = $id; ok = $false; code = \"CAPABILITY_UNAVAILABLE\"; reason = \"capability_unavailable\"; message = \"Volume mute control is unavailable on this host\" }",
	"      } elseif ($null -eq $req.muted) {",
	"        [AbAudio]::ToggleMute()",
	"      } else {",
	"        [AbAudio]::SetMute([bool]$req.muted)",
	"      }",
	"    } else {",
	"      $resp = @{ id = $id; ok = $false; code = \"INVALID_ARGUMENT\"; reason = \"invalid_op\"; message = \"Unsupported worker operation\" }",
	"    }",
	"  } catch {",
	"    $resp = @{ id = $id; ok = $false; code = \"EXECUTION_FAILED\"; reason = \"execution_failed\"; message = $_.Exception.Message }",
	"  }",
	"  [Console]::Out.WriteLine(($resp | ConvertTo-Json -Compress))",
	"  [Console]::Out.Flush()",
	"}",
}, "\n")

// BuildWinWorkerSpec returns the PowerShell worker command specification.
func BuildWinWorkerSpec(binary string) CmdSpec {
	if binary == "" {
		binary = "powershell.exe"
	}
	return CmdSpec{
		File: binary,
		Args: []string{
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			winWorkerScript,
		},
	}
}

type winWorkerRequest struct {
	ID     int    `json:"id"`
	Op     string `json:"op"`
	Action string `json:"action,omitempty"`
	Volume *int   `json:"volume,omitempty"`
	Muted  *bool  `json:"muted,omitempty"`
}

type winWorkerResponse struct {
	ID      int    `json:"id"`
	OK      bool   `json:"ok"`
	Code    string `json:"code,omitempty"`
	Reason  string `json:"reason,omitempty"`
	Message string `json:"message,omitempty"`
	Status  string `json:"status,omitempty"`
	Title   string `json:"title,omitempty"`
	Artist  string `json:"artist,omitempty"`
	Volume  *int   `json:"volume,omitempty"`
	Muted   *bool  `json:"muted,omitempty"`
}

type winWorkerConfig struct {
	binary         string
	factory        WinWorkerFactory
	timeout        time.Duration
	now            func() time.Time
	initialBackoff time.Duration
	maxBackoff     time.Duration
}

type runningWinWorker struct {
	proc   WorkerProcess
	lines  chan string
	readCh chan error
	done   chan struct{}
}

type winWorkerManager struct {
	binary         string
	factory        WinWorkerFactory
	timeout        time.Duration
	now            func() time.Time
	initialBackoff time.Duration
	maxBackoff     time.Duration

	reqMu sync.Mutex // serializes requests over stdin/stdout

	mu                  sync.Mutex
	active              *runningWinWorker
	nextID              int
	consecutiveFailures int
	nextAllowedStart    time.Time
}

func newWinWorkerManager(cfg winWorkerConfig) *winWorkerManager {
	binary := cfg.binary
	if binary == "" {
		binary = "powershell.exe"
	}
	factory := cfg.factory
	if factory == nil {
		factory = defaultWinWorkerFactory
	}
	timeout := cfg.timeout
	if timeout <= 0 {
		timeout = DefaultCommandTimeout
	}
	nowFn := cfg.now
	if nowFn == nil {
		nowFn = time.Now
	}
	initBackoff := cfg.initialBackoff
	if initBackoff <= 0 {
		initBackoff = defaultWinWorkerInitialBackoff
	}
	maxBackoff := cfg.maxBackoff
	if maxBackoff <= 0 {
		maxBackoff = defaultWinWorkerMaxBackoff
	}
	return &winWorkerManager{
		binary:         binary,
		factory:        factory,
		timeout:        timeout,
		now:            nowFn,
		initialBackoff: initBackoff,
		maxBackoff:     maxBackoff,
		nextID:         1,
	}
}

func (m *winWorkerManager) IsRunning() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.active != nil
}

func (m *winWorkerManager) ensureStartedLocked() (*runningWinWorker, error) {
	if m.active != nil {
		return m.active, nil
	}
	spec := BuildWinWorkerSpec(m.binary)
	proc, err := m.factory(spec.File, spec.Args)
	if err != nil {
		m.recordFailureLocked()
		return nil, err
	}
	rw := &runningWinWorker{
		proc:   proc,
		lines:  make(chan string, 16),
		readCh: make(chan error, 1),
		done:   make(chan struct{}),
	}
	m.active = rw

	go func(w *runningWinWorker) {
		defer close(w.done)
		scanner := bufio.NewScanner(w.proc.Stdout())
		scanner.Buffer(make([]byte, 0, 64*1024), 512*1024)
		for scanner.Scan() {
			w.lines <- scanner.Text()
		}
		scanErr := scanner.Err()
		waitErr := w.proc.Wait()
		if scanErr != nil {
			w.readCh <- scanErr
		} else if waitErr != nil {
			w.readCh <- waitErr
		} else {
			w.readCh <- io.EOF
		}
		close(w.lines)
	}(rw)

	return rw, nil
}

func (m *winWorkerManager) recordFailureLocked() {
	m.consecutiveFailures++
	delay := m.initialBackoff
	for i := 1; i < m.consecutiveFailures && delay < m.maxBackoff; i++ {
		delay *= 2
		if delay > m.maxBackoff {
			delay = m.maxBackoff
		}
	}
	m.nextAllowedStart = m.now().Add(delay)
}

func (m *winWorkerManager) killAndDetach(w *runningWinWorker, recordFailure bool) {
	m.mu.Lock()
	if m.active == w {
		m.active = nil
		if recordFailure {
			m.recordFailureLocked()
		}
	}
	m.mu.Unlock()
	if w != nil && w.proc != nil {
		if stdin := w.proc.Stdin(); stdin != nil {
			_ = stdin.Close()
		}
		_ = w.proc.Kill()
	}
}

func (m *winWorkerManager) Stop() {
	m.mu.Lock()
	w := m.active
	m.active = nil
	m.consecutiveFailures = 0
	m.nextAllowedStart = time.Time{}
	m.mu.Unlock()

	if w == nil || w.proc == nil {
		return
	}
	if stdin := w.proc.Stdin(); stdin != nil {
		_, _ = io.WriteString(stdin, "{\"id\":0,\"op\":\"exit\"}\n")
		_ = stdin.Close()
	}
	select {
	case <-w.done:
		return
	case <-time.After(150 * time.Millisecond):
		_ = w.proc.Kill()
		<-w.done
	}
}

func (m *winWorkerManager) Send(ctx context.Context, req winWorkerRequest) (winWorkerResponse, error) {
	m.reqMu.Lock()
	defer m.reqMu.Unlock()

	reqCtx, cancel := context.WithTimeout(ctx, m.timeout)
	defer cancel()

	// Respect bounded backoff if a previous worker exited unexpectedly.
	m.mu.Lock()
	waitUntil := m.nextAllowedStart
	hasActive := m.active != nil
	m.mu.Unlock()
	if !hasActive && !waitUntil.IsZero() {
		if waitDur := waitUntil.Sub(m.now()); waitDur > 0 {
			timer := time.NewTimer(waitDur)
			select {
			case <-reqCtx.Done():
				timer.Stop()
				return winWorkerResponse{}, reqCtx.Err()
			case <-timer.C:
			}
		}
	}

	m.mu.Lock()
	w, err := m.ensureStartedLocked()
	if err != nil {
		m.mu.Unlock()
		return winWorkerResponse{}, err
	}
	id := m.nextID
	m.nextID++
	m.mu.Unlock()

	req.ID = id
	raw, err := json.Marshal(req)
	if err != nil {
		return winWorkerResponse{}, err
	}
	raw = append(raw, '\n')

	if _, err := w.proc.Stdin().Write(raw); err != nil {
		m.killAndDetach(w, true)
		return winWorkerResponse{}, err
	}

	for {
		select {
		case <-reqCtx.Done():
			// Recycle hung worker on timeout/cancellation without triggering crash backoff.
			m.killAndDetach(w, false)
			return winWorkerResponse{}, reqCtx.Err()
		case line, ok := <-w.lines:
			if !ok {
				var exitErr error
				select {
				case exitErr = <-w.readCh:
				default:
					exitErr = errors.New("windows media worker exited unexpectedly")
				}
				m.killAndDetach(w, true)
				return winWorkerResponse{}, fmt.Errorf("windows media worker exited: %w", exitErr)
			}
			trimmed := strings.TrimSpace(line)
			if !strings.HasPrefix(trimmed, "{") {
				continue
			}
			var resp winWorkerResponse
			if err := json.Unmarshal([]byte(trimmed), &resp); err != nil {
				continue
			}
			if resp.ID != 0 && resp.ID != id {
				continue
			}
			m.mu.Lock()
			m.consecutiveFailures = 0
			m.nextAllowedStart = time.Time{}
			m.mu.Unlock()
			return resp, nil
		}
	}
}
