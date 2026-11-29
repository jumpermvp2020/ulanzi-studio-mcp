import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createBatteryActivityMonitor, resolveBatteryActivity } from './plugin/battery_activity.js';
import { startBatteryMonitor, writeBatteryCache } from './plugin/battery_monitor.js';

const id = number => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const action = 'com.ulanzi.ulanzistudio.chords.controlkey';
const dialAction = 'com.ulanzi.ulanzistudio.chords.controldial';
const uuidA = 'aaaabbbb00001111', uuidB = 'bbbbcccc22223333';
const event = (actionId = id(1)) => ({ actionid: actionId, cmd: 'keydown', uuid: action, key: '0_0', param: { Action: action, Control: 'key', Position: '0_0' } });

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'ulanzi-battery-action-'));
  const profilesDirectory = join(root, 'ProfilesV2');
  await mkdir(profilesDirectory);
  async function add(number, { device = uuidA, model = 'AU05', actionId = id(1), position = '0_0', dial = false } = {}) {
    const dir = join(profilesDirectory, `${id(number)}.ulanziProfile`);
    const pageId = id(number + 100), pageDir = join(dir, 'Profiles', pageId);
    await mkdir(pageDir, { recursive: true });
    const manifest = { Device: { Model: model, ...(device === null ? {} : { UUID: device }) }, Pages: { Pages: [pageId] } };
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
    const actionType = dial ? dialAction : action;
    const params = { Action: actionType, Control: dial ? 'dial' : 'key', Position: position };
    const page = { Controllers: [{ Type: dial ? 'Encoder' : 'Keypad', Actions: { [position]: { Action: actionType, ActionID: actionId, ActionParam: params } } }] };
    await writeFile(join(pageDir, 'manifest.json'), JSON.stringify(page));
    return { dir, pageDir, manifest, page };
  }
  try { await run({ profilesDirectory, add }); } finally { await rm(root, { recursive: true, force: true }); }
}

test('действие привязывается только к единственному устройству и своей позиции', async () => fixture(async ({ profilesDirectory, add }) => {
  await add(10);
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: event() }), uuidA);
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: event(id(2)) }), null);
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: { ...event(), key: '0_1' } }), null);
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: { ...event(), uuid: 'toString' } }), null);
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: { ...event(), cmd: 'add' } }), null);
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: { ...event(), param: { ...event().param, Control: 'dial' } } }), null);
}));

test('поворот регулятора распознаётся только как событие своего действия', async () => fixture(async ({ profilesDirectory, add }) => {
  await add(10, { dial: true, position: '0_3' });
  const message = { actionid: id(1), cmd: 'dialrotate', uuid: dialAction, key: '0_3', param: { Action: dialAction, Control: 'dial', Position: '0_3' }, rotateEvent: 'left' };
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message }), uuidA);
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: { ...message, cmd: 'keydown' } }), null);
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: { ...message, key: '0_0' } }), null);
}));

test('один ID в нескольких профилях допустим лишь для одного устройства', async () => fixture(async ({ profilesDirectory, add }) => {
  await add(10); await add(11);
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: event() }), uuidA);
  await add(12, { device: uuidB });
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: event() }), null);
}));

test('нет UUID, некорректный профиль или несогласованная позиция дают неизвестное состояние', async () => fixture(async ({ profilesDirectory, add }) => {
  const first = await add(10, { device: null });
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: event() }), null);
  first.manifest.Device.UUID = uuidA;
  await writeFile(join(first.dir, 'manifest.json'), JSON.stringify(first.manifest));
  await add(11, { position: '0_1' });
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: event() }), null);
  await rm(join(profilesDirectory, `${id(11)}.ulanziProfile`), { recursive: true });
  await writeFile(join(first.pageDir, 'manifest.json'), '{broken');
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: event() }), null);
}));

test('изменение профиля и повторное использование ID перечитывается без устаревшего кеша', async () => fixture(async ({ profilesDirectory, add }) => {
  const first = await add(10);
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: event() }), uuidA);
  first.manifest.Device.UUID = uuidB;
  await writeFile(join(first.dir, 'manifest.json'), JSON.stringify(first.manifest));
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: event() }), uuidB);
  delete first.page.Controllers[0].Actions['0_0'];
  await writeFile(join(first.pageDir, 'manifest.json'), JSON.stringify(first.page));
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: event() }), null);
}));

