// Isolated Ulanzi transport binding. Installed manifests are intentionally untouched.
const BUTTONS = { '0_0': '1', '0_1': '2', '0_2': '3' };

export function bindControl(api, runtime, diagnostic = () => {}, capture = () => false) {
  const instances = new Map();
  const presses = new Map();
  let activeMode = null;
  let lastActionId = null;
  function reset() {
    presses.clear();
    activeMode = null;
    lastActionId = null;
    void runtime.event('reset');
  }
  function register(message) {
    const action = message?.param;
    if (typeof message?.actionid !== 'string' || !action) return;
    const systemSwitcherOnly = action.SystemSwitcherOnly === true;
    const browserProfile = !systemSwitcherOnly && action.BrowserProfile === true;
    const telegramProfile = !systemSwitcherOnly && !browserProfile && action.TelegramProfile === true;
    const mode = systemSwitcherOnly ? 'switcher-only' : browserProfile ? 'browser' : telegramProfile ? 'telegram' : 'normal';
    const hadBrowser = [...instances.values()].some(item => item.mode === 'browser');
    const previous = instances.get(message.actionid);
    let next;
    if (action.Control === 'key' && BUTTONS[action.Position]) next = { kind: 'key', button: BUTTONS[action.Position], original: action.OriginalHotkey || '', mode };
    else if (action.Control === 'dial' && action.Position === '0_3') next = { kind: 'dial', mode };
    else return;
    if (previous && (previous.mode !== mode || previous.kind !== next.kind || previous.button !== next.button)) reset();
    instances.set(message.actionid, next);
    diagnostic('register', { kind: action.Control, position: action.Position, mode });
    if (browserProfile && !hadBrowser) void runtime.event('profileActive', { browserProfile: true });
  }
  const instance = message => instances.get(message?.actionid);
  function selectMode(item, actionid) {
    if (activeMode !== null && activeMode !== item.mode) reset();
    activeMode = item.mode;
    lastActionId = actionid;
  }
  const profile = item => item.mode === 'switcher-only' ? { systemSwitcherOnly: true } : item.mode === 'browser' ? { browserProfile: true } : item.mode === 'telegram' ? { telegramProfile: true } : {};
  function down(message, kind) {
    const item = instance(message);
    if (item?.kind !== kind || capture(kind === 'key' ? 'down' : 'dialDown', item.button ? { button: item.button } : undefined)) return;
    const control = item.button ?? 'dial';
    const owner = presses.get(control);
    if (owner === message.actionid) return;
    if (owner !== undefined) reset();
    selectMode(item, message.actionid);
    presses.set(control, message.actionid);
    if (kind === 'key') void runtime.event('down', { button: item.button, original: item.original, ...profile(item) });
    else if (item.mode === 'normal') void runtime.event('dialDown');
    else void runtime.event('dialDown', profile(item));
  }
  function up(message, kind) {
    const item = instance(message);
    if (item?.kind !== kind) return;
    const captured = capture(kind === 'key' ? 'up' : 'dialUp', item.button ? { button: item.button } : undefined);
    const control = item.button ?? 'dial';
    // A late release from a previous profile must not release the button
    // in the current profile, or reset the pending chord by changing modes.
    if (presses.get(control) !== message.actionid) return;
    presses.delete(control);
    if (captured) reset();
    else if (kind === 'key') void runtime.event('up', item.button);
    else void runtime.event('dialUp');
  }
  api.onAdd(register);
  api.onParamFromApp(register);
  api.onKeyDown(message => down(message, 'key'));
  api.onKeyUp(message => up(message, 'key'));
  api.onDialDown(message => down(message, 'dial'));
  api.onDialUp(message => up(message, 'dial'));
  api.onDialRotate(message => {
    const item = instance(message);
    if (item?.kind !== 'dial') return;
    const direction = message.rotateEvent?.replace(/^hold-/, '');
    if ((direction === 'left' || direction === 'right') && !capture('rotate', { direction })) { selectMode(item, message.actionid); void runtime.event('rotate', item.mode !== 'normal' ? { direction, ...profile(item) } : direction); }
  });
  api.onClear(message => {
    const removed = [];
    for (const entry of message?.param || []) {
      const item = instance(entry);
      if (!item) continue;
      removed.push({ id: entry.actionid, ...item });
      instances.delete(entry.actionid);
    }
    // The incoming profile may already be delivering gestures when the
    // previous one is cleared. Some profiles use the same mode and keys.
    const retained = [...instances.values()];
    const clearedActive = removed.some(item => {
      if (activeMode === null || item.id === lastActionId || presses.get(item.button ?? 'dial') === item.id) return true;
      if (item.mode !== activeMode) return false;
      return !retained.some(other => other.mode === item.mode && other.kind === item.kind && other.button === item.button);
    });
    if (clearedActive) {
      reset();
      if (retained.some(item => item.mode === 'browser')) void runtime.event('profileActive', { browserProfile: true });
    }
  });
  api.onClose(() => { reset(); void runtime.close(); });
  return { owns: message => instances.has(message?.actionid) };
}
