import { requestUrl } from "obsidian";
import { KalshiMarketResponse, toNum } from "./api";
import { FatalFeedError, PollFeed } from "./poll-feed";
import { Quote } from "./types";

export interface KalshiOptions {
  baseUrl: () => string;
  pollSeconds: () => number;
}

/**
 * Kalshi: public REST market endpoint, polled. No API key.
 * (Kalshi's WebSocket ticker channel needs a signed API key, so we don't use it.)
 */
export class KalshiFeed extends PollFeed {
  constructor(private ticker: string, private opts: KalshiOptions) {
    super(opts.pollSeconds);
  }

  protected async poll(): Promise<Partial<Quote>> {
    const url = `${this.opts.baseUrl().replace(/\/$/, "")}/markets/${encodeURIComponent(this.ticker)}`;
    const res = await requestUrl({ url, throw: false });
    if (res.status === 404) throw new FatalFeedError(`Kalshi market or event ${this.ticker} not found`);
    if (res.status === 429) throw new Error("Kalshi rate limit (429), backing off");
    if (res.status >= 400) throw new Error(`Kalshi HTTP ${res.status}`);
    const m = (res.json as KalshiMarketResponse | null)?.market;
    if (!m) throw new Error("Unexpected Kalshi response");
    const base = m.title ?? this.ticker;
    const title = m.yes_sub_title && !base.includes(m.yes_sub_title) ? `${base} — ${m.yes_sub_title}` : base;
    const closed = !!m.status && m.status !== "active";
    return {
      title,
      outcome: "Yes",
      bid: toNum(m.yes_bid_dollars),
      ask: toNum(m.yes_ask_dollars),
      last: toNum(m.last_price_dollars),
      status: closed ? "stale" : "live",
      error: closed ? `Market is ${m.status}${m.result ? ` (result: ${m.result})` : ""}` : undefined,
    };
  }
}
