import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { batteryDisplay, readBatteryCache, scanBatteryFrames, startBatteryMonitor, writeBatteryCache } from './plugin/battery_monitor.js';

const device = 'a0123456789bcdef';
const other = 'b0123456789bcdef';
const stale = (level, at) => ({ level, at, charging: false, full: false, live: false, connected: null });

async function fixture(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'ulanzi-battery-test-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

function frame(line) {
  const payload = Buffer.from(line + '\n');
  const header = Buffer.alloc(73);
  header[0] = 8;
  header.writeUInt32LE(payload.length, 5);
  return Buffer.concat([header, payload, Buffer.from([0])]);
}

function report(at, id = device, level = 64) {
  const iso = new Date(at).toISOString();
  return `[I][${iso.slice(0, 10)} +0.0 ${iso.slice(11, 23)}] [Battery][Updated] flashId: ${id} | Level: ${level} | Access: true | charging: 1 | chargeFull: 0`;
}

function disconnected(at, id = device) {
  const iso = new Date(at).toISOString();
  return `[I][${iso.slice(0, 10)} +0.0 ${iso.slice(11, 23)}] [Device disconnected: "${id}"]`;
}

function deviceState(at, active, second = 'true', id = device) {
  const iso = new Date(at).toISOString();
  return `[D][${iso.slice(0, 10)} +0.0 ${iso.slice(11, 23)}] [UlanziDeck.cpp:9917][onDeviceStateChanged flashId: "${id}" isActive ${active} ${second}]`;
}

function fakeSpawn(messages) {
  return () => {
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.writable = true;
    child.stdin.write = value => messages.push(JSON.parse(value));
    child.stdin.end = () => { child.stdin.writable = false; };
    return child;
  };
}

async function until(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 15));
  assert.ok(predicate(), 'Ожидание обновления заряда истекло');
}

test('выход из меню скрывает индикатор, но сбой запускается повторно', async () => fixture(async dir => {
  const messages = [];
  const children = [];
  const spawnChild = fakeSpawn(messages);
  const monitor = startBatteryMonitor({
    directory: dir, executable: 'unused', tickMs: 15,
    spawnProcess: () => { const child = spawnChild(); children.push(child); return child; },
  });
  try {
    await until(() => children.length === 1 && messages.length > 0);
    children[0].emit('close', 1);
    await until(() => children.length === 2);
    children[1].emit('close', 64);
    monitor.requestRefresh();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(children.length, 2);
  } finally { monitor.close(); }
}));

test('кеш хранит только проверенные измерения каждого устройства и переживает рестарт', async () => fixture(async dir => {
  const file = join(dir, 'battery.json'), at = Date.now() - 10000;
  await writeBatteryCache(file, { lastDeviceId: device, devices: {
    [device]: { level: 45, at, charging: true }, [other]: { level: 73, at }, bad: { level: -4, at },
  } });
  assert.deepEqual(await readBatteryCache(file), { lastDeviceId: device, devices: {
    [device]: { level: 45, at }, [other]: { level: 73, at },
  } });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await writeFile(file, '{"version":1,"devices":{"__proto__":{"level":100,"at":1}},"lastDeviceId":"__proto__"}');
  assert.deepEqual(await readBatteryCache(file), { devices: {}, lastDeviceId: null });
  await writeFile(file, '{broken');
  assert.deepEqual(await readBatteryCache(file), { devices: {}, lastDeviceId: null });
}));

test('данные становятся старыми через пять минут и не обещают зарядку', () => {
  const at = Date.now() - 100;
  const reading = { level: 42, at, accessible: true, charging: true, full: false };
  assert.deepEqual(batteryDisplay(reading, at + 299999), { level: 42, at, charging: true, full: false, live: true, connected: null });
  assert.deepEqual(batteryDisplay(reading, at + 300000), stale(42, at));
  assert.deepEqual(batteryDisplay(null, at), { level: null, charging: false, full: false, live: false, at: null, connected: null });
});

