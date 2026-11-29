import test from 'node:test';
import assert from 'node:assert/strict';
import { composerShortcut, executeSystemAction, queuedSteerShortcut, voiceShortcutCodes } from './plugin/system_actions.js';

test('Mattermost channel navigation requires the matching app, bundle, profile, process and direction', async () => {
  const calls = [];
  const request = async payload => { calls.push(payload); return { ok: true }; };
  const context = { app: 'mattermost', bundleId: 'Mattermost.Desktop', pid: 42, mattermostProfile: true };
  await executeSystemAction({ type: 'mattermost.rotate', context, zone: 'chats', direction: 'left' }, request);
  await executeSystemAction({ type: 'mattermost.rotate', context, zone: 'chats', direction: 'right' }, request);
  await executeSystemAction({ type: 'mattermost.focusMessages', context, previousZone: 'chats', zone: 'messages' }, request);
  await executeSystemAction({ type: 'mattermost.rotate', context, zone: 'messages', direction: 'left' }, request);
  await executeSystemAction({ type: 'mattermost.activate', context, zone: 'messages' }, request);
  await executeSystemAction({ type: 'mattermost.focusChatNavigation', context, previousZone: 'messages', zone: 'chats' }, request);
  await executeSystemAction({ type: 'mattermost.focusChatNavigation', context, previousZone: 'thread', zone: 'chats' }, request);
  await executeSystemAction({ type: 'mattermost.validateThread', context, previousZone: 'messages', zone: 'thread' }, request);
  await executeSystemAction({ type: 'mattermost.rotate', context, zone: 'thread', direction: 'left' }, request);
  assert.deepEqual(calls, [
    { op: 'mattermostChannelNavigate', pid: 42, direction: 'up' },
    { op: 'mattermostChannelNavigate', pid: 42, direction: 'down' },
    { op: 'mattermostMessageFocus', pid: 42 },
    { op: 'mattermostMessageNavigate', pid: 42, direction: 'up' },
    { op: 'mattermostOpenThread', pid: 42 },
    { op: 'mattermostMessageFocus', pid: 42 },
    { op: 'mattermostMessageFocus', pid: 42 },
    { op: 'mattermostThreadValidate', pid: 42 },
    { op: 'mattermostThreadScroll', pid: 42, direction: 'up', steps: 1 },
  ]);
  for (const invalid of [
    { ...context, app: 'telegram' }, { ...context, bundleId: 'other' },
    { ...context, mattermostProfile: false }, { ...context, pid: 0 },
    { ...context, systemSwitcherOnly: true }, { ...context, browserProfile: true }, { ...context, telegramProfile: true },
  ]) await assert.rejects(executeSystemAction({ type: 'mattermost.rotate', context: invalid, zone: 'chats', direction: 'left' }, request));
  await assert.rejects(executeSystemAction({ type: 'mattermost.rotate', context, zone: 'chats', direction: 'up' }, request));
  await assert.rejects(executeSystemAction({ type: 'mattermost.activate', context, zone: 'chats' }, request));
  await assert.rejects(executeSystemAction({ type: 'mattermost.focusMessages', context, zone: 'messages', previousZone: 'thread' }, request));
  await assert.rejects(executeSystemAction({ type: 'mattermost.focusChatNavigation', context, zone: 'chats', previousZone: 'chats' }, request));
  await assert.rejects(executeSystemAction({ type: 'mattermost.validateThread', context, previousZone: 'chats', zone: 'thread' }, request));
  assert.equal(calls.length, 9);
});

test('Telegram actions require the matching profile, process and valid direction', async () => {
  const calls = [];
  const request = async value => { calls.push(value); return { ok: true }; };
  const context = { app: 'telegram', pid: 42, telegramProfile: true };
  await executeSystemAction({ type: 'telegram.scroll', context, zone: 'messages', direction: 'right' }, request);
  await executeSystemAction({ type: 'telegram.submit', context }, request);
  await executeSystemAction({ type: 'telegram.clear', context }, request);
  assert.deepEqual(calls, [{ op: 'telegramScroll', pid: 42, zone: 'messages', direction: 'down' }, { op: 'telegramSubmit', pid: 42 }, { op: 'telegramClear', pid: 42 }]);
  for (const bad of [{ app: 'chrome', pid: 42, telegramProfile: true }, { app: 'telegram', pid: 42 }, { app: 'telegram', pid: -1, telegramProfile: true }]) {
    await assert.rejects(executeSystemAction({ type: 'telegram.submit', context: bad }, request));
    await assert.rejects(executeSystemAction({ type: 'telegram.clear', context: bad }, request));
  }
  await assert.rejects(executeSystemAction({ type: 'telegram.scroll', context, zone: 'other', direction: 'right' }, request));
  assert.equal(calls.length, 3);
});

