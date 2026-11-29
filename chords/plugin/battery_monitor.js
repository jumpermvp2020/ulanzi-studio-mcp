import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { constants, inflateRawSync } from 'node:zlib';

// Mars xlog frames from Studio 3.4.8: unencrypted, with a fixed 73-byte header.
const frameHeaderSize = 73;
const maxFrameSize = 4 * 1024 * 1024;
const freshnessMs = 5 * 60 * 1000;
const batteryReport = /\[Battery\]\[Updated\] flashId:\s*([^\s|]+)\s*\| Level:\s*(\d{1,3})\s*\| Access:\s*(true|false)\s*\| charging:\s*([01])\s*\| chargeFull:\s*([01])(?:\s|$)/;
const disconnected = /\[Device disconnected:\s*"?([0-9a-f-]+)"?\s*\]/i;
// The two observed, verified transitions. Other combinations are ambiguous.
const deviceState = /onDeviceStateChanged\s+flashId:\s*"?([0-9a-f-]+)"?\s+isActive\s+(true|false)\s+true(?=\s|\]|$)/i;
const validDeviceId = value => typeof value === 'string' && /^[0-9a-f-]{1,128}$/.test(value);
const validReading = value => value && typeof value === 'object' && !Array.isArray(value) &&
  Number.isInteger(value.level) && value.level >= 0 && value.level <= 100 &&
  typeof value.at === 'number' && Number.isFinite(value.at) && value.at >= 0 && value.at <= Date.now() + 60_000;

// Keep only the last real measurement for each device. Charging and
// connection state are deliberately not cached as they can change offline.
export async function readBatteryCache(filename) {
  try {
    const file = await open(filename, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 65536) return { devices: {}, lastDeviceId: null };
      const data = JSON.parse(await file.readFile('utf8'));
      if (data?.version !== 1 || !data.devices || typeof data.devices !== 'object' || Array.isArray(data.devices) || Object.keys(data.devices).length > 128) return { devices: {}, lastDeviceId: null };
      const devices = {};
      for (const [id, value] of Object.entries(data.devices)) {
        if (validDeviceId(id) && validReading(value)) devices[id] = { level: value.level, at: value.at };
      }
      const lastDeviceId = validDeviceId(data.lastDeviceId) ? data.lastDeviceId : null;
      return { devices, lastDeviceId };
    } finally { await file.close(); }
  } catch { return { devices: {}, lastDeviceId: null }; }
}

export async function writeBatteryCache(filename, cache) {
  const devices = {};
  for (const [id, value] of Object.entries(cache.devices ?? {})) {
    if (validDeviceId(id) && validReading(value)) devices[id] = { level: value.level, at: value.at };
  }
  if (Object.keys(devices).length > 128) throw new Error('Too many cached devices');
  const lastDeviceId = validDeviceId(cache.lastDeviceId) ? cache.lastDeviceId : null;
  const data = JSON.stringify({ version: 1, devices, lastDeviceId });
  const temp = `${filename}.${randomUUID()}.tmp`;
  try {
    const file = await open(temp, 'wx', 0o600);
    try { await file.writeFile(data, 'utf8'); await file.sync(); } finally { await file.close(); }
    await rename(temp, filename);
  } finally { await unlink(temp).catch(() => {}); }
}

function reportTime(line) {
  const time = /^\[\w\]\[(\d{4}-\d{2}-\d{2}) ([+-])(\d{1,2})\.(\d+) (\d{2}:\d{2}:\d{2}\.\d{3})\]/.exec(line);
  if (!time) return NaN;
  const [, date, sign, hour, decimal, clock] = time;
  const minutes = String(Math.round(Number(`0.${decimal}`) * 60)).padStart(2, '0');
  return Date.parse(`${date}T${clock}${sign}${hour.padStart(2, '0')}:${minutes}`);
}