test('подключение берётся только из подтверждённых событий своего устройства', () => {
  const at = Date.now() - 1000;
  const data = Buffer.concat([
    frame(report(at, device, 66)),
    frame(deviceState(at + 1, true)),
    frame(deviceState(at + 2, false, 'false')),
    frame(deviceState(at + 3, false, 'true', other)),
  ]);
  const parsed = scanBatteryFrames(data, device);
  assert.deepEqual(parsed.connection, { at: at + 1, connected: true });
  assert.equal(parsed.latest.level, 66);
  assert.equal(parsed.latest.at, at);
  const lost = scanBatteryFrames(frame(disconnected(at + 4)), device, parsed.latest, parsed.connection);
  assert.deepEqual(lost.connection, { at: at + 4, connected: false });
  assert.equal(lost.latest.level, 66);
  assert.equal(lost.latest.at, at);
  const older = scanBatteryFrames(frame(deviceState(at + 3, true)), device, lost.latest, lost.connection);
  assert.deepEqual(older.connection, lost.connection);
  const equal = scanBatteryFrames(frame(deviceState(at + 4, true)), device, lost.latest, lost.connection);
  assert.deepEqual(equal.connection, lost.connection);
});

test('будущее событие связи не скрывает корректное текущее и не меняет заряд', () => {
  const at = Date.now();
  const future = at + 10000;
  const parsed = scanBatteryFrames(Buffer.concat([
    frame(report(at - 500, device, 66)),
    frame(deviceState(future, true)),
    frame(deviceState(at, false)),
  ]), device, null, { at: future, connected: true });
  assert.deepEqual(parsed.connection, { at, connected: false });
  assert.equal(parsed.latest.level, 66);
  assert.equal(parsed.latest.at, at - 500);
});

test('перевод часов назад сбрасывает будущие состояние и активность без потери заряда', async () => fixture(async dir => {
  await mkdir(join(dir, 'Config')); await mkdir(join(dir, 'logs'));
  await writeFile(join(dir, 'Config', 'device_source.json'), JSON.stringify({ Devices: [{ Model: 'AU05', UUID: device }] }));
  const mmap = join(dir, 'logs', 'UlanziDeck.mmap3');
  const nativeNow = Date.now;
  const old = nativeNow() - 20000;
  await writeFile(mmap, frame(report(old, device, 66)));
  const messages = [];
  let delta = 0;
  Date.now = () => nativeNow() + delta;
  const monitor = startBatteryMonitor({ directory: dir, executable: 'unused', spawnProcess: fakeSpawn(messages), tickMs: 15, refreshDebounceMs: 5 });
  try {
    await until(() => messages.length > 0);
    const before = Date.now();
    await writeFile(mmap, Buffer.concat([frame(report(old, device, 66)), frame(deviceState(before, true))]));
    await until(() => messages.at(-1)?.connected === true);
    monitor.observeActivity(device, Date.now());
    delta = -10000;
    await until(() => messages.at(-1)?.connected === null);
    assert.equal(messages.at(-1).level, 66);
    assert.equal(messages.at(-1).at, old);
    monitor.observeActivity(device, before);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(messages.at(-1).connected, null);
    await writeFile(mmap, Buffer.concat([frame(report(old, device, 66)), frame(deviceState(Date.now() + 20, true))]));
    await until(() => messages.at(-1)?.connected === true);
    assert.equal(messages.at(-1).at, old);
  } finally { monitor.close(); Date.now = nativeNow; }
}));

