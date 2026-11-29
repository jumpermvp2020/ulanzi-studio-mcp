# Vibe Key AU05 for Ulanzi Studio

Community prototypes for the macOS menu bar, AI-assisted preset editing and more ways to use the three keys and dial on the Vibe Key AU05. The profile editor was developed against Ulanzi Studio 3.4.8.

![Two emulated AU05 menu bar icons at 70%. The connected remote has a green dot. The disconnected remote has a slash, a red dot and a last-known charge label.](docs/au05-menu-bar-states.png)

## Menu bar status

Keep a small controller silhouette and its battery percentage visible when Studio is in the background. Use a diagonal slash when the controller disconnects, so the link state is readable even when the battery dot is red for a low charge. Label a cached charge as last known, and show an unknown state until Studio can confirm the connection. Use device status events to refresh the icon when the controller goes to sleep, wakes or reconnects.

The [AppKit indicator](chords/plugin/battery_status.swift) and [battery monitor](chords/plugin/battery_monitor.js) implement the prototype. The monitor derives readings from local Studio logs and device activity. The image above was rendered from the same icon code with two synthetic inputs. The last-known label under the disconnected icon illustrates the proposed wording for Studio.

To regenerate the image on macOS with the Xcode Command Line Tools, run these commands from the repository root.

```sh
swiftc -D BATTERY_PREVIEW chords/plugin/battery_status.swift -o /tmp/au05-battery-preview
/tmp/au05-battery-preview docs/au05-menu-bar-states.png
```

## MCP for preset editing

Give an AI assistant typed tools to inspect presets and assign shortcuts from one conversation. For example, ask it to set the confirm key to `Ctrl+Tab` in the Chrome preset, with a preview of any action that would be replaced.

The [local MCP server](server.py) runs over stdio. It reads profiles and existing assignments, creates app-bound profiles, and can assign AU05 hotkeys in one preset or across presets for the same device. It checks profile revisions before writing and records changes for undo. This prototype edits Studio's local profile files while Studio is closed. Reopen Studio after making changes. The supported profile layout and device controls are version-dependent.

| Task | Prototype tools |
| --- | --- |
| Inspect devices, profiles, pages and current controls | `list_profiles`, `list_device_controls`, `get_page` |
| Create or bind a profile for an app | `list_installed_apps`, `create_app_profile`, `bind_profile_to_app` |
| See the current action and assign a hotkey | `preview_hotkey`, `assign_hotkey` |
| Revert an edit by ID | `undo_change` |

For a built-in integration, Studio could provide these capabilities while running and apply changes through its own preset engine. An initial API could list devices and supported actions, read presets with a revision, and offer preview, apply and undo operations. The preview would show changes per control and any conflicts. An apply operation would check the revision and the assistant's configured write scope. Device events for connection, charge and active preset would also give plugins a stable source of status updates.

### Run the MCP prototype

On macOS with Python 3.10 or newer, run the following from the repository root.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m unittest -v
```

For a local MCP client that uses TOML, register the server with absolute paths to the checkout.

```toml
[mcp_servers.ulanzi_studio]
command = "/absolute/path/to/ulanzi-studio-mcp/.venv/bin/python"
args = ["/absolute/path/to/ulanzi-studio-mcp/server.py"]
```

Start by calling `list_profiles` and `preview_hotkey`. To apply the change, fully quit Studio via its menu bar menu and pass the affected profile hashes from the preview to `assign_hotkey`. An occupied key requires `replace=true`. The result includes the `change_id` for `undo_change`. Set `ULANZI_DATA_DIR` and `ULANZI_MCP_BACKUPS` to point the prototype at an isolated test directory and its backups.

## Vibe Key gestures and profiles

- **Two-button gestures and holds.** Preserve short presses when used separately. The prototype uses K2+K3 to open the macOS app switcher and the dial to select an app.
- **App-specific dial modes and feedback.** Switch tabs, navigate page elements or adjust the selected control in Chrome and Safari. An overlay shows the dial mode or the new active profile. Other examples cover navigation in Telegram and Mattermost and media controls in Yandex Music.
- **Voice workflows.** The Codex example maps keys to dictation, submit and cancel. K1+K2 can pass an instruction to an active turn after transcription, and the dial can open a chat picker. App-specific actions depend on macOS Accessibility and the target app's UI. The [local control guide](controls-guide.html) has details in Russian.

The [experimental plugin source](chords/plugin) uses the Ulanzi Deck Plugin SDK. Native helpers build locally with Xcode Command Line Tools and Node.js 18 or newer. To build and run the automated tests from the repository root, use the following commands.

```sh
sh chords/build-macos.sh
(cd chords && npm test)
```

To try the plugin with an AU05, fully quit Studio and copy the built `chords/plugin` directory to `~/Library/Application Support/Ulanzi/UlanziDeck/Plugins/com.ulanzi.chords.ulanziPlugin`. Use a fresh test preset and keep any existing plugin installation available for rollback. Reopen Studio, add the plugin actions to that preset and grant Accessibility to the helpers used for input automation if macOS requires it. The automated tests exercise the logic on fixtures. Device and target-app behavior should be checked on the hardware used for the preset.

The vendored Node and browser SDK files retain their Apache-2.0 licenses. [Official UlanziDeck Plugin SDK](https://github.com/UlanziTechnology/UlanziDeckPlugin-SDK).