export function scanBatteryFrames(buffer, deviceId, previous = null, previousConnection = null) {
  let offset = 0;
  let latest = previous;
  const latestConnectionTime = Date.now() + 1000;
  let connection = previousConnection?.at <= latestConnectionTime ? previousConnection : null;
  let unsupported = false;
  let incomplete = false;
  while (offset + frameHeaderSize < buffer.length) {
    const kind = buffer[offset];
    const length = buffer.readUInt32LE(offset + 5);
    // The active mmap is preallocated and zero-padded after its last frame.
    if (kind === 0 && buffer.subarray(offset).every(byte => byte === 0)) break;
    if ((kind !== 8 && kind !== 9) || length > maxFrameSize) { unsupported = true; break; }
    const end = offset + frameHeaderSize + length;
    if (end >= buffer.length) { incomplete = true; break; }
    if (buffer[end] !== 0) { unsupported = true; break; }
    const payload = buffer.subarray(offset + frameHeaderSize, end);
    offset = end + 1;
    let decoded;
    try {
      decoded = kind === 9
        ? inflateRawSync(payload, { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: 8 * 1024 * 1024 })
        : payload;
    }
    catch { unsupported = true; break; }
    for (const line of decoded.toString('utf8').split('\n')) {
      const linkState = deviceState.exec(line);
      const lostConnection = disconnected.exec(line);
      const linkMatch = linkState ?? lostConnection;
      if (linkMatch?.[1].toLowerCase() === deviceId) {
        const at = reportTime(line);
        const connected = linkState ? linkState[2].toLowerCase() === 'true' : false;
        // At an equal timestamp, an explicit disconnect wins conservatively.
        if (Number.isFinite(at) && at <= latestConnectionTime && (!connection || at > connection.at ||
            (at === connection.at && !connected && connection.connected))) connection = { at, connected };
      }
      const match = batteryReport.exec(line);
      const lost = match ? null : lostConnection;
      if ((match ?? lost)?.[1].toLowerCase() !== deviceId) continue;
      const at = reportTime(line);
      if (!Number.isFinite(at) || (latest && at < latest.eventAt)) continue;
      // Re-reading the same report must not turn a recorded disconnection or
      // source failure into a new live reading.
      if (latest && at === latest.eventAt && latest.accessible === false && match?.[3] === 'true') continue;
      if (match && match[3] === 'true' && Number(match[2]) <= 100) {
        latest = { at, eventAt: at, level: Number(match[2]), charging: match[4] === '1', full: match[5] === '1', accessible: true };
      } else if (lost || match?.[3] === 'false') {
        latest = { ...latest, eventAt: at, accessible: false };
      }
    }
  }
  if (!unsupported && offset < buffer.length && buffer.subarray(offset).some(byte => byte !== 0)) incomplete = true;
  return { offset, latest, connection, unsupported, incomplete };
}

export function batteryDisplay(report, now = Date.now(), connected = null) {
  const age = report?.at == null ? Infinity : now - report.at;
  const live = Boolean(report?.accessible && age >= 0 && age < freshnessMs);
  return { level: report?.level ?? null, charging: live && report.charging, full: live && report.full, live, at: report?.at ?? null, connected: typeof connected === 'boolean' ? connected : null };
}

async function configuredDevice(configDirectory) {
  const source = JSON.parse(await readFile(join(configDirectory, 'device_source.json'), 'utf8'));
  const devices = source.Devices?.filter(device => ['AU05', 'AU05-X'].includes(device.Model) && typeof device.UUID === 'string') ?? [];
  if (devices.length === 1) return devices[0].UUID.toLowerCase();
  if (devices.length === 0) return null;
  const settings = JSON.parse(await readFile(join(configDirectory, 'setting_source.json'), 'utf8'));
  const current = settings.Devices?.find(device => device.DeviceType === settings.CurrentDeviceType)?.CurrentDevice;
  return devices.find(device => device.UUID === current)?.UUID.toLowerCase() ?? null;
}

