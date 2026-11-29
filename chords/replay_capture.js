import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Controller } from './plugin/controller.js';

export function replayCapture(events, app) {
  if (!events.length) throw new Error('В записи нет событий пульта.');
  let now = events[0].at, next = 0;
  const jobs = new Map(), output = [], presses = new Map();
  let dial = null;
  const timers = {
    setTimeout(fn, ms) { const id = ++next; jobs.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { jobs.delete(id); },
    advance(target) {
      for (;;) {
        const ready = [...jobs].filter(([, job]) => job.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!ready) break;
        jobs.delete(ready[0]); now = ready[1].at; ready[1].fn();
      }
      now = target;
    },
  };
  const controller = new Controller({ emit: effect => output.push(effect.type), timers, now: () => now });
  const context = { app, pid: 123 };
  for (const event of events) {
    if (!Number.isFinite(event.at) || event.at < now) throw new Error('Нарушен порядок событий.');
    timers.advance(event.at);
    if (event.type === 'down' && ['1', '2', '3'].includes(event.button)) {
      const timing = { at: now, releasedAt: null }; presses.set(event.button, timing); controller.down(event.button, context, timing);
    } else if (event.type === 'up' && presses.has(event.button)) {
      presses.get(event.button).releasedAt = now; controller.up(event.button); presses.delete(event.button);
    } else if (event.type === 'dialDown' && !dial) {
      dial = { at: now, releasedAt: null }; controller.dialDown(context, dial);
    } else if (event.type === 'dialUp' && dial) {
      dial.releasedAt = now; controller.dialUp(); dial = null;
    } else if (event.type === 'rotate') controller.rotate(event.direction, context);
  }
  controller.reset();
  return { effects: output, incomplete: [...presses.keys(), ...(dial ? ['dial'] : [])] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , file, session] = process.argv;
  if (!file || !/^[0-9a-f-]{36}$/.test(session || '')) throw new Error('Нужны путь к журналу и идентификатор записи.');
  const lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean);
  const events = lines.map(line => JSON.parse(line)).filter(item => item.event === 'capture' && item.session === session);
  const coverage = Object.fromEntries(['1', '2', '3'].map(button => [button, events.some(item => item.type === 'down' && item.button === button) && events.some(item => item.type === 'up' && item.button === button)]));
  coverage.dial = events.some(item => item.type === 'dialDown') && events.some(item => item.type === 'dialUp');
  coverage.left = events.some(item => item.type === 'rotate' && item.direction === 'left');
  coverage.right = events.some(item => item.type === 'rotate' && item.direction === 'right');
  console.log(JSON.stringify({ events: events.length, coverage, codex: replayCapture(events, 'codex'), browser: replayCapture(events, 'chrome') }, null, 2));
}
