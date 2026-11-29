import { readdir, lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

// Action IDs, rather than foreground-app changes, describe an actual profile
// loaded by Ulanzi. Only actions belonging to this plugin are observed.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLUGIN_ACTION = 'com.ulanzi.ulanzistudio.chords.';
const MAX_MANIFEST_BYTES = 5_000_000;
const MAX_PROFILES = 256;
const MAX_PAGES = 64;

async function jsonFile(filename) {
  const info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_MANIFEST_BYTES) throw new Error('Invalid manifest');
  const value = JSON.parse(await readFile(filename, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid manifest');
  return value;
}

function appForProfile(value) {
  if (value === 'default') return { appPath: null, isDefault: true };
  if (value == null || value === '') return { appPath: null, isDefault: false };
  if (typeof value !== 'string' || value.length > 4096 || value.includes('\0') || !path.isAbsolute(value) || !value.endsWith('.app')) return null;
  return { appPath: value, isDefault: false };
}

// Return only unambiguous mappings. A damaged profile is skipped without
// preventing the remaining independent profiles from being used.
export async function readProfileActionIndex(profilesDirectory) {
  let entries;
  try { entries = await readdir(profilesDirectory, { withFileTypes: true }); } catch { return new Map(); }
  if (entries.length > MAX_PROFILES) return new Map();
  const candidates = new Map();
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.endsWith('.ulanziProfile')) continue;
    const profileId = entry.name.slice(0, -'.ulanziProfile'.length);
    if (!UUID.test(profileId)) continue;
    const directory = path.join(profilesDirectory, entry.name);
    try {
      const manifest = await jsonFile(path.join(directory, 'manifest.json'));
      const app = appForProfile(manifest.App);
      const pages = manifest.Pages?.Pages;
      if (manifest.Device?.Model !== 'AU05' || !app || !Array.isArray(pages) || pages.length > MAX_PAGES || !pages.every(id => typeof id === 'string' && UUID.test(id))) continue;
      const profilesInfo = await lstat(path.join(directory, 'Profiles'));
      if (!profilesInfo.isDirectory() || profilesInfo.isSymbolicLink()) continue;
      const ids = new Set();
      for (const pageId of pages) {
        const pageDir = path.join(directory, 'Profiles', pageId);
        const info = await lstat(pageDir);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Invalid page');
        const page = await jsonFile(path.join(pageDir, 'manifest.json'));
        if (!Array.isArray(page.Controllers)) throw new Error('Invalid page');
        for (const controller of page.Controllers) {
          if (!controller?.Actions || typeof controller.Actions !== 'object' || Array.isArray(controller.Actions)) continue;
          for (const action of Object.values(controller.Actions)) {
            if (typeof action?.Action !== 'string' || !action.Action.startsWith(PLUGIN_ACTION) || typeof action.ActionID !== 'string' || !UUID.test(action.ActionID)) continue;
            ids.add(action.ActionID.toLowerCase());
          }
        }
      }
      for (const id of ids) {
        const existing = candidates.get(id);
        if (existing && existing.profileId !== profileId) candidates.set(id, { ambiguous: true });
        else if (!existing) candidates.set(id, { profileId, ...app });
      }
    } catch { /* Keep independent profiles available if one is invalid. */ }
  }
  return new Map([...candidates].filter(([, value]) => !value.ambiguous));
}

// Registration and clear may arrive in either order. After the batch settles,
// report only a single unambiguous active profile and deduplicate its actions.
// Unknown IDs refresh the on-disk index so profiles added after startup work.
export function createProfileMonitor({ profilesDirectory, onProfileChanged, readIndex = readProfileActionIndex, debounceMs = 120, startupGraceMs = 1000, reconnectGapMs = 1000, now = Date.now, timers = globalThis } = {}) {
  if (typeof profilesDirectory !== 'string' || typeof onProfileChanged !== 'function') throw new TypeError('Profile monitor requires a directory and callback');
  const active = new Map();
  let index = new Map(), indexLoaded = false, loading = null;
  let timer = null, generation = 0, lastProfile = null, closed = false;
  let baselineUntil = now() + startupGraceMs, emptySince = null;

  async function refresh() {
    if (!loading) loading = Promise.resolve().then(() => readIndex(profilesDirectory)).then(value => {
      index = value instanceof Map ? value : new Map();
      indexLoaded = true;
    }).catch(() => { index = new Map(); indexLoaded = true; }).finally(() => { loading = null; });
    await loading;
  }

  async function settle(expected = generation) {
    if (closed || expected !== generation) return;
    if (!indexLoaded || [...active.values()].some(id => !index.has(id))) await refresh();
    if (closed || expected !== generation) return;
    // A new profile may have been created while a previous index read was
    // already in flight. Retry once against a fresh snapshot, never loop.
    if ([...active.values()].some(id => !index.has(id))) await refresh();
    if (closed || expected !== generation) return;
    const found = new Map();
    for (const id of active.values()) {
      const item = index.get(id);
      if (item) found.set(item.profileId, item);
    }
    // All current Vibe profiles have our four actions. Requiring a complete
    // consistent set avoids presenting half of an interleaved transition.
    if (active.size !== 4 || [...active.values()].some(id => !index.has(id)) || found.size !== 1) return;
    const [item] = found.values();
    // The first settled batch establishes the baseline. Startup and reconnect
    // must not masquerade as a profile switch.
    if (lastProfile === null || now() < baselineUntil) { lastProfile = item.profileId; return; }
    if (item.profileId === lastProfile) return;
    lastProfile = item.profileId;
    try { onProfileChanged({ profileId: item.profileId, appPath: item.appPath, isDefault: item.isDefault }); } catch { /* Notifications must not interfere with buttons. */ }
  }

  function schedule() {
    generation += 1;
    if (timer != null) timers.clearTimeout(timer);
    const expected = generation;
    timer = timers.setTimeout(() => { timer = null; void settle(expected); }, debounceMs);
  }

  return {
    add(message) {
      const id = typeof message?.actionid === 'string' ? message.actionid.toLowerCase() : '';
      const param = message?.param;
      const control = (param?.Control === 'key' && ['0_0', '0_1', '0_2'].includes(param.Position)) ||
        (param?.Control === 'dial' && param.Position === '0_3');
      const slot = control ? `${param.Control}:${param.Position}` : '';
      if (closed || !UUID.test(id) || !control || active.get(slot) === id) return;
      if (active.size === 0 && emptySince !== null && now() - emptySince >= reconnectGapMs) baselineUntil = now() + startupGraceMs;
      emptySince = null;
      // Ulanzi can send the next profile's add events before clearing the
      // previous profile, including an eight-action startup batch. Physical
      // position is authoritative; keep the most recently registered ID.
      active.set(slot, id);
      schedule();
    },
    clear(message) {
      if (closed || !Array.isArray(message?.param)) return;
      let changed = false;
      for (const item of message.param) {
        const id = typeof item?.actionid === 'string' ? item.actionid.toLowerCase() : '';
        for (const [slot, current] of active) {
          if (current === id) { active.delete(slot); changed = true; }
        }
      }
      if (changed && active.size === 0) emptySince = now();
      if (changed) schedule();
    },
    async flush() {
      if (timer != null) { timers.clearTimeout(timer); timer = null; }
      await settle();
    },
    close() {
      closed = true;
      generation += 1;
      if (timer != null) timers.clearTimeout(timer);
      timer = null;
      active.clear();
    },
  };
}