test('Telegram сообщает об удерживаемых модификаторах отдельно от потери фокуса', async () => {
  const context = { app: 'telegram', pid: 42, telegramProfile: true };
  const effect = { type: 'telegram.scroll', context, zone: 'chats', direction: 'left' };
  await assert.rejects(executeSystemAction(effect, async () => ({ ok: false, error: 'telegram-modifier-held' })), /Отпустите клавиши-модификаторы/);
  await assert.rejects(executeSystemAction(effect, async () => ({ ok: false, error: 'telegram-focus-changed' })), /Вернитесь в Telegram/);
});

test('очередь выбирает альтернативный Enter только при известных настройках и без конфликтов', () => {
  const bindings = [{ command: 'composer.submit', key: 'Cmd+Ctrl+Shift+S' }];
  const queue = '[desktop]\nfollowUpQueueMode = "queue"\n';
  assert.deepEqual(queuedSteerShortcut(bindings, queue, '{}'), [55, 36]);
  assert.deepEqual(queuedSteerShortcut(bindings, `${queue}composerEnterBehavior = "cmdAlways"`, '{}'), [55, 56, 36]);
  assert.deepEqual(queuedSteerShortcut(bindings, queue, '{"electron-persisted-atom-state":{"enter-behavior":"cmdIfMultiline"}}'), [55, 56, 36]);
  assert.deepEqual(queuedSteerShortcut([...bindings, { command: 'other', key: 'RightCmd+Enter' }], queue, '{}'), [59, 36]);
  assert.equal(queuedSteerShortcut([...bindings, { command: 'a', key: 'Cmd+Enter' }, { command: 'b', key: 'Ctrl+Enter' }], queue, '{}'), null);
  assert.equal(queuedSteerShortcut(bindings, '[desktop]\nfollowUpQueueMode = "steer"', '{}'), null);
  assert.equal(queuedSteerShortcut(bindings, '[desktop]\nfollowUpQueueMode = "queue"\ncomposerEnterBehavior = "unknown"', '{}'), null);
  assert.equal(queuedSteerShortcut(bindings, queue, '{broken'), null);
  assert.equal(queuedSteerShortcut(bindings, queue, '{"electron-persisted-atom-state":[]}'), null);
  assert.equal(queuedSteerShortcut(bindings, '[desktop]\nfollowUpQueueMode = "queue"\ncomposerEnterBehavior = "enter"\ncomposerEnterBehavior = "cmdAlways"', '{}'), null);
  assert.equal(queuedSteerShortcut(bindings, 'desktop.followUpQueueMode = "queue"', '{}'), null);
  assert.equal(queuedSteerShortcut(bindings, '[desktop]\nfollowUpQueueMode = "queue"\nx = """multi\nline"""', '{}'), null);
});

test('сочетания отправки и очистки должны быть явно назначены и не конфликтовать', () => {
  const bindings = [{ command: 'composer.submit', key: 'Cmd+Ctrl+Shift+S' }, { command: 'composer.clear', key: 'Cmd+Ctrl+Shift+K' }];
  assert.deepEqual(composerShortcut(bindings, 'composer.submit'), { codes: [55, 59, 56, 1], characters: 'S' });
  assert.deepEqual(composerShortcut(bindings, 'composer.clear'), { codes: [55, 59, 56, 40], characters: 'K' });
  assert.throws(() => composerShortcut([], 'composer.clear'), /Назначьте/);
  assert.throws(() => composerShortcut([{ command: 'composer.submit', key: null }], 'composer.submit'), /Назначьте/);
  assert.throws(() => composerShortcut([{ command: 'composer.submit', key: 'Enter' }], 'composer.submit'), /модификатором/);
  assert.throws(() => composerShortcut([{ command: 'composer.clear', key: 'F27' }], 'composer.clear'), /Неподдерживаемая/);
  assert.throws(() => composerShortcut([...bindings, { command: 'other', key: 'Shift+Ctrl+Cmd+S' }], 'composer.submit'), /конфликтует/);
  assert.throws(() => composerShortcut([...bindings, { command: 'other', key: 'Shift+Ctrl+CmdOrCtrl+S' }], 'composer.submit'), /конфликтует/);
  assert.throws(() => composerShortcut([...bindings, { command: 'composer.submit', key: 'Cmd+Ctrl+Shift+J' }], 'composer.submit'), /одно сочетание/);
});

