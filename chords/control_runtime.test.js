import test from 'node:test';
import assert from 'node:assert/strict';
import { ControlRuntime } from './plugin/control_runtime.js';
import { createChatPicker } from './plugin/chat_picker.js';

const submitBinding = { codes: [55, 59, 56, 1], characters: 'S' };
const clearBinding = { codes: [55, 59, 56, 40], characters: 'K' };
const createRuntime = options => new ControlRuntime({ composerShortcut: async command => command === 'composer.submit' ? submitBinding : clearBinding, queuedSteerShortcut: async () => [55, 36], ...options });
const isSubmit = item => ['hotkeySequence', 'codexSubmitOrSteer'].includes(item.op) && item.characters === 'S';
const action = item => isSubmit(item) ? 'codexSubmit' : item.op;
const codexWindowToken = '00000000-0000-4000-8000-000000000000';

test('Codex 1+2 sends the configured steer shortcut once without single-button actions', async () => {
  let now = 1000;
  const calls = [];
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.openai.codex' }; }, close() {} };
  const system = { async request(payload) { calls.push(payload); return { ok: true }; }, close() {} };
  const runtime = createRuntime({ focus, system, now: () => now, notify() {},
    composerShortcut: async command => {
      assert.equal(command, 'composer.steer');
      return { codes: [59, 55, 56, 38], characters: 'J' };
    } });
  try {
    await runtime.event('down', { button: '1' }); now += 50;
    await runtime.event('down', { button: '2' }); await runtime.effects;
    await runtime.event('up', '1'); await runtime.event('up', '2'); await runtime.effects;
    assert.deepEqual(calls, [{ op: 'codexSteer', pid: 42, codes: [59, 55, 56, 38], characters: 'J' }]);
  } finally { await runtime.close(); }
});

test('Mattermost toggles only chat and message navigation without invoking thread, voice or send actions', async () => {
  const calls = [], indicators = [];
  const focus = { async request() { return { ok: true, pid: 72, bundleId: 'Mattermost.Desktop' }; }, close() {} };
  const system = { async request(payload) { calls.push(payload); return { ok: true }; }, close() {} };
  const runtime = createRuntime({ focus, system, indicator: { set() {}, close() {}, notice: message => indicators.push(message) } });
  const press = async button => { await runtime.event('down', { button }); await runtime.event('up', button); await runtime.effects; };
  const pair = async () => { await runtime.event('down', { button: '1' }); await runtime.event('down', { button: '2' }); await runtime.event('up', '1'); await runtime.event('up', '2'); await runtime.effects; };
  try {
    for (const button of ['1', '2', '3']) await press(button);
    await runtime.event('dialDown'); await runtime.event('dialUp'); await runtime.effects;
    assert.deepEqual(calls, []);
    await runtime.event('rotate', 'left'); await runtime.effects;
    await pair(); assert.equal(runtime.mattermostConfirmedZone, 'messages');
    await runtime.event('rotate', 'right'); await runtime.effects;
    await pair(); assert.equal(runtime.mattermostConfirmedZone, 'chats');
    await runtime.event('rotate', 'right'); await runtime.effects;
    assert.deepEqual(calls, [
      { op: 'mattermostChannelNavigate', pid: 72, direction: 'up' },
      { op: 'mattermostMessageFocus', pid: 72 },
      { op: 'mattermostMessageNavigate', pid: 72, direction: 'down' },
      { op: 'mattermostChannelNavigate', pid: 72, direction: 'down' },
    ]);
    assert.deepEqual(indicators, ['Сообщения', 'Чаты']);
  } finally { await runtime.close(); }
});

test('Mattermost rejects unexpected thread, send, voice and clear effects at runtime', async () => {
  const calls = [], context = { app: 'mattermost', bundleId: 'Mattermost.Desktop', pid: 72, mattermostProfile: true };
  const runtime = createRuntime({ system: { async request(payload) { calls.push(payload); return { ok: true }; }, close() {} } });
  runtime.currentContext = context;
  try {
    for (const type of ['mattermost.threads', 'mattermost.activate', 'mattermost.dictation', 'mattermost.submit', 'mattermost.cancelOrClear']) runtime.enqueueEffect({ type, zone: 'messages', context });
    runtime.enqueueEffect({ type: 'mattermost.rotate', zone: 'thread', direction: 'right', context });
    runtime.enqueueEffect({ type: 'mattermost.zone', zone: 'globalThreads', previousZone: 'messages', context });
    runtime.enqueueEffect({ type: 'mattermost.zone', zone: 'chats', previousZone: 'globalThreads', context });
    runtime.enqueueEffect({ type: 'mattermost.zone', zone: 'chats', previousZone: 'thread', context });
    await runtime.effects;
    assert.deepEqual(calls, []);
  } finally { await runtime.close(); }
});

test('Mattermost message focus failure rolls back to chats without navigating or opening a thread', async () => {
  const calls = [], notices = [];
  const focus = { async request() { return { ok: true, pid: 72, bundleId: 'Mattermost.Desktop' }; }, close() {} };
  const system = { async request(payload) {
    calls.push(payload);
    return payload.op === 'mattermostMessageFocus' ? { ok: false, error: 'mattermost-message-region-unavailable' } : { ok: true };
  }, close() {} };
  const runtime = createRuntime({ focus, system, notify: message => notices.push(message) });
  try {
    await runtime.event('down', { button: '1' }); await runtime.event('down', { button: '2' });
    await runtime.event('up', '1'); await runtime.event('up', '2'); await runtime.effects;
    assert.equal(runtime.controller.mattermostZone, 'chats');
    assert.equal(runtime.mattermostConfirmedZone, 'chats');
    assert.match(notices.at(-1), /Не удалось найти сообщения Mattermost/);
    await runtime.event('rotate', 'left'); await runtime.effects;
    assert.deepEqual(calls, [
      { op: 'mattermostMessageFocus', pid: 72 },
      { op: 'mattermostChannelNavigate', pid: 72, direction: 'up' },
    ]);
  } finally { await runtime.close(); }
});

test('Mattermost late message-focus result cannot revive an outdated area', async () => {
  const calls = [], notices = [];
  let resolveFocus;
  const focusStarted = new Promise(resolve => { resolveFocus = resolve; });
  let finishFocus;
  const focus = { async request() { return { ok: true, pid: 72, bundleId: 'Mattermost.Desktop' }; }, close() {} };
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'mattermostMessageFocus') {
      resolveFocus(); return new Promise(resolve => { finishFocus = resolve; });
    }
    return { ok: true };
  }, close() {} };
  const runtime = createRuntime({ focus, system, notify: message => notices.push(message) });
  const pair = async () => {
    await runtime.event('down', { button: '1' }); await runtime.event('down', { button: '2' });
    await runtime.event('up', '1'); await runtime.event('up', '2');
  };
  try {
    await pair(); await focusStarted;
    await pair(); finishFocus({ ok: true }); await runtime.effects;
    assert.equal(runtime.controller.mattermostZone, 'chats');
    assert.equal(runtime.mattermostConfirmedZone, 'chats');
    assert.deepEqual(calls, [{ op: 'mattermostMessageFocus', pid: 72 }]);
    assert.equal(notices.length, 0);
  } finally { await runtime.close(); }
});

test('Mattermost rejects stale profile, unrelated app, and buffered actions after reset', async () => {
  const calls = [], notices = [];
  let front = { ok: true, pid: 72, bundleId: 'Mattermost.Desktop' };
  const focus = { async request() { return front; }, close() {} };
  const system = { async request(payload) { calls.push(payload); return { ok: true }; }, close() {} };
  const runtime = createRuntime({ focus, system, notify: message => notices.push(message) });
  try {
    front = { ok: true, pid: 73, bundleId: 'com.apple.finder' };
    await runtime.event('rotate', { direction: 'right', mattermostProfile: true }); await runtime.effects;
    assert.deepEqual(calls, []);
    assert.match(notices.at(-1), /Откройте Mattermost/);
    const mm = { app: 'mattermost', bundleId: 'Mattermost.Desktop', pid: 72, mattermostProfile: true };
    runtime.currentContext = { app: 'other', bundleId: 'com.apple.finder', pid: 73 };
    runtime.enqueueEffect({ type: 'mattermost.rotate', context: mm, zone: 'chats', direction: 'right' });
    await runtime.effects;
    assert.deepEqual(calls, []);
    let release;
    runtime.currentContext = mm;
    runtime.effects = new Promise(resolve => { release = resolve; });
    runtime.enqueueEffect({ type: 'mattermost.rotate', context: mm, zone: 'chats', direction: 'right' });
    const reset = runtime.event('reset'); release();
    await reset; await runtime.effects;
    assert.deepEqual(calls, []);
  } finally { await runtime.close(); }
});

test('Mattermost rapid unavailable area switches cannot strand the controller in an unverified area', async () => {
  const calls = [], notices = [];
  const system = { async request(payload) { calls.push(payload); return { ok: true }; }, close() {} };
  const runtime = createRuntime({ system, notify: message => notices.push(message) });
  const context = { app: 'mattermost', bundleId: 'Mattermost.Desktop', pid: 72, mattermostProfile: true };
  runtime.currentContext = context;
  try {
    const pair = () => { runtime.controller.down('1', context); runtime.controller.down('2', context); runtime.controller.up('1'); runtime.controller.up('2'); };
    pair(); pair(); runtime.controller.rotate('right', context);
    await runtime.effects;
    assert.equal(runtime.controller.mattermostZone, 'chats');
    assert.deepEqual(calls, [{ op: 'mattermostChannelNavigate', pid: 72, direction: 'down' }]);
    assert.equal(notices.length, 0);
  } finally { await runtime.close(); }
});

test('Telegram diagnostics record only allowlisted failure stages and never private response data', async () => {
  const diagnostics = [], notices = [];
  let result = {};
  const system = { async request() { return result; }, close() {} };
  const runtime = createRuntime({ system, notify: message => notices.push(message), diagnostic: (event, details) => diagnostics.push([event, details]) });
  const context = { app: 'telegram', pid: 72, telegramProfile: true };
  runtime.currentContext = context;
  try {
    result = { ok: false, error: 'telegram-scroll-unavailable', reason: 'wheel-geometry', snapshotReason: 'snapshot-role', title: 'private-message', digest: 'private-message' };
    runtime.enqueueEffect({ type: 'telegram.scroll', context, zone: 'messages', direction: 'left' });
    await runtime.effects;
    assert.deepEqual(diagnostics.filter(([event]) => event === 'telegram-detail').map(([, details]) => details.kind), ['wheel-geometry', 'snapshot-role']);
    assert.deepEqual(notices, ['Не удалось найти область прокрутки Telegram.']);

    result = { ok: false, error: 'telegram-composer-unavailable', reason: 'composer-focus-set', snapshotReason: 'private-message' };
    runtime.enqueueEffect({ type: 'telegram.dictation', context });
    await runtime.effects;
    assert.equal(notices.at(-1), 'Не удалось найти поле ввода Telegram.');
    assert.deepEqual(diagnostics.filter(([event]) => event === 'telegram-detail').map(([, details]) => details.kind), ['wheel-geometry', 'snapshot-role', 'composer-focus-set']);
    result = { ok: false, reason: 'private-message', snapshotReason: 'private-message' };
    await runtime.telegramRequest({ op: 'telegramScroll', pid: 72 });
    result = { ok: false, reason: 'scroll-no-change', title: 'private-message' };
    await runtime.telegramRequest({ op: 'telegramScroll', pid: 72 });
    assert.equal(diagnostics.filter(([event]) => event === 'telegram-detail').at(-1)[1].kind, 'scroll-no-change');
    result = { ok: true, reason: 'wheel-hit' };
    await runtime.telegramRequest({ op: 'telegramScroll', pid: 72 });
    result = { ok: true, via: 'telegram-scrollbar', title: 'private-message' };
    await runtime.telegramRequest({ op: 'telegramScroll', pid: 72 });
    result = { ok: true, via: 'telegram-scrollbar-edge' };
    await runtime.telegramRequest({ op: 'telegramScroll', pid: 72 });
    result = { ok: true, via: 'private-message' };
    await runtime.telegramRequest({ op: 'telegramScroll', pid: 72 });
    assert.deepEqual(diagnostics.filter(([event]) => event === 'telegram-scroll').map(([, details]) => details.kind), ['telegram-scrollbar', 'telegram-scrollbar-edge']);
    result = { ok: false, reason: 'wheel-hit' };
    await runtime.telegramRequest({ op: 'unrelatedOperation', pid: 72 });
    assert.equal(diagnostics.filter(([event]) => event === 'telegram-detail').length, 4);
    assert.doesNotMatch(JSON.stringify(diagnostics), /private-message/);
  } finally { await runtime.close(); }
});

