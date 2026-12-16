import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { AlertCircle, Check, Copy, ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { AirBridgeEmblem } from './AirBridgeLogo';
import { useTheme } from '../hooks/useTheme';
import { serverUrl } from '../utils/serverUrl';
import { copyToClipboard } from '../utils/clipboard';

type NativeRuntime = {
  sendNativeMessage: (host: string, message: { action: string }) => Promise<unknown>;
};
type NativeChrome = { runtime?: NativeRuntime };
type StartupIssue = 'setup' | 'start' | 'timeout' | 'disabled';
type StartupResult = { ready: true } | { ready: false; issue: StartupIssue; message?: string };
type HostOs = 'macos' | 'windows' | 'linux';

interface OsSetupGuide {
  id: HostOs;
  label: string;
  command: string;
  steps: Array<{ before?: string; code?: string; after?: string; extraCode?: string; tail?: string }>;
}

function getExtensionId(): string {
  return (
    (globalThis as typeof globalThis & { chrome?: { runtime?: { id?: string } } }).chrome?.runtime?.id ||
    'YOUR_EXTENSION_ID'
  );
}

function getOsSetupGuides(extensionId: string): Record<HostOs, OsSetupGuide> {
  const macCommand = `bash extension/install-host-macos.command ${extensionId}`;
  return {
    macos: {
      id: 'macos',
      label: 'macOS',
      command: macCommand,
      steps: [
        { before: 'Open the AirBridge extension folder.' },
        {
          before: 'In Terminal, run ',
          code: macCommand,
          after: ' from the AirBridge project folder.',
        },
        { before: 'Return here and retry the connection.' },
      ],
    },
    windows: {
      id: 'windows',
      label: 'Windows',
      command: 'start.bat',
      steps: [
        { before: 'Open the AirBridge folder.' },
        {
          before: 'Run ',
          code: 'start.bat',
          after: ' to launch the local host, or ',
          extraCode: 'install-service-windows.bat',
          tail: ' to run it in the background.',
        },
        { before: 'Return here and retry the connection.' },
      ],
    },
    linux: {
      id: 'linux',
      label: 'Linux',
      command: './start.sh',
      steps: [
        { before: 'Open a terminal in the AirBridge folder.' },
        { before: 'Run ', code: './start.sh', after: ' to start the local AirBridge host.' },
        { before: 'Return here and retry the connection.' },
      ],
    },
  };
}

function detectHostOs(): HostOs {
  if (typeof navigator === 'undefined') return 'macos';
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const raw = `${nav.userAgentData?.platform || ''} ${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();
  if (raw.includes('win')) return 'windows';
  if (raw.includes('mac') || raw.includes('darwin')) return 'macos';
  if (raw.includes('linux') || raw.includes('x11') || raw.includes('ubuntu') || raw.includes('fedora')) return 'linux';
  return 'macos';
}

function isLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.local')) return true;
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (!ipv4Match) return false;
  const octets = ipv4Match.slice(1).map(Number);
  if (octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function validateLanHostUrl(rawInput: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter a local address such as http://192.168.1.42:5050.' };
  }

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  const candidate = hasScheme ? trimmed : `http://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: 'Enter a valid local HTTP address such as http://192.168.1.42:5050.' };
  }

  if (parsed.protocol !== 'http:') {
    return { ok: false, error: 'Only local http:// addresses are supported.' };
  }

  if (!isLocalHostname(parsed.hostname)) {
    return { ok: false, error: 'Enter a local Wi-Fi IP (e.g. 192.168.1.42:5050), localhost, or .local address.' };
  }

  if (!hasScheme && !parsed.port && !trimmed.includes('/')) {
    parsed.port = '5050';
  }

  return { ok: true, url: parsed.href };
}

let startupPromise: Promise<StartupResult> | undefined;

