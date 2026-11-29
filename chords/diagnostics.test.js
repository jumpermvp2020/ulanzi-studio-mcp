import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDiagnostic } from './plugin/diagnostics.js';

test('diagnostics are private and exclude chat titles, contents and URLs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-log-test-'));
  try {
    const path = join(dir, 'vibe.jsonl');
    const log = createDiagnostic(path);
    log('event', { type: 'dialDown', app: 'codex', title: 'private title', content: 'private text', url: 'private url' });
    log('codex-dictation-request', {
      stage: 'cancel', outcome: 'not_sent', phase: 'recording', reason: 'dictation_recorder_unavailable',
      detail: 'final_buttons_changed', durationMs: 275, windowToken: 'private token', title: 'private title',
    });
    log('register', { mode: 'switcher-only' });
    log('register', { mode: 'browser' });
    log('register', { mode: 'private mode' });
    const text = readFileSync(path, 'utf8');
    assert.match(text, /dialDown/);
    assert.match(text, /switcher-only/);
    assert.match(text, /"mode":"browser"/);
    assert.doesNotMatch(text, /private/);
    const trace = text.split('\n').filter(Boolean).map(JSON.parse).find(record => record.event === 'codex-dictation-request');
    assert.equal(typeof trace.at, 'number');
    assert.equal(trace.stage, 'cancel');
    assert.equal(trace.phase, 'recording');
    assert.equal(trace.reason, 'dictation_recorder_unavailable');
    assert.equal(trace.detail, 'final_buttons_changed');
    assert.equal(trace.outcome, 'not_sent');
    assert.equal(trace.durationMs, 275);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const target = join(dir, 'target'); writeFileSync(target, 'unchanged');
    const link = join(dir, 'link'); symlinkSync(target, link);
    createDiagnostic(link)('event', { type: 'key' });
    assert.equal(readFileSync(target, 'utf8'), 'unchanged');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('diagnostics preserve logs over 128 KiB and truncate only above 2 MiB', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-log-limit-test-'));
  try {
    const path = join(dir, 'vibe.jsonl');
    const log = createDiagnostic(path);
    writeFileSync(path, Buffer.alloc(128 * 1024 + 1, 'x'));
    log('within-limit');
    assert.ok(statSync(path).size > 128 * 1024);
    assert.equal(readFileSync(path, 'utf8')[0], 'x');
    writeFileSync(path, Buffer.alloc(2 * 1024 * 1024 + 1, 'x'));
    log('over-limit');
    assert.ok(statSync(path).size < 1024);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).event, 'over-limit');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