test('Telegram profile isolates its areas, refuses rotation and submit while recording, and finishes without sending', async () => {
  const calls = [], notices = []; let digest = 'a'.repeat(64);
  const focus = { async request() { return { ok: true, pid: 72, bundleId: 'ru.keepcoder.Telegram' }; }, close() {} };
  const system = { async request(payload) { calls.push(payload); return { ok: true, ...(['telegramFocusComposer', 'telegramDraftState'].includes(payload.op) ? { digest } : {}) }; }, close() {} };
  const runtime = createRuntime({ focus, system, notify: text => notices.push(text), dictationShortcut: async () => ({ codes: [61], startPresses: 2 }) });
  const key = button => ({ button, telegramProfile: true });
  const press = async button => { await runtime.event('down', key(button)); await runtime.event('up', button); await runtime.effects; };
  const turn = async direction => { await runtime.event('rotate', { direction, telegramProfile: true }); await runtime.effects; };
  const dial = async () => { await runtime.event('dialDown', { telegramProfile: true }); await runtime.event('dialUp'); await runtime.effects; };
  const pair = async (a, b) => { await Promise.all([runtime.event('down', key(a)), runtime.event('down', key(b)), runtime.event('up', a), runtime.event('up', b)]); await runtime.effects; };
  try {
    await turn('left'); await pair('1', '2'); await turn('right');
    assert.deepEqual(calls, [{ op: 'telegramScroll', pid: 72, zone: 'chats', direction: 'up' }, { op: 'telegramScroll', pid: 72, zone: 'messages', direction: 'down' }]);
    await press('1');
    assert.deepEqual(calls.slice(-2), [{ op: 'telegramFocusComposer', pid: 72 }, { op: 'hotkeySequence', pid: 72, codes: [61], presses: 2 }]);
    await turn('left'); await dial();
    assert.equal(calls.some(item => item.op === 'telegramSubmit'), false);
    assert.equal(notices.filter(text => text.includes('диктовку')).length, 2);
    await pair('2', '3'); await turn('right');
    assert.equal(calls.some(item => item.op === 'switcherOpen'), false);
    assert.equal(calls.some(item => item.op === 'switcherMove'), false);
    // A manual change while recording is part of the pre-stop draft, not
    // evidence that the asynchronous transcription has finished.
    digest = 'b'.repeat(64); await press('2');
    assert.deepEqual(calls.slice(-2), [{ op: 'telegramDraftState', pid: 72 }, { op: 'hotkeySequence', pid: 72, codes: [61], presses: 1 }]);
    assert.equal(calls.some(item => item.op === 'telegramSubmit'), false);
    await dial();
    assert.equal(calls.some(item => item.op === 'telegramSubmit'), false);
    await pair('2', '3');
    assert.equal(calls.some(item => item.op === 'switcherOpen'), false);
    digest = 'c'.repeat(64); await dial();
    assert.deepEqual(calls.slice(-2), [{ op: 'telegramDraftState', pid: 72 }, { op: 'telegramSubmit', pid: 72 }]);
  } finally { await runtime.close(); }
});

test('Telegram actions are ignored in the wrong foreground app and failed verify keeps recording state', async () => {
  let bundleId = 'com.google.Chrome'; const calls = [], notices = [];
  const focus = { async request() { return { ok: true, pid: 72, bundleId }; }, close() {} };
  const system = { async request(payload) { calls.push(payload); return payload.op === 'telegramDraftState' ? { ok: false, error: 'нет поля' } : { ok: true, digest: 'a'.repeat(64) }; }, close() {} };
  const runtime = createRuntime({ focus, system, notify: text => notices.push(text), dictationShortcut: async () => ({ codes: [61], startPresses: 2 }) });
  const press = async button => { await runtime.event('down', { button, telegramProfile: true }); await runtime.event('up', button); await runtime.effects; };
  try {
    await press('1'); await runtime.event('rotate', { direction: 'right', telegramProfile: true }); await runtime.effects;
    assert.deepEqual(calls, []);
    bundleId = 'ru.keepcoder.Telegram'; await press('1'); await press('2');
    assert.equal(runtime.dictation?.telegram, true);
    assert.equal(calls.filter(item => item.op === 'hotkeySequence').length, 1);
    assert.equal(notices.at(-1), 'Вернитесь в поле ввода Telegram и завершите диктовку вручную.');
  } finally { await runtime.close(); }
});

test('Telegram clears a resulting draft when transcription changes the field', async () => {
  const calls = [], notices = [];
  let digest = 'a'.repeat(64);
  const focus = { async request() { return { ok: true, pid: 72, bundleId: 'ru.keepcoder.Telegram' }; }, close() {} };
  const system = { async request(payload) { calls.push(payload); return { ok: true, digest }; }, close() {} };
  const runtime = createRuntime({ focus, system, notify: text => notices.push(text), dictationShortcut: async () => ({ codes: [61], startPresses: 2 }) });
  const press = async button => { await runtime.event('down', { button, telegramProfile: true }); await runtime.event('up', button); await runtime.effects; };
  const dial = async () => { await runtime.event('dialDown', { telegramProfile: true }); await runtime.event('dialUp'); await runtime.effects; };
  try {
    await press('1'); await press('2'); await dial();
    assert.equal(calls.some(item => item.op === 'telegramSubmit'), false);
    digest = 'b'.repeat(64);
    await press('3');
    assert.equal(runtime.telegramAwaitingTranscription, null);
    assert.equal(calls.at(-1).op, 'telegramClear');
    assert.equal(calls.some(item => item.op === 'telegramSubmit'), false);
  } finally { await runtime.close(); }
});

test('Telegram button 3 releases pending transcription only after Escape succeeds', async () => {
  for (const scenario of [
    { name: 'unchanged', draft: { ok: true, digest: 'a'.repeat(64) }, escapeOk: true },
    { name: 'draft unavailable', draft: { ok: false }, escapeOk: true },
    { name: 'invalid digest', draft: { ok: true, digest: null }, escapeOk: true },
    { name: 'escape failed', draft: { ok: true, digest: 'a'.repeat(64) }, escapeOk: false },
  ]) {
    const calls = [], notices = [];
    const focus = { async request() { return { ok: true, pid: 72, bundleId: 'ru.keepcoder.Telegram' }; }, close() {} };
    const system = { async request(payload) {
      calls.push(payload);
      if (payload.op === 'telegramDraftState') return scenario.draft;
      if (payload.op === 'hotkeySequence' && payload.codes?.[0] === 53) return { ok: scenario.escapeOk };
      return { ok: true };
    }, close() {} };
    const runtime = createRuntime({ focus, system, notify: text => notices.push(text) });
    runtime.telegramAwaitingTranscription = { pid: 72, digest: 'a'.repeat(64) };
    try {
      await runtime.event('down', { button: '3', telegramProfile: true }); await runtime.event('up', '3'); await runtime.effects;
      assert.deepEqual(calls, [{ op: 'telegramDraftState', pid: 72 }, { op: 'hotkeySequence', codes: [53], pid: 72, presses: 1 }], scenario.name);
      assert.equal(runtime.telegramAwaitingTranscription === null, scenario.escapeOk, scenario.name);
      assert.equal(calls.some(item => item.op === 'telegramClear' || item.op === 'telegramSubmit'), false, scenario.name);
      if (scenario.escapeOk) assert.match(notices.at(-1), /Распознавание может продолжаться/, scenario.name);
    } finally { await runtime.close(); }
  }
});

test('Telegram button 2 stops recording without premature submit and sends a ready draft', async () => {
  const calls = [], notices = []; let digest = 'a'.repeat(64);
  const focus = { async request() { return { ok: true, pid: 72, bundleId: 'ru.keepcoder.Telegram' }; }, close() {} };
  const system = { async request(payload) { calls.push(payload); return { ok: true, digest }; }, close() {} };
  const runtime = createRuntime({ focus, system, notify: text => notices.push(text), dictationShortcut: async () => ({ codes: [61], startPresses: 2 }) });
  const press = async button => { await runtime.event('down', { button, telegramProfile: true }); await runtime.event('up', button); await runtime.effects; };
  try {
    await press('1'); await press('2');
    assert.equal(calls.some(item => item.op === 'telegramSubmit'), false);
    await press('2');
    assert.equal(calls.some(item => item.op === 'telegramSubmit'), false);
    assert.match(notices.at(-1), /Ожидание расшифровки/);
    digest = 'b'.repeat(64);
    await press('2');
    assert.equal(calls.filter(item => item.op === 'telegramSubmit').length, 1);
    assert.equal(calls.at(-1).op, 'telegramSubmit');
  } finally { await runtime.close(); }
});

test('Telegram 1 then 1 keeps transcription unsent and button 2 sends only after it arrives', async () => {
  const calls = []; let digest = 'a'.repeat(64);
  const focus = { async request() { return { ok: true, pid: 72, bundleId: 'ru.keepcoder.Telegram' }; }, close() {} };
  const system = { async request(payload) { calls.push(payload); return { ok: true, digest }; }, close() {} };
  const runtime = createRuntime({ focus, system, notify() {}, dictationShortcut: async () => ({ codes: [61], startPresses: 2 }) });
  const press = async button => { await runtime.event('down', { button, telegramProfile: true }); await runtime.event('up', button); await runtime.effects; };
  try {
    await press('1'); await press('1');
    assert.equal(runtime.dictation, null);
    assert.notEqual(runtime.telegramAwaitingTranscription, null);
    assert.equal(calls.some(item => item.op === 'telegramSubmit'), false);
    await press('2');
    assert.equal(calls.some(item => item.op === 'telegramSubmit'), false);
    digest = 'b'.repeat(64); await press('2');
    assert.equal(calls.filter(item => item.op === 'telegramSubmit').length, 1);
    assert.equal(runtime.telegramAwaitingTranscription, null);
  } finally { await runtime.close(); }
});

