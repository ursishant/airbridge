'use strict';

const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const VALID_MEDIA_ACTIONS = new Set([
  'play',
  'pause',
  'play_pause',
  'next',
  'previous',
]);

const MIN_POLL_INTERVAL_MS = 2000;
const DEFAULT_COMMAND_TIMEOUT_MS = 3500;
const DEFAULT_WIN_WORKER_INITIAL_BACKOFF_MS = 250;
const DEFAULT_WIN_WORKER_MAX_BACKOFF_MS = 5000;

function clampVolume(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeMediaAction(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  return VALID_MEDIA_ACTIONS.has(cleaned) ? cleaned : null;
}

function normalizePlaybackStatus(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'playing' || cleaned === '4') return 'playing';
  if (cleaned === 'paused' || cleaned === '5') return 'paused';
  if (
    cleaned === 'stopped' ||
    cleaned === 'closed' ||
    cleaned === '0' ||
    cleaned === '1' ||
    cleaned === '2' ||
    cleaned === '3'
  ) {
    return 'stopped';
  }
  return 'unknown';
}

function defaultWhichSync(binary) {
  if (!binary || typeof binary !== 'string') return null;
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, binary + ext);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // continue searching PATH
      }
    }
  }
  return null;
}

function probeOsMediaCapabilities({
  platform = process.platform,
  whichSync = defaultWhichSync,
} = {}) {
  if (platform === 'darwin') {
    const hasOsascript = Boolean(whichSync('osascript'));
    const hasNowPlaying = Boolean(whichSync('nowplaying-cli'));
    return {
      media: hasNowPlaying || hasOsascript,
      volume: hasOsascript,
      platform: 'darwin',
    };
  }
  if (platform === 'linux') {
    return {
      media: Boolean(whichSync('playerctl')),
      volume: Boolean(whichSync('pactl')),
      platform: 'linux',
    };
  }
  if (platform === 'win32') {
    const hasPs = Boolean(
      whichSync('powershell.exe') || whichSync('powershell'),
    );
    return {
      media: hasPs,
      volume: hasPs,
      platform: 'win32',
    };
  }
  return {
    media: false,
    volume: false,
    platform: String(platform || 'unknown'),
  };
}

// Fixed AppleScript snippets for macOS media transport and state.
// Prioritizes a playing player over a paused player across Spotify and Music,
// and raises NO_ACTIVE_PLAYER when neither player is running.
function buildMacMediaTransportScript(verb) {
  return [
    'set targetApp to ""',
    'if application "Spotify" is running then',
    '  try',
    '    tell application "Spotify"',
    '      if (player state as string) is "playing" then set targetApp to "Spotify"',
    '    end tell',
    '  end try',
    'end if',
    'if targetApp is "" and application "Music" is running then',
    '  try',
    '    tell application "Music"',
    '      if (player state as string) is "playing" then set targetApp to "Music"',
    '    end tell',
    '  end try',
    'end if',
    'if targetApp is "" and application "Spotify" is running then',
    '  try',
    '    tell application "Spotify"',
    '      if (player state as string) is "paused" then set targetApp to "Spotify"',
    '    end tell',
    '  end try',
    'end if',
    'if targetApp is "" and application "Music" is running then',
    '  try',
    '    tell application "Music"',
    '      if (player state as string) is "paused" then set targetApp to "Music"',
    '    end tell',
    '  end try',
    'end if',
    'if targetApp is "" and application "Spotify" is running then',
    '  set targetApp to "Spotify"',
    'else if targetApp is "" and application "Music" is running then',
    '  set targetApp to "Music"',
    'end if',
    'if targetApp is "Spotify" then',
    `  tell application "Spotify" to ${verb}`,
    'else if targetApp is "Music" then',
    `  tell application "Music" to ${verb}`,
    'else',
    '  error "NO_ACTIVE_PLAYER" number 1001',
    'end if',
  ].join('\n');
}

const MAC_MEDIA_SCRIPTS = {
  play: buildMacMediaTransportScript('play'),
  pause: buildMacMediaTransportScript('pause'),
  play_pause: buildMacMediaTransportScript('playpause'),
  next: buildMacMediaTransportScript('next track'),
  previous: buildMacMediaTransportScript('previous track'),
};

const MAC_MEDIA_STATE_SCRIPT = [
  'set bestRank to 0',
  'set bestLine to "stopped\t\t"',
  'if application "Spotify" is running then',
  '  try',
  '    tell application "Spotify"',
  '      set st to player state as string',
  '      set t to ""',
  '      set a to ""',
  '      try',
  '        set t to name of current track as string',
  '        set a to artist of current track as string',
  '      end try',
  '      set r to 1',
  '      if st is "playing" then',
  '        set r to 3',
  '      else if st is "paused" then',
  '        set r to 2',
  '      end if',
  '      if r > bestRank then',
  '        set bestRank to r',
  '        set bestLine to st & tab & t & tab & a',
  '      end if',
  '    end tell',
  '  end try',
  'end if',
  'if bestRank < 3 and application "Music" is running then',
  '  try',
  '    tell application "Music"',
  '      set st to player state as string',
  '      set t to ""',
  '      set a to ""',
  '      try',
  '        set t to name of current track as string',
  '        set a to artist of current track as string',
  '      end try',
  '      set r to 1',
  '      if st is "playing" then',
  '        set r to 3',
  '      else if st is "paused" then',
  '        set r to 2',
  '      end if',
  '      if r > bestRank then',
  '        set bestRank to r',
  '        set bestLine to st & tab & t & tab & a',
  '      end if',
  '    end tell',
  '  end try',
  'end if',
  'return bestLine',
].join('\n');

const MAC_NOWPLAYING_ACTION = {
  play: 'play',
  pause: 'pause',
  play_pause: 'togglePlayPause',
  next: 'next',
  previous: 'previous',
};

