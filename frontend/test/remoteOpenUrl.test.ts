import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadLocaleCatalog, translateSecurityAuditEventType } from '../src/i18n/locale.ts';
import { normalizeHandoffUrl, validateStrictHandoffUrl } from '../src/utils/urlLinks.ts';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (relPath: string) =>
  fs.readFileSync(path.resolve(testDir, '../src', relPath), 'utf8');

describe('Opt-in direct host URL launch UI and validation', () => {
  it('exposes host daemon target to paired peers when allowRemoteOpenUrl is enabled and provides a host-only accessible toggle', () => {
    const src = readSrc('components/DeviceRemoteTools.tsx');

    assert.ok(
      src.includes("const supportsOpenUrl = isCapabilitySupported(serverInfo?.capabilities, 'openUrl');"),
      'DeviceRemoteTools must check serverInfo?.capabilities.openUrl'
    );
    assert.ok(
      src.includes('roomSettings?.allowRemoteOpenUrl'),
      'DeviceRemoteTools must read roomSettings.allowRemoteOpenUrl'
    );
    assert.ok(
      src.includes('const canOpenUrlOnHost = supportsOpenUrl && (isHost || allowRemoteOpenUrl);'),
      'Paired peers must be able to target the host daemon when allowRemoteOpenUrl is true'
    );
    assert.ok(
      src.includes("t('tools.sendUrlHostBrowser', { host: hostLabel })"),
      'Paired peers must see a clear host browser target label'
    );
    assert.ok(
      src.includes("result.status === 429"),
      'DeviceRemoteTools must handle HTTP 429 rate-limit responses'
    );
    assert.ok(
      src.includes("t('tools.openUrlRateLimited')"),
      'DeviceRemoteTools must show a localized rate-limit error toast'
    );

    const toggleMatch = src.match(
      /<button[\s\S]*?data-testid="remote-open-url-host-toggle"[\s\S]*?<\/button>/
    );
    assert.ok(toggleMatch, 'Expected remote-open-url-host-toggle switch in DeviceRemoteTools.tsx');
    const toggleMarkup = toggleMatch[0];
    assert.match(toggleMarkup, /role="switch"/);
    assert.match(toggleMarkup, /aria-checked=\{allowRemoteOpenUrl\}/);
    assert.match(toggleMarkup, /aria-labelledby=\{`\$\{openUrlToggleStateId\} \$\{openUrlTitleId\}`\}/);
    assert.match(toggleMarkup, /aria-describedby=\{openUrlDescId\}/);
    assert.match(toggleMarkup, /disabled=\{openUrlHostToggleState\.disabled\}/);
    assert.match(toggleMarkup, /aria-disabled=\{openUrlHostToggleState\['aria-disabled'\]\}/);
    assert.match(toggleMarkup, /aria-busy=\{openUrlHostToggleState\['aria-busy'\]\}/);
    assert.match(toggleMarkup, /<SwitchTrack checked=\{allowRemoteOpenUrl\} \/>/);
  });

  it('keeps the existing 15-second WebSocket open_url_request confirmation toast in urlHandoff.ts unchanged', () => {
    const handoffSrc = readSrc('utils/urlHandoff.ts');
    assert.ok(handoffSrc.includes('durationMs: 15000'));
    assert.ok(handoffSrc.includes("testId: 'url-handoff-open-btn'"));
  });

  it('rejects non-HTTP(S) schemes and oversized URLs on the client before sending', () => {
    assert.equal(normalizeHandoffUrl('https://example.com/article'), 'https://example.com/article');
    assert.equal(normalizeHandoffUrl('http://localhost:5050/test'), 'http://localhost:5050/test');
    assert.equal(normalizeHandoffUrl('file:///etc/passwd'), null);
    assert.equal(normalizeHandoffUrl('javascript:alert(1)'), null);
    assert.equal(normalizeHandoffUrl('data:text/html,hi'), null);
    assert.equal(normalizeHandoffUrl('mailto:test@example.com'), null);
    assert.equal(validateStrictHandoffUrl(`https://example.com/${'a'.repeat(2050)}`), null);
  });

  it('localizes remote_open_url audit events', async () => {
    await loadLocaleCatalog('en');
    assert.equal(
      translateSecurityAuditEventType('en', 'remote_open_url_executed'),
      'Remote URL Opened on Host'
    );
    assert.equal(
      translateSecurityAuditEventType('en', 'remote_open_url_rejected'),
      'Remote URL Open Blocked'
    );
    assert.equal(
      translateSecurityAuditEventType('en', 'remote_open_url_rate_limited'),
      'Remote URL Open Rate Limited'
    );
    assert.equal(
      translateSecurityAuditEventType('en', 'remote_open_url_failed'),
      'Remote URL Open Failed'
    );
  });
});
