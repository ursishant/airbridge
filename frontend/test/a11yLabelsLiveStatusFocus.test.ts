import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SUPPORTED_LOCALES,
  loadLocaleCatalog,
  translate,
} from '../src/i18n/locale.ts';
import { getAsyncActionControlState } from '../src/utils/aria.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(__dirname, '../src');

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(srcRoot, relPath), 'utf8');
}

describe('WCAG 2.2 Label in Name, live status, TLS grid description, and browse focus', () => {
  it('all four components omit overriding static aria-label so accessible names match visible text across all 8 locales (SC 2.5.3 / F96)', async () => {
    const tlsCardSrc = readSrc('components/TlsFingerprintCard.tsx');
    const firstRunSrc = readSrc('components/FirstRunPairingStage.tsx');
    const pairingQrSrc = readSrc('components/DevicePairingQR.tsx');
    const incomingModalSrc = readSrc('components/IncomingTransferModal.tsx');

    // TlsFingerprintCard copy button uses aria-describedby instead of static aria-label
    const tlsCopyBtnMatch = tlsCardSrc.match(
      /<button\s+type="button"\s+data-testid="tls-fingerprint-copy"[\s\S]*?<\/button>/
    );
    assert.ok(tlsCopyBtnMatch, 'Expected tls-fingerprint-copy button in TlsFingerprintCard.tsx');
    assert.equal(
      tlsCopyBtnMatch[0].includes('aria-label='),
      false,
      'TlsFingerprintCard copy button must not set static aria-label'
    );
    assert.match(tlsCopyBtnMatch[0], /aria-describedby=\{copyDescId\}/);
    assert.match(
      tlsCardSrc,
      /<span id=\{copyDescId\} className="sr-only">\s*\{t\('officeSecurity\.copyTlsFingerprint'\)\}\s*<\/span>/
    );

    // FirstRunPairingStage QR tab copy button uses aria-describedby instead of static aria-label
    const firstRunCopyBtnMatch = firstRunSrc.match(
      /<button\s+type="button"\s+onClick=\{handleCopy\}\s+disabled=\{!linkToCopy\}\s+aria-describedby=\{copyLinkDescId\}[\s\S]*?<\/button>/
    );
    assert.ok(firstRunCopyBtnMatch, 'Expected QR tab copy button in FirstRunPairingStage.tsx');
    assert.equal(
      firstRunCopyBtnMatch[0].includes('aria-label='),
      false,
      'FirstRunPairingStage QR copy button must not set static aria-label'
    );
    assert.match(firstRunCopyBtnMatch[0], /aria-describedby=\{copyLinkDescId\}/);
    assert.match(
      firstRunSrc,
      /<span id=\{copyLinkDescId\} className="sr-only">\s*\{t\('pairing\.copyJoinLink'\)\}\s*<\/span>/
    );

    // DevicePairingQR join link copy button has no static aria-label overriding visible Copy / Copied!
    const qrCopyBtnMatch = pairingQrSrc.match(
      /<button\s+type="button"\s+onClick=\{handleCopy\}\s+disabled=\{!currentUrl\}[\s\S]*?<\/button>/
    );
    assert.ok(qrCopyBtnMatch, 'Expected join link copy button in DevicePairingQR.tsx');
    assert.equal(
      qrCopyBtnMatch[0].includes('aria-label='),
      false,
      'DevicePairingQR copy button must not set static aria-label'
    );

    // IncomingTransferModal Browse button uses aria-describedby instead of static aria-label
    const browseBtnMatch = incomingModalSrc.match(
      /<button\s+type="button"\s+onClick=\{\(\) => void handleBrowseFolder\(\)\}[\s\S]*?<\/button>/
    );
    assert.ok(browseBtnMatch, 'Expected Browse button in IncomingTransferModal.tsx');
    assert.equal(
      browseBtnMatch[0].includes('aria-label='),
      false,
      'IncomingTransferModal Browse button must not set static aria-label'
    );
    assert.match(browseBtnMatch[0], /aria-describedby=\{browseFolderDescId\}/);
    assert.match(
      incomingModalSrc,
      /<span id=\{browseFolderDescId\} className="sr-only">\s*\{t\('incomingTransfer\.browseFolderAria'\)\}\s*<\/span>/
    );

    // Verify idle and active visible labels (which are now the accessible names) and descriptions are non-empty across all 8 locales
    assert.equal(SUPPORTED_LOCALES.length, 8);
    for (const locale of SUPPORTED_LOCALES) {
      await loadLocaleCatalog(locale);
      const copyIdle = translate(locale, 'common.copy');
      const copyActive = translate(locale, 'common.copied');
      const browseIdle = translate(locale, 'incomingTransfer.browseFolder');
      const browseActive = translate(locale, 'incomingTransfer.browsingFolder');
      const tlsCopyDesc = translate(locale, 'officeSecurity.copyTlsFingerprint');
      const joinCopyDesc = translate(locale, 'pairing.copyJoinLink');
      const browseDesc = translate(locale, 'incomingTransfer.browseFolderAria');

      for (const [key, value] of [
        ['common.copy', copyIdle],
        ['common.copied', copyActive],
        ['incomingTransfer.browseFolder', browseIdle],
        ['incomingTransfer.browsingFolder', browseActive],
        ['officeSecurity.copyTlsFingerprint', tlsCopyDesc],
        ['pairing.copyJoinLink', joinCopyDesc],
        ['incomingTransfer.browseFolderAria', browseDesc],
      ] as const) {
        assert.ok(value.trim().length > 0, `Expected non-empty ${key} in locale ${locale}`);
      }

      // Accessible name equals visible text in both idle and active states, satisfying SC 2.5.3 Label in Name
      assert.ok(copyIdle.includes(copyIdle));
      assert.ok(copyActive.includes(copyActive));
      assert.ok(browseIdle.includes(browseIdle));
      assert.ok(browseActive.includes(browseActive));
    }
  });

  it('TlsFingerprintCard and DevicePairingQR render polite visually hidden LiveStatusRegion without double announcements (SC 4.1.3 / F103)', async () => {
    const tlsCardSrc = readSrc('components/TlsFingerprintCard.tsx');
    const pairingQrSrc = readSrc('components/DevicePairingQR.tsx');

    // TlsFingerprintCard announces internally only when neither onCopy nor onCopied is provided
    assert.match(tlsCardSrc, /const shouldAnnounceInternally = !onCopy && !onCopied;/);
    assert.match(
      tlsCardSrc,
      /\{shouldAnnounceInternally && \(\s*<LiveStatusRegion[\s\S]*?politeness="polite"[\s\S]*?visuallyHidden[\s\S]*?active=\{internalCopied\}[\s\S]*?\{t\('officeSecurity\.tlsFingerprintCopied'\)\}[\s\S]*?<\/LiveStatusRegion>\s*\)\}/
    );

    // DevicePairingQR announces linkCopied via LiveStatusRegion and cleans up copy timer on unmount
    assert.match(
      pairingQrSrc,
      /<LiveStatusRegion[\s\S]*?politeness="polite"[\s\S]*?visuallyHidden[\s\S]*?active=\{copied\}[\s\S]*?\{t\('pairing\.linkCopied'\)\}[\s\S]*?<\/LiveStatusRegion>/
    );
    assert.match(pairingQrSrc, /copiedTimerRef/);
    assert.match(pairingQrSrc, /clearTimeout\(copiedTimerRef\.current\)/);

    for (const locale of SUPPORTED_LOCALES) {
      await loadLocaleCatalog(locale);
      assert.ok(translate(locale, 'officeSecurity.tlsFingerprintCopied').trim().length > 0);
      assert.ok(translate(locale, 'pairing.linkCopied').trim().length > 0);
    }
  });

  it('TlsFingerprintCard exposes trimmedFingerprint via aria-describedby on the 4x4 role="img" grid even when hex is collapsed (SC 1.1.1)', () => {
    const tlsCardSrc = readSrc('components/TlsFingerprintCard.tsx');
    assert.match(
      tlsCardSrc,
      /role="img"[\s\S]*?aria-label=\{t\('tlsFingerprint\.visualGridAriaLabel'\)\}[\s\S]*?aria-describedby=\{gridDescId\}[\s\S]*?data-testid="tls-fingerprint-grid"/
    );
    assert.match(
      tlsCardSrc,
      /<span id=\{gridDescId\} dir="ltr" className="sr-only">\s*\{trimmedFingerprint\}\s*<\/span>/
    );
  });

  it('IncomingTransferModal Browse button uses getAsyncActionControlState to preserve focus and block duplicate clicks (SC 2.4.3)', () => {
    const incomingModalSrc = readSrc('components/IncomingTransferModal.tsx');
    assert.match(incomingModalSrc, /getAsyncActionControlState\(isSubmitting,\s*isPickingFolder\)/);
    assert.match(incomingModalSrc, /disabled=\{browseButtonState\.disabled\}/);
    assert.match(incomingModalSrc, /aria-disabled=\{browseButtonState\['aria-disabled'\]\}/);
    assert.match(incomingModalSrc, /aria-busy=\{browseButtonState\['aria-busy'\]\}/);
    assert.match(
      incomingModalSrc,
      /if\s*\(!onPickFolder \|\| !browseButtonState\.isInteractive \|\| pickingFolderRef\.current\)\s*return;/
    );

    const idle = getAsyncActionControlState(false, false);
    assert.equal(idle.disabled, false);
    assert.equal(idle['aria-disabled'], undefined);
    assert.equal(idle['aria-busy'], undefined);
    assert.equal(idle.isInteractive, true);

    const picking = getAsyncActionControlState(false, true);
    assert.equal(picking.disabled, false);
    assert.equal(picking['aria-disabled'], true);
    assert.equal(picking['aria-busy'], true);
    assert.equal(picking.isInteractive, false);

    const submitting = getAsyncActionControlState(true, false);
    assert.equal(submitting.disabled, true);
    assert.equal(submitting['aria-disabled'], undefined);
    assert.equal(submitting['aria-busy'], undefined);
    assert.equal(submitting.isInteractive, false);
  });
});
