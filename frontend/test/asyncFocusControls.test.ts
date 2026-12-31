import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(__dirname, '../src');

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(srcRoot, relPath), 'utf8');
}

describe('ARIA menu & aria-busy focus-preservation contracts', () => {
  it('SendUrlToDeviceButton adopts useMenuButton with tabIndex=-1 menuitems and focus restoration', () => {
    const src = readSrc('components/SendUrlToDeviceButton.tsx');
    assert.match(src, /useMenuButton\(\{\s*omitAriaLabelledBy:\s*true,\s*closeOnTab:\s*true,\s*closeOnBlur:\s*true,?\s*\}\)/s);
    assert.match(src, /role="menuitem"[\s\S]*?tabIndex=\{-1\}/);
    assert.match(src, /close\(\{\s*restoreFocus:\s*true\s*\}\)/);
    assert.equal(src.includes("addEventListener('mousedown'"), false, 'must not duplicate mousedown listener');
    assert.equal(src.includes("addEventListener('keydown'"), false, 'must not duplicate keydown listener');
  });

  it('ToggleCard exposes busy prop with aria-disabled/aria-busy and suppresses interaction when busy', () => {
    const src = readSrc('components/ToggleCard.tsx');
    assert.match(src, /busy\?:\s*boolean/);
    assert.match(src, /getAsyncActionControlState\(disabled,\s*busy\)/);
    assert.match(src, /disabled=\{controlState\.disabled\}/);
    assert.match(src, /aria-disabled=\{controlState\['aria-disabled'\]\}/);
    assert.match(src, /aria-busy=\{controlState\['aria-busy'\]\}/);
    assert.match(src, /if\s*\(controlState\.isInteractive\)\s*onChange\(\)/);
  });

  it('SecurityTabPanel uses busy for Host Clipboard Privacy ToggleCards and keeps disabled={!isHost} for host-only switches', () => {
    const src = readSrc('components/SecurityTabPanel.tsx');
    const clipboardSectionMatch = src.match(/host-clipboard-privacy-section[\s\S]*?<\/section>/);
    assert.ok(clipboardSectionMatch, 'Expected host-clipboard-privacy-section in SecurityTabPanel.tsx');
    const clipboardSection = clipboardSectionMatch[0];

    const disabledMatches = clipboardSection.match(/disabled=\{!onUpdateHostClipboardPolicy\}/g) || [];
    const busyMatches = clipboardSection.match(/busy=\{isUpdatingHostClipboardPolicy\}/g) || [];
    assert.equal(disabledMatches.length, 2, 'Both Host Clipboard Privacy ToggleCards must pass disabled={!onUpdateHostClipboardPolicy}');
    assert.equal(busyMatches.length, 2, 'Both Host Clipboard Privacy ToggleCards must pass busy={isUpdatingHostClipboardPolicy}');
    assert.equal(
      clipboardSection.includes('disabled={!onUpdateHostClipboardPolicy || isUpdatingHostClipboardPolicy}'),
      false,
      'Host Clipboard Privacy ToggleCards must not bind native disabled to isUpdatingHostClipboardPolicy'
    );

    assert.match(src, /disabled=\{!isHost\}/, 'Permanently non-interactive host-only ToggleCards must keep disabled={!isHost}');
  });

  it('RoomDashboardApp Host Live Clipboard Sync switch uses aria-disabled/aria-busy without native disabled', () => {
    const src = readSrc('RoomDashboardApp.tsx');
    const stripMatch = src.match(/\{\/\*\s*Live Bidirectional Clipboard Strip\s*\*\/\}[\s\S]*?onClick=\{toggleAutoClipSync\}[\s\S]*?<\/button>/);
    assert.ok(stripMatch, 'Expected Live Bidirectional Clipboard Strip switch in RoomDashboardApp.tsx');
    const stripButton = stripMatch[0];

    assert.equal(/\sdisabled=\{/.test(stripButton), false, 'Live Clipboard Sync switch must not set native disabled during async update');
    assert.match(stripButton, /aria-disabled=\{Boolean\(serverInfo\?\.isHost && isUpdatingHostClipboardPolicy\) \|\| undefined\}/);
    assert.match(stripButton, /aria-busy=\{Boolean\(serverInfo\?\.isHost && isUpdatingHostClipboardPolicy\) \|\| undefined\}/);
    assert.match(src, /const toggleAutoClipSync = \(\) => \{\s*if \(serverInfo\?\.isHost\) \{\s*if \(isUpdatingHostClipboardPolicy\) return;/s);
  });

  it('DeviceRemoteTools Ring Device keeps native disabled for offline/no-peers, uses aria-disabled/aria-busy while ringing, guards re-entry, and clears timeout on unmount', () => {
    const src = readSrc('components/DeviceRemoteTools.tsx');
    assert.match(src, /getAsyncActionControlState\(\s*!isConnected \|\| !hasMobilePeers,\s*isRingingLocal\s*\)/s);
    assert.match(src, /const triggerRingPhone = \(\) => \{\s*if \(!ringButtonState\.isInteractive \|\| ringCooldownTimerRef\.current !== null\) return;/s);
    assert.match(src, /clearTimeout\(ringCooldownTimerRef\.current\)/);
    assert.match(src, /disabled=\{ringButtonState\.disabled\}/);
    assert.match(src, /aria-disabled=\{ringButtonState\['aria-disabled'\]\}/);
    assert.match(src, /aria-busy=\{ringButtonState\['aria-busy'\]\}/);
  });

  it('AccessibleSwitch defaults to compliant track tokens and exposes busy prop with aria-disabled/aria-busy', () => {
    const src = readSrc('components/AccessibleSwitch.tsx');
    assert.match(src, /busy\?:\s*boolean/);
    assert.match(src, /activeColor\s*=\s*'bg-\[var\(--switch-track-on-success\)\]'/);
    assert.match(src, /inactiveColor\s*=\s*'bg-\[var\(--switch-track-off\)\]'/);
    assert.match(src, /getAsyncActionControlState\(disabled,\s*busy\)/);
    assert.match(src, /disabled=\{controlState\.disabled\}/);
    assert.match(src, /aria-disabled=\{controlState\['aria-disabled'\]\}/);
    assert.match(src, /aria-busy=\{controlState\['aria-busy'\]\}/);
    assert.match(src, /if\s*\(controlState\.isInteractive\)\s*\{\s*onChange\(!checked\);/s);
  });

  it('Header room permission switches use --switch-track-on-success and preserve focus while savingRoom is active', () => {
    const src = readSrc('components/Header.tsx');
    const permSectionMatch = src.match(/\{\/\*\s*Room Permissions[\s\S]*?<\/m\.div>/);
    assert.ok(permSectionMatch, 'Expected Room Permissions section in Header.tsx');
    const permSection = permSectionMatch[0];

    assert.match(
      src,
      /roomPermControlState\s*=\s*getAsyncActionControlState\(\s*!isHost \|\| !canUpdateRoomSettings,\s*savingRoom\s*\)/s
    );
    assert.match(permSection, /disabled=\{roomPermControlState\.disabled\}/);
    assert.match(permSection, /aria-disabled=\{roomPermControlState\['aria-disabled'\]\}/);
    assert.match(permSection, /aria-busy=\{roomPermControlState\['aria-busy'\]\}/);
    assert.match(permSection, /if\s*\(roomPermControlState\.isInteractive\)/);
    assert.equal(
      permSection.includes('disabled={!isHost || !canUpdateRoomSettings || savingRoom}'),
      false,
      'Room permission switches must not bind native disabled to savingRoom'
    );
    assert.match(permSection, /bg-\[var\(--switch-track-on-success\)\]/);
    assert.equal(
      permSection.includes("'bg-emerald-500'"),
      false,
      'Room permission switch tracks must not hardcode bg-emerald-500'
    );
  });

  it('ShareLinkModal passes busy={isBusy} instead of disabled={isBusy} to all 3 AccessibleSwitch controls', () => {
    const src = readSrc('components/ShareLinkModal.tsx');
    const switchBlocks = src.match(/<AccessibleSwitch[\s\S]*?\/>/g) || [];
    assert.equal(switchBlocks.length, 3, 'Expected 3 AccessibleSwitch controls in ShareLinkModal.tsx');
    for (const block of switchBlocks) {
      assert.match(block, /busy=\{isBusy\}/, 'ShareLinkModal AccessibleSwitch must pass busy={isBusy}');
      assert.equal(
        block.includes('disabled={isBusy}'),
        false,
        'ShareLinkModal AccessibleSwitch must not bind native disabled to isBusy'
      );
    }
  });

  it('NetworkTabPanel and SystemAboutTabPanel inherit compliant track tokens and SystemAboutTabPanel preserves focus during autostart toggles', () => {
    const networkSrc = readSrc('components/NetworkTabPanel.tsx');
    assert.equal(
      networkSrc.includes('inactiveColor="bg-black/20 dark:bg-zinc-700"'),
      false,
      'NetworkTabPanel HTTPS switch must not override inactiveColor with low-contrast bg-black/20 dark:bg-zinc-700'
    );

    const systemSrc = readSrc('components/SystemAboutTabPanel.tsx');
    const switchMatch = systemSrc.match(/<AccessibleSwitch[\s\S]*?\/>/);
    assert.ok(switchMatch, 'Expected Launch at Startup AccessibleSwitch in SystemAboutTabPanel.tsx');
    const switchBlock = switchMatch[0];

    assert.equal(
      switchBlock.includes('inactiveColor="bg-black/20 dark:bg-zinc-700"'),
      false,
      'SystemAboutTabPanel Launch at Startup switch must not override inactiveColor with low-contrast bg-black/20 dark:bg-zinc-700'
    );
    assert.match(switchBlock, /disabled=\{!autostartSupported\}/);
    assert.match(switchBlock, /busy=\{autostartLoading \|\| isTogglingAutostart\}/);
  });

  it('RemoteMediaCard host switch adopts getAsyncActionControlState, aria-labelledby/describedby, shared track tokens, and RTL thumb translation', () => {
    const src = readSrc('components/RemoteMediaCard.tsx');
    assert.match(src, /getAsyncActionControlState\(false,\s*togglingSetting\)/);
    assert.equal(
      src.includes('disabled={togglingSetting}'),
      false,
      'RemoteMediaCard host switch must not bind native disabled directly to togglingSetting'
    );
    assert.equal(
      src.includes("aria-label={t('tools.mediaHostToggleAria')}"),
      false,
      'RemoteMediaCard host switch must not override visible state text with a mismatched aria-label'
    );

    const toggleMatch = src.match(/<button[\s\S]*?data-testid="remote-media-host-toggle"[\s\S]*?<\/button>/);
    assert.ok(toggleMatch, 'Expected remote-media-host-toggle button in RemoteMediaCard.tsx');
    const toggleMarkup = toggleMatch[0];

    assert.match(toggleMarkup, /aria-labelledby=\{`\$\{hostToggleStateId\} \$\{cardTitleId\}`\}/);
    assert.match(toggleMarkup, /aria-describedby=\{cardDescId\}/);
    assert.match(toggleMarkup, /disabled=\{hostToggleControlState\.disabled\}/);
    assert.match(toggleMarkup, /aria-disabled=\{hostToggleControlState\['aria-disabled'\]\}/);
    assert.match(toggleMarkup, /aria-busy=\{hostToggleControlState\['aria-busy'\]\}/);
    assert.match(toggleMarkup, /if\s*\(hostToggleControlState\.isInteractive\)\s*\{\s*void handleToggleHostOptIn\(\);\s*\}/s);
    assert.match(toggleMarkup, /<span id=\{hostToggleStateId\}>/);
    assert.match(toggleMarkup, /bg-\[var\(--switch-track-on-success\)\]/);
    assert.match(toggleMarkup, /bg-\[var\(--switch-track-off\)\]/);
    assert.equal(toggleMarkup.includes('bg-emerald-500'), false, 'must not hardcode bg-emerald-500');
    assert.equal(toggleMarkup.includes('bg-zinc-500/70'), false, 'must not hardcode bg-zinc-500/70');
    assert.match(toggleMarkup, /translate-x-3 rtl:-translate-x-3/);
  });
});
