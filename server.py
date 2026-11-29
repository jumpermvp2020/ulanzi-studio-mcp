#!/usr/bin/env python3
"""Local, offline profile editor for Ulanzi Studio 3.4.8."""
from __future__ import annotations

import copy
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
import plistlib
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import uuid
from typing import Any

from mcp.server.fastmcp import FastMCP

HOME = Path.home()
DATA = Path(os.environ.get("ULANZI_DATA_DIR", HOME / "Library/Application Support/Ulanzi/UlanziDeck"))
PROFILES = DATA / "ProfilesV2"
BACKUPS = Path(os.environ.get("ULANZI_MCP_BACKUPS", HOME / "Library/Application Support/Ulanzi/MCP-backups"))
ID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
POSITION = re.compile(r"^\d+_\d+$")
VIBE_KEYS = {"microphone": "0_0", "confirm": "0_1", "cancel": "0_2"}
HOTKEY_ACTION = "com.ulanzi.ulanzideck.system.hotkey"
CHORD_PLUGIN = "com.ulanzi.ulanzistudio.chords"
CHORD_ACTION = CHORD_PLUGIN + ".key"
CHORD_MODIFIERS = {'⌃', 'ctrl', 'control', '⇧', 'shift', '⌥', 'alt', 'option', '⌘', 'cmd', 'command', 'meta', 'fn', 'function'}
CHORD_KEYS = set('abcdefghijklmnopqrstuvwxyz0123456789') | {'return', 'enter', 'esc', 'escape', 'backspace', 'delete', 'tab', 'space', 'left', 'right', 'down', 'up'}
CHORD_FOLDER = "com.ulanzi.chords.ulanziPlugin"
CHORD_VALIDATION = DATA / 'chords-validation.json'
VIBE_VALIDATION = DATA / 'vibe-control-validation.json'
VIBE_TEST_NAME = 'MCP Vibe Key Test'

mcp = FastMCP("Ulanzi Studio", instructions=(
    "Управление локальными профилями Ulanzi Studio. Сначала прочитайте профиль и его кнопки. "
    "Изменения возможны только при полностью закрытой Ulanzi Studio; после изменения запустите её снова. "
    "Для приложения создавайте привязанный профиль на основе общего. Для всех программ назначайте действие во всех профилях устройства. "
    "Не заменяйте существующие назначения без соответствующей просьбы пользователя."
))


def _supported_chord_single(value: Any, *, empty: bool = False) -> bool:
    if not isinstance(value, str):
        return False
    if not value.strip():
        return empty
    tokens = re.split(r'[+\s]+', re.sub(r'([⌃⇧⌥⌘])', r' \1 ', value).strip().lower())
    modifiers = {'⌃': 'ctrl', 'control': 'ctrl', '⇧': 'shift', '⌥': 'alt', 'option': 'alt', '⌘': 'cmd', 'command': 'cmd', 'meta': 'cmd', 'function': 'fn'}
    mods = {modifiers.get(t, t) for t in tokens if t in CHORD_MODIFIERS}
    keys = [t for t in tokens if t in CHORD_KEYS]
    return all(t in CHORD_MODIFIERS or t in CHORD_KEYS for t in tokens) and (len(keys) == 1 or (not keys and len(mods) == 1))


def _id(value: str) -> str:
    if not ID.fullmatch(value):
        raise ValueError("Ожидается UUID из списка профилей или страниц.")
    return value.lower()


def _profile(profile_id: str) -> Path:
    root = PROFILES.resolve()
    path = root / (_id(profile_id) + ".ulanziProfile")
    if path.is_symlink() or not path.is_dir() or path.resolve().parent != root:
        raise ValueError("Профиль не найден или является ссылкой.")
    return path


def _manifest(profile_id: str, page_id: str | None = None) -> Path:
    profile = _profile(profile_id)
    if page_id is None:
        path = profile / "manifest.json"
    else:
        page_id = _id(page_id)
        summary = _load(profile / "manifest.json")
        if page_id not in summary.get("Pages", {}).get("Pages", []):
            raise ValueError("Страница не принадлежит этому профилю.")
        page = profile / "Profiles" / page_id
        if page.is_symlink() or not page.is_dir() or not page.resolve().is_relative_to(profile):
            raise ValueError("Страница не найдена или является ссылкой.")
        path = page / "manifest.json"
    if path.is_symlink() or not path.is_file() or not path.resolve().is_relative_to(profile):
        raise ValueError("Файл настроек не найден или является ссылкой.")
    return path


def _read(path: Path) -> bytes:
    data = path.read_bytes()
    if len(data) > 5_000_000:
        raise ValueError("Слишком большой файл профиля.")
    return data


def _load(path: Path) -> dict[str, Any]:
    value = json.loads(_read(path))
    if not isinstance(value, dict):
        raise ValueError("Некорректный формат файла профиля.")
    return value


def _hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _running() -> bool:
    result = subprocess.run(["/usr/bin/pgrep", "-x", "UlanziDeck"], capture_output=True, check=False)
    if result.returncode not in (0, 1):
        raise RuntimeError("Не удалось проверить, закрыта ли Ulanzi Studio.")
    return result.returncode == 0


