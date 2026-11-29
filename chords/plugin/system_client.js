import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export class SystemClient {
  constructor(executable, { timeoutMs = 3000, spawnProcess = spawn, timers = globalThis, now = Date.now } = {}) {
    this.timeoutMs = timeoutMs;
    this.timers = timers;
    this.now = now;
    this.sequence = 0;
    this.pending = new Map();
    this.child = spawnProcess(executable, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', line => {
      let response;
      try { response = JSON.parse(line); } catch { return; }
      const entry = this.pending.get(response.id);
      if (!entry) return;
      this.pending.delete(response.id);
      this.timers.clearTimeout(entry.timer);
      entry.resolve(response);
    });
    this.child.on('error', error => this.fail(error));
    this.child.on('exit', () => this.fail(new Error('Системный помощник остановлен.')));
    this.child.stdin.on('error', error => this.fail(error));
    // Avoid an unread stderr pipe blocking the helper.
    this.child.stderr.resume();
  }

  request(payload) {
    if (!this.child.stdin.writable) return Promise.reject(new Error('Системный помощник недоступен.'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const mattermost = typeof payload.op === 'string' && payload.op.startsWith('mattermost');
      const codexAction = typeof payload.op === 'string' && (payload.op.startsWith('codexDictation') ||
        ['codexSteer', 'codexSubmitOrSteer', 'codexClear', 'codexCancelDictation'].includes(payload.op));
      const timeoutMs = mattermost ? Math.max(this.timeoutMs, 9000)
        : (codexAction || payload.op === 'codexComposerState') ? Math.max(this.timeoutMs, 10000)
        : payload.op?.startsWith('codex') ? Math.max(this.timeoutMs, 6000) : this.timeoutMs;
      const timer = this.timers.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Системный помощник не ответил.'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      // An operation may sit in the helper's input queue. Start its expiry
      // before enqueueing so the helper can reject a request that is too old.
      const request = (mattermost || codexAction) ? { ...payload, id, expiresAt: this.now() + 7000 } : { ...payload, id };
      this.child.stdin.write(`${JSON.stringify(request)}\n`, error => {
        if (!error) return;
        const entry = this.pending.get(id);
        if (entry) { this.pending.delete(id); this.timers.clearTimeout(entry.timer); entry.reject(error); }
      });
    });
  }

  fail(error) {
    for (const entry of this.pending.values()) { this.timers.clearTimeout(entry.timer); entry.reject(error); }
    this.pending.clear();
  }

  close() {
    if (this.child.stdin.writable) this.child.stdin.end();
    this.fail(new Error('Системный помощник закрыт.'));
  }
}