test('Telegram button 3 keeps recording on composer or Escape failure', async () => {
  const calls = [], notices = []; let verify = false, escapeOk = false;
  const focus = { async request() { return { ok: true, pid: 72, bundleId: 'ru.keepcoder.Telegram' }; }, close() {} };
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'telegramVerifyComposer') return { ok: verify };
    if (payload.op === 'hotkeySequence' && payload.codes?.[0] === 53) return { ok: escapeOk };
    return { ok: true, digest: 'a'.repeat(64) };
  }, close() {} };
  const runtime = createRuntime({ focus, system, notify: text => notices.push(text), dictationShortcut: async () => ({ codes: [61], startPresses: 2 }) });
  const press = async button => { await runtime.event('down', { button, telegramProfile: true }); await runtime.event('up', button); await runtime.effects; };
  try {
    await press('1'); await press('3');
    assert.equal(runtime.dictation?.telegram, true);
    assert.equal(calls.some(item => item.op === 'hotkeySequence' && item.codes?.[0] === 53), false);
    assert.equal(calls.some(item => item.op === 'telegramClear'), false);
    assert.match(notices.at(-1), /отмените диктовку вручную/);
    verify = true;
    await press('3');
    assert.equal(runtime.dictation?.telegram, true);
    assert.match(notices.at(-1), /Не удалось передать Escape/);
    escapeOk = true;
    await press('3');
    assert.equal(runtime.dictation, null);
    assert.deepEqual(calls.slice(-2), [{ op: 'telegramVerifyComposer', pid: 72 }, { op: 'hotkeySequence', pid: 72, codes: [53], presses: 1 }]);
    assert.equal(calls.some(item => item.op === 'telegramClear'), false);
  } finally { await runtime.close(); }
});

test('app switcher checks pending Telegram transcription without disabling other apps', async () => {
  for (const scenario of [
    { name: 'text arrived', app: 'ru.keepcoder.Telegram', pid: 72, digest: 'b'.repeat(64), open: true, clear: true, checked: true },
    { name: 'still waiting', app: 'ru.keepcoder.Telegram', pid: 72, digest: 'a'.repeat(64), open: false, clear: false, checked: true },
    { name: 'different Telegram process', app: 'ru.keepcoder.Telegram', pid: 73, digest: 'b'.repeat(64), open: false, clear: false, checked: false },
    { name: 'different app', app: 'com.google.Chrome', pid: 73, digest: 'a'.repeat(64), open: true, clear: false, checked: false },
    { name: 'unavailable digest', app: 'ru.keepcoder.Telegram', pid: 72, digest: null, open: false, clear: false, checked: true },
  ]) {
    const calls = [];
    const focus = { async request() { return { ok: true, pid: scenario.pid, bundleId: scenario.app }; }, close() {} };
    const system = { async request(payload) { calls.push(payload); return payload.op === 'telegramDraftState' ? { ok: true, digest: scenario.digest } : { ok: true }; }, close() {} };
    const runtime = createRuntime({ focus, system, notify() {} });
    runtime.telegramAwaitingTranscription = { pid: 72, digest: 'a'.repeat(64) };
    const key = button => ({ button, ...(scenario.app === 'ru.keepcoder.Telegram' ? { telegramProfile: true } : {}) });
    try {
      await Promise.all([runtime.event('down', key('2')), runtime.event('down', key('3')), runtime.event('up', '2'), runtime.event('up', '3')]);
      await runtime.effects;
      assert.equal(calls.some(item => item.op === 'switcherOpen'), scenario.open, scenario.name);
      assert.equal(runtime.telegramAwaitingTranscription === null, scenario.clear, scenario.name);
      assert.equal(calls.some(item => item.op === 'telegramDraftState'), scenario.checked, scenario.name);
      if (!scenario.open) assert.equal(runtime.controller.mode, 'normal', scenario.name);
    } finally { await runtime.close(); }
  }
});

test('active Telegram recording blocks switcher only while Telegram is foreground', async () => {
  for (const [bundleId, open] of [['ru.keepcoder.Telegram', false], ['com.google.Chrome', true]]) {
    const calls = [];
    const focus = { async request() { return { ok: true, pid: 72, bundleId }; }, close() {} };
    const system = { async request(payload) { calls.push(payload); return { ok: true }; }, close() {} };
    const runtime = createRuntime({ focus, system, notify() {} });
    runtime.dictation = { telegram: true, pid: 72 };
    const key = button => ({ button, ...(bundleId === 'ru.keepcoder.Telegram' ? { telegramProfile: true } : {}) });
    try {
      await Promise.all([runtime.event('down', key('2')), runtime.event('down', key('3')), runtime.event('up', '2'), runtime.event('up', '3')]);
      await runtime.effects;
      assert.equal(calls.some(item => item.op === 'switcherOpen'), open, bundleId);
      assert.equal(runtime.dictation?.telegram, true, bundleId);
    } finally { await runtime.close(); }
  }
});

test('music previous reaches the helper on press and not again on release', async () => {
  const calls = [];
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'ru.yandex.desktop.music' }; }, close() {} };
  const system = { async request(payload) { calls.push(payload); return { ok: true }; }, close() {} };
  const runtime = createRuntime({ focus, system, notify() {} });
  try {
    await runtime.event('down', '1'); await runtime.effects;
    assert.deepEqual(calls, [{ op: 'yandexMediaKey', pid: 42, action: 'previous' }]);
    await runtime.event('up', '1'); await runtime.effects;
    assert.equal(calls.length, 1);
  } finally { await runtime.close(); }
});

test('reset before delayed focus resolution cancels music previous press', async () => {
  const calls = []; let resolveFocus;
  const focus = { request() { return new Promise(resolve => { resolveFocus = resolve; }); }, close() {} };
  const system = { async request(payload) { calls.push(payload); return { ok: true }; }, close() {} };
  const runtime = createRuntime({ focus, system, notify() {} });
  try {
    const down = runtime.event('down', '1');
    const reset = runtime.event('reset');
    resolveFocus({ ok: true, pid: 42, bundleId: 'ru.yandex.desktop.music' });
    await Promise.all([down, reset]); await runtime.event('up', '1'); await runtime.effects;
    assert.deepEqual(calls, []);
  } finally { await runtime.close(); }
});

test('profile reset drops previous-track command queued behind a slow action', async () => {
  const calls = []; let finishVolume, volumeStarted;
  const started = new Promise(resolve => { volumeStarted = resolve; });
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'ru.yandex.desktop.music' }; }, close() {} };
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'yandexMusicAction') {
      volumeStarted(); return new Promise(resolve => { finishVolume = resolve; });
    }
    return { ok: true };
  }, close() {} };
  const runtime = createRuntime({ focus, system, notify() {} });
  try {
    await runtime.event('rotate', 'right'); await started;
    await runtime.event('down', '1'); await runtime.event('up', '1');
    await runtime.event('reset');
    finishVolume({ ok: true }); await runtime.effects;
    assert.deepEqual(calls.map(item => item.op), ['yandexMusicAction']);
  } finally { await runtime.close(); }
});

test('reopening the chat list loads new chats immediately and retains the list on failure', async () => {
  const oldChat = { id: '11111111-1111-4111-8111-111111111111', title: 'Первый чат', project: 'Проект', cwd: '/projects/a' };
  const newChat = { id: '22222222-2222-4222-8222-222222222222', title: 'Новый чат', project: 'Проект', cwd: '/projects/a' };
  let chats = [oldChat], fail = false, calls = 0;
  const picker = createChatPicker({
    listChats: async () => { calls++; if (fail) throw new Error('offline'); return { chats }; },
    openChat: async () => {}, newChat: async () => {},
  });
  const shown = [];
  const indicator = { chat: state => shown.push(state), set() {}, close() {} };
  const system = { request: async () => ({ ok: true }), close() {} };
  const runtime = createRuntime({ system, picker, indicator, notify() {} });
  const context = { app: 'codex', pid: 42 };
  runtime.currentContext = context;
  const open = async () => { runtime.enqueueEffect({ type: 'codex.openSelectedChat', context }); await runtime.effects; };
  const dismiss = async () => { runtime.enqueueEffect({ type: 'dictation.cancel', context }); await runtime.effects; };

  await open();
  assert.deepEqual(shown.at(-1).rows.map(row => row.title), ['Первый чат', 'Проект', 'Первый чат']);
  await dismiss();
  chats = [newChat, oldChat];
  await open();
  assert.deepEqual(shown.at(-1).rows.map(row => row.title), ['Новый чат', 'Первый чат', 'Проект', 'Новый чат', 'Первый чат']);
  assert.equal(calls, 2);
  await dismiss();
  fail = true;
  await open();
  assert.deepEqual(shown.at(-1).rows.map(row => row.title), ['Новый чат', 'Первый чат', 'Проект', 'Новый чат', 'Первый чат']);
  assert.equal(calls, 3);
  await runtime.close();
});