test('текущее подключение не восстанавливается из истории или после потери источника', async () => fixture(async dir => {
  await mkdir(join(dir, 'Config')); await mkdir(join(dir, 'logs'));
  await writeFile(join(dir, 'Config', 'device_source.json'), JSON.stringify({ Devices: [{ Model: 'AU05', UUID: device }] }));
  const mmap = join(dir, 'logs', 'UlanziDeck.mmap3');
  const old = Date.now() - 1000;
  await writeFile(mmap, Buffer.concat([frame(report(old, device, 66)), frame(deviceState(old + 1, true))]));
  const messages = [];
  const monitor = startBatteryMonitor({ directory: dir, executable: 'unused', spawnProcess: fakeSpawn(messages), tickMs: 15 });
  try {
    await until(() => messages.length > 0);
    assert.deepEqual(messages.at(-1), stale(66, old));
    let at = Date.now() + 20;
    await writeFile(mmap, Buffer.concat([frame(report(old, device, 66)), frame(deviceState(at, true))]));
    await until(() => messages.at(-1)?.connected === true);
    assert.equal(messages.at(-1).at, old);
    at = Math.max(Date.now(), at) + 20;
    await writeFile(mmap, Buffer.concat([frame(report(old, device, 66)), frame(deviceState(at, false))]));
    await until(() => messages.at(-1)?.connected === false);
    assert.equal(messages.at(-1).level, 66);
    await writeFile(mmap, Buffer.from([9, 0, 0]));
    await until(() => messages.at(-1)?.connected === null);
    assert.equal(messages.at(-1).at, old);
    await writeFile(mmap, frame(deviceState(at, false)));
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(messages.at(-1).connected, null);
    at = Math.max(Date.now(), at) + 20;
    await writeFile(mmap, frame(deviceState(at, true)));
    await until(() => messages.at(-1)?.connected === true);
    assert.equal(messages.at(-1).at, old);
  } finally { monitor.close(); }
}));

test('запросы обновления объединяются и не создают новые измерения заряда', async () => fixture(async dir => {
  await mkdir(join(dir, 'Config')); await mkdir(join(dir, 'logs'));
  await writeFile(join(dir, 'Config', 'device_source.json'), JSON.stringify({ Devices: [{ Model: 'AU05', UUID: device }] }));
  const mmap = join(dir, 'logs', 'UlanziDeck.mmap3');
  const old = Date.now() - 1000;
  await writeFile(mmap, frame(report(old, device, 66)));
  const messages = [];
  let release, activeWrites = 0, maxWrites = 0, writes = 0;
  const writeCache = async (path, data) => {
    if (data.devices[device]?.level === 67) {
      activeWrites++; writes++; maxWrites = Math.max(maxWrites, activeWrites);
      await new Promise(resolve => { release = resolve; });
      activeWrites--;
    }
    await writeBatteryCache(path, data);
  };
  const monitor = startBatteryMonitor({ directory: dir, executable: 'unused', spawnProcess: fakeSpawn(messages), tickMs: 60000, refreshDebounceMs: 30, writeCache });
  try {
    await until(() => messages.length > 0);
    const at = Date.now() + 20;
    await writeFile(mmap, frame(deviceState(at, true)));
    for (let i = 0; i < 30; i++) monitor.requestRefresh();
    await until(() => messages.at(-1)?.connected === true);
    assert.equal(messages.at(-1).at, old);
    assert.equal(messages.at(-1).level, 66);
    const newAt = Math.max(Date.now(), at) + 20;
    await writeFile(mmap, Buffer.concat([frame(deviceState(at, true)), frame(report(newAt, device, 67))]));
    monitor.requestRefresh();
    await until(() => typeof release === 'function');
    for (let i = 0; i < 30; i++) monitor.requestRefresh();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(maxWrites, 1);
    assert.equal(writes, 1);
    release(); release = null;
    await until(() => messages.at(-1)?.level === 67);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(writes, 1);
    assert.equal(messages.at(-1).at, newAt);
  } finally { release?.(); monitor.close(); }
}));

