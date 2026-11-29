import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import path from 'node:path';

const profileId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const deviceId = /^[0-9a-f-]{1,128}$/i;
const actions = {
  'com.ulanzi.ulanzistudio.chords.controlkey': { kind: 'key', controller: 'Keypad', positions: ['0_0', '0_1', '0_2'], events: ['keydown', 'keyup'] },
  'com.ulanzi.ulanzistudio.chords.controldial': { kind: 'dial', controller: 'Encoder', positions: ['0_3'], events: ['dialdown', 'dialup', 'dialrotate'] },
};

function stamp(info) {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String).join(':');
}

async function directory(filename, snapshots) {
  const info = await lstat(filename, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('invalid profile directory');
  snapshots.push([filename, stamp(info)]);
}

async function json(filename, snapshots) {
  const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > 5_000_000n) throw new Error('invalid profile manifest');
    const data = await file.readFile('utf8');
    const after = await file.stat({ bigint: true });
    if (stamp(before) !== stamp(after)) throw new Error('manifest changed while reading');
    snapshots.push([filename, stamp(before)]);
    const value = JSON.parse(data);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid profile manifest');
    return value;
  } finally { await file.close(); }
}

// A physical SDK action identifies an action instance, not a device. Resolve
// it from the complete current profile tree; missing/corrupt/ambiguous data
// returns null instead of attributing activity to the wrong receiver. Fresh
// snapshots are used for each call so edits and reused IDs do not hit a cache.
export async function resolveBatteryActivity({ profilesDirectory, message, eventAt } = {}) {
  const actionId = typeof message?.actionid === 'string' ? message.actionid.toLowerCase() : '';
  const kind = Object.hasOwn(actions, message?.uuid) ? actions[message.uuid] : null;
  const position = message?.param?.Position;
  if (eventAt !== undefined && (!Number.isFinite(eventAt) || eventAt < 0)) return null;
  if (typeof profilesDirectory !== 'string' || !profileId.test(actionId) || !kind ||
      !kind.events.includes(message?.cmd) || message?.param?.Action !== message.uuid ||
      message?.param?.Control !== kind.kind || message?.key !== position || !kind.positions.includes(position)) return null;

  try {
    const snapshots = [];
    await directory(profilesDirectory, snapshots);
    const entries = (await readdir(profilesDirectory, { withFileTypes: true })).filter(item => item.name.endsWith('.ulanziProfile'));
    if (entries.length > 256) return null;
    const matches = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !profileId.test(entry.name.slice(0, -'.ulanziProfile'.length))) return null;
      const root = path.join(profilesDirectory, entry.name);
      await directory(root, snapshots);
      const manifest = await json(path.join(root, 'manifest.json'), snapshots);
      const pages = manifest.Pages?.Pages;
      if (!Array.isArray(pages) || pages.length > 64 || !pages.every(page => typeof page === 'string' && profileId.test(page))) return null;
      const pageRoot = path.join(root, 'Profiles');
      await directory(pageRoot, snapshots);
      for (const pageId of pages) {
        const pageDir = path.join(pageRoot, pageId);
        await directory(pageDir, snapshots);
        const page = await json(path.join(pageDir, 'manifest.json'), snapshots);
        if (!Array.isArray(page.Controllers)) return null;
        for (const controller of page.Controllers) {
          if (!controller?.Actions || typeof controller.Actions !== 'object' || Array.isArray(controller.Actions)) continue;
          for (const [slot, action] of Object.entries(controller.Actions)) {
            if (typeof action?.ActionID !== 'string' || action.ActionID.toLowerCase() !== actionId) continue;
            const spec = actions[action.Action];
            const candidateId = manifest.Device?.UUID;
            if (!spec || action.Action !== message.uuid || controller.Type !== kind.controller || slot !== position ||
                action.ActionParam?.Action !== action.Action || action.ActionParam?.Control !== kind.kind ||
                action.ActionParam?.Position !== position || !deviceId.test(candidateId ?? '') ||
                !['AU05', 'AU05-X'].includes(manifest.Device?.Model)) return null;
            matches.push(candidateId.toLowerCase());
          }
        }
      }
    }
    // Detect directory replacements and edits during the scan, including a
    // profile added while another profile is being resolved.
    const eventNs = eventAt === undefined ? null : BigInt(Math.floor(eventAt)) * 1_000_000n;
    for (const [filename, expected] of snapshots) {
      const info = await lstat(filename, { bigint: true });
      if (stamp(info) !== expected || (eventNs !== null && (info.mtimeNs > eventNs || info.ctimeNs > eventNs))) return null;
    }
    return matches.length && new Set(matches).size === 1 ? matches[0] : null;
  } catch { return null; }
}

// Resolve in the background, at most four times a second. Keep only the most
// recent pending event for each action ID; timestamps are captured on arrival
// so an asynchronous result cannot masquerade as newer physical activity.
export function createBatteryActivityMonitor({ profilesDirectory, onActivity, resolve = resolveBatteryActivity,
  now = () => Date.now(), monotonicNow = () => performance.now(), timers = globalThis, intervalMs = 250 } = {}) {
  if (typeof profilesDirectory !== 'string' || typeof onActivity !== 'function' || typeof resolve !== 'function' ||
      !Number.isFinite(intervalMs) || intervalMs < 250) throw new TypeError('Battery activity monitor requires valid options');
  const pending = new Map();
  let closed = false, running = false, timer = null, lastStart = -Infinity;

  function run() {
    if (closed || running || timer !== null || !pending.size) return;
    const remaining = Math.max(0, intervalMs - (monotonicNow() - lastStart));
    if (remaining > 0) {
      timer = timers.setTimeout(() => { timer = null; run(); }, remaining);
      timer?.unref?.();
      return;
    }
    const [id, item] = pending.entries().next().value;
    pending.delete(id);
    running = true;
    lastStart = monotonicNow();
    Promise.resolve().then(() => resolve({ profilesDirectory, message: item.message, eventAt: item.at })).then(result => {
      if (closed || !deviceId.test(result ?? '')) return;
      try { Promise.resolve(onActivity(result.toLowerCase(), item.at)).catch(() => {}); } catch { /* Observation must not affect controls. */ }
    }).catch(() => {}).finally(() => { running = false; run(); });
  }

  return {
    note(message) {
      if (closed) return;
      const actionId = typeof message?.actionid === 'string' ? message.actionid.toLowerCase() : '';
      const kind = Object.hasOwn(actions, message?.uuid) ? actions[message.uuid] : null;
      const position = message?.param?.Position;
      const at = now();
      if (!Number.isFinite(at) || at < 0 || !profileId.test(actionId) || !kind || !kind.events.includes(message?.cmd) ||
          message?.param?.Action !== message.uuid || message?.param?.Control !== kind.kind ||
          message?.key !== position || !kind.positions.includes(position)) return;
      const snapshot = { actionid: actionId, cmd: message.cmd, uuid: message.uuid, key: position,
        param: { Action: message.uuid, Control: kind.kind, Position: position } };
      pending.delete(actionId);
      if (pending.size >= 128) pending.delete(pending.keys().next().value);
      pending.set(actionId, { message: snapshot, at });
      run();
    },
    close() {
      closed = true;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      pending.clear();
    },
  };
}
