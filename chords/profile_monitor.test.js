import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createProfileMonitor, readProfileActionIndex } from './plugin/profile_monitor.js';

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const positions = [
  { Control: 'key', Position: '0_0' },
  { Control: 'key', Position: '0_1' },
  { Control: 'key', Position: '0_2' },
  { Control: 'dial', Position: '0_3' },
];
const group = (profileId, start, appPath = null, isDefault = false) => ({
  profileId, appPath, isDefault,
  ids: positions.map((_, i) => uuid(start + i)),
});
const makeIndex = groups => new Map(groups.flatMap(g => g.ids.map(id => [id, { profileId: g.profileId, appPath: g.appPath, isDefault: g.isDefault }])));
const register = (monitor, g) => g.ids.forEach((actionid, i) => monitor.add({ actionid, param: positions[i] }));
const remove = (monitor, g) => monitor.clear({ param: g.ids.map(actionid => ({ actionid })) });
const fakeTimers = () => ({ setTimeout: () => 1, clearTimeout: () => {} });

test('indexes only safe, complete Vibe profiles and excludes duplicate action IDs', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ulanzi-profile-monitor-'));
  async function writeProfile(id, pageId, app, actionIds, options = {}) {
    const dir = path.join(root, `${id}.ulanziProfile`);
    await mkdir(path.join(dir, 'Profiles', pageId), { recursive: true });
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ Device: { Model: options.model ?? 'AU05' }, App: app, Pages: { Pages: [pageId] } }));
    const actions = Object.fromEntries(actionIds.map((actionId, i) => [String(i), { Action: 'com.ulanzi.ulanzistudio.chords.controlkey', ActionID: actionId }]));
    await writeFile(path.join(dir, 'Profiles', pageId, 'manifest.json'), JSON.stringify({ Controllers: [{ Actions: actions }] }));
    return dir;
  }
  try {
    const a = uuid(1), b = uuid(2), c = uuid(3), missing = uuid(4), duplicate = uuid(80);
    await writeProfile(a, uuid(101), '/Applications/Google Chrome.app', [uuid(11), duplicate]);
    await writeProfile(b, uuid(102), 'default', [uuid(12), duplicate]);
    await writeProfile(c, uuid(103), '/Applications/Safari.app', [uuid(13)], { model: 'other' });
    const bad = await writeProfile(missing, uuid(104), '/Applications/Bad.app', [uuid(14)]);
    await writeFile(path.join(bad, 'Profiles', uuid(104), 'manifest.json'), '{');
    await writeProfile(uuid(5), uuid(105), '/tmp/not-an-app', [uuid(15)]);
    await symlink(path.join(root, `${a}.ulanziProfile`), path.join(root, `${uuid(6)}.ulanziProfile`));
    const index = await readProfileActionIndex(root);
    assert.deepEqual(index.get(uuid(11)), { profileId: a, appPath: '/Applications/Google Chrome.app', isDefault: false });
    assert.deepEqual(index.get(uuid(12)), { profileId: b, appPath: null, isDefault: true });
    assert.equal(index.has(duplicate), false);
    assert.equal(index.has(uuid(13)), false);
    assert.equal(index.has(uuid(14)), false);
    assert.equal(index.has(uuid(15)), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('deduplicates four actions, handles startup overlap and both clear/add orders', async () => {
  const defaults = group(uuid(101), 1, null, true), codex = group(uuid(102), 11, '/Applications/ChatGPT.app');
  const browser = group(uuid(103), 21, '/Applications/Google Chrome.app');
  const seen = []; let time = 0;
  const m = createProfileMonitor({ profilesDirectory: '/unused', readIndex: async () => makeIndex([defaults, codex, browser]), onProfileChanged: value => seen.push(value), now: () => time, timers: fakeTimers() });
  register(m, defaults); register(m, codex); await m.flush(); // Startup can load eight actions without clear.
  assert.deepEqual(seen, []);
  time = 1200;
  register(m, browser); // New add can precede old clear.
  remove(m, codex); remove(m, defaults);
  await m.flush();
  assert.deepEqual(seen, [{ profileId: browser.profileId, appPath: browser.appPath, isDefault: false }]);
  register(m, browser); remove(m, codex); await m.flush();
  assert.equal(seen.length, 1);
  remove(m, browser); register(m, defaults); // Clear can also precede add.
  await m.flush();
  assert.deepEqual(seen.at(-1), { profileId: defaults.profileId, appPath: null, isDefault: true });
  m.close();
});

test('does not report an incomplete or interleaved batch as another profile', async () => {
  const a = group(uuid(201), 31), b = group(uuid(202), 41, '/Applications/Safari.app');
  const seen = []; let time = 0;
  const m = createProfileMonitor({ profilesDirectory: '/unused', readIndex: async () => makeIndex([a, b]), onProfileChanged: value => seen.push(value), now: () => time, timers: fakeTimers() });
  register(m, a); await m.flush(); time = 1500;
  m.add({ actionid: b.ids[0], param: positions[0] });
  await m.flush(); assert.deepEqual(seen, []);
  register(m, b); await m.flush(); assert.equal(seen.length, 1);
  remove(m, a); await m.flush(); assert.equal(seen.length, 1);
  m.close();
});

test('finds newly created profiles and suppresses the same profile after reconnect', async () => {
  const a = group(uuid(301), 51), b = group(uuid(302), 61, '/Applications/Telegram.app');
  let known = [a], time = 0, reads = 0; const seen = [];
  const m = createProfileMonitor({ profilesDirectory: '/unused', readIndex: async () => { reads++; return makeIndex(known); }, onProfileChanged: value => seen.push(value), now: () => time, timers: fakeTimers() });
  register(m, a); await m.flush(); time = 1500;
  known = [a, b]; remove(m, a); register(m, b); await m.flush();
  assert.equal(reads, 2); assert.equal(seen.length, 1); assert.equal(seen[0].profileId, b.profileId);
  time = 2500; remove(m, b); await m.flush(); time = 4000; register(m, b); await m.flush();
  assert.equal(seen.length, 1);
  m.close();
});

test('coalesces multi-profile startup and reconnect batches without spurious notification', async () => {
  const a = group(uuid(501), 91, null, true), b = group(uuid(502), 101, '/Applications/Telegram.app');
  let time = 0; const seen = [];
  const m = createProfileMonitor({ profilesDirectory: '/unused', readIndex: async () => makeIndex([a, b]), onProfileChanged: value => seen.push(value), now: () => time, timers: fakeTimers() });
  register(m, a); await m.flush();
  time = 300; register(m, b); await m.flush();
  assert.deepEqual(seen, []); // Default followed by actual profile on startup.
  time = 1800; register(m, a); await m.flush();
  assert.equal(seen.length, 1);
  time = 2000; remove(m, a); await m.flush();
  time = 3500; register(m, a); await m.flush();
  time = 3800; register(m, b); await m.flush();
  assert.equal(seen.length, 1); // Default followed by actual profile on reconnect.
  time = 5000; register(m, a); await m.flush();
  assert.equal(seen.length, 2);
  m.close();
});

test('refreshes again when an in-flight index read predates a new profile', async () => {
  const a = group(uuid(601), 111), b = group(uuid(602), 121, '/Applications/Telegram.app');
  let reads = 0, resolveRead, time = 0; const seen = [];
  const m = createProfileMonitor({ profilesDirectory: '/unused', onProfileChanged: v => seen.push(v), now: () => time, timers: fakeTimers(), readIndex: () => {
    reads++;
    if (reads === 1) return Promise.resolve(makeIndex([a]));
    if (reads === 2) return new Promise(resolve => { resolveRead = resolve; });
    return Promise.resolve(makeIndex([a, b]));
  } });
  register(m, a); await m.flush(); time = 1500;
  register(m, b); const next = m.flush();
  await Promise.resolve(); await Promise.resolve();
  resolveRead(makeIndex([a]));
  await next;
  assert.equal(reads, 3); assert.equal(seen[0].profileId, b.profileId);
  m.close();
});

test('ignores a stale index read after a newer batch or monitor close', async () => {
  const a = group(uuid(401), 71), b = group(uuid(402), 81); let resolve;
  const pending = new Promise(r => { resolve = r; }); const seen = [];
  const m = createProfileMonitor({ profilesDirectory: '/unused', readIndex: () => pending, onProfileChanged: value => seen.push(value), timers: fakeTimers() });
  register(m, a); const old = m.flush(); await Promise.resolve();
  register(m, b); const recent = m.flush(); resolve(makeIndex([a, b])); await Promise.all([old, recent]);
  assert.deepEqual(seen, []);
  m.close(); register(m, a); await m.flush(); assert.deepEqual(seen, []);
});