test('активность до первого сканирования, отключение и переподключение по времени', async () => fixture(async dir => {
  await mkdir(join(dir, 'Config')); await mkdir(join(dir, 'logs'));
  const config = join(dir, 'Config', 'device_source.json');
  await writeFile(config, JSON.stringify({ Devices: [{ Model: 'AU05', UUID: device }] }));
  const mmap = join(dir, 'logs', 'UlanziDeck.mmap3');
  const old = Date.now() - 1000;
  await writeFile(mmap, frame(report(old, device, 66)));
  const messages = [];
  const monitor = startBatteryMonitor({ directory: dir, executable: 'unused', spawnProcess: fakeSpawn(messages), tickMs: 15, refreshDebounceMs: 5 });
  try {
    const activityAt = Date.now();
    monitor.observeActivity(device, activityAt);
    await until(() => messages.at(-1)?.connected === true);
    assert.equal(messages.at(-1).level, 66);
    assert.equal(messages.at(-1).at, old);
    const lostAt = Math.max(Date.now(), activityAt) + 10;
    await writeFile(mmap, Buffer.concat([frame(report(old, device, 66)), frame(disconnected(lostAt))]));
    await until(() => messages.at(-1)?.connected === false);
    monitor.observeActivity(device, activityAt);
    monitor.observeActivity(other, lostAt + 1);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(messages.at(-1).connected, false);
    await until(() => Date.now() > lostAt);
    monitor.observeActivity(device, Date.now());
    await until(() => messages.at(-1)?.connected === true);
    assert.equal(messages.at(-1).level, 66);
    assert.equal(messages.at(-1).at, old);
    await writeFile(config, JSON.stringify({ Devices: [{ Model: 'AU05', UUID: other }] }));
    await until(() => messages.at(-1)?.level === null);
    assert.equal(messages.at(-1).connected, null);
    monitor.observeActivity(device, Date.now());
    await new Promise(resolve => setTimeout(resolve, 35));
    assert.equal(messages.at(-1).connected, null);
    monitor.observeActivity(other, Date.now());
    await until(() => messages.at(-1)?.connected === true);
    await rename(config, config + '.offline');
    await until(() => messages.at(-1)?.connected === null);
    await rename(config + '.offline', config);
    await new Promise(resolve => setTimeout(resolve, 35));
    assert.equal(messages.at(-1).connected, null);
    monitor.observeActivity(other, Date.now());
    await until(() => messages.at(-1)?.connected === true);
  } finally { monitor.close(); }
}));

test('физическое событие подтверждает связь без доступного журнала', async () => fixture(async dir => {
  await mkdir(join(dir, 'Config')); await mkdir(join(dir, 'logs'));
  await writeFile(join(dir, 'Config', 'device_source.json'), JSON.stringify({ Devices: [{ Model: 'AU05', UUID: device }] }));
  const messages = [];
  const monitor = startBatteryMonitor({ directory: dir, executable: 'unused', spawnProcess: fakeSpawn(messages), tickMs: 15, refreshDebounceMs: 5 });
  try {
    monitor.observeActivity(device, Date.now());
    await until(() => messages.at(-1)?.connected === true);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(messages.at(-1).connected, true);
    assert.equal(messages.at(-1).level, null);
  } finally { monitor.close(); }
}));

test('запись из предыдущего запуска остаётся серой даже если ей меньше пяти минут', async () => fixture(async dir => {
  await mkdir(join(dir, 'Config')); await mkdir(join(dir, 'logs'));
  await writeFile(join(dir, 'Config', 'device_source.json'), JSON.stringify({ Devices: [{ Model: 'AU05', UUID: device }] }));
  const at = Date.now() - 10000;
  await writeFile(join(dir, 'logs', 'UlanziDeck_20261113.xlog'), frame(report(at, device, 71)));
  const messages = [];
  const monitor = startBatteryMonitor({ directory: dir, executable: 'unused', spawnProcess: fakeSpawn(messages), tickMs: 15 });
  try {
    await until(() => messages.length > 0);
    assert.deepEqual(messages.at(-1), stale(71, at));
  } finally { monitor.close(); }
}));

