'use strict';

const { EventEmitter } = require('node:events');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  MIN_POLL_INTERVAL_MS,
  clampVolume,
  normalizeMediaAction,
  probeOsMediaCapabilities,
  buildMediaCommandArgs,
  buildNowPlayingCommandArgs,
  buildNowPlayingStateArgs,
  buildVolumeSetArgs,
  buildVolumeMuteArgs,
  buildMediaStateArgs,
  buildVolumeStateArgs,
  parseMediaStateOutput,
  parseNowPlayingStateOutput,
  parseTabVolumeOutput,
  parsePactlVolumeOutput,
  parsePactlMuteOutput,
  createOsMediaController,
  createOsMediaPoller,
} = require('../lib/osMedia');

describe('osMedia helpers and OS adapter argument formatting', () => {
  it('clamps numeric volume inputs to 0..100 integers and rejects non-numbers', () => {
    assert.equal(clampVolume(0), 0);
    assert.equal(clampVolume(100), 100);
    assert.equal(clampVolume(42.6), 43);
    assert.equal(clampVolume(-15), 0);
    assert.equal(clampVolume(180), 100);
    assert.equal(clampVolume('50'), null);
    assert.equal(clampVolume(NaN), null);
    assert.equal(clampVolume(Infinity), null);
    assert.equal(clampVolume(null), null);
  });

  it('validates allowlisted media actions only', () => {
    assert.equal(normalizeMediaAction('play'), 'play');
    assert.equal(normalizeMediaAction(' PAUSE '), 'pause');
    assert.equal(normalizeMediaAction('play_pause'), 'play_pause');
    assert.equal(normalizeMediaAction('next'), 'next');
    assert.equal(normalizeMediaAction('previous'), 'previous');
    assert.equal(normalizeMediaAction('stop; rm -rf /'), null);
    assert.equal(normalizeMediaAction(''), null);
    assert.equal(normalizeMediaAction(123), null);
  });

  it('probes partial Linux capabilities cleanly when binaries are missing', () => {
    const onlyVolume = probeOsMediaCapabilities({
      platform: 'linux',
      whichSync: (bin) => (bin === 'pactl' ? '/usr/bin/pactl' : null),
    });
    assert.deepEqual(onlyVolume, {
      media: false,
      volume: true,
      platform: 'linux',
    });

    const onlyMedia = probeOsMediaCapabilities({
      platform: 'linux',
      whichSync: (bin) => (bin === 'playerctl' ? '/usr/bin/playerctl' : null),
    });
    assert.deepEqual(onlyMedia, {
      media: true,
      volume: false,
      platform: 'linux',
    });

    const none = probeOsMediaCapabilities({
      platform: 'linux',
      whichSync: () => null,
    });
    assert.deepEqual(none, {
      media: false,
      volume: false,
      platform: 'linux',
    });

    const unsupported = probeOsMediaCapabilities({
      platform: 'freebsd',
      whichSync: () => '/usr/bin/anything',
    });
    assert.deepEqual(unsupported, {
      media: false,
      volume: false,
      platform: 'freebsd',
    });
  });

  it('builds safe fixed allowlisted args for macOS, Linux, and Windows', () => {
    // macOS
    const macPlay = buildMediaCommandArgs('darwin', 'play_pause');
    assert.equal(macPlay.file, 'osascript');
    assert.equal(macPlay.args[0], '-e');
    assert.match(macPlay.args[1], /playpause/);

    const macVol = buildVolumeSetArgs('darwin', 140);
    assert.deepEqual(macVol, {
      file: 'osascript',
      args: ['-e', 'set volume output volume 100'],
    });

    const macMute = buildVolumeMuteArgs('darwin', true);
    assert.deepEqual(macMute, {
      file: 'osascript',
      args: ['-e', 'set volume output muted true'],
    });

    const macToggle = buildVolumeMuteArgs('darwin', null);
    assert.equal(macToggle.file, 'osascript');
    assert.match(macToggle.args[1], /not \(output muted/);

    // Linux
    assert.deepEqual(buildMediaCommandArgs('linux', 'play_pause'), {
      file: 'playerctl',
      args: ['play-pause'],
    });
    assert.deepEqual(buildMediaCommandArgs('linux', 'next'), {
      file: 'playerctl',
      args: ['next'],
    });
    assert.deepEqual(buildVolumeSetArgs('linux', -10), {
      file: 'pactl',
      args: ['set-sink-volume', '@DEFAULT_SINK@', '0%'],
    });
    assert.deepEqual(buildVolumeMuteArgs('linux', false), {
      file: 'pactl',
      args: ['set-sink-mute', '@DEFAULT_SINK@', '0'],
    });
    assert.deepEqual(buildVolumeMuteArgs('linux', null), {
      file: 'pactl',
      args: ['set-sink-mute', '@DEFAULT_SINK@', 'toggle'],
    });

    // Windows
    const winNext = buildMediaCommandArgs('win32', 'next');
    assert.equal(winNext.file, 'powershell.exe');
    assert.equal(winNext.args[0], '-NoProfile');
    assert.match(winNext.args[5], /TrySkipNextAsync/);

    const winVol = buildVolumeSetArgs('win32', 73);
    assert.equal(winVol.file, 'powershell.exe');
    assert.match(winVol.args[5], /SetVol\(73\)/);

    const winMute = buildVolumeMuteArgs('win32', true);
    assert.equal(winMute.file, 'powershell.exe');
    assert.match(winMute.args[5], /SetMute\(\$true\)/);

    // State commands
    assert.equal(buildMediaStateArgs('linux').file, 'playerctl');
    assert.equal(buildVolumeStateArgs('linux').length, 2);
    assert.equal(buildVolumeStateArgs('darwin').length, 1);
    assert.equal(buildVolumeStateArgs('win32').length, 1);
  });

  it('builds exact macOS AppleScript transport and state scripts', () => {
    const expectedActions = {
      play: 'play',
      pause: 'pause',
      play_pause: 'playpause',
      next: 'next track',
      previous: 'previous track',
    };

    for (const [action, verb] of Object.entries(expectedActions)) {
      const cmd = buildMediaCommandArgs('darwin', action);
      assert.equal(cmd.file, 'osascript');
      assert.equal(cmd.args.length, 2);
      assert.equal(cmd.args[0], '-e');
      assert.match(cmd.args[1], /if \(player state as string\) is "playing"/);
      assert.match(cmd.args[1], /if \(player state as string\) is "paused"/);
      assert.match(
        cmd.args[1],
        new RegExp(`tell application "Spotify" to ${verb}`),
      );
      assert.match(
        cmd.args[1],
        new RegExp(`tell application "Music" to ${verb}`),
      );
      assert.match(cmd.args[1], /error "NO_ACTIVE_PLAYER" number 1001/);
    }

    const stateCmd = buildMediaStateArgs('darwin');
    assert.equal(stateCmd.file, 'osascript');
    assert.equal(stateCmd.args.length, 2);
    assert.equal(stateCmd.args[0], '-e');
    assert.match(stateCmd.args[1], /set bestRank to 0/);
    assert.match(stateCmd.args[1], /if application "Spotify" is running then/);
    assert.match(
      stateCmd.args[1],
      /if bestRank < 3 and application "Music" is running then/,
    );
    assert.match(stateCmd.args[1], /return bestLine/);
  });

  it('builds exact Windows PowerShell flags across all command and state builders', () => {
    const expectedPrefix = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
    ];

    const winPlay = buildMediaCommandArgs('win32', 'play');
    assert.equal(winPlay.file, 'powershell.exe');
    assert.deepEqual(winPlay.args.slice(0, 5), expectedPrefix);
    assert.equal(winPlay.args.length, 6);
    assert.match(winPlay.args[5], /TryPlayAsync/);

    const winVol = buildVolumeSetArgs('win32', 42);
    assert.equal(winVol.file, 'powershell.exe');
    assert.deepEqual(winVol.args.slice(0, 5), expectedPrefix);
    assert.equal(winVol.args.length, 6);
    assert.match(winVol.args[5], /\[AbAudio\]::SetVol\(42\)$/);

    const winMuteTrue = buildVolumeMuteArgs('win32', true);
    assert.equal(winMuteTrue.file, 'powershell.exe');
    assert.deepEqual(winMuteTrue.args.slice(0, 5), expectedPrefix);
    assert.equal(winMuteTrue.args.length, 6);
    assert.match(winMuteTrue.args[5], /\[AbAudio\]::SetMute\(\$true\)$/);

    const winMuteToggle = buildVolumeMuteArgs('win32', null);
    assert.equal(winMuteToggle.file, 'powershell.exe');
    assert.deepEqual(winMuteToggle.args.slice(0, 5), expectedPrefix);
    assert.equal(winMuteToggle.args.length, 6);
    assert.match(winMuteToggle.args[5], /\[AbAudio\]::ToggleMute\(\)$/);

    const winMediaState = buildMediaStateArgs('win32');
    assert.equal(winMediaState.file, 'powershell.exe');
    assert.deepEqual(winMediaState.args.slice(0, 5), expectedPrefix);
    assert.equal(winMediaState.args.length, 6);
    assert.match(winMediaState.args[5], /Write-Output "\$st`t\$t`t\$a"$/);

    const winVolState = buildVolumeStateArgs('win32');
    assert.equal(winVolState.length, 1);
    assert.equal(winVolState[0].file, 'powershell.exe');
    assert.deepEqual(winVolState[0].args.slice(0, 5), expectedPrefix);
    assert.equal(winVolState[0].args.length, 6);
    assert.match(
      winVolState[0].args[5],
      /Write-Output \(\[AbAudio\]::Get\(\)\)$/,
    );
  });

  it('returns exact INVALID_ARGUMENT, CAPABILITY_UNAVAILABLE, and EXECUTION_FAILED envelopes for controller commands', async () => {
    const unavailableCalls = [];
    const unavailableController = createOsMediaController({
      platform: 'linux',
      whichSync: () => null,
      execFileAsync: async (...args) => {
        unavailableCalls.push(args);
        return '';
      },
      nowFn: () => 1700000000000,
    });

    assert.deepEqual(await unavailableController.executeMediaCommand('stop'), {
      ok: false,
      code: 'INVALID_ARGUMENT',
      reason: 'invalid_action',
      message: 'Unsupported media command action',
    });
    assert.deepEqual(await unavailableController.setVolume('50'), {
      ok: false,
      code: 'INVALID_ARGUMENT',
      reason: 'invalid_volume',
      message: 'Volume must be a number between 0 and 100',
    });
    assert.deepEqual(await unavailableController.setMute('yes'), {
      ok: false,
      code: 'INVALID_ARGUMENT',
      reason: 'invalid_mute',
      message: 'Mute value must be a boolean or omitted to toggle',
    });

    assert.deepEqual(await unavailableController.executeMediaCommand('play'), {
      ok: false,
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'capability_unavailable',
      message: 'Media playback control is unavailable on this host',
    });
    assert.deepEqual(await unavailableController.setVolume(50), {
      ok: false,
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'capability_unavailable',
      message: 'Volume control is unavailable on this host',
    });
    assert.deepEqual(await unavailableController.setMute(true), {
      ok: false,
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'capability_unavailable',
      message: 'Volume mute control is unavailable on this host',
    });
    assert.deepEqual(await unavailableController.setMute(), {
      ok: false,
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'capability_unavailable',
      message: 'Volume mute control is unavailable on this host',
    });
    assert.equal(unavailableCalls.length, 0);

    const failingController = createOsMediaController({
      platform: 'linux',
      whichSync: (bin) =>
        bin === 'playerctl' || bin === 'pactl' ? `/usr/bin/${bin}` : null,
      execFileAsync: async () => {
        throw new Error('command failed');
      },
      nowFn: () => 1700000000000,
    });

    assert.deepEqual(await failingController.executeMediaCommand('play'), {
      ok: false,
      code: 'EXECUTION_FAILED',
      reason: 'execution_failed',
      message: 'Failed to execute host media command',
    });
    assert.deepEqual(await failingController.setVolume(50), {
      ok: false,
      code: 'EXECUTION_FAILED',
      reason: 'execution_failed',
      message: 'Failed to update host volume',
    });
    assert.deepEqual(await failingController.setMute(false), {
      ok: false,
      code: 'EXECUTION_FAILED',
      reason: 'execution_failed',
      message: 'Failed to toggle host mute',
    });
  });

  it('parses media and volume outputs across platforms', () => {
    assert.deepEqual(
      parseMediaStateOutput('Playing\tBohemian Rhapsody\tQueen\n'),
      { status: 'playing', title: 'Bohemian Rhapsody', artist: 'Queen' },
    );
    assert.deepEqual(parseMediaStateOutput('Paused\tTrack 1\tArtist 1'), {
      status: 'paused',
      title: 'Track 1',
      artist: 'Artist 1',
    });
    assert.deepEqual(parseMediaStateOutput(''), {
      status: 'stopped',
      title: '',
      artist: '',
    });

    assert.deepEqual(parseTabVolumeOutput('65\tfalse\n'), {
      volume: 65,
      muted: false,
    });
    assert.deepEqual(parseTabVolumeOutput('0\ttrue'), {
      volume: 0,
      muted: true,
    });

    assert.equal(
      parsePactlVolumeOutput(
        'Volume: front-left: 42598 /  65% / -11.23 dB, front-right: 42598 /  65% / -11.23 dB',
      ),
      65,
    );
    assert.equal(parsePactlMuteOutput('Mute: yes\n'), true);
    assert.equal(parsePactlMuteOutput('Mute: no\n'), false);
  });

  it('controller degrades cleanly when OS binaries are unavailable', async () => {
    const controller = createOsMediaController({
      platform: 'linux',
      whichSync: (bin) => (bin === 'pactl' ? '/usr/bin/pactl' : null),
      execFileAsync: async (file, args) => {
        if (file === 'pactl' && args[0] === 'get-sink-volume') {
          return 'Volume: front-left: 32768 /  50% / -18.06 dB\n';
        }
        if (file === 'pactl' && args[0] === 'get-sink-mute') {
          return 'Mute: no\n';
        }
        return '';
      },
      nowFn: () => 1700000000000,
    });

    const mediaRes = await controller.executeMediaCommand('play');
    assert.equal(mediaRes.ok, false);
    assert.equal(mediaRes.code, 'CAPABILITY_UNAVAILABLE');

    const volRes = await controller.setVolume(50);
    assert.equal(volRes.ok, true);
    assert.equal(volRes.state.volume, 50);
    assert.equal(volRes.state.muted, false);
    assert.equal(volRes.state.capabilities.media, false);
    assert.equal(volRes.state.capabilities.volume, true);
  });

  it('poller enforces >= 2s interval and only polls when enabled and peers connected', async () => {
    let enabled = false;
    let clients = 0;
    let pollReads = 0;
    const broadcasts = [];
    const scheduled = [];

    const controller = {
      getCapabilities: () => ({ media: true, volume: true, platform: 'linux' }),
      buildDisabledState: () => ({
        enabled: false,
        title: '',
        artist: '',
        status: 'stopped',
        volume: null,
        muted: null,
        capabilities: { media: true, volume: true, platform: 'linux' },
        updatedAt: 1,
      }),
      readState: async () => {
        pollReads += 1;
        return {
          enabled: true,
          title: `Song ${pollReads}`,
          artist: 'Artist',
          status: 'playing',
          volume: 55,
          muted: false,
          capabilities: { media: true, volume: true, platform: 'linux' },
          updatedAt: pollReads,
        };
      },
    };

    const poller = createOsMediaPoller({
      controller,
      isEnabled: () => enabled,
      hasClients: () => clients > 0,
      broadcast: (msg) => broadcasts.push(msg),
      pollIntervalMs: 500, // should be clamped to MIN_POLL_INTERVAL_MS (2000)
      setTimeoutFn: (fn, delay) => {
        const handle = { fn, delay, cleared: false };
        scheduled.push(handle);
        return handle;
      },
      clearTimeoutFn: (handle) => {
        if (handle) handle.cleared = true;
      },
    });

    assert.equal(poller.getEffectiveIntervalMs(), MIN_POLL_INTERVAL_MS);

    // Disabled and 0 clients -> no poll
    poller.start();
    assert.equal(pollReads, 0);
    assert.equal(scheduled.length, 0);

    // Enable with 0 clients -> still no poll
    enabled = true;
    poller.refresh();
    assert.equal(pollReads, 0);

    // Connect a peer -> polls once and schedules next >= 2000ms
    clients = 1;
    poller.refresh();
    await new Promise((r) => setImmediate(r));
    assert.equal(pollReads, 1);
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].type, 'media_state_update');
    assert.equal(broadcasts[0].payload.title, 'Song 1');
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, MIN_POLL_INTERVAL_MS);

    // Disable while peer connected -> clears timer and broadcasts disabled state
    enabled = false;
    poller.refresh({ forceBroadcast: true });
    assert.equal(scheduled[0].cleared, true);
    assert.equal(broadcasts[broadcasts.length - 1].payload.enabled, false);

    poller.stop();
  });

  it('reuses a single hidden Windows worker across polls and commands, recycles on timeout, and exits cleanly on stop', async () => {
    const spawns = [];
    let hangNextRequest = false;
    let currentState = {
      status: 'playing',
      title: 'Initial Track',
      artist: 'Initial Artist',
      volume: 40,
      muted: false,
    };

    const spawnFn = (file, args, options) => {
      const proc = new EventEmitter();
      const stdout = new EventEmitter();
      const stderr = new EventEmitter();
      let killed = false;
      let exitSent = false;
      let buf = '';
      const record = {
        file,
        args,
        options,
        proc,
        get killed() {
          return killed;
        },
        get exitSent() {
          return exitSent;
        },
      };
      spawns.push(record);

      proc.stdout = stdout;
      proc.stderr = stderr;
      proc.stdin = {
        write(chunk) {
          buf += chunk;
          let idx = buf.indexOf('\n');
          while (idx >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (line) {
              const req = JSON.parse(line);
              if (req.op === 'exit') {
                exitSent = true;
                setImmediate(() => proc.emit('exit', 0));
              } else if (hangNextRequest) {
                hangNextRequest = false;
                // Intentionally never respond to trigger timeout recycle
              } else {
                let resp = { id: req.id, ok: true };
                if (req.op === 'state') {
                  resp = { id: req.id, ok: true, ...currentState };
                } else if (req.op === 'media') {
                  if (req.action === 'pause') currentState.status = 'paused';
                  if (req.action === 'play') currentState.status = 'playing';
                } else if (req.op === 'volume_set') {
                  currentState.volume = req.volume;
                } else if (req.op === 'volume_mute') {
                  currentState.muted =
                    req.muted === null ? !currentState.muted : req.muted;
                }
                setImmediate(() =>
                  stdout.emit('data', `${JSON.stringify(resp)}\n`),
                );
              }
            }
            idx = buf.indexOf('\n');
          }
        },
        end() {},
      };
      proc.kill = () => {
        killed = true;
        setImmediate(() => proc.emit('exit', 1));
      };
      return proc;
    };

    const controller = createOsMediaController({
      platform: 'win32',
      whichSync: (bin) =>
        bin === 'powershell.exe' ? 'C:\\Windows\\powershell.exe' : null,
      spawnFn,
      timeoutMs: 60,
      winWorkerInitialBackoffMs: 10,
      winWorkerMaxBackoffMs: 40,
      nowFn: () => 1700000000000,
    });

    // Multiple polls and commands reuse one hidden worker without respawning
    const st1 = await controller.readState({ enabled: true });
    assert.equal(st1.status, 'playing');
    assert.equal(st1.title, 'Initial Track');
    assert.equal(st1.volume, 40);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].options.windowsHide, true);
    assert.match(spawns[0].args[5], /Add-Type -TypeDefinition/);
    assert.match(
      spawns[0].args[5],
      /GlobalSystemMediaTransportControlsSessionManager/,
    );

    const pauseRes = await controller.executeMediaCommand('pause');
    assert.equal(pauseRes.ok, true);
    assert.equal(pauseRes.state.status, 'paused');

    const volRes = await controller.setVolume(75);
    assert.equal(volRes.ok, true);
    assert.equal(volRes.state.volume, 75);

    const muteRes = await controller.setMute(true);
    assert.equal(muteRes.ok, true);
    assert.equal(muteRes.state.muted, true);
    assert.equal(spawns.length, 1);

    // Timeout kills and recycles the hung worker on the next request
    hangNextRequest = true;
    const timedOut = await controller.executeMediaCommand('play');
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.code, 'EXECUTION_FAILED');
    assert.equal(spawns[0].killed, true);

    const recovered = await controller.readState({ enabled: true });
    assert.equal(recovered.volume, 75);
    assert.equal(spawns.length, 2);

    // Stop shuts down the active worker cleanly
    controller.stop();
    assert.equal(spawns[1].exitSent, true);
    assert.equal(spawns[1].killed, true);
  });

  it('shuts down the Windows worker automatically when poller is disabled or idle', async () => {
    let enabled = true;
    let clients = 1;
    let stopCalls = 0;

    const controller = {
      getCapabilities: () => ({ media: true, volume: true, platform: 'win32' }),
      buildDisabledState: () => ({
        enabled: false,
        title: '',
        artist: '',
        status: 'stopped',
        volume: null,
        muted: null,
        capabilities: { media: true, volume: true, platform: 'win32' },
        updatedAt: 1,
      }),
      readState: async () => ({
        enabled: true,
        title: 'Track',
        artist: 'Artist',
        status: 'playing',
        volume: 50,
        muted: false,
        capabilities: { media: true, volume: true, platform: 'win32' },
        updatedAt: 1,
      }),
      stop: () => {
        stopCalls += 1;
      },
    };

    const poller = createOsMediaPoller({
      controller,
      isEnabled: () => enabled,
      hasClients: () => clients > 0,
      broadcast: () => {},
      setTimeoutFn: () => ({ id: 1 }),
      clearTimeoutFn: () => {},
    });

    poller.start();
    await new Promise((r) => setImmediate(r));
    assert.equal(stopCalls, 0);

    // Last client disconnects -> worker stops automatically
    clients = 0;
    poller.refresh();
    assert.equal(stopCalls, 1);

    // Reconnect and disable -> worker stops automatically
    clients = 1;
    enabled = false;
    poller.refresh();
    assert.equal(stopCalls, 2);

    poller.stop();
    assert.equal(stopCalls, 3);
  });

  it('prefers nowplaying-cli on macOS when available and falls back to active-player-first AppleScript', async () => {
    assert.deepEqual(buildNowPlayingStateArgs(), {
      file: 'nowplaying-cli',
      args: ['get', 'playbackRate', 'title', 'artist'],
    });
    assert.deepEqual(buildNowPlayingCommandArgs('play_pause'), {
      file: 'nowplaying-cli',
      args: ['togglePlayPause'],
    });
    assert.deepEqual(
      parseNowPlayingStateOutput('1\nBohemian Rhapsody\nQueen\n'),
      {
        status: 'playing',
        title: 'Bohemian Rhapsody',
        artist: 'Queen',
        active: true,
      },
    );
    assert.deepEqual(parseNowPlayingStateOutput('null\nnull\nnull\n'), {
      status: 'stopped',
      title: '',
      artist: '',
      active: false,
    });

    // When nowplaying-cli is on PATH, system-wide routing is used without osascript
    const calls = [];
    const npController = createOsMediaController({
      platform: 'darwin',
      whichSync: (bin) =>
        bin === 'nowplaying-cli' || bin === 'osascript'
          ? `/usr/local/bin/${bin}`
          : null,
      execFileAsync: async (file, args) => {
        calls.push({ file, args });
        if (file === 'nowplaying-cli' && args[0] === 'get') {
          return '1\nBrowser Audio\nYouTube\n';
        }
        if (file === 'nowplaying-cli' && args[0] === 'togglePlayPause') {
          return '';
        }
        if (file === 'osascript' && args[1].includes('volume settings')) {
          return '60\tfalse\n';
        }
        return '';
      },
    });

    const cmdRes = await npController.executeMediaCommand('play_pause');
    assert.equal(cmdRes.ok, true);
    assert.equal(cmdRes.state.title, 'Browser Audio');
    assert.equal(cmdRes.state.artist, 'YouTube');
    assert.ok(
      calls.some(
        (c) => c.file === 'nowplaying-cli' && c.args[0] === 'togglePlayPause',
      ),
    );
    assert.ok(
      !calls.some(
        (c) => c.file === 'osascript' && c.args[1].includes('playpause'),
      ),
    );

    // AppleScript fallback checks playing state before paused state across Spotify and Music
    const stateSpec = buildMediaStateArgs('darwin');
    const playRankIdx = stateSpec.args[1].indexOf('if st is "playing" then');
    const pausedRankIdx = stateSpec.args[1].indexOf(
      'else if st is "paused" then',
    );
    assert.ok(playRankIdx > 0 && pausedRankIdx > playRankIdx);
    assert.match(
      stateSpec.args[1],
      /if bestRank < 3 and application "Music" is running/,
    );

    const cmdSpec = buildMediaCommandArgs('darwin', 'play_pause');
    const musicPlayingIdx = cmdSpec.args[1].indexOf(
      'if targetApp is "" and application "Music" is running then',
    );
    const spotifyPausedIdx = cmdSpec.args[1].indexOf(
      'if (player state as string) is "paused" then set targetApp to "Spotify"',
    );
    assert.ok(musicPlayingIdx > 0 && spotifyPausedIdx > musicPlayingIdx);
    assert.match(cmdSpec.args[1], /error "NO_ACTIVE_PLAYER"/);
  });

  it('returns structured NO_ACTIVE_PLAYER across macOS, Windows, and Linux when idle', async () => {
    // 1. macOS AppleScript idle
    const macCtrl = createOsMediaController({
      platform: 'darwin',
      whichSync: (bin) => (bin === 'osascript' ? '/usr/bin/osascript' : null),
      execFileAsync: async () => {
        const err = new Error('execution error: NO_ACTIVE_PLAYER (1001)');
        err.stderr = 'execution error: NO_ACTIVE_PLAYER (1001)';
        throw err;
      },
    });
    const macRes = await macCtrl.executeMediaCommand('play');
    assert.equal(macRes.ok, false);
    assert.equal(macRes.code, 'NO_ACTIVE_PLAYER');
    assert.equal(macRes.reason, 'no_active_player');

    // 2. macOS nowplaying-cli idle (without osascript)
    const macNpCtrl = createOsMediaController({
      platform: 'darwin',
      whichSync: (bin) =>
        bin === 'nowplaying-cli' ? '/usr/local/bin/nowplaying-cli' : null,
      execFileAsync: async () => 'null\nnull\nnull\n',
    });
    const macNpRes = await macNpCtrl.executeMediaCommand('next');
    assert.equal(macNpRes.ok, false);
    assert.equal(macNpRes.code, 'NO_ACTIVE_PLAYER');
    assert.equal(macNpRes.reason, 'no_active_player');

    // 3. Windows persistent worker when $sess is null
    const winWorkerCtrl = createOsMediaController({
      platform: 'win32',
      whichSync: (bin) =>
        bin === 'powershell.exe' ? 'C:\\Windows\\powershell.exe' : null,
      winWorker: {
        send: async () => ({
          id: 1,
          ok: false,
          code: 'NO_ACTIVE_PLAYER',
          reason: 'no_active_player',
          message: 'No active media player found',
        }),
        stop: () => {},
      },
    });
    const winRes = await winWorkerCtrl.executeMediaCommand('play_pause');
    assert.equal(winRes.ok, false);
    assert.equal(winRes.code, 'NO_ACTIVE_PLAYER');
    assert.equal(winRes.reason, 'no_active_player');

    // 4. Linux playerctl when no players are running
    const linuxCtrl = createOsMediaController({
      platform: 'linux',
      whichSync: (bin) => (bin === 'playerctl' ? '/usr/bin/playerctl' : null),
      execFileAsync: async () => {
        const err = new Error('Command failed: playerctl play');
        err.stderr = 'No players found\n';
        throw err;
      },
    });
    const linuxRes = await linuxCtrl.executeMediaCommand('play');
    assert.equal(linuxRes.ok, false);
    assert.equal(linuxRes.code, 'NO_ACTIVE_PLAYER');
    assert.equal(linuxRes.reason, 'no_active_player');
  });
});
