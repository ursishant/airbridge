'use strict';

const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');
const { whichSync: defaultWhichSync } = require('./whichSync');

const VALID_MEDIA_ACTIONS = new Set([
  'play',
  'pause',
  'play_pause',
  'next',
  'previous',
]);

const MIN_POLL_INTERVAL_MS = 2000;
const DEFAULT_COMMAND_TIMEOUT_MS = 3500;
const MAX_ARTWORK_BYTES = 512 * 1024;
const MAX_ARTWORK_CACHE_ENTRIES = 8;
const MAX_POSITION_MS = 7 * 24 * 60 * 60 * 1000;
const ARTWORK_HASH_RE = /^[a-f0-9]{64}$/;
const SAFE_PLAYER_NAME_RE = /^[a-zA-Z0-9._!:@/ -]{1,128}$/;
const MAX_AUDIO_OUTPUTS = 20;
const MAX_AUDIO_OUTPUT_NAME_LEN = 128;
const SAFE_AUDIO_OUTPUT_ID_RE = /^[a-zA-Z0-9_{][a-zA-Z0-9._:{},+@/ -]{0,255}$/;
const MAC_NOW_PLAYING_BINARIES = ['media-control', 'airbridge-nowplaying'];
const MAC_AUDIO_SWITCH_BINARIES = ['SwitchAudioSource'];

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

function normalizePositionMs(raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return null;
  }
  if (raw < 0 || raw > MAX_POSITION_MS) {
    return null;
  }
  return Math.round(raw);
}

function normalizePlayerName(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  if (cleaned === '') return '';
  return SAFE_PLAYER_NAME_RE.test(cleaned) ? cleaned : null;
}

function normalizeAudioOutputId(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  if (!cleaned) return null;
  return SAFE_AUDIO_OUTPUT_ID_RE.test(cleaned) ? cleaned : null;
}

function isValidArtworkHash(hash) {
  return typeof hash === 'string' && ARTWORK_HASH_RE.test(hash);
}

function detectArtworkMimeType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // WebP: RIFF????WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

