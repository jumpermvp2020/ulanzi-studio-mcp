import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('profile notices match the foreground app, resolve symlinks and skip Ulanzi', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ulanzi-profile-panel-'));
  const binary = join(dir, 'helper');
  const real = join(dir, 'Real.app'), other = join(dir, 'Other.app'), alias = join(dir, 'Alias.app');
  try {
    mkdirSync(real); mkdirSync(other); symlinkSync(real, alias);
    execFileSync('swiftc', [fileURLToPath(new URL('./plugin/indicator_helper.swift', import.meta.url)), '-o', binary], { timeout: 60000, stdio: 'pipe' });
    const match = (notice, bundle, front) => execFileSync(binary, ['--check-profile-target', Buffer.from(JSON.stringify(notice)).toString('base64'), bundle, front], { encoding: 'utf8', timeout: 10000 }).trim();
    assert.equal(match({ isDefault: false, appPath: real }, 'test.app', real), 'matched');
    assert.equal(match({ isDefault: false, appPath: alias }, 'test.app', real), 'matched');
    assert.equal(match({ isDefault: false, appPath: other }, 'test.app', real), 'skipped');
    assert.equal(match({ isDefault: false, appPath: null }, 'test.app', real), 'skipped');
    assert.equal(match({ isDefault: true }, 'test.app', real), 'matched');
    assert.equal(match({ isDefault: true }, 'ulanzi.UlanziStudio', real), 'skipped');
    assert.equal(match({ isDefault: true }, 'test.app', join(dir, 'missing.app')), 'skipped');
  } finally {
    if (existsSync(binary)) unlinkSync(binary);
    if (existsSync(alias)) unlinkSync(alias);
    if (existsSync(real)) rmdirSync(real);
    if (existsSync(other)) rmdirSync(other);
    rmdirSync(dir);
  }
});