test('сочетание корректировки учитывает назначение и использует латинский символ', () => {
  const entries = [{ command: 'composer.steer', key: 'Ctrl+Command+Shift+J' }];
  assert.deepEqual(composerShortcut(entries, 'composer.steer'), { codes: [59, 55, 56, 38], characters: 'J' });
  assert.throws(() => composerShortcut([], 'composer.steer'), /Назначьте/);
  assert.throws(() => composerShortcut([...entries, { command: 'another', key: 'Shift+Cmd+Ctrl+J' }], 'composer.steer'), /конфликтует/);
});

test('force quit requires and passes the captured target', async () => {
  let payload;
  await executeSystemAction({ type: 'application.forceQuit', context: { pid: 42 } }, async value => { payload = value; return { ok: true }; });
  assert.deepEqual(payload, { op: 'forceQuit', pid: 42 });
  await assert.rejects(executeSystemAction({ type: 'application.forceQuit' }, async () => ({ ok: true })));
});

test('voice start sends the documented shortcut only to the focused Codex process', async () => {
  let payload;
  await executeSystemAction({ type: 'voice.start', context: { app: 'codex', pid: 42 } }, async value => { payload = value; return { ok: true }; });
  assert.deepEqual(payload, { op: 'hotkeySequence', pid: 42, codes: [59, 56, 9], characters: 'V' });
  await assert.rejects(executeSystemAction({ type: 'voice.start', context: { app: 'chrome', pid: 42 } }, async () => ({ ok: true })), /Codex/);
});

test('voice start honours a remapped shortcut and reports disabled or unsupported keys', () => {
  assert.deepEqual(voiceShortcutCodes([]), [59, 56, 9]);
  assert.deepEqual(voiceShortcutCodes([{ command: 'composer.startVoiceMode', key: 'Cmd+Shift+V' }]), [55, 56, 9]);
  assert.throws(() => voiceShortcutCodes([{ command: 'composer.startVoiceMode', key: '' }]), /отключено/);
  assert.throws(() => voiceShortcutCodes([{ command: 'composer.startVoiceMode', key: 'F27' }]), /Неподдерживаемая/);
  assert.throws(() => voiceShortcutCodes({}), /прочитать/);
});

test('Safari navigation uses option-tab and moves backwards with shift', async () => {
  let payload;
  await executeSystemAction({ type: 'navigation.move', direction: 'left', context: { app: 'safari', pid: 42 } }, async value => { payload = value; return { ok: true }; });
  assert.deepEqual(payload, { op: 'hotkey', code: 48, flags: 0xA0000, pid: 42 });
});

test('Chrome profile uses directional tab and history shortcuts without changing existing profiles', async () => {
  const requests = [];
  const send = value => { requests.push(value); return { ok: true }; };
  const context = { app: 'chrome', pid: 42 };
  for (const type of ['chrome.previousTab', 'chrome.nextTab', 'chrome.back', 'browser.nextTab']) {
    await executeSystemAction({ type, context }, send);
  }
  assert.deepEqual(requests, [
    { op: 'browserHotkeySequence', pid: 42, codes: [55, 58, 123] },
    { op: 'browserHotkeySequence', pid: 42, codes: [55, 58, 124] },
    { op: 'browserHotkeySequence', pid: 42, codes: [55, 123] },
    { op: 'hotkey', code: 48, flags: 0x40000, pid: 42 },
  ]);
  await assert.rejects(executeSystemAction({ type: 'chrome.back', context: { app: 'codex', pid: 42 } }, send), /браузер/);
  await assert.rejects(executeSystemAction({ type: 'chrome.nextTab', context }, () => ({ ok: false, error: 'browser-modifier-held' })), /Отпустите клавиши-модификаторы/);
});

test('Safari profile uses its native shortcuts and shares safe browser operations', async () => {
  const requests = [];
  const send = value => { requests.push(value); return { ok: true }; };
  const context = { app: 'safari', pid: 43 };
  for (const type of ['chrome.previousTab', 'chrome.nextTab', 'chrome.back', 'chrome.focusPage', 'media.toggle']) {
    await executeSystemAction({ type, context }, send);
  }
  await executeSystemAction({ type: 'browser.adjust', context, direction: 'right' }, send);
  assert.deepEqual(requests, [
    { op: 'browserHotkeySequence', pid: 43, codes: [59, 56, 48] },
    { op: 'browserHotkeySequence', pid: 43, codes: [59, 48] },
    { op: 'browserHotkeySequence', pid: 43, codes: [55, 33] },
    { op: 'chromeFocusPage', pid: 43 },
    { op: 'chromeMediaToggle', pid: 43 },
    { op: 'chromeAdjust', pid: 43, direction: 'right' },
  ]);
});