function readLocalFileBounded(filePath, maxBytes = MAX_ARTWORK_BYTES) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) {
      return null;
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return offset === stat.size ? buf : buf.subarray(0, offset);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function createArtworkCache({
  maxBytes = MAX_ARTWORK_BYTES,
  maxEntries = MAX_ARTWORK_CACHE_ENTRIES,
  readFileFn = readLocalFileBounded,
} = {}) {
  const entries = new Map();

  function store(buffer) {
    if (
      !Buffer.isBuffer(buffer) ||
      buffer.length === 0 ||
      buffer.length > maxBytes
    ) {
      return null;
    }
    const mimeType = detectArtworkMimeType(buffer);
    if (!mimeType) {
      return null;
    }
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    if (entries.has(hash)) {
      entries.delete(hash);
    }
    entries.set(hash, {
      hash,
      mimeType,
      data: Buffer.from(buffer),
    });
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
    return hash;
  }

  function storeBase64(rawBase64) {
    if (typeof rawBase64 !== 'string') return null;
    const cleaned = rawBase64.trim().replace(/\s+/g, '');
    if (!cleaned) return null;
    const maxBase64Len = Math.ceil((maxBytes * 4) / 3) + 16;
    if (cleaned.length > maxBase64Len) return null;
    const buf = Buffer.from(cleaned, 'base64');
    return store(buf);
  }

  function storeLocalFileUrl(artUrl) {
    if (typeof artUrl !== 'string') return null;
    const trimmed = artUrl.trim();
    if (!trimmed.toLowerCase().startsWith('file://')) {
      return null;
    }
    let filePath;
    try {
      filePath = fileURLToPath(trimmed);
    } catch {
      return null;
    }
    if (!filePath || !path.isAbsolute(filePath)) {
      return null;
    }
    const buf = readFileFn(filePath, maxBytes);
    if (!buf) return null;
    return store(buf);
  }

  function get(hash) {
    if (!isValidArtworkHash(hash)) return null;
    return entries.get(hash) || null;
  }

  return {
    store,
    storeBase64,
    storeLocalFileUrl,
    get,
  };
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

function findMacNowPlayingBinary(whichSync = defaultWhichSync) {
  for (const bin of MAC_NOW_PLAYING_BINARIES) {
    if (whichSync(bin)) {
      return bin;
    }
  }
  return null;
}

function findMacAudioSwitchBinary(whichSync = defaultWhichSync) {
  for (const bin of MAC_AUDIO_SWITCH_BINARIES) {
    if (whichSync(bin)) {
      return bin;
    }
  }
  return null;
}

function probeOsMediaCapabilities({
  platform = process.platform,
  whichSync = defaultWhichSync,
} = {}) {
  if (platform === 'darwin') {
    const nowPlayingBin = findMacNowPlayingBinary(whichSync);
    const audioSwitchBin = findMacAudioSwitchBinary(whichSync);
    const hasOsascript = Boolean(whichSync('osascript'));
    return {
      media: Boolean(nowPlayingBin || hasOsascript),
      volume: hasOsascript,
      outputSwitch: Boolean(audioSwitchBin),
      platform: 'darwin',
      nowPlaying: Boolean(nowPlayingBin),
    };
  }
  if (platform === 'linux') {
    const hasPactl = Boolean(whichSync('pactl'));
    return {
      media: Boolean(whichSync('playerctl')),
      volume: hasPactl,
      outputSwitch: hasPactl,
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
      outputSwitch: hasPs,
      platform: 'win32',
    };
  }
  return {
    media: false,
    volume: false,
    outputSwitch: false,
    platform: String(platform || 'unknown'),
  };
}

const MAC_NOW_PLAYING_ACTION = {
  play: 'play',
  pause: 'pause',
  play_pause: 'toggle-play-pause',
  next: 'next-track',
  previous: 'previous-track',
};

const MAC_APPLESCRIPT_ACTION = {
  play: 'play',
  pause: 'pause',
  play_pause: 'playpause',
  next: 'next track',
  previous: 'previous track',
};

// Fixed AppleScript snippets for macOS media transport and state fallback.
function buildMacMediaScript(command) {
  return [
    'if application "Spotify" is running then',
    `tell application "Spotify" to ${command}`,
    'else if application "Music" is running then',
    `tell application "Music" to ${command}`,
    'end if',
  ].join('\n');
}
const MAC_MEDIA_SCRIPTS = {
  play: buildMacMediaScript('play'),
  pause: buildMacMediaScript('pause'),
  play_pause: buildMacMediaScript('playpause'),
  next: buildMacMediaScript('next track'),
  previous: buildMacMediaScript('previous track'),
};

function buildMacAppleScriptCommand(action, player) {
  const verb = MAC_APPLESCRIPT_ACTION[action];
  if (!verb) return null;
  if (player === 'Spotify' || player === 'Music') {
    return `if application "${player}" is running then\ntell application "${player}" to ${verb}\nend if`;
  }
  return MAC_MEDIA_SCRIPTS[action] || null;
}

function buildMacAppleScriptSeek(secondsStr, player) {
  if (player === 'Spotify' || player === 'Music') {
    return `if application "${player}" is running then\ntell application "${player}" to set player position to ${secondsStr}\nend if`;
  }
  return [
    'if application "Spotify" is running then',
    `  tell application "Spotify" to set player position to ${secondsStr}`,
    'else if application "Music" is running then',
    `  tell application "Music" to set player position to ${secondsStr}`,
    'end if',
  ].join('\n');
}

function buildMacMediaStateScript(player) {
  const spotifyBlock = [
    '  tell application "Spotify"',
    '    set st to player state as string',
    '    set t to ""',
    '    set a to ""',
    '    set posMs to ""',
    '    set durMs to ""',
    '    try',
    '      set t to name of current track as string',
    '      set a to artist of current track as string',
    '      set posMs to (round ((player position) * 1000)) as string',
    '      set durMs to (round (duration of current track)) as string',
    '    end try',
    '    return st & tab & t & tab & a & tab & posMs & tab & durMs & tab & "Spotify" & tab & runningList',
    '  end tell',
  ];
  const musicBlock = [
    '  tell application "Music"',
    '    set st to player state as string',
    '    set t to ""',
    '    set a to ""',
    '    set posMs to ""',
    '    set durMs to ""',
    '    try',
    '      set t to name of current track as string',
    '      set a to artist of current track as string',
    '      set posMs to (round ((player position) * 1000)) as string',
    '      set durMs to (round ((duration of current track) * 1000)) as string',
    '    end try',
    '    return st & tab & t & tab & a & tab & posMs & tab & durMs & tab & "Music" & tab & runningList',
    '  end tell',
  ];
  const header = [
    'set runningList to ""',
    'if application "Spotify" is running then set runningList to "Spotify"',
    'if application "Music" is running then',
    '  if runningList is "" then',
    '    set runningList to "Music"',
    '  else',
    '    set runningList to runningList & ",Music"',
    '  end if',
    'end if',
  ];
  if (player === 'Music') {
    return [
      ...header,
      'if application "Music" is running then',
      ...musicBlock,
      'else if application "Spotify" is running then',
      ...spotifyBlock,
      'else',
      '  return "stopped\t\t\t\t\t\t"',
      'end if',
    ].join('\n');
  }
  return [
    ...header,
    'if application "Spotify" is running then',
    ...spotifyBlock,
    'else if application "Music" is running then',
    ...musicBlock,
    'else',
    '  return "stopped\t\t\t\t\t\t"',
    'end if',
  ].join('\n');
}

const MAC_MEDIA_STATE_SCRIPT = buildMacMediaStateScript('');

const MAC_VOLUME_STATE_SCRIPT =
  'set v to get volume settings\nreturn (output volume of v as string) & tab & (output muted of v as string)';

const LINUX_PLAYERCTL_ACTION = {
  play: 'play',
  pause: 'pause',
  play_pause: 'play-pause',
  next: 'next',
  previous: 'previous',
};

const LINUX_PLAYERCTL_FORMAT =
  '{{status}}\t{{title}}\t{{artist}}\t{{position}}\t{{mpris:length}}\t{{playerName}}\t{{mpris:artUrl}}';

const WIN_MEDIA_METHODS = {
  play: 'TryPlayAsync',
  pause: 'TryPauseAsync',
  play_pause: 'TryTogglePlayPauseAsync',
  next: 'TrySkipNextAsync',
  previous: 'TrySkipPreviousAsync',
};

function buildWinSessionLookup(player) {
  const safePlayer = normalizePlayerName(player);
  const lines = [
    '$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]',
    '$mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult()',
    '$sessions = @($mgr.GetSessions())',
    '$sess = $null',
  ];
  if (safePlayer) {
    lines.push(
      `$sess = $sessions | Where-Object { $_.SourceAppUserModelId -eq '${safePlayer}' } | Select-Object -First 1`,
    );
  }
  lines.push('if (-not $sess) { $sess = $mgr.GetCurrentSession() }');
  return lines;
}

function buildWinMediaCommandScript(action, player) {
  const method = WIN_MEDIA_METHODS[action];
  if (!method) return null;
  return [
    ...buildWinSessionLookup(player),
    `if ($sess) { $null = $sess.${method}().GetAwaiter().GetResult() }`,
  ].join('; ');
}

function buildWinMediaSeekScript(positionMs, player) {
  const ticks = Math.round(positionMs) * 10000;
  return [
    ...buildWinSessionLookup(player),
    `if ($sess) { $null = $sess.TryChangePlaybackPositionAsync([int64]${ticks}).GetAwaiter().GetResult() }`,
  ].join('; ');
}

function buildWinMediaStateScript(player) {
  return [
    ...buildWinSessionLookup(player),
    '$players = @($sessions | ForEach-Object { $_.SourceAppUserModelId } | Where-Object { $_ } | Select-Object -Unique)',
    'if (-not $sess) { [pscustomobject]@{ status = "stopped"; title = ""; artist = ""; positionMs = $null; durationMs = $null; canSeek = $false; activePlayer = ""; players = $players; artworkBase64 = "" } | ConvertTo-Json -Compress; exit 0 }',
    '$info = $sess.GetPlaybackInfo()',
    '$tl = $sess.GetTimelineProperties()',
    '$props = $sess.TryGetMediaPropertiesAsync().GetAwaiter().GetResult()',
    '$st = if ($info) { [string]$info.PlaybackStatus } else { "unknown" }',
    '$canSeek = if ($info -and $info.Controls) { [bool]$info.Controls.IsPlaybackPositionEnabled } else { $false }',
    '$posMs = if ($tl) { [int64][Math]::Max(0, [Math]::Round($tl.Position.TotalMilliseconds)) } else { $null }',
    '$durMs = if ($tl -and $tl.EndTime.TotalMilliseconds -gt 0) { [int64][Math]::Round($tl.EndTime.TotalMilliseconds) } else { $null }',
    '$t = if ($props -and $props.Title) { [string]$props.Title } else { "" }',
    '$a = if ($props -and $props.Artist) { [string]$props.Artist } else { "" }',
    '$artB64 = ""',
    `try { if ($props -and $props.Thumbnail) { $stream = $props.Thumbnail.OpenReadAsync().GetAwaiter().GetResult(); if ($stream -and $stream.Size -gt 0 -and $stream.Size -le ${MAX_ARTWORK_BYTES}) { $null = [Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType=WindowsRuntime]; $reader = [Windows.Storage.Streams.DataReader]::new($stream.GetInputStreamAt(0)); $null = $reader.LoadAsync([uint32]$stream.Size).GetAwaiter().GetResult(); $bytes = New-Object byte[] ([int]$stream.Size); $reader.ReadBytes($bytes); $artB64 = [Convert]::ToBase64String($bytes); $reader.Dispose(); $stream.Dispose() } } } catch {}`,
    '[pscustomobject]@{ status = $st; title = $t; artist = $a; positionMs = $posMs; durationMs = $durMs; canSeek = $canSeek; activePlayer = [string]$sess.SourceAppUserModelId; players = $players; artworkBase64 = $artB64 } | ConvertTo-Json -Compress',
  ].join('; ');
}

const WIN_MEDIA_STATE_SCRIPT = buildWinMediaStateScript('');

const WIN_AUDIO_CSHARP = [
  'using System;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'public class AbAudio {',
  '  [DllImport("ole32.dll")] static extern int PropVariantClear(ref PropVariant pvar);',
  '  [StructLayout(LayoutKind.Sequential)] struct PropertyKey { public Guid fmtid; public uint pid; }',
  '  [StructLayout(LayoutKind.Sequential)] struct PropVariant {',
  '    public ushort vt; public ushort r1; public ushort r2; public ushort r3;',
  '    public IntPtr p; public IntPtr p2;',
  '    public string AsString() { return vt == 31 && p != IntPtr.Zero ? Marshal.PtrToStringUni(p) : ""; }',
  '  }',
  '  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class DevEnum {}',
  '  [ComImport, Guid("294935CE-F637-4E7C-A41B-AB255460B862")] class PolicyConfigVista {}',
  '  [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IMMDeviceCollection { int GetCount(out uint count); int Item(uint index, out IMMDevice dev); }',
  '  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IPropertyStore { int GetCount(out uint count); int GetAt(uint index, out PropertyKey key); int GetValue(ref PropertyKey key, out PropVariant val); }',
  '  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IMMDeviceEnumerator { int EnumAudioEndpoints(int df, int stateMask, out IMMDeviceCollection devs); int GetDefaultAudioEndpoint(int df, int role, out IMMDevice dev); }',
  '  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IMMDevice { int Activate(ref Guid id, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object iface); int OpenPropertyStore(int access, out IPropertyStore props); int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id); }',
  '  [ComImport, Guid("568B9108-44BF-40B4-9006-86AFE5B5A620"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IPolicyConfigVista {',
  '    int _0(); int _1(); int _2(); int _3(); int _4(); int _5(); int _6(); int _7(); int _8();',
  '    int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string id, int role);',
  '  }',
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
  '  public static string ListOutputs() {',
  '    var en = (IMMDeviceEnumerator)(new DevEnum());',
  '    string defId = "";',
  '    try { IMMDevice d; if (en.GetDefaultAudioEndpoint(0, 1, out d) == 0 && d != null) { d.GetId(out defId); } } catch {}',
  '    IMMDeviceCollection col;',
  '    if (en.EnumAudioEndpoints(0, 1, out col) != 0 || col == null) return "";',
  '    uint n; col.GetCount(out n);',
  '    var pk = new PropertyKey { fmtid = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"), pid = 14 };',
  '    var sb = new StringBuilder();',
  '    for (uint i = 0; i < n && i < 20; i++) {',
  '      IMMDevice dev; if (col.Item(i, out dev) != 0 || dev == null) continue;',
  '      string id; if (dev.GetId(out id) != 0 || string.IsNullOrEmpty(id)) continue;',
  '      string name = id;',
  '      try {',
  '        IPropertyStore ps;',
  '        if (dev.OpenPropertyStore(0, out ps) == 0 && ps != null) {',
  '          PropVariant pv;',
  '          if (ps.GetValue(ref pk, out pv) == 0) {',
  '            try { var s = pv.AsString(); if (!string.IsNullOrEmpty(s)) name = s; } finally { PropVariantClear(ref pv); }',
  '          }',
  '        }',
  '      } catch {}',
  '      name = name.Replace("\\t", " ").Replace("\\r", " ").Replace("\\n", " ").Trim();',
  '      sb.Append(id).Append("\\t").Append(name).Append("\\t").Append(id == defId ? "true" : "false").Append("\\n");',
  '    }',
  '    return sb.ToString();',
  '  }',
  '  public static void SetDefault(string id) {',
  '    var pc = (IPolicyConfigVista)(new PolicyConfigVista());',
  '    int hr = pc.SetDefaultEndpoint(id, 0);',
  '    if (hr != 0) Marshal.ThrowExceptionForHR(hr);',
  '    pc.SetDefaultEndpoint(id, 1);',
  '    pc.SetDefaultEndpoint(id, 2);',
  '  }',
  '}',
].join('\n');

function buildWinAudioScript(callExpr) {
  return `Add-Type -TypeDefinition @'\n${WIN_AUDIO_CSHARP}\n'@; ${callExpr}`;
}

function buildPowerShellCommand(script) {
  return {
    file: 'powershell.exe',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      script,
    ],
  };
}

function buildMediaCommandArgs(platform, action, options = {}) {
  const normalized = normalizeMediaAction(action);
  if (!normalized) return null;
  const player = normalizePlayerName(options.player) || '';

  if (platform === 'darwin') {
    if (options.nowPlayingBin) {
      return {
        file: options.nowPlayingBin,
        args: [MAC_NOW_PLAYING_ACTION[normalized]],
      };
    }
    const script = buildMacAppleScriptCommand(normalized, player);
    if (!script) return null;
    return {
      file: 'osascript',
      args: ['-e', script],
    };
  }
  if (platform === 'linux') {
    const args = player
      ? ['-p', player, LINUX_PLAYERCTL_ACTION[normalized]]
      : [LINUX_PLAYERCTL_ACTION[normalized]];
    return {
      file: 'playerctl',
      args,
    };
  }
  if (platform === 'win32') {
    return buildPowerShellCommand(
      buildWinMediaCommandScript(normalized, player),
    );
  }
  return null;
}

function buildMediaSeekArgs(platform, rawPositionMs, options = {}) {
  const posMs = normalizePositionMs(rawPositionMs);
  if (posMs === null) return null;
  const player = normalizePlayerName(options.player) || '';
  const secondsStr = (posMs / 1000).toFixed(3);

  if (platform === 'darwin') {
    if (options.nowPlayingBin) {
      return {
        file: options.nowPlayingBin,
        args: ['seek', secondsStr],
      };
    }
    return {
      file: 'osascript',
      args: ['-e', buildMacAppleScriptSeek(secondsStr, player)],
    };
  }
  if (platform === 'linux') {
    const args = player
      ? ['-p', player, 'position', secondsStr]
      : ['position', secondsStr];
    return {
      file: 'playerctl',
      args,
    };
  }
  if (platform === 'win32') {
    return buildPowerShellCommand(buildWinMediaSeekScript(posMs, player));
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
    return buildPowerShellCommand(
      buildWinAudioScript(`[AbAudio]::SetVol(${clamped})`),
    );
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
    return buildPowerShellCommand(buildWinAudioScript(callExpr));
  }
  return null;
}

function buildMediaStateArgs(platform, options = {}) {
  const player = normalizePlayerName(options.player) || '';

  if (platform === 'darwin') {
    if (options.nowPlayingBin) {
      return {
        file: options.nowPlayingBin,
        args: ['get'],
      };
    }
    return {
      file: 'osascript',
      args: [
        '-e',
        player ? buildMacMediaStateScript(player) : MAC_MEDIA_STATE_SCRIPT,
      ],
    };
  }
  if (platform === 'linux') {
    const args = player
      ? ['-p', player, 'metadata', '--format', LINUX_PLAYERCTL_FORMAT]
      : ['metadata', '--format', LINUX_PLAYERCTL_FORMAT];
    return {
      file: 'playerctl',
      args,
    };
  }
  if (platform === 'win32') {
    return buildPowerShellCommand(
      player ? buildWinMediaStateScript(player) : WIN_MEDIA_STATE_SCRIPT,
    );
  }
  return null;
}

function buildListPlayersArgs(platform) {
  if (platform === 'linux') {
    return {
      file: 'playerctl',
      args: ['--list-all'],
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
      buildPowerShellCommand(
        buildWinAudioScript('Write-Output ([AbAudio]::Get())'),
      ),
    ];
  }
  return [];
}

function buildAudioOutputsStateArgs(platform, options = {}) {
  if (platform === 'linux') {
    return [
      {
        file: 'pactl',
        args: ['list', 'sinks'],
      },
      {
        file: 'pactl',
        args: ['get-default-sink'],
      },
    ];
  }
  if (platform === 'win32') {
    return [
      buildPowerShellCommand(
        buildWinAudioScript('Write-Output ([AbAudio]::ListOutputs())'),
      ),
    ];
  }
  if (platform === 'darwin' && options.audioSwitchBin) {
    return [
      {
        file: options.audioSwitchBin,
        args: ['-a', '-t', 'output', '-f', 'json'],
      },
      {
        file: options.audioSwitchBin,
        args: ['-c', '-t', 'output', '-f', 'json'],
      },
    ];
  }
  return [];
}

function buildAudioOutputSelectArgs(platform, rawOutputId, options = {}) {
  const outputId = normalizeAudioOutputId(rawOutputId);
  if (!outputId) return null;

  if (platform === 'linux') {
    return {
      file: 'pactl',
      args: ['set-default-sink', outputId],
    };
  }
  if (platform === 'win32') {
    return buildPowerShellCommand(
      buildWinAudioScript(`[AbAudio]::SetDefault('${outputId}')`),
    );
  }
  if (platform === 'darwin' && options.audioSwitchBin) {
    return {
      file: options.audioSwitchBin,
      args: ['-t', 'output', '-u', outputId],
    };
  }
  return null;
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

function parsePlayerListOutput(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return [];
  const seen = new Set();
  const players = [];
  for (const line of stdout.split(/\r?\n/)) {
    const cleaned = normalizePlayerName(line);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      players.push(cleaned);
      if (players.length >= 20) break;
    }
  }
  return players;
}

function parseNonNegativeInt(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw.trim());
    if (Number.isFinite(n) && n >= 0) {
      return Math.round(n);
    }
  }
  return null;
}

