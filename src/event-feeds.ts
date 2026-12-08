import { requestUrl } from "obsidian";
import { GammaEvent, KalshiEventResponse, MANIFOLD, ManifoldMarket } from "./api";
import { applyStream, gammaEventQuote, kalshiEventQuote, manifoldEventQuote, mergeEvent, rerank, settledSummary, streamTokens } from "./event-quote";
import { Feed } from "./feed";
import { KalshiOptions } from "./kalshi";
import { PolymarketSocket, TokenSink } from "./polymarket";
import { FatalFeedError, PollFeed } from "./poll-feed";
import { Quote } from "./types";

const GAMMA = "https://gamma-api.polymarket.com";
/** Polymarket's copy of an event is cached for 5 minutes, so reading it more often gains nothing. */
export const REREAD_MS = 5 * 60_000;

/** A Kalshi event: one request returns every answer's price, polled like a single market. */
export class KalshiEventFeed extends PollFeed {
  constructor(private ticker: string, private opts: KalshiOptions) {
    super(opts.pollSeconds);
  }

  protected async poll(): Promise<Partial<Quote>> {
    const url = `${this.opts.baseUrl().replace(/\/$/, "")}/events/${encodeURIComponent(this.ticker)}?with_nested_markets=false`;
    const res = await requestUrl({ url, throw: false });
    if (res.status === 404) throw new FatalFeedError(`Kalshi event ${this.ticker} not found`);
    if (res.status === 429) throw new Error("Kalshi rate limit (429), backing off");
    if (res.status >= 400) throw new Error(`Kalshi HTTP ${res.status}`);
    const r = kalshiEventQuote(res.json as KalshiEventResponse | null);
    if (!r) throw new Error("Unexpected Kalshi response");
    const event = mergeEvent(this.quote.event, r.event, Date.now());
    return { title: r.title, event, status: settledSummary(event) ? "stale" : "live", error: undefined };
  }
}

/** A Manifold multiple choice question: one read returns every answer's probability, polled like a single question. */
export class ManifoldEventFeed extends PollFeed {
  constructor(private slug: string, pollSeconds: () => number) {
    super(pollSeconds);
  }

  protected async poll(): Promise<Partial<Quote>> {
    const res = await requestUrl({ url: `${MANIFOLD}/slug/${encodeURIComponent(this.slug)}`, throw: false });
    if (res.status === 404) throw new FatalFeedError(`Manifold question ${this.slug} not found`);
    if (res.status === 429) throw new Error("Manifold rate limit (429), backing off");
    if (res.status >= 400) throw new Error(`Manifold HTTP ${res.status}`);
    const m = res.json as ManifoldMarket | null;
    if (m?.slug && m.outcomeType !== "MULTIPLE_CHOICE") throw new FatalFeedError("This Manifold question is no longer multiple choice");
    const r = manifoldEventQuote(m, Date.now());
    if (!r) throw new Error("Unexpected Manifold response");
    const event = mergeEvent(this.quote.event, r.event, Date.now());
    return { title: r.title, url: r.url, event, status: settledSummary(event) ? "stale" : "live", error: undefined };
  }
}

/**
 * A Polymarket event: the answers come from Gamma (re-read every 5 minutes, to re-rank them and notice
 * answers that settle), and the top ones' YES prices stream over the shared socket.
 */
export class PolymarketEventFeed extends Feed implements TokenSink {
  private tokens = new Set<string>();
  private timer: number | null = null;
  /** Bumped on every start and stop, so a read that finishes after a stop is ignored. */
  private gen = 0;
  private fatal = false;

  constructor(private slug: string, private socket: PolymarketSocket) {
    super("stream");
  }

  start() {
    if (this.running || this.fatal) return;
    this.running = true;
    if (this.quote.status === "paused") this.update({ status: this.quote.updatedAt ? "stale" : "connecting" }, false);
    void this.reread(++this.gen);
  }

  stop() {
    this.running = false;
    this.gen++;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    for (const t of this.tokens) this.socket.unregister(t, this);
    this.tokens.clear();
    if (this.quote.status !== "error") this.update({ status: "paused" }, false);
  }

  private async reread(gen: number) {
    this.timer = null;
    try {
      const res = await requestUrl({ url: `${GAMMA}/events/slug/${encodeURIComponent(this.slug)}`, throw: false });
      if (gen !== this.gen) return;
      if (res.status === 404) throw new FatalFeedError(`Polymarket event "${this.slug}" not found`);
      if (res.status >= 400) throw new Error(`Polymarket HTTP ${res.status}`);
      const r = gammaEventQuote(res.json as GammaEvent | null);
      if (!r) throw new Error("Unexpected Polymarket response");
      const now = Date.now();
      const event = mergeEvent(this.quote.event, r.event, now);
      const done = settledSummary(event);
      this.update({
        title: r.title, url: r.url, event, updatedAt: this.quote.updatedAt ?? now, error: undefined,
        status: done ? "stale" : this.quote.status === "live" ? "live" : "connecting",
      });
      this.resubscribe();
      if (!done && !this.tokens.size) this.update({ status: "stale" }, false); // nothing to stream
    } catch (e) {
      if (gen !== this.gen) return;
      if (e instanceof FatalFeedError) {
        this.fatal = true;
        this.running = false;
      }
      this.update({ status: this.quote.event ? "stale" : "error", error: (e as Error).message }, false);
    }
    if (this.running && gen === this.gen) this.timer = window.setTimeout(() => void this.reread(gen), REREAD_MS);
  }

  /** Streams the answers near the top; the rest are marked as not live (shown from the 5-minute read). */
  private resubscribe() {
    const e = this.quote.event!;
    const want = new Set(streamTokens(e, this.tokens));
    for (const t of this.tokens) if (!want.has(t)) this.socket.unregister(t, this);
    for (const t of want) if (!this.tokens.has(t)) this.socket.register(t, this);
    this.tokens = want;
    if (e.answers.some((a) => a.live && !(a.token && want.has(a.token)))) {
      this.update({ event: { ...e, answers: e.answers.map((a) => (a.live && !(a.token && want.has(a.token)) ? { ...a, live: false } : a)) } }, false);
    }
  }

  streamUpdate(p: { bid?: number; ask?: number; last?: number }, token: string) {
    const e = this.quote.event;
    const next = e && applyStream(e, token, p);
    if (!next) return;
    const now = Date.now();
    const ranked = rerank(next, now);
    this.update({ event: ranked, updatedAt: now, status: "live", error: undefined });
    if (ranked !== next) this.resubscribe();
  }

  socketDown(msg: string) {
    this.update({ status: "stale", error: msg }, false);
  }
}
