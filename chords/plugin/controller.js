// Gesture and mode decisions; the host executes the emitted actions.
const isMattermostProfile = context => context?.mattermostProfile === true &&
  !context?.systemSwitcherOnly && !context?.browserProfile && !context?.telegramProfile &&
  context?.app === 'mattermost' && Number.isInteger(context?.pid) && context.pid > 0;
const invalidMattermostProfile = context => context?.mattermostProfile === true &&
  !context?.systemSwitcherOnly && !context?.browserProfile && !context?.telegramProfile &&
  !isMattermostProfile(context);

export class Controller {
  constructor({ emit, timers = globalThis, now = () => Date.now(), chordMs = 180, holdMs = 3001, buttonHoldMs = 2000 }) {
    this.emit = emit;
    this.timers = timers;
    this.now = now;
    this.chordMs = chordMs;
    this.holdMs = holdMs;
    this.buttonHoldMs = buttonHoldMs;
    this.buttons = new Map();
    this.dial = null;
    this.mode = 'normal';
    this.chromeZone = 'tabs';
    this.chromeAdjust = false;
    this.telegramZone = 'chats';
    this.mattermostZone = 'chats';
    this.mattermostPid = null;
    this.mattermostChatRotation = null;
    this.resetSwitcherRotation();
  }

  resetSwitcherRotation() {
    this.switcherDirection = null;
    this.switcherTicks = 0;
    this.switcherThreshold = 2;
    this.switcherHasMoved = false;
  }

  rememberMattermostTarget(context) {
    if (this.mode === 'switcher') return;
    const mattermost = isMattermostProfile(context);
    if (this.mattermostPid !== null && (!mattermost || this.mattermostPid !== context.pid)) {
      this.mattermostZone = 'chats';
      this.mattermostChatRotation = null;
      for (const state of this.buttons.values()) {
        if (isMattermostProfile(state.context)) {
          this.timers.clearTimeout(state.timer);
          state.consumed = true;
        }
      }
      if (this.dial && isMattermostProfile(this.dial.context)) {
        this.timers.clearTimeout(this.dial.timer);
        this.dial.consumed = true;
      }
    }
    this.mattermostPid = mattermost ? context.pid : null;
  }

