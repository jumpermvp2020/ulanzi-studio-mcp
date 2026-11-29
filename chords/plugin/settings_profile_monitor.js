import { watch } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

const MAX_BYTES = 1024 * 1024;
const PROFILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readJson(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES) throw new Error('Invalid profile data');
  const value = JSON.parse(await readFile(file, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid profile data');
  return value;
}

// Ulanzi writes the profile name and actual connected device UUID in this
// file. Refuse multiple candidate devices or incomplete/transient writes.
export async function readSelectedDevice(settingsFile) {
  const settings = await readJson(settingsFile);
  if (!Array.isArray(settings.Devices)) return null;
  const rows = settings.Devices.filter(row => row && row.DeviceType === 'AU05');
  if (rows.length !== 1) return null;
  const { CurrentDevice: deviceId, CurrentProfile: name } = rows[0];
  if (typeof deviceId !== 'string' || !deviceId || deviceId.length > 128 || deviceId.includes('\0') ||
      typeof name !== 'string' || !name || name.length > 512 || name.includes('\0')) return null;
  return { deviceId, name };
}

// Match the selected name only within the same physical device. Duplicate
// names are ambiguous; never guess which application is active.
export async function resolveSelectedProfile(profilesDirectory, selected) {
  let entries;
  try { entries = await readdir(profilesDirectory, { withFileTypes: true }); } catch { return null; }
  if (entries.length > 256) return null;
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.endsWith('.ulanziProfile')) continue;
    const profileId = entry.name.slice(0, -'.ulanziProfile'.length);
    if (!PROFILE_ID.test(profileId)) continue;
    let profile;
    try { profile = await readJson(path.join(profilesDirectory, entry.name, 'manifest.json')); } catch { continue; }
    if (profile.Name !== selected.name || profile.Device?.Model !== 'AU05' || profile.Device?.UUID !== selected.deviceId) continue;
    found.push({ profileId, app: profile.App });
  }
  if (found.length !== 1) return null;
  const isDefault = found[0].app === 'default';
  const appPath = isDefault ? null : found[0].app;
  if (!isDefault && (typeof appPath !== 'string' || !path.isAbsolute(appPath) || !appPath.endsWith('.app') || appPath.includes('\0') || appPath.length > 4096)) return null;
  return { profileId: found[0].profileId, appPath, isDefault };
}

const same = (a, b) => !!a && !!b && a.deviceId === b.deviceId && a.name === b.name;

// Watch the directory rather than the file: Ulanzi may atomically replace the
// file. A periodic read covers dropped events and temporary partial writes.
export function createSettingsProfileMonitor({ settingsFile, profilesDirectory, onProfileChanged,
  readSelected = readSelectedDevice, resolve = resolveSelectedProfile, watchDirectory = watch,
  timers = globalThis, now = () => Date.now(), pollMs = 200, startupGraceMs = 300 } = {}) {
  if (typeof settingsFile !== 'string' || typeof profilesDirectory !== 'string' || typeof onProfileChanged !== 'function') throw new TypeError('Profile monitor requires paths and callback');
  let closed = false, busy = false, pending = false, baseline = null, current = null;
  const baselineUntil = now() + startupGraceMs;
  let watcher = null;

  async function check() {
    if (closed) return;
    if (busy) { pending = true; return; }
    busy = true;
    try {
      const first = await readSelected(settingsFile);
      if (!first || closed) return;
      if (same(first, current)) return;
      const profile = await resolve(profilesDirectory, first);
      if (!profile || closed) return;
      const latest = await readSelected(settingsFile);
      if (!same(first, latest) || closed) { pending = true; return; }
      current = first;
      if (baseline === null || now() < baselineUntil) { baseline = profile.profileId; return; }
      if (baseline === profile.profileId) return;
      baseline = profile.profileId;
      try { onProfileChanged(profile); } catch { /* Indicator must not block controls. */ }
    } catch { /* Retry without logging any settings or private paths. */ }
    finally {
      busy = false;
      if (pending && !closed) { pending = false; void check(); }
    }
  }

  try {
    watcher = watchDirectory(path.dirname(settingsFile), (event, filename) => {
      if (filename == null || String(filename) === path.basename(settingsFile)) void check();
    });
    watcher.on?.('error', () => { watcher?.close(); watcher = null; });
    watcher.unref?.();
  } catch { /* Polling remains available. */ }
  const interval = timers.setInterval(() => { void check(); }, pollMs);
  interval?.unref?.();
  const ready = check();
  return { ready, check, close() { closed = true; watcher?.close(); timers.clearInterval(interval); } };
}
