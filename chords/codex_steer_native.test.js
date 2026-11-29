import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('корректировка Codex проверяет запись и фазу диктовки и отпускает клавиши даже при прерывании', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ulanzi-codex-steer-'));
  const binary = join(dir, 'helper');
  try {
    execFileSync('swiftc', [fileURLToPath(new URL('./plugin/system_helper.swift', import.meta.url)), '-o', binary], { timeout: 60000, stdio: 'pipe' });
    assert.equal(execFileSync(binary, ['--check-codex-dictation-phase'], { encoding: 'utf8' }).trim(), 'codex-dictation-phase-ok');
    assert.equal(execFileSync(binary, ['--check-codex-steer-hotkey'], { encoding: 'utf8' }).trim(), 'codex-steer-hotkey-ok');
  } finally {
    try { unlinkSync(binary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    rmdirSync(dir);
  }
});
