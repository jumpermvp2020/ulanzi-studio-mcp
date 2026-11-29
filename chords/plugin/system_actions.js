// Translate supported effects into requests. Unknown effects fail explicitly.
import { parseHotkey, shortcutCharacter } from './keymap.js';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
const SHIFT = 0x20000, CONTROL = 0x40000, OPTION = 0x80000;

export function voiceShortcutCodes(bindings) {
  if (!Array.isArray(bindings)) throw new Error('Не удалось прочитать сочетания Codex.');
  const matching = bindings.filter(item => item && item.command === 'composer.startVoiceMode');
  if (!matching.length) return parseHotkey('Ctrl+Shift+V');
  const key = matching.at(-1).key;
  if (typeof key !== 'string' || !key.trim()) throw new Error('Сочетание запуска голосового чата отключено в Codex.');
  return parseHotkey(key);
}

async function readBindings() {
  const path = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'keybindings.json');
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error('Не удалось прочитать сочетания Codex.');
  }
  try {
    const bindings = JSON.parse(text);
    if (!Array.isArray(bindings)) throw new Error('Не удалось прочитать сочетания Codex.');
    return bindings;
  }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('Не удалось прочитать сочетания Codex.');
    throw error;
  }
}

export function dictationShortcut(bindings) {
  for (const [command, startPresses] of [['globalDictationSingleTap', 1], ['globalDictationHold', 2]]) {
    const key = bindings.findLast(item => item?.command === command)?.key;
    if (typeof key === 'string' && key.trim()) return { codes: parseHotkey(key), startPresses };
  }
  throw new Error('Назначьте глобальную диктовку в горячих клавишах ChatGPT.');
}

export async function configuredDictationShortcut() {
  return dictationShortcut(await readBindings());
}

// Codex accepts entries such as {"command":"composer.submit","key":"Ctrl+Shift+S"}.
// Do not guess an unassigned or ambiguous shortcut for destructive actions.
export function composerShortcut(bindings, command) {
  if (!Array.isArray(bindings) || !['composer.submit', 'composer.clear', 'composer.steer'].includes(command)) throw new Error('Не удалось прочитать сочетания Codex.');
  const matches = bindings.filter(item => item?.command === command);
  if (!matches.length || matches.some(item => typeof item.key !== 'string' || !item.key.trim())) {
    throw new Error('Назначьте сочетание действия в настройках Codex.');
  }
  // A plain Enter can remain assigned for normal editing, but must not be sent
  // from a hardware button when focus is outside the composer.
  const parseMacHotkey = key => parseHotkey(key.replace(/\b(?:CmdOrCtrl|CommandOrControl|Super)\b/gi, 'Cmd'));
  const parsed = matches.map(item => parseMacHotkey(item.key));
  const modified = parsed.filter(codes => codes.length > 1);
  if (modified.length !== 1) throw new Error('Назначьте одно сочетание с модификатором.');
  const codes = modified[0];
  const same = other => other.length === codes.length && other.at(-1) === codes.at(-1) &&
    other.slice(0, -1).every(code => codes.slice(0, -1).includes(code));
  for (const item of bindings) {
    if (!item || item.command === command || typeof item.key !== 'string' || !item.key.trim()) continue;
    let other;
    try { other = parseMacHotkey(item.key); } catch { continue; }
    if (same(other)) throw new Error('Сочетание конфликтует с другой командой Codex.');
  }
  return { codes, characters: shortcutCharacter(codes) };
}

export async function configuredComposerShortcut(command) {
  return composerShortcut(await readBindings(), command);
}

