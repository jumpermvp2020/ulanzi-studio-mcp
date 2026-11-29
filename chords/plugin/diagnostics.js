import { constants, openSync, fstatSync, fchmodSync, writeSync, closeSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Bounded local diagnostics contain gesture kinds, application category and
// fixed error messages only. They never include chat text, titles or URLs.
export function createDiagnostic(path) {
  return (event, details = {}) => {
    let fd;
    try {
      mkdirSync(dirname(path), { recursive: true });
      fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      fchmodSync(fd, 0o600);
      if (fstatSync(fd).size > 2 * 1024 * 1024) { closeSync(fd); fd = openSync(path, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW); }
      const safe = {};
      for (const key of ['type', 'button', 'direction', 'app', 'stage', 'error', 'kind', 'position', 'session']) {
        if (typeof details[key] === 'string') safe[key] = details[key].slice(0, 120);
      }
      if (['normal', 'switcher-only', 'browser'].includes(details.mode)) safe.mode = details.mode;
      if (event === 'codex-dictation-request') {
        for (const key of ['outcome', 'phase', 'reason', 'detail']) {
          if (typeof details[key] === 'string') safe[key] = details[key].slice(0, 64);
        }
        if (Number.isSafeInteger(details.durationMs) && details.durationMs >= 0) safe.durationMs = details.durationMs;
      }
      writeSync(fd, `${JSON.stringify({ at: Date.now(), event, ...safe })}\n`);
    } catch { /* Diagnostics must never block the controls. */ }
    finally { if (fd != null) try { closeSync(fd); } catch {} }
  };
}
