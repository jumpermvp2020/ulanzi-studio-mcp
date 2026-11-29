import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { SystemClient } from './plugin/system_client.js';

function controlledClient(options = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const writes = [], scheduled = [], active = new Map();
  let next = 0;
  child.stdin.on('data', chunk => writes.push(...chunk.toString().trim().split('\n').filter(Boolean).map(JSON.parse)));
  const timers = {
    setTimeout(callback, delay) { const id = ++next; active.set(id, callback); scheduled.push({ id, delay }); return id; },
    clearTimeout(id) { active.delete(id); },
  };
  const client = new SystemClient('unused', { ...options, spawnProcess: () => child, timers, now: () => 123456 });
  return { client, child, writes, scheduled, active };
}

test('Mattermost requests receive a client-controlled expiry before their timeout', async () => {
  const { client, child, writes, scheduled } = controlledClient();
  try {
    const pending = client.request({ op: 'mattermostMessageFocus', pid: 7, expiresAt: 999999999 });
    assert.deepEqual(writes[0], { op: 'mattermostMessageFocus', pid: 7, expiresAt: 130456, id: 1 });
    assert.equal(scheduled[0].delay, 9000);
    child.stdout.write(JSON.stringify({ id: 1, ok: true }) + '\n');
    assert.equal((await pending).ok, true);
    const status = client.request({ op: 'status' });
    assert.deepEqual(writes[1], { op: 'status', id: 2 });
    assert.equal(scheduled[1].delay, 3000);
    child.stdout.write(JSON.stringify({ id: 2, ok: true }) + '\n');
    await status;
    const codex = client.request({ op: 'codexComposerState' });
    assert.deepEqual(writes[2], { op: 'codexComposerState', id: 3 });
    assert.equal(scheduled[2].delay, 10000);
    child.stdout.write(JSON.stringify({ id: 3, ok: true }) + '\n');
    await codex;
  } finally { client.close(); }
});

test('late helper response cannot resolve a timed-out Mattermost request', async () => {
  const { client, child, writes, scheduled, active } = controlledClient();
  try {
    const pending = client.request({ op: 'mattermostOpenThread', pid: 7 });
    const rejected = assert.rejects(pending, /Системный помощник не ответил/);
    active.get(scheduled[0].id)();
    await rejected;
    child.stdout.write(JSON.stringify({ id: writes[0].id, ok: true }) + '\n');
    assert.equal(client.pending.size, 0);
    const next = client.request({ op: 'status' });
    child.stdout.write(JSON.stringify({ id: writes[1].id, ok: true }) + '\n');
    assert.equal((await next).ok, true);
  } finally { client.close(); }
});

test('Codex dictation actions expire before the client timeout', async () => {
  const { client, child, writes, scheduled } = controlledClient();
  try {
    const pending = client.request({ op: 'codexDictationToggle', pid: 7, expiresAt: 999999999 });
    assert.deepEqual(writes[0], { op: 'codexDictationToggle', pid: 7, expiresAt: 130456, id: 1 });
    assert.equal(scheduled[0].delay, 10000);
    child.stdout.write(JSON.stringify({ id: 1, ok: true }) + '\n');
    await pending;
  } finally { client.close(); }
});

test('queued Codex composer commands carry an expiry earlier than the client timeout', async () => {
  const { client, child, writes, scheduled } = controlledClient();
  try {
    for (const op of ['codexSteer', 'codexSubmitOrSteer', 'codexClear', 'codexCancelDictation']) {
      const pending = client.request({ op, pid: 7 });
      const request = writes.at(-1);
      assert.equal(request.expiresAt, 130456);
      assert.equal(scheduled.at(-1).delay, 10000);
      child.stdout.write(JSON.stringify({ id: request.id, ok: true }) + '\n');
      await pending;
    }
  } finally { client.close(); }
});

test('custom longer client timeout is retained for Mattermost without extending the expiry', async () => {
  const { client, child, writes, scheduled } = controlledClient({ timeoutMs: 12000 });
  try {
    const pending = client.request({ op: 'mattermostThreadScroll', pid: 7 });
    assert.equal(writes[0].expiresAt, 130456);
    assert.equal(scheduled[0].delay, 12000);
    child.stdout.write(JSON.stringify({ id: writes[0].id, ok: true }) + '\n');
    await pending;
  } finally { client.close(); }
});

test('native helper responds to read-only status and rejects unknown actions', async () => {
  const client = new SystemClient(fileURLToPath(new URL('./plugin/system-helper', import.meta.url)));
  try {
    const [status, unknown, refused, play, pause, wrongCodex] = await Promise.all([
      client.request({ op: 'status' }), client.request({ op: 'invalid' }), client.request({ op: 'forceQuit', pid: -1 }),
      client.request({ op: 'mediaClassify', label: 'Play (k)' }), client.request({ op: 'mediaClassify', label: 'Пауза' }),
      client.request({ op: 'codexCancelDictation', pid: -1 }),
    ]);
    assert.equal(status.ok, true);
    assert.equal(typeof status.trusted, 'boolean');
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error, 'unknown-operation');
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'frontmost-app-changed');
    assert.equal(play.kind, 'play');
    assert.equal(pause.kind, 'pause');
    assert.equal(wrongCodex.ok, false);
  } finally { client.close(); }
});

test('native helper rejects expired submit, clear and cancel before inspecting the chat', async () => {
  const client = new SystemClient(fileURLToPath(new URL('./plugin/system-helper', import.meta.url)), { now: () => 0 });
  try {
    for (const op of ['codexSubmitOrSteer', 'codexClear', 'codexCancelDictation']) {
      const result = await client.request({ op, pid: -1 });
      assert.equal(result.ok, false);
      assert.equal(result.outcome, 'not_sent');
      assert.match(result.error, /устарела/);
    }
  } finally { client.close(); }
});
