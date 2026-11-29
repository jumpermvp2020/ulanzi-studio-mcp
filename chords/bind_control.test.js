import test from 'node:test';
import assert from 'node:assert/strict';
import { bindControl } from './plugin/bind_control.js';

test('routes Telegram profile independently and resets when modes change', () => {
  const callbacks = {}, events = [], api = {};
  for (const name of ['onAdd', 'onParamFromApp', 'onKeyDown', 'onKeyUp', 'onDialDown', 'onDialUp', 'onDialRotate', 'onClear', 'onClose']) api[name] = fn => { callbacks[name] = fn; };
  bindControl(api, { event: (...args) => events.push(args), close() {} });
  callbacks.onAdd({ actionid: 'tgkey', param: { Control: 'key', Position: '0_0', TelegramProfile: true } });
  callbacks.onAdd({ actionid: 'tgdial', param: { Control: 'dial', Position: '0_3', TelegramProfile: true } });
  callbacks.onAdd({ actionid: 'regular', param: { Control: 'key', Position: '0_1' } });
  callbacks.onKeyDown({ actionid: 'tgkey' }); callbacks.onKeyUp({ actionid: 'tgkey' });
  callbacks.onDialRotate({ actionid: 'tgdial', rotateEvent: 'right' });
  callbacks.onKeyDown({ actionid: 'regular' });
  assert.deepEqual(events, [['down', { button: '1', original: '', telegramProfile: true }], ['up', '1'], ['rotate', { direction: 'right', telegramProfile: true }], ['reset'], ['down', { button: '2', original: '' }]]);
});

test('routes only registered AU05 buttons and dial events, then resets when cleared', () => {
  const callbacks = {}, events = [];
  const api = {};
  for (const name of ['onAdd', 'onParamFromApp', 'onKeyDown', 'onKeyUp', 'onDialDown', 'onDialUp', 'onDialRotate', 'onClear', 'onClose']) api[name] = fn => { callbacks[name] = fn; };
  const runtime = { event: (...args) => { events.push(args); }, close: () => { events.push(['close']); } };
  bindControl(api, runtime);
  callbacks.onAdd({ actionid: 'a', param: { Control: 'key', Position: '0_1' } });
  callbacks.onAdd({ actionid: 'b', param: { Control: 'dial', Position: '0_3' } });
  callbacks.onKeyDown({ actionid: 'unknown' });
  callbacks.onKeyDown({ actionid: 'a' }); callbacks.onKeyUp({ actionid: 'a' });
  callbacks.onDialDown({ actionid: 'b' }); callbacks.onDialRotate({ actionid: 'b', rotateEvent: 'hold-left' }); callbacks.onDialUp({ actionid: 'b' });
  callbacks.onClear({ param: [{ actionid: 'a' }] }); callbacks.onClose();
  assert.deepEqual(events, [['down', {button: '2', original: ''}], ['up', '2'], ['dialDown'], ['rotate', 'left'], ['dialUp'], ['reset'], ['reset'], ['close']]);
});

test('transports system mode and resets pending gestures when profile actions mix', () => {
  const callbacks = {}, events = [], diagnostics = [];
  const api = {};
  for (const name of ['onAdd', 'onParamFromApp', 'onKeyDown', 'onKeyUp', 'onDialDown', 'onDialUp', 'onDialRotate', 'onClear', 'onClose']) api[name] = fn => { callbacks[name] = fn; };
  bindControl(api, { event: (...args) => events.push(args), close() {} }, (event, details) => diagnostics.push({ event, ...details }));
  callbacks.onAdd({ actionid: 'old2', param: { Control: 'key', Position: '0_1' } });
  callbacks.onAdd({ actionid: 'new3', param: { Control: 'key', Position: '0_2', SystemSwitcherOnly: true } });
  callbacks.onAdd({ actionid: 'newdial', param: { Control: 'dial', Position: '0_3', SystemSwitcherOnly: true } });
  callbacks.onKeyDown({ actionid: 'old2' });
  callbacks.onKeyDown({ actionid: 'new3' });
  callbacks.onClear({ param: [{ actionid: 'old2' }] });
  callbacks.onKeyUp({ actionid: 'old2' });
  callbacks.onKeyUp({ actionid: 'new3' });
  callbacks.onDialDown({ actionid: 'newdial' });
  callbacks.onDialRotate({ actionid: 'newdial', rotateEvent: 'right' });
  callbacks.onDialUp({ actionid: 'newdial' });
  assert.deepEqual(events, [
    ['down', { button: '2', original: '' }], ['reset'],
    ['down', { button: '3', original: '', systemSwitcherOnly: true }], ['up', '3'],
    ['dialDown', { systemSwitcherOnly: true }], ['rotate', { direction: 'right', systemSwitcherOnly: true }], ['dialUp'],
  ]);
  assert.deepEqual(diagnostics.map(item => item.mode), ['normal', 'switcher-only', 'switcher-only']);
});

test('updates to an existing action reset a pending gesture before routing the new mode', () => {
  const callbacks = {}, events = [], api = {};
  for (const name of ['onAdd', 'onParamFromApp', 'onKeyDown', 'onKeyUp', 'onDialDown', 'onDialUp', 'onDialRotate', 'onClear', 'onClose']) api[name] = fn => { callbacks[name] = fn; };
  bindControl(api, { event: (...args) => events.push(args), close() {} });
  const param = { Control: 'key', Position: '0_1' };
  callbacks.onAdd({ actionid: 'same', param });
  callbacks.onKeyDown({ actionid: 'same' });
  callbacks.onParamFromApp({ actionid: 'same', param: { ...param, SystemSwitcherOnly: true } });
  callbacks.onKeyUp({ actionid: 'same' });
  assert.deepEqual(events, [['down', { button: '2', original: '' }], ['reset']]);
});