function normalizePlayersArray(rawPlayers, activePlayer) {
  const seen = new Set();
  const list = [];
  if (Array.isArray(rawPlayers)) {
    for (const item of rawPlayers) {
      const cleaned = normalizePlayerName(item);
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        list.push(cleaned);
        if (list.length >= 20) break;
      }
    }
  }
  if (activePlayer && !seen.has(activePlayer)) {
    list.unshift(activePlayer);
  }
  return list;
}

function parseRichMediaStateOutput(
  stdout,
  { platform = '', artworkCache = null } = {},
) {
  const empty = {
    status: 'stopped',
    title: '',
    artist: '',
    positionMs: null,
    durationMs: null,
    canSeek: false,
    activePlayer: '',
    players: [],
    artworkHash: null,
  };
  if (typeof stdout !== 'string' || !stdout.trim()) {
    return empty;
  }

  const trimmed = stdout.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return empty;
      }
      const title =
        typeof parsed.title === 'string'
          ? parsed.title.trim().slice(0, 200)
          : '';
      const artist =
        typeof parsed.artist === 'string'
          ? parsed.artist.trim().slice(0, 200)
          : '';

      let positionMs = parseNonNegativeInt(parsed.positionMs);
      if (
        positionMs === null &&
        typeof parsed.elapsedTime === 'number' &&
        Number.isFinite(parsed.elapsedTime) &&
        parsed.elapsedTime >= 0
      ) {
        positionMs = Math.round(parsed.elapsedTime * 1000);
      }

      let durationMs = parseNonNegativeInt(parsed.durationMs);
      if (
        durationMs === null &&
        typeof parsed.duration === 'number' &&
        Number.isFinite(parsed.duration) &&
        parsed.duration >= 0
      ) {
        durationMs = Math.round(parsed.duration * 1000);
      }

      let status = 'unknown';
      if (typeof parsed.status === 'string' && parsed.status.trim() !== '') {
        status = normalizePlaybackStatus(parsed.status);
      } else if (typeof parsed.playing === 'boolean') {
        if (parsed.playing) {
          status = 'playing';
        } else if (title || (durationMs !== null && durationMs > 0)) {
          status = 'paused';
        } else {
          status = 'stopped';
        }
      } else if (!title && durationMs === null) {
        status = 'stopped';
      }

      const rawActive =
        parsed.activePlayer || parsed.bundleIdentifier || parsed.player || '';
      const activePlayer = normalizePlayerName(rawActive) || '';
      const players = normalizePlayersArray(parsed.players, activePlayer);

      const canSeek =
        typeof parsed.canSeek === 'boolean'
          ? parsed.canSeek
          : Boolean(
              durationMs !== null &&
              durationMs > 0 &&
              (status === 'playing' || status === 'paused'),
            );

      let artworkHash = null;
      const b64 = parsed.artworkBase64 || parsed.artworkData || '';
      if (artworkCache && typeof b64 === 'string' && b64.trim()) {
        artworkHash = artworkCache.storeBase64(b64);
      }

      return {
        status,
        title,
        artist,
        positionMs,
        durationMs,
        canSeek,
        activePlayer,
        players,
        artworkHash,
      };
    } catch {
      return empty;
    }
  }

  const firstLine = stdout.split(/\r?\n/)[0] || '';
  const parts = firstLine.split('\t');
  const status = normalizePlaybackStatus(parts[0] || '');
  const title = (parts[1] || '').trim().slice(0, 200);
  const artist = (parts[2] || '').trim().slice(0, 200);

  let positionMs = null;
  let durationMs = null;
  if (platform === 'linux') {
    const posUs = parseNonNegativeInt(parts[3]);
    const durUs = parseNonNegativeInt(parts[4]);
    positionMs = posUs !== null ? Math.floor(posUs / 1000) : null;
    durationMs = durUs !== null && durUs > 0 ? Math.floor(durUs / 1000) : null;
  } else {
    positionMs = parseNonNegativeInt(parts[3]);
    const parsedDur = parseNonNegativeInt(parts[4]);
    durationMs = parsedDur !== null && parsedDur > 0 ? parsedDur : null;
  }

  const activePlayer = normalizePlayerName(parts[5] || '') || '';
  let players = activePlayer ? [activePlayer] : [];
  let artworkHash = null;

  if (platform === 'linux') {
    const artUrl = (parts[6] || '').trim();
    if (artworkCache && artUrl) {
      artworkHash = artworkCache.storeLocalFileUrl(artUrl);
    }
  } else if (platform === 'darwin' && parts[6]) {
    const csvPlayers = parts[6]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    players = normalizePlayersArray(csvPlayers, activePlayer);
  }

  const canSeek = Boolean(
    durationMs !== null &&
    durationMs > 0 &&
    (status === 'playing' || status === 'paused'),
  );

  return {
    status,
    title,
    artist,
    positionMs,
    durationMs,
    canSeek,
    activePlayer,
    players,
    artworkHash,
  };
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

