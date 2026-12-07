import { requestUrl } from "obsidian";
import { GammaMarket, WsEvent, parseList, toNum } from "./api";
import { Feed } from "./feed";

const GAMMA = "https://gamma-api.polymarket.com";
const WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/market";
const PING_MS = 10_000;

const num = toNum;
const parseArr = parseList;

/** Anything that receives a token's stream: a market card's feed, or an event card's feed (many tokens). */
export interface TokenSink {
  streamUpdate(p: { bid?: number; ask?: number; last?: number }, token: string): void;
  socketDown(msg: string): void;
}

/**
 * One WebSocket shared by every Polymarket embed. The public "market" channel needs no auth.
 * When the set of tokens changes we reconnect with the new subscription (simple and safe for a spike).
 * A token can have several sinks (a market card and an event card showing the same answer); it stays
 * subscribed until the last one leaves.
 */
export class PolymarketSocket {
  private ws: WebSocket | null = null;
  private feeds = new Map<string, Set<TokenSink>>(); // token id -> sinks
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private resubTimer: number | null = null;
  private failures = 0;
  state: "idle" | "connecting" | "open" | "closed" = "idle";
  messages = 0;
  onState?: () => void;

  register(token: string, sink: TokenSink) {
    const sinks = this.feeds.get(token);
    if (sinks) { sinks.add(sink); return; } // already subscribed: no reconnect
    this.feeds.set(token, new Set([sink]));
    this.queueResubscribe();
  }
  unregister(token: string, sink: TokenSink) {
    const sinks = this.feeds.get(token);
    if (!sinks?.delete(sink) || sinks.size) return;
    this.feeds.delete(token);
    this.queueResubscribe();
  }
  /** Tokens subscribed (diagnostics). */
  get tokens() {
    return this.feeds.size;
  }

  private queueResubscribe() {
    if (this.resubTimer !== null) window.clearTimeout(this.resubTimer);
    this.resubTimer = window.setTimeout(() => {
      this.resubTimer = null;
      this.close();
      if (this.feeds.size) this.connect();
    }, 300);
  }

  private setState(s: PolymarketSocket["state"]) {
    this.state = s;
    this.onState?.();
  }

  private connect() {
    const tokens = [...this.feeds.keys()];
    this.setState("connecting");
    const ws = new WebSocket(WS_URL);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.failures = 0;
      this.setState("open");
      ws.send(JSON.stringify({ assets_ids: tokens, type: "market" }));
      this.pingTimer = window.setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("PING"), PING_MS);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.messages++;
      const text = String(ev.data);
      if (text === "PONG") return;
      let payload: unknown;
      try { payload = JSON.parse(text); } catch { return; }
      const events = (Array.isArray(payload) ? payload : [payload]) as (WsEvent | null)[];
      for (const e of events) if (e && typeof e === "object") this.dispatch(e);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return; // superseded by a resubscribe
      this.cleanupTimers();
      this.ws = null;
      this.setState("closed");
      const sinks = new Set<TokenSink>();
      for (const set of this.feeds.values()) for (const f of set) sinks.add(f);
      for (const f of sinks) f.socketDown("Stream disconnected, reconnecting…");
      if (this.feeds.size) {
        this.failures++;
        const delay = Math.min(1000 * 2 ** this.failures, 60_000);
        this.reconnectTimer = window.setTimeout(() => { this.reconnectTimer = null; this.connect(); }, delay);
      }
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  private send(token: string | undefined, p: { bid?: number; ask?: number; last?: number }) {
    const sinks = this.feeds.get(token ?? "");
    if (sinks) for (const f of sinks) f.streamUpdate(p, token!);
  }

  private dispatch(e: WsEvent) {
    switch (e.event_type) {
      case "book": {
        if (!this.feeds.has(e.asset_id ?? "")) return;
        const bids = e.bids?.map((l) => Number(l.price)) ?? [];
        const asks = e.asks?.map((l) => Number(l.price)) ?? [];
        this.send(e.asset_id, {
          bid: bids.length ? Math.max(...bids) : undefined,
          ask: asks.length ? Math.min(...asks) : undefined,
        });
        return;
      }
      case "price_change": {
        for (const c of e.price_changes ?? []) this.send(c.asset_id, { bid: num(c.best_bid), ask: num(c.best_ask) });
        return;
      }
      case "last_trade_price": {
        this.send(e.asset_id, { last: num(e.price) });
        return;
      }
      case "best_bid_ask": {
        this.send(e.asset_id, { bid: num(e.best_bid), ask: num(e.best_ask) });
        return;
      }
    }
  }