  down(button, context, timing = { at: this.now(), releasedAt: null }) {
    if (timing.cancelled || !['1', '2', '3'].includes(button)) return;
    this.rememberMattermostTarget(context);
    if (invalidMattermostProfile(context)) return;
    if (this.buttons.has(button)) return;
    if (context?.systemSwitcherOnly && button === '1') return;
    const immediatePrevious = button === '1' && context?.app === 'yandex-music' &&
      !context?.systemSwitcherOnly && !context?.browserProfile && this.mode !== 'switcher';
    const state = { context, consumed: false, timer: null, at: timing.at, timing };
    const areaProfile = context?.browserProfile || context?.telegramProfile || isMattermostProfile(context);
    const codexChord = context?.app === 'codex' && Number.isInteger(context?.pid) && context.pid > 0 &&
      !context?.systemSwitcherOnly && !areaProfile && this.mode !== 'switcher';
    const candidates = areaProfile && this.mode === 'switcher' ? [] : button === '2' ? (areaProfile || codexChord ? ['3', '1'] : ['3'])
      : button === '3' ? ['2'] : (areaProfile || codexChord ? ['2'] : []);
    const otherButton = candidates.find(candidate => {
      const item = this.buttons.get(candidate);
      return item && !item.timing.cancelled && !!item.context?.systemSwitcherOnly === !!context?.systemSwitcherOnly &&
        !!item.context?.browserProfile === !!context?.browserProfile && !item.consumed &&
        !!item.context?.telegramProfile === !!context?.telegramProfile &&
        isMattermostProfile(item.context) === isMattermostProfile(context) &&
        (!areaProfile || (item.context?.pid === context.pid && item.context?.app === context.app)) &&
        (!(codexChord && (button === '1' || candidate === '1')) ||
          (item.context?.app === 'codex' && item.context?.pid === context.pid)) &&
        (!([item.context?.app, context?.app].includes('yandex-music')) ||
          (item.context?.app === context?.app && item.context?.pid === context?.pid)) &&
        state.at >= item.at && state.at - item.at <= this.chordMs &&
        (item.timing.releasedAt == null || item.timing.releasedAt >= state.at);
    });
    const other = this.buttons.get(otherButton);
    if (other) {
      this.timers.clearTimeout(other.timer);
      other.consumed = state.consumed = true;
      this.buttons.set(button, state);
      if (isMattermostProfile(context) && this.mode !== 'switcher' && (button === '1' || otherButton === '1')) {
        const previousZone = this.mattermostZone;
        this.mattermostZone = previousZone === 'chats' ? 'messages' : 'chats';
        this.mattermostChatRotation = null;
        this.emit({ type: 'mattermost.zone', zone: this.mattermostZone, previousZone, context });
      } else if (context?.telegramProfile && this.mode !== 'switcher' && (button === '1' || otherButton === '1')) {
        const previousZone = this.telegramZone;
        this.telegramZone = this.telegramZone === 'chats' ? 'messages' : 'chats';
        this.emit({ type: 'telegram.zone', zone: this.telegramZone, previousZone, context });
      } else if (context?.browserProfile && this.mode !== 'switcher' && (button === '1' || otherButton === '1')) {
        this.chromeZone = this.chromeZone === 'tabs' ? 'page' : 'tabs';
        this.chromeAdjust = false;
        if (this.chromeZone === 'page') this.emit({ type: 'chrome.focusPage', context });
        this.emit({ type: 'chrome.zone', zone: this.chromeZone });
      } else if (codexChord && (button === '1' || otherButton === '1')) {
        this.emit({ type: 'codex.steer', context });
      } else {
        this.mode = 'switcher';
        this.mattermostChatRotation = null;
        this.resetSwitcherRotation();
        this.emit({ type: 'switcher.open' });
      }
      return;
    }
    this.buttons.set(button, state);
    if (immediatePrevious) {
      // Button 1 has no chord or hold action in the music profile. Send on
      // press, then consume release to avoid repeating the previous track.
      state.consumed = true;
      this.emit({ type: 'music.previous', context });
      return;
    }
    const musicHold = context?.app === 'yandex-music' && button === '2' && this.mode !== 'switcher';
    const normalHold = context?.app !== 'yandex-music' && (button === '1' || (button === '3' && this.mode !== 'switcher'));
    if (!context?.systemSwitcherOnly && !context?.browserProfile && !context?.telegramProfile && !isMattermostProfile(context) && (musicHold || normalHold)) {
      state.holdMs = musicHold ? this.holdMs : this.buttonHoldMs;
      state.timer = this.timers.setTimeout(() => this.buttonHold(button, state), Math.max(0, state.holdMs - (this.now() - state.at)));
    }
  }

  buttonHold(button, state) {
    if (this.buttons.get(button) !== state || state.consumed || state.timing.cancelled || (state.timing.releasedAt != null && state.timing.releasedAt - state.at < state.holdMs)) return;
    state.consumed = true;
    if (state.context?.app === 'yandex-music' && button === '2') {
      this.emit({ type: 'music.wave', context: state.context });
    } else if (button === '1') {
      if (this.mode === 'switcher') { this.resetSwitcherRotation(); this.emit({ type: 'switcher.cancel' }); }
      if (this.mode !== 'normal') { this.mode = 'normal'; this.emit({ type: 'mode.changed', mode: 'normal' }); }
      this.emit({ type: 'voice.start', context: state.context });
    } else this.emit({ type: 'application.forceQuit', context: state.context });
  }

