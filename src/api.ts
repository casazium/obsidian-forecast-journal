/**
 * The parts of the public market APIs this plugin reads. Every field is optional: responses are
 * untrusted JSON, so callers check what they use.
 */

/** Kalshi `GET /markets/{ticker}` (prices are dollar strings, e.g. "0.41"). */
export interface KalshiMarket {
  ticker?: string;
  event_ticker?: string;
  title?: string;
  yes_sub_title?: string;
  yes_bid_dollars?: string | number;
  yes_ask_dollars?: string | number;
  last_price_dollars?: string | number;
  status?: string;
  result?: string;
  expected_expiration_time?: string;
  close_time?: string;
  /** Range/threshold markets ("1.1% to 1.5%"): less | between | greater | …, with their bounds. */
  strike_type?: string;
  floor_strike?: number;
  cap_strike?: number;
  /** Once settled: the number the market settled on ("3.7", "-6000", "4.00"), for range markets. */
  expiration_value?: string | number;
}
export interface KalshiMarketResponse {
  market?: KalshiMarket;
}
/** Kalshi `GET /events/{event_ticker}?with_nested_markets=false`. */
export interface KalshiEventResponse {
  event?: { event_ticker?: string; title?: string; sub_title?: string; mutually_exclusive?: boolean };
  markets?: KalshiMarket[];
}

/** Polymarket Gamma market. List-valued fields arrive as JSON-encoded strings. */
export interface GammaMarket {
  slug?: string;
  question?: string;
  outcomes?: string | string[];
  outcomePrices?: string | string[];
  clobTokenIds?: string | string[];
  closed?: boolean;
  endDate?: string;
  endDateIso?: string;
  bestBid?: string | number;
  bestAsk?: string | number;
  lastTradePrice?: string | number;
  events?: { slug?: string }[];
  /** In an event: the answer this market is for ("Spain"). */
  groupItemTitle?: string;
  archived?: boolean;
  /**
   * False for placeholder answers Polymarket lists before they're needed ("Person P", "Other"): no price,
   * no trading. Settled markets can also be inactive, but they're closed.
   */
  active?: boolean;
  /** The answer's position in its event, as Polymarket lists it. */
  groupItemThreshold?: string | number;
  createdAt?: string;
  startDate?: string;
  /** When it closed: "2026-10-01 19:58:33+00" (see dates.ts `apiTime`). */
  closedTime?: string;
}
export interface GammaEvent {
  slug?: string;
  title?: string;
  /** Only one market in the event can resolve YES. */
  negRisk?: boolean;
  endDate?: string;
  closed?: boolean;
  markets?: GammaMarket[];
}

/** Polymarket CLOB `GET /midpoint`. */
export interface ClobMidpoint {
  mid?: string;
}

/** Polymarket market-channel WebSocket events (only the fields used). */
export interface WsBookLevel { price: string; size: string }
export interface WsPriceChange { asset_id?: string; best_bid?: string; best_ask?: string }
export interface WsEvent {
  event_type?: string;
  asset_id?: string;
  bids?: WsBookLevel[];
  asks?: WsBookLevel[];
  price?: string;
  best_bid?: string;
  best_ask?: string;
  price_changes?: WsPriceChange[];
}

/** A list field that may be an array or a JSON-encoded array string. */
export function parseList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x));
  if (typeof v !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(v);
    return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}

export const toNum = (v: unknown): number | undefined => {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

/** Manifold's public API (no key). */
export const MANIFOLD = "https://api.manifold.markets/v0";

/** Manifold `GET /v0/slug/{slug}` (only the fields used). */
export interface ManifoldMarket {
  id?: string;
  slug?: string;
  question?: string;
  url?: string;
  /** BINARY for yes/no, MULTIPLE_CHOICE for one answer of several; others (PSEUDO_NUMERIC, …) aren't supported. */
  outcomeType?: string;
  /** Multiple choice: only one answer can win (otherwise each answer is its own yes/no question). */
  shouldAnswersSumToOne?: boolean;
  /** Multiple choice: the answers. */
  answers?: ManifoldAnswer[];
  /** Current probability of YES (binary markets). */
  probability?: number;
  isResolved?: boolean;
  /**
   * YES, NO, MKT (resolved to a probability) or CANCEL; for multiple choice, the winning answer's id,
   * CHOOSE_MULTIPLE (split between answers), MKT or CANCEL.
   */
  resolution?: string | null;
  /** ms epoch. */
  closeTime?: number;
}

/** One answer of a Manifold multiple-choice question (only the fields used). */
export interface ManifoldAnswer {
  id?: string;
  text?: string;
  /** Its probability now (0..1). */
  probability?: number;
  /** The catch-all answer Manifold adds for "none of the above". */
  isOther?: boolean;
  /** Its place in the question's own order. */
  index?: number;
  /** Set when this answer was resolved on its own: YES, NO, MKT or CANCEL. */
  resolution?: string | null;
}