function buildNowPlayingCommandArgs(action) {
  const normalized = normalizeMediaAction(action);
  if (!normalized) return null;
  return {
    file: 'nowplaying-cli',
    args: [MAC_NOWPLAYING_ACTION[normalized]],
  };
}

function buildNowPlayingStateArgs() {
  return {
    file: 'nowplaying-cli',
    args: ['get', 'playbackRate', 'title', 'artist'],
  };
}

function parseNowPlayingStateOutput(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    return { status: 'stopped', title: '', artist: '', active: false };
  }
  const lines = stdout.replace(/\r\n/g, '\n').split('\n');
  const cleanField = (val) => {
    const trimmed = String(val || '').trim();
    if (!trimmed || trimmed.toLowerCase() === 'null') return '';
    return trimmed;
  };
  const rawRate = cleanField(lines[0]);
  const title = cleanField(lines[1]).slice(0, 200);
  const artist = cleanField(lines[2]).slice(0, 200);
  const rateNum = rawRate === '' ? NaN : Number(rawRate);
  const hasMetadata = Boolean(title || artist);
  if (Number.isFinite(rateNum) && rateNum > 0) {
    return { status: 'playing', title, artist, active: true };
  }
  if (Number.isFinite(rateNum) && rateNum === 0 && hasMetadata) {
    return { status: 'paused', title, artist, active: true };
  }
  if (hasMetadata) {
    return { status: 'paused', title, artist, active: true };
  }
  return { status: 'stopped', title: '', artist: '', active: false };
}

const MAC_VOLUME_STATE_SCRIPT =
  'set v to get volume settings\nreturn (output volume of v as string) & tab & (output muted of v as string)';

const LINUX_PLAYERCTL_ACTION = {
  play: 'play',
  pause: 'pause',
  play_pause: 'play-pause',
  next: 'next',
  previous: 'previous',
};

const WIN_MEDIA_METHODS = {
  play: 'TryPlayAsync',
  pause: 'TryPauseAsync',
  play_pause: 'TryTogglePlayPauseAsync',
  next: 'TrySkipNextAsync',
  previous: 'TrySkipPreviousAsync',
};

function buildWinMediaCommandScript(action) {
  const method = WIN_MEDIA_METHODS[action];
  if (!method) return null;
  return [
    '$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]',
    '$mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult()',
    '$sess = $mgr.GetCurrentSession()',
    `if ($sess) { $null = $sess.${method}().GetAwaiter().GetResult() } else { [Console]::Error.WriteLine("NO_ACTIVE_PLAYER"); exit 3 }`,
  ].join('; ');
}

const WIN_MEDIA_STATE_SCRIPT = [
  '$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]',
  '$mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult()',
  '$sess = $mgr.GetCurrentSession()',
  'if (-not $sess) { Write-Output "stopped`t`t"; exit 0 }',
  '$info = $sess.GetPlaybackInfo()',
  '$props = $sess.TryGetMediaPropertiesAsync().GetAwaiter().GetResult()',
  '$st = if ($info) { [string]$info.PlaybackStatus } else { "unknown" }',
  '$t = if ($props -and $props.Title) { ($props.Title -replace "[`r`n`t]", " ") } else { "" }',
  '$a = if ($props -and $props.Artist) { ($props.Artist -replace "[`r`n`t]", " ") } else { "" }',
  'Write-Output "$st`t$t`t$a"',
].join('; ');

const WIN_AUDIO_CSHARP = [
  'using System;',
  'using System.Runtime.InteropServices;',
  'public class AbAudio {',
  '  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class DevEnum {}',
  '  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IMMDeviceEnumerator { int NotImpl(); int GetDefaultAudioEndpoint(int df, int role, out IMMDevice dev); }',
  '  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IMMDevice { int Activate(ref Guid id, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object iface); }',
  '  [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IAudioEndpointVolume {',
  '    int _0(); int _1(); int _2(); int _3();',
  '    int SetMasterVolumeLevelScalar(float level, Guid ctx);',
  '    int _5(); int GetMasterVolumeLevelScalar(out float level);',
  '    int _7(); int _8(); int _9(); int _10();',
  '    int SetMute([MarshalAs(UnmanagedType.Bool)] bool muted, Guid ctx);',
  '    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool muted);',
  '  }',
  '  static IAudioEndpointVolume Ep() {',
  '    var en = (IMMDeviceEnumerator)(new DevEnum());',
  '    IMMDevice dev; en.GetDefaultAudioEndpoint(0, 1, out dev);',
  '    var iid = typeof(IAudioEndpointVolume).GUID;',
  '    object o; dev.Activate(ref iid, 23, IntPtr.Zero, out o);',
  '    return (IAudioEndpointVolume)o;',
  '  }',
  '  public static string Get() { var e = Ep(); float v; bool m; e.GetMasterVolumeLevelScalar(out v); e.GetMute(out m); return ((int)Math.Round(v * 100f)) + "\\t" + (m ? "true" : "false"); }',
  '  public static void SetVol(int pct) { Ep().SetMasterVolumeLevelScalar(Math.Max(0, Math.Min(100, pct)) / 100f, Guid.Empty); }',
  '  public static void SetMute(bool m) { Ep().SetMute(m, Guid.Empty); }',
  '  public static void ToggleMute() { var e = Ep(); bool m; e.GetMute(out m); e.SetMute(!m, Guid.Empty); }',
  '}',
].join('\n');

function buildWinAudioScript(callExpr) {
  return `Add-Type -TypeDefinition @'\n${WIN_AUDIO_CSHARP}\n'@; ${callExpr}`;
}