test('selecting a project heading toggles it without closing the panel', async () => {
  const picker = createChatPicker({
    listChats: async () => ({ chats: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Chat', project: 'Project', cwd: '/projects/a' }] }),
    openChat: async () => assert.fail('heading must not open a chat'), newChat: async () => {},
  });
  const shown = [], modes = [];
  const runtime = createRuntime({ system: { request: async () => ({ ok: true }), close() {} }, picker,
    indicator: { chat: value => shown.push(value), set: value => modes.push(value), close() {} }, notify() {} });
  const context = { app: 'codex', pid: 42 };
  runtime.currentContext = context;
  const press = async () => { runtime.enqueueEffect({ type: 'codex.openSelectedChat', context }); await runtime.effects; };
  await press();
  assert.equal(shown.at(-1).selected.recent, true);
  runtime.enqueueEffect({ type: 'codex.rotate', direction: 'right', steps: 1, context });
  await runtime.effects;
  assert.equal(shown.at(-1).selected.kind, 'project');
  await press();
  assert.equal(shown.at(-1).selected.collapsed, true);
  assert.equal(shown.at(-1).rows.some(row => row.kind === 'chat' && !row.recent), false);
  assert.equal(shown.at(-1).rows.some(row => row.recent), true);
  assert.equal(modes.includes('hide'), false);
  await press();
  assert.equal(shown.at(-1).selected.collapsed, false);
  assert.equal(shown.at(-1).rows.some(row => row.kind === 'chat' && !row.recent), true);
  await runtime.close();
});

test('gesture flow fetches the foreground target and emits ordered system requests', async () => {
  const calls = [], notices = [];
  const system = {
    async request(payload) {
      calls.push(payload);
      return payload.op === 'frontmost' ? { ok: true, pid: 42, bundleId: 'com.apple.Safari' } : { ok: true };
    },
    close() { calls.push({ op: 'close' }); },
  };
  const runtime = createRuntime({ system, notify: message => notices.push(message) });
  await Promise.all([runtime.event('down', '2'), runtime.event('down', '3'), runtime.event('up', '2'), runtime.event('up', '3'), runtime.event('rotate', 'right'), runtime.event('rotate', 'right'), runtime.event('dialDown'), runtime.event('dialUp')]);
  await runtime.close();
  const operations = calls.map(action).filter(op => op !== 'frontmost');
  assert.deepEqual(operations, ['switcherOpen', 'switcherMove', 'switcherSelect', 'close']);
  assert.deepEqual(notices, []);
});

test('system profile scrolls the foreground app and still operates and cancels the switcher', async () => {
  const calls = [], notices = [];
  const system = {
    async request(payload) {
      calls.push(payload);
      return payload.op === 'frontmost' ? { ok: true, pid: 42, bundleId: 'com.apple.finder' } : { ok: true };
    },
    close() {},
  };
  const runtime = createRuntime({ system, notify: message => notices.push(message) });
  const button = key => ({ button: key, systemSwitcherOnly: true });
  for (const key of ['1', '2', '3']) { await runtime.event('down', button(key)); await runtime.event('up', key); }
  await runtime.event('rotate', { direction: 'left', systemSwitcherOnly: true });
  await runtime.event('rotate', { direction: 'right', systemSwitcherOnly: true });
  await runtime.event('dialDown', { systemSwitcherOnly: true }); await runtime.event('dialUp');
  await Promise.all([runtime.event('down', button('2')), runtime.event('down', button('3')), runtime.event('up', '2'), runtime.event('up', '3')]);
  await runtime.event('rotate', { direction: 'right', systemSwitcherOnly: true });
  await runtime.event('rotate', { direction: 'right', systemSwitcherOnly: true });
  await runtime.event('dialDown', { systemSwitcherOnly: true }); await runtime.event('dialUp');
  await Promise.all([runtime.event('down', button('2')), runtime.event('down', button('3')), runtime.event('up', '2'), runtime.event('up', '3')]);
  await runtime.event('down', button('3')); await runtime.event('up', '3');
  await runtime.close();
  assert.deepEqual(calls.filter(call => call.op === 'scroll'), [
    { op: 'scroll', pid: 42, app: 'other', amount: 3 },
    { op: 'scroll', pid: 42, app: 'other', amount: -3 },
  ]);
  assert.deepEqual(calls.map(action).filter(op => op !== 'frontmost'), ['scroll', 'scroll', 'switcherOpen', 'switcherMove', 'switcherSelect', 'switcherOpen', 'switcherCancel']);
  assert.deepEqual(notices, []);
});

test('browser profile announces its zone, restores it after the app switcher, and resets on browser change', async () => {
  let bundleId = 'com.google.Chrome', pid = 42;
  const indicators = [], effects = [], sent = [];
  const focus = { async request() { return { ok: true, pid, bundleId }; }, close() {} };
  const system = { async request(data) { sent.push(data); return { ok: true }; }, close() {} };
  const runtime = createRuntime({ focus, system, notify() {}, indicator: { set: value => indicators.push(value), close() {} } });
  const emit = runtime.controller.emit;
  runtime.controller.emit = effect => { effects.push(effect.type); emit(effect); };
  const down = button => runtime.event('down', { button, browserProfile: true });
  const pair = async (a, b) => { await Promise.all([down(a), down(b), runtime.event('up', a), runtime.event('up', b)]); await runtime.effects; };

  await runtime.event('profileActive', { browserProfile: true });
  assert.equal(indicators.at(-1), 'chrome-tabs');
  await pair('1', '2');
  assert.deepEqual(effects.slice(-2), ['chrome.focusPage', 'chrome.zone']);
  assert.equal(indicators.at(-1), 'chrome-page');
  await pair('2', '3');
  assert.equal(indicators.at(-1), 'hide');
  await runtime.event('dialDown', { browserProfile: true }); await runtime.event('dialUp'); await runtime.effects;
  assert.equal(indicators.at(-1), 'chrome-page');

  bundleId = 'com.apple.Safari'; pid = 43;
  await runtime.event('profileActive', { browserProfile: true });
  assert.equal(indicators.at(-1), 'chrome-tabs');
  assert.equal(runtime.controller.chromeZone, 'tabs');
  const previous = effects.length;
  bundleId = 'com.example.other'; pid = 44;
  await runtime.event('down', { button: '2', browserProfile: true }); await runtime.event('up', '2'); await runtime.effects;
  assert.equal(effects.length, previous);
  assert.equal(indicators.at(-1), 'hide');
  await runtime.close();
});

test('a failed browser page focus drops already queued page navigation and restores tabs', async () => {
  let finishFocus, fail = true;
  const calls = [], indicators = [], notices = [];
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.google.Chrome' }; }, close() {} };
  const system = {
    async request(data) {
      calls.push(data);
      if (data.op === 'chromeFocusPage' && fail) return new Promise(resolve => { finishFocus = resolve; });
      return { ok: true };
    }, close() {},
  };
  const runtime = createRuntime({ focus, system, notify: value => notices.push(value), indicator: { set: value => indicators.push(value), close() {} } });
  const down = button => runtime.event('down', { button, browserProfile: true });
  await runtime.event('profileActive', { browserProfile: true });
  await Promise.all([
    down('1'), down('2'), runtime.event('up', '1'), runtime.event('up', '2'),
    runtime.event('rotate', { direction: 'right', browserProfile: true }),
    runtime.event('dialDown', { browserProfile: true }), runtime.event('dialUp'),
    down('1'), runtime.event('up', '1'), runtime.event('rotate', { direction: 'left', browserProfile: true }),
  ]);
  assert.equal(typeof finishFocus, 'function');
  finishFocus({ ok: false, error: 'page-focus-failed' });
  await runtime.effects;
  assert.deepEqual(calls.map(item => item.op), ['chromeFocusPage']);
  assert.equal(runtime.controller.chromeZone, 'tabs');
  assert.equal(runtime.controller.chromeAdjust, false);
  assert.equal(indicators.at(-1), 'chrome-tabs');
  assert.equal(notices.length, 1);

  fail = false;
  await Promise.all([down('1'), down('2'), runtime.event('up', '1'), runtime.event('up', '2')]);
  await runtime.event('rotate', { direction: 'right', browserProfile: true });
  await runtime.effects;
  assert.deepEqual(calls.map(item => item.op), ['chromeFocusPage', 'chromeFocusPage', 'browserPageAction']);
  assert.equal(indicators.at(-1), 'chrome-page');
  await runtime.close();
});

test('loss of browser page focus drops queued actions but preserves page mode and recovers on refocus', async () => {
  let finishMove, fail = true;
  const calls = [], indicators = [], notices = [];
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.google.Chrome' }; }, close() {} };
  const system = { async request(data) {
    calls.push(data);
    if (data.op === 'browserPageAction' && fail) return new Promise(resolve => { finishMove = resolve; });
    return { ok: true };
  }, close() {} };
  const runtime = createRuntime({ focus, system, notify: value => notices.push(value), indicator: { set: value => indicators.push(value), close() {} } });
  const down = button => runtime.event('down', { button, browserProfile: true });
  await runtime.event('profileActive', { browserProfile: true });
  await Promise.all([down('1'), down('2'), runtime.event('up', '1'), runtime.event('up', '2')]);
  await runtime.effects;
  await Promise.all([
    runtime.event('rotate', { direction: 'right', browserProfile: true }),
    runtime.event('dialDown', { browserProfile: true }), runtime.event('dialUp'),
  ]);
  assert.equal(typeof finishMove, 'function');
  finishMove({ ok: false, error: 'chrome-page-focus-unavailable' });
  await runtime.effects;
  assert.deepEqual(calls.map(item => item.op), ['chromeFocusPage', 'browserPageAction']);
  assert.equal(runtime.controller.chromeZone, 'page');
  assert.equal(indicators.at(-1), 'chrome-page');
  assert.equal(notices.length, 1);
  // A later physical turn remains a page action, rechecked by the native
  // helper. It cannot become a browser tab shortcut after focus was lost.
  fail = false;
  await runtime.event('rotate', { direction: 'left', browserProfile: true });
  await runtime.effects;
  assert.deepEqual(calls.map(item => item.op), ['chromeFocusPage', 'browserPageAction', 'browserPageAction']);
  assert.equal(calls.at(-1).direction, 'left');
  assert.equal(indicators.at(-1), 'chrome-page');
  await runtime.close();
});

test('an inaccessible page reports focus loss once and checks again on each new turn', async () => {
  let pageAvailable = false;
  const calls = [], notices = [];
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.google.Chrome' }; }, close() {} };
  const system = { async request(data) {
    calls.push(data);
    if (data.op === 'browserPageAction' && !pageAvailable) return { ok: false, error: 'chrome-page-focus-unavailable' };
    return { ok: true };
  }, close() {} };
  const runtime = createRuntime({ focus, system, notify: value => notices.push(value) });
  const down = button => runtime.event('down', { button, browserProfile: true });
  await runtime.event('profileActive', { browserProfile: true });
  await Promise.all([down('1'), down('2'), runtime.event('up', '1'), runtime.event('up', '2')]);
  await runtime.effects;
  for (let i = 0; i < 3; i++) {
    await runtime.event('rotate', { direction: 'right', browserProfile: true });
    await runtime.effects;
  }
  assert.equal(notices.length, 1);
  assert.equal(calls.filter(item => item.op === 'browserPageAction').length, 3);
  assert.equal(calls.some(item => item.op === 'browserHotkeySequence'), false);
  assert.equal(runtime.controller.chromeZone, 'page');
  pageAvailable = true;
  await runtime.event('rotate', { direction: 'right', browserProfile: true });
  await runtime.effects;
  pageAvailable = false;
  await runtime.event('rotate', { direction: 'right', browserProfile: true });
  await runtime.effects;
  assert.equal(notices.length, 2); // A new failure after successful recovery.
  await runtime.close();
});

test('browser page recovery diagnostics only record known outcomes', async () => {
  let status = 'succeeded';
  const diagnostics = [];
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.google.Chrome' }; }, close() {} };
  const system = { async request(data) {
    return data.op === 'browserPageAction' ? { ok: true, pageFocusRecovery: status } : { ok: true };
  }, close() {} };
  const runtime = createRuntime({ focus, system, diagnostic: (event, data) => diagnostics.push({ event, ...data }), notify() {} });
  const down = button => runtime.event('down', { button, browserProfile: true });
  await runtime.event('profileActive', { browserProfile: true });
  await Promise.all([down('1'), down('2'), runtime.event('up', '1'), runtime.event('up', '2')]);
  await runtime.event('rotate', { direction: 'right', browserProfile: true }); await runtime.effects;
  status = 'not-an-allowed-value';
  await runtime.event('rotate', { direction: 'right', browserProfile: true }); await runtime.effects;
  assert.deepEqual(diagnostics.filter(item => item.event === 'browser-focus-recovery').map(item => item.kind), ['succeeded']);
  await runtime.close();
});

test('returning to tabs is visible immediately while a stale page action is still pending', async () => {
  let finishMove;
  const calls = [], indicators = [], notices = [];
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.google.Chrome' }; }, close() {} };
  const system = { async request(data) {
    calls.push(data);
    if (data.op === 'browserPageAction') return new Promise(resolve => { finishMove = resolve; });
    return { ok: true };
  }, close() {} };
  const runtime = createRuntime({ focus, system, notify: value => notices.push(value), indicator: { set: value => indicators.push(value), close() {} } });
  const down = button => runtime.event('down', { button, browserProfile: true });
  const pair = () => Promise.all([down('1'), down('2'), runtime.event('up', '1'), runtime.event('up', '2')]);
  await runtime.event('profileActive', { browserProfile: true });
  await pair(); await runtime.effects;
  await runtime.event('rotate', { direction: 'right', browserProfile: true });
  assert.equal(typeof finishMove, 'function');
  await pair();
  assert.equal(indicators.at(-1), 'chrome-tabs');
  assert.equal(runtime.controller.chromeZone, 'tabs');
  finishMove({ ok: false, error: 'chrome-page-focus-unavailable' });
  await runtime.effects;
  assert.deepEqual(notices, []);
  assert.equal(indicators.at(-1), 'chrome-tabs');
  await runtime.close();
});

test('queued tab turns are dropped when the browser switches into page mode', async () => {
  let finishFirstTab;
  const calls = [], indicators = [];
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.google.Chrome' }; }, close() {} };
  const system = { async request(data) {
    calls.push(data);
    if (data.op === 'browserHotkeySequence') return new Promise(resolve => { finishFirstTab = resolve; });
    return { ok: true };
  }, close() {} };
  const runtime = createRuntime({ focus, system, notify() {}, indicator: { set: value => indicators.push(value), close() {} } });
  const down = button => runtime.event('down', { button, browserProfile: true });
  await runtime.event('profileActive', { browserProfile: true });
  await runtime.event('rotate', { direction: 'right', browserProfile: true });
  await runtime.event('rotate', { direction: 'right', browserProfile: true });
  await Promise.all([down('1'), down('2'), runtime.event('up', '1'), runtime.event('up', '2')]);
  assert.equal(typeof finishFirstTab, 'function');
  finishFirstTab({ ok: true });
  await runtime.effects;
  assert.deepEqual(calls.map(item => item.op), ['browserHotkeySequence', 'chromeFocusPage']);
  assert.deepEqual(calls[0].codes, [55, 58, 124]);
  assert.equal(indicators.at(-1), 'chrome-page');
  await runtime.close();
});

test('a non-adjustable page element reports the issue without leaving browser adjustment mode', async () => {
  const calls = [], indicators = [], notices = [];
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.google.Chrome' }; }, close() {} };
  const system = { async request(data) {
    calls.push(data);
    return data.op === 'chromeAdjust' ? { ok: false, error: 'chrome-control-not-adjustable' } : { ok: true };
  }, close() {} };
  const runtime = createRuntime({ focus, system, notify: value => notices.push(value), indicator: { set: value => indicators.push(value), close() {} } });
  const down = button => runtime.event('down', { button, browserProfile: true });
  await runtime.event('profileActive', { browserProfile: true });
  await Promise.all([down('1'), down('2'), runtime.event('up', '1'), runtime.event('up', '2')]);
  await down('1'); await runtime.event('up', '1');
  await runtime.event('rotate', { direction: 'right', browserProfile: true }); await runtime.effects;
  assert.equal(runtime.controller.chromeZone, 'page');
  assert.equal(runtime.controller.chromeAdjust, true);
  assert.equal(indicators.at(-1), 'chrome-adjust');
  assert.deepEqual(notices, ['Выберите ползунок или раскрытый список на странице.']);
  await down('1'); await runtime.event('up', '1');
  await runtime.event('rotate', { direction: 'right', browserProfile: true }); await runtime.effects;
  assert.deepEqual(calls.map(item => item.op), ['chromeFocusPage', 'chromeAdjust', 'browserPageAction']);
  assert.equal(indicators.at(-1), 'chrome-page');
  await runtime.close();
});

test('a delayed focus lookup cannot turn a short tap into a long press', async () => {
  let now = 0, resolveFocus;
  const effects = [], errors = [];
  const focus = { request: () => new Promise(resolve => { resolveFocus = resolve; }), close() {} };
  const system = { request: async action => { effects.push(action); return { ok: true }; }, close() {} };
  const timers = { setTimeout: () => 1, clearTimeout() {} };
  const runtime = createRuntime({ system, focus, notify: text => errors.push(text), dictationShortcut: () => ({ codes: [61], startPresses: 2 }), timers, now: () => now });
  runtime.event('down', '1');
  now = 100; runtime.event('up', '1');
  now = 1200; resolveFocus({ ok: true, pid: 42, bundleId: 'com.apple.Safari' });
  await runtime.close();
  assert.deepEqual(effects, [{ op: 'hotkeySequence', codes: [61], presses: 2, pid: 42 }]);
  assert.deepEqual(errors, []);
});

test('a dial held while focus lookup is delayed enters navigation, not chat list', async () => {
  let now = 0, resolveFocus;
  const notices = [], modes = [];
  const focus = { request: () => new Promise(resolve => { resolveFocus = resolve; }), close() {} };
  const system = { request: async () => ({ ok: true }), close() {} };
  const timers = { setTimeout: () => 1, clearTimeout() {} };
  const runtime = createRuntime({ system, focus, notify: text => notices.push(text), indicator: { set: value => modes.push(value), close() {} }, timers, now: () => now });
  runtime.event('dialDown');
  now = 3001; runtime.event('dialUp');
  now = 4000; resolveFocus({ ok: true, pid: 42, bundleId: 'com.openai.codex' });
  await runtime.close();
  assert.deepEqual(notices, ['Навигация по элементам']);
  assert.ok(modes.includes('navigation'));
});

test('button releases before the second press do not create a chord', () => {
  let now = 0;
  const effects = [];
  const system = { request: async () => ({ ok: true }), close() {} };
  const runtime = createRuntime({ system, notify: () => {}, now: () => now });
  runtime.controller.emit = effect => effects.push(effect);
  // The physical timestamps are supplied even if processing is delayed.
  const first = { at: 0, releasedAt: 80 };
  const second = { at: 100, releasedAt: null };
  runtime.controller.down('2', { app: 'other' }, first);
  runtime.controller.down('3', { app: 'other' }, second);
  runtime.controller.up('2'); runtime.controller.up('3');
  assert.equal(effects.some(item => item.type === 'switcher.open'), false);
  runtime.controller.reset();
});

test('each gesture uses the current app instead of the first app seen', async () => {
  const bundles = ['com.openai.codex', 'com.google.Chrome', 'com.apple.Safari'];
  const sent = [], indicators = [];
  const focus = { async request() { return { ok: true, pid: 42, bundleId: bundles.shift() }; }, close() {} };
  const system = { async request(data) { sent.push(data); return { ok: true }; }, close() {} };
  const runtime = createRuntime({ focus, system, indicator: { set: value => indicators.push(value), close() {} }, dictationShortcut: () => ({ codes: [61], startPresses: 2 }), notify() {} });
  await runtime.event('down', '2'); await runtime.event('up', '2');
  await runtime.event('down', '2'); await runtime.event('up', '2');
  await runtime.event('down', '1'); await runtime.event('up', '1');
  await runtime.close();
  assert.deepEqual(sent.map(action), ['codexSubmit', 'hotkey', 'hotkeySequence']);
  assert.deepEqual(sent.slice(1).map(item => item.flags ?? item.presses), [0x40000, 2]);
});

test('switcher can be operated when the system temporarily has no focused app', async () => {
  let calls = 0;
  const sent = [], notices = [];
  const focus = { async request() { calls += 1; return calls <= 2 ? { ok: true, pid: 42, bundleId: 'com.apple.Safari' } : { ok: false }; }, close() {} };
  const system = { async request(data) { sent.push(data); return { ok: true }; }, close() {} };
  const runtime = createRuntime({ system, focus, notify: message => notices.push(message) });
  await runtime.event('down', '2'); await runtime.event('down', '3');
  await runtime.event('up', '2'); await runtime.event('up', '3');
  await runtime.event('rotate', 'right'); await runtime.event('rotate', 'right'); await runtime.event('dialDown'); await runtime.event('dialUp');
  await runtime.close();
  assert.deepEqual(sent.map(action), ['switcherOpen', 'switcherMove', 'switcherSelect']);
  assert.deepEqual(notices, []);
});

function switcherClock() {
  let now = 0, sequence = 0;
  const jobs = new Map();
  return {
    now: () => now,
    timers: {
      setTimeout(fn, ms) { const id = ++sequence; jobs.set(id, { fn, at: now + ms }); return id; },
      clearTimeout(id) { jobs.delete(id); },
    },
    advance(ms) {
      now += ms;
      for (const [id, job] of [...jobs]) if (job.at <= now) { jobs.delete(id); job.fn(); }
    },
    pending: () => [...jobs.values()],
  };
}

test('switcher timeout releases the mode before the first next music button', async () => {
  const clock = switcherClock(), calls = []; let finishOpen, openStarted;
  const started = new Promise(resolve => { openStarted = resolve; });
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'switcherOpen') {
      openStarted();
      return new Promise(resolve => { finishOpen = resolve; });
    }
    return { ok: true };
  }, close() {} };
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'ru.yandex.desktop.music' }; }, close() {} };
  const runtime = createRuntime({ system, focus, timers: clock.timers, now: clock.now, notify() {} });
  await Promise.all([runtime.event('down', '2'), runtime.event('down', '3'), runtime.event('up', '2'), runtime.event('up', '3')]);
  await started;
  clock.advance(5000); // The helper responds five seconds after dispatch.
  finishOpen({ ok: true }); await runtime.effects;
  clock.advance(24999);
  assert.equal(runtime.controller.mode, 'switcher');
  clock.advance(1);
  assert.equal(runtime.controller.mode, 'normal');
  await runtime.event('down', '2'); await runtime.event('up', '2'); await runtime.effects;
  assert.deepEqual(calls.map(item => item.op), ['switcherOpen', 'switcherCancel', 'yandexMediaKey']);
  assert.equal(calls.at(-1).action, 'toggle');
  await runtime.close();
});