async function isHostReady(timeout = 1200): Promise<boolean> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), Math.max(1, timeout));
  try {
    const response = await fetch(serverUrl('/api/info'), { signal: controller.signal, cache: 'no-store' });
    if (!response.ok) return false;
    const info: unknown = await response.json();
    if (!info || typeof info !== 'object') return false;
    const details = info as Record<string, unknown>;
    return typeof details.hostname === 'string' && typeof details.platform === 'string' &&
      typeof details.downloadsDir === 'string' && details.isHost === true;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

async function launchHost(deadline: number): Promise<StartupResult> {
  const runtime = (globalThis as typeof globalThis & { chrome?: NativeChrome }).chrome?.runtime;
  if (!runtime?.sendNativeMessage) return { ready: false, issue: 'setup' };
  const timedOut = Symbol('timeout');
  let timer: number | undefined;
  try {
    const response = await Promise.race([
      runtime.sendNativeMessage('com.airbridge.host', { action: 'ensureServer' }),
      new Promise<typeof timedOut>(resolve => {
        timer = window.setTimeout(() => resolve(timedOut), Math.max(0, deadline - Date.now()));
      }),
    ]);
    if (response === timedOut) return { ready: false, issue: 'timeout' };
    const success = response && typeof response === 'object' && (response as Record<string, unknown>).ok === true;
    const message = response && typeof response === 'object' && typeof (response as Record<string, unknown>).error === 'string'
      ? String((response as Record<string, unknown>).error).slice(0, 300)
      : undefined;
    return success ? { ready: true } : { ready: false, issue: 'start', message };
  } catch (err) {
    const error = err instanceof Error
      ? err.message
      : typeof err === 'object' && err !== null && 'message' in err && typeof (err as { message?: unknown }).message === 'string'
      ? (err as { message: string }).message
      : typeof err === 'string'
      ? err
      : '';
    const setupRequired = !error || /not found|forbidden|not registered|not installed|native messaging host/i.test(error);
    return { ready: false, issue: setupRequired ? 'setup' : 'start' };
  } finally {
    window.clearTimeout(timer);
  }
}

async function startHost(): Promise<StartupResult> {
  const deadline = Date.now() + 25000;
  if (await isHostReady()) return { ready: true };
  const result = await launchHost(deadline);
  if (!result.ready) return result;
  while (Date.now() < deadline) {
    if (await isHostReady(Math.min(1200, deadline - Date.now()))) return { ready: true };
    await new Promise(resolve => window.setTimeout(resolve, Math.max(0, Math.min(250, deadline - Date.now()))));
  }
  return { ready: false, issue: 'timeout' };
}

function getStartup(): Promise<StartupResult> {
  try {
    if (localStorage.getItem('airbridge_server_enabled') === 'false') {
      return Promise.resolve({ ready: false, issue: 'disabled' });
    }
  } catch {}
  startupPromise ??= startHost();
  return startupPromise;
}

export function ExtensionHostGate({ children }: { children: ReactNode }) {
  useTheme();
  const [state, setState] = useState<StartupResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [selectedOs, setSelectedOs] = useState<HostOs>(() => detectHostOs());
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [lanHostInput, setLanHostInput] = useState('');
  const [lanHostError, setLanHostError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void getStartup().then(result => { if (active) setState(result); });
    return () => { active = false; };
  }, [attempt]);

  if (state?.ready) return children;

  const needsSetup = state && !state.ready && state.issue === 'setup';
  const isDisabled = state && !state.ready && state.issue === 'disabled';
  const osGuides = getOsSetupGuides(getExtensionId());
  const activeGuide = osGuides[selectedOs];

  const retry = () => {
    try { localStorage.removeItem('airbridge_server_enabled'); } catch {}
    startupPromise = undefined;
    setState(null);
    setAttempt(value => value + 1);
  };

  const handleCopyCommand = async () => {
    const ok = await copyToClipboard(activeGuide.command);
    if (ok) {
      setCopiedCommand(true);
      window.setTimeout(() => setCopiedCommand(false), 1800);
    }
  };

  const handleOpenLanHost = (e: FormEvent) => {
    e.preventDefault();
    const validation = validateLanHostUrl(lanHostInput);
    if (!validation.ok) {
      setLanHostError(validation.error);
      return;
    }
    setLanHostError(null);
    window.open(validation.url, '_blank', 'noopener,noreferrer');
  };

  return (
    <main className="min-h-screen flex items-center justify-center p-5" style={{ background: 'var(--surface)', color: 'var(--text-primary)' }}>
      <section className="ab-card w-full max-w-md p-6 sm:p-8">
        <div className="flex items-center gap-3 mb-7">
          <span className="w-10 h-10 rounded-xl flex items-center justify-center" style={{ background: 'var(--text-primary)', color: 'var(--surface)' }}><AirBridgeEmblem className="w-5 h-5" /></span>
          <span className="text-lg font-bold">AirBridge</span>
        </div>
        {!state ? (
          <div role="status" className="flex items-start gap-3">
            <Loader2 className="w-5 h-5 animate-spin mt-0.5 shrink-0" style={{ color: 'var(--accent)' }} />
            <div>
              <h1 className="font-semibold text-base">Starting AirBridge</h1>
              <p className="text-sm mt-2 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>Preparing this computer for devices to connect.</p>
            </div>
          </div>
        ) : (
          <div className="space-y-5">
            <div>
              <div className="flex items-center gap-2.5">
                <AlertCircle className="w-5 h-5 shrink-0" style={{ color: 'var(--accent)' }} />
                <h1 className="font-semibold text-lg">{needsSetup ? 'Finish AirBridge setup' : isDisabled ? 'AirBridge is turned off' : 'AirBridge could not start'}</h1>
              </div>
              <p className="text-sm mt-3 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                {needsSetup
                  ? `Start the local AirBridge host on this ${activeGuide.label} computer, or open an existing LAN host below.`
                  : isDisabled
                  ? 'The local server is stopped. Turn it on from the AirBridge extension menu when you want to share files again.'
                  : state.ready === false && state.message
                  ? state.message
                  : 'The local service is taking longer to respond. Try connecting again.'}
              </p>
            </div>
            {needsSetup && (
              <div className="space-y-3.5">
                <div
                  className="grid grid-cols-3 gap-1 p-1 rounded-xl"
                  style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                  role="tablist"
                  aria-label="Operating system setup steps"
                >
                  {(['macos', 'windows', 'linux'] as HostOs[]).map((osKey) => {
                    const guide = osGuides[osKey];
                    const active = selectedOs === osKey;
                    return (
                      <button
                        key={osKey}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => {
                          setSelectedOs(osKey);
                          setCopiedCommand(false);
                        }}
                        className="apple-press py-1.5 px-2 rounded-lg text-xs font-semibold transition-colors"
                        style={
                          active
                            ? { background: 'var(--surface)', color: 'var(--text-primary)', border: '1px solid var(--border)' }
                            : { color: 'var(--text-secondary)', border: '1px solid transparent' }
                        }
                      >
                        {guide.label}
                      </button>
                    );
                  })}
                </div>

                <ol className="list-decimal pl-5 text-sm space-y-2 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  {activeGuide.steps.map((step, idx) => (
                    <li key={idx}>
                      {step.before}
                      {step.code && (
                        <span className="font-mono text-xs break-all" style={{ color: 'var(--text-primary)' }}>
                          {step.code}
                        </span>
                      )}
                      {step.after}
                      {step.extraCode && (
                        <span className="font-mono text-xs break-all" style={{ color: 'var(--text-primary)' }}>
                          {step.extraCode}
                        </span>
                      )}
                      {step.tail}
                    </li>
                  ))}
                </ol>

                <div
                  className="flex items-center justify-between gap-2 rounded-xl px-3 py-2"
                  style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                >
                  <code className="text-xs font-mono truncate select-all" style={{ color: 'var(--text-primary)' }}>
                    {activeGuide.command}
                  </code>
                  <button
                    type="button"
                    onClick={handleCopyCommand}
                    className="ab-btn ab-btn-ghost h-7 px-2.5 text-xs shrink-0"
                  >
                    {copiedCommand ? (
                      <>
                        <Check className="w-3.5 h-3.5" style={{ color: 'var(--success)' }} />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}

            <button type="button" className="ab-btn ab-btn-primary w-full" onClick={retry}>
              <RefreshCw className="w-4 h-4" />
              {isDisabled ? 'Start AirBridge' : 'Retry connection'}
            </button>

            <div className="pt-4 space-y-2.5" style={{ borderTop: '1px solid var(--border)' }}>
              <div>
                <h2 className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                  Open an existing LAN host
                </h2>
                <p className="text-xs mt-0.5 leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                  Already running AirBridge on another computer? Open its local address in a new tab.
                </p>
              </div>
              <form onSubmit={handleOpenLanHost} className="flex items-center gap-2">
                <input
                  type="text"
                  value={lanHostInput}
                  onChange={(e) => {
                    setLanHostInput(e.target.value);
                    if (lanHostError) setLanHostError(null);
                  }}
                  placeholder="http://192.168.1.42:5050"
                  aria-label="LAN host URL"
                  className="ab-input h-9 text-xs font-mono flex-1 min-w-0"
                />
                <button type="submit" className="ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0">
                  <span>Open</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              </form>
              {lanHostError && (
                <p role="alert" className="text-xs" style={{ color: 'var(--danger)' }}>
                  {lanHostError}
                </p>
              )}
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
