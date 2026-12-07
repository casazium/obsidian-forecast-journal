import type { EventQuote } from "./event-quote";

export type Provider = "kalshi" | "polymarket" | "manifold";

/** Display names, also the order providers are listed in. */
export const PROVIDER_NAME: Record<Provider, string> = { kalshi: "Kalshi", polymarket: "Polymarket", manifold: "Manifold" };

/** Matches `provider:id` (case-insensitive provider); group 1 is the provider, group 2 the id. */
export const PREFIXED_SPEC = /^(kalshi|polymarket|manifold)\s*:\s*(\S+)$/i;

/** A spec from a provider name and id as written: Kalshi tickers are upper case, slugs are kept as given. */
export function makeSpec(provider: string, id: string): MarketSpec {
  const p = provider.toLowerCase() as Provider;
  return { provider: p, id: p === "kalshi" ? id.toUpperCase() : id };
}

export interface MarketSpec {
  provider: Provider;
  /** Kalshi market ticker, or Polymarket / Manifold market slug. */
  id: string;
  /** Polymarket only: which outcome to track (defaults to the first, usually "Yes"). */
  outcome?: string;
  /**
   * "event": `id` is a Kalshi event ticker or Polymarket event slug, shown as a card of its answers. Set
   * by `detectKind` (a block doesn't say which it is); absent means a single market.
   */
  kind?: "event";
}

export type FeedStatus = "connecting" | "live" | "stale" | "error" | "paused";

export interface Quote {
  title?: string;
  outcome?: string;
  url?: string;
  bid?: number; // 0..1
  ask?: number; // 0..1
  last?: number; // 0..1
  /** When the price data last changed or was confirmed (ms epoch). */
  updatedAt?: number;
  status: FeedStatus;
  transport: "stream" | "poll";
  error?: string;
  /** In-session price history for the sparkline: [ms, prob]. */
  history: [number, number][];
  /** Count of updates received this session (diagnostics). */
  updates: number;
  /** For an event card: its answers. The quote's own bid/ask/last are then unused. */
  event?: EventQuote;
}

export type Listener = (q: Quote) => void;

export function specKey(s: MarketSpec): string {
  return `${s.provider}:${s.id}${s.outcome ? "#" + s.outcome.toLowerCase() : ""}${s.kind === "event" ? "@event" : ""}`;
}

/**
 * The price we show and record for a YES: the mid when the spread is 10 points or less, else the last
 * trade, else the mid of a wide spread, else nothing. A last trade of 0 counts as no trade (Kalshi
 * reports "0.0000" for markets that never traded), and a one-sided book isn't a price.
 */
export function priceOf(bid?: number, ask?: number, last?: number): number | undefined {
  const both = bid !== undefined && ask !== undefined && ask > 0;
  if (both && ask - bid <= 0.1) return (bid + ask) / 2;
  if (last !== undefined && last > 0) return last;
  return both ? (bid + ask) / 2 : undefined;
}

/** A single market's headline probability (see priceOf). Event quotes have none. */
export function headline(q: Quote): number | undefined {
  return q.event ? undefined : priceOf(q.bid, q.ask, q.last);
}

/**
 * Accepts `kalshi:TICKER`, `polymarket:slug`, `manifold:slug`, a bare Kalshi ticker, or a kalshi.com,
 * polymarket.com or manifold.markets URL. Returns a spec, or an error message.
 */
export function parseMarketInput(input: string): MarketSpec | string {
  const s = input.trim();
  if (!s) return "Enter a market";
  const pref = PREFIXED_SPEC.exec(s);
  if (pref) return makeSpec(pref[1], pref[2]);
  if (/manifold\.markets/i.test(s)) {
    // https://manifold.markets/<user>/<slug>, optionally under /embed/, with any query or #fragment.
    const parts = s.replace(/[?#].*$/, "").replace(/^.*?manifold\.markets\/?/i, "").split("/").filter(Boolean);
    if (parts[0]?.toLowerCase() === "embed") parts.shift();
    if (parts.length === 2) return { provider: "manifold", id: parts[1] };
    return "For Manifold, paste a question's link (manifold.markets/<user>/<question>) or manifold:<slug>";
  }
  const pm = /polymarket\.com\/(?:[a-z-]+\/)?(event|market)\/([^/?#]+)(?:\/([^/?#]+))?/i.exec(s);
  if (pm) return { provider: "polymarket", id: pm[3] ?? pm[2] }; // event URL with one market also works (see gammaMarket)
  if (/kalshi\.com/i.test(s)) {
    // kalshi.com/markets/<series>/<title>/<event or market ticker>, or kalshi.com/events/<ticker>. The
    // ticker is last; an event with one market is looked up as that market (see kalshiLookup).
    const parts = s.replace(/[?#].*$/, "").replace(/^.*?kalshi\.com\/?/i, "").split("/").filter(Boolean);
    const last = parts[parts.length - 1];
    // A series page (markets/<series>/<title>) has no ticker of its own: it lists events. Event and
    // market tickers start with their series ticker, which tells the two apart.
    const ticker = /^[A-Z0-9][A-Z0-9._-]*$/i.test(last ?? "");
    const kind = (parts[0] ?? "").toLowerCase();
    const ok = kind === "events" ? parts.length >= 2
      : kind === "markets" && parts.length >= 3 && last.toLowerCase().startsWith(parts[1].toLowerCase());
    if (ticker && ok) {
      return { provider: "kalshi", id: last.toUpperCase() };
    }
    return "For Kalshi, paste an event's page link (kalshi.com/markets/<series>/<title>/<event>) or kalshi:<TICKER> (e.g. kalshi:KXWC-30-ESP)";
  }
  if (/^KX[A-Z0-9.-]+$/i.test(s)) return { provider: "kalshi", id: s.toUpperCase() };
  return "Use kalshi:<TICKER>, polymarket:<slug>, manifold:<slug>, or a kalshi.com, polymarket.com or manifold.markets link";
}

export function parseSpec(source: string): MarketSpec | string {
  const lines = source.split("\n").map((l) => l.trim()).filter(Boolean);
  const usage = "`kalshi:<TICKER>`, `polymarket:<slug>` or `manifold:<slug>` (a market or an event), or its page link";
  if (!lines.length) return `Empty market block. Use e.g. ${usage}.`;
  const parsed = parseMarketInput(lines[0]);
  if (typeof parsed === "string") {
    // A site's link that doesn't work says how to fix it; anything else gets the usage.
    return /kalshi\.com|polymarket\.com|manifold\.markets/i.test(lines[0]) ? parsed : `First line must be ${usage}, got: ${lines[0]}`;
  }
  const spec = parsed;
  for (const l of lines.slice(1)) {
    const kv = /^(\w+)\s*:\s*(.+)$/.exec(l);
    if (kv && kv[1].toLowerCase() === "outcome" && spec.provider === "polymarket") spec.outcome = kv[2].trim();
  }
  return spec;
}
