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
}

export type Listener = (q: Quote) => void;

export function specKey(s: MarketSpec): string {
  return `${s.provider}:${s.id}${s.outcome ? "#" + s.outcome.toLowerCase() : ""}`;
}

/** Headline probability: mid if the spread is tight, else last trade, else whatever we have. */
export function headline(q: Quote): number | undefined {
  if (q.bid !== undefined && q.ask !== undefined && q.ask - q.bid <= 0.1) return (q.bid + q.ask) / 2;
  return q.last ?? q.bid ?? q.ask;
}

export function parseSpec(source: string): MarketSpec | string {
  const lines = source.split("\n").map((l) => l.trim()).filter(Boolean);
  const usage = "`kalshi:<TICKER>`, `polymarket:<slug>` or `manifold:<slug>`";
  if (!lines.length) return `Empty market block. Use e.g. ${usage}.`;
  const m = PREFIXED_SPEC.exec(lines[0]);
  if (!m) return `First line must be ${usage}, got: ${lines[0]}`;
  const spec = makeSpec(m[1], m[2]);
  for (const l of lines.slice(1)) {
    const kv = /^(\w+)\s*:\s*(.+)$/.exec(l);
    if (kv && kv[1].toLowerCase() === "outcome" && spec.provider === "polymarket") spec.outcome = kv[2].trim();
  }
  return spec;
}
