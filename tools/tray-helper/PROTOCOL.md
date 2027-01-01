# AirBridge Native Tray Helper Protocol (v3)

This document defines the shared NDJSON stdio contract between AirBridge desktop server engines (`server/lib/trayController.js` for Node.js and `server-go/internal/tray/tray.go` for Go) and the native `airbridge-tray` helper binaries (macOS, Windows, and Linux).

The machine-readable JSON Schema and canonical constants live in [`common/tray-contract.schema.json`](./common/tray-contract.schema.json).

## 1. Transport

- Framing: newline-delimited JSON (`\n`-terminated UTF-8 objects), one message per line.
- Server -> Helper (`stdin`): `update`, `notify`, `quit`.
- Helper -> Server (`stdout`): `ready`, `action`, `unavailable`.

## 2. Capability Negotiation & Backward Compatibility

On startup, once the native tray icon is created, the helper emits a `ready` event:

```json
{
  "type": "ready",
  "backend": "nsstatusbar",
  "protocolVersion": 3,
  "capabilities": { "submenu": true, "notify": true }
}
```

Legacy v2 helpers emit:

```json
{
  "type": "ready",
  "backend": "nsstatusbar",
  "protocolVersion": 2,
  "capabilities": { "submenu": true }
}
```

Legacy v1 helpers emit only:

```json
{ "type": "ready", "backend": "nsstatusbar" }
```

Server engines determine helper capabilities as follows:

1. Before `ready` is received, both `submenu` and `notify` default to `false`.
2. `submenu`: enabled when `capabilities.submenu === true` (or `protocolVersion >= 2` when `capabilities.submenu` is omitted). Otherwise, the server stays in flat mode so v1 binaries continue to receive valid flat menus.
3. `notify`: enabled when `capabilities.notify === true` (or `protocolVersion >= 3` when `capabilities.notify` is omitted). When `notify` is `true`, transient tray feedback is emitted via `notify` commands instead of a temporary disabled menu row. When `notify` is `false` (v1/v2 helpers), the server falls back to the in-menu feedback row without errors.

## 3. Menu Item Types & Bounds

| Limit                             | Value | C Constant (`tray_protocol.h`) |
| --------------------------------- | ----- | ------------------------------ |
| Protocol version                  | `3`   | `TRAY_PROTOCOL_VERSION`        |
| Max top-level items               | `64`  | `MAX_MENU_ITEMS`               |
| Max items per submenu             | `16`  | `MAX_SUBMENU_ITEMS`            |
| Max total submenu child items     | `128` | `MAX_SUBMENU_TOTAL_ITEMS`      |
| Max action ID bytes (UTF-8)       | `63`  | `MAX_ID_LEN - 1`               |
| Max tooltip / label / notify text bytes (UTF-8) | `255` | `MAX_TEXT_LEN - 1` |
| Max peer display name runes       | `48`  | —                              |
| Max visible peers (flat mode)     | `3`   | —                              |
| Max visible peers (submenu mode)  | `12`  | —                              |
| Max submenu nesting depth         | `1`   | —                              |

Supported menu item `type` values:

- `item`: standard menu item (`id`, `label`, `enabled`).
- `checkbox`: checkable toggle item (`id`, `label`, `enabled`, `checked`).
- `separator`: visual divider.
- `submenu`: one-level expandable menu (`id`, `label`, `enabled`, `items`). Child items inside `items` MUST be leaf types (`item`, `checkbox`, or `separator`); nested `submenu` entries are forbidden and ignored by helpers.

## 4. Native Notification Command (`notify`)

When `capabilities.notify` is `true`, the server sends native OS notification requests as single-line NDJSON commands over `stdin`:

```json
{
  "type": "notify",
  "title": "AirBridge",
  "body": "Sent clipboard to Studio Mac",
  "level": "info"
}
```