test('late releases from an older profile cannot submit in Codex or split its 1+2 chord', () => {
  for (const previousProfile of [{}, { TelegramProfile: true }]) {
    const callbacks = {}, events = [], api = {};
    for (const name of ['onAdd', 'onParamFromApp', 'onKeyDown', 'onKeyUp', 'onDialDown', 'onDialUp', 'onDialRotate', 'onClear', 'onClose']) api[name] = fn => { callbacks[name] = fn; };
    bindControl(api, { event: (...args) => events.push(args), close() {} });
    callbacks.onAdd({ actionid: 'old-mic', param: { Control: 'key', Position: '0_0', ...previousProfile } });
    callbacks.onAdd({ actionid: 'mic', param: { Control: 'key', Position: '0_0' } });
    callbacks.onAdd({ actionid: 'submit', param: { Control: 'key', Position: '0_1' } });
    const down = id => callbacks.onKeyDown({ actionid: id });
    const up = id => callbacks.onKeyUp({ actionid: id });
    down('old-mic'); down('mic'); down('mic'); up('old-mic');
    callbacks.onClear({ param: [{ actionid: 'old-mic' }] });
    down('submit'); up('old-mic'); up('submit'); up('mic'); up('mic');
    assert.deepEqual(events.map(event => [event[0], event[1]?.button ?? event[1]]), [
      ['down', '1'], ['reset', undefined], ['down', '1'], ['down', '2'], ['up', '2'], ['up', '1'],
    ]);
  }
});

test('capturing the release of a live press resets it and the next press works', () => {
  const callbacks = {}, events = [], api = {};
  for (const name of ['onAdd', 'onParamFromApp', 'onKeyDown', 'onKeyUp', 'onDialDown', 'onDialUp', 'onDialRotate', 'onClear', 'onClose']) api[name] = fn => { callbacks[name] = fn; };
  let capturing = false;
  bindControl(api, { event: (...args) => events.push(args), close() {} }, undefined, () => capturing);
  const key = { actionid: 'mic' };
  callbacks.onAdd({ ...key, param: { Control: 'key', Position: '0_0' } });
  callbacks.onKeyDown(key);
  capturing = true;
  callbacks.onKeyUp(key);
  callbacks.onKeyDown(key);
  capturing = false;
  callbacks.onKeyUp(key);
  callbacks.onKeyDown(key); callbacks.onKeyUp(key);
  assert.deepEqual(events.map(event => event[0]), ['down', 'reset', 'down', 'up']);
});

test('Chrome profile routes its flag for each physical control and resets on profile transition', () => {
  const callbacks = {}, events = [], modes = [], api = {};
  for (const name of ['onAdd', 'onParamFromApp', 'onKeyDown', 'onKeyUp', 'onDialDown', 'onDialUp', 'onDialRotate', 'onClear', 'onClose']) api[name] = fn => { callbacks[name] = fn; };
  bindControl(api, { event: (...args) => events.push(args), close() {} }, (_, detail) => modes.push(detail.mode));
  callbacks.onAdd({ actionid: 'chrome1', param: { Control: 'key', Position: '0_0', BrowserProfile: true } });
  callbacks.onAdd({ actionid: 'chromedial', param: { Control: 'dial', Position: '0_3', BrowserProfile: true } });
  callbacks.onAdd({ actionid: 'other', param: { Control: 'key', Position: '0_1' } });
  callbacks.onKeyDown({ actionid: 'chrome1' }); callbacks.onKeyUp({ actionid: 'chrome1' });
  callbacks.onDialDown({ actionid: 'chromedial' }); callbacks.onDialRotate({ actionid: 'chromedial', rotateEvent: 'left' }); callbacks.onDialUp({ actionid: 'chromedial' });
  callbacks.onKeyDown({ actionid: 'other' });
  assert.deepEqual(events, [
    ['profileActive', { browserProfile: true }],
    ['down', { button: '1', original: '', browserProfile: true }], ['up', '1'],
    ['dialDown', { browserProfile: true }], ['rotate', { direction: 'left', browserProfile: true }], ['dialUp'],
    ['reset'], ['down', { button: '2', original: '' }],
  ]);
  assert.deepEqual(modes, ['browser', 'browser', 'normal']);
});

test('restores Chrome profile notification if old profile clear arrives after registration', () => {
  const callbacks = {}, events = [], api = {};
  for (const name of ['onAdd', 'onParamFromApp', 'onKeyDown', 'onKeyUp', 'onDialDown', 'onDialUp', 'onDialRotate', 'onClear', 'onClose']) api[name] = fn => { callbacks[name] = fn; };
  bindControl(api, { event: (...args) => events.push(args), close() {} });
  callbacks.onAdd({ actionid: 'old', param: { Control: 'key', Position: '0_1' } });
  callbacks.onAdd({ actionid: 'new', param: { Control: 'key', Position: '0_1', BrowserProfile: true } });
  callbacks.onClear({ param: [{ actionid: 'old' }] });
  assert.deepEqual(events, [['profileActive', { browserProfile: true }], ['reset'], ['profileActive', { browserProfile: true }]]);
});