const WIN_WORKER_SCRIPT = [
  '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  `$abAudioReady = $false`,
  `try { Add-Type -TypeDefinition @'\n${WIN_AUDIO_CSHARP}\n'@; $abAudioReady = $true } catch {}`,
  '$smtcReady = $false',
  'try { $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]; $smtcReady = $true } catch {}',
  'function Get-AbMediaState {',
  '  $st = "stopped"; $t = ""; $a = ""',
  '  if ($smtcReady) {',
  '    try {',
  '      $mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult()',
  '      $sess = if ($mgr) { $mgr.GetCurrentSession() } else { $null }',
  '      if ($sess) {',
  '        $info = $sess.GetPlaybackInfo()',
  '        $props = $sess.TryGetMediaPropertiesAsync().GetAwaiter().GetResult()',
  '        $st = if ($info) { [string]$info.PlaybackStatus } else { "unknown" }',
  '        $t = if ($props -and $props.Title) { ($props.Title -replace "[`r`n`t]", " ") } else { "" }',
  '        $a = if ($props -and $props.Artist) { ($props.Artist -replace "[`r`n`t]", " ") } else { "" }',
  '      }',
  '    } catch {}',
  '  }',
  '  return @{ status = $st; title = $t; artist = $a }',
  '}',
  'function Get-AbVolumeState {',
  '  $vol = $null; $muted = $null',
  '  if ($abAudioReady) {',
  '    try {',
  '      $raw = [AbAudio]::Get()',
  '      if ($raw) {',
  '        $parts = $raw.Split("`t")',
  '        if ($parts.Length -ge 1) { $vol = [int]$parts[0] }',
  '        if ($parts.Length -ge 2) { $muted = ($parts[1].ToLower() -eq "true") }',
  '      }',
  '    } catch {}',
  '  }',
  '  return @{ volume = $vol; muted = $muted }',
  '}',
  'while (($line = [Console]::In.ReadLine()) -ne $null) {',
  '  if ([string]::IsNullOrWhiteSpace($line)) { continue }',
  '  $req = $null',
  '  try { $req = $line | ConvertFrom-Json } catch { [Console]::Out.WriteLine((@{ id = 0; ok = $false; code = "INVALID_ARGUMENT"; reason = "invalid_json"; message = "Invalid worker request" } | ConvertTo-Json -Compress)); [Console]::Out.Flush(); continue }',
  '  $id = if ($null -ne $req.id) { $req.id } else { 0 }',
  '  $op = [string]$req.op',
  '  if ($op -eq "exit") { break }',
  '  $resp = @{ id = $id; ok = $true }',
  '  try {',
  '    if ($op -eq "state") {',
  '      $m = Get-AbMediaState',
  '      $v = Get-AbVolumeState',
  '      $resp.status = $m.status; $resp.title = $m.title; $resp.artist = $m.artist',
  '      $resp.volume = $v.volume; $resp.muted = $v.muted',
  '    } elseif ($op -eq "media_state") {',
  '      $m = Get-AbMediaState',
  '      $resp.status = $m.status; $resp.title = $m.title; $resp.artist = $m.artist',
  '    } elseif ($op -eq "volume_state") {',
  '      $v = Get-AbVolumeState',
  '      $resp.volume = $v.volume; $resp.muted = $v.muted',
  '    } elseif ($op -eq "media") {',
  '      $methodMap = @{ play = "TryPlayAsync"; pause = "TryPauseAsync"; play_pause = "TryTogglePlayPauseAsync"; next = "TrySkipNextAsync"; previous = "TrySkipPreviousAsync" }',
  '      $method = $methodMap[[string]$req.action]',
  '      if (-not $method) {',
  '        $resp = @{ id = $id; ok = $false; code = "INVALID_ARGUMENT"; reason = "invalid_action"; message = "Unsupported media command action" }',
  '      } elseif (-not $smtcReady) {',
  '        $resp = @{ id = $id; ok = $false; code = "CAPABILITY_UNAVAILABLE"; reason = "capability_unavailable"; message = "Media playback control is unavailable on this host" }',
  '      } else {',
  '        $mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult()',
  '        $sess = if ($mgr) { $mgr.GetCurrentSession() } else { $null }',
  '        if (-not $sess) {',
  '          $resp = @{ id = $id; ok = $false; code = "NO_ACTIVE_PLAYER"; reason = "no_active_player"; message = "No active media player found" }',
  '        } else {',
  '          $null = $sess.$method().GetAwaiter().GetResult()',
  '        }',
  '      }',
  '    } elseif ($op -eq "volume_set") {',
  '      if (-not $abAudioReady) {',
  '        $resp = @{ id = $id; ok = $false; code = "CAPABILITY_UNAVAILABLE"; reason = "capability_unavailable"; message = "Volume control is unavailable on this host" }',
  '      } else {',
  '        [AbAudio]::SetVol([int]$req.volume)',
  '      }',
  '    } elseif ($op -eq "volume_mute") {',
  '      if (-not $abAudioReady) {',
  '        $resp = @{ id = $id; ok = $false; code = "CAPABILITY_UNAVAILABLE"; reason = "capability_unavailable"; message = "Volume mute control is unavailable on this host" }',
  '      } elseif ($null -eq $req.muted) {',
  '        [AbAudio]::ToggleMute()',
  '      } else {',
  '        [AbAudio]::SetMute([bool]$req.muted)',
  '      }',
  '    } else {',
  '      $resp = @{ id = $id; ok = $false; code = "INVALID_ARGUMENT"; reason = "invalid_op"; message = "Unsupported worker operation" }',
  '    }',
  '  } catch {',
  '    $resp = @{ id = $id; ok = $false; code = "EXECUTION_FAILED"; reason = "execution_failed"; message = $_.Exception.Message }',
  '  }',
  '  [Console]::Out.WriteLine(($resp | ConvertTo-Json -Compress))',
  '  [Console]::Out.Flush()',
  '}',
].join('\n');