test('изменение файлов после самого события делает его привязку неизвестной', async () => fixture(async ({ profilesDirectory, add }) => {
  const eventAt = Date.now() - 2000;
  await add(10, { device: uuidB });
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: event(), eventAt }), null);
  assert.equal(await resolveBatteryActivity({ profilesDirectory, message: event(), eventAt: Date.now() + 1000 }), uuidB);
}));

function clock() {
  let current = 0, next = 0;
  const tasks = new Map();
  return {
    now: () => current,
    timers: {
      setTimeout(fn, delay) { const id = ++next; tasks.set(id, { fn, at: current + delay }); return id; },
      clearTimeout(id) { tasks.delete(id); },
    },
    advance(ms) {
      const end = current + ms;
      for (;;) {
        const nextTask = [...tasks].sort((a, b) => a[1].at - b[1].at)[0];
        if (!nextTask || nextTask[1].at > end) break;
        tasks.delete(nextTask[0]); current = nextTask[1].at; nextTask[1].fn();
      }
      current = end;
    },
    count: () => tasks.size,
  };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('burst схлопывается, исходное время не подменяется временем проверки', async () => {
  const time = clock(), calls = [], seen = [];
  let release;
  const monitor = createBatteryActivityMonitor({ profilesDirectory: '/unused', timers: time.timers,
    now: () => 100000 + time.now(), monotonicNow: time.now,
    resolve: async args => { calls.push(args); if (calls.length === 1) await new Promise(done => { release = done; }); return uuidA; },
    onActivity: (device, at) => seen.push({ device, at }) });
  try {
    const original = event(); monitor.note(original); original.param.Position = '0_2';
    await flush();
    assert.equal(calls[0].message.param.Position, '0_0');
    for (let i = 0; i < 50; i++) { time.advance(1); monitor.note(event()); }
    assert.equal(calls.length, 1);
    release(); await flush();
    assert.deepEqual(seen, [{ device: uuidA, at: 100000 }]);
    time.advance(200); await flush();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].eventAt, 100050);
    assert.deepEqual(seen.at(-1), { device: uuidA, at: 100050 });
  } finally { monitor.close(); }
});

test('непрерывный поток не запускает проверки чаще четырёх раз в секунду', async () => {
  const time = clock(), starts = [], seen = [];
  const monitor = createBatteryActivityMonitor({ profilesDirectory: '/unused', timers: time.timers,
    now: () => 100000 + time.now(), monotonicNow: time.now,
    resolve: async () => { starts.push(time.now()); return uuidA; },
    onActivity: (_, at) => seen.push(at) });
  try {
    for (let i = 0; i < 25; i++) { monitor.note(event()); await flush(); time.advance(50); await flush(); }
    time.advance(250); await flush();
    assert.ok(starts.length >= 4);
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 250);
    assert.equal(seen.at(-1), 101200);
  } finally { monitor.close(); }
});

test('shutdown отменяет ожидание и игнорирует результат работающей проверки', async () => {
  const time = clock(), seen = [];
  let release;
  const monitor = createBatteryActivityMonitor({ profilesDirectory: '/unused', timers: time.timers,
    now: () => 100000 + time.now(), monotonicNow: time.now,
    resolve: async () => await new Promise(done => { release = done; }),
    onActivity: (...args) => seen.push(args) });
  monitor.note(event()); await flush(); monitor.note(event(id(2)));
  monitor.close(); release(uuidA); await flush(); time.advance(1000); await flush();
  assert.deepEqual(seen, []);
  assert.equal(time.count(), 0);
  monitor.note(event()); await flush(); assert.deepEqual(seen, []);
});

