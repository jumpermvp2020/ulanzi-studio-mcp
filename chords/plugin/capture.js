import { lstatSync, readFileSync } from 'node:fs';

// While a local capture session exists, suppress every physical action and
// record only the gesture and time. Invalid files fail closed for safety.
export function createCapture(path, diagnostic, now = () => Date.now()) {
  return (type, details = {}) => {
    let stat;
    try { stat = lstatSync(path); } catch (error) { return error.code !== 'ENOENT'; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return true;
    let session;
    try { session = JSON.parse(readFileSync(path, 'utf8')); } catch { return true; }
    if (typeof session.id !== 'string' || !/^[0-9a-f-]{36}$/.test(session.id) || !Number.isFinite(session.expires)) return true;
    if (session.expires <= now()) return false;
    diagnostic('capture', { type, button: details.button, direction: details.direction, session: session.id });
    return true;
  };
}