function buildWinWorkerSpawnSpec(binary = 'powershell.exe') {
  return {
    file: binary,
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      WIN_WORKER_SCRIPT,
    ],
    options: {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  };
}

function buildMediaCommandArgs(platform, action) {
  const normalized = normalizeMediaAction(action);
  if (!normalized) return null;

  if (platform === 'darwin') {
    return {
      file: 'osascript',
      args: ['-e', MAC_MEDIA_SCRIPTS[normalized]],
    };
  }
  if (platform === 'linux') {
    return {
      file: 'playerctl',
      args: [LINUX_PLAYERCTL_ACTION[normalized]],
    };
  }
  if (platform === 'win32') {
    return {
      file: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        buildWinMediaCommandScript(normalized),
      ],
    };
  }
  return null;
}

function buildVolumeSetArgs(platform, volume) {
  const clamped = clampVolume(volume);
  if (clamped === null) return null;

  if (platform === 'darwin') {
    return {
      file: 'osascript',
      args: ['-e', `set volume output volume ${clamped}`],
    };
  }
  if (platform === 'linux') {
    return {
      file: 'pactl',
      args: ['set-sink-volume', '@DEFAULT_SINK@', `${clamped}%`],
    };
  }
  if (platform === 'win32') {
    return {
      file: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        buildWinAudioScript(`[AbAudio]::SetVol(${clamped})`),
      ],
    };
  }
  return null;
}

function buildVolumeMuteArgs(platform, muted) {
  const explicit = typeof muted === 'boolean' ? muted : null;

  if (platform === 'darwin') {
    const script =
      explicit === null
        ? 'set volume output muted (not (output muted of (get volume settings)))'
        : `set volume output muted ${explicit ? 'true' : 'false'}`;
    return {
      file: 'osascript',
      args: ['-e', script],
    };
  }
  if (platform === 'linux') {
    const arg = explicit === null ? 'toggle' : explicit ? '1' : '0';
    return {
      file: 'pactl',
      args: ['set-sink-mute', '@DEFAULT_SINK@', arg],
    };
  }
  if (platform === 'win32') {
    const callExpr =
      explicit === null
        ? '[AbAudio]::ToggleMute()'
        : `[AbAudio]::SetMute($${explicit ? 'true' : 'false'})`;
    return {
      file: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        buildWinAudioScript(callExpr),
      ],
    };
  }
  return null;
}

function buildMediaStateArgs(platform) {
  if (platform === 'darwin') {
    return {
      file: 'osascript',
      args: ['-e', MAC_MEDIA_STATE_SCRIPT],
    };
  }
  if (platform === 'linux') {
    return {
      file: 'playerctl',
      args: ['metadata', '--format', '{{status}}\t{{title}}\t{{artist}}'],
    };
  }
  if (platform === 'win32') {
    return {
      file: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        WIN_MEDIA_STATE_SCRIPT,
      ],
    };
  }
  return null;
}

function buildVolumeStateArgs(platform) {
  if (platform === 'darwin') {
    return [
      {
        file: 'osascript',
        args: ['-e', MAC_VOLUME_STATE_SCRIPT],
      },
    ];
  }
  if (platform === 'linux') {
    return [
      {
        file: 'pactl',
        args: ['get-sink-volume', '@DEFAULT_SINK@'],
      },
      {
        file: 'pactl',
        args: ['get-sink-mute', '@DEFAULT_SINK@'],
      },
    ];
  }
  if (platform === 'win32') {
    return [
      {
        file: 'powershell.exe',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          buildWinAudioScript('Write-Output ([AbAudio]::Get())'),
        ],
      },
    ];
  }
  return [];
}

function parseMediaStateOutput(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    return { status: 'stopped', title: '', artist: '' };
  }
  const firstLine = stdout.split(/\r?\n/)[0] || '';
  const parts = firstLine.split('\t');
  const status = normalizePlaybackStatus(parts[0] || '');
  const title = (parts[1] || '').trim().slice(0, 200);
  const artist = (parts[2] || '').trim().slice(0, 200);
  return { status, title, artist };
}

function parseTabVolumeOutput(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    return { volume: null, muted: null };
  }
  const firstLine = stdout.trim().split(/\r?\n/)[0] || '';
  const [rawVol, rawMuted] = firstLine.split('\t');
  const volNum = Number(String(rawVol || '').trim());
  const volume = Number.isFinite(volNum) ? clampVolume(volNum) : null;
  const mutedStr = String(rawMuted || '')
    .trim()
    .toLowerCase();
  const muted =
    mutedStr === 'true' || mutedStr === 'yes' || mutedStr === '1'
      ? true
      : mutedStr === 'false' || mutedStr === 'no' || mutedStr === '0'
        ? false
        : null;
  return { volume, muted };
}

function parsePactlVolumeOutput(stdout) {
  if (typeof stdout !== 'string') return null;
  const match = stdout.match(/(\d{1,3})\s*%/);
  if (!match) return null;
  return clampVolume(Number(match[1]));
}

function parsePactlMuteOutput(stdout) {
  if (typeof stdout !== 'string') return null;
  const lower = stdout.toLowerCase();
  if (lower.includes('yes')) return true;
  if (lower.includes('no')) return false;
  return null;
}

function defaultExecFileAsync(
  file,
  args,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout || ''));
      },
    );
  });
}