  up(button) {
    const state = this.buttons.get(button);
    if (!state) return;
    if (!state.consumed && state.timer != null && state.timing.releasedAt != null && state.timing.releasedAt - state.at >= state.holdMs) this.buttonHold(button, state);
    this.buttons.delete(button);
    this.timers.clearTimeout(state.timer);
    if (state.consumed || state.timing.cancelled) return;
    if (this.mode === 'switcher') {
      if (button === '3') {
        this.mode = 'normal'; this.resetSwitcherRotation(); this.emit({ type: 'switcher.cancel' });
        if (state.context?.browserProfile) this.emit({ type: 'chrome.zone', zone: this.chromeAdjust ? 'adjust' : this.chromeZone });
      }
      return;
    }
    if (state.context?.systemSwitcherOnly) return;
    if (isMattermostProfile(state.context)) return;
    if (state.context?.telegramProfile) {
      if (button === '1') this.emit({ type: 'telegram.dictation', context: state.context });
      else if (button === '2') this.emit({ type: 'telegram.finishDictation', context: state.context });
      else if (button === '3') this.emit({ type: 'telegram.cancelOrClear', context: state.context });
      return;
    }
    if (state.context?.app === 'yandex-music' && !state.context?.browserProfile) {
      this.emit({ type: { '1': 'music.previous', '2': 'music.toggle', '3': 'music.next' }[button], context: state.context });
      return;
    }
    if (state.context?.browserProfile) {
      if (button === '1' && this.chromeZone === 'page') {
        this.chromeAdjust = !this.chromeAdjust;
        this.emit({ type: 'chrome.zone', zone: this.chromeAdjust ? 'adjust' : 'page' });
      } else if (button === '2') this.emit({ type: 'media.toggle', context: state.context });
      else if (button === '3') this.emit({ type: 'chrome.back', context: state.context });
      return;
    }
    const app = state.context?.app;
    if (button === '1') {
      this.emit({ type: 'dictation.toggle', context: state.context });
      return;
    }
    if (this.mode === 'navigation') {
      if ((app === 'chrome' || app === 'safari') && (button === '2' || button === '3')) {
        this.emit({ type: button === '2' ? 'media.play' : 'media.pause', context: state.context });
        return;
      }
    }
    if (app === 'codex') {
      this.emit({ type: button === '2' ? 'codex.submit' : 'dictation.cancel', context: state.context });
    } else if (app === 'chrome' || app === 'safari') {
      this.emit({ type: button === '2' ? 'browser.nextTab' : 'key.cancel', context: state.context });
    } else this.emit({ type: button === '2' ? 'key.confirm' : 'key.cancel', context: state.context });
  }

  dialDown(context, timing = { at: this.now(), releasedAt: null }) {
    if (timing.cancelled) return;
    this.rememberMattermostTarget(context);
    if (invalidMattermostProfile(context)) return;
    if (this.dial) return;
    if (context?.systemSwitcherOnly && this.mode !== 'switcher') return;
    if (context?.app === 'yandex-music' && this.mode !== 'switcher') return;
    const state = { context, consumed: false, timer: null, at: timing.at, timing };
    this.dial = state;
    if (!context?.systemSwitcherOnly && !context?.browserProfile && !context?.telegramProfile && !isMattermostProfile(context)) state.timer = this.timers.setTimeout(() => this.dialHold(state), Math.max(0, this.holdMs - (this.now() - state.at)));
  }

  dialHold(state) {
    if (this.dial !== state || state.consumed || state.timing.cancelled || (state.timing.releasedAt != null && state.timing.releasedAt - state.at < this.holdMs)) return;
    state.consumed = true;
    if (this.mode === 'switcher') { this.resetSwitcherRotation(); this.emit({ type: 'switcher.cancel' }); }
    this.mode = this.mode === 'navigation' ? 'normal' : 'navigation';
    this.emit({ type: 'mode.changed', mode: this.mode });
  }

  dialUp() {
    const state = this.dial;
    if (!state) return;
    if (!state.context?.systemSwitcherOnly && !state.context?.browserProfile && !state.context?.telegramProfile && !isMattermostProfile(state.context) && !state.consumed && state.timing.releasedAt != null && state.timing.releasedAt - state.at >= this.holdMs) this.dialHold(state);
    this.dial = null;
    this.timers.clearTimeout(state.timer);
    if (state.consumed || state.timing.cancelled) return;
    if (this.mode === 'switcher') {
      this.mode = 'normal';
      this.resetSwitcherRotation();
      this.emit({ type: 'switcher.select' });
      if (state.context?.browserProfile) this.emit({ type: 'chrome.zone', zone: this.chromeAdjust ? 'adjust' : this.chromeZone });
    } else if (isMattermostProfile(state.context)) {
      return;
    } else if (state.context?.telegramProfile) {
      this.emit({ type: 'telegram.submit', context: state.context });
    } else if (state.context?.browserProfile) {
      if (this.chromeZone === 'page') this.emit({ type: 'chrome.pageActivate', context: state.context });
    } else if (this.mode === 'navigation') {
      this.mode = 'normal';
      this.emit({ type: 'navigation.activate', context: state.context });
      this.emit({ type: 'mode.changed', mode: this.mode });
    } else if (state.context?.app === 'codex') {
      this.emit({ type: 'codex.openSelectedChat', context: state.context });
    } else this.emit({ type: 'key.confirm', context: state.context });
  }

