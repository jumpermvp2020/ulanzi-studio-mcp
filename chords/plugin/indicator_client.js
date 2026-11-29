import { spawn } from 'node:child_process';

export class IndicatorClient {
  constructor(executable, onError = () => {}) { this.executable = executable; this.onError = onError; this.child = null; }
  ensure() {
    if (!this.child) {
      const child = spawn(this.executable, [], { stdio: ['pipe', 'ignore', 'ignore'] });
      this.child = child;
      child.on('error', error => { if (this.child === child) this.child = null; this.onError(error); });
      child.stdin.on('error', error => { if (this.child === child) this.child = null; this.onError(error); });
      child.on('exit', () => { if (this.child === child) this.child = null; });
    }
  }
  set(mode) {
    if (!['navigation', 'hide', 'chrome-tabs', 'chrome-page', 'chrome-adjust'].includes(mode)) return;
    if (!this.child && mode === 'hide') return;
    this.ensure();
    if (this.child?.stdin.writable) this.child.stdin.write(`${mode}\n`);
  }
  profile({ appPath, isDefault } = {}) {
    if (typeof isDefault !== 'boolean') return;
    if (!isDefault && (typeof appPath !== 'string' || !appPath.startsWith('/') || appPath.length > 4096 || appPath.includes('\0'))) return;
    const payload = isDefault ? { isDefault: true } : { isDefault: false, appPath };
    this.ensure();
    if (this.child?.stdin.writable) this.child.stdin.write(`profile:${Buffer.from(JSON.stringify(payload)).toString('base64')}\n`);
  }
  chat({ selected, rows }, { tick = false } = {}) {
    const index = rows?.findIndex(row => row.id === selected?.id) ?? -1;
    if (index < 0) return;
    const offset = Math.max(0, Math.min(index - 10, rows.length - 21));
    const visible = rows.slice(offset, offset + 21).map(row => ({
      title: row.title.slice(0, 200),
      project: row.project.slice(0, 100),
      group: row.projectKey ?? row.project,
      kind: row.kind,
      collapsed: row.kind === 'project' && row.collapsed === true,
      ...(row.kind === 'chat' && row.isUnread === true ? { isUnread: true } : {}),
      projectIcon: typeof row.projectIcon === 'string' ? row.projectIcon.slice(0, 40) : undefined,
      projectColor: typeof row.projectColor === 'string' ? row.projectColor.slice(0, 40) : undefined,
      projectEmoji: typeof row.projectEmoji === 'string' ? [...row.projectEmoji].slice(0, 16).join('') : undefined,
    }));
    const text = JSON.stringify({ rows: visible, index: index - offset, offset, total: rows.length, tick: tick === true });
    this.ensure();
    if (this.child?.stdin.writable) this.child.stdin.write(`chat:${Buffer.from(text).toString('base64')}\n`);
  }
  notice(message) {
    if (typeof message !== 'string' || !message) return;
    this.ensure();
    if (this.child?.stdin.writable) this.child.stdin.write(`notice:${Buffer.from(message.slice(0, 100)).toString('base64')}\n`);
  }
  close() { if (this.child?.stdin.writable) this.child.stdin.end(); this.child = null; }
}
