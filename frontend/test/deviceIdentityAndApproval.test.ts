import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  formatShortDeviceTag,
  getPairingApprovalCode,
  resolveDeviceCollisionTags,
} from '../src/utils/verificationCode.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../src');
const COMPONENTS_DIR = path.join(SRC_DIR, 'components');

describe('resolveDeviceCollisionTags', () => {
  it('omits unique display names and assigns deterministic 4-char tags to colliding names', () => {
    const tags = resolveDeviceCollisionTags([
      { id: 'dev_pixel_a', displayName: 'Pixel 9' },
      { id: 'dev_pixel_b', displayName: '  pixel 9  ' },
      { id: 'dev_mac_1', displayName: 'MacBook Pro' },
    ]);

    assert.equal(tags.size, 2);
    assert.equal(tags.get('dev_pixel_a'), formatShortDeviceTag('dev_pixel_a'));
    assert.equal(tags.get('dev_pixel_b'), formatShortDeviceTag('dev_pixel_b'));
    assert.notEqual(tags.get('dev_pixel_a'), tags.get('dev_pixel_b'));
    assert.equal(tags.has('dev_mac_1'), false);
  });

  it('returns an empty map when all display names are distinct or blank', () => {
    const tags = resolveDeviceCollisionTags([
      { id: 'dev_1', displayName: 'iPhone' },
      { id: 'dev_2', displayName: 'Pixel 9' },
      { id: 'dev_3', displayName: '   ' },
    ]);

    assert.equal(tags.size, 0);
  });

  it('produces identical pairing match codes for host drawer and guest waiting screens', () => {
    const fp = 'AA:BB:CC:DD:EE:FF:11:22:33:44:55:66';
    const hostCode = getPairingApprovalCode('req_pixel_9_a', fp);
    const guestCode = getPairingApprovalCode('req_pixel_9_a', 'aabbccddeeff112233445566');
    assert.match(hostCode, /^\d{3} \d{3}$/);
    assert.equal(hostCode, guestCode);
  });
});

describe('match-code approval drawer and unified device identity badge wiring', () => {
  it('routes host banner approval through Review & Approve drawer instead of blind approval', () => {
    const dashboard = fs.readFileSync(path.join(SRC_DIR, 'RoomDashboardApp.tsx'), 'utf8');
    const drawer = fs.readFileSync(path.join(COMPONENTS_DIR, 'HostApprovalDrawer.tsx'), 'utf8');
    const enCatalog = JSON.parse(
      fs.readFileSync(path.join(SRC_DIR, 'i18n/locales/en.json'), 'utf8')
    );

    assert.equal(enCatalog['app.approve'], 'Review & Approve');
    assert.ok(dashboard.includes('HostApprovalDrawer'));
    assert.ok(dashboard.includes('host-approval-review-btn'));
    assert.ok(drawer.includes('getPairingApprovalCode'));
    assert.ok(drawer.includes("t('pairing.verifyCodeHint')"));
    assert.ok(drawer.includes("t('app.codeMatchesApprove')"));
    assert.ok(drawer.includes("t('app.denyRequest')"));
    assert.ok(drawer.includes('host-approval-drawer-sas'));
    assert.ok(drawer.includes('AccessibleModal'));
  });

  it('renders DeviceIdentityBadge and collision resolution across directory, pairing QR, and remote tools pickers', () => {
    const directory = fs.readFileSync(path.join(COMPONENTS_DIR, 'RoomDirectoryCard.tsx'), 'utf8');
    const pairingQr = fs.readFileSync(path.join(COMPONENTS_DIR, 'DevicePairingQR.tsx'), 'utf8');
    const remoteTools = fs.readFileSync(path.join(COMPONENTS_DIR, 'DeviceRemoteTools.tsx'), 'utf8');
    const targetPicker = fs.readFileSync(path.join(COMPONENTS_DIR, 'DeviceTargetPicker.tsx'), 'utf8');
    const securityPanel = fs.readFileSync(path.join(COMPONENTS_DIR, 'SecurityTabPanel.tsx'), 'utf8');

    assert.ok(directory.includes('DeviceIdentityBadge'));
    assert.ok(directory.includes('resolveDeviceCollisionTags'));
    assert.ok(pairingQr.includes('DeviceIdentityBadge'));
    assert.ok(pairingQr.includes('resolveDeviceCollisionTags'));
    assert.ok(remoteTools.includes('DeviceTargetPicker'));
    assert.ok(remoteTools.includes('resolveDeviceCollisionTags'));
    assert.ok(targetPicker.includes('DeviceIdentityBadge'));
    assert.ok(targetPicker.includes('role="listbox"'));
    assert.ok(targetPicker.includes('role="option"'));
    assert.ok(targetPicker.includes('aria-activedescendant'));
    assert.ok(securityPanel.includes('resolveDeviceCollisionTags'));
  });
});