function isNoActivePlayerError(platform, err, output = '') {
  if (
    err &&
    typeof err === 'object' &&
    (err.code === 'NO_ACTIVE_PLAYER' || err.reason === 'no_active_player')
  ) {
    return true;
  }
  const combined = [
    typeof output === 'string' ? output : '',
    err && typeof err.stdout === 'string' ? err.stdout : '',
    err && typeof err.stderr === 'string' ? err.stderr : '',
    err && typeof err.message === 'string' ? err.message : '',
  ]
    .join('\n')
    .toLowerCase();
  if (
    combined.includes('no_active_player') ||
    combined.includes('no active media player')
  ) {
    return true;
  }
  if (
    platform === 'linux' &&
    (combined.includes('no players found') ||
      combined.includes('no player could handle this command') ||
      combined.includes('no players were found'))
  ) {
    return true;
  }
  return false;
}

function makeNoActivePlayerError() {
  return {
    ok: false,
    code: 'NO_ACTIVE_PLAYER',
    reason: 'no_active_player',
    message: 'No active media player found',
  };
}

function createWinMediaWorker({
  binary = 'powershell.exe',
  spawnFn = spawn,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  nowFn = Date.now,
  initialBackoffMs = DEFAULT_WIN_WORKER_INITIAL_BACKOFF_MS,
  maxBackoffMs = DEFAULT_WIN_WORKER_MAX_BACKOFF_MS,
} = {}) {
  let proc = null;
  let stdoutBuf = '';
  let nextReqId = 1;
  let inFlight = null;
  let queue = Promise.resolve();
  let consecutiveFailures = 0;
  let nextAllowedStartAt = 0;
  let stopping = false;

  function rejectInFlight(err) {
    if (!inFlight) return;
    const current = inFlight;
    inFlight = null;
    if (current.timer) {
      clearTimeout(current.timer);
      current.timer = null;
    }
    current.reject(err);
  }

  function cleanupProc(targetProc, { recordFailure = false } = {}) {
    if (proc !== targetProc) return;
    proc = null;
    stdoutBuf = '';
    if (recordFailure && !stopping) {
      consecutiveFailures += 1;
      const delay = Math.min(
        maxBackoffMs,
        initialBackoffMs * Math.pow(2, consecutiveFailures - 1),
      );
      nextAllowedStartAt = nowFn() + delay;
    }
    rejectInFlight(new Error('Windows media worker exited unexpectedly'));
  }

  function killProc(targetProc) {
    if (!targetProc) return;
    try {
      targetProc.stdin?.end?.();
    } catch {}
    try {
      targetProc.kill?.();
    } catch {}
  }

  function handleStdoutChunk(targetProc, chunk) {
    if (proc !== targetProc) return;
    stdoutBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let nlIdx = stdoutBuf.indexOf('\n');
    while (nlIdx >= 0) {
      const line = stdoutBuf.slice(0, nlIdx).trim();
      stdoutBuf = stdoutBuf.slice(nlIdx + 1);
      if (line.startsWith('{') && inFlight) {
        let parsed = null;
        try {
          parsed = JSON.parse(line);
        } catch {
          parsed = null;
        }
        if (parsed && typeof parsed === 'object') {
          if (parsed.id === undefined || parsed.id === inFlight.id) {
            const current = inFlight;
            inFlight = null;
            if (current.timer) {
              clearTimeout(current.timer);
              current.timer = null;
            }
            consecutiveFailures = 0;
            nextAllowedStartAt = 0;
            current.resolve(parsed);
          }
        }
      }
      nlIdx = stdoutBuf.indexOf('\n');
    }
  }

  function ensureStarted() {
    if (proc) return proc;
    stopping = false;
    const spec = buildWinWorkerSpawnSpec(binary);
    const child = spawnFn(spec.file, spec.args, spec.options);
    proc = child;
    stdoutBuf = '';

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => handleStdoutChunk(child, chunk));
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', () => {});
    }
    if (typeof child.on === 'function') {
      child.on('error', () => {
        cleanupProc(child, { recordFailure: true });
      });
      child.on('exit', () => {
        cleanupProc(child, { recordFailure: true });
      });
      child.on('close', () => {
        cleanupProc(child, { recordFailure: true });
      });
    }
    return child;
  }

  async function waitForBackoff(reqTimeoutMs) {
    const remaining = nextAllowedStartAt - nowFn();
    if (remaining <= 0) return;
    if (remaining >= reqTimeoutMs) {
      throw new Error('Windows media worker backing off after crash');
    }
    await new Promise((resolve) => {
      const t = setTimeout(resolve, remaining);
      if (t && typeof t.unref === 'function') t.unref();
    });
  }

  function executeOnce(payload, reqTimeoutMs) {
    return (async () => {
      await waitForBackoff(reqTimeoutMs);
      const child = ensureStarted();
      const id = nextReqId++;
      const reqLine = `${JSON.stringify({ ...payload, id })}\n`;

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (inFlight && inFlight.id === id) {
            inFlight = null;
          }
          const hungProc = proc;
          proc = null;
          stdoutBuf = '';
          killProc(hungProc);
          reject(new Error('Windows media worker request timed out'));
        }, reqTimeoutMs);
        inFlight = { id, resolve, reject, timer };
        try {
          if (!child.stdin || typeof child.stdin.write !== 'function') {
            throw new Error('Windows media worker stdin unavailable');
          }
          child.stdin.write(reqLine);
        } catch (err) {
          const failedProc = proc;
          proc = null;
          stdoutBuf = '';
          rejectInFlight(err);
          killProc(failedProc);
        }
      });
    })();
  }

  function send(payload, reqTimeoutMs = timeoutMs) {
    const run = queue.then(
      () => executeOnce(payload, reqTimeoutMs),
      () => executeOnce(payload, reqTimeoutMs),
    );
    queue = run.catch(() => {});
    return run;
  }

  function stop() {
    stopping = true;
    const active = proc;
    proc = null;
    stdoutBuf = '';
    consecutiveFailures = 0;
    nextAllowedStartAt = 0;
    rejectInFlight(new Error('Windows media worker stopped'));
    if (!active) return;
    try {
      active.stdin?.write?.('{"id":0,"op":"exit"}\n');
    } catch {}
    killProc(active);
  }

  function isRunning() {
    return Boolean(proc);
  }

  return {
    send,
    stop,
    isRunning,
  };
}

