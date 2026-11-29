import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCapture } from './plugin/capture.js';
import { bindControl } from './plugin/bind_control.js';

test('capture records and suppresses actions, rejecting malformed sessions safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-capture-test-'));
  try {
    const flag = join(dir, 'capture.json'), recorded = [];
    const capture = createCapture(flag, (kind, data) => recorded.push({ kind, ...data }), () => 100);
    assert.equal(capture('down', { button: '1' }), false);
    writeFileSync(flag, JSON.stringify({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', expires: 200 }));
    assert.equal(capture('down', { button: '1' }), true);
    assert.equal(recorded[0].type, 'down');
    writeFileSync(flag, '{'); assert.equal(capture('down', { button: '1' }), true);
    writeFileSync(flag, JSON.stringify({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', expires: 50 }));
    assert.equal(capture('down', { button: '1' }), false);
    rmSync(flag); symlinkSync(join(dir, 'missing'), flag); assert.equal(capture('down', { button: '1' }), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('capture routes real plugin events away from all runtime actions', () => {
  const callbacks = {}, calls = [], recorded = [];
  const api = {};
  for (const name of ['onAdd', 'onParamFromApp', 'onKeyDown', 'onKeyUp', 'onDialDown', 'onDialUp', 'onDialRotate', 'onClear', 'onClose']) api[name] = fn => { callbacks[name] = fn; };
  const runtime = { event: (...args) => calls.push(args), close() {} };
  bindControl(api, runtime, () => {}, (type, data) => { recorded.push({ type, ...data }); return true; });
  callbacks.onAdd({ actionid: '3', param: { Control: 'key', Position: '0_2' } });
  callbacks.onAdd({ actionid: 'd', param: { Control: 'dial', Position: '0_3' } });
  callbacks.onKeyDown({ actionid: '3' }); callbacks.onKeyUp({ actionid: '3' });
  callbacks.onDialDown({ actionid: 'd' }); callbacks.onDialRotate({ actionid: 'd', rotateEvent: 'right' }); callbacks.onDialUp({ actionid: 'd' });
  assert.deepEqual(calls, []);
  assert.deepEqual(recorded.map(item => item.type), ['down', 'up', 'dialDown', 'rotate', 'dialUp']);
});