export function startBatteryMonitor({ directory, executable, onError = () => {}, spawnProcess = spawn, tickMs = 5000, refreshDebounceMs = 250, writeCache = writeBatteryCache }) {
  const logs = join(directory, 'logs');
  const cacheFile = join(directory, 'vibe-battery-cache.json');
  const startedAt = Date.now();
  let sessionFloor = startedAt;
  let lastClockAt = startedAt;
  let child;
  let helperDismissed = false;
  let timer;
  let timerDue = Infinity;
  let closed = false;
  let busy = false;
  let pendingRefresh = false;
  let lastTickStarted = 0;
  let latest = null;
  let deviceId;
  let lastSent;
  let cache;
  let cacheDirty = false;
  let staleThrough = startedAt - 1;
  let connection = null;
  let connectionAfter = startedAt - 1;
  let sourceUncertain = false;
  let firstScan = true;
  const activities = new Map();
  const cursors = new Map();

  function checkClock() {
    const now = Date.now();
    if (now + 1000 < lastClockAt) {
      // Existing timestamps are no longer ordered against the current clock.
      // Start a new connection epoch, without changing cached battery levels.
      sessionFloor = now;
      connectionAfter = now - 1;
      connection = null;
      activities.clear();
      cursors.clear();
    }
    lastClockAt = now;
    return now;
  }

  function schedule(delay) {
    if (closed) return;
    clearTimeout(timer);
    timerDue = Date.now() + delay;
    timer = setTimeout(() => { timer = undefined; timerDue = Infinity; void tick(); }, delay);
    timer.unref?.();
  }

  async function tick() {
    if (closed) return;
    if (busy) { pendingRefresh = true; return; }
    busy = true;
    lastTickStarted = checkClock();
    try {
      if (!cache) cache = await readBatteryCache(cacheFile);
      let nextId;
      let sourceAvailable = true;
      try { nextId = await configuredDevice(join(directory, 'Config')); }
      catch (error) {
        sourceAvailable = false;
        if (error.code !== 'ENOENT') onError(error);
      }
      if (closed) return;
      if (sourceAvailable && deviceId !== nextId) {
        if (deviceId !== undefined) connectionAfter = Math.max(connectionAfter, Date.now(), connection?.at ?? 0);
        connection = null;
        deviceId = nextId;
        cursors.clear();
        const cachedId = nextId ?? cache.lastDeviceId;
        const saved = cache.devices[cachedId];
        latest = saved ? { ...saved, eventAt: saved.at, accessible: false, charging: false, full: false } : null;
        staleThrough = Math.max(startedAt - 1, latest?.eventAt ?? 0);
        if (validDeviceId(nextId) && cache.lastDeviceId !== nextId) {
          cache.lastDeviceId = nextId;
          cacheDirty = true;
        }
      }
      if (!sourceAvailable && !latest && cache.lastDeviceId) {
        const saved = cache.devices[cache.lastDeviceId];
        if (saved) latest = { ...saved, eventAt: saved.at, accessible: false, charging: false, full: false };
      }
      let connectionUncertain = false;
      let sawSource = false;
      if (sourceAvailable && nextId) {
        try {
          const files = (await readdir(logs)).filter(name => /^UlanziDeck_\d{8}\.xlog$/.test(name)).sort().slice(-2);
          for (const name of cursors.keys()) if (!files.includes(name)) cursors.delete(name);
          for (const name of files) {
            const file = await open(join(logs, name), 'r');
            try {
              const stat = await file.stat();
              sawSource = true;
              const cursor = cursors.get(name);
              const sameFile = cursor?.ino === stat.ino && stat.size >= cursor.offset;
              if (sameFile && cursor.unsupported) { connectionUncertain = true; continue; }
              const offset = sameFile ? cursor.offset : 0;
              const length = Math.min(stat.size - offset, maxFrameSize + frameHeaderSize + 1);
              if (!length) continue;
              const buffer = Buffer.alloc(length);
              const { bytesRead } = await file.read(buffer, 0, length, offset);
              const result = scanBatteryFrames(buffer.subarray(0, bytesRead), deviceId, latest, connection);
              latest = result.latest;
              connection = result.connection;
              if (result.unsupported || result.incomplete) connectionUncertain = true;
              cursors.set(name, { ino: stat.ino, offset: offset + result.offset, unsupported: result.unsupported });
            } finally { await file.close(); }
          }
          // The current Mars frame can remain in this fixed-size mmap file
          // until Studio rotates it into xlog. Read a fresh bounded snapshot;
          // padding or a partially written final frame must not erase a value.
          try {
            const file = await open(join(logs, 'UlanziDeck.mmap3'), 'r');
            try {
              const stat = await file.stat();
              sawSource = true;
              if (stat.isFile() && stat.size <= maxFrameSize + frameHeaderSize + 1) {
                const buffer = Buffer.alloc(stat.size);
                const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
                const result = scanBatteryFrames(buffer.subarray(0, bytesRead), deviceId, latest, connection);
                latest = result.latest;
                connection = result.connection;
                if (result.unsupported || result.incomplete || bytesRead !== buffer.length) connectionUncertain = true;
              } else connectionUncertain = true;
            } finally { await file.close(); }
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
        } catch (error) {
          sourceAvailable = false;
          if (error.code !== 'ENOENT') onError(error);
        }
      } else {
        sourceAvailable = false;
      }
      const uncertain = !sourceAvailable || !sawSource || connectionUncertain;
      if (uncertain) {
        // One invalidation per outage. A real later activity can confirm the
        // link even when Studio has not produced a usable log frame yet.
        if (!sourceUncertain && !firstScan) connectionAfter = Math.max(connectionAfter, lastTickStarted, connection?.at ?? 0);
        connection = null;
      }
      sourceUncertain = uncertain;
      firstScan = false;
      if (latest && !sourceAvailable) staleThrough = Math.max(staleThrough, latest.eventAt ?? 0);
      if (latest && (!sourceAvailable || latest.eventAt <= staleThrough)) latest = { ...latest, accessible: false };
      if (validDeviceId(deviceId) && validReading(latest) && (!cache.devices[deviceId] || latest.at > cache.devices[deviceId].at)) {
        cache.devices[deviceId] = { level: latest.level, at: latest.at };
        cache.lastDeviceId = deviceId;
        cacheDirty = true;
      }
      if (cacheDirty) {
        try { await writeCache(cacheFile, cache); cacheDirty = false; }
        catch (error) { onError(error); }
      }
      if (closed) return;
      if (!child && !helperDismissed) {
        const process = spawnProcess(executable, [], { stdio: ['pipe', 'ignore', 'ignore'] });
        child = process;
        lastSent = undefined;
        process.on('error', onError);
        process.stdin.on('error', onError);
        process.on('close', code => {
          if (child === process) {
            child = undefined;
            // The menu's "Выход" closes the helper until Studio restarts.
            // Crashes and other exits are still retried on the next tick.
            if (code === 64) helperDismissed = true;
          }
        });
      }
      const activity = sourceAvailable && deviceId ? activities.get(deviceId) : undefined;
      const latestConnectionTime = Date.now() + 1000;
      const validConnection = connection && connection.at > connectionAfter && connection.at <= latestConnectionTime ? connection : null;
      const validActivity = activity != null && activity > connectionAfter && activity <= latestConnectionTime ? activity : null;
      const connected = validActivity !== null && (!validConnection || validActivity > validConnection.at)
        ? true : validConnection?.connected ?? null;
      const message = JSON.stringify(batteryDisplay(latest, Date.now(), connected));
      if (message !== lastSent && child?.stdin.writable) {
        child.stdin.write(`${message}\n`);
        lastSent = message;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') onError(error);
    } finally {
      busy = false;
      if (!closed) {
        const next = pendingRefresh ? Math.max(0, refreshDebounceMs - (Date.now() - lastTickStarted)) : tickMs;
        pendingRefresh = false;
        schedule(next);
      }
    }
  }

  void tick();
  return {
    requestRefresh() {
      if (closed) return;
      if (busy) { pendingRefresh = true; return; }
      const delay = Math.max(0, refreshDebounceMs - (Date.now() - lastTickStarted));
      if (timerDue > Date.now() + delay) schedule(delay);
    },
    observeActivity(id, eventTimestamp) {
      const normalized = typeof id === 'string' ? id.toLowerCase() : null;
      const now = checkClock();
      if (closed || !validDeviceId(normalized) || !Number.isFinite(eventTimestamp) ||
          eventTimestamp < sessionFloor || eventTimestamp > now + 1000) return;
      // A pre-scan event is retained until the configured device is known.
      // Events for any other device never affect the displayed link state.
      if (deviceId !== undefined && normalized !== deviceId) return;
      if (!activities.has(normalized) && activities.size >= 128) return;
      if (eventTimestamp > (activities.get(normalized) ?? -1)) activities.set(normalized, eventTimestamp);
      this.requestRefresh();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      child?.stdin.end();
    },
  };
}
