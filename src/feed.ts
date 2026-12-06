import { Listener, Quote, headline } from "./types";

const HISTORY_MAX = 240;
const EMIT_EVERY_MS = 250; // throttle: busy Polymarket books send ~75 events/s

/** Base class: holds the latest quote, fans it out to listeners, throttled. */
export abstract class Feed {
  quote: Quote;
  private listeners = new Set<Listener>();
  private emitTimer: number | null = null;
  private lastEmit = 0;
  running = false;

  constructor(transport: Quote["transport"]) {
    this.quote = { status: "connecting", transport, history: [], updates: 0 };
  }

  abstract start(): void;
  abstract stop(): void;

  addListener(l: Listener) {
    this.listeners.add(l);
    l(this.quote);
  }
  removeListener(l: Listener) {
    this.listeners.delete(l);
  }
  get listenerCount() {
    return this.listeners.size;
  }

  /** Merge a partial update, record history if the headline moved, schedule an emit. */
  protected update(patch: Partial<Quote>, countsAsUpdate = true) {
    const before = headline(this.quote);
    Object.assign(this.quote, patch);
    if (countsAsUpdate) this.quote.updates++;
    const after = headline(this.quote);
    if (after !== undefined && after !== before) {
      const h = this.quote.history;
      h.push([Date.now(), after]);
      if (h.length > HISTORY_MAX) h.splice(0, h.length - HISTORY_MAX);
    }
    this.scheduleEmit();
  }

  private scheduleEmit() {
    if (this.emitTimer !== null) return;
    const wait = Math.max(0, EMIT_EVERY_MS - (Date.now() - this.lastEmit));
    this.emitTimer = window.setTimeout(() => {
      this.emitTimer = null;
      this.lastEmit = Date.now();
      for (const l of this.listeners) l(this.quote);
    }, wait);
  }

  dispose() {
    this.stop();
    if (this.emitTimer !== null) window.clearTimeout(this.emitTimer);
    this.emitTimer = null;
    this.listeners.clear();
  }
}