function createOsMediaController({
  platform = process.platform,
  whichSync = defaultWhichSync,
  execFileAsync,
  spawnFn,
  winWorker: externalWinWorker = null,
  nowFn = Date.now,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  winWorkerInitialBackoffMs = DEFAULT_WIN_WORKER_INITIAL_BACKOFF_MS,
  winWorkerMaxBackoffMs = DEFAULT_WIN_WORKER_MAX_BACKOFF_MS,
} = {}) {
  const hasCustomExecFile = typeof execFileAsync === 'function';
  const runner = hasCustomExecFile ? execFileAsync : defaultExecFileAsync;
  const hasNowPlaying =
    platform === 'darwin' && Boolean(whichSync('nowplaying-cli'));
  const hasOsascript = platform === 'darwin' && Boolean(whichSync('osascript'));
  const capabilities = probeOsMediaCapabilities({ platform, whichSync });

  let winWorker = externalWinWorker;
  if (!winWorker && platform === 'win32') {
    const shouldUseWorker = Boolean(spawnFn) || !hasCustomExecFile;
    if (shouldUseWorker && (capabilities.media || capabilities.volume)) {
      const psBin = whichSync('powershell.exe')
        ? 'powershell.exe'
        : 'powershell';
      winWorker = createWinMediaWorker({
        binary: psBin,
        spawnFn: spawnFn || spawn,
        timeoutMs,
        nowFn,
        initialBackoffMs: winWorkerInitialBackoffMs,
        maxBackoffMs: winWorkerMaxBackoffMs,
      });
    }
  }

  function getCapabilities() {
    return { ...capabilities };
  }

  function stop() {
    if (winWorker && typeof winWorker.stop === 'function') {
      winWorker.stop();
    }
  }

  function buildDisabledState() {
    return {
      enabled: false,
      title: '',
      artist: '',
      status: 'stopped',
      volume: null,
      muted: null,
      capabilities: getCapabilities(),
      updatedAt: nowFn(),
    };
  }

  async function readState({ enabled = true } = {}) {
    if (!enabled) {
      return buildDisabledState();
    }

    if (winWorker && platform === 'win32') {
      let media = { status: 'stopped', title: '', artist: '' };
      let volume = null;
      let muted = null;
      try {
        const resp = await winWorker.send({ op: 'state' }, timeoutMs);
        if (resp && resp.ok !== false) {
          if (capabilities.media) {
            media = {
              status: normalizePlaybackStatus(resp.status || ''),
              title: String(resp.title || '')
                .trim()
                .slice(0, 200),
              artist: String(resp.artist || '')
                .trim()
                .slice(0, 200),
            };
          }
          if (capabilities.volume) {
            volume =
              typeof resp.volume === 'number' ? clampVolume(resp.volume) : null;
            muted = typeof resp.muted === 'boolean' ? resp.muted : null;
          }
        }
      } catch {
        // Ignore transient worker errors so polling never crashes
      }
      return {
        enabled: true,
        title: media.title,
        artist: media.artist,
        status: media.status,
        volume,
        muted,
        capabilities: getCapabilities(),
        updatedAt: nowFn(),
      };
    }

    let media = { status: 'stopped', title: '', artist: '' };
    let volume = null;
    let muted = null;

    if (capabilities.media) {
      if (platform === 'darwin' && hasNowPlaying) {
        const npCmd = buildNowPlayingStateArgs();
        let npSucceeded = false;
        try {
          const stdout = await runner(npCmd.file, npCmd.args, timeoutMs);
          const parsed = parseNowPlayingStateOutput(stdout);
          media = {
            status: parsed.status,
            title: parsed.title,
            artist: parsed.artist,
          };
          npSucceeded = true;
        } catch {
          npSucceeded = false;
        }
        if (!npSucceeded && hasOsascript) {
          const cmd = buildMediaStateArgs(platform);
          if (cmd) {
            try {
              const stdout = await runner(cmd.file, cmd.args, timeoutMs);
              media = parseMediaStateOutput(stdout);
            } catch {
              media = { status: 'stopped', title: '', artist: '' };
            }
          }
        }
      } else {
        const cmd = buildMediaStateArgs(platform);
        if (cmd) {
          try {
            const stdout = await runner(cmd.file, cmd.args, timeoutMs);
            media = parseMediaStateOutput(stdout);
          } catch {
            media = { status: 'stopped', title: '', artist: '' };
          }
        }
      }
    }

    if (capabilities.volume) {
      const cmds = buildVolumeStateArgs(platform);
      if (platform === 'linux' && cmds.length === 2) {
        try {
          const volOut = await runner(cmds[0].file, cmds[0].args, timeoutMs);
          volume = parsePactlVolumeOutput(volOut);
        } catch {
          volume = null;
        }
        try {
          const muteOut = await runner(cmds[1].file, cmds[1].args, timeoutMs);
          muted = parsePactlMuteOutput(muteOut);
        } catch {
          muted = null;
        }
      } else if (cmds.length >= 1) {
        try {
          const out = await runner(cmds[0].file, cmds[0].args, timeoutMs);
          const parsed = parseTabVolumeOutput(out);
          volume = parsed.volume;
          muted = parsed.muted;
        } catch {
          volume = null;
          muted = null;
        }
      }
    }

    return {
      enabled: true,
      title: media.title,
      artist: media.artist,
      status: media.status,
      volume,
      muted,
      capabilities: getCapabilities(),
      updatedAt: nowFn(),
    };
  }

  async function executeMediaCommand(action) {
    const normalized = normalizeMediaAction(action);
    if (!normalized) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_action',
        message: 'Unsupported media command action',
      };
    }
    if (!capabilities.media) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Media playback control is unavailable on this host',
      };
    }

    if (winWorker && platform === 'win32') {
      try {
        const resp = await winWorker.send(
          { op: 'media', action: normalized },
          timeoutMs,
        );
        if (!resp || resp.ok === false) {
          if (
            resp &&
            (resp.code === 'NO_ACTIVE_PLAYER' ||
              resp.reason === 'no_active_player')
          ) {
            return makeNoActivePlayerError();
          }
          return {
            ok: false,
            code: (resp && resp.code) || 'EXECUTION_FAILED',
            reason: (resp && resp.reason) || 'execution_failed',
            message:
              (resp && resp.message) || 'Failed to execute host media command',
          };
        }
        const state = await readState({ enabled: true });
        return { ok: true, state };
      } catch (err) {
        if (isNoActivePlayerError(platform, err)) {
          return makeNoActivePlayerError();
        }
        return {
          ok: false,
          code: 'EXECUTION_FAILED',
          reason: 'execution_failed',
          message: 'Failed to execute host media command',
        };
      }
    }

    if (platform === 'darwin' && hasNowPlaying) {
      const npStateCmd = buildNowPlayingStateArgs();
      let npActive = false;
      let npChecked = false;
      try {
        const npOut = await runner(npStateCmd.file, npStateCmd.args, timeoutMs);
        const parsed = parseNowPlayingStateOutput(npOut);
        npActive = parsed.active;
        npChecked = true;
      } catch {
        npChecked = false;
      }

      if (npChecked && npActive) {
        const npCmd = buildNowPlayingCommandArgs(normalized);
        try {
          const out = await runner(npCmd.file, npCmd.args, timeoutMs);
          if (isNoActivePlayerError(platform, null, out)) {
            return makeNoActivePlayerError();
          }
          const state = await readState({ enabled: true });
          return { ok: true, state };
        } catch (err) {
          if (isNoActivePlayerError(platform, err)) {
            return makeNoActivePlayerError();
          }
          if (!hasOsascript) {
            return {
              ok: false,
              code: 'EXECUTION_FAILED',
              reason: 'execution_failed',
              message: 'Failed to execute host media command',
            };
          }
        }
      } else if (npChecked && !npActive && !hasOsascript) {
        return makeNoActivePlayerError();
      } else if (!npChecked && !hasOsascript) {
        return {
          ok: false,
          code: 'EXECUTION_FAILED',
          reason: 'execution_failed',
          message: 'Failed to execute host media command',
        };
      }
      // Fall through to osascript when available and nowplaying-cli was idle or failed
    }

    const cmd = buildMediaCommandArgs(platform, normalized);
    if (!cmd) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Media playback control is unavailable on this host',
      };
    }
    try {
      const out = await runner(cmd.file, cmd.args, timeoutMs);
      if (isNoActivePlayerError(platform, null, out)) {
        return makeNoActivePlayerError();
      }
      const state = await readState({ enabled: true });
      return { ok: true, state };
    } catch (err) {
      if (isNoActivePlayerError(platform, err)) {
        return makeNoActivePlayerError();
      }
      return {
        ok: false,
        code: 'EXECUTION_FAILED',
        reason: 'execution_failed',
        message: 'Failed to execute host media command',
      };
    }
  }

  async function setVolume(rawVolume) {
    const clamped = clampVolume(rawVolume);
    if (clamped === null) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_volume',
        message: 'Volume must be a number between 0 and 100',
      };
    }
    if (!capabilities.volume) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Volume control is unavailable on this host',
      };
    }
    if (winWorker && platform === 'win32') {
      try {
        const resp = await winWorker.send(
          { op: 'volume_set', volume: clamped },
          timeoutMs,
        );
        if (!resp || resp.ok === false) {
          return {
            ok: false,
            code: (resp && resp.code) || 'EXECUTION_FAILED',
            reason: (resp && resp.reason) || 'execution_failed',
            message: (resp && resp.message) || 'Failed to update host volume',
          };
        }
        const state = await readState({ enabled: true });
        return { ok: true, state };
      } catch {
        return {
          ok: false,
          code: 'EXECUTION_FAILED',
          reason: 'execution_failed',
          message: 'Failed to update host volume',
        };
      }
    }
    const cmd = buildVolumeSetArgs(platform, clamped);
    if (!cmd) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Volume control is unavailable on this host',
      };
    }
    try {
      await runner(cmd.file, cmd.args, timeoutMs);
      const state = await readState({ enabled: true });
      return { ok: true, state };
    } catch {
      return {
        ok: false,
        code: 'EXECUTION_FAILED',
        reason: 'execution_failed',
        message: 'Failed to update host volume',
      };
    }
  }

  async function setMute(rawMuted) {
    if (
      rawMuted !== undefined &&
      rawMuted !== null &&
      typeof rawMuted !== 'boolean'
    ) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_mute',
        message: 'Mute value must be a boolean or omitted to toggle',
      };
    }
    if (!capabilities.volume) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Volume mute control is unavailable on this host',
      };
    }
    if (winWorker && platform === 'win32') {
      try {
        const resp = await winWorker.send(
          {
            op: 'volume_mute',
            muted: typeof rawMuted === 'boolean' ? rawMuted : null,
          },
          timeoutMs,
        );
        if (!resp || resp.ok === false) {
          return {
            ok: false,
            code: (resp && resp.code) || 'EXECUTION_FAILED',
            reason: (resp && resp.reason) || 'execution_failed',
            message: (resp && resp.message) || 'Failed to toggle host mute',
          };
        }
        const state = await readState({ enabled: true });
        return { ok: true, state };
      } catch {
        return {
          ok: false,
          code: 'EXECUTION_FAILED',
          reason: 'execution_failed',
          message: 'Failed to toggle host mute',
        };
      }
    }
    const cmd = buildVolumeMuteArgs(
      platform,
      typeof rawMuted === 'boolean' ? rawMuted : null,
    );
    if (!cmd) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Volume mute control is unavailable on this host',
      };
    }
    try {
      await runner(cmd.file, cmd.args, timeoutMs);
      const state = await readState({ enabled: true });
      return { ok: true, state };
    } catch {
      return {
        ok: false,
        code: 'EXECUTION_FAILED',
        reason: 'execution_failed',
        message: 'Failed to toggle host mute',
      };
    }
  }

  return {
    getCapabilities,
    buildDisabledState,
    readState,
    executeMediaCommand,
    setVolume,
    setMute,
    stop,
  };
}