- `title`: non-empty UTF-8 string (max 255 bytes).
- `body`: non-empty UTF-8 string (max 255 bytes).
- `level`: `"info"` or `"error"`.
- Helpers MUST ignore malformed `notify` payloads (missing/empty `title` or `body`, non-string fields, or unknown `level`) safely without crashing.
- Platform backends:
  - macOS: `UNUserNotificationCenter`
  - Windows: `Shell_NotifyIconW` (`NIF_INFO` with `NIIF_INFO` / `NIIF_ERROR`)
  - Linux: `libnotify.so.4` loaded dynamically via `dlopen` (zero compile-time dependency)

## 5. Canonical Action IDs

| Action ID                    | Purpose                                                          |
| ---------------------------- | ---------------------------------------------------------------- |
| `open_dashboard`             | Open AirBridge web UI in the default browser                     |
| `copy_lan_url`               | Copy the host LAN URL to the OS clipboard                        |
| `copy_room_pin`              | Copy the Office Mode Room PIN to the OS clipboard                |
| `peer:ring:<id-or-sha>`      | Ring a specific connected mobile peer (`Android`/`iOS`)          |
| `peer:clipboard:<id-or-sha>` | Send host OS clipboard text to a specific connected peer         |
| `peer:open:<id-or-sha>`      | Open AirBridge focused on a specific connected peer              |
| `send_clipboard_to_peers`    | Push current host OS clipboard text to connected peers           |
| `toggle_host_clipboard_sync` | Toggle host OS clipboard auto-sync (`checked = !paused`)         |
| `toggle_exclude_passwords`   | Toggle password manager exclusion (`checked = excludePasswords`) |
| `toggle_room_clipboard`      | Toggle room clipboard sharing (`checked = allowClipboard`)       |
| `toggle_autostart`           | Toggle launch-at-startup (`checked = autostartEnabled`)          |
| `restart_server`             | Restart/rebind the AirBridge server                              |
| `quit_airbridge`             | Gracefully stop the AirBridge server                             |

Container IDs:

- `peer:menu:<id-or-sha>`: per-peer submenu container.
- `clipboard_settings_submenu`: `Clipboard Settings` submenu container.

For peer IDs where `peer:<action>:<id>` exceeds 63 UTF-8 bytes, both engines deterministically hash the trimmed device ID using the first 8 bytes (16 lowercase hex chars) of SHA-256: `peer:<action>:sha:<16hex>` (e.g., `peer:ring:sha:<16hex>`, `peer:clipboard:sha:<16hex>`, `peer:open:sha:<16hex>`, `peer:menu:sha:<16hex>`).

## 6. Submenu Layout (v2/v3)

- **Per-Peer Submenus**: Each visible connected peer appears as a `submenu` titled with its sanitized display name:
  - Mobile peers (`Android`, `iOS`) with a non-empty ID include `Ring Device` (`peer:ring:<id-or-sha>`), `Send Clipboard` (`peer:clipboard:<id-or-sha>`, disabled when `allowClipboard` is `false`), and `Open in AirBridge` (`peer:open:<id-or-sha>`).
  - Non-mobile peers include `Send Clipboard` (`peer:clipboard:<id-or-sha>`, disabled when `allowClipboard` is `false`) and `Open in AirBridge` (`peer:open:<id-or-sha>`).
  - When more than 12 peers are connected, an overflow item (`+<N> more in AirBridge...`) opens the dashboard.
- **Clipboard Settings Submenu**: A `submenu` titled `Clipboard Settings` (`clipboard_settings_submenu`) containing:
  1. `Send Clipboard to Peers` (`send_clipboard_to_peers`, enabled iff `connectedPeers > 0 && allowClipboard`)
  2. `separator`
  3. `Sync Host Clipboard` (`toggle_host_clipboard_sync`, `checkbox`)
  4. `Exclude Passwords` (`toggle_exclude_passwords`, `checkbox`)
  5. `Allow Room Clipboard` (`toggle_room_clipboard`, `checkbox`)

## 7. Security & Privacy Guardrails

- Room PIN values MUST NEVER appear in `tooltip`, top-level item labels, submenu titles, submenu child labels, or `notify` command fields (`title`, `body`).
- Both engines must redact the active Room PIN from transient feedback messages, `notify` payloads, and peer display names before emitting commands over `stdin`.