function finalizeAudioOutputs(rawOutputs, defaultId = '') {
  const seen = new Set();
  const outputs = [];
  let activeId = normalizeAudioOutputId(defaultId) || '';

  for (const item of rawOutputs) {
    if (!item || typeof item !== 'object') continue;
    const id = normalizeAudioOutputId(item.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawName = typeof item.name === 'string' ? item.name.trim() : '';
    const name = (rawName || id).slice(0, MAX_AUDIO_OUTPUT_NAME_LEN);
    const isDefault = activeId ? id === activeId : Boolean(item.isDefault);
    if (isDefault && !activeId) {
      activeId = id;
    }
    outputs.push({ id, name, isDefault });
    if (outputs.length >= MAX_AUDIO_OUTPUTS) break;
  }

  if (activeId) {
    let matched = false;
    for (const out of outputs) {
      out.isDefault = out.id === activeId;
      if (out.isDefault) matched = true;
    }
    if (!matched) {
      activeId = '';
    }
  }

  return { audioOutputs: outputs, activeAudioOutputId: activeId };
}

function parsePactlSinksOutput(sinksStdout, defaultSinkStdout = '') {
  if (typeof sinksStdout !== 'string' || !sinksStdout.trim()) {
    return { audioOutputs: [], activeAudioOutputId: '' };
  }
  const defaultSink = normalizeAudioOutputId(defaultSinkStdout) || '';
  const rawOutputs = [];
  let current = null;

  const flush = () => {
    if (current && current.id) {
      rawOutputs.push({
        id: current.id,
        name: current.description || current.id,
        isDefault: Boolean(defaultSink && current.id === defaultSink),
      });
    }
    current = null;
  };

  for (const line of sinksStdout.split(/\r?\n/)) {
    if (/^Sink #\d+/.test(line)) {
      flush();
      current = { id: '', description: '' };
      continue;
    }
    if (!current) continue;
    const nameMatch = line.match(/^\s{1,4}Name:\s*(.+)$/);
    if (nameMatch && !current.id) {
      current.id = nameMatch[1].trim();
      continue;
    }
    const descMatch = line.match(/^\s{1,4}Description:\s*(.+)$/);
    if (descMatch && !current.description) {
      current.description = descMatch[1].trim();
    }
  }
  flush();

  return finalizeAudioOutputs(rawOutputs, defaultSink);
}

function parseTabAudioOutputs(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    return { audioOutputs: [], activeAudioOutputId: '' };
  }
  const rawOutputs = [];
  let defaultId = '';
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const id = normalizeAudioOutputId(parts[0] || '');
    if (!id) continue;
    const name = (parts[1] || '').trim() || id;
    const isDefault =
      String(parts[2] || '')
        .trim()
        .toLowerCase() === 'true';
    if (isDefault && !defaultId) {
      defaultId = id;
    }
    rawOutputs.push({ id, name, isDefault });
  }
  return finalizeAudioOutputs(rawOutputs, defaultId);
}

function parseSwitchAudioSourceLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      const id =
        normalizeAudioOutputId(parsed.uid) ||
        normalizeAudioOutputId(
          parsed.id !== undefined ? String(parsed.id) : '',
        );
      if (!id) return null;
      const name =
        typeof parsed.name === 'string' && parsed.name.trim()
          ? parsed.name.trim()
          : id;
      return { id, name };
    } catch {
      return null;
    }
  }
  const id = normalizeAudioOutputId(trimmed);
  if (!id) return null;
  return { id, name: trimmed };
}

function parseSwitchAudioSourceOutputs(listStdout, currentStdout = '') {
  if (typeof listStdout !== 'string' || !listStdout.trim()) {
    return { audioOutputs: [], activeAudioOutputId: '' };
  }
  const currentEntry = parseSwitchAudioSourceLine(
    String(currentStdout || '').split(/\r?\n/)[0] || '',
  );
  const defaultId = currentEntry ? currentEntry.id : '';
  const rawOutputs = [];
  for (const line of listStdout.split(/\r?\n/)) {
    const parsed = parseSwitchAudioSourceLine(line);
    if (!parsed) continue;
    rawOutputs.push({
      id: parsed.id,
      name: parsed.name,
      isDefault: Boolean(defaultId && parsed.id === defaultId),
    });
  }
  return finalizeAudioOutputs(rawOutputs, defaultId);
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
        maxBuffer: 1024 * 1024,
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

function createOsMediaController({
  platform = process.platform,
  whichSync = defaultWhichSync,
  execFileAsync = defaultExecFileAsync,
  nowFn = Date.now,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  readArtworkFile = readLocalFileBounded,
} = {}) {
  const nowPlayingBin =
    platform === 'darwin' ? findMacNowPlayingBinary(whichSync) : null;
  const audioSwitchBin =
    platform === 'darwin' ? findMacAudioSwitchBinary(whichSync) : null;
  const capabilities = probeOsMediaCapabilities({ platform, whichSync });
  const artworkCache = createArtworkCache({ readFileFn: readArtworkFile });
  let selectedPlayer = '';

  function getCapabilities() {
    return { ...capabilities };
  }

  function buildDisabledState() {
    return {
      enabled: false,
      title: '',
      artist: '',
      status: 'stopped',
      positionMs: null,
      durationMs: null,
      canSeek: false,
      activePlayer: '',
      players: [],
      artworkHash: null,
      volume: null,
      muted: null,
      audioOutputs: [],
      activeAudioOutputId: '',
      capabilities: getCapabilities(),
      updatedAt: nowFn(),
    };
  }

  function getCommandOptions() {
    return {
      player: selectedPlayer,
      nowPlayingBin,
      audioSwitchBin,
    };
  }

  async function readState({ enabled = true } = {}) {
    if (!enabled) {
      return buildDisabledState();
    }

    let media = {
      status: 'stopped',
      title: '',
      artist: '',
      positionMs: null,
      durationMs: null,
      canSeek: false,
      activePlayer: '',
      players: [],
      artworkHash: null,
    };
    let volume = null;
    let muted = null;
    let audioOutputs = [];
    let activeAudioOutputId = '';

    if (capabilities.media) {
      let listedPlayers = [];
      const listCmd = buildListPlayersArgs(platform);
      if (listCmd) {
        try {
          const listOut = await execFileAsync(
            listCmd.file,
            listCmd.args,
            timeoutMs,
          );
          listedPlayers = parsePlayerListOutput(listOut);
          if (selectedPlayer && !listedPlayers.includes(selectedPlayer)) {
            selectedPlayer = '';
          }
        } catch {
          listedPlayers = [];
        }
      }

      const cmd = buildMediaStateArgs(platform, getCommandOptions());
      if (cmd) {
        try {
          const stdout = await execFileAsync(cmd.file, cmd.args, timeoutMs);
          media = parseRichMediaStateOutput(stdout, {
            platform,
            artworkCache,
          });
        } catch {
          media = {
            status: 'stopped',
            title: '',
            artist: '',
            positionMs: null,
            durationMs: null,
            canSeek: false,
            activePlayer: '',
            players: [],
            artworkHash: null,
          };
        }
      }

      if (listedPlayers.length > 0) {
        media.players = normalizePlayersArray(
          listedPlayers,
          media.activePlayer || selectedPlayer,
        );
      }
      if (!media.activePlayer && selectedPlayer) {
        media.activePlayer = selectedPlayer;
      }
    }

    if (capabilities.volume) {
      const cmds = buildVolumeStateArgs(platform);
      if (platform === 'linux' && cmds.length === 2) {
        try {
          const volOut = await execFileAsync(
            cmds[0].file,
            cmds[0].args,
            timeoutMs,
          );
          volume = parsePactlVolumeOutput(volOut);
        } catch {
          volume = null;
        }
        try {
          const muteOut = await execFileAsync(
            cmds[1].file,
            cmds[1].args,
            timeoutMs,
          );
          muted = parsePactlMuteOutput(muteOut);
        } catch {
          muted = null;
        }
      } else if (cmds.length >= 1) {
        try {
          const out = await execFileAsync(
            cmds[0].file,
            cmds[0].args,
            timeoutMs,
          );
          const parsed = parseTabVolumeOutput(out);
          volume = parsed.volume;
          muted = parsed.muted;
        } catch {
          volume = null;
          muted = null;
        }
      }
    }

    if (capabilities.outputSwitch) {
      const outputCmds = buildAudioOutputsStateArgs(
        platform,
        getCommandOptions(),
      );
      if (platform === 'linux' && outputCmds.length === 2) {
        let sinksOut = '';
        let defaultSinkOut = '';
        try {
          sinksOut = await execFileAsync(
            outputCmds[0].file,
            outputCmds[0].args,
            timeoutMs,
          );
        } catch {
          sinksOut = '';
        }
        try {
          defaultSinkOut = await execFileAsync(
            outputCmds[1].file,
            outputCmds[1].args,
            timeoutMs,
          );
        } catch {
          defaultSinkOut = '';
        }
        const parsedOutputs = parsePactlSinksOutput(sinksOut, defaultSinkOut);
        audioOutputs = parsedOutputs.audioOutputs;
        activeAudioOutputId = parsedOutputs.activeAudioOutputId;
      } else if (platform === 'win32' && outputCmds.length >= 1) {
        try {
          const out = await execFileAsync(
            outputCmds[0].file,
            outputCmds[0].args,
            timeoutMs,
          );
          const parsedOutputs = parseTabAudioOutputs(out);
          audioOutputs = parsedOutputs.audioOutputs;
          activeAudioOutputId = parsedOutputs.activeAudioOutputId;
        } catch {
          audioOutputs = [];
          activeAudioOutputId = '';
        }
      } else if (platform === 'darwin' && outputCmds.length === 2) {
        let listOut = '';
        let currentOut = '';
        try {
          listOut = await execFileAsync(
            outputCmds[0].file,
            outputCmds[0].args,
            timeoutMs,
          );
        } catch {
          listOut = '';
        }
        try {
          currentOut = await execFileAsync(
            outputCmds[1].file,
            outputCmds[1].args,
            timeoutMs,
          );
        } catch {
          currentOut = '';
        }
        const parsedOutputs = parseSwitchAudioSourceOutputs(
          listOut,
          currentOut,
        );
        audioOutputs = parsedOutputs.audioOutputs;
        activeAudioOutputId = parsedOutputs.activeAudioOutputId;
      }
    }

    return {
      enabled: true,
      title: media.title,
      artist: media.artist,
      status: media.status,
      positionMs: media.positionMs,
      durationMs: media.durationMs,
      canSeek: media.canSeek,
      activePlayer: media.activePlayer,
      players: media.players,
      artworkHash: media.artworkHash,
      volume,
      muted,
      audioOutputs,
      activeAudioOutputId,
      capabilities: getCapabilities(),
      updatedAt: nowFn(),
    };
  }

  async function runControllerCommand({
    capability,
    buildCommand,
    unavailableMessage,
    failureMessage,
  }) {
    if (!capabilities[capability]) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: unavailableMessage,
      };
    }
    const cmd = buildCommand();
    if (!cmd) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: unavailableMessage,
      };
    }
    try {
      await execFileAsync(cmd.file, cmd.args, timeoutMs);
      const state = await readState({ enabled: true });
      return { ok: true, state };
    } catch {
      return {
        ok: false,
        code: 'EXECUTION_FAILED',
        reason: 'execution_failed',
        message: failureMessage,
      };
    }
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
    return runControllerCommand({
      capability: 'media',
      buildCommand: () =>
        buildMediaCommandArgs(platform, normalized, getCommandOptions()),
      unavailableMessage: 'Media playback control is unavailable on this host',
      failureMessage: 'Failed to execute host media command',
    });
  }

  async function seek(rawPositionMs) {
    const posMs = normalizePositionMs(rawPositionMs);
    if (posMs === null) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_position',
        message: 'Seek position must be a non-negative number in milliseconds',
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
    const cmd = buildMediaSeekArgs(platform, posMs, getCommandOptions());
    if (!cmd) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Media seeking is unavailable on this host',
      };
    }
    try {
      await execFileAsync(cmd.file, cmd.args, timeoutMs);
      const state = await readState({ enabled: true });
      return { ok: true, state };
    } catch {
      return {
        ok: false,
        code: 'EXECUTION_FAILED',
        reason: 'execution_failed',
        message: 'Failed to seek host media playback',
      };
    }
  }

  async function selectPlayer(rawPlayer) {
    const cleaned = normalizePlayerName(rawPlayer);
    if (cleaned === null) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_player',
        message: 'Invalid media player identifier',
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
    selectedPlayer = cleaned;
    const state = await readState({ enabled: true });
    return { ok: true, state };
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
    return runControllerCommand({
      capability: 'volume',
      buildCommand: () => buildVolumeSetArgs(platform, clamped),
      unavailableMessage: 'Volume control is unavailable on this host',
      failureMessage: 'Failed to update host volume',
    });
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
    return runControllerCommand({
      capability: 'volume',
      buildCommand: () =>
        buildVolumeMuteArgs(
          platform,
          typeof rawMuted === 'boolean' ? rawMuted : null,
        ),
      unavailableMessage: 'Volume mute control is unavailable on this host',
      failureMessage: 'Failed to toggle host mute',
    });
  }

  async function selectAudioOutput(rawOutputId) {
    const outputId = normalizeAudioOutputId(rawOutputId);
    if (!outputId) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_output_id',
        message: 'Invalid audio output identifier',
      };
    }
    return runControllerCommand({
      capability: 'outputSwitch',
      buildCommand: () =>
        buildAudioOutputSelectArgs(platform, outputId, getCommandOptions()),
      unavailableMessage: 'Audio output switching is unavailable on this host',
      failureMessage: 'Failed to switch host audio output',
    });
  }

  function getArtwork(hash) {
    return artworkCache.get(hash);
  }

  function storeArtwork(buffer) {
    return artworkCache.store(buffer);
  }

  return {
    getCapabilities,
    buildDisabledState,
    readState,
    executeMediaCommand,
    seek,
    selectPlayer,
    setVolume,
    setMute,
    selectAudioOutput,
    getArtwork,
    storeArtwork,
  };
}