test('media and adjustment are restricted to the captured browser process', async () => {
  const requests = [];
  const send = value => { requests.push(value); return { ok: true }; };
  const context = { app: 'chrome', pid: 42 };
  await executeSystemAction({ type: 'chrome.focusPage', context }, send);
  await executeSystemAction({ type: 'media.toggle', context }, send);
  await executeSystemAction({ type: 'browser.adjust', context, direction: 'left' }, send);
  assert.deepEqual(requests, [
    { op: 'chromeFocusPage', pid: 42 },
    { op: 'chromeMediaToggle', pid: 42 },
    { op: 'chromeAdjust', pid: 42, direction: 'left' },
  ]);
  await assert.rejects(executeSystemAction({ type: 'media.toggle', context: { app: 'codex', pid: 42 } }, send), /браузер/);
  await assert.rejects(executeSystemAction({ type: 'browser.adjust', context, direction: 'up' }, send));
  await assert.rejects(executeSystemAction({ type: 'browser.adjust', context, direction: 'right' }, () => ({ ok: false, error: 'chrome-control-not-adjustable' })), /ползунок/);
});

test('page navigation and activation always go through the native focus guard', async () => {
  const requests = [];
  const send = value => { requests.push(value); return { ok: true }; };
  for (const app of ['chrome', 'safari']) {
    const context = { app, pid: 42 };
    await executeSystemAction({ type: 'chrome.pageMove', context, direction: 'left' }, send);
    await executeSystemAction({ type: 'chrome.pageActivate', context }, send);
  }
  assert.deepEqual(requests, [
    { op: 'browserPageAction', pid: 42, action: 'move', direction: 'left' },
    { op: 'browserPageAction', pid: 42, action: 'activate' },
    { op: 'browserPageAction', pid: 42, action: 'move', direction: 'left' },
    { op: 'browserPageAction', pid: 42, action: 'activate' },
  ]);
  await assert.rejects(executeSystemAction({ type: 'chrome.pageMove', context: { app: 'chrome', pid: 42 }, direction: 'up' }, send));
  await assert.rejects(executeSystemAction({ type: 'chrome.pageActivate', context: { app: 'other', pid: 42 } }, send));
  await assert.rejects(executeSystemAction({ type: 'chrome.pageActivate', context: { app: 'chrome', pid: 42 } }, () => ({ ok: false, error: 'chrome-page-focus-unavailable' })), /фокус/);
});

test('unknown actions and rejected requests are visible failures', async () => {
  await assert.rejects(executeSystemAction({ type: 'codex.dotRecord' }, async () => ({ ok: true })), /не подключено/);
  await assert.rejects(executeSystemAction({ type: 'switcher.open' }, async () => ({ ok: false, error: 'accessibility-required' })), /Универсальный доступ/);
});

test('управление Яндекс Музыкой направляется только выбранному приложению', async () => {
  const requests = [];
  const send = value => { requests.push(value); return { ok: true }; };
  const context = { app: 'yandex-music', pid: 42 };
  for (const type of ['music.previous', 'music.toggle', 'music.next']) await executeSystemAction({ type, context }, send);
  await executeSystemAction({ type: 'music.volume', direction: 'right', context }, send);
  assert.deepEqual(requests, [
    { op: 'yandexMediaKey', pid: 42, action: 'previous' },
    { op: 'yandexMediaKey', pid: 42, action: 'toggle' },
    { op: 'yandexMediaKey', pid: 42, action: 'next' },
    { op: 'yandexMusicAction', pid: 42, action: 'volume', direction: 'right' },
  ]);
  await assert.rejects(executeSystemAction({ type: 'music.next', context: { app: 'chrome', pid: 42 } }, send), /Яндекс Музыку/);
  await assert.rejects(executeSystemAction({ type: 'music.volume', context, direction: 'up' }, send), /громкости/);
  await assert.rejects(executeSystemAction({ type: 'music.wave', context }, send), /недоступен/);
});

test('Mattermost thread wheel steps are bounded and forwarded only to scroll operations', async () => {
  const calls = [], context = { app: 'mattermost', bundleId: 'Mattermost.Desktop', pid: 42, mattermostProfile: true };
  const request = async payload => { calls.push(payload); return { ok: true }; };
  for (const zone of ['thread', 'globalThreads']) {
    await executeSystemAction({ type: 'mattermost.rotate', context, zone, direction: 'left', steps: 3 }, request);
    for (const steps of [0, 4, -1, 1.5, '2']) {
      await assert.rejects(executeSystemAction({ type: 'mattermost.rotate', context, zone, direction: 'left', steps }, request));
    }
  }
  assert.deepEqual(calls, [
    { op: 'mattermostThreadScroll', pid: 42, direction: 'up', steps: 3 },
    { op: 'mattermostThreadsScroll', pid: 42, direction: 'up', steps: 3 },
  ]);
});