test('ошибки проверки и обработчика не блокируют последующие события', async () => {
  const time = clock(), starts = [], delivered = [];
  const monitor = createBatteryActivityMonitor({ profilesDirectory: '/unused', timers: time.timers,
    now: () => 100000 + time.now(), monotonicNow: time.now,
    resolve: async ({ eventAt }) => { starts.push(eventAt); if (starts.length === 1) throw new Error('read failed'); return uuidA; },
    onActivity: (_, at) => { delivered.push(at); if (delivered.length === 1) throw new Error('callback failed'); } });
  try {
    monitor.note(event()); await flush();
    time.advance(20); monitor.note(event()); await flush();
    time.advance(230); await flush();
    time.advance(20); monitor.note(event()); await flush();
    time.advance(230); await flush();
    assert.deepEqual(starts, [100000, 100020, 100270]);
    assert.deepEqual(delivered, [100020, 100270]);
  } finally { monitor.close(); }
});

test('реальная привязка события не меняет заряд и старый ответ не отменяет отключение', async () => fixture(async ({ profilesDirectory, add }) => {
  await add(10);
  const root = dirname(profilesDirectory), config = join(root, 'Config'), logs = join(root, 'logs');
  await mkdir(config); await mkdir(logs);
  await writeFile(join(config, 'device_source.json'), JSON.stringify({ Devices: [{ Model: 'AU05', UUID: uuidA }] }));
  const recordedAt = Date.now() - 60000;
  await writeBatteryCache(join(root, 'vibe-battery-cache.json'), { lastDeviceId: uuidA, devices: { [uuidA]: { level: 73, at: recordedAt } } });
  const mmap = join(logs, 'UlanziDeck.mmap3');
  await writeFile(mmap, Buffer.alloc(128));
  const messages = [], delivered = [];
  const fakeSpawn = () => {
    const child = new EventEmitter(); child.stdin = new EventEmitter(); child.stdin.writable = true;
    child.stdin.write = data => { messages.push(JSON.parse(data)); };
    child.stdin.end = () => { child.stdin.writable = false; };
    return child;
  };
  const waitUntil = async predicate => {
    const deadline = Date.now() + 3000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(predicate(), 'Ожидание данных пульта истекло');
  };
  let delayed = false, release, delayedAt;
  const battery = startBatteryMonitor({ directory: root, executable: 'unused', spawnProcess: fakeSpawn, tickMs: 15, refreshDebounceMs: 5 });
  const activity = createBatteryActivityMonitor({ profilesDirectory,
    resolve: async args => {
      const device = await resolveBatteryActivity(args);
      if (delayed) { delayedAt = args.eventAt; await new Promise(done => { release = done; }); }
      return device;
    },
    onActivity: (device, at) => { delivered.push({ device, at }); battery.observeActivity(device, at); },
  });
  const sdkEvent = { ...event(), isInMultiAction: false, multiActionState: 0 };
  try {
    await waitUntil(() => messages.at(-1)?.level === 73);
    assert.equal(messages.at(-1).connected, null);
    // Let profile filesystem timestamps precede the physical SDK event.
    await new Promise(resolve => setTimeout(resolve, 10));
    activity.note(sdkEvent);
    await waitUntil(() => messages.at(-1)?.connected === true);
    assert.equal(messages.at(-1).level, 73);
    assert.equal(messages.at(-1).at, recordedAt);
    assert.equal(delivered[0].device, uuidA);

    delayed = true;
    await new Promise(resolve => setTimeout(resolve, 260));
    activity.note(sdkEvent);
    await waitUntil(() => typeof release === 'function');
    await new Promise(resolve => setTimeout(resolve, 10));
    const lostAt = Math.max(Date.now(), delayedAt + 1), iso = new Date(lostAt).toISOString();
    const line = `[I][${iso.slice(0, 10)} +0.0 ${iso.slice(11, 23)}] [Device disconnected: "${uuidA}"]\n`;
    const payload = Buffer.from(line), header = Buffer.alloc(73);
    header[0] = 8; header.writeUInt32LE(payload.length, 5);
    await writeFile(mmap, Buffer.concat([header, payload, Buffer.from([0])]));
    await waitUntil(() => messages.at(-1)?.connected === false);
    release(); await waitUntil(() => delivered.length === 2);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(messages.at(-1).connected, false);
    assert.equal(messages.at(-1).level, 73);
    assert.equal(messages.at(-1).at, recordedAt);
    assert.equal(delivered[1].at, delayedAt);
  } finally { activity.close(); battery.close(); }
}));