test('a cancelled old timer cannot close a newer app switcher', async () => {
  const clock = switcherClock(), calls = [];
  const system = { async request(payload) { calls.push(payload.op); return { ok: true }; }, close() {} };
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'ru.yandex.desktop.music' }; }, close() {} };
  const runtime = createRuntime({ system, focus, timers: clock.timers, now: clock.now, notify() {} });
  const open = async () => {
    await Promise.all([runtime.event('down', '2'), runtime.event('down', '3'), runtime.event('up', '2'), runtime.event('up', '3')]);
    await runtime.effects;
  };
  await open();
  const oldTimer = clock.pending().find(job => job.at === 30000);
  assert.ok(oldTimer);
  await runtime.event('down', '3'); await runtime.event('up', '3'); await runtime.effects;
  clock.advance(5000); await open();
  oldTimer.fn(); // Simulate a callback already queued when it was cancelled.
  assert.equal(runtime.controller.mode, 'switcher');
  assert.equal(clock.pending().filter(job => job.at === 35000).length, 1);
  clock.advance(30000); await runtime.effects;
  assert.equal(runtime.controller.mode, 'normal');
  assert.deepEqual(calls, ['switcherOpen', 'switcherCancel', 'switcherOpen', 'switcherCancel']);
  await runtime.close();
});

test('releasing a button held across switcher timeout does not trigger music', async () => {
  const clock = switcherClock(), calls = [];
  const system = { async request(payload) { calls.push(payload.op); return { ok: true }; }, close() {} };
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'ru.yandex.desktop.music' }; }, close() {} };
  const runtime = createRuntime({ system, focus, timers: clock.timers, now: clock.now, notify() {} });
  await Promise.all([runtime.event('down', '2'), runtime.event('down', '3'), runtime.event('up', '2'), runtime.event('up', '3')]);
  await runtime.effects;
  clock.advance(29999);
  await runtime.event('down', '2');
  clock.advance(1);
  await runtime.event('up', '2'); await runtime.effects;
  assert.deepEqual(calls, ['switcherOpen', 'switcherCancel']);
  await runtime.event('down', '2'); await runtime.event('up', '2'); await runtime.effects;
  assert.deepEqual(calls, ['switcherOpen', 'switcherCancel', 'yandexMediaKey']);
  await runtime.close();
});

test('a delayed focus lookup cannot turn a switcher press into a music action after timeout', async () => {
  const clock = switcherClock(), calls = []; let delayFocus = false, resolveFocus;
  const system = { async request(payload) { calls.push(payload.op); return { ok: true }; }, close() {} };
  const focusResult = { ok: true, pid: 42, bundleId: 'ru.yandex.desktop.music' };
  const focus = { async request() {
    if (delayFocus) return new Promise(resolve => { resolveFocus = resolve; });
    return focusResult;
  }, close() {} };
  const runtime = createRuntime({ system, focus, timers: clock.timers, now: clock.now, notify() {} });
  await Promise.all([runtime.event('down', '2'), runtime.event('down', '3'), runtime.event('up', '2'), runtime.event('up', '3')]);
  await runtime.effects;
  clock.advance(29999); delayFocus = true;
  const pendingDown = runtime.event('down', '2');
  clock.advance(1);
  resolveFocus(focusResult); await pendingDown;
  await runtime.event('up', '2'); await runtime.effects;
  assert.deepEqual(calls, ['switcherOpen', 'switcherCancel']);
  await runtime.close();
});

