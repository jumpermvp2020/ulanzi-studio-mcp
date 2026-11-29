import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSettingsProfileMonitor, readSelectedDevice, resolveSelectedProfile } from './plugin/settings_profile_monitor.js';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const json = value => JSON.stringify(value);
const deviceId = 'DEVICE-ONE';
const selection = name => ({ Devices: [{ DeviceType: 'AU05', CurrentDevice: deviceId, CurrentProfile: name }] });
const profile = (name, app = '/Applications/Test.app', device = deviceId) => ({ Name: name, App: app, Device: { Model: 'AU05', UUID: device } });
const noWatch = () => ({ close() {}, on() {}, unref() {} });
const noTimers = { setInterval: () => 0, clearInterval() {} };

async function fixtures(fn) {
  const root = await mkdtemp(path.join(tmpdir(), 'ulanzi-settings-test-'));
  const settings = path.join(root, 'setting_source.json'), profiles = path.join(root, 'ProfilesV2');
  await mkdir(profiles);
  const add = async (i, value) => {
    const folder = path.join(profiles, `${id(i)}.ulanziProfile`);
    await mkdir(folder); await writeFile(path.join(folder, 'manifest.json'), json(value));
  };
  try { await fn({ root, settings, profiles, add }); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test('profile lookup uses exact name and physical device, refusing ambiguity and invalid settings', async () => fixtures(async ({ settings, profiles, add }) => {
  await writeFile(settings, json(selection('Music')));
  await add(1, profile('Music', '/Applications/Music.app'));
  await add(2, profile('Music', '/Applications/Other.app', 'OTHER-DEVICE'));
  const selected = await readSelectedDevice(settings);
  assert.deepEqual(selected, { deviceId, name: 'Music' });
  assert.deepEqual(await resolveSelectedProfile(profiles, selected), { profileId: id(1), appPath: '/Applications/Music.app', isDefault: false });
  await add(3, profile('Music', null));
  assert.equal(await resolveSelectedProfile(profiles, selected), null);
  await writeFile(settings, json({ Devices: [selection('Music').Devices[0], selection('Music').Devices[0]] }));
  assert.equal(await readSelectedDevice(settings), null);
  await writeFile(settings, '{');
  await assert.rejects(readSelectedDevice(settings));
}));

test('monitor uses actual settings, ignores startup, duplicate and invalid changes', async () => fixtures(async ({ settings, profiles, add }) => {
  await add(1, profile('Default', 'default'));
  await add(2, profile('Music', '/Applications/Music.app'));
  await writeFile(settings, json(selection('Default')));
  const seen = [];
  const monitor = createSettingsProfileMonitor({ settingsFile: settings, profilesDirectory: profiles,
    onProfileChanged: item => seen.push(item), startupGraceMs: 0, watchDirectory: noWatch, timers: noTimers });
  try {
    await monitor.ready; assert.deepEqual(seen, []);
    await writeFile(settings, '{'); await monitor.check(); assert.deepEqual(seen, []);
    await writeFile(settings, json(selection('Music'))); await monitor.check();
    assert.deepEqual(seen, [{ profileId: id(2), appPath: '/Applications/Music.app', isDefault: false }]);
    await monitor.check(); assert.equal(seen.length, 1);
    await writeFile(settings, json(selection('Default'))); await monitor.check();
    assert.deepEqual(seen.at(-1), { profileId: id(1), appPath: null, isDefault: true });
    monitor.close(); await writeFile(settings, json(selection('Music'))); await monitor.check(); assert.equal(seen.length, 2);
  } finally { monitor.close(); }
}));

test('atomic settings replacement is noticed via directory watch', async () => fixtures(async ({ root, settings, profiles, add }) => {
  await add(1, profile('One')); await add(2, profile('Two', '/Applications/Two.app'));
  await writeFile(settings, json(selection('One')));
  const seen = []; const monitor = createSettingsProfileMonitor({ settingsFile: settings, profilesDirectory: profiles,
    onProfileChanged: item => seen.push(item), startupGraceMs: 0, pollMs: 30 });
  try {
    await monitor.ready;
    const temporary = path.join(root, 'new-settings');
    await writeFile(temporary, json(selection('Two'))); await rename(temporary, settings);
    const end = Date.now() + 2000;
    while (!seen.length && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(seen.length, 1); assert.equal(seen[0].profileId, id(2));
  } finally { monitor.close(); }
}));

test('outdated async lookup never emits after a rapid profile switch', async () => {
  let selected = { deviceId, name: 'One' }, release, delayed = false;
  const seen = [], readSelected = async () => ({ ...selected });
  const resolve = async (_, value) => {
    if (delayed && value.name === 'Two') await new Promise(done => { release = done; });
    return { profileId: value.name, appPath: `/Applications/${value.name}.app`, isDefault: false };
  };
  const monitor = createSettingsProfileMonitor({ settingsFile: '/unused/settings', profilesDirectory: '/unused',
    readSelected, resolve, onProfileChanged: value => seen.push(value), startupGraceMs: 0, watchDirectory: noWatch, timers: noTimers });
  try {
    await monitor.ready; delayed = true; selected = { deviceId, name: 'Two' };
    const pending = monitor.check();
    while (!release) await new Promise(done => setImmediate(done));
    selected = { deviceId, name: 'Three' }; release(); await pending;
    for (let i = 0; i < 20 && !seen.length; i++) await new Promise(done => setImmediate(done));
    assert.deepEqual(seen.map(x => x.profileId), ['Three']);
  } finally { monitor.close(); }
});

test('startup transitions establish the baseline without emitting a false switch', async () => {
  let selected = { deviceId, name: 'Default' }, time = 0;
  const seen = [];
  const monitor = createSettingsProfileMonitor({ settingsFile: '/unused/settings', profilesDirectory: '/unused',
    readSelected: async () => ({ ...selected }),
    resolve: async (_, value) => ({ profileId: value.name, appPath: `/Applications/${value.name}.app`, isDefault: false }),
    onProfileChanged: value => seen.push(value), now: () => time, startupGraceMs: 300, watchDirectory: noWatch, timers: noTimers });
  try {
    await monitor.ready;
    time = 100; selected = { deviceId, name: 'One' }; await monitor.check();
    assert.deepEqual(seen, []);
    time = 350; selected = { deviceId, name: 'Two' }; await monitor.check();
    assert.deepEqual(seen.map(x => x.profileId), ['Two']);
  } finally { monitor.close(); }
});
