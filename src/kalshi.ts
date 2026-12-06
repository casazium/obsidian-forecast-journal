import { requestUrl } from "obsidian";
import { KalshiMarketResponse } from "./api";
import { Feed } from "./feed";

export interface KalshiOptions {
  baseUrl: () => string;
  pollSeconds: () => number;
}

const num = (v: unknown): number | undefined => {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

/**
 * Kalshi: public REST market endpoint, polled. No API key.
 * (Kalshi's WebSocket ticker channel needs a signed API key, so we don't use it.)
 */
export class KalshiFeed extends Feed {
  private timer: number | null = null;
  private failures = 0;
  private inFlight = false;
  /** Set on 404: the ticker is wrong, so polling again is pointless. */
  private fatal = false;

  constructor(private ticker: string, private opts: KalshiOptions) {
    super("poll");
  }

  start() {
    if (this.running || this.fatal) return;
    this.running = true;
    if (this.quote.status === "paused") this.update({ status: this.quote.updatedAt ? "stale" : "connecting" }, false);
    void this.tick();
  }

  stop() {
    this.running = false;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    if (this.quote.status !== "error") this.update({ status: "paused" }, false);
  }

  private schedule() {
    if (!this.running || this.fatal) return;
    const base = Math.max(10, this.opts.pollSeconds()) * 1000;
    const delay = this.failures ? Math.min(base * 2 ** this.failures, 5 * 60_000) : base;
    this.timer = window.setTimeout(() => void this.tick(), delay);
  }

  private async tick() {
    if (!this.running || this.inFlight || this.fatal) return;
    this.inFlight = true;
    try {
      const url = `${this.opts.baseUrl().replace(/\/$/, "")}/markets/${encodeURIComponent(this.ticker)}`;
      const res = await requestUrl({ url, throw: false });
      if (res.status === 404) { this.fatal = true; throw new Error(`Kalshi market ${this.ticker} not found`); }
      if (res.status === 429) throw new Error("Kalshi rate limit (429), backing off");
      if (res.status >= 400) throw new Error(`Kalshi HTTP ${res.status}`);
      const m = (res.json as KalshiMarketResponse | null)?.market;
      if (!m) throw new Error("Unexpected Kalshi response");
      this.failures = 0;
      const base = m.title ?? this.ticker;
      const title = m.yes_sub_title && !base.includes(m.yes_sub_title) ? `${base} — ${m.yes_sub_title}` : base;
      this.update({
        title,
        outcome: "Yes",
        bid: num(m.yes_bid_dollars),
        ask: num(m.yes_ask_dollars),
        last: num(m.last_price_dollars),
        updatedAt: Date.now(),
        status: m.status && m.status !== "active" ? "stale" : "live",
        error: m.status && m.status !== "active" ? `Market is ${m.status}${m.result ? ` (result: ${m.result})` : ""}` : undefined,
      });
    } catch (e) {
      this.failures++;
      if (this.fatal) this.running = false; // nothing to poll; don't count as a running feed
      this.update({ status: this.quote.updatedAt ? "stale" : "error", error: (e as Error).message }, false);
    } finally {
      this.inFlight = false;
      this.schedule();
    }
  }
}
