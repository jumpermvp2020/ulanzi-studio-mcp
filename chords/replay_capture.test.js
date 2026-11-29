import test from 'node:test';
import assert from 'node:assert/strict';
import { replayCapture } from './replay_capture.js';

test('replay uses captured timing to distinguish chord, taps and hold', () => {
  const events = [
    { at: 0, type: 'down', button: '2' }, { at: 40, type: 'down', button: '3' },
    { at: 90, type: 'up', button: '2' }, { at: 100, type: 'up', button: '3' },
    { at: 200, type: 'dialDown' }, { at: 250, type: 'dialUp' },
    { at: 300, type: 'dialDown' }, { at: 3301, type: 'dialUp' },
    { at: 3350, type: 'rotate', direction: 'right' },
  ];
  const result = replayCapture(events, 'chrome');
  assert.deepEqual(result.effects, ['switcher.open', 'switcher.select', 'mode.changed', 'navigation.move']);
  assert.deepEqual(result.incomplete, []);
});
