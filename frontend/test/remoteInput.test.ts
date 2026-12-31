import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { loadLocaleCatalog } from '../src/i18n/locale.ts';
import {
  normalizeRemoteInputState,
  resolveRemoteInputErrorTranslationKey,
} from '../src/utils/remoteInput.ts';
import { isCapabilitySupported } from '../src/utils/serverCapabilities.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

describe('remoteInput frontend utilities, capability gating, and RemotePresenterCard', () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createServer({
      root: frontendRoot,
      logLevel: 'silent',
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
    });
  });

  after(async () => {
    await vite?.close();
  });

  it('normalizes remote_input_state_update payloads safely', () => {
    assert.equal(normalizeRemoteInputState(null), null);
    assert.equal(normalizeRemoteInputState([]), null);

    const parsed = normalizeRemoteInputState({
      enabled: true,
      capabilities: {
        presenter: true,
        keyboard: true,
        platform: 'linux',
        tool: 'xdotool',
      },
      updatedAt: 1700000000000,
    });
    assert.deepEqual(parsed, {
      enabled: true,
      capabilities: {
        presenter: true,
        keyboard: true,
        platform: 'linux',
        tool: 'xdotool',
      },
      updatedAt: 1700000000000,
    });
  });

  it('maps structured remote_input_error payloads to localized translation keys', () => {
    assert.equal(
      resolveRemoteInputErrorTranslationKey({
        code: 'PERMISSION_DENIED',
        reason: 'disabled_by_host',
      }),
      'ws.remoteInputErrorDisabled'
    );
    assert.equal(
      resolveRemoteInputErrorTranslationKey({
        code: 'PERMISSION_DENIED',
        reason: 'accessibility_permission_required',
      }),
      'ws.remoteInputErrorAccessibility'
    );
    assert.equal(
      resolveRemoteInputErrorTranslationKey({
        code: 'RATE_LIMITED',
        reason: 'rate_limited',
      }),
      'ws.remoteInputErrorRateLimited'
    );
    assert.equal(
      resolveRemoteInputErrorTranslationKey({
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
      }),
      'ws.remoteInputErrorUnavailable'
    );
    assert.equal(
      resolveRemoteInputErrorTranslationKey({
        code: 'INVALID_ARGUMENT',
      }),
      'ws.remoteInputErrorInvalid'
    );
    assert.equal(
      resolveRemoteInputErrorTranslationKey({
        code: 'EXECUTION_FAILED',
      }),
      'ws.remoteInputErrorFailed'
    );
  });

  it('gates remoteInputControl capability via ServerCapabilities contract', () => {
    assert.equal(isCapabilitySupported(undefined, 'remoteInputControl'), true);
    assert.equal(
      isCapabilitySupported({ remoteInputControl: true }, 'remoteInputControl'),
      true
    );
    assert.equal(
      isCapabilitySupported({ remoteInputControl: false }, 'remoteInputControl'),
      false
    );
  });

  it('renders RemotePresenterCard states accurately for host, peer, unavailable, accessibility, and enabled modes', async () => {
    await loadLocaleCatalog('en');
    const i18nMod = (await vite.ssrLoadModule('/src/i18n/index.ts')) as {
      I18nProvider: React.ComponentType<{ children?: React.ReactNode }>;
    };
    const cardMod = (await vite.ssrLoadModule(
      '/src/components/RemotePresenterCard.tsx'
    )) as {
      RemotePresenterCard: React.ComponentType<Record<string, unknown>>;
    };

    const renderCard = (props: Record<string, unknown>) =>
      renderToStaticMarkup(
        React.createElement(
          i18nMod.I18nProvider,
          null,
          React.createElement(cardMod.RemotePresenterCard, props)
        )
      );

    // 1. Disabled host view: shows host toggle switch + disabled notice, hides controls.
    const disabledHostHtml = renderCard({
      isConnected: true,
      isHost: true,
      hostLabel: 'Mac',
      allowRemoteInput: false,
      canUpdateRoomSettings: true,
      inputState: null,
      onUpdateRoomSettings: async () => true,
    });
    assert.match(disabledHostHtml, /data-testid="remote-presenter-host-toggle"/);
    assert.match(disabledHostHtml, /aria-checked="false"/);
    assert.match(disabledHostHtml, /data-testid="remote-presenter-disabled-notice"/);
    assert.doesNotMatch(disabledHostHtml, /data-testid="remote-presenter-next"/);

    // 2. Disabled peer view: hides host toggle switch, shows peer notice.
    const disabledPeerHtml = renderCard({
      isConnected: true,
      isHost: false,
      hostLabel: 'Mac',
      allowRemoteInput: false,
      canUpdateRoomSettings: true,
      inputState: null,
      onUpdateRoomSettings: async () => true,
    });
    assert.doesNotMatch(disabledPeerHtml, /data-testid="remote-presenter-host-toggle"/);
    assert.match(disabledPeerHtml, /data-testid="remote-presenter-disabled-notice"/);

    // 3. Enabled but OS tools unavailable (e.g. Linux without xdotool/ydotool).
    const unavailableHtml = renderCard({
      isConnected: true,
      isHost: false,
      hostLabel: 'Linux',
      allowRemoteInput: true,
      canUpdateRoomSettings: false,
      inputState: {
        enabled: true,
        capabilities: { presenter: false, keyboard: false, platform: 'linux', tool: null },
        updatedAt: 1,
      },
    });
    assert.match(unavailableHtml, /data-testid="remote-presenter-unavailable-notice"/);
    assert.doesNotMatch(unavailableHtml, /data-testid="remote-presenter-next"/);

    // 4. Enabled with macOS Accessibility denial: surfaces actionable banner + controls.
    const accessibilityHtml = renderCard({
      isConnected: true,
      isHost: false,
      hostLabel: 'Mac',
      allowRemoteInput: true,
      canUpdateRoomSettings: false,
      lastErrorReason: 'accessibility_permission_required',
      inputState: {
        enabled: true,
        capabilities: { presenter: true, keyboard: true, platform: 'darwin', tool: 'osascript' },
        updatedAt: 1,
      },
      onSendPresenterCommand: () => true,
      onSendRemoteKeyAction: () => true,
    });
    assert.match(accessibilityHtml, /data-testid="remote-presenter-accessibility-notice"/);
    assert.match(accessibilityHtml, /Accessibility/);

    // 5. Enabled and ready: renders all 5 presenter buttons and all 9 discrete shortcut keys.
    const enabledHtml = renderCard({
      isConnected: true,
      isHost: true,
      hostLabel: 'Mac',
      allowRemoteInput: true,
      canUpdateRoomSettings: true,
      inputState: {
        enabled: true,
        capabilities: { presenter: true, keyboard: true, platform: 'darwin', tool: 'osascript' },
        updatedAt: 1,
      },
      onSendPresenterCommand: () => true,
      onSendRemoteKeyAction: () => true,
      onUpdateRoomSettings: async () => true,
    });
    assert.match(enabledHtml, /aria-checked="true"/);
    for (const id of [
      'remote-presenter-prev',
      'remote-presenter-next',
      'remote-presenter-start',
      'remote-presenter-exit',
      'remote-presenter-blank',
      'remote-key-escape',
      'remote-key-tab',
      'remote-key-space',
      'remote-key-enter',
      'remote-key-backspace',
      'remote-key-left',
      'remote-key-up',
      'remote-key-down',
      'remote-key-right',
    ]) {
      assert.match(enabledHtml, new RegExp(`data-testid="${id}"`));
    }
  });
});
