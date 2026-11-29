import test from 'node:test';
import assert from 'node:assert/strict';
import { Controller } from './plugin/controller.js';

function setup() {
  let now = 0, next = 0;
  const jobs = new Map(), effects = [];
  const timers = {
    setTimeout(fn, ms) { const id = ++next; jobs.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { jobs.delete(id); },
    advance(ms) { now += ms; for (const [id, job] of [...jobs]) if (job.at <= now) { jobs.delete(id); job.fn(); } },
  };
  const controller = new Controller({ emit: effect => effects.push(effect), timers, now: () => now });
  return { controller, timers, effects };
}
const codex = { app: 'codex' }, safari = { app: 'safari' }, other = { app: 'other', pid: 42 };
const types = effects => effects.map(item => item.type);

test('Mattermost chat dial eases rapid turns but responds immediately after a pause or reversal', () => {
  const { controller: c, timers, effects } = setup();
  const mm = { app: 'mattermost', pid: 42, mattermostProfile: true };
  const turn = direction => { c.rotate(direction, mm); timers.advance(50); };
  for (let i = 0; i < 6; i++) turn('left');
  assert.deepEqual(effects.map(e => e.direction), ['left', 'left', 'left', 'left']);
  turn('right');
  assert.equal(effects.at(-1).direction, 'right');
  turn('right'); turn('right');
  assert.equal(effects.length, 6);
  timers.advance(351); turn('right');
  assert.equal(effects.length, 7);
  assert.equal(effects.at(-1).direction, 'right');
});

test('Mattermost dial sensitivity is scoped to chat mode and resets across modes and processes', () => {
  const { controller: c, effects } = setup();
  const mm = { app: 'mattermost', pid: 42, mattermostProfile: true };
  const pair = () => { c.down('1', mm); c.down('2', mm); c.up('1'); c.up('2'); };
  c.rotate('left', mm); c.rotate('left', mm);
  pair();
  c.rotate('left', mm); c.rotate('left', mm); c.rotate('left', mm);
  assert.equal(effects.filter(e => e.type === 'mattermost.rotate' && e.zone === 'messages').length, 3);
  pair();
  c.rotate('left', mm);
  assert.equal(effects.at(-1).zone, 'chats');
  c.rotate('left', { ...mm, pid: 43 });
  assert.equal(effects.at(-1).context.pid, 43);
  c.rotate('left', other);
  assert.equal(effects.at(-1).type, 'scroll');
  c.rotate('left', mm);
  assert.equal(effects.at(-1).type, 'mattermost.rotate');
});

test('pair opens switcher and consumes both short and long actions', () => {
  const { controller: c, timers: t, effects } = setup();
  c.down('3', other); t.advance(50); c.down('2', other); t.advance(4000); c.up('3'); c.up('2');
  c.rotate('right', other); c.rotate('right', other); c.dialDown(other); c.dialUp();
  assert.deepEqual(types(effects), ['switcher.open', 'switcher.move', 'switcher.select']);
});

test('switcher dial requires two ticks initially, then averages three ticks per two moves', () => {
  const { controller: c, effects } = setup();
  c.down('2', other); c.down('3', other); c.up('2'); c.up('3');
  const move = direction => c.rotate(direction, other);
  move('right');
  assert.deepEqual(types(effects), ['switcher.open']);
  move('right'); move('right');
  assert.deepEqual(effects.slice(1), [{ type: 'switcher.move', direction: 'right' }, { type: 'switcher.move', direction: 'right' }]);
  move('right');
  assert.equal(effects.length, 3);
  move('left'); // Direction changes respond immediately, discarding the remainder.
  assert.deepEqual(effects.at(-1), { type: 'switcher.move', direction: 'left' });
  move('left');
  assert.equal(effects.length, 4);
  move('left');
  assert.deepEqual(effects.at(-1), { type: 'switcher.move', direction: 'left' });
  assert.equal(effects.length, 5);
});

test('ending or resetting switcher discards partial dial movement without changing other modes', () => {
  for (const end of ['select', 'cancel', 'timeout', 'reset']) {
    const { controller: c, effects } = setup();
    const open = () => { c.down('2', other); c.down('3', other); c.up('2'); c.up('3'); };
    open(); c.rotate('right', other);
    if (end === 'select') { c.dialDown(other); c.dialUp(); }
    else if (end === 'cancel') { c.down('3', other); c.up('3'); }
    else if (end === 'timeout') c.expireSwitcher();
    else c.reset();
    c.rotate('right', other);
    assert.equal(effects.at(-1).type, 'scroll', end);
    open(); c.rotate('right', other);
    assert.equal(effects.at(-1).type, 'switcher.open', end);
    c.rotate('right', other);
    assert.deepEqual(effects.at(-1), { type: 'switcher.move', direction: 'right' }, end);
  }
});

test('reversing a suppressed first tick waits for a second tick before moving', () => {
  const { controller: c, effects } = setup();
  c.down('2', other); c.down('3', other); c.up('2'); c.up('3');
  c.rotate('left', other); c.rotate('right', other);
  assert.deepEqual(types(effects), ['switcher.open']);
  c.rotate('right', other);
  assert.deepEqual(effects.at(-1), { type: 'switcher.move', direction: 'right' });
  c.rotate('left', other);
  assert.deepEqual(effects.at(-1), { type: 'switcher.move', direction: 'left' });
  assert.equal(effects.length, 3);
});

test('long emergency press never also cancels and carries original target', () => {
  const { controller: c, timers: t, effects } = setup();
  c.down('3', other); t.advance(3001); c.up('3');
  assert.deepEqual(effects, [{ type: 'application.forceQuit', context: other }]);
});

test('holding cancel in the app switcher cancels instead of quitting the switcher', () => {
  const { controller: c, timers: t, effects } = setup();
  c.down('2', other); c.down('3', other); c.up('2'); c.up('3');
  c.down('3', { app: 'other', pid: 123 }); t.advance(1000); c.up('3');
  assert.deepEqual(types(effects), ['switcher.open', 'switcher.cancel']);
});

test('button holds trigger voice or emergency close at two seconds without short actions', () => {
  for (const [button, expected] of [['1', 'voice.start'], ['3', 'application.forceQuit']]) {
    const { controller: c, timers, effects } = setup();
    c.down(button, codex); timers.advance(1999); assert.deepEqual(effects, []);
    timers.advance(1); c.up(button); assert.deepEqual(types(effects), [expected]);
  }
});

test('release before two seconds keeps the short action, including delayed event processing', () => {
  const { controller: c, timers, effects } = setup();
  const timing = { at: 0, releasedAt: null };
  c.down('1', codex, timing); timing.releasedAt = 1999; timers.advance(3000); c.up('1');
  assert.deepEqual(types(effects), ['dictation.toggle']);
  c.down('3', codex); c.reset(); timers.advance(2500); c.up('3');
  assert.deepEqual(types(effects), ['dictation.toggle']);
});

test('a delayed release at two seconds fires only the hold action', () => {
  const { controller: c, timers, effects } = setup();
  const timing = { at: 0, releasedAt: null };
  c.down('1', codex, timing); timing.releasedAt = 2000; timers.advance(2500); c.up('1');
  assert.deepEqual(types(effects), ['voice.start']);
});

test('button 2 no longer selects a model after a two-second hold', () => {
  const { controller: c, timers, effects } = setup();
  c.down('2', codex); timers.advance(2200); c.up('2');
  assert.deepEqual(types(effects), ['codex.submit']);
});

test('Codex 1+2 sends one steer action and consumes both releases and holds', () => {
  for (const buttons of [['1', '2'], ['2', '1']]) {
    const { controller: c, timers, effects } = setup();
    const context = { app: 'codex', pid: 42 };
    c.down(buttons[0], context); timers.advance(80); c.down(buttons[1], context);
    assert.deepEqual(effects, [{ type: 'codex.steer', context }]);
    timers.advance(4000); c.up(buttons[0]); c.up(buttons[1]);
    assert.deepEqual(types(effects), ['codex.steer']);
  }
});

test('Codex 1+2 never combines presses from another process or cancelled gesture', () => {
  const { controller: c, timers, effects } = setup();
  const context = { app: 'codex', pid: 42 };
  c.down('1', context); c.down('2', { app: 'codex', pid: 43 });
  timers.advance(2000); c.up('1'); c.up('2');
  assert.ok(!types(effects).includes('codex.steer'));
  const timing = { at: 2000, releasedAt: null, cancelled: true };
  c.down('1', context, timing); c.down('2', context); c.up('1'); c.up('2');
  assert.ok(!types(effects).includes('codex.steer'));
});

test('a cancelled physical press cannot open the switcher or block the next Codex gesture', () => {
  const { controller: c, effects } = setup();
  const context = { app: 'codex', pid: 42 };
  const queued = { at: 0, releasedAt: null };
  c.down('2', context, queued);
  queued.cancelled = true;
  c.down('3', context); c.up('2'); c.up('3');
  assert.deepEqual(types(effects), ['dictation.cancel']);
  effects.length = 0;
  c.down('1', context, queued); c.dialDown(context, queued);
  c.down('1', context); c.down('2', context); c.up('1'); c.up('2');
  c.dialDown(context); c.dialUp();
  assert.deepEqual(types(effects), ['codex.steer', 'codex.openSelectedChat']);
});

test('Codex dial selects and opens chats without changing modes', () => {
  const { controller: c, effects } = setup();
  c.rotate('left', codex); c.dialDown(codex); c.dialUp();
  c.rotate('right', codex);
  c.down('1', codex); c.up('1'); c.down('2', codex); c.up('2'); c.down('3', codex); c.up('3');
  assert.deepEqual(types(effects), ['codex.rotate', 'codex.openSelectedChat', 'codex.rotate', 'dictation.toggle', 'codex.submit', 'dictation.cancel']);
});

test('dial hold enters navigation and select exits it', () => {
  const { controller: c, timers: t, effects } = setup();
  c.dialDown(safari); t.advance(3000);
  assert.deepEqual(effects, []);
  t.advance(1); c.dialUp(); c.rotate('left', safari);
  c.down('2', safari); c.up('2'); c.down('3', safari); c.up('3'); c.dialDown(safari); c.dialUp();
  assert.deepEqual(types(effects), ['mode.changed', 'navigation.move', 'media.play', 'media.pause', 'navigation.activate', 'mode.changed']);
  assert.equal(effects.at(-1).mode, 'normal');
});

test('reset cancels a pending long press and closes the switcher', () => {
  const { controller: c, timers: t, effects } = setup();
  c.down('3', other); c.reset(); t.advance(1000);
  c.down('2', other); c.down('3', other); c.reset();
  assert.deepEqual(types(effects), ['switcher.open', 'switcher.cancel']);
});

test('dictation works across apps and button 2 still moves browser tabs', () => {
  const { controller: c, effects } = setup();
  c.down('1', safari); c.up('1'); c.down('2', safari); c.up('2'); c.down('1', other); c.up('1');
  assert.deepEqual(types(effects), ['dictation.toggle', 'browser.nextTab', 'dictation.toggle']);
});

test('system profile scrolls and the switcher takes priority over scroll', () => {
  const { controller: c, timers: t, effects } = setup();
  const system = { ...codex, systemSwitcherOnly: true };
  for (const button of ['1', '2', '3']) {
    c.down(button, system); t.advance(4000); c.up(button);
  }
  c.rotate('left', system); c.rotate('right', system); c.dialDown(system); t.advance(4000); c.dialUp();
  assert.deepEqual(effects, [
    { type: 'scroll', direction: 'left', context: system },
    { type: 'scroll', direction: 'right', context: system },
  ]);
  effects.length = 0;

  c.down('2', system); c.down('3', system); c.up('2'); c.up('3');
  c.rotate('right', system); c.rotate('right', system); c.dialDown(system); t.advance(4000); c.dialUp();
  c.down('2', system); c.down('3', system); c.up('2'); c.up('3');
  c.down('3', system); c.up('3');
  assert.deepEqual(types(effects), ['switcher.open', 'switcher.move', 'switcher.select', 'switcher.open', 'switcher.cancel']);
});

test('a pending press cannot form a chord across profile modes', () => {
  const { controller: c, effects } = setup();
  c.down('2', { ...other, systemSwitcherOnly: true });
  c.down('3', other);
  assert.equal(effects.some(effect => effect.type === 'switcher.open'), false);
  c.reset();
});

test('Chrome profile maps tab, page and adjustment modes without emitting single actions for chords', () => {
  const { controller: c, effects } = setup();
  const chrome = { app: 'chrome', pid: 42, browserProfile: true };
  const press = key => { c.down(key, chrome); c.up(key); };
  const pair = (a, b) => { c.down(a, chrome); c.down(b, chrome); c.up(a); c.up(b); };

  c.rotate('left', chrome); c.rotate('right', chrome); c.dialDown(chrome); c.dialUp(); press('2'); press('3');
  pair('1', '2'); c.rotate('left', chrome); c.rotate('right', chrome);
  c.dialDown(chrome); c.dialUp(); press('1'); c.rotate('right', chrome); press('1');
  pair('2', '1'); c.rotate('left', chrome);
  assert.deepEqual(types(effects), [
    'chrome.previousTab', 'chrome.nextTab', 'media.toggle', 'chrome.back',
    'chrome.focusPage', 'chrome.zone', 'chrome.pageMove', 'chrome.pageMove',
    'chrome.pageActivate', 'chrome.zone', 'browser.adjust', 'chrome.zone',
    'chrome.zone', 'chrome.previousTab',
  ]);
  assert.deepEqual(effects.filter(item => item.type === 'chrome.zone').map(item => item.zone), ['page', 'adjust', 'page', 'tabs']);
  assert.deepEqual(effects.filter(item => item.type === 'chrome.pageMove').map(item => item.direction), ['left', 'right']);
});

test('Chrome switcher preserves its page mode and does not fire media or back', () => {
  const { controller: c, effects, timers } = setup();
  const chrome = { app: 'chrome', pid: 42, browserProfile: true };
  const pair = (a, b) => { c.down(a, chrome); c.down(b, chrome); c.up(a); c.up(b); };
  pair('1', '2'); c.down('1', chrome); c.up('1');
  pair('2', '3'); c.rotate('left', chrome); c.rotate('left', chrome); c.dialDown(chrome); timers.advance(4000); c.dialUp();
  c.rotate('right', chrome);
  assert.deepEqual(types(effects), ['chrome.focusPage', 'chrome.zone', 'chrome.zone', 'switcher.open', 'switcher.move', 'switcher.select', 'chrome.zone', 'browser.adjust']);
  assert.equal(effects.at(-2).zone, 'adjust');
  c.reset(); c.rotate('right', chrome);
  assert.equal(effects.at(-1).type, 'chrome.nextTab');
});

test('Chrome chord does not combine with a pending press from another profile', () => {
  const { controller: c, effects } = setup();
  c.down('1', { app: 'chrome', browserProfile: true });
  c.down('2', { app: 'chrome' });
  assert.equal(effects.some(item => item.type === 'chrome.zone'), false);
  c.reset();
});

test('Telegram profile isolates voice, submit and the two navigation areas', () => {
  const { controller: c, effects } = setup();
  const tg = { app: 'telegram', pid: 42, telegramProfile: true };
  const press = key => { c.down(key, tg); c.up(key); };
  const pair = (a, b) => { c.down(a, tg); c.down(b, tg); c.up(a); c.up(b); };
  press('1'); press('2'); press('3');
  c.rotate('left', tg); pair('1', '2'); c.rotate('right', tg);
  c.dialDown(tg); c.dialUp(); pair('2', '3');
  c.rotate('right', tg); c.rotate('right', tg); c.dialDown(tg); c.dialUp();
  assert.deepEqual(types(effects), ['telegram.dictation', 'telegram.finishDictation', 'telegram.cancelOrClear', 'telegram.scroll', 'telegram.zone', 'telegram.scroll', 'telegram.submit', 'switcher.open', 'switcher.move', 'switcher.select']);
  assert.equal(effects[3].zone, 'chats'); assert.equal(effects[5].zone, 'messages');
  c.reset(); c.rotate('left', tg); assert.equal(effects.at(-1).zone, 'chats');
});

test('Telegram chords do not combine with another profile or another process', () => {
  const { controller: c, effects } = setup();
  c.down('1', { app: 'telegram', pid: 42, telegramProfile: true });
  c.down('2', { app: 'telegram', pid: 43, telegramProfile: true });
  assert.equal(effects.some(item => item.type === 'telegram.zone'), false);
  c.reset();
  c.down('1', { app: 'telegram', pid: 42, telegramProfile: true });
  c.down('2', { app: 'telegram', pid: 42 });
  assert.equal(effects.some(item => item.type === 'telegram.zone'), false);
  c.reset();
});

test('Mattermost only switches between chats and messages; buttons and dial do not act', () => {
  const { controller: c, timers, effects } = setup();
  const mm = { app: 'mattermost', pid: 51, mattermostProfile: true };
  const press = button => { c.down(button, mm); c.up(button); };
  const pair = () => { c.down('1', mm); c.down('2', mm); c.up('1'); c.up('2'); };
  for (const button of ['1', '2', '3']) press(button);
  c.down('1', mm); timers.advance(4000); c.up('1');
  c.dialDown(mm); timers.advance(4000); c.dialUp();
  assert.deepEqual(effects, []);
  c.rotate('left', mm); pair(); c.rotate('right', mm); pair(); c.rotate('left', mm);
  assert.deepEqual(effects.filter(e => e.type === 'mattermost.zone').map(e => [e.previousZone, e.zone]), [
    ['chats', 'messages'], ['messages', 'chats'],
  ]);
  assert.deepEqual(effects.filter(e => e.type === 'mattermost.rotate').map(e => e.zone), ['chats', 'messages', 'chats']);
  assert.ok(effects.every(e => e.context === mm));
});

test('Mattermost preserves the system app switcher and its selected area', () => {
  const { controller: c, timers, effects } = setup();
  const mm = { app: 'mattermost', pid: 51, mattermostProfile: true };
  c.down('1', mm); c.down('2', mm); c.up('1'); c.up('2');
  c.down('2', mm); c.down('3', mm); timers.advance(4000); c.up('2'); c.up('3');
  c.rotate('left', mm); c.rotate('left', mm);
  c.dialDown(mm); timers.advance(4000); c.dialUp();
  c.rotate('right', mm);
  assert.deepEqual(types(effects), ['mattermost.zone', 'switcher.open', 'switcher.move', 'switcher.select', 'mattermost.rotate']);
  assert.equal(effects.at(-1).zone, 'messages');
});

test('Mattermost refuses invalid and mixed profile targets, including cross-process chords', () => {
  const { controller: c, timers, effects } = setup();
  const mm = { app: 'mattermost', pid: 51, mattermostProfile: true };
  c.down('1', { ...mm, pid: 0 }); c.up('1');
  c.dialDown({ ...mm, app: 'other' }); c.dialUp(); c.rotate('right', { ...mm, pid: 0 });
  assert.deepEqual(effects, []);
  c.down('1', mm); c.down('2', { ...mm, pid: 52 }); timers.advance(4000); c.up('1'); c.up('2');
  assert.equal(effects.some(e => e.type === 'mattermost.zone' || e.type === 'mattermost.threads'), false);
  c.reset(); effects.length = 0;
  c.down('1', mm); c.down('2', { app: 'telegram', pid: 51, telegramProfile: true });
  assert.equal(effects.some(e => e.type === 'mattermost.zone' || e.type === 'telegram.zone'), false);
  c.reset(); effects.length = 0;
  const system = { ...mm, systemSwitcherOnly: true };
  c.down('2', system); c.down('3', system); c.up('2'); c.up('3');
  c.rotate('right', system); c.rotate('right', system); c.dialDown(system); c.dialUp();
  assert.deepEqual(types(effects), ['switcher.open', 'switcher.move', 'switcher.select']);
});

test('Mattermost process change resets its area and invalidates held gestures', () => {
  const { controller: c, timers, effects } = setup();
  const mm = { app: 'mattermost', pid: 51, mattermostProfile: true };
  c.down('1', mm); c.down('2', mm); c.up('1'); c.up('2');
  c.down('1', mm);
  c.rotate('left', { ...mm, pid: 52 }); timers.advance(4000); c.up('1');
  assert.deepEqual(types(effects), ['mattermost.zone', 'mattermost.rotate']);
  assert.equal(effects.at(-1).zone, 'chats');
  assert.equal(effects.at(-1).context.pid, 52);
});

test('leaving Mattermost invalidates its pending hold and resets its area', () => {
  const { controller: c, timers, effects } = setup();
  const mm = { app: 'mattermost', pid: 51, mattermostProfile: true };
  c.down('1', mm); c.down('2', mm); c.up('1'); c.up('2');
  c.down('1', mm); c.rotate('right', other); timers.advance(4000); c.up('1');
  c.rotate('left', mm);
  assert.deepEqual(types(effects), ['mattermost.zone', 'scroll', 'mattermost.rotate']);
  assert.equal(effects.at(-1).zone, 'chats');
});

test('a stale Mattermost profile with another foreground app cancels its pending hold', () => {
  const { controller: c, timers, effects } = setup();
  const mm = { app: 'mattermost', pid: 51, mattermostProfile: true };
  c.down('1', mm); c.rotate('right', { ...mm, app: 'other', pid: 52 });
  timers.advance(4000); c.up('1');
  assert.deepEqual(effects, []);
});

test('Yandex Music maps the buttons and dial to its own controls', () => {
  const { controller: c, timers, effects } = setup();
  const music = { app: 'yandex-music', pid: 73, bundleId: 'ru.yandex.desktop.music' };
  for (const button of ['1', '2', '3']) { c.down(button, music); c.up(button); }
  c.rotate('left', music); c.rotate('right', music);
  c.dialDown(music); timers.advance(4000); c.dialUp();
  assert.deepEqual(types(effects), ['music.previous', 'music.toggle', 'music.next', 'music.volume', 'music.volume']);
  assert.deepEqual(effects.slice(-2).map(effect => effect.direction), ['left', 'right']);
  assert.ok(effects.every(effect => effect.context === music));
});

test('music previous is sent on press once, without interfering with the app switcher', () => {
  const { controller: c, timers, effects } = setup();
  const music = { app: 'yandex-music', pid: 73 };
  c.down('1', music);
  assert.deepEqual(effects, [{ type: 'music.previous', context: music }]);
  c.down('1', music); timers.advance(4000); c.up('1');
  assert.deepEqual(types(effects), ['music.previous']);
  c.down('2', music); c.down('3', music); c.up('2'); c.up('3');
  c.down('1', music); c.up('1');
  assert.deepEqual(types(effects), ['music.previous', 'switcher.open']);
  c.dialDown(music); c.dialUp();
  assert.deepEqual(types(effects), ['music.previous', 'switcher.open', 'switcher.select']);
});

test('cancelled and non-music profile presses do not trigger music previous', () => {
  const { controller: c, effects } = setup();
  const music = { app: 'yandex-music', pid: 73 };
  c.down('1', music, { at: 0, releasedAt: null, cancelled: true }); c.up('1');
  c.down('1', { ...music, systemSwitcherOnly: true }); c.up('1');
  assert.deepEqual(effects, []);
  c.down('1', codex); assert.deepEqual(effects, []);
  c.up('1'); assert.deepEqual(types(effects), ['dictation.toggle']);
});

test('holding 2 in Yandex Music invokes wave once without toggling playback', () => {
  const { controller: c, timers, effects } = setup();
  const music = { app: 'yandex-music', pid: 73 };
  c.down('2', music); timers.advance(3000); assert.deepEqual(effects, []);
  timers.advance(1); c.up('2');
  assert.deepEqual(effects, [{ type: 'music.wave', context: music }]);
  c.down('2', music); timers.advance(3000); c.up('2');
  assert.deepEqual(types(effects), ['music.wave', 'music.toggle']);
});

test('music leaves 2+3 and the dial available for the app switcher', () => {
  const { controller: c, timers, effects } = setup();
  const music = { app: 'yandex-music', pid: 73 };
  c.down('2', music); timers.advance(50); c.down('3', music);
  timers.advance(4000); c.up('2'); c.up('3');
  c.rotate('right', music); c.rotate('right', music); c.dialDown(music); c.dialUp();
  assert.deepEqual(types(effects), ['switcher.open', 'switcher.move', 'switcher.select']);
});

test('music does not inherit voice and force quit on long presses', () => {
  const { controller: c, timers, effects } = setup();
  const music = { app: 'yandex-music', pid: 73 };
  for (const button of ['1', '3']) { c.down(button, music); timers.advance(4000); c.up(button); }
  assert.deepEqual(types(effects), ['music.previous', 'music.next']);
});

test('music and a different foreground app cannot form a chord together', () => {
  const { controller: c, effects } = setup();
  c.down('2', { app: 'yandex-music', pid: 73 });
  c.down('3', { app: 'other', pid: 74 });
  assert.equal(effects.some(effect => effect.type === 'switcher.open'), false);
  c.reset();
});
