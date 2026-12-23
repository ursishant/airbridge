import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  canRestartToApplyUpdate,
  formatLastCheckedLabel,
  getUpdateTargetVersion,
  isSafeReleaseUrl,
  sanitizeReleaseNotesToLines,
  shouldShowUpdateBanner,
  stripHtmlTagsLinear,
  type UpdateStatus,
} from '../src/utils/updateHelpers.ts';

describe('updateHelpers', () => {
  it('strips raw HTML tags and scripts into plain text lines without executing HTML', () => {
    const raw = [
      '## Highlights',
      '- <script>alert("xss")</script>**Faster** transfers over Wi-Fi 6E',
      '- Added <img src=x onerror=alert(1)>automatic mDNS fallback',
      '- See [Changelog](https://github.com/ursishant/airbridge/releases/tag/v1.2.0) &amp; SHA-256 verification',
      '---',
    ].join('\n');

    const lines = sanitizeReleaseNotesToLines(raw);
    assert.deepEqual(lines, [
      'Highlights',
      'alert("xss")Faster transfers over Wi-Fi 6E',
      'Added automatic mDNS fallback',
      'See Changelog & SHA-256 verification',
    ]);
    assert.equal(stripHtmlTagsLinear('<b>bold</b><script>bad</script>'), 'boldbad');
  });

  it('decodes basic HTML entities in a single pass without double-unescaping', () => {
    const lines = sanitizeReleaseNotesToLines(
      '- Literal &amp;lt;script&amp;gt; &amp;amp; &quot;quoted&quot; &#39;single&#39;&nbsp;text &lt;ok&gt;'
    );
    assert.deepEqual(lines, ['Literal &lt;script&gt; &amp; "quoted" \'single\' text <ok>']);
  });

  it('validates release URLs strictly to HTTPS github.com', () => {
    assert.equal(
      isSafeReleaseUrl('https://github.com/ursishant/airbridge/releases/tag/v1.2.0'),
      true
    );
    assert.equal(isSafeReleaseUrl('http://github.com/ursishant/airbridge'), false);
    assert.equal(isSafeReleaseUrl('javascript:alert(1)'), false);
    assert.equal(isSafeReleaseUrl('https://evil.example.com/release'), false);
    assert.equal(isSafeReleaseUrl(null), false);
  });

  it('controls banner visibility and restart eligibility by host status, mode, and dismissal', () => {
    const readyStandalone: UpdateStatus = {
      currentVersion: '1.1.0',
      latestVersion: '1.2.0',
      downloadedVersion: '1.2.0',
      status: 'ready',
      enabled: true,
      isStandalone: true,
      mode: 'auto_stage',
      checkedAt: '2026-12-23T12:00:00.000Z',
      releaseUrl: 'https://github.com/ursishant/airbridge/releases/tag/v1.2.0',
      releaseNotes: '- Ready',
      error: null,
    };

    assert.equal(getUpdateTargetVersion(readyStandalone), '1.2.0');
    assert.equal(canRestartToApplyUpdate(readyStandalone), true);
    assert.equal(shouldShowUpdateBanner(readyStandalone, true, null), true);
    assert.equal(shouldShowUpdateBanner(readyStandalone, false, null), false);
    assert.equal(shouldShowUpdateBanner(readyStandalone, true, '1.2.0'), false);

    const availableCheckOnly: UpdateStatus = {
      ...readyStandalone,
      downloadedVersion: null,
      status: 'available',
      isStandalone: false,
      mode: 'check_only',
    };
    assert.equal(canRestartToApplyUpdate(availableCheckOnly), false);
    assert.equal(shouldShowUpdateBanner(availableCheckOnly, true, null), true);

    const upToDate: UpdateStatus = {
      ...availableCheckOnly,
      status: 'up_to_date',
    };
    assert.equal(shouldShowUpdateBanner(upToDate, true, null), false);
  });

  it('formats relative last-checked timestamps cleanly', () => {
    const t = (key: string, params?: Record<string, string | number>) =>
      params && 'count' in params ? `${key}:${params.count}` : key;
    const base = Date.parse('2026-12-23T12:00:00.000Z');

    assert.equal(formatLastCheckedLabel(null, t, base), 'updates.lastCheckedNever');
    assert.equal(
      formatLastCheckedLabel('2026-12-23T11:59:30.000Z', t, base),
      'updates.lastCheckedJustNow'
    );
    assert.equal(
      formatLastCheckedLabel('2026-12-23T11:55:00.000Z', t, base),
      'updates.lastCheckedMinutesAgo:5'
    );
    assert.equal(
      formatLastCheckedLabel('2026-12-23T09:00:00.000Z', t, base),
      'updates.lastCheckedHoursAgo:3'
    );
    assert.equal(
      formatLastCheckedLabel('2026-12-21T12:00:00.000Z', t, base),
      'updates.lastCheckedDaysAgo:2'
    );
  });
});