test('reset, select, cancellation and close clear the switcher timer', async () => {
  for (const end of ['reset', 'select', 'cancel', 'close']) {
    const clock = switcherClock(), calls = [];
    const system = { async request(payload) { calls.push(payload.op); return { ok: true }; }, close() {} };
    const focus = { async request() { return { ok: true, pid: 42, bundleId: 'ru.yandex.desktop.music' }; }, close() {} };
    const runtime = createRuntime({ system, focus, timers: clock.timers, now: clock.now, notify() {} });
    await Promise.all([runtime.event('down', '2'), runtime.event('down', '3'), runtime.event('up', '2'), runtime.event('up', '3')]);
    await runtime.effects;
    assert.equal(clock.pending().filter(job => job.at === 30000).length, 1, end);
    if (end === 'reset') await runtime.event('reset');
    if (end === 'select') { await runtime.event('dialDown'); await runtime.event('dialUp'); }
    if (end === 'cancel') { await runtime.event('down', '3'); await runtime.event('up', '3'); }
    if (end === 'close') await runtime.close();
    await runtime.effects;
    assert.equal(clock.pending().filter(job => job.at === 30000).length, 0, end);
    const count = calls.length;
    clock.advance(30001); await runtime.effects;
    assert.equal(calls.length, count, end);
    if (end !== 'close') await runtime.close();
  }
});

test('an expired app switcher recovers to ordinary music control', async () => {
  const calls = [], notices = [];
  const system = { async request(payload) {
    calls.push(payload.op);
    return payload.op === 'switcherMove' ? { ok: false, error: 'switcher-closed' } : { ok: true };
  }, close() {} };
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'ru.yandex.desktop.music' }; }, close() {} };
  const runtime = createRuntime({ system, focus, notify: message => notices.push(message) });
  await Promise.all([runtime.event('down', '2'), runtime.event('down', '3'), runtime.event('up', '2'), runtime.event('up', '3')]);
  await runtime.effects;
  assert.equal(runtime.controller.mode, 'switcher');
  await runtime.event('rotate', 'right'); await runtime.event('rotate', 'right'); await runtime.effects;
  assert.equal(runtime.controller.mode, 'normal');
  await runtime.event('down', '2'); await runtime.event('up', '2'); await runtime.effects;
  assert.deepEqual(calls, ['switcherOpen', 'switcherMove', 'yandexMediaKey']);
  assert.deepEqual(notices, ['Переключатель приложений уже закрыт.']);
  await runtime.close();
});

test('a delayed failure from an expired switcher cannot close a newly opened one', async () => {
  const calls = []; let releaseOldMove, oldMoveStarted;
  const started = new Promise(resolve => { oldMoveStarted = resolve; });
  let moves = 0;
  const system = { async request(payload) {
    calls.push(payload.op);
    if (payload.op === 'switcherMove' && ++moves === 1) {
      oldMoveStarted();
      return new Promise(resolve => { releaseOldMove = resolve; });
    }
    return { ok: true };
  }, close() {} };
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'ru.yandex.desktop.music' }; }, close() {} };
  const runtime = createRuntime({ system, focus, notify() {} });
  const open = async () => {
    await Promise.all([runtime.event('down', '2'), runtime.event('down', '3'), runtime.event('up', '2'), runtime.event('up', '3')]);
  };
  await open(); await runtime.effects;
  await runtime.event('rotate', 'right'); await runtime.event('rotate', 'right'); await started;
  await runtime.event('down', '3'); await runtime.event('up', '3');
  await open();
  assert.equal(runtime.controller.mode, 'switcher');
  releaseOldMove({ ok: false, error: 'switcher-closed' });
  await runtime.effects;
  assert.equal(runtime.controller.mode, 'switcher');
  await runtime.event('rotate', 'right'); await runtime.event('rotate', 'right'); await runtime.effects;
  assert.deepEqual(calls, ['switcherOpen', 'switcherMove', 'switcherOpen', 'switcherMove']);
  await runtime.close();
});

test('a switcher-open timeout still allows a queued cancellation', async () => {
  const calls = []; let rejectOpen, markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const system = { async request(payload) {
    calls.push(payload.op);
    if (payload.op === 'switcherOpen') {
      markStarted();
      return new Promise((_, reject) => { rejectOpen = reject; });
    }
    return { ok: true };
  }, close() {} };
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'ru.yandex.desktop.music' }; }, close() {} };
  const runtime = createRuntime({ system, focus, notify() {} });
  await Promise.all([runtime.event('down', '2'), runtime.event('down', '3'), runtime.event('up', '2'), runtime.event('up', '3')]);
  await started;
  await runtime.event('down', '3'); await runtime.event('up', '3');
  rejectOpen(new Error('Системный помощник не ответил.'));
  await runtime.effects;
  assert.deepEqual(calls, ['switcherOpen', 'switcherCancel']);
  assert.equal(runtime.controller.mode, 'normal');
  await runtime.close();
});

test('chat detent sounds only when a visible selection changes', async () => {
  const chats = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
    .map((id, i) => ({ id, title: `Chat ${i}`, project: 'Project', cwd: '/projects/a' }));
  const picker = createChatPicker({ listChats: async () => ({ chats }), openChat: async () => {}, newChat: async () => {} });
  const displayed = [];
  const runtime = createRuntime({ system: { request: async () => ({ ok: true }), close() {} }, picker,
    indicator: { chat: (state, options) => displayed.push({ id: state.selected.id, ...options }), set() {}, close() {} }, notify() {} });
  const context = { app: 'codex', pid: 42 };
  runtime.currentContext = context;
  const effect = async (type, extra = {}) => { runtime.enqueueEffect({ type, context, ...extra }); await runtime.effects; };
  await effect('codex.openSelectedChat');
  assert.equal(displayed.at(-1).tick, false, 'opening the list is silent');
  await effect('codex.rotate', { direction: 'left' });
  assert.equal(displayed.at(-1).tick, false, 'turning past the first row is silent');
  await effect('codex.rotate', { direction: 'right' });
  assert.equal(displayed.at(-1).tick, true, 'moving to a different row clicks once');
  await effect('codex.rotate', { direction: 'right' });
  assert.equal(displayed.at(-1).tick, true);
  const before = displayed.length;
  runtime.currentContext = { app: 'other', pid: 43 };
  await effect('codex.rotate', { direction: 'right' });
  assert.equal(displayed.length, before, 'a background chat list does not click');
  await runtime.close();
});

test('a chat detent stays silent if focus changes while navigation is pending', async () => {
  let release;
  const displayed = [];
  const picker = {
    async show() { return { selected: { id: 'first' } }; },
    async move() { return new Promise(resolve => { release = () => resolve({ selected: { id: 'second' } }); }); },
  };
  const runtime = createRuntime({ system: { request: async () => ({ ok: true }), close() {} }, picker,
    indicator: { chat: (state, options) => displayed.push({ id: state.selected.id, ...options }), set() {}, close() {} }, notify() {} });
  const context = { app: 'codex', pid: 42 };
  runtime.currentContext = context;
  runtime.enqueueEffect({ type: 'codex.openSelectedChat', context });
  await runtime.effects;
  runtime.enqueueEffect({ type: 'codex.rotate', direction: 'right', context });
  await Promise.resolve();
  runtime.currentContext = { app: 'other', pid: 43 };
  release();
  await runtime.effects;
  assert.deepEqual(displayed, [{ id: 'first', tick: false }]);
  await runtime.close();
});

test('rapid chat rotations remain ordered around an open action', async () => {
  const sent = [];
  let release;
  const picker = {
    async show() {
      sent.push(['show']);
      return { selected: { id: 'chat', title: 'Chat', project: 'Project' } };
    },
    async move(steps) {
      sent.push(['move', steps]);
      if (steps === 1) await new Promise(resolve => { release = resolve; });
      return { selected: { id: 'chat', title: 'Chat', project: 'Project' } };
    },
    async open(context) { sent.push(['open', context.pid]); },
  };
  const system = {
    async request(payload) {
      sent.push([payload.op, payload.amount]);
      return { ok: true };
    },
    close() {},
  };
  const runtime = createRuntime({ system, picker, notify() {} });
  const context = { app: 'codex', pid: 42 };
  runtime.currentContext = context;
  const select = () => runtime.enqueueEffect({ type: 'codex.rotate', direction: 'right', context });
  runtime.enqueueEffect({ type: 'codex.openSelectedChat', context });
  await runtime.effects;
  select(); await Promise.resolve();
  select(); select(); select();
  runtime.enqueueEffect({ type: 'codex.openSelectedChat', context });
  select(); select();
  release();
  await runtime.close();
  assert.deepEqual(sent, [['show'], ['move', 1], ['move', 3], ['open', 42], ['scroll', -6]]);
});

test('Codex button 2 sends an active recording and a prepared draft with one action each', async () => {
  const calls = [], notices = [];
  let now = 0, phase = 'idle';
  const system = {
    async request(data) {
      if (data.op === 'frontmost') return { ok: true, pid: 42, bundleId: 'com.openai.codex' };
      calls.push(data);
      if (data.op === 'codexDictationToggle') { phase = phase === 'idle' ? 'recording' : 'idle'; return { ok: true, windowToken: codexWindowToken, action: phase === 'recording' ? 'start' : 'stop' }; }
      if (data.op === 'codexDictationState') return { ok: true, phase };
      if (data.op === 'codexDictationSend') phase = 'idle';
      return { ok: true };
    },
    close() {},
  };
  const runtime = createRuntime({ system, now: () => now, codexDictationToken: () => codexWindowToken, codexDictationWait: async () => {}, notify: text => notices.push(text) });
  const tap = async button => { await runtime.event('down', button); await runtime.event('up', button); };
  await tap('1'); await tap('2'); await runtime.effects;
  assert.equal(runtime.dictation, null);
  now = 1500;
  await tap('2'); await runtime.effects;
  await tap('1'); await tap('1'); await runtime.effects;
  assert.equal(runtime.dictation, null);
  await tap('2');
  await runtime.close();
  assert.equal(calls.filter(x => x.op === 'codexDictationToggle').length, 3);
  assert.equal(calls.filter(x => x.op === 'codexDictationSend').length, 1);
  assert.equal(calls.filter(isSubmit).length, 2);
  assert.deepEqual(notices, []);
});

test('пустой ввод и готовый текст обрабатывает один native запрос, без повторной отправки при ошибке', async () => {
  const calls = [], notices = [], diagnostics = [];
  let attempt = 0;
  const system = { async request(data) {
    calls.push(data);
    attempt++;
    if (attempt === 1) return { ok: true, via: 'queued-steer' };
    if (attempt === 2) return { ok: true, via: 'submit-focus', reason: 'composer_focus_hidden', diagnostic: { focus_role: 'web_area', focus_relation: 'descendant', title: 'частный текст' } };
    if (attempt === 3) return { ok: true, via: 'submit-stop', reason: 'stop_scope_boundary', diagnostic: { focus_role: 'частный текст', focus_relation: 'частный текст' } };
    if (attempt === 4) return { ok: true, via: 'submit-focus', reason: 'recover_modal_present' };
    return { ok: false, error: 'не удалось определить поле', via: 'частный текст', reason: 'частный текст' };
  }, close() {} };
  const runtime = createRuntime({ system, notify: message => notices.push(message), diagnostic: (event, details) => diagnostics.push([event, details]) });
  const context = { app: 'codex', pid: 42 };
  runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
  runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
  runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
  runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
  runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.close();
  assert.deepEqual(calls.map(item => item.op), Array(5).fill('codexSubmitOrSteer'));
  assert.deepEqual(calls.map(item => item.alternateCodes), Array(5).fill([55, 36]));
  assert.deepEqual(notices, ['не удалось определить поле']);
  assert.deepEqual(diagnostics.filter(([event]) => event === 'composer-submit').map(([, details]) => details.kind), ['queued-steer', 'submit-focus', 'submit-stop', 'submit-focus']);
  assert.deepEqual(diagnostics.filter(([event]) => event === 'composer-state').map(([, details]) => details.kind), ['composer_focus_hidden', 'stop_scope_boundary', 'recover_modal_present']);
  assert.deepEqual(diagnostics.filter(([event]) => event === 'composer-detail').map(([, details]) => details.kind), ['focus_role:web_area', 'focus_relation:descendant']);
  assert.doesNotMatch(JSON.stringify(diagnostics), /частный текст/);
});

