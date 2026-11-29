import test from 'node:test';
import assert from 'node:assert/strict';
import { ChordEngine } from './plugin/engine.js';

function setup() {
  let now = 0, nextId = 0;
  const pending = new Map(), log = [];
  const timers = {
    setTimeout(fn, ms) { const id = ++nextId; pending.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { pending.delete(id); },
    advance(ms) { now += ms; for (const [id, item] of [...pending]) if (item.at <= now) { pending.delete(id); item.fn(); } },
  };
  const engine = new ChordEngine({ timers, windowMs: 180, onDown: c => log.push(`down:${c}`), onUp: c => log.push(`up:${c}`), onChord: a => log.push(`chord:${a}`) });
  engine.configure([{ keys: ['mic', 'ok'], action: 'A' }, { keys: ['mic', 'cancel'], action: 'B' }]);
  return { engine, timers, log };
}

test('a quick tap keeps one down/up pair', () => {
  const { engine, log } = setup(); engine.down('mic', 'fn'); engine.up('mic');
  assert.deepEqual(log, ['down:fn', 'up:fn']);
});

test('a long hold sends down before release and never repeats it', () => {
  const { engine, timers, log } = setup(); engine.down('mic', 'fn'); timers.advance(181); engine.down('mic', 'fn');
  assert.deepEqual(log, ['down:fn']); engine.up('mic'); assert.deepEqual(log, ['down:fn', 'up:fn']);
});

test('a two-key chord suppresses both singles and fires once', () => {
  const { engine, timers, log } = setup(); engine.down('mic', 'fn'); timers.advance(50); engine.down('ok', 'enter');
  timers.advance(500); engine.up('ok'); engine.up('mic'); assert.deepEqual(log, ['chord:A']);
});

test('a late second key preserves the first hold instead of firing a chord', () => {
  const { engine, timers, log } = setup(); engine.down('mic', 'fn'); timers.advance(181); engine.down('ok', 'enter');
  engine.up('ok'); engine.up('mic'); assert.deepEqual(log, ['down:fn', 'down:enter', 'up:enter', 'up:fn']);
});

test('reset releases held keys and drops pending keys safely', () => {
  const { engine, timers, log } = setup(); engine.down('mic', 'fn'); timers.advance(181); engine.down('cancel', 'escape'); engine.reset();
  timers.advance(500); assert.deepEqual(log, ['down:fn', 'up:fn']);
});

test('a third key does not trigger a second chord while a pair is held', () => {
  const { engine, log } = setup(); engine.down('mic', 'fn'); engine.down('ok', 'enter'); engine.down('cancel', 'escape');
  engine.up('mic'); engine.up('ok'); engine.up('cancel'); assert.deepEqual(log, ['chord:A', 'down:escape', 'up:escape']);
});
