import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('native browser helper distinguishes actual media evidence and refuses invalid targets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ulanzi-browser-native-'));
  const binary = join(dir, 'helper');
  try {
    execFileSync('swiftc', [fileURLToPath(new URL('./plugin/system_helper.swift', import.meta.url)), '-o', binary], { timeout: 60000, stdio: 'pipe' });
    const evidence = (role, identifier, label, youtubeHost) => ({ op: 'browserMediaEvidenceClassify', role, identifier, label, youtubeHost });
    const requests = [
      evidence('AXVideo', '', '', false),
      evidence('AXGroup', '', 'Video player', false),
      evidence('AXGroup', '', 'YouTube Video Player', true),
      evidence('AXGroup', '', 'Видеоплеер YouTube', true),
      evidence('AXGroup', 'movie_player', '', true),
      evidence('AXGroup', 'movie_player', '', false),
      evidence('AXButton', '', 'Play', false),
      evidence('AXGroup', '', 'video player controls', false),
      { op: 'chromeAdjustClassify', role: 'AXSlider' },
      { op: 'chromeAdjustClassify', role: 'AXMenuItem' },
      { op: 'chromeAdjustClassify', role: 'AXTextField' },
      { op: 'browserPageAction', pid: -1, action: 'activate' },
      { op: 'chromeMediaToggle', pid: -1 },
      { op: 'browserHotkeySequence', pid: -1, codes: [55, 58, 124] },
      { op: 'browserModifierGuardClassify', keys: [] },
      { op: 'browserModifierGuardClassify', keys: [55] },
      { op: 'browserModifierGuardClassify', keys: [54] },
      { op: 'browserModifierGuardClassify', keys: [58, 62] },
      { op: 'browserModifierGuardClassify', keys: [12, 48] },
      { op: 'browserShortcutClassify', codes: [55, 58, 124], heldBefore: [] },
      { op: 'browserShortcutClassify', codes: [55, 123], heldBefore: [] },
      { op: 'browserShortcutClassify', codes: [58, 56, 48], heldBefore: [] },
      { op: 'browserShortcutClassify', codes: [59, 56, 48], heldBefore: [54, 60] },
      { op: 'browserShortcutClassify', codes: [55, 16], heldBefore: [] },
      { op: 'browserShortcutClassify', codes: [56, 48], heldBefore: [] },
      { op: 'browserShortcutClassify', codes: [48], heldBefore: [] },
      { op: 'browserShortcutClassify', codes: [55, 58, 123], heldBefore: [] },
      { op: 'browserShortcutClassify', codes: [55, 58, 124], heldBefore: [] },
    ];
    const input = requests.map((value, id) => JSON.stringify({ ...value, id })).join('\n') + '\n';
    const results = execFileSync(binary, { input, encoding: 'utf8', timeout: 10000 }).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(results.slice(0, 8).map(value => value.isMedia), [true, true, true, true, true, false, false, false]);
    assert.deepEqual(results.slice(8, 11).map(value => value.kind), ['slider', 'list', 'unknown']);
    assert.deepEqual(results.slice(11, 14).map(value => value.ok), [false, false, false]);
    assert.deepEqual(results.slice(14, 19).map(value => value.blocked), [false, true, true, true, false]);
    // Key-up preserves only actually held hardware modifiers; synthetic
    // Command/Option from a shortcut must not remain on the final key-up.
    assert.deepEqual(results.slice(14, 19).map(value => value.releaseFlags), [0, 0x100000, 0x100000, 0x0c0000, 0]);
    assert.deepEqual(results.slice(19, 22).map(value => [value.pressFlags, value.releaseFlags]), [
      [0x180000, 0], [0x100000, 0], [0x0a0000, 0],
    ]);
    assert.equal(results[22].error, 'browser-modifier-held');
    assert.equal(results[23].ok, false);
    // The synthetic key-down can pollute the live HID flags table. Model a
    // polluted table between down/up: release must instead use the snapshot
    // taken before down, so reversing direction does not block the next step
    // and the app switcher does not see a phantom Command.
    let syntheticFlags = 0;
    for (const step of results.slice(24, 28)) {
      syntheticFlags = step.pressFlags; // polluted state immediately after key-down
      syntheticFlags = step.releaseFlags; // key-up uses the earlier snapshot
      assert.equal(syntheticFlags & 0x1e0000, 0);
    }
    assert.equal(syntheticFlags & 0x100000, 0);
  } finally {
    try { unlinkSync(binary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    rmdirSync(dir);
  }
});