  private cleanupTimers() {
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private close() {
    this.cleanupTimers();
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) { try { ws.close(); } catch { /* ignore */ } }
    if (this.state !== "idle") this.setState(this.feeds.size ? "closed" : "idle");
  }

  dispose() {
    if (this.resubTimer !== null) window.clearTimeout(this.resubTimer);
    this.feeds.clear();
    this.close();
    this.setState("idle");
  }
}

interface Resolved { token: string; title: string; outcome: string; url?: string; bid?: number; ask?: number; last?: number }
const resolveCache = new Map<string, Promise<Resolved>>();

async function resolveMarket(slug: string, outcome?: string): Promise<Resolved> {
  // `/markets?slug=` hides closed markets; the path form returns open and closed ones.
  const res = await requestUrl({ url: `${GAMMA}/markets/slug/${encodeURIComponent(slug)}`, throw: false });
  if (res.status === 404) throw new Error(`Polymarket market or event "${slug}" not found`);
  if (res.status >= 400) throw new Error(`Polymarket lookup HTTP ${res.status}`);
  const m = res.json as GammaMarket | null;
  if (!m?.slug) throw new Error(`Polymarket market or event "${slug}" not found`);
  const outcomes = parseArr(m.outcomes);
  const tokens = parseArr(m.clobTokenIds);
  let idx = 0;
  if (outcome) {
    idx = outcomes.findIndex((o) => o.toLowerCase() === outcome.toLowerCase());
    if (idx < 0) throw new Error(`Outcome "${outcome}" not in [${outcomes.join(", ")}]`);
  }
  if (!tokens[idx]) throw new Error("Market has no order book token");
  // Gamma's bestBid/bestAsk/lastTradePrice are for outcome 0; mirror them for outcome 1.
  const b = num(m.bestBid), a = num(m.bestAsk), l = num(m.lastTradePrice);
  const flip = (v?: number) => (v === undefined ? undefined : 1 - v);
  const eventSlug = m.events?.[0]?.slug;
  return {
    token: tokens[idx],
    title: m.question ?? slug,
    outcome: outcomes[idx] ?? "Yes",
    url: eventSlug ? `https://polymarket.com/event/${eventSlug}` : undefined,
    bid: idx === 0 ? b : flip(a),
    ask: idx === 0 ? a : flip(b),
    last: idx === 0 ? l : flip(l),
  };
}

export class PolymarketFeed extends Feed implements TokenSink {
  private token: string | null = null;

  constructor(private slug: string, private outcome: string | undefined, private socket: PolymarketSocket) {
    super("stream");
  }

  start() {
    if (this.running) return;
    this.running = true;
    void this.begin();
  }

  private async begin() {
    try {
      const key = `${this.slug}#${this.outcome ?? ""}`;
      let p = resolveCache.get(key);
      if (!p) { p = resolveMarket(this.slug, this.outcome); resolveCache.set(key, p); }
      const r = await p.catch((e) => { resolveCache.delete(key); throw e; });
      if (!this.running) return;
      this.token = r.token;
      if (!this.quote.updatedAt) {
        this.update({ title: r.title, outcome: r.outcome, url: r.url, bid: r.bid, ask: r.ask, last: r.last, updatedAt: Date.now(), status: "connecting" });
      } else {
        this.update({ status: "connecting" }, false);
      }
      this.socket.register(r.token, this);
    } catch (e) {
      this.running = false;
      this.update({ status: "error", error: (e as Error).message }, false);
    }
  }

  streamUpdate(p: { bid?: number; ask?: number; last?: number }) {
    const patch: Record<string, unknown> = { updatedAt: Date.now(), status: "live", error: undefined };
    for (const [k, v] of Object.entries(p)) if (v !== undefined) patch[k] = v;
    this.update(patch);
  }

  socketDown(msg: string) {
    this.update({ status: "stale", error: msg }, false);
  }

  stop() {
    this.running = false;
    if (this.token) this.socket.unregister(this.token, this);
    if (this.quote.status !== "error") this.update({ status: "paused" }, false);
  }
}
