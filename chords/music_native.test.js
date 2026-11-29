import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('системные медиаклавиши формируют парные события и отклоняют чужое приложение', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ulanzi-music-native-'));
  const binary = join(dir, 'helper');
  try {
    execFileSync('swiftc', [fileURLToPath(new URL('./plugin/system_helper.swift', import.meta.url)), '-o', binary], { timeout: 60000, stdio: 'pipe' });
    const requests = [
      ...['previous', 'toggle', 'next', 'volume'].map(action => ({ op: 'yandexMediaKeyPlan', action })),
      { op: 'yandexMediaKey', pid: -1, action: 'toggle' },
      { op: 'yandexMediaKey', pid: process.pid, action: 'next' },
      { op: 'yandexMediaKey', pid: process.pid, action: 'volume' },
      { op: 'yandexMusicAction', pid: process.pid, action: 'previous' },
      { op: 'yandexMusicAction', pid: process.pid, action: 'volume', direction: 'up' },
    ];
    const input = requests.map((value, id) => JSON.stringify({ ...value, id })).join('\n') + '\n';
    const result = execFileSync(binary, { input, encoding: 'utf8', timeout: 10000 }).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(result.slice(0, 3).map(({ down, up }) => [down, up]), [
      [(18 << 16) | (0xa << 8), (18 << 16) | (0xb << 8)],
      [(16 << 16) | (0xa << 8), (16 << 16) | (0xb << 8)],
      [(17 << 16) | (0xa << 8), (17 << 16) | (0xb << 8)],
    ]);
    assert.deepEqual(result.slice(3).map(value => value.error), [
      'invalid-music-action', 'music-window-unavailable', 'music-window-unavailable', 'invalid-music-action',
      'invalid-music-action', 'invalid-music-action',
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