  rotate(direction, context) {
    if (direction !== 'left' && direction !== 'right') return;
    this.rememberMattermostTarget(context);
    if (invalidMattermostProfile(context)) return;
    if (this.mode === 'switcher') {
      if (this.switcherDirection && this.switcherDirection !== direction) {
        // Reverse immediately so a user can correct the selection without
        // cancelling residual motion from the opposite direction.
        this.switcherDirection = direction;
        this.switcherTicks = this.switcherHasMoved ? 0 : 1;
        this.switcherThreshold = 2;
        if (this.switcherHasMoved) this.emit({ type: 'switcher.move', direction });
        return;
      }
      this.switcherDirection = direction;
      if (++this.switcherTicks >= this.switcherThreshold) {
        this.switcherTicks = 0;
        this.switcherThreshold = this.switcherThreshold === 2 ? 1 : 2;
        this.switcherHasMoved = true;
        this.emit({ type: 'switcher.move', direction });
      }
    }
    else if (context?.systemSwitcherOnly) this.emit({ type: 'scroll', direction, context });
    else if (isMattermostProfile(context)) {
      if (this.mattermostZone === 'chats') {
        const at = this.now(), previous = this.mattermostChatRotation;
        // A single tick and a direction correction respond immediately. In a
        // continuous burst, suppress one in three ticks to ease selection.
        const continuing = previous && previous.pid === context.pid && previous.direction === direction &&
          at >= previous.at && at - previous.at <= 350;
        const tick = continuing ? previous.tick % 3 + 1 : 1;
        this.mattermostChatRotation = { pid: context.pid, direction, at, tick };
        if (tick === 3) return;
      } else this.mattermostChatRotation = null;
      this.emit({ type: 'mattermost.rotate', zone: this.mattermostZone, direction, context });
    }
    else if (context?.telegramProfile) this.emit({ type: 'telegram.scroll', zone: this.telegramZone, direction, context });
    else if (context?.app === 'yandex-music' && !context?.browserProfile) this.emit({ type: 'music.volume', direction, context });
    else if (context?.browserProfile) {
      const type = this.chromeZone === 'tabs' ? (direction === 'left' ? 'chrome.previousTab' : 'chrome.nextTab')
        : this.chromeAdjust ? 'browser.adjust' : 'chrome.pageMove';
      this.emit({ type, direction, context });
    }
    else if (this.mode === 'navigation') this.emit({ type: 'navigation.move', direction, context });
    else if (context?.app === 'codex') this.emit({ type: 'codex.rotate', direction, context });
    else this.emit({ type: 'scroll', direction, context });
  }

  expireSwitcher() {
    if (this.mode !== 'switcher') return;
    // Inputs held while the switcher closes belong to that switcher. Their
    // subsequent release must not trigger a normal action in the app.
    for (const state of this.buttons.values()) {
      this.timers.clearTimeout(state.timer);
      state.consumed = true;
    }
    if (this.dial) {
      this.timers.clearTimeout(this.dial.timer);
      this.dial.consumed = true;
    }
    this.mode = 'normal';
    this.resetSwitcherRotation();
    this.emit({ type: 'switcher.cancel' });
  }

  reset() {
    for (const item of this.buttons.values()) this.timers.clearTimeout(item.timer);
    this.buttons.clear();
    if (this.dial) this.timers.clearTimeout(this.dial.timer);
    this.dial = null;
    if (this.mode === 'switcher') this.emit({ type: 'switcher.cancel' });
    this.mode = 'normal';
    this.resetSwitcherRotation();
    this.chromeZone = 'tabs';
    this.chromeAdjust = false;
    this.telegramZone = 'chats';
    this.mattermostZone = 'chats';
    this.mattermostPid = null;
    this.mattermostChatRotation = null;
  }
}