test('mmap и кеш переживают отключение, повреждённый кадр и перезапуск', async () => fixture(async dir => {
  await mkdir(join(dir, 'Config')); await mkdir(join(dir, 'logs'));
  const config = join(dir, 'Config', 'device_source.json');
  const mmap = join(dir, 'logs', 'UlanziDeck.mmap3');
  const file = join(dir, 'vibe-battery-cache.json');
  await writeFile(config, JSON.stringify({ Devices: [{ Model: 'AU05', UUID: device }] }));
  const messages = [], errors = [];
  let monitor = startBatteryMonitor({ directory: dir, executable: 'unused', spawnProcess: fakeSpawn(messages), tickMs: 15, onError: error => errors.push(error.code ?? error.name) });
  try {
    await until(() => messages.some(item => item.level === null));
    const at = Date.now() + 30;
    await writeFile(mmap, Buffer.concat([frame(report(at)), Buffer.alloc(64)]));
    await until(() => messages.some(item => item.level === 64 && item.live));
    assert.equal(messages.at(-1).at, at);
    assert.equal(errors.length, 0);
    await rename(config, config + '.offline');
    await until(() => messages.at(-1)?.level === 64 && messages.at(-1)?.live === false);
    assert.deepEqual(messages.at(-1), stale(64, at));
    await rename(config + '.offline', config);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(messages.at(-1), stale(64, at), 'Старый mmap не должен вновь становиться свежим');
    const freshAt = Math.max(Date.now(), at) + 20;
    await writeFile(mmap, frame(report(freshAt, device, 65)));
    await until(() => messages.at(-1)?.level === 65 && messages.at(-1)?.live === true);
    const lostAt = Math.max(Date.now(), freshAt) + 20;
    await writeFile(mmap, Buffer.concat([frame(report(freshAt, device, 65)), frame(disconnected(lostAt))]));
    await until(() => messages.at(-1)?.level === 65 && messages.at(-1)?.live === false);
    assert.deepEqual(messages.at(-1), { ...stale(65, freshAt), connected: false });
    // Incomplete active frame cannot erase an already measured level.
    await writeFile(mmap, Buffer.from([9, 0, 0]));
    await rename(config, config + '.offline');
    monitor.close();
    const persisted = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(persisted.devices[device], { level: 65, at: freshAt });
    const restarted = [];
    monitor = startBatteryMonitor({ directory: dir, executable: 'unused', spawnProcess: fakeSpawn(restarted), tickMs: 15 });
    await until(() => restarted.length > 0);
    assert.deepEqual(restarted.at(-1), stale(65, freshAt));
    // An unavailable device may not cause stale charge from a different one.
    await writeFile(config, JSON.stringify({ Devices: [{ Model: 'AU05', UUID: other }] }));
    await until(() => restarted.at(-1)?.level === null);
  } finally { monitor.close(); }
}));

test('ошибка записи кеша повторяется и не мешает показу заряда', async () => fixture(async dir => {
  await mkdir(join(dir, 'Config')); await mkdir(join(dir, 'logs'));
  await writeFile(join(dir, 'Config', 'device_source.json'), JSON.stringify({ Devices: [{ Model: 'AU05', UUID: device }] }));
  const mmap = join(dir, 'logs', 'UlanziDeck.mmap3');
  const messages = [], errors = [];
  let attempts = 0, saved = false;
  const writeCache = async (path, data) => {
    if (data.devices[device]) {
      attempts++;
      if (attempts === 1) throw new Error('temporary cache failure');
      await writeBatteryCache(path, data); saved = true; return;
    }
    await writeBatteryCache(path, data);
  };
  const monitor = startBatteryMonitor({ directory: dir, executable: 'unused', spawnProcess: fakeSpawn(messages), tickMs: 15,
    writeCache, onError: error => errors.push(error.message) });
  try {
    await until(() => messages.length > 0);
    const at = Date.now() + 20;
    await writeFile(mmap, frame(report(at, device, 81)));
    await until(() => messages.some(item => item.level === 81));
    await until(() => saved);
    assert.equal(attempts, 2);
    assert.deepEqual(errors, ['temporary cache failure']);
    const restored = await readBatteryCache(join(dir, 'vibe-battery-cache.json'));
    assert.deepEqual(restored.devices[device], { level: 81, at });
  } finally { monitor.close(); }
}));