test('отдельное повторное нажатие через 884 мс не отбрасывается', async () => {
  let now = 0, finish;
  const calls = [];
  const system = {
    async request(data) {
      calls.push(data);
      if (isSubmit(data) && !finish) return new Promise(resolve => { finish = resolve; });
      return { ok: true };
    },
    close() {},
  };
  const runtime = createRuntime({ system, now: () => now, notify() {} });
  const context = { app: 'codex', pid: 42 };
  runtime.dictation = { pid: 42 };
  runtime.enqueueEffect({ type: 'codex.submit', context });
  await new Promise(resolve => setImmediate(resolve));
  finish({ ok: true });
  await runtime.effects;
  now = 884;
  runtime.enqueueEffect({ type: 'codex.submit', context });
  await runtime.close();
  assert.deepEqual(calls, [
    { op: 'hotkeySequence', pid: 42, ...submitBinding },
    { op: 'codexSubmitOrSteer', pid: 42, ...submitBinding, alternateCodes: [55, 36] },
  ]);
});

test('очередь физических нажатий не дублирует удержание и не теряет отдельный tap', async () => {
  let finish;
  const calls = [], notices = [];
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.openai.codex' }; }, close() {} };
  const system = { async request(data) {
    calls.push(data);
    if (calls.length === 1) return new Promise(resolve => { finish = resolve; });
    return { ok: true, via: 'queued-steer' };
  }, close() {} };
  const runtime = createRuntime({ system, focus, notify: message => notices.push(message) });
  runtime.dictation = { pid: 42 };
  await runtime.event('down', '2'); await runtime.event('down', '2'); await runtime.event('up', '2');
  await new Promise(resolve => setImmediate(resolve));
  await runtime.event('down', '2'); await runtime.event('up', '2');
  await runtime.event('down', '2'); await runtime.event('up', '2');
  assert.equal(calls.length, 1);
  finish({ ok: true });
  await runtime.close();
  assert.deepEqual(calls.map(item => item.op), ['hotkeySequence', 'codexSubmitOrSteer', 'codexSubmitOrSteer']);
  assert.deepEqual(notices, []);
});

test('ошибка отправки останавливает уже ожидавшие нажатия, но разрешает новое', async () => {
  let finish;
  const calls = [], notices = [];
  const system = { async request(data) {
    calls.push(data);
    if (calls.length === 1) return new Promise(resolve => { finish = resolve; });
    return { ok: true };
  }, close() {} };
  const runtime = createRuntime({ system, notify: message => notices.push(message) });
  const context = { app: 'codex', pid: 42 };
  runtime.dictation = { pid: 42 };
  runtime.enqueueEffect({ type: 'codex.submit', context });
  await new Promise(resolve => setImmediate(resolve));
  runtime.enqueueEffect({ type: 'codex.submit', context });
  finish({ ok: false, error: 'исход неизвестен' });
  await runtime.effects;
  assert.equal(calls.length, 1);
  runtime.enqueueEffect({ type: 'codex.submit', context });
  await runtime.close();
  assert.equal(calls.length, 2);
  assert.deepEqual(notices, ['исход неизвестен']);
});

test('record and cancel actions remain available during the post-submit guard', async () => {
  let now = 0, phase = 'idle';
  const calls = [];
  const system = { async request(data) {
    calls.push(data);
    if (data.op === 'codexDictationToggle') { phase = 'recording'; return { ok: true, windowToken: codexWindowToken, action: 'start' }; }
    if (data.op === 'codexDictationCancel') phase = 'idle';
    if (data.op === 'codexDictationState') return { ok: true, phase };
    return { ok: true };
  }, close() {} };
  const runtime = createRuntime({ system, now: () => now, codexDictationToken: () => codexWindowToken, codexDictationWait: async () => {}, notify() {} });
  const context = { app: 'codex', pid: 42 };
  runtime.dictation = { pid: 42 };
  runtime.enqueueEffect({ type: 'codex.submit', context });
  await runtime.effects;
  runtime.enqueueEffect({ type: 'dictation.toggle', context });
  await runtime.effects;
  runtime.enqueueEffect({ type: 'dictation.cancel', context });
  await runtime.effects;
  runtime.enqueueEffect({ type: 'codex.submit', context });
  await runtime.close();
  assert.deepEqual(calls.map(action), ['codexSubmit', 'codexDictationToggle', 'codexDictationState', 'codexDictationCancel', 'codexDictationState', 'codexDictationRelease', 'codexSubmit']);
  assert.ok(isSubmit(calls.at(-1)));
});

test('record and cancel actions queued during a submit are still processed', async () => {
  let finish, phase = 'idle';
  const calls = [];
  const system = {
    async request(data) {
      calls.push(data);
      if (isSubmit(data) && !finish) return new Promise(resolve => { finish = resolve; });
      if (data.op === 'codexDictationToggle') { phase = 'recording'; return { ok: true, windowToken: codexWindowToken, action: 'start' }; }
      if (data.op === 'codexDictationCancel') phase = 'idle';
      if (data.op === 'codexDictationState') return { ok: true, phase };
      return { ok: true };
    },
    close() {},
  };
  const runtime = createRuntime({ system, now: () => 0, codexDictationToken: () => codexWindowToken, codexDictationWait: async () => {}, notify() {} });
  const context = { app: 'codex', pid: 42 };
  runtime.dictation = { pid: 42 };
  runtime.enqueueEffect({ type: 'codex.submit', context });
  await new Promise(resolve => setImmediate(resolve));
  runtime.enqueueEffect({ type: 'dictation.toggle', context });
  runtime.enqueueEffect({ type: 'dictation.cancel', context });
  finish({ ok: true });
  await runtime.close();
  assert.deepEqual(calls.map(action), ['codexSubmit', 'codexDictationToggle', 'codexDictationState', 'codexDictationCancel', 'codexDictationState', 'codexDictationRelease']);
});

test('failed recording submit releases duplicate suppression for a deliberate retry', async () => {
  const calls = [], notices = [];
  const system = {
    async request(data) {
      calls.push(data);
      return calls.length === 1 ? { ok: false, error: 'not found' } : { ok: true };
    },
    close() {},
  };
  const runtime = createRuntime({ system, now: () => 0, notify: text => notices.push(text) });
  const context = { app: 'codex', pid: 42 };
  runtime.dictation = { pid: 42 };
  runtime.enqueueEffect({ type: 'codex.submit', context });
  await runtime.effects;
  assert.equal(runtime.dictation.pid, 42);
  runtime.enqueueEffect({ type: 'codex.submit', context });
  await runtime.close();
  assert.deepEqual(calls, [
    { op: 'hotkeySequence', pid: 42, ...submitBinding },
    { op: 'hotkeySequence', pid: 42, ...submitBinding },
  ]);
  assert.deepEqual(notices, ['not found']);
});

test('Codex submit does not bypass dictation owned by another process', async () => {
  const calls = [];
  const system = { async request(data) { calls.push(data); return { ok: true }; }, close() {} };
  const runtime = createRuntime({ system, notify() {} });
  runtime.dictation = { pid: 99, shortcut: { codes: [61], startPresses: 2 } };
  runtime.enqueueEffect({ type: 'codex.submit', context: { app: 'codex', pid: 42 } });
  await runtime.close();
  assert.deepEqual(calls, []);
  assert.equal(runtime.dictation.pid, 99);
});

for (const oldProcessExited of [false, true]) {
  test(`Codex can recover a stale PID only after native confirms it exited (${oldProcessExited})`, async () => {
    const calls = [];
    const oldToken = '00000000-0000-4000-8000-000000000009';
    const system = { async request(data) {
      calls.push(data);
      if (data.op === 'codexDictationRelease') return { ok: oldProcessExited };
      if (data.op === 'codexDictationToggle') return { ok: true, windowToken: codexWindowToken, action: 'start' };
      if (data.op === 'codexDictationState') return { ok: true, phase: 'recording' };
      return { ok: false };
    }, close() {} };
    const runtime = createRuntime({ system, codexDictationToken: () => codexWindowToken, codexDictationWait: async () => {}, notify() {} });
    const oldIntent = { plannedStarted: true, plannedFinished: false };
    runtime.dictation = { pid: 99, codex: true, windowToken: oldToken, intent: oldIntent };
    runtime.codexDictationIntent = oldIntent;
    try {
      runtime.enqueueEffect({ type: 'dictation.toggle', context: { app: 'codex', pid: 42 } });
      await runtime.effects;
      assert.deepEqual(calls[0], { op: 'codexDictationRelease', pid: 99, windowToken: oldToken, onlyIfExited: true });
      assert.deepEqual(calls.slice(1).map(call => call.op), oldProcessExited ? ['codexDictationToggle', 'codexDictationState'] : []);
      assert.equal(runtime.dictation?.pid, oldProcessExited ? 42 : 99);
      assert.equal(oldIntent.completedBy, 'cancel');
    } finally { await runtime.close(); }
  });
}

test('Codex requires a fresh send after an external stop to avoid sending the wrong draft', async () => {
  const calls = [], notices = [];
  let phase = 'idle';
  const system = {
    async request(data) {
      if (data.op === 'frontmost') return { ok: true, pid: 42, bundleId: 'com.openai.codex' };
      calls.push(data);
      if (data.op === 'codexDictationToggle') { phase = 'recording'; return { ok: true, windowToken: codexWindowToken, action: 'start' }; }
      if (data.op === 'codexDictationState') return { ok: true, phase };
      if (data.op === 'codexDictationSend' && phase === 'idle') return { ok: false, outcome: 'not_sent', reason: 'dictation_idle' };
      if (isSubmit(data)) assert.equal(phase, 'idle');
      return { ok: true };
    },
    close() {},
  };
  const runtime = createRuntime({ system, codexDictationToken: () => codexWindowToken, codexDictationWait: async () => {}, notify: text => notices.push(text) });
  const tap = async button => { await runtime.event('down', button); await runtime.event('up', button); };
  await tap('1'); await runtime.effects;
  phase = 'idle'; // The user stopped recording in the Codex UI.
  await tap('2'); await runtime.effects;
  assert.equal(calls.some(isSubmit), false);
  assert.match(notices.at(-1), /проверьте чат/i);
  await tap('2'); await runtime.close();
  assert.deepEqual(calls.map(action), ['codexDictationToggle', 'codexDictationState', 'codexDictationSend', 'codexDictationRelease', 'codexSubmit']);
  assert.equal(runtime.dictation, null);
});