def _atomic_write(path: Path, data: bytes) -> None:
    fd, temp = tempfile.mkstemp(prefix=".ulanzi-mcp-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(temp, path.stat().st_mode & 0o777)
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


@contextmanager
def _write_lock():
    BACKUPS.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(BACKUPS / ".lock", os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def _save(path: Path, before: bytes, after: dict[str, Any]) -> dict[str, str]:
    with _write_lock():
        if _running():
            raise RuntimeError("Сначала полностью закройте Ulanzi Studio, включая процесс в строке меню.")
        if _read(path) != before:
            raise RuntimeError("Профиль изменился после чтения; прочитайте его снова.")
        if json.loads(before) == after:
            return {"status": "unchanged", "sha256": _hash(before)}
        encoded = (json.dumps(after, ensure_ascii=False, indent=4) + "\n").encode("utf-8")
        change_id = str(uuid.uuid4())
        backup = BACKUPS / (change_id + ".json")
        record = {"target": str(path), "before": before.decode("utf-8"), "before_sha256": _hash(before), "after_sha256": _hash(encoded)}
        with backup.open("x", encoding="utf-8") as f:
            os.chmod(backup, 0o600)
            json.dump(record, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        if _running() or _read(path) != before:
            backup.unlink()
            raise RuntimeError("Программа запустилась или профиль изменился; запись отменена.")
        try:
            _atomic_write(path, encoded)
        except BaseException:
            backup.unlink(missing_ok=True)
            raise
        return {"status": "saved", "change_id": change_id, "sha256": _hash(encoded), "next": "Запустите Ulanzi Studio заново."}


def _save_many(changes: list[tuple[Path, bytes, dict[str, Any]]]) -> dict[str, str]:
    """Commit several manifests with a single durable undo record and rollback on failure."""
    with _write_lock():
        if _running():
            raise RuntimeError("Сначала полностью закройте Ulanzi Studio.")
        records = []
        for path, before, data in changes:
            if _read(path) != before:
                raise RuntimeError("Профили изменились; повторите предварительную проверку.")
            if json.loads(before) == data:
                continue
            after = (json.dumps(data, ensure_ascii=False, indent=4) + "\n").encode("utf-8")
            records.append({"target": str(path), "before": before.decode("utf-8"), "before_sha256": _hash(before), "after": after, "after_sha256": _hash(after)})
        if not records:
            return {"status": "unchanged"}
        change_id = str(uuid.uuid4())
        backup = BACKUPS / (change_id + ".json")
        with backup.open("x", encoding="utf-8") as f:
            os.chmod(backup, 0o600)
            json.dump({"files": [{k: v for k, v in item.items() if k != "after"} for item in records]}, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        committed = []
        try:
            for item in records:
                path = Path(item["target"])
                if _running() or _hash(_read(path)) != item["before_sha256"]:
                    raise RuntimeError("Программа запустилась или профиль изменился; запись отменена.")
                _atomic_write(path, item["after"])
                committed.append(item)
        except BaseException as exc:
            try:
                for item in reversed(committed):
                    path = Path(item["target"])
                    if _hash(_read(path)) != item["after_sha256"]:
                        raise RuntimeError("Файл изменился после записи.")
                    _atomic_write(path, item["before"].encode("utf-8"))
                backup.unlink()
            except Exception as rollback:
                raise RuntimeError(f"Не удалось полностью откатить изменение {change_id}: {rollback}") from exc
            raise
        return {"status": "saved", "change_id": change_id, "next": "Запустите Ulanzi Studio заново."}


def _action(page: dict[str, Any], controller: str, position: str) -> dict[str, Any]:
    if controller not in ("Keypad", "Encoder") or not POSITION.fullmatch(position):
        raise ValueError("Укажите контроллер Keypad или Encoder и позицию из списка кнопок.")
    matches = [c for c in page.get("Controllers", []) if isinstance(c, dict) and c.get("Type") == controller]
    if len(matches) != 1 or not isinstance(matches[0].get("Actions"), dict):
        raise ValueError("Контроллер отсутствует или имеет неизвестный формат.")
    action = matches[0]["Actions"].get(position)
    if not isinstance(action, dict):
        raise ValueError("На указанной позиции нет существующего действия.")
    return action


@mcp.tool()
def studio_status() -> dict[str, Any]:
    """Проверить работу Ulanzi Studio и расположение локальных профилей."""
    return {"running": _running(), "profiles_available": PROFILES.is_dir(), "edits_require_closed_app": True}


@mcp.tool()
def list_profiles() -> list[dict[str, Any]]:
    """Показать локальные профили, устройства и идентификаторы страниц."""
    if not PROFILES.is_dir():
        raise ValueError("Каталог профилей Ulanzi Studio не найден.")
    result = []
    for path in sorted(PROFILES.glob("*.ulanziProfile")):
        profile_id = path.name.removesuffix(".ulanziProfile")
        if path.is_symlink() or not ID.fullmatch(profile_id):
            continue
        manifest = _load(_manifest(profile_id))
        result.append({"id": profile_id, "name": manifest.get("Name"), "application": manifest.get("App"), "device": manifest.get("Device"), "pages": manifest.get("Pages"), "sha256": _hash(_read(path / "manifest.json"))})
    return result


@mcp.tool()
def list_installed_apps() -> list[dict[str, str]]:
    """Найти установленные приложения macOS для привязки профиля."""
    result = []
    for root in (Path('/Applications'), Path('/System/Applications'), HOME / 'Applications'):
        if not root.is_dir():
            continue
        for app in sorted(root.glob('*.app')):
            if app.name.startswith('.'):
                continue
            try:
                with (app / 'Contents' / 'Info.plist').open('rb') as f:
                    info = plistlib.load(f)
                result.append({'name': info.get('CFBundleDisplayName') or info.get('CFBundleName') or app.stem, 'path': str(app), 'bundle_id': info.get('CFBundleIdentifier', '')})
            except (OSError, plistlib.InvalidFileException, ValueError):
                continue
    return result


@mcp.tool()
def list_device_controls(profile_id: str) -> dict[str, Any]:
    """Показать физические кнопки поддерживаемого устройства Vibe Key AU05."""
    profile = _load(_manifest(profile_id))
    device = profile.get('Device', {})
    if device.get('Model') != 'AU05':
        raise ValueError('Расположение кнопок подтверждено только для Vibe Key AU05.')
    return {'device': device, 'buttons': [{'id': 'microphone', 'label': 'Микрофон', 'controller': 'Keypad', 'position': '0_0'}, {'id': 'confirm', 'label': 'Подтвердить', 'controller': 'Keypad', 'position': '0_1'}, {'id': 'cancel', 'label': 'Отмена', 'controller': 'Keypad', 'position': '0_2'}]}


def _app_path(path: str) -> str:
    candidate = Path(path).expanduser().resolve()
    if candidate.suffix.lower() != '.app' or not (candidate / 'Contents' / 'Info.plist').is_file():
        raise ValueError('Укажите путь к установленному приложению macOS из list_installed_apps.')
    return str(candidate)


@mcp.tool()
def create_app_profile(base_profile_id: str, application_path: str, name: str, expected_sha256: str) -> dict[str, Any]:
    """Создать профиль приложения на основе существующего профиля устройства. Сначала прочитайте list_profiles и закройте Ulanzi Studio."""
    return _create_profile(base_profile_id, application_path, name, expected_sha256)


@mcp.tool()
def create_vibe_test_profile(base_profile_id: str, expected_sha256: str) -> dict[str, Any]:
    """Создать отдельный временный профиль для проверки Vibe Key; Ulanzi Studio должна быть закрыта."""
    return _create_profile(base_profile_id, '', VIBE_TEST_NAME, expected_sha256, test=True)


def _create_profile(base_profile_id: str, application_path: str, name: str, expected_sha256: str, *, test: bool = False) -> dict[str, Any]:
    name = name.strip()
    if not name or len(name) > 100 or any(ord(c) < 32 for c in name):
        raise ValueError('Название должно содержать от 1 до 100 печатных символов.')
    app = _app_path(application_path) if application_path else ''
    if not app and not test:
        raise ValueError('Укажите установленное приложение.')
    with _write_lock():
        if _running():
            raise RuntimeError('Сначала полностью закройте Ulanzi Studio.')
        source = _profile(base_profile_id)
        before = _read(source / 'manifest.json')
        if _hash(before) != expected_sha256:
            raise ValueError('Исходный профиль изменился; вызовите list_profiles ещё раз.')
        summary = json.loads(before)
        device = summary.get('Device', {}).get('UUID')
        if not device:
            raise ValueError('У исходного профиля нет идентификатора устройства.')
        for existing in list_profiles():
            if isinstance(existing['device'], dict) and existing['device'].get('UUID') == device:
                if existing['name'] == name:
                    raise ValueError('Профиль с таким именем уже есть на устройстве.')
                if app and existing.get('application') and str(Path(existing['application']).resolve()) == app:
                    raise ValueError('Для этого приложения уже существует профиль на устройстве.')
        files = list(source.rglob('*'))
        if any(p.is_symlink() for p in files):
            raise ValueError('Профиль содержит ссылки; безопасно скопировать его нельзя.')
        if sum(p.stat().st_size for p in files if p.is_file()) > 20_000_000:
            raise ValueError('Профиль слишком большой для автоматического копирования.')
        pages = summary.get('Pages', {}).get('Pages', [])
        if not pages or not all(isinstance(p, str) and ID.fullmatch(p) and (source / 'Profiles' / p / 'manifest.json').is_file() for p in pages):
            raise ValueError('Формат страниц профиля не поддерживается.')
        new_id = str(uuid.uuid4())
        replacements = {_id(base_profile_id): new_id, **{p: str(uuid.uuid4()) for p in pages}}
        documents: dict[Path, Any] = {}
        def collect(value: Any) -> None:
            if isinstance(value, dict):
                for key, item in value.items():
                    if key == 'ActionID' and isinstance(item, str) and ID.fullmatch(item):
                        replacements.setdefault(item, str(uuid.uuid4()))
                    collect(item)
            elif isinstance(value, list):
                for item in value:
                    collect(item)
        for f in source.rglob('*.json'):
            document = json.loads(_read(f))
            documents[f.relative_to(source)] = document
            collect(document)
        stage = Path(tempfile.mkdtemp(prefix='.ulanzi-mcp-', dir=PROFILES))
        target = PROFILES / (new_id + '.ulanziProfile')
        try:
            shutil.copytree(source, stage, dirs_exist_ok=True)
            for rel, document in documents.items():
                raw = json.dumps(document, ensure_ascii=False)
                for old, new in replacements.items():
                    raw = raw.replace(old, new)
                changed = json.loads(raw)
                if rel == Path('manifest.json'):
                    changed['Name'] = name
                    if app:
                        changed['App'] = app
                    else:
                        changed.pop('App', None)
                (stage / rel).write_text(json.dumps(changed, ensure_ascii=False, indent=4) + '\n', encoding='utf-8')
            for old in pages:
                (stage / 'Profiles' / old).rename(stage / 'Profiles' / replacements[old])
            if test:
                (stage / '.mcp-vibe-test.json').write_text(json.dumps({'profile_id': new_id, 'version': 1}), encoding='utf-8')
            if _running() or _read(source / 'manifest.json') != before:
                raise RuntimeError('Программа запустилась или исходный профиль изменился; создание отменено.')
            stage.rename(target)
        finally:
            if stage.exists():
                shutil.rmtree(stage)
        return {'status': 'created', 'profile_id': new_id, 'name': name, 'application': app, 'page_ids': [replacements[p] for p in pages], 'next': 'Запустите Ulanzi Studio заново.'}


@mcp.tool()
def remove_vibe_test_profile(profile_id: str) -> dict[str, str]:
    """Удалить только ранее созданный MCP тестовый профиль, если он не выбран; Ulanzi Studio должна быть закрыта."""
    with _write_lock():
        if _running():
            raise RuntimeError('Сначала полностью закройте Ulanzi Studio.')
        root = _profile(profile_id)
        marker = root / '.mcp-vibe-test.json'
        if marker.is_symlink() or not marker.is_file() or _load(marker) != {'profile_id': profile_id, 'version': 1}:
            raise ValueError('Это не созданный сервером тестовый профиль.')
        if _load(root / 'manifest.json').get('Name') != VIBE_TEST_NAME:
            raise ValueError('Тестовый профиль переименован; удаление отменено.')
        cfg = DATA / 'Config' / 'setting_source.json'
        if cfg.is_file() and any(d.get('CurrentProfile') == VIBE_TEST_NAME for d in _load(cfg).get('Devices', []) if isinstance(d, dict)):
            raise ValueError('Сначала выберите другой профиль в Ulanzi Studio.')
        if any(path.is_symlink() for path in root.rglob('*')):
            raise ValueError('Профиль содержит ссылки; автоматическое удаление отменено.')
        disposable_backups = []
        for backup in BACKUPS.glob('*.json'):
            if backup.is_symlink():
                continue
            try:
                record = _load(backup)
                files = record.get('files') if isinstance(record.get('files'), list) else [record]
                paths = [Path(item['target']) for item in files if isinstance(item, dict) and isinstance(item.get('target'), str)]
                if paths and len(paths) == len(files) and all(path.resolve().is_relative_to(root.resolve()) for path in paths):
                    disposable_backups.append(backup)
            except (OSError, ValueError, KeyError):
                continue
        shutil.rmtree(root)
        for backup in disposable_backups:
            backup.unlink(missing_ok=True)
    return {'status': 'removed', 'profile_id': profile_id}


@mcp.tool()
def bind_profile_to_app(profile_id: str, application_path: str, expected_sha256: str) -> dict[str, str]:
    """Привязать существующий профиль к приложению macOS; пустая строка снимает привязку. Ulanzi Studio должна быть закрыта."""
    path = _manifest(profile_id)
    before = _read(path)
    if _hash(before) != expected_sha256:
        raise ValueError('Профиль изменился; вызовите list_profiles ещё раз.')
    data = json.loads(before)
    app = _app_path(application_path) if application_path else ''
    device = data.get('Device', {}).get('UUID')
    if app:
        for existing in list_profiles():
            if existing['id'] != profile_id and isinstance(existing['device'], dict) and existing['device'].get('UUID') == device and existing.get('application') and str(Path(existing['application']).resolve()) == app:
                raise ValueError('Для этого приложения уже есть профиль на устройстве.')
        data['App'] = app
    else:
        data.pop('App', None)
    return _save(path, before, data)


@mcp.tool()
def get_page(profile_id: str, page_id: str) -> dict[str, Any]:
    """Показать существующие кнопки, регуляторы, заголовки и параметры страницы профиля."""
    path = _manifest(profile_id, page_id)
    data = _load(path)
    buttons = []
    for controller in data.get("Controllers", []):
        if not isinstance(controller, dict) or not isinstance(controller.get("Actions"), dict):
            continue
        for position, action in controller["Actions"].items():
            if not isinstance(action, dict):
                continue
            buttons.append({"controller": controller.get("Type"), "position": position, "action": action.get("Action"), "name": action.get("Name"), "parameters": action.get("ActionParam"), "states": action.get("ViewParam"), "current_state": action.get("State")})
    return {"profile_id": profile_id, "page_id": page_id, "page_name": data.get("Name"), "sha256": _hash(_read(path)), "buttons": buttons}


def _hotkey_targets(profile_id: str, scope: str, button: str) -> list[dict[str, Any]]:
    if scope not in ('profile', 'all') or button not in VIBE_KEYS:
        raise ValueError('Укажите scope: profile или all и кнопку microphone, confirm или cancel.')
    selected = _load(_manifest(profile_id))
    device = selected.get('Device', {})
    if device.get('Model') != 'AU05' or not device.get('UUID'):
        raise ValueError('Назначения подтверждены только для Vibe Key AU05.')
    profiles = [p for p in list_profiles() if isinstance(p['device'], dict) and p['device'].get('UUID') == device['UUID']]
    if scope == 'profile':
        profiles = [p for p in profiles if p['id'] == profile_id]
    targets = []
    for profile in profiles:
        page_id = (profile.get('pages') or {}).get('Current')
        if not isinstance(page_id, str):
            raise ValueError('У профиля нет текущей страницы.')
        path = _manifest(profile['id'], page_id)
        before = _read(path)
        data = json.loads(before)
        controllers = [c for c in data.get('Controllers', []) if isinstance(c, dict) and c.get('Type') == 'Keypad']
        if len(controllers) != 1 or not isinstance(controllers[0].get('Actions'), dict):
            raise ValueError('Неизвестная структура кнопок профиля.')
        existing = controllers[0]['Actions'].get(VIBE_KEYS[button])
        targets.append({'profile': profile, 'page_id': page_id, 'path': path, 'before': before, 'data': data, 'actions': controllers[0]['Actions'], 'existing': existing})
    if not targets:
        raise ValueError('Профили устройства не найдены.')
    return targets


def _chord_fingerprint() -> str:
    root = DATA / 'Plugins' / CHORD_FOLDER
    if not root.is_dir() or root.is_symlink():
        return ''
    digest = hashlib.sha256()
    for path in sorted(root.rglob('*')):
        if path.is_symlink():
            raise ValueError('Плагин сочетаний содержит символическую ссылку.')
        if path.is_file():
            digest.update(str(path.relative_to(root)).encode('utf-8'))
            digest.update(b'\0')
            digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def _chords_verified() -> bool:
    if not CHORD_VALIDATION.is_file() or CHORD_VALIDATION.is_symlink():
        return False
    try:
        data = _load(CHORD_VALIDATION)
        fingerprint = _chord_fingerprint()
        return bool(fingerprint and data.get('fingerprint') == fingerprint and data.get('verified') is True)
    except (OSError, ValueError):
        return False


@mcp.tool()
def chord_status() -> dict[str, Any]:
    """Показать, установлен ли плагин сочетаний и проверена ли его работа на устройстве."""
    status_path = DATA / 'chords-runtime-status.json'
    try:
        runtime = _load(status_path) if status_path.is_file() and not status_path.is_symlink() else None
    except (OSError, ValueError):
        runtime = None
    return {'installed': bool(_chord_fingerprint()), 'verified': _chords_verified(), 'last_runtime_status': runtime}


def _vibe_verified() -> bool:
    try:
        if not VIBE_VALIDATION.is_file() or VIBE_VALIDATION.is_symlink():
            return False
        data = _load(VIBE_VALIDATION)
        fingerprint = _chord_fingerprint()
        return bool(fingerprint and data.get('fingerprint') == fingerprint and data.get('verified') is True)
    except (OSError, ValueError):
        return False


@mcp.tool()
def vibe_control_status() -> dict[str, Any]:
    """Состояние нового управления Vibe Key; рабочие профили закрыты до проверки на устройстве."""
    plugin = DATA / 'Plugins' / CHORD_FOLDER
    return {'installed': (plugin / 'system-helper').is_file(), 'verified': _vibe_verified(), 'test_profile_name': VIBE_TEST_NAME}


@mcp.tool()
def preview_vibe_control(profile_id: str, scope: str) -> dict[str, Any]:
    """Показать четыре назначения и хеши профилей перед заменой управлением Vibe Key."""
    targets = _hotkey_targets(profile_id, scope, 'microphone')
    result = []
    for target in targets:
        controllers = target['data'].get('Controllers', [])
        encoders = [c for c in controllers if isinstance(c, dict) and c.get('Type') == 'Encoder']
        if len(encoders) != 1 or not isinstance(encoders[0].get('Actions'), dict):
            raise ValueError('Неизвестная структура регулятора профиля.')
        actions = dict(target['actions'])
        actions['0_3'] = encoders[0]['Actions'].get('0_3')
        result.append({'profile_id': target['profile']['id'], 'name': target['profile']['name'], 'application': target['profile'].get('application'), 'page_id': target['page_id'], 'sha256': _hash(target['before']), 'existing': {position: (actions.get(position) or {}).get('Action') for position in ('0_0', '0_1', '0_2', '0_3')}})
    return {'scope': scope, 'verified': _vibe_verified(), 'targets': result}


@mcp.tool()
def configure_vibe_control(profile_id: str, scope: str, expected_hashes: dict[str, str], allow_unverified: bool = False) -> dict[str, str]:
    """Назначить четыре элемента Vibe Key в выбранных профилях. До проверки рабочий профиль возможен только по явному запросу пользователя и allow_unverified=true; изменения обратимы."""
    plugin = DATA / 'Plugins' / CHORD_FOLDER
    if not (plugin / 'manifest.json').is_file() or not (plugin / 'system-helper').is_file():
        raise ValueError('Плагин управления Vibe Key не установлен.')
    targets = _hotkey_targets(profile_id, scope, 'microphone')
    if not _vibe_verified() and not allow_unverified:
        if scope != 'profile' or len(targets) != 1 or targets[0]['profile']['name'] != VIBE_TEST_NAME or targets[0]['profile'].get('application'):
            raise ValueError('Плагин ещё не проверен; можно использовать только отдельный тестовый профиль.')
        marker = _profile(profile_id) / '.mcp-vibe-test.json'
        if marker.is_symlink() or not marker.is_file() or _load(marker) != {'profile_id': profile_id, 'version': 1}:
            raise ValueError('Тестовый профиль не был создан этим сервером.')
    if set(expected_hashes) != {target['profile']['id'] for target in targets}:
        raise ValueError('Набор профилей изменился; снова вызовите preview_vibe_control.')
    changes = []
    for target in targets:
        if expected_hashes[target['profile']['id']] != _hash(target['before']):
            raise ValueError('Профиль изменился; снова вызовите preview_vibe_control.')
        encoders = [c for c in target['data'].get('Controllers', []) if isinstance(c, dict) and c.get('Type') == 'Encoder']
        if len(encoders) != 1 or not isinstance(encoders[0].get('Actions'), dict):
            raise ValueError('Неизвестная структура регулятора профиля.')
        for position in ('0_0', '0_1', '0_2', '0_3'):
            kind = 'dial' if position == '0_3' else 'key'
            action_id = CHORD_PLUGIN + ('.controldial' if kind == 'dial' else '.controlkey')
            old = (encoders[0]['Actions'] if kind == 'dial' else target['actions']).get(position)
            view = copy.deepcopy(old.get('ViewParam')) if isinstance(old, dict) else None
            if not isinstance(view, list) or not view:
                view = [{'Icon': str(plugin / 'icon.svg'), 'IconRel': '', 'Text': ''}]
            params = {'Action': action_id, 'Control': kind, 'Position': position}
            if position == '0_0' and isinstance(old, dict) and old.get('Action') == HOTKEY_ACTION:
                original = (old.get('ActionParam') or {}).get('Hotkey')
                if not _supported_chord_single(original):
                    raise ValueError(f"Одиночное действие кнопки микрофона в профиле {target['profile']['name']} не поддерживается; изменения отменены.")
                params['OriginalHotkey'] = original
            elif position == '0_0' and isinstance(old, dict) and old.get('Action') == action_id:
                original = (old.get('ActionParam') or {}).get('OriginalHotkey', '')
                if original and not _supported_chord_single(original):
                    raise ValueError('Исходное действие микрофона имеет неизвестный формат; изменения отменены.')
                if original:
                    params['OriginalHotkey'] = original
            elif position == '0_0' and old is not None:
                raise ValueError(f"Одиночное действие кнопки микрофона в профиле {target['profile']['name']} нельзя сохранить; изменения отменены.")
            assigned = {'Action': action_id, 'ActionID': str(uuid.uuid4()), 'ActionParam': params, 'LinkedTitle': True, 'Name': 'Управление Vibe Key', 'Plugin': {'Name': 'Сочетания кнопок', 'UUID': CHORD_PLUGIN, 'Version': '0.1.0'}, 'State': 0, 'ViewParam': view}
            (encoders[0]['Actions'] if kind == 'dial' else target['actions'])[position] = assigned
        changes.append((target['path'], target['before'], target['data']))
    return _save_many(changes)


@mcp.tool()
def preview_hotkey(profile_id: str, scope: str, button: str) -> dict[str, Any]:
    """Показать затрагиваемые профили и существующие действия. scope=profile или all; button=microphone, confirm или cancel."""
    targets = _hotkey_targets(profile_id, scope, button)
    return {'scope': scope, 'button': button, 'targets': [{'profile_id': t['profile']['id'], 'profile_name': t['profile']['name'], 'application': t['profile'].get('application'), 'page_id': t['page_id'], 'sha256': _hash(t['before']), 'existing_action': t['existing'].get('Action') if isinstance(t['existing'], dict) else None, 'existing_title': (t['existing'].get('ViewParam') or [{}])[0].get('Text') if isinstance(t['existing'], dict) and isinstance((t['existing'].get('ViewParam') or [{}])[0], dict) else None} for t in targets]}


@mcp.tool()
def assign_hotkey(profile_id: str, scope: str, button: str, hotkey: str, title: str, expected_hashes: dict[str, str], replace: bool = False) -> dict[str, str]:
    """Назначить горячую клавишу на кнопку Vibe Key AU05 в одном профиле или во всех. Сначала preview_hotkey; замена существующего действия требует replace=true."""
    hotkey = hotkey.strip()
    if not hotkey or len(hotkey) > 100 or any(ord(c) < 32 for c in hotkey):
        raise ValueError('Укажите допустимую строку сочетания клавиш Ulanzi.')
    if len(title) > 100 or any(ord(c) < 32 for c in title):
        raise ValueError('Подпись должна содержать не более 100 печатных символов.')
    targets = _hotkey_targets(profile_id, scope, button)
    if set(expected_hashes) != {t['profile']['id'] for t in targets}:
        raise ValueError('Набор профилей изменился; снова вызовите preview_hotkey.')
    icon = DATA / 'System/Plugins/com.ulanzi.deck.system/Images/btn_hotkey.png'
    if not icon.is_file():
        raise ValueError('Стандартный значок горячей клавиши Ulanzi не найден.')
    changes = []
    for t in targets:
        if expected_hashes[t['profile']['id']] != _hash(t['before']):
            raise ValueError('Профиль изменился; снова вызовите preview_hotkey.')
        if t['existing'] is not None and not replace:
            raise ValueError(f"Кнопка уже занята в профиле {t['profile']['name']}; замена не разрешена.")
        t['actions'][VIBE_KEYS[button]] = {'Action': HOTKEY_ACTION, 'ActionID': str(uuid.uuid4()), 'ActionParam': {'Action': HOTKEY_ACTION, 'Hotkey': hotkey}, 'LinkedTitle': True, 'Name': '快捷键', 'Plugin': {'Name': '系统', 'UUID': 'com.ulanzi.deck.system', 'Version': '1.0'}, 'State': 0, 'ViewParam': [{'Icon': str(icon), 'IconRel': '', 'Text': title}]}
        changes.append((t['path'], t['before'], t['data']))
    return _save_many(changes)


@mcp.tool()
def preview_chord(profile_id: str, scope: str, first_button: str, second_button: str) -> dict[str, Any]:
    """Показать оба одиночных действия и состояние всех профилей перед настройкой пары кнопок AU05."""
    if first_button == second_button or second_button not in VIBE_KEYS:
        raise ValueError('Выберите две разные кнопки AU05.')
    targets = _hotkey_targets(profile_id, scope, first_button)
    result = []
    for target in targets:
        singles = []
        for button in (first_button, second_button):
            action = target['actions'].get(VIBE_KEYS[button])
            params = action.get('ActionParam', {}) if isinstance(action, dict) else {}
            name = action.get('Action') if isinstance(action, dict) else None
            single = params.get('Single', '') if name == CHORD_ACTION else params.get('Hotkey') if name == HOTKEY_ACTION else None
            supported = action is None or (name in (HOTKEY_ACTION, CHORD_ACTION) and _supported_chord_single(single, empty=name == CHORD_ACTION))
            singles.append({'button': button, 'action': name, 'single': single, 'preservable': supported})
        result.append({'profile_id': target['profile']['id'], 'profile_name': target['profile']['name'], 'application': target['profile'].get('application'), 'page_id': target['page_id'], 'sha256': _hash(target['before']), 'singles': singles})
    return {'scope': scope, 'verified': _chords_verified(), 'targets': result}


@mcp.tool()
def configure_chord(profile_id: str, scope: str, first_button: str, second_button: str, result_type: str, result_value: str, label: str, expected_hashes: dict[str, str]) -> dict[str, str]:
    """Настроить быстрое одновременное нажатие двух кнопок AU05 в одном или всех профилях. Сохраняются поддерживаемые одиночные нажатия и удержания; Ulanzi Studio должна быть закрыта."""
    if first_button == second_button or first_button not in VIBE_KEYS or second_button not in VIBE_KEYS:
        raise ValueError('Выберите две разные кнопки: microphone, confirm или cancel.')
    if result_type not in ('hotkey', 'notify') or not result_value.strip() or len(result_value) > 200 or len(label) > 100:
        raise ValueError('Укажите результат: hotkey или notify, значение и короткое название.')
    plugin = DATA / 'Plugins' / CHORD_FOLDER
    if not (plugin / 'manifest.json').is_file() or not (plugin / 'key-helper').is_file():
        raise ValueError('Плагин сочетаний не установлен.')
    if not _chords_verified():
        raise ValueError('Плагин ещё не проверен на устройстве; текущие назначения не изменены.')
    targets = _hotkey_targets(profile_id, scope, first_button)
    if set(expected_hashes) != {t['profile']['id'] for t in targets}:
        raise ValueError('Набор профилей изменился; снова вызовите preview_hotkey.')
    position_a, position_b = VIBE_KEYS[first_button], VIBE_KEYS[second_button]
    changes = []
    for t in targets:
        if expected_hashes[t['profile']['id']] != _hash(t['before']):
            raise ValueError('Профиль изменился; снова вызовите preview_hotkey.')
        actions = t['actions']
        current_pairs = None
        for position, action in actions.items():
            if isinstance(action, dict) and action.get('Action') == CHORD_ACTION:
                params = action.get('ActionParam', {})
                pairs = params.get('Pairs')
                if params.get('Group') != t['profile']['id'] or not isinstance(pairs, list):
                    raise ValueError('Настройки существующих сочетаний имеют неизвестный формат.')
                if current_pairs is not None and current_pairs != pairs:
                    raise ValueError('Настройки сочетаний профиля не совпадают; изменения отменены.')
                current_pairs = copy.deepcopy(pairs)
        pairs = current_pairs or []
        pair_key = sorted([position_a, position_b])
        replacement = {'keys': pair_key, 'action': {'type': result_type, 'value': result_value, 'label': label}}
        pairs = [p for p in pairs if sorted(p.get('keys', [])) != pair_key]
        pairs.append(replacement)
        pairs.sort(key=lambda p: p['keys'])
        for position in (position_a, position_b):
            action = actions.get(position)
            if action is None:
                single, view = '', [{'Icon': str(plugin / 'icon.svg'), 'IconRel': '', 'Text': ''}]
            elif isinstance(action, dict) and action.get('Action') == HOTKEY_ACTION:
                single = (action.get('ActionParam') or {}).get('Hotkey')
                view = copy.deepcopy(action.get('ViewParam'))
                if not _supported_chord_single(single) or not isinstance(view, list) or len(view) != 1:
                    raise ValueError(f"В профиле {t['profile']['name']} одиночное действие нельзя сохранить без изменений.")
            elif isinstance(action, dict) and action.get('Action') == CHORD_ACTION:
                single = action.get('ActionParam', {}).get('Single', '')
                view = copy.deepcopy(action.get('ViewParam'))
                if not _supported_chord_single(single, empty=True) or not isinstance(view, list) or len(view) != 1:
                    raise ValueError('Одиночное действие существующей кнопки не поддерживается.')
            else:
                raise ValueError(f"В профиле {t['profile']['name']} назначено неподдерживаемое одиночное действие; оно не будет заменено.")
            actions[position] = {'Action': CHORD_ACTION, 'ActionID': str(uuid.uuid4()), 'ActionParam': {'Action': CHORD_ACTION, 'Group': t['profile']['id'], 'Position': position, 'Single': single, 'Pairs': copy.deepcopy(pairs)}, 'LinkedTitle': True, 'Name': 'Кнопка сочетания', 'Plugin': {'Name': 'Сочетания кнопок', 'UUID': CHORD_PLUGIN, 'Version': '0.1.0'}, 'State': 0, 'ViewParam': view}
        for action in actions.values():
            if isinstance(action, dict) and action.get('Action') == CHORD_ACTION:
                action['ActionParam']['Pairs'] = copy.deepcopy(pairs)
        changes.append((t['path'], t['before'], t['data']))
    return _save_many(changes)


@mcp.tool()
def rename_profile(profile_id: str, name: str, expected_sha256: str) -> dict[str, str]:
    """Переименовать профиль. Сначала list_profiles, затем закрыть Ulanzi Studio; нужен sha256 из списка."""
    name = name.strip()
    if not name or len(name) > 100 or any(ord(c) < 32 for c in name):
        raise ValueError("Название должно содержать от 1 до 100 печатных символов.")
    path = _manifest(profile_id)
    before = _read(path)
    if _hash(before) != expected_sha256:
        raise ValueError("Профиль изменился; вызовите list_profiles ещё раз.")
    data = json.loads(before)
    old_name = data.get("Name")
    data["Name"] = name
    for other in list_profiles():
        if other["id"] != profile_id and other["name"] == name and isinstance(other["device"], dict) and other["device"].get("UUID") == data.get("Device", {}).get("UUID"):
            raise ValueError("На этом устройстве уже есть профиль с таким названием.")
    settings_path = DATA / "Config" / "setting_source.json"
    if settings_path.is_file() and not settings_path.is_symlink():
        settings_before = _read(settings_path)
        settings = json.loads(settings_before)
        changed = False
        for device in settings.get("Devices", []):
            if device.get("CurrentDevice") == data.get("Device", {}).get("UUID") and device.get("CurrentProfile") == old_name:
                device["CurrentProfile"] = name
                changed = True
        if changed:
            return _save_many([(path, before, data), (settings_path, settings_before, settings)])
    return _save(path, before, data)


@mcp.tool()
def set_button_title(profile_id: str, page_id: str, controller: str, position: str, title: str, expected_sha256: str, state_index: int = 0) -> dict[str, str]:
    """Изменить подпись существующей кнопки или регулятора. Сначала get_page, затем закрыть Ulanzi Studio."""
    if len(title) > 100 or any(ord(c) < 32 for c in title):
        raise ValueError("Подпись должна содержать не более 100 печатных символов.")
    path = _manifest(profile_id, page_id)
    before = _read(path)
    if _hash(before) != expected_sha256:
        raise ValueError("Страница изменилась; вызовите get_page ещё раз.")
    data = json.loads(before)
    action = _action(data, controller, position)
    states = action.get("ViewParam")
    if not isinstance(states, list) or not 0 <= state_index < len(states) or not isinstance(states[state_index], dict) or "Text" not in states[state_index]:
        raise ValueError("Состояние не найдено или формат подписи не поддерживается.")
    states[state_index]["Text"] = title
    return _save(path, before, data)


def _merge_existing(old: dict[str, Any], changes: dict[str, Any]) -> None:
    if not changes:
        raise ValueError("Не указаны изменения.")
    for key, value in changes.items():
        if key == "Action" or key not in old:
            raise ValueError(f"Параметр {key!r} нельзя добавить или изменить этим инструментом.")
        existing = old[key]
        if isinstance(existing, dict) and isinstance(value, dict):
            _merge_existing(existing, value)
        elif type(existing) is type(value) and isinstance(value, (str, int, float, bool)):
            old[key] = value
        else:
            raise ValueError(f"Тип параметра {key!r} не совпадает или не поддерживается.")


@mcp.tool()
def update_button_parameters(profile_id: str, page_id: str, controller: str, position: str, changes: dict[str, Any], expected_sha256: str) -> dict[str, str]:
    """Изменить существующие параметры действия, например Hotkey. Только известные поля с прежним типом; сначала get_page и закрыть Ulanzi Studio."""
    path = _manifest(profile_id, page_id)
    before = _read(path)
    if _hash(before) != expected_sha256:
        raise ValueError("Страница изменилась; вызовите get_page ещё раз.")
    data = json.loads(before)
    params = _action(data, controller, position).get("ActionParam")
    if not isinstance(params, dict) or not isinstance(changes, dict):
        raise ValueError("Формат параметров действия не поддерживается.")
    _merge_existing(params, copy.deepcopy(changes))
    return _save(path, before, data)


@mcp.tool()
def undo_change(change_id: str) -> dict[str, str]:
    """Откатить изменение MCP по change_id, если файл не менялся после него. Ulanzi Studio должна быть закрыта."""
    with _write_lock():
        if _running():
            raise RuntimeError("Сначала полностью закройте Ulanzi Studio.")
        backup = BACKUPS / (_id(change_id) + ".json")
        if backup.is_symlink() or not backup.is_file():
            raise ValueError("Сохранённое изменение не найдено.")
        record = _load(backup)
        items = record.get('files', [record])
        if not isinstance(items, list) or not items:
            raise ValueError('Некорректная запись восстановления.')
        restore = []
        for item in items:
            path = Path(item['target'])
            valid_profile = path.name == 'manifest.json' and path.resolve().is_relative_to(PROFILES.resolve())
            valid_settings = path.resolve() == (DATA / 'Config' / 'setting_source.json').resolve()
            if path.is_symlink() or not (valid_profile or valid_settings):
                raise ValueError('Некорректный путь восстановления.')
            current = _read(path)
            if _hash(current) != item['after_sha256']:
                raise ValueError('Файл менялся после сохранения; автоматический откат отменён.')
            before = item['before'].encode('utf-8')
            if _hash(before) != item['before_sha256']:
                raise ValueError('Резервная копия повреждена.')
            restore.append((path, current, before))
        done = []
        try:
            for path, current, before in restore:
                if _running() or _read(path) != current:
                    raise RuntimeError('Программа запустилась или файл изменился; восстановление отменено.')
                _atomic_write(path, before)
                done.append((path, current, before))
        except BaseException as exc:
            try:
                for path, current, before in reversed(done):
                    if _read(path) != before:
                        raise RuntimeError('Восстановленный файл уже изменился.')
                    _atomic_write(path, current)
            except Exception as rollback:
                raise RuntimeError(f'Не удалось полностью отменить откат {change_id}: {rollback}') from exc
            raise
        return {"status": "restored", "next": "Запустите Ulanzi Studio заново."}


if __name__ == "__main__":
    mcp.run(transport="stdio")