function mediaStateSignature(state) {
  if (!state || typeof state !== 'object') return '';
  return JSON.stringify({
    enabled: Boolean(state.enabled),
    title: state.title || '',
    artist: state.artist || '',
    status: state.status || 'unknown',
    volume: state.volume ?? null,
    muted: state.muted ?? null,
    media: Boolean(state.capabilities?.media),
    volCap: Boolean(state.capabilities?.volume),
  });
}

function createOsMediaPoller({
  controller,
  isEnabled,
  hasClients,
  broadcast,
  pollIntervalMs = MIN_POLL_INTERVAL_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  const effectiveIntervalMs = Math.max(
    MIN_POLL_INTERVAL_MS,
    Number(pollIntervalMs) || MIN_POLL_INTERVAL_MS,
  );
  let timer = null;
  let stopped = false;
  let started = false;
  let pollInFlight = false;
  let lastSignature = '';

  function clearTimer() {
    if (timer) {
      clearTimeoutFn(timer);
      timer = null;
    }
  }

  function stopControllerWorker() {
    if (controller && typeof controller.stop === 'function') {
      controller.stop();
    }
  }

  function shouldPoll() {
    if (stopped || !started) return false;
    if (!isEnabled() || !hasClients()) return false;
    const caps = controller.getCapabilities();
    return Boolean(caps.media || caps.volume);
  }

  function emitIfChanged(state, force = false) {
    const sig = mediaStateSignature(state);
    if (force || sig !== lastSignature) {
      lastSignature = sig;
      broadcast({
        type: 'media_state_update',
        payload: state,
      });
    }
  }

  function scheduleNext() {
    clearTimer();
    if (!shouldPoll()) return;
    timer = setTimeoutFn(() => {
      timer = null;
      void runPoll();
    }, effectiveIntervalMs);
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  async function runPoll(force = false) {
    if (pollInFlight || !shouldPoll()) return;
    pollInFlight = true;
    try {
      const state = await controller.readState({ enabled: true });
      if (!stopped && isEnabled()) {
        emitIfChanged(state, force);
      }
    } catch {
      // Ignore transient OS tool errors so polling never crashes the server
    } finally {
      pollInFlight = false;
      if (shouldPoll()) {
        scheduleNext();
      } else {
        stopControllerWorker();
      }
    }
  }

  function start() {
    if (started) return;
    stopped = false;
    started = true;
    refresh();
  }

  function refresh({ forceBroadcast = false } = {}) {
    if (stopped || !started) return;
    if (!isEnabled()) {
      clearTimer();
      stopControllerWorker();
      if (hasClients() && (forceBroadcast || lastSignature !== '')) {
        emitIfChanged(controller.buildDisabledState(), forceBroadcast);
      }
      return;
    }
    if (!hasClients()) {
      clearTimer();
      stopControllerWorker();
      return;
    }
    if (!shouldPoll()) {
      clearTimer();
      stopControllerWorker();
      emitIfChanged(
        {
          enabled: true,
          title: '',
          artist: '',
          status: 'stopped',
          volume: null,
          muted: null,
          capabilities: controller.getCapabilities(),
          updatedAt: Date.now(),
        },
        forceBroadcast,
      );
      return;
    }
    if (!timer && !pollInFlight) {
      void runPoll(forceBroadcast);
    }
  }

  function recordBroadcastState(state) {
    lastSignature = mediaStateSignature(state);
  }

  function stop() {
    stopped = true;
    started = false;
    clearTimer();
    stopControllerWorker();
  }

  return {
    start,
    refresh,
    stop,
    recordBroadcastState,
    getEffectiveIntervalMs: () => effectiveIntervalMs,
  };
}

let defaultController = null;
let testControllerOverride = null;

function getOsMediaController() {
  if (testControllerOverride) return testControllerOverride;
  if (!defaultController) {
    defaultController = createOsMediaController();
  }
  return defaultController;
}

function setOsMediaControllerForTest(nextController) {
  testControllerOverride = nextController || null;
}

module.exports = {
  VALID_MEDIA_ACTIONS,
  MIN_POLL_INTERVAL_MS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  WIN_WORKER_SCRIPT,
  clampVolume,
  normalizeMediaAction,
  normalizePlaybackStatus,
  probeOsMediaCapabilities,
  buildMediaCommandArgs,
  buildNowPlayingCommandArgs,
  buildNowPlayingStateArgs,
  buildVolumeSetArgs,
  buildVolumeMuteArgs,
  buildMediaStateArgs,
  buildVolumeStateArgs,
  buildWinWorkerSpawnSpec,
  parseMediaStateOutput,
  parseNowPlayingStateOutput,
  parseTabVolumeOutput,
  parsePactlVolumeOutput,
  parsePactlMuteOutput,
  isNoActivePlayerError,
  mediaStateSignature,
  createWinMediaWorker,
  createOsMediaController,
  createOsMediaPoller,
  getOsMediaController,
  setOsMediaControllerForTest,
};
