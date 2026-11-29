import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHotkey, shortcutCharacter } from './plugin/keymap.js';

test('parses the current microphone shortcut and individual physical keys', () => {
  assert.deepEqual(parseHotkey('⌃ ⇧  D'), [59, 56, 2]);
  assert.deepEqual(parseHotkey('Fn'), [63]);
  assert.deepEqual(parseHotkey('Return'), [36]);
  assert.deepEqual(parseHotkey('Esc'), [53]);
  assert.deepEqual(parseHotkey('Ctrl+Shift+D'), [59, 56, 2]);
  assert.deepEqual(parseHotkey('RightOption'), [61]);
  assert.deepEqual(parseHotkey('RightControl+RightShift+D'), [62, 60, 2]);
});

test('layout-independent characters are limited to non-Option letter shortcuts', () => {
  assert.equal(shortcutCharacter(parseHotkey('Ctrl+Shift+V')), 'V');
  assert.equal(shortcutCharacter(parseHotkey('Ctrl+V')), 'v');
  assert.equal(shortcutCharacter(parseHotkey('Alt+V')), undefined);
  assert.equal(shortcutCharacter(parseHotkey('RightOption+V')), undefined);
  assert.equal(shortcutCharacter(parseHotkey('RightShift+V')), 'V');
  assert.equal(shortcutCharacter(parseHotkey('Ctrl+1')), undefined);
  assert.equal(shortcutCharacter(parseHotkey('Fn')), undefined);
});

test('rejects unsupported or ambiguous shortcuts', () => {
  for (const value of ['F13', 'A+B', 'Ctrl+Shift', 'Ctrl+Unknown']) {
    assert.throws(() => parseHotkey(value));
  }
});
