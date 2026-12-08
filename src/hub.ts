import { detectKind } from "./detect";
import { KalshiEventFeed, ManifoldEventFeed, PolymarketEventFeed } from "./event-feeds";
import { Feed } from "./feed";
import { KalshiFeed, KalshiOptions } from "./kalshi";
import { ManifoldFeed } from "./manifold";
import { PolymarketFeed, PolymarketSocket } from "./polymarket";
import { Listener, MarketSpec, specKey } from "./types";

export interface Subscription {
  setVisible(v: boolean): void;
  unsubscribe(): void;
}

interface Entry {
  feed: Feed;
  visible: Set<object>; // subscribers currently on screen
  subs: number;
  disposeTimer: number | null;
}

const IDLE_DISPOSE_MS = 60_000; // keep a feed (and its history) briefly after its last embed goes away

/**
 * One feed per market, shared by every embed of that market.
 * A feed runs only while at least one of its embeds is on screen and the window is visible.
 */
export class MarketHub {
  readonly socket = new PolymarketSocket();
  private entries = new Map<string, Entry>();
  /** What each block's spec turned out to be (market, one-market event, or event), per session. */
  private kinds = new Map<string, Promise<MarketSpec>>();
  private docVisible = activeDocument.visibilityState !== "hidden";

  constructor(private kalshi: KalshiOptions) {}

  subscribe(spec: MarketSpec, listener: Listener): Subscription {
    const key = specKey(spec);
    let e = this.entries.get(key);
    if (!e) {
      const event = spec.kind === "event";
      const feed = spec.provider === "kalshi" ? (event ? new KalshiEventFeed(spec.id, this.kalshi) : new KalshiFeed(spec.id, this.kalshi))
        : spec.provider === "manifold" ? (event ? new ManifoldEventFeed(spec.id, this.kalshi.pollSeconds) : new ManifoldFeed(spec.id, this.kalshi.pollSeconds))
        : event ? new PolymarketEventFeed(spec.id, this.socket)
        : new PolymarketFeed(spec.id, spec.outcome, this.socket);
      e = { feed, visible: new Set(), subs: 0, disposeTimer: null };
      this.entries.set(key, e);
    }
    const entry = e;
    if (entry.disposeTimer !== null) { window.clearTimeout(entry.disposeTimer); entry.disposeTimer = null; }
    entry.subs++;
    entry.feed.addListener(listener);
    const token = {};
    let done = false;
    return {
      setVisible: (v) => {
        if (done) return;
        if (v) entry.visible.add(token); else entry.visible.delete(token);
        this.reconcile(entry);
      },
      unsubscribe: () => {
        if (done) return;
        done = true;
        entry.visible.delete(token);
        entry.feed.removeListener(listener);
        entry.subs--;
        this.reconcile(entry);
        if (entry.subs === 0) {
          entry.disposeTimer = window.setTimeout(() => {
            entry.feed.dispose();
            this.entries.delete(key);
          }, IDLE_DISPOSE_MS);
        }
      },
    };
  }

  /**
   * What a block's spec names (see detectKind), looked up once per session and shared by every block
   * with that spec. A failed lookup (rate limit, network) isn't kept, so the next try asks again.
   */
  resolve(spec: MarketSpec): Promise<MarketSpec> {
    const key = specKey(spec);
    let p = this.kinds.get(key);
    if (!p) {
      p = detectKind(spec, this.kalshi.baseUrl());
      this.kinds.set(key, p);
      p.catch(() => { if (this.kinds.get(key) === p) this.kinds.delete(key); });
    }
    return p;
  }

  setDocumentVisible(v: boolean) {
    this.docVisible = v;
    for (const e of this.entries.values()) this.reconcile(e);
  }

  private reconcile(e: Entry) {
    const shouldRun = this.docVisible && e.visible.size > 0;
    if (shouldRun && !e.feed.running) e.feed.start();
    else if (!shouldRun && e.feed.running) e.feed.stop();
  }

  stats() {
    let running = 0;
    for (const e of this.entries.values()) if (e.feed.running) running++;
    return { feeds: this.entries.size, running, socket: this.socket.state, wsMessages: this.socket.messages };
  }

  dispose() {
    for (const e of this.entries.values()) {
      if (e.disposeTimer !== null) window.clearTimeout(e.disposeTimer);
      e.feed.dispose();
    }
    this.entries.clear();
    this.socket.dispose();
  }
}