function mediaStateSignature(state) {
  if (!state || typeof state !== 'object') return '';
  return JSON.stringify({
    enabled: Boolean(state.enabled),
    title: state.title || '',
    artist: state.artist || '',
    status: state.status || 'unknown',
    positionMs: state.positionMs ?? null,
    durationMs: state.durationMs ?? null,
    canSeek: Boolean(state.canSeek),
    activePlayer: state.activePlayer || '',
    players: Array.isArray(state.players) ? state.players : [],
    artworkHash: state.artworkHash ?? null,
    volume: state.volume ?? null,
    muted: state.muted ?? null,
    audioOutputs: Array.isArray(state.audioOutputs) ? state.audioOutputs : [],
    activeAudioOutputId: state.activeAudioOutputId || '',
    media: Boolean(state.capabilities?.media),
    volCap: Boolean(state.capabilities?.volume),
    outputSwitch: Boolean(state.capabilities?.outputSwitch),
    nowPlaying: Boolean(state.capabilities?.nowPlaying),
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

  function shouldPoll() {
    if (stopped || !started) return false;
    if (!isEnabled() || !hasClients()) return false;
    const caps = controller.getCapabilities();
    return Boolean(caps.media || caps.volume || caps.outputSwitch);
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
      if (hasClients() && (forceBroadcast || lastSignature !== '')) {
        emitIfChanged(controller.buildDisabledState(), forceBroadcast);
      }
      return;
    }
    if (!hasClients()) {
      clearTimer();
      return;
    }
    if (!shouldPoll()) {
      clearTimer();
      emitIfChanged(
        {
          enabled: true,
          title: '',
          artist: '',
          status: 'stopped',
          positionMs: null,
          durationMs: null,
          canSeek: false,
          activePlayer: '',
          players: [],
          artworkHash: null,
          volume: null,
          muted: null,
          audioOutputs: [],
          activeAudioOutputId: '',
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
  MAX_ARTWORK_BYTES,
  clampVolume,
  normalizeMediaAction,
  normalizePositionMs,
  normalizePlayerName,
  normalizeAudioOutputId,
  normalizePlaybackStatus,
  isValidArtworkHash,
  detectArtworkMimeType,
  createArtworkCache,
  probeOsMediaCapabilities,
  buildMediaCommandArgs,
  buildMediaSeekArgs,
  buildVolumeSetArgs,
  buildVolumeMuteArgs,
  buildMediaStateArgs,
  buildListPlayersArgs,
  buildVolumeStateArgs,
  buildAudioOutputsStateArgs,
  buildAudioOutputSelectArgs,
  parseMediaStateOutput,
  parseRichMediaStateOutput,
  parsePlayerListOutput,
  parseTabVolumeOutput,
  parsePactlVolumeOutput,
  parsePactlMuteOutput,
  parsePactlSinksOutput,
  parseTabAudioOutputs,
  parseSwitchAudioSourceOutputs,
  mediaStateSignature,
  createOsMediaController,
  createOsMediaPoller,
  getOsMediaController,
  setOsMediaControllerForTest,
};