test('failed Codex send keeps recording state and does not retry in a different focused app', async () => {
  const calls = [], notices = [];
  let frontmostPid = 42;
  const system = {
    async request(data) {
      if (data.op === 'frontmost') return { ok: true, pid: 42, bundleId: 'com.openai.codex' };
      calls.push(data);
      if (data.op === 'codexDictationToggle') return { ok: true, windowToken: codexWindowToken, action: 'start' };
      if (data.op === 'codexDictationState') return { ok: true, phase: 'recording' };
      if (data.op === 'codexDictationSend') {
        frontmostPid = 99; // Focus changed after the gesture was captured.
        return { ok: false, error: 'Codex недоступен или изменился фокус' };
      }
      return { ok: true };
    },
    close() {},
  };
  const runtime = createRuntime({ system, codexDictationToken: () => codexWindowToken, codexDictationWait: async () => {}, notify: text => notices.push(text) });
  const tap = async button => { await runtime.event('down', button); await runtime.event('up', button); };
  await tap('1'); await tap('2'); await runtime.close();
  assert.equal(frontmostPid, 99);
  assert.deepEqual(calls.map(call => [action(call), call.pid]), [['codexDictationToggle', 42], ['codexDictationState', 42], ['codexDictationSend', 42]]);
  assert.equal(runtime.dictation?.pid, 42);
  assert.deepEqual(notices, ['Codex недоступен или изменился фокус']);
});

test('кнопка 3 отменяет активную запись или очищает готовый ввод по состоянию Codex', async () => {
  let state = 'idle', draft = 'готовый черновик';
  const calls = [], notices = [];
  const system = {
    async request(data) {
      calls.push(data);
      if (data.op === 'codexCancelDictation') { state = 'idle'; return { ok: true }; }
      if (data.op === 'codexClear') {
        if (state === 'recording') return { ok: true, state: 'recording' };
        if (state === 'unknown') return { ok: false, error: 'Не удалось определить состояние диктовки.' };
        draft = ''; return { ok: true };
      }
      return { ok: true };
    }, close() {},
  };
  const runtime = createRuntime({ system, notify: message => notices.push(message) });
  const context = { app: 'codex', pid: 42 };
  const press = async () => { runtime.enqueueEffect({ type: 'dictation.cancel', context }); await runtime.effects; };
  await press();
  assert.equal(draft, '');
  assert.deepEqual(calls.map(action), ['codexClear']);
  calls.length = 0; draft = 'сохранить черновик'; state = 'recording';
  runtime.dictation = { pid: 42 };
  await press();
  assert.equal(draft, 'сохранить черновик');
  assert.deepEqual(calls.map(action), ['codexCancelDictation']);
  assert.equal(runtime.dictation, null);
  calls.length = 0; state = 'recording'; // Запись начата не пультом.
  await press();
  assert.equal(draft, 'сохранить черновик');
  assert.deepEqual(calls.map(action), ['codexClear', 'codexCancelDictation']);
  calls.length = 0; state = 'unknown';
  await press();
  assert.equal(draft, 'сохранить черновик');
  assert.deepEqual(calls.map(action), ['codexClear']);
  assert.deepEqual(notices, ['Не удалось определить состояние диктовки.']);
  calls.length = 0; state = 'unknown'; runtime.dictation = { pid: 42 };
  await press();
  assert.equal(draft, 'сохранить черновик');
  assert.deepEqual(calls.map(action), ['codexCancelDictation']);
  assert.equal(runtime.dictation, null);
  await runtime.close();
});

test('неудачная отмена записи сохраняет черновик и состояние пульта', async () => {
  const calls = [], notices = [], diagnostics = [];
  const system = { async request(data) { calls.push(data); return { ok: false, error: 'Нет кнопки отмены', diagnostic: { manual_set: 'success', tree_scan: 'secret text', cancel_label: 'unknown' } }; }, close() {} };
  const runtime = createRuntime({ system, notify: message => notices.push(message), diagnostic: (event, details) => diagnostics.push([event, details]) });
  runtime.dictation = { pid: 42 };
  runtime.enqueueEffect({ type: 'dictation.cancel', context: { app: 'codex', pid: 42 } });
  await runtime.close();
  assert.deepEqual(calls.map(action), ['codexCancelDictation']);
  assert.equal(runtime.dictation.pid, 42);
  assert.deepEqual(notices, ['Нет кнопки отмены']);
  assert.deepEqual(diagnostics.filter(([event]) => event === 'cancel-detail').map(([, details]) => details.kind), ['manual_set:success', 'cancel_label:unknown']);
});

test('кнопка 3 не повторяет очистку при смене окна после первичной проверки', async () => {
  const calls = [], notices = [];
  let draft = 'сохранить';
  const system = { async request(data) {
    calls.push(data);
    if (data.op === 'codexClear') return { ok: false, error: 'Окно изменилось' };
    draft = '';
    return { ok: true };
  }, close() {} };
  const runtime = createRuntime({ system, notify: message => notices.push(message) });
  runtime.enqueueEffect({ type: 'dictation.cancel', context: { app: 'codex', pid: 42 } });
  await runtime.close();
  assert.equal(draft, 'сохранить');
  assert.deepEqual(calls.map(action), ['codexClear']);
  assert.deepEqual(notices, ['Окно изменилось']);
});

test('недоступное сочетание очистки не мешает отменить внешнюю запись', async () => {
  let state = 'recording';
  const calls = [], notices = [];
  const system = { async request(data) {
    calls.push(data);
    if (data.op === 'codexComposerState') return { ok: true, state };
    if (data.op === 'codexCancelDictation') { state = 'idle'; return { ok: true }; }
    throw new Error('Неожиданный запрос');
  }, close() {} };
  const runtime = createRuntime({ system, composerShortcut: async () => { throw new Error('Сочетание очистки не задано'); }, notify: message => notices.push(message) });
  const press = async () => { runtime.enqueueEffect({ type: 'dictation.cancel', context: { app: 'codex', pid: 42 } }); await runtime.effects; };
  await press();
  assert.deepEqual(calls.map(action), ['codexComposerState', 'codexCancelDictation']);
  assert.deepEqual(notices, []);
  calls.length = 0;
  await press();
  assert.deepEqual(calls.map(action), ['codexComposerState']);
  assert.deepEqual(notices, ['Сочетание очистки не задано']);
  calls.length = 0; state = 'unknown';
  await press();
  assert.deepEqual(calls.map(action), ['codexComposerState']);
  assert.equal(notices.at(-1), 'Сочетание очистки не задано');
  await runtime.close();
});

test('Mattermost native diagnostics allow only fixed operations and error codes', async () => {
  const entries = [], secret = 'private-chat-url-token';
  let response = { ok: false, error: 'mattermost-thread-unavailable', text: secret, url: secret };
  const system = { async request() { if (response instanceof Error) throw response; return response; }, close() {} };
  const runtime = createRuntime({ system, diagnostic: (event, detail) => entries.push({ event, ...detail }) });
  try {
    await runtime.mattermostSystemRequest({ op: 'mattermostThreadValidate', token: secret });
    response = { ok: false, error: secret };
    await runtime.mattermostSystemRequest({ op: 'mattermostComposerFocus' });
    await runtime.mattermostSystemRequest({ op: secret });
    response = new Error(secret);
    await assert.rejects(runtime.mattermostSystemRequest({ op: 'mattermostComposerClear' }));
    response = { ok: true };
    await runtime.mattermostSystemRequest({ op: 'mattermostComposerState' });
    assert.deepEqual(entries, [
      { event: 'mattermost-detail', kind: 'mattermostThreadValidate:mattermost-thread-unavailable' },
      { event: 'mattermost-detail', kind: 'mattermostComposerFocus:unknown' },
      { event: 'mattermost-detail', kind: 'mattermostComposerClear:request-failed' },
    ]);
    assert.doesNotMatch(JSON.stringify(entries), /private/);
  } finally { await runtime.close(); }
});

test('Mattermost chat and message navigation remains one request per turn', async () => {
  for (const zone of ['chats', 'messages']) {
    const calls = [], context = { app: 'mattermost', bundleId: 'Mattermost.Desktop', pid: 72, mattermostProfile: true };
    let release;
    const runtime = createRuntime({ system: { async request(payload) { calls.push(payload); return { ok: true }; }, close() {} } });
    runtime.currentContext = context; runtime.mattermostConfirmedZone = zone; runtime.controller.mattermostZone = zone;
    runtime.effects = new Promise(resolve => { release = resolve; });
    try {
      for (let i = 0; i < 4; i++) runtime.enqueueEffect({ type: 'mattermost.rotate', zone, direction: 'left', context });
      release(); await runtime.effects;
      assert.equal(calls.length, 4);
      assert.ok(calls.every(call => !('steps' in call)));
    } finally { release(); await runtime.close(); }
  }
});

test('Mattermost message reversal cancels only pending opposite turns', async () => {
  const calls = [], context = { app: 'mattermost', bundleId: 'Mattermost.Desktop', pid: 72, mattermostProfile: true };
  let release, started;
  const firstStarted = new Promise(resolve => { started = resolve; });
  const firstFinished = new Promise(resolve => { release = resolve; });
  const runtime = createRuntime({ system: { async request(payload) {
    calls.push(payload);
    if (calls.length === 1) { started(); await firstFinished; }
    return { ok: true };
  }, close() {} }, notify() {} });
  runtime.currentContext = context; runtime.mattermostConfirmedZone = 'messages'; runtime.controller.mattermostZone = 'messages';
  const turn = direction => runtime.enqueueEffect({ type: 'mattermost.rotate', zone: 'messages', direction, context });
  try {
    turn('left'); await firstStarted;
    turn('left'); turn('left'); turn('left'); turn('right'); turn('right');
    release(); await runtime.effects;
    assert.deepEqual(calls.map(call => call.direction), ['up', 'down', 'down']);
    assert.ok(calls.every(call => call.op === 'mattermostMessageNavigate'));
  } finally { release(); await runtime.close(); }
});

test('Mattermost pending message turns respect zone and profile generations', async () => {
  const calls = [], context = { app: 'mattermost', bundleId: 'Mattermost.Desktop', pid: 72, mattermostProfile: true };
  let release;
  const runtime = createRuntime({ system: { async request(payload) { calls.push(payload); return { ok: true }; }, close() {} }, notify() {} });
  runtime.currentContext = context; runtime.mattermostConfirmedZone = 'messages'; runtime.controller.mattermostZone = 'messages';
  runtime.effects = new Promise(resolve => { release = resolve; });
  try {
    runtime.enqueueEffect({ type: 'mattermost.rotate', zone: 'messages', direction: 'left', context });
    runtime.controlGeneration++;
    runtime.enqueueEffect({ type: 'mattermost.rotate', zone: 'messages', direction: 'right', context });
    runtime.mattermostZoneGeneration++;
    runtime.enqueueEffect({ type: 'mattermost.rotate', zone: 'messages', direction: 'left', context });
    release(); await runtime.effects;
    assert.deepEqual(calls, [{ op: 'mattermostMessageNavigate', pid: 72, direction: 'up' }]);
  } finally { release(); await runtime.close(); }
});

test('Mattermost reversal from a different process cannot cancel the current process turns', async () => {
  const calls = [], context = { app: 'mattermost', bundleId: 'Mattermost.Desktop', pid: 72, mattermostProfile: true };
  let release;
  const runtime = createRuntime({ system: { async request(payload) { calls.push(payload); return { ok: true }; }, close() {} }, notify() {} });
  runtime.currentContext = context; runtime.mattermostConfirmedZone = 'messages'; runtime.controller.mattermostZone = 'messages';
  runtime.effects = new Promise(resolve => { release = resolve; });
  try {
    runtime.enqueueEffect({ type: 'mattermost.rotate', zone: 'messages', direction: 'left', context });
    runtime.enqueueEffect({ type: 'mattermost.rotate', zone: 'messages', direction: 'right', context: { ...context, pid: 73 } });
    release(); await runtime.effects;
    assert.deepEqual(calls, [{ op: 'mattermostMessageNavigate', pid: 72, direction: 'up' }]);
  } finally { release(); await runtime.close(); }
});
