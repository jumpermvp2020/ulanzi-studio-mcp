/* Chord detection independent of the Ulanzi transport and UI. */
export class ChordEngine {
  constructor({ onDown, onUp, onChord, windowMs = 180, timers = globalThis }) {
    if (!Number.isInteger(windowMs) || windowMs < 50 || windowMs > 500) throw new Error('invalid chord window');
    this.onDown = onDown;
    this.onUp = onUp;
    this.onChord = onChord;
    this.windowMs = windowMs;
    this.timers = timers;
    this.keys = new Map();
    this.pairs = new Map();
  }

  static pair(a, b) { return [a, b].sort().join('|'); }

  configure(pairs) {
    this.reset();
    this.pairs = new Map();
    for (const pair of pairs) {
      if (!Array.isArray(pair.keys) || pair.keys.length !== 2 || pair.keys[0] === pair.keys[1]) throw new Error('invalid pair');
      const id = ChordEngine.pair(...pair.keys);
      if (this.pairs.has(id)) throw new Error('duplicate pair');
      this.pairs.set(id, pair.action);
    }
  }

  down(key, context) {
    if (this.keys.has(key)) return;
    const item = { context, active: false, consumed: false, timer: null };
    for (const [otherKey, other] of this.keys) {
      const action = this.pairs.get(ChordEngine.pair(key, otherKey));
      if (action !== undefined && !other.active && !other.consumed) {
        this.timers.clearTimeout(other.timer);
        other.consumed = true;
        item.consumed = true;
        this.keys.set(key, item);
        this.onChord(action, [otherKey, key]);
        return;
      }
    }
    this.keys.set(key, item);
    item.timer = this.timers.setTimeout(() => {
      if (!this.keys.has(key) || item.consumed) return;
      item.active = true;
      this.onDown(context);
    }, this.windowMs);
  }

  up(key) {
    const item = this.keys.get(key);
    if (!item) return;
    this.keys.delete(key);
    if (item.consumed) return;
    this.timers.clearTimeout(item.timer);
    if (!item.active) this.onDown(item.context);
    this.onUp(item.context);
  }

  reset() {
    for (const item of this.keys.values()) {
      this.timers.clearTimeout(item.timer);
      if (item.active && !item.consumed) this.onUp(item.context);
    }
    this.keys.clear();
  }
}
