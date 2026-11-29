import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import server


PROFILE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
PAGE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
OTHER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
OTHER_PAGE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"


class ProfileEditingTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.profile = root / "ProfilesV2" / (PROFILE + ".ulanziProfile")
        self.page = self.profile / "Profiles" / PAGE / "manifest.json"
        self.page.parent.mkdir(parents=True)
        self.summary = self.profile / "manifest.json"
        self.summary.write_text(json.dumps({"Name": "Test", "Device": {"Model": "AU05", "UUID": "device-1"}, "Pages": {"Current": PAGE, "Pages": [PAGE]}}), encoding="utf8")
        self.page.write_text(json.dumps({"Name": "Page", "Controllers": [{"Type": "Keypad", "Actions": {"0_0": {"Action": "hotkey", "ActionParam": {"Action": "hotkey", "Hotkey": "Fn", "nested": {"Hotkey": "Backspace"}}, "ViewParam": [{"Text": "Input", "Icon": "icon.png"}], "State": 0}}}]}), encoding="utf8")
        self.paths = patch.multiple(server, DATA=root, PROFILES=root / "ProfilesV2", BACKUPS=root / "backups", CHORD_VALIDATION=root / "chords-validation.json", VIBE_VALIDATION=root / "vibe-validation.json")
        self.paths.start()
        self.addCleanup(self.paths.stop)
        self.running = patch.object(server, "_running", return_value=False)
        self.running.start()
        self.addCleanup(self.running.stop)

    @staticmethod
    def digest(path):
        return hashlib.sha256(path.read_bytes()).hexdigest()

    def test_title_and_undo_preserve_other_fields(self):
        original = self.page.read_bytes()
        change = server.set_button_title(PROFILE, PAGE, "Keypad", "0_0", "Голос", self.digest(self.page))
        button = server.get_page(PROFILE, PAGE)["buttons"][0]
        self.assertEqual(button["states"][0]["Text"], "Голос")
        self.assertEqual(button["parameters"]["Hotkey"], "Fn")
        server.undo_change(change["change_id"])
        self.assertEqual(self.page.read_bytes(), original)

    def test_nested_parameters_and_stale_guard(self):
        old_hash = self.digest(self.page)
        server.update_button_parameters(PROFILE, PAGE, "Keypad", "0_0", {"nested": {"Hotkey": "Enter"}}, old_hash)
        self.assertEqual(server.get_page(PROFILE, PAGE)["buttons"][0]["parameters"]["nested"]["Hotkey"], "Enter")
        with self.assertRaisesRegex(ValueError, "изменилась"):
            server.set_button_title(PROFILE, PAGE, "Keypad", "0_0", "Old", old_hash)
        with self.assertRaisesRegex(ValueError, "нельзя добавить"):
            server.update_button_parameters(PROFILE, PAGE, "Keypad", "0_0", {"Action": "other"}, self.digest(self.page))

    def test_running_app_blocks_changes(self):
        original = self.summary.read_bytes()
        self.running.stop()
        with patch.object(server, "_running", return_value=True), self.assertRaisesRegex(RuntimeError, "закройте"):
            server.rename_profile(PROFILE, "Новое имя", self.digest(self.summary))
        self.assertEqual(self.summary.read_bytes(), original)

    def test_undo_refuses_to_overwrite_other_changes(self):
        change = server.rename_profile(PROFILE, "Новое имя", self.digest(self.summary))
        self.summary.write_text('{"external": true}', encoding="utf8")
        with self.assertRaisesRegex(ValueError, "менялся"):
            server.undo_change(change["change_id"])

    def test_reject_profile_traversal(self):
        with self.assertRaises(ValueError):
            server.get_page("../../outside", PAGE)

    def test_concurrent_edits_do_not_overwrite_each_other(self):
        before = self.summary.read_bytes()
        data = json.loads(before)
        def save(name):
            candidate = dict(data, Name=name)
            try:
                return server._save(self.summary, before, candidate)["status"]
            except RuntimeError:
                return "stale"
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(save, ["First", "Second"]))
        self.assertCountEqual(outcomes, ["saved", "stale"])

    def test_create_app_profile_rewrites_ids_and_keeps_device(self):
        app = Path(self.temp.name) / 'Demo.app' / 'Contents'
        app.mkdir(parents=True)
        (app / 'Info.plist').write_text('test')
        result = server.create_app_profile(PROFILE, str(app.parent), 'Demo', self.digest(self.summary))
        new = server._load(server._manifest(result['profile_id']))
        self.assertEqual(new['Name'], 'Demo')
        self.assertEqual(new['App'], str(app.parent.resolve()))
        self.assertEqual(new['Device']['UUID'], 'device-1')
        self.assertNotEqual(new['Pages']['Current'], PAGE)
        page = server.get_page(result['profile_id'], new['Pages']['Current'])
        self.assertEqual(page['buttons'][0]['states'][0]['Text'], 'Input')
        with self.assertRaisesRegex(ValueError, 'уже существует'):
            server.create_app_profile(PROFILE, str(app.parent), 'Demo 2', self.digest(self.summary))

    def test_global_hotkey_with_undo_and_overwrite_guard(self):
        second = self.profile.parent / (OTHER + '.ulanziProfile')
        page = second / 'Profiles' / OTHER_PAGE / 'manifest.json'
        page.parent.mkdir(parents=True)
        (second / 'manifest.json').write_text(json.dumps({'Name': 'Other', 'Device': {'Model': 'AU05', 'UUID': 'device-1'}, 'Pages': {'Current': OTHER_PAGE, 'Pages': [OTHER_PAGE]}}))
        page.write_text(json.dumps({'Controllers': [{'Type': 'Keypad', 'Actions': {}}]}))
        icon = Path(self.temp.name) / 'System/Plugins/com.ulanzi.deck.system/Images/btn_hotkey.png'
        icon.parent.mkdir(parents=True)
        icon.write_bytes(b'icon')
        before1, before2 = self.page.read_bytes(), page.read_bytes()
        plan = server.preview_hotkey(PROFILE, 'all', 'microphone')
        hashes = {item['profile_id']: item['sha256'] for item in plan['targets']}
        with self.assertRaisesRegex(ValueError, 'уже занята'):
            server.assign_hotkey(PROFILE, 'all', 'microphone', 'Ctrl+S', 'Save', hashes)
        self.assertEqual(self.page.read_bytes(), before1)
        self.assertEqual(page.read_bytes(), before2)
        change = server.assign_hotkey(PROFILE, 'all', 'microphone', 'Ctrl+S', 'Save', hashes, replace=True)
        for file in (self.page, page):
            action = json.loads(file.read_text())['Controllers'][0]['Actions']['0_0']
            self.assertEqual(action['ActionParam']['Hotkey'], 'Ctrl+S')
        server.undo_change(change['change_id'])
        self.assertEqual(self.page.read_bytes(), before1)
        self.assertEqual(page.read_bytes(), before2)

    def test_rename_current_profile_updates_settings_and_undo(self):
        cfg = Path(self.temp.name) / 'Config/setting_source.json'
        cfg.parent.mkdir()
        cfg.write_text(json.dumps({'Devices': [{'CurrentDevice': 'device-1', 'CurrentProfile': 'Test'}]}))
        old = cfg.read_bytes()
        result = server.rename_profile(PROFILE, 'Renamed', self.digest(self.summary))
        self.assertEqual(json.loads(cfg.read_text())['Devices'][0]['CurrentProfile'], 'Renamed')
        server.undo_change(result['change_id'])
        self.assertEqual(cfg.read_bytes(), old)

    def test_batch_failure_restores_first_file(self):
        cfg = Path(self.temp.name) / 'Config/setting_source.json'
        cfg.parent.mkdir()
        cfg.write_text(json.dumps({'Devices': [{'CurrentDevice': 'device-1', 'CurrentProfile': 'Test'}]}))
        old_profile, old_config = self.summary.read_bytes(), cfg.read_bytes()
        real_write = server._atomic_write
        def fail_second(path, data):
            if path == cfg:
                raise OSError('simulated write failure')
            return real_write(path, data)
        with patch.object(server, '_atomic_write', side_effect=fail_second):
            with self.assertRaisesRegex(OSError, 'simulated'):
                server.rename_profile(PROFILE, 'Renamed', self.digest(self.summary))
        self.assertEqual(self.summary.read_bytes(), old_profile)
        self.assertEqual(cfg.read_bytes(), old_config)

    def test_binding_rejects_duplicate_app_for_same_device(self):
        app = Path(self.temp.name) / 'Demo.app' / 'Contents'
        app.mkdir(parents=True)
        (app / 'Info.plist').write_text('test')
        created = server.create_app_profile(PROFILE, str(app.parent), 'Demo', self.digest(self.summary))
        with self.assertRaisesRegex(ValueError, 'уже есть профиль'):
            server.bind_profile_to_app(PROFILE, str(app.parent), self.digest(self.summary))
        self.assertNotEqual(created['profile_id'], PROFILE)

    def test_chord_preserves_singles_and_rejects_unsupported_actions(self):
        plugin = Path(self.temp.name) / 'Plugins' / server.CHORD_FOLDER
        plugin.mkdir(parents=True)
        (plugin / 'manifest.json').write_text('{}')
        (plugin / 'key-helper').write_text('test')
        server.CHORD_VALIDATION.write_text(json.dumps({'verified': True, 'fingerprint': server._chord_fingerprint()}))
        page = json.loads(self.page.read_text())
        original = page['Controllers'][0]['Actions']['0_0']
        original['Action'] = server.HOTKEY_ACTION
        original['ActionParam']['Action'] = server.HOTKEY_ACTION
        page['Controllers'][0]['Actions']['0_1'] = dict(original, ActionParam={'Action': server.HOTKEY_ACTION, 'Hotkey': 'Return'})
        self.page.write_text(json.dumps(page))
        old = self.page.read_bytes()
        plan = server.preview_hotkey(PROFILE, 'profile', 'microphone')
        hashes = {x['profile_id']: x['sha256'] for x in plan['targets']}
        result = server.configure_chord(PROFILE, 'profile', 'microphone', 'confirm', 'notify', 'ok', 'Test', hashes)
        edited = json.loads(self.page.read_text())['Controllers'][0]['Actions']
        self.assertEqual(edited['0_0']['ActionParam']['Single'], 'Fn')
        self.assertEqual(edited['0_1']['ActionParam']['Single'], 'Return')
        self.assertEqual(edited['0_0']['ActionParam']['Pairs'], edited['0_1']['ActionParam']['Pairs'])
        server.undo_change(result['change_id'])
        self.assertEqual(self.page.read_bytes(), old)
        page['Controllers'][0]['Actions']['0_1']['ActionParam']['Hotkey'] = 'unsupported+key'
        self.page.write_text(json.dumps(page))
        hashes = {PROFILE: self.digest(self.page)}
        with self.assertRaisesRegex(ValueError, 'нельзя сохранить'):
            server.configure_chord(PROFILE, 'profile', 'microphone', 'confirm', 'notify', 'ok', 'Test', hashes)

    def test_chord_hotkey_validation_supports_microphone_and_rejects_ambiguity(self):
        for value in ('⌃ ⇧  D', 'Ctrl+Shift+D', 'Fn', 'Return', 'Esc'):
            self.assertTrue(server._supported_chord_single(value), value)
        for value in ('F13', 'A+B', 'Ctrl+Shift', 'Ctrl+Unknown', ''):
            self.assertFalse(server._supported_chord_single(value), value)

    def test_vibe_control_restricted_to_test_profile_and_undoable(self):
        plugin = Path(self.temp.name) / 'Plugins' / server.CHORD_FOLDER
        plugin.mkdir(parents=True)
        (plugin / 'manifest.json').write_text('{}')
        (plugin / 'system-helper').write_text('test')
        page = json.loads(self.page.read_text())
        page['Controllers'][0]['Actions']['0_0']['Action'] = server.HOTKEY_ACTION
        page['Controllers'].append({'Type': 'Encoder', 'Actions': {}})
        self.page.write_text(json.dumps(page))
        old = self.page.read_bytes()
        hashes = {PROFILE: self.digest(self.page)}
        with self.assertRaisesRegex(ValueError, 'тестовый профиль'):
            server.configure_vibe_control(PROFILE, 'profile', hashes)
        self.assertEqual(self.page.read_bytes(), old)
        opted_in = server.configure_vibe_control(PROFILE, 'profile', hashes, allow_unverified=True)
        server.undo_change(opted_in['change_id'])
        self.assertEqual(self.page.read_bytes(), old)
        summary = json.loads(self.summary.read_text())
        summary['Name'] = server.VIBE_TEST_NAME
        self.summary.write_text(json.dumps(summary))
        (self.profile / '.mcp-vibe-test.json').write_text(json.dumps({'profile_id': PROFILE, 'version': 1}))
        preview = server.preview_vibe_control(PROFILE, 'profile')
        self.assertFalse(preview['verified'])
        result = server.configure_vibe_control(PROFILE, 'profile', hashes)
        assigned = json.loads(self.page.read_text())['Controllers']
        self.assertEqual(set(assigned[0]['Actions']), {'0_0', '0_1', '0_2'})
        self.assertEqual(assigned[1]['Actions']['0_3']['ActionParam']['Control'], 'dial')
        server.undo_change(result['change_id'])
        self.assertEqual(self.page.read_bytes(), old)

    def test_test_profile_creation_and_removal_are_guarded(self):
        result = server.create_vibe_test_profile(PROFILE, self.digest(self.summary))
        test_id = result['profile_id']
        created = server._profile(test_id)
        self.assertEqual(server._load(created / 'manifest.json')['Name'], server.VIBE_TEST_NAME)
        self.assertEqual(server.remove_vibe_test_profile(test_id)['status'], 'removed')
        self.assertFalse(created.exists())
        with self.assertRaisesRegex(ValueError, 'не созданный'):
            server.remove_vibe_test_profile(PROFILE)


if __name__ == "__main__":
    unittest.main()