// Parse only the two scalar desktop settings we need. Any TOML construct that
// could make their location/value ambiguous disables the alternate shortcut.
export function queuedSteerShortcut(bindings, configText, legacyStateText) {
  if (!Array.isArray(bindings) || typeof configText !== 'string' || /"""|'''/.test(configText)) return null;
  let inDesktop = false, desktopCount = 0, mode, enterBehavior;
  for (const line of configText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) {
      const section = /^\[\s*(?:desktop|"desktop"|'desktop')\s*\]\s*(?:#.*)?$/.test(trimmed);
      inDesktop = section;
      if (section && ++desktopCount > 1) return null;
      continue;
    }
    const key = /^(?:"(followUpQueueMode|composerEnterBehavior)"|'(followUpQueueMode|composerEnterBehavior)'|(followUpQueueMode|composerEnterBehavior))\s*=/.exec(trimmed);
    if (!key) {
      // Dotted or other unsupported representations of these exact keys must
      // not be mistaken for a missing setting and silently use a default.
      if (/\b(?:followUpQueueMode|composerEnterBehavior)\b/.test(trimmed.split('=')[0])) return null;
      continue;
    }
    if (!inDesktop) return null;
    const match = /^\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(trimmed.slice(key[0].length));
    if (!match) return null;
    const value = match[1] ?? match[2];
    if ((key[1] || key[2] || key[3]) === 'followUpQueueMode') {
      if (mode !== undefined) return null;
      mode = value;
    } else {
      if (enterBehavior !== undefined) return null;
      enterBehavior = value;
    }
  }
  if (mode !== 'queue') return null;
  if (enterBehavior === undefined) {
    if (typeof legacyStateText !== 'string') return null;
    let state;
    try { state = JSON.parse(legacyStateText); } catch { return null; }
    if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
    const atom = state['electron-persisted-atom-state'];
    if (atom !== undefined && (!atom || typeof atom !== 'object' || Array.isArray(atom))) return null;
    const legacy = atom?.['enter-behavior'];
    enterBehavior = legacy === undefined ? 'enter' : legacy;
  }
  if (!['enter', 'cmdAlways', 'cmdIfMultiline'].includes(enterBehavior)) return null;
  const shift = enterBehavior !== 'enter';
  const candidates = shift ? [[55,56,36], [59,56,36]] : [[55,36], [59,36]];
  const normalize = code => ({ 54:55, 60:56, 61:58, 62:59 }[code] ?? code);
  const equivalent = (left, right) => left.length === right.length && left.at(-1) === right.at(-1) &&
    left.slice(0, -1).map(normalize).sort().every((code, i) => code === right.slice(0, -1).map(normalize).sort()[i]);
  const used = [];
  for (const item of bindings) {
    if (!item || typeof item.key !== 'string' || !item.key.trim()) continue;
    try { used.push(parseHotkey(item.key.replace(/\b(?:CmdOrCtrl|CommandOrControl|Super)\b/gi, 'Cmd'))); }
    catch { return null; }
  }
  return candidates.find(candidate => !used.some(binding => equivalent(candidate, binding))) ?? null;
}

export async function configuredQueuedSteerShortcut() {
  const root = process.env.CODEX_HOME || join(homedir(), '.codex');
  try {
    const [bindings, config, legacy] = await Promise.all([
      readBindings(), readFile(join(root, 'config.toml'), 'utf8'),
      readFile(join(root, '.codex-global-state.json'), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '{}';
        throw error;
      }),
    ]);
    return queuedSteerShortcut(bindings, config, legacy);
  } catch { return null; }
}
const ERROR_TEXT = {
  'mattermost-window-unavailable': 'Откройте окно Mattermost.',
  'mattermost-channel-unavailable': 'Не удалось перейти к соседнему чату Mattermost.',
  'mattermost-channel-unchanged': 'Соседний чат Mattermost не открылся.',
  'mattermost-shortcut-unavailable': 'Не удалось передать сочетание Mattermost.',
  'mattermost-event-unavailable': 'Не удалось передать клавишу в Mattermost.',
  'mattermost-focus-unavailable': 'Не удалось определить фокус Mattermost.',
  'mattermost-focus-unchanged': 'Не удалось перейти к сообщениям Mattermost.',
  'mattermost-message-region-unavailable': 'Не удалось найти сообщения Mattermost.',
  'mattermost-message-focus-unavailable': 'Выберите сообщение в Mattermost.',
  'mattermost-reply-unavailable': 'Не удалось открыть тред выбранного сообщения.',
  'mattermost-thread-unconfirmed': 'Не удалось подтвердить открытие треда.',
  'mattermost-thread-unavailable': 'Не удалось определить открытый тред Mattermost.',
  'mattermost-thread-absent': 'Тред Mattermost не открыт.',
  'mattermost-area-unknown': 'Не удалось определить область Mattermost.',
  'mattermost-threads-unavailable': 'Не удалось открыть список тредов Mattermost.',
  'mattermost-threads-unconfirmed': 'Не удалось подтвердить открытие списка тредов.',
  'mattermost-threads-return-unavailable': 'Не удалось вернуться в прежний чат Mattermost.',
  'mattermost-threads-return-unconfirmed': 'Не удалось подтвердить возврат в чат Mattermost.',
  'mattermost-threads-scroll-unchanged': 'Достигнут край списка тредов.',
  'mattermost-focus-changed': 'Вернитесь в Mattermost и повторите действие.',
  'mattermost-modifier-held': 'Отпустите клавиши-модификаторы и повторите действие.',
  'telegram-window-unavailable': 'Откройте окно Telegram.',
  'telegram-focus-changed': 'Вернитесь в Telegram и повторите действие.',
  'telegram-modifier-held': 'Отпустите клавиши-модификаторы и повторите действие.',
  'telegram-scroll-unavailable': 'Не удалось найти область прокрутки Telegram.',
  'telegram-composer-unavailable': 'Не удалось определить поле ввода Telegram.',
  'telegram-send-button-unavailable': 'Не удалось определить кнопку отправки Telegram.',
  'accessibility-required': 'Нужно разрешение «Универсальный доступ».',
  'frontmost-app-changed': 'Активное приложение изменилось; закрытие отменено.',
  'switcher-closed': 'Переключатель приложений уже закрыт.',
  'command-already-held': 'Отпустите Command перед переключением приложений.',
  'media-control-not-found': 'Кнопка плеера не найдена на странице.',
  'media-control-ambiguous': 'На странице несколько плееров; выберите нужный.',
  'media-player-unproven': 'Не удалось однозначно определить видео- или аудиоплеер.',
  'media-search-timeout': 'Поиск плеера занял слишком много времени.',
  'chrome-control-not-adjustable': 'Выберите ползунок или раскрытый список на странице.',
  'chrome-focus-unavailable': 'Не удалось определить выбранный элемент страницы.',
  'chrome-page-focus-unavailable': 'Не удалось перевести фокус на страницу браузера.',
  'browser-changed-or-search-expired': 'Браузер изменился; действие отменено.',
  'browser-changed-or-accessibility-required': 'Проверьте активный браузер и «Универсальный доступ».',
  'browser-modifier-held': 'Отпустите клавиши-модификаторы и повторите действие.',
  'codex-scroll-target-unavailable': 'Не удалось найти область переписки в активном окне Codex.',
  'codex-standalone-menu-press-failed': 'Не удалось открыть задачу без проекта через меню Codex.',
  'music-window-unavailable': 'Откройте Яндекс Музыку и проверьте «Универсальный доступ».',
  'music-window-changed': 'Окно Яндекс Музыки изменилось; действие отменено.',
  'music-media-key-unavailable': 'Не удалось передать системную медиаклавишу.',
  'audio-output-unavailable': 'Не найдено устройство вывода звука.',
  'audio-output-changed': 'Устройство вывода звука изменилось; действие отменено.',
  'audio-volume-unavailable': 'Громкость этого устройства недоступна.',
  'audio-volume-failed': 'Не удалось изменить системную громкость.',
};

export async function executeSystemAction(effect, request) {
  let payload;
  switch (effect.type) {
    case 'codex.newStandaloneChat': {
      const pid = effect.context?.pid;
      if (effect.context?.app !== 'codex' || !Number.isInteger(pid) || pid <= 0) throw new Error('Сначала откройте Codex.');
      const result = await request({ op: 'newCodexStandaloneChat', pid });
      if (result?.ok) return result;
      if (result?.error !== 'codex-standalone-menu-unavailable') {
        const message = result?.error === 'frontmost-app-changed'
          ? 'Codex больше не является активным приложением.'
          : ERROR_TEXT[result?.error];
        throw new Error(message || 'Не удалось открыть задачу без проекта.');
      }
      const binding = (await readBindings()).findLast(item => item?.command === 'newProjectlessTask');
      const key = binding ? binding.key : 'Cmd+Option+O';
      if (typeof key !== 'string' || !key.trim()) throw new Error('Сочетание для новой задачи без проекта отключено в Codex.');
      const codes = parseHotkey(key);
      const characters = shortcutCharacter(codes);
      payload = { op: 'hotkeySequence', pid, codes, ...(characters ? { characters } : {}) };
      break;
    }
    case 'voice.start': {
      if (effect.context?.app !== 'codex' || !Number.isInteger(effect.context?.pid) || effect.context.pid <= 0) throw new Error('Сначала откройте Codex.');
      // Honour a user remapping; Ctrl+Shift+V is the documented default.
      // Run only against the app focused on the physical press.
      const codes = voiceShortcutCodes(await readBindings());
      const characters = shortcutCharacter(codes);
      payload = { op: 'hotkeySequence', pid: effect.context.pid, codes, ...(characters ? { characters } : {}) }; break;
    }
    case 'application.forceQuit':
      if (!Number.isInteger(effect.context?.pid) || effect.context.pid <= 0) throw new Error('Не удалось безопасно определить приложение.');
      payload = { op: 'forceQuit', pid: effect.context.pid }; break;
    case 'switcher.open': payload = { op: 'switcherOpen' }; break;
    case 'switcher.move': payload = { op: 'switcherMove', direction: effect.direction }; break;
    case 'switcher.select': payload = { op: 'switcherSelect' }; break;
    case 'switcher.cancel': payload = { op: 'switcherCancel' }; break;
    case 'mattermost.focusMessages':
    case 'mattermost.focusChatNavigation':
    case 'mattermost.validateThread':
    case 'mattermost.threads':
    case 'mattermost.threadsBack':
    case 'mattermost.areaState':
    case 'mattermost.activate':
    case 'mattermost.rotate': {
      const { app, pid, bundleId, mattermostProfile, systemSwitcherOnly, browserProfile, telegramProfile } = effect.context ?? {};
      if (app !== 'mattermost' || bundleId !== 'Mattermost.Desktop' || mattermostProfile !== true ||
          systemSwitcherOnly || browserProfile || telegramProfile || !Number.isInteger(pid) || pid <= 0) throw new Error('Сначала откройте Mattermost.');
      if (effect.type === 'mattermost.focusMessages' || effect.type === 'mattermost.focusChatNavigation') {
        if (effect.type === 'mattermost.focusMessages' && (effect.zone !== 'messages' || effect.previousZone !== 'chats')) throw new Error('Эта область Mattermost пока недоступна.');
        if (effect.type === 'mattermost.focusChatNavigation' && (effect.zone !== 'chats' || !['messages', 'thread', 'globalThreads', 'unknown'].includes(effect.previousZone))) throw new Error('Эта область Mattermost пока недоступна.');
        payload = { op: 'mattermostMessageFocus', pid };
      } else if (effect.type === 'mattermost.areaState') {
        payload = { op: 'mattermostAreaState', pid };
      } else if (effect.type === 'mattermost.threadsBack') {
        if (effect.zone !== 'chats' || effect.previousZone !== 'globalThreads') throw new Error('Эта область Mattermost пока недоступна.');
        payload = { op: 'mattermostThreadsBack', pid };
      } else if (effect.type === 'mattermost.threads') {
        payload = { op: 'mattermostThreadsOpen', pid };
      } else if (effect.type === 'mattermost.validateThread') {
        if (effect.zone !== 'thread' || effect.previousZone !== 'messages') throw new Error('Эта область Mattermost пока недоступна.');
        payload = { op: 'mattermostThreadValidate', pid };
      } else if (effect.type === 'mattermost.activate') {
        if (effect.zone !== 'messages') throw new Error('Эта область Mattermost пока недоступна.');
        payload = { op: 'mattermostOpenThread', pid };
      } else {
        if (!['chats', 'messages', 'thread', 'globalThreads'].includes(effect.zone) || !['left', 'right'].includes(effect.direction)) throw new Error('Эта область Mattermost пока недоступна.');
        payload = { op: { chats: 'mattermostChannelNavigate', messages: 'mattermostMessageNavigate', thread: 'mattermostThreadScroll', globalThreads: 'mattermostThreadsScroll' }[effect.zone], pid, direction: effect.direction === 'left' ? 'up' : 'down' };
        if (['thread', 'globalThreads'].includes(effect.zone)) {
          const steps = effect.steps ?? 1;
          if (!Number.isInteger(steps) || steps < 1 || steps > 3) throw new Error('Некорректный шаг прокрутки Mattermost.');
          payload.steps = steps;
        }
      }
      break;
    }
    case 'telegram.scroll':
    case 'telegram.submit':
    case 'telegram.clear': {
      const { app, pid, telegramProfile } = effect.context ?? {};
      if (app !== 'telegram' || telegramProfile !== true || !Number.isInteger(pid) || pid <= 0) throw new Error('Сначала откройте Telegram.');
      if (effect.type === 'telegram.submit') payload = { op: 'telegramSubmit', pid };
      else if (effect.type === 'telegram.clear') payload = { op: 'telegramClear', pid };
      else {
        if (!['chats', 'messages'].includes(effect.zone) || !['left', 'right'].includes(effect.direction)) throw new Error('Не удалось определить область Telegram.');
        payload = { op: 'telegramScroll', pid, zone: effect.zone, direction: effect.direction === 'left' ? 'up' : 'down' };
      }
      break;
    }
    case 'music.previous':
    case 'music.toggle':
    case 'music.next':
    case 'music.volume': {
      const { app, pid } = effect.context ?? {};
      if (app !== 'yandex-music' || !Number.isInteger(pid) || pid <= 0) throw new Error('Сначала откройте Яндекс Музыку.');
      if (effect.type === 'music.volume' && !['left', 'right'].includes(effect.direction)) throw new Error('Не удалось определить направление громкости.');
      payload = effect.type === 'music.volume'
        ? { op: 'yandexMusicAction', pid, action: 'volume', direction: effect.direction }
        : { op: 'yandexMediaKey', pid, action: effect.type.slice(6) };
      break;
    }
    case 'music.wave': throw new Error('Запуск «Моей волны» пока недоступен.');
    case 'key.confirm': payload = { op: 'hotkey', code: 36 }; break;
    case 'key.cancel': payload = { op: 'hotkey', code: 53 }; break;
    case 'browser.nextTab': payload = { op: 'hotkey', code: 48, flags: CONTROL }; break;
    case 'chrome.previousTab':
    case 'chrome.nextTab':
      if (!['chrome', 'safari'].includes(effect.context?.app) || !Number.isInteger(effect.context?.pid) || effect.context.pid <= 0) throw new Error('Сначала откройте браузер.');
      payload = effect.context.app === 'safari'
        ? { op: 'browserHotkeySequence', pid: effect.context.pid, codes: effect.type === 'chrome.previousTab' ? [59, 56, 48] : [59, 48] }
        : { op: 'browserHotkeySequence', pid: effect.context.pid, codes: [55, 58, effect.type === 'chrome.previousTab' ? 123 : 124] }; break;
    case 'chrome.back':
      if (!['chrome', 'safari'].includes(effect.context?.app) || !Number.isInteger(effect.context?.pid) || effect.context.pid <= 0) throw new Error('Сначала откройте браузер.');
      payload = { op: 'browserHotkeySequence', pid: effect.context.pid, codes: [55, effect.context.app === 'safari' ? 33 : 123] }; break;
    case 'chrome.focusPage':
      if (!['chrome', 'safari'].includes(effect.context?.app) || !Number.isInteger(effect.context?.pid) || effect.context.pid <= 0) throw new Error('Сначала откройте браузер.');
      payload = { op: 'chromeFocusPage', pid: effect.context.pid }; break;
    case 'chrome.pageMove':
      if (!['chrome', 'safari'].includes(effect.context?.app) || !Number.isInteger(effect.context?.pid) || effect.context.pid <= 0 || !['left', 'right'].includes(effect.direction)) throw new Error('Не удалось определить страницу браузера.');
      payload = { op: 'browserPageAction', pid: effect.context.pid, action: 'move', direction: effect.direction }; break;
    case 'chrome.pageActivate':
      if (!['chrome', 'safari'].includes(effect.context?.app) || !Number.isInteger(effect.context?.pid) || effect.context.pid <= 0) throw new Error('Не удалось определить страницу браузера.');
      payload = { op: 'browserPageAction', pid: effect.context.pid, action: 'activate' }; break;
    case 'browser.adjust':
      if (!['chrome', 'safari'].includes(effect.context?.app) || !Number.isInteger(effect.context?.pid) || !['left', 'right'].includes(effect.direction)) throw new Error('Не удалось определить выбранный элемент браузера.');
      payload = { op: 'chromeAdjust', pid: effect.context.pid, direction: effect.direction }; break;
    case 'navigation.move': {
      const reverse = effect.direction === 'left' ? SHIFT : 0;
      const safari = effect.context?.app === 'safari' ? OPTION : 0;
      payload = { op: 'hotkey', code: 48, flags: reverse | safari }; break;
    }
    case 'navigation.activate': payload = { op: 'hotkey', code: ['chrome', 'safari'].includes(effect.context?.app) ? 36 : 49 }; break;
    case 'scroll': {
      if (!Number.isInteger(effect.context?.pid)) throw new Error('Не удалось определить активное окно.');
      const lines = 3 * Math.min(33, effect.steps ?? 1);
      payload = { op: 'scroll', pid: effect.context.pid, app: effect.context.app, amount: effect.direction === 'left' ? lines : -lines };
      break;
    }
    case 'media.play':
    case 'media.pause':
      if (!Number.isInteger(effect.context?.pid) || !['chrome', 'safari'].includes(effect.context?.app)) throw new Error('Не удалось определить браузер.');
      payload = { op: 'media', pid: effect.context.pid, action: effect.type === 'media.play' ? 'play' : 'pause' }; break;
    case 'media.toggle':
      if (!Number.isInteger(effect.context?.pid) || !['chrome', 'safari'].includes(effect.context?.app)) throw new Error('Сначала откройте браузер.');
      payload = { op: 'chromeMediaToggle', pid: effect.context.pid }; break;
    default: throw new Error(`Действие ещё не подключено: ${effect.type}`);
  }
  if (payload.op === 'hotkey') {
    if (!Number.isInteger(effect.context?.pid) || effect.context.pid <= 0) throw new Error('Не удалось определить активное приложение.');
    payload.pid = effect.context.pid;
  }
  const result = await request(payload);
  if (!result?.ok) {
    const error = new Error(ERROR_TEXT[result?.error] || result?.error || `Не удалось выполнить ${effect.type}`);
    if (typeof result?.error === 'string') error.code = result.error;
    throw error;
  }
  return result;
}
