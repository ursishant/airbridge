package osmedia

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestClampVolumeAndActions(t *testing.T) {
	cases := []struct {
		in   float64
		want int
		ok   bool
	}{
		{0, 0, true},
		{100, 100, true},
		{42.6, 43, true},
		{-25, 0, true},
		{150, 100, true},
		{math.NaN(), 0, false},
		{math.Inf(1), 0, false},
	}
	for _, tc := range cases {
		got, ok := ClampVolume(tc.in)
		if ok != tc.ok || got != tc.want {
			t.Fatalf("ClampVolume(%v) = (%d, %v), want (%d, %v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}

	for _, valid := range []string{"play", " PAUSE ", "play_pause", "next", "previous"} {
		if _, ok := NormalizeMediaAction(valid); !ok {
			t.Fatalf("expected action %q to be valid", valid)
		}
	}
	for _, invalid := range []string{"", "stop", "play; rm -rf /"} {
		if _, ok := NormalizeMediaAction(invalid); ok {
			t.Fatalf("expected action %q to be invalid", invalid)
		}
	}
}

func TestProbeCapabilitiesLinuxPartial(t *testing.T) {
	onlyVol := ProbeCapabilities("linux", func(bin string) (string, error) {
		if bin == "pactl" {
			return "/usr/bin/pactl", nil
		}
		return "", errors.New("not found")
	})
	if onlyVol.Media || !onlyVol.Volume || onlyVol.Platform != "linux" {
		t.Fatalf("unexpected onlyVol capabilities: %+v", onlyVol)
	}

	none := ProbeCapabilities("linux", func(string) (string, error) {
		return "", errors.New("not found")
	})
	if none.Media || none.Volume {
		t.Fatalf("expected both false when missing binaries: %+v", none)
	}
}

func TestBuildArgsCrossPlatform(t *testing.T) {
	macPlay, ok := BuildMediaCommandArgs("darwin", "play_pause")
	if !ok || macPlay.File != "osascript" || !strings.Contains(macPlay.Args[1], "playpause") {
		t.Fatalf("unexpected macOS play_pause spec: %+v", macPlay)
	}
	macVol, ok := BuildVolumeSetArgs("darwin", 120)
	if !ok || macVol.File != "osascript" || macVol.Args[1] != "set volume output volume 100" {
		t.Fatalf("unexpected macOS volume spec: %+v", macVol)
	}

	linPlay, ok := BuildMediaCommandArgs("linux", "play_pause")
	if !ok || linPlay.File != "playerctl" || linPlay.Args[0] != "play-pause" {
		t.Fatalf("unexpected Linux play_pause spec: %+v", linPlay)
	}
	linVol, ok := BuildVolumeSetArgs("linux", -5)
	if !ok || linVol.File != "pactl" || linVol.Args[2] != "0%" {
		t.Fatalf("unexpected Linux volume spec: %+v", linVol)
	}
	linToggle, ok := BuildVolumeMuteArgs("linux", nil)
	if !ok || linToggle.File != "pactl" || linToggle.Args[2] != "toggle" {
		t.Fatalf("unexpected Linux toggle mute spec: %+v", linToggle)
	}

	winNext, ok := BuildMediaCommandArgs("windows", "next")
	if !ok || winNext.File != "powershell.exe" || !strings.Contains(winNext.Args[5], "TrySkipNextAsync") {
		t.Fatalf("unexpected Windows next spec: %+v", winNext)
	}
	winVol, ok := BuildVolumeSetArgs("windows", 73)
	if !ok || winVol.File != "powershell.exe" || !strings.Contains(winVol.Args[5], "SetVol(73)") {
		t.Fatalf("unexpected Windows volume spec: %+v", winVol)
	}
	mutedTrue := true
	winMute, ok := BuildVolumeMuteArgs("windows", &mutedTrue)
	if !ok || winMute.File != "powershell.exe" || !strings.Contains(winMute.Args[5], "SetMute($true)") {
		t.Fatalf("unexpected Windows mute spec: %+v", winMute)
	}
}

func TestParsersAndControllerDegradation(t *testing.T) {
	st, title, artist := ParseMediaStateOutput("Playing\tBohemian Rhapsody\tQueen\n")
	if st != "playing" || title != "Bohemian Rhapsody" || artist != "Queen" {
		t.Fatalf("unexpected parsed media: %q %q %q", st, title, artist)
	}
	if v := ParsePactlVolumeOutput("Volume: front-left: 42598 /  65% / -11.23 dB"); v == nil || *v != 65 {
		t.Fatalf("unexpected pactl volume: %v", v)
	}
	if m := ParsePactlMuteOutput("Mute: yes\n"); m == nil || !*m {
		t.Fatalf("unexpected pactl mute: %v", m)
	}

	ctrl := New(Config{
		GOOS: "linux",
		LookPath: func(bin string) (string, error) {
			if bin == "pactl" {
				return "/usr/bin/pactl", nil
			}
			return "", errors.New("missing")
		},
		Runner: func(_ context.Context, file string, args ...string) (string, error) {
			if file == "pactl" && args[0] == "get-sink-volume" {
				return "Volume: front-left: 32768 /  50% / -18 dB\n", nil
			}
			if file == "pactl" && args[0] == "get-sink-mute" {
				return "Mute: no\n", nil
			}
			return "", nil
		},
	})

	if _, cmdErr := ctrl.ExecuteMediaCommand(context.Background(), "play"); cmdErr == nil || cmdErr.Code != "CAPABILITY_UNAVAILABLE" {
		t.Fatalf("expected CAPABILITY_UNAVAILABLE for missing playerctl, got %+v", cmdErr)
	}
	res, cmdErr := ctrl.SetVolume(context.Background(), 50)
	if cmdErr != nil {
		t.Fatalf("unexpected SetVolume error: %+v", cmdErr)
	}
	if res.Volume == nil || *res.Volume != 50 || res.Muted == nil || *res.Muted {
		t.Fatalf("unexpected volume state: %+v", res)
	}
}

func TestPollerEnforcesMinInterval(t *testing.T) {
	poller := NewPoller(PollerConfig{
		PollInterval: 200 * time.Millisecond,
	})
	if poller.EffectiveInterval() != MinPollInterval {
		t.Fatalf("expected clamped poll interval %v, got %v", MinPollInterval, poller.EffectiveInterval())
	}
}

type mockWorkerProc struct {
	stdinR  *io.PipeReader
	stdinW  *io.PipeWriter
	stdoutR *io.PipeReader
	stdoutW *io.PipeWriter
	done    chan struct{}

	mu       sync.Mutex
	killed   bool
	exitSeen bool
}

func newMockWorkerProc(handler func(req winWorkerRequest) (winWorkerResponse, bool)) *mockWorkerProc {
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	p := &mockWorkerProc{
		stdinR:  stdinR,
		stdinW:  stdinW,
		stdoutR: stdoutR,
		stdoutW: stdoutW,
		done:    make(chan struct{}),
	}
	go func() {
		defer close(p.done)
		defer stdoutW.Close()
		sc := bufio.NewScanner(stdinR)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if line == "" {
				continue
			}
			var req winWorkerRequest
			if err := json.Unmarshal([]byte(line), &req); err != nil {
				continue
			}
			if req.Op == "exit" {
				p.mu.Lock()
				p.exitSeen = true
				p.mu.Unlock()
				return
			}
			resp, respond := handler(req)
			if !respond {
				// Hang until killed/closed.
				<-p.done
				return
			}
			resp.ID = req.ID
			raw, _ := json.Marshal(resp)
			_, _ = stdoutW.Write(append(raw, '\n'))
		}
	}()
	return p
}

func (p *mockWorkerProc) Stdin() io.WriteCloser { return p.stdinW }
func (p *mockWorkerProc) Stdout() io.ReadCloser { return p.stdoutR }
func (p *mockWorkerProc) Kill() error {
	p.mu.Lock()
	p.killed = true
	p.mu.Unlock()
	_ = p.stdinR.Close()
	_ = p.stdoutW.Close()
	return nil
}
func (p *mockWorkerProc) Wait() error {
	<-p.done
	return nil
}

func TestWindowsWorkerReuseTimeoutRecycleAndStop(t *testing.T) {
	var mu sync.Mutex
	var spawns []*mockWorkerProc
	var hangNext atomic.Bool
	status := "playing"
	title := "Initial Song"
	artist := "Initial Artist"
	volume := 45
	muted := false

	ctrl := New(Config{
		GOOS: "windows",
		LookPath: func(bin string) (string, error) {
			if bin == "powershell.exe" {
				return `C:\Windows\powershell.exe`, nil
			}
			return "", errors.New("not found")
		},
		Timeout:                 80 * time.Millisecond,
		WinWorkerInitialBackoff: 10 * time.Millisecond,
		WinWorkerMaxBackoff:     40 * time.Millisecond,
		WinWorkerFactory: func(file string, args []string) (WorkerProcess, error) {
			if file != "powershell.exe" {
				t.Errorf("expected powershell.exe, got %q", file)
			}
			if len(args) < 6 || !strings.Contains(args[5], "Add-Type -TypeDefinition") || !strings.Contains(args[5], "GlobalSystemMediaTransportControlsSessionManager") {
				t.Errorf("unexpected worker args: %v", args)
			}
			proc := newMockWorkerProc(func(req winWorkerRequest) (winWorkerResponse, bool) {
				if hangNext.CompareAndSwap(true, false) {
					return winWorkerResponse{}, false
				}
				mu.Lock()
				defer mu.Unlock()
				switch req.Op {
				case "state":
					v := volume
					m := muted
					return winWorkerResponse{
						OK:     true,
						Status: status,
						Title:  title,
						Artist: artist,
						Volume: &v,
						Muted:  &m,
					}, true
				case "media":
					if req.Action == "pause" {
						status = "paused"
					}
					return winWorkerResponse{OK: true}, true
				case "volume_set":
					if req.Volume != nil {
						volume = *req.Volume
					}
					return winWorkerResponse{OK: true}, true
				case "volume_mute":
					if req.Muted == nil {
						muted = !muted
					} else {
						muted = *req.Muted
					}
					return winWorkerResponse{OK: true}, true
				default:
					return winWorkerResponse{OK: false, Code: "INVALID_ARGUMENT"}, true
				}
			})
			mu.Lock()
			spawns = append(spawns, proc)
			mu.Unlock()
			return proc, nil
		},
	})
	defer ctrl.Stop()

	// Multiple polls and commands reuse one worker without respawning.
	st1 := ctrl.ReadState(context.Background(), true)
	if st1.Status != "playing" || st1.Title != "Initial Song" || st1.Volume == nil || *st1.Volume != 45 {
		t.Fatalf("unexpected initial worker state: %+v", st1)
	}
	if !ctrl.HasRunningWorker() {
		t.Fatal("expected worker to be running after first ReadState")
	}

	st2, cmdErr := ctrl.ExecuteMediaCommand(context.Background(), "pause")
	if cmdErr != nil || st2.Status != "paused" {
		t.Fatalf("unexpected pause result: state=%+v err=%+v", st2, cmdErr)
	}

	st3, cmdErr := ctrl.SetVolume(context.Background(), 80)
	if cmdErr != nil || st3.Volume == nil || *st3.Volume != 80 {
		t.Fatalf("unexpected SetVolume result: state=%+v err=%+v", st3, cmdErr)
	}

	mTrue := true
	st4, cmdErr := ctrl.SetMute(context.Background(), &mTrue)
	if cmdErr != nil || st4.Muted == nil || !*st4.Muted {
		t.Fatalf("unexpected SetMute result: state=%+v err=%+v", st4, cmdErr)
	}

	mu.Lock()
	if len(spawns) != 1 {
		t.Fatalf("expected exactly 1 worker spawn across calls, got %d", len(spawns))
	}
	firstProc := spawns[0]
	mu.Unlock()

	// Hung request times out, kills worker, and next call recycles into a fresh worker.
	hangNext.Store(true)
	_, cmdErr = ctrl.ExecuteMediaCommand(context.Background(), "play")
	if cmdErr == nil || cmdErr.Code != "EXECUTION_FAILED" {
		t.Fatalf("expected EXECUTION_FAILED on hung worker timeout, got %+v", cmdErr)
	}
	firstProc.mu.Lock()
	wasKilled := firstProc.killed
	firstProc.mu.Unlock()
	if !wasKilled {
		t.Fatal("expected hung worker process to be killed on timeout")
	}

	st5 := ctrl.ReadState(context.Background(), true)
	if st5.Volume == nil || *st5.Volume != 80 {
		t.Fatalf("expected recycled worker to serve state, got %+v", st5)
	}
	mu.Lock()
	if len(spawns) != 2 {
		t.Fatalf("expected 2 spawns after timeout recycle, got %d", len(spawns))
	}
	secondProc := spawns[1]
	mu.Unlock()

	// Stop exits worker cleanly.
	ctrl.Stop()
	if ctrl.HasRunningWorker() {
		t.Fatal("expected no running worker after Stop()")
	}
	secondProc.mu.Lock()
	exitSeen := secondProc.exitSeen
	secondProc.mu.Unlock()
	if !exitSeen {
		t.Fatal("expected Stop() to send exit command to worker")
	}
}

func TestPollerStopsWindowsWorkerWhenIdleOrDisabled(t *testing.T) {
	var enabled atomic.Bool
	var clients atomic.Bool
	enabled.Store(true)
	clients.Store(true)

	polled := make(chan struct{}, 4)
	ctrl := New(Config{
		GOOS: "windows",
		LookPath: func(bin string) (string, error) {
			if bin == "powershell.exe" {
				return `C:\Windows\powershell.exe`, nil
			}
			return "", errors.New("not found")
		},
		WinWorkerFactory: func(file string, args []string) (WorkerProcess, error) {
			return newMockWorkerProc(func(req winWorkerRequest) (winWorkerResponse, bool) {
				v := 50
				m := false
				return winWorkerResponse{
					OK:     true,
					Status: "playing",
					Title:  "Song",
					Artist: "Artist",
					Volume: &v,
					Muted:  &m,
				}, true
			}), nil
		},
	})

	poller := NewPoller(PollerConfig{
		Controller: ctrl,
		IsEnabled:  enabled.Load,
		HasClients: clients.Load,
		OnUpdate: func(MediaState) {
			select {
			case polled <- struct{}{}:
			default:
			}
		},
	})

	poller.Start(context.Background())
	defer poller.Stop()

	select {
	case <-polled:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial poller tick")
	}
	if !ctrl.HasRunningWorker() {
		t.Fatal("expected worker to be running while enabled with clients")
	}

	// Disconnect all clients -> worker shuts down automatically.
	clients.Store(false)
	poller.NotifyStateChanged()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && ctrl.HasRunningWorker() {
		time.Sleep(10 * time.Millisecond)
	}
	if ctrl.HasRunningWorker() {
		t.Fatal("expected worker to shut down when no clients remain connected")
	}
}

func TestMacOSNowPlayingAndActivePlayerFirstFallback(t *testing.T) {
	st, title, artist, active := ParseNowPlayingStateOutput("1\nBrowser Track\nSafari\n")
	if !active || st != "playing" || title != "Browser Track" || artist != "Safari" {
		t.Fatalf("unexpected parsed nowplaying output: %q %q %q active=%v", st, title, artist, active)
	}
	st, title, artist, active = ParseNowPlayingStateOutput("null\nnull\nnull\n")
	if active || st != "stopped" || title != "" || artist != "" {
		t.Fatalf("expected idle nowplaying output, got %q %q %q active=%v", st, title, artist, active)
	}

	var calls []string
	ctrl := New(Config{
		GOOS: "darwin",
		LookPath: func(bin string) (string, error) {
			if bin == "nowplaying-cli" || bin == "osascript" {
				return "/usr/local/bin/" + bin, nil
			}
			return "", errors.New("not found")
		},
		Runner: func(_ context.Context, file string, args ...string) (string, error) {
			calls = append(calls, file+":"+strings.Join(args, " "))
			if file == "nowplaying-cli" && len(args) > 0 && args[0] == "get" {
				return "1\nBrowser Track\nSafari\n", nil
			}
			if file == "nowplaying-cli" && len(args) > 0 && args[0] == "togglePlayPause" {
				return "", nil
			}
			if file == "osascript" && len(args) > 1 && strings.Contains(args[1], "volume settings") {
				return "55\tfalse\n", nil
			}
			return "", nil
		},
	})

	nextState, cmdErr := ctrl.ExecuteMediaCommand(context.Background(), "play_pause")
	if cmdErr != nil {
		t.Fatalf("unexpected macOS nowplaying-cli command error: %+v", cmdErr)
	}
	if nextState.Title != "Browser Track" || nextState.Status != "playing" {
		t.Fatalf("unexpected macOS nowplaying-cli state: %+v", nextState)
	}
	usedNowPlaying := false
	usedOsascriptMedia := false
	for _, c := range calls {
		if strings.HasPrefix(c, "nowplaying-cli:togglePlayPause") {
			usedNowPlaying = true
		}
		if strings.HasPrefix(c, "osascript:") && strings.Contains(c, "playpause") {
			usedOsascriptMedia = true
		}
	}
	if !usedNowPlaying || usedOsascriptMedia {
		t.Fatalf("expected nowplaying-cli routing without osascript media fallback; calls=%v", calls)
	}

	// Verify AppleScript fallback prioritizes playing before paused across Spotify and Music.
	stateSpec, ok := BuildMediaStateArgs("darwin")
	if !ok {
		t.Fatal("expected darwin media state spec")
	}
	playIdx := strings.Index(stateSpec.Args[1], `if st is "playing" then`)
	pausedIdx := strings.Index(stateSpec.Args[1], `else if st is "paused" then`)
	if playIdx <= 0 || pausedIdx <= playIdx || !strings.Contains(stateSpec.Args[1], `if bestRank < 3 and application "Music" is running`) {
		t.Fatalf("unexpected macOS state script priority: %s", stateSpec.Args[1])
	}

	cmdSpec, ok := BuildMediaCommandArgs("darwin", "play_pause")
	if !ok {
		t.Fatal("expected darwin media command spec")
	}
	musicPlayingIdx := strings.Index(cmdSpec.Args[1], `if targetApp is "" and application "Music" is running then`)
	spotifyPausedIdx := strings.Index(cmdSpec.Args[1], `if (player state as string) is "paused" then set targetApp to "Spotify"`)
	if musicPlayingIdx <= 0 || spotifyPausedIdx <= musicPlayingIdx || !strings.Contains(cmdSpec.Args[1], `error "NO_ACTIVE_PLAYER"`) {
		t.Fatalf("unexpected macOS transport script priority: %s", cmdSpec.Args[1])
	}
}

func TestNoActivePlayerCrossPlatform(t *testing.T) {
	// 1. macOS AppleScript idle
	macCtrl := New(Config{
		GOOS: "darwin",
		LookPath: func(bin string) (string, error) {
			if bin == "osascript" {
				return "/usr/bin/osascript", nil
			}
			return "", errors.New("not found")
		},
		Runner: func(_ context.Context, _ string, _ ...string) (string, error) {
			return "", &exec.ExitError{Stderr: []byte("execution error: NO_ACTIVE_PLAYER (1001)\n")}
		},
	})
	if _, err := macCtrl.ExecuteMediaCommand(context.Background(), "play"); err == nil || err.Code != "NO_ACTIVE_PLAYER" || err.Reason != "no_active_player" {
		t.Fatalf("expected NO_ACTIVE_PLAYER on idle macOS, got %+v", err)
	}

	// 2. macOS nowplaying-cli idle (without osascript)
	macNpCtrl := New(Config{
		GOOS: "darwin",
		LookPath: func(bin string) (string, error) {
			if bin == "nowplaying-cli" {
				return "/usr/local/bin/nowplaying-cli", nil
			}
			return "", errors.New("not found")
		},
		Runner: func(_ context.Context, _ string, _ ...string) (string, error) {
			return "null\nnull\nnull\n", nil
		},
	})
	if _, err := macNpCtrl.ExecuteMediaCommand(context.Background(), "next"); err == nil || err.Code != "NO_ACTIVE_PLAYER" || err.Reason != "no_active_player" {
		t.Fatalf("expected NO_ACTIVE_PLAYER on idle macOS nowplaying-cli, got %+v", err)
	}

	// 3. Windows persistent worker when $sess is null
	winCtrl := New(Config{
		GOOS: "windows",
		LookPath: func(bin string) (string, error) {
			if bin == "powershell.exe" {
				return `C:\Windows\powershell.exe`, nil
			}
			return "", errors.New("not found")
		},
		WinWorkerFactory: func(_ string, _ []string) (WorkerProcess, error) {
			return newMockWorkerProc(func(_ winWorkerRequest) (winWorkerResponse, bool) {
				return winWorkerResponse{
					OK:      false,
					Code:    "NO_ACTIVE_PLAYER",
					Reason:  "no_active_player",
					Message: "No active media player found",
				}, true
			}), nil
		},
	})
	defer winCtrl.Stop()
	if _, err := winCtrl.ExecuteMediaCommand(context.Background(), "play_pause"); err == nil || err.Code != "NO_ACTIVE_PLAYER" || err.Reason != "no_active_player" {
		t.Fatalf("expected NO_ACTIVE_PLAYER on idle Windows worker, got %+v", err)
	}

	// 4. Linux playerctl when no players are found
	linuxCtrl := New(Config{
		GOOS: "linux",
		LookPath: func(bin string) (string, error) {
			if bin == "playerctl" {
				return "/usr/bin/playerctl", nil
			}
			return "", errors.New("not found")
		},
		Runner: func(_ context.Context, _ string, _ ...string) (string, error) {
			return "", &exec.ExitError{Stderr: []byte("No players found\n")}
		},
	})
	if _, err := linuxCtrl.ExecuteMediaCommand(context.Background(), "play"); err == nil || err.Code != "NO_ACTIVE_PLAYER" || err.Reason != "no_active_player" {
		t.Fatalf("expected NO_ACTIVE_PLAYER on idle Linux playerctl, got %+v", err)
	}
}

func TestControllerMutationCapabilityUnavailableAndValidation(t *testing.T) {
	ctrl := New(Config{
		GOOS: "linux",
		LookPath: func(string) (string, error) {
			return "", errors.New("missing")
		},
	})

	if _, cmdErr := ctrl.ExecuteMediaCommand(context.Background(), "invalid"); cmdErr == nil ||
		cmdErr.Code != "INVALID_ARGUMENT" ||
		cmdErr.Reason != "invalid_action" ||
		cmdErr.Message != "Unsupported media command action" {
		t.Fatalf("expected INVALID_ARGUMENT before capability check for media command, got %+v", cmdErr)
	}
	if _, cmdErr := ctrl.SetVolume(context.Background(), math.NaN()); cmdErr == nil ||
		cmdErr.Code != "INVALID_ARGUMENT" ||
		cmdErr.Reason != "invalid_volume" ||
		cmdErr.Message != "Volume must be a number between 0 and 100" {
		t.Fatalf("expected INVALID_ARGUMENT before capability check for volume, got %+v", cmdErr)
	}

	if _, cmdErr := ctrl.ExecuteMediaCommand(context.Background(), "play"); cmdErr == nil ||
		cmdErr.Code != "CAPABILITY_UNAVAILABLE" ||
		cmdErr.Reason != "capability_unavailable" ||
		cmdErr.Message != "Media playback control is unavailable on this host" {
		t.Fatalf("unexpected ExecuteMediaCommand unavailable error: %+v", cmdErr)
	}
	if _, cmdErr := ctrl.SetVolume(context.Background(), 40); cmdErr == nil ||
		cmdErr.Code != "CAPABILITY_UNAVAILABLE" ||
		cmdErr.Reason != "capability_unavailable" ||
		cmdErr.Message != "Volume control is unavailable on this host" {
		t.Fatalf("unexpected SetVolume unavailable error: %+v", cmdErr)
	}
	if _, cmdErr := ctrl.SetMute(context.Background(), nil); cmdErr == nil ||
		cmdErr.Code != "CAPABILITY_UNAVAILABLE" ||
		cmdErr.Reason != "capability_unavailable" ||
		cmdErr.Message != "Volume mute control is unavailable on this host" {
		t.Fatalf("unexpected SetMute unavailable error: %+v", cmdErr)
	}
}

func TestControllerMutationExecutionFailed(t *testing.T) {
	calls := 0
	ctrl := New(Config{
		GOOS: "linux",
		LookPath: func(bin string) (string, error) {
			return "/usr/bin/" + bin, nil
		},
		Timeout: 2 * time.Second,
		Runner: func(ctx context.Context, _ string, _ ...string) (string, error) {
			calls++
			if _, ok := ctx.Deadline(); !ok {
				t.Errorf("expected runner context to have timeout deadline")
			}
			return "", errors.New("runner failed")
		},
	})

	if _, cmdErr := ctrl.ExecuteMediaCommand(context.Background(), "play"); cmdErr == nil ||
		cmdErr.Code != "EXECUTION_FAILED" ||
		cmdErr.Reason != "execution_failed" ||
		cmdErr.Message != "Failed to execute host media command" {
		t.Fatalf("unexpected ExecuteMediaCommand execution error: %+v", cmdErr)
	}
	if _, cmdErr := ctrl.SetVolume(context.Background(), 40); cmdErr == nil ||
		cmdErr.Code != "EXECUTION_FAILED" ||
		cmdErr.Reason != "execution_failed" ||
		cmdErr.Message != "Failed to update host volume" {
		t.Fatalf("unexpected SetVolume execution error: %+v", cmdErr)
	}
	muted := true
	if _, cmdErr := ctrl.SetMute(context.Background(), &muted); cmdErr == nil ||
		cmdErr.Code != "EXECUTION_FAILED" ||
		cmdErr.Reason != "execution_failed" ||
		cmdErr.Message != "Failed to toggle host mute" {
		t.Fatalf("unexpected SetMute execution error: %+v", cmdErr)
	}
	if calls != 3 {
		t.Fatalf("expected 3 runner invocations, got %d", calls)
	}
}

func TestBuildWindowsStateSpecs(t *testing.T) {
	wantFlags := []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"}

	assertPowerShellSpec := func(t *testing.T, spec CmdSpec) {
		t.Helper()
		if spec.File != "powershell.exe" {
			t.Fatalf("expected powershell.exe, got %q", spec.File)
		}
		if len(spec.Args) != len(wantFlags)+1 {
			t.Fatalf("expected %d args, got %d: %+v", len(wantFlags)+1, len(spec.Args), spec.Args)
		}
		for i, flag := range wantFlags {
			if spec.Args[i] != flag {
				t.Fatalf("arg[%d] = %q, want %q", i, spec.Args[i], flag)
			}
		}
	}

	mediaSpec, ok := BuildMediaStateArgs("windows")
	if !ok {
		t.Fatalf("expected BuildMediaStateArgs(windows) to succeed")
	}
	assertPowerShellSpec(t, mediaSpec)
	if mediaSpec.Args[5] != winMediaStateScript {
		t.Fatalf("unexpected Windows media state script: %q", mediaSpec.Args[5])
	}

	volSpecs := BuildVolumeStateArgs("windows")
	if len(volSpecs) != 1 {
		t.Fatalf("expected 1 Windows volume state spec, got %d", len(volSpecs))
	}
	assertPowerShellSpec(t, volSpecs[0])
	if !strings.Contains(volSpecs[0].Args[5], "Write-Output ([AbAudio]::Get())") {
		t.Fatalf("unexpected Windows volume state script: %q", volSpecs[0].Args[5])
	}
}

func TestBuildMacMediaStateScript(t *testing.T) {
	spec, ok := BuildMediaStateArgs("darwin")
	if !ok || spec.File != "osascript" || len(spec.Args) != 2 || spec.Args[0] != "-e" {
		t.Fatalf("unexpected macOS media state spec: %+v", spec)
	}

	for _, needle := range []string{
		`set bestRank to 0`,
		`if application "Spotify" is running then`,
		`if bestRank < 3 and application "Music" is running then`,
		`if st is "playing" then`,
		`else if st is "paused" then`,
		`return bestLine`,
	} {
		if !strings.Contains(spec.Args[1], needle) {
			t.Fatalf("macOS media state script missing %q:\n%s", needle, spec.Args[1])
		}
	}
}
