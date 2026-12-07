import { requestUrl } from "obsidian";
import { ClobMidpoint, GammaEvent, GammaMarket, KalshiEventResponse, KalshiMarket, KalshiMarketResponse, MANIFOLD, ManifoldMarket, parseList, toNum } from "../api";
import { MarketSpec, PREFIXED_SPEC, PROVIDER_NAME, makeSpec } from "../types";
import { fmtPct } from "./schema";
import { AnswerState, EventAnswer, EventResolution, MarketEvent, eventResolution, marketProbs } from "./events";

/**
 * One-shot market reads for the journal: lookup/snapshot at forecast time, and resolution checks.
 * (Live display reuses the streaming hub; these are plain REST calls, no keys.)
 */

const GAMMA = "https://gamma-api.polymarket.com";
const CLOB = "https://clob.polymarket.com";

export interface MarketInfo {
  spec: MarketSpec;
  title: string;
  /** Probability for the tracked outcome right now (0..1), if the market has a price. */
  p?: number;
  /** Expected resolution / close date, YYYY-MM-DD. */
  endDate?: string;
  /** Polymarket: all outcome names, so the user can pick one. */
  outcomes?: string[];
  url?: string;
}

/**
 * The line New forecast shows after a lookup: "Polymarket: Title (No) · market now 41% · ends 2027-01-01".
 * In blind mode the price is left out (and says so), so it can't anchor the number you're about to give.
 */
export function describeMarket(i: MarketInfo, blind = false): string {
  const prov = PROVIDER_NAME[i.spec.provider];
  const side = i.spec.outcome ? ` (${i.spec.outcome})` : "";
  const price = blind ? " · price hidden until you save (blind mode)" : i.p !== undefined ? ` · market now ${fmtPct(i.p, 1)}` : " · no price yet";
  return `${prov}: ${i.title}${side}${price}${i.endDate ? ` · ends ${i.endDate}` : ""}`;
}

/** The message after saving: in blind mode, the reveal of where the market was. */
export function savedMessage(p: number, marketP: number | undefined, blind = false): string {
  if (marketP === undefined) return `Forecast saved: ${fmtPct(p)}`;
  if (!blind) return `Forecast saved: ${fmtPct(p)} (market ${fmtPct(marketP)})`;
  const gap = Math.round((p - marketP) * 100);
  return `Forecast saved: ${fmtPct(p)}. The market was at ${fmtPct(marketP)}${gap ? `: you're ${Math.abs(gap)} point${Math.abs(gap) === 1 ? "" : "s"} ${gap > 0 ? "above" : "below"} it` : ", exactly where you are"}.`;
}

export type Resolution = { result: "yes" | "no" } | { result: "void" } | null;

const num = toNum;
const arr = parseList;
const day = (iso?: string) => (iso ? iso.slice(0, 10) : undefined);

async function getJson<T>(url: string): Promise<T> {
  const res = await requestUrl({ url, throw: false });
  if (res.status === 404) throw new Error("Market not found");
  if (res.status === 429) throw new Error("Rate limited, try again shortly");
  if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
  return res.json as T;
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

export function specToString(s: MarketSpec): string {
  return `${s.provider}:${s.id}`;
}

// ---------- Kalshi ----------

async function kalshiMarket(base: string, ticker: string): Promise<KalshiMarket> {
  const j = await getJson<KalshiMarketResponse | null>(`${base.replace(/\/$/, "")}/markets/${encodeURIComponent(ticker)}`);
  if (!j?.market) throw new Error("Unexpected Kalshi response");
  return j.market;
}

/**
 * For lookup: a market ticker, or an event ticker (what a kalshi.com page link ends in). An event with
 * one market is that market; one with several is refused with some of its tickers to choose from.
 */
async function kalshiLookup(base: string, ticker: string): Promise<KalshiMarket> {
  try {
    return await kalshiMarket(base, ticker);
  } catch (e) {
    if ((e as Error).message !== "Market not found") throw e;
  }
  let ev: KalshiEventResponse | null;
  try {
    ev = await getJson<KalshiEventResponse | null>(`${base.replace(/\/$/, "")}/events/${encodeURIComponent(ticker)}?with_nested_markets=false`);
  } catch (e) {
    if ((e as Error).message === "Market not found") throw new Error(`Kalshi market or event "${ticker}" not found`);
    throw e;
  }
  const ms = (Array.isArray(ev?.markets) ? ev.markets : []).filter((m) => typeof m?.ticker === "string" && m.ticker);
  if (ms.length === 1) return ms[0];
  if (!ms.length) throw new Error(`Kalshi event "${ticker}" has no markets`);
  const open = ms.filter((m) => !m.status || ["active", "open", "initialized"].includes(m.status));
  const sample = (open.length ? open : ms).slice(0, 4).map((m) => `kalshi:${m.ticker}${m.yes_sub_title ? ` (${m.yes_sub_title})` : ""}`).join(", ");
  throw new Error(`That's a Kalshi event with ${ms.length} markets. Choose Multiple choice to forecast the whole event, or use one market's ticker, e.g. ${sample}`);
}

function kalshiP(m: KalshiMarket): number | undefined {
  const b = num(m.yes_bid_dollars), a = num(m.yes_ask_dollars), l = num(m.last_price_dollars);
  if (b !== undefined && a !== undefined && a > 0 && a - b <= 0.1) return (a + b) / 2;
  return l && l > 0 ? l : b !== undefined && a !== undefined && a > 0 ? (a + b) / 2 : undefined;
}

// ---------- Polymarket ----------

async function gammaMarket(slug: string): Promise<GammaMarket> {
  // Note: `/markets?slug=` silently excludes closed markets; the path form returns open and closed.
  try {
    const m = await getJson<GammaMarket | null>(`${GAMMA}/markets/slug/${encodeURIComponent(slug)}`);
    if (m?.slug) return m;
  } catch (e) {
    if ((e as Error).message !== "Market not found") throw e;
  }
  // Maybe it's an event slug: accept it if the event has exactly one market.
  const ev = await getJson<GammaEvent[] | null>(`${GAMMA}/events?slug=${encodeURIComponent(slug)}`);
  const e = Array.isArray(ev) ? ev[0] : undefined;
  const ms = e?.markets ?? [];
  if (ms.length === 1) return ms[0];
  if (ms.length > 1) {
    const sample = ms.slice(0, 4).map((x) => x.slug ?? "?").join(", ");
    throw new Error(`That's an event with ${ms.length} markets. Choose Multiple choice to forecast the whole event, or use one market's slug, e.g. ${sample}`);
  }
  throw new Error(`Polymarket market "${slug}" not found`);
}

function outcomeIndex(outcomes: string[], outcome?: string): number {
  if (!outcome) return 0;
  const i = outcomes.findIndex((o) => o.toLowerCase() === outcome.toLowerCase());
  if (i < 0) throw new Error(`Outcome "${outcome}" not in [${outcomes.join(", ")}]`);
  return i;
}

// ---------- Manifold ----------

async function manifoldMarket(slug: string): Promise<ManifoldMarket> {
  let m: ManifoldMarket | null;
  try {
    m = await getJson<ManifoldMarket | null>(`${MANIFOLD}/slug/${encodeURIComponent(slug)}`);
  } catch (e) {
    if ((e as Error).message === "Market not found") throw new Error(`Manifold question "${slug}" not found`);
    throw e;
  }
  if (!m?.slug) throw new Error("Unexpected Manifold response");
  if (m.outcomeType !== "BINARY") {
    throw new Error(`That's a ${(m.outcomeType ?? "non-binary").toLowerCase().replace(/_/g, " ")} question; only yes/no Manifold questions can be linked`);
  }
  return m;
}

/** CANCEL and MKT (resolved to a percentage rather than YES or NO) can't be scored as yes/no: void. */
function manifoldResolution(m: ManifoldMarket): Resolution {
  if (!m.isResolved) return null;
  const r = (m.resolution ?? "").toUpperCase();
  if (r === "YES" || r === "NO") return { result: r === "YES" ? "yes" : "no" };
  if (r === "CANCEL" || r === "MKT") return { result: "void" };
  return null; // resolved with something unrecognised: leave it open rather than guess
}

const manifoldP = (m: ManifoldMarket) => {
  const p = num(m.probability);
  return p !== undefined && p >= 0 && p <= 1 ? p : undefined;
};

// ---------- Events (multiple choice) ----------

const KALSHI_SETTLED: Record<string, AnswerState> = { yes: "yes", no: "no", void: "void", voided: "void" };

/** A Kalshi event from `GET /events/{ticker}`; the ticker may also be one of its markets'. */
async function kalshiEvent(base: string, ticker: string): Promise<MarketEvent> {
  const b = base.replace(/\/$/, "");
  const get = (t: string) => getJson<KalshiEventResponse | null>(`${b}/events/${encodeURIComponent(t)}?with_nested_markets=false`);
  let ev: KalshiEventResponse | null;
  try {
    ev = await get(ticker);
  } catch (e) {
    if ((e as Error).message !== "Market not found") throw e;
    // A market's ticker (or link): use the event it belongs to.
    let parent: string | undefined;
    try { parent = (await kalshiMarket(base, ticker)).event_ticker; } catch { /* not a market either */ }
    if (!parent) throw new Error(`Kalshi event "${ticker}" not found`);
    ev = await get(parent);
  }
  if (!ev?.event?.event_ticker) throw new Error("Unexpected Kalshi response");
  const markets = (Array.isArray(ev.markets) ? ev.markets : []).filter((m) => typeof m?.ticker === "string" && m.ticker);
  const answers: EventAnswer[] = markets
    .map((m) => {
      const state = KALSHI_SETTLED[(m.result ?? "").toLowerCase()] ?? "open";
      return { id: m.ticker!, name: (m.yes_sub_title ?? "").trim() || m.ticker!, state, p: state === "yes" ? 1 : state === "no" ? 0 : state === "void" ? undefined : kalshiP(m) };
    });
  const ends = markets.map((m) => day(m.expected_expiration_time ?? m.close_time)).filter((d): d is string => !!d).sort();
  return {
    spec: { provider: "kalshi", id: ev.event.event_ticker },
    title: ev.event.title ?? ev.event.event_ticker,
    exclusive: ev.event.mutually_exclusive === true,
    answers,
    endDate: ends[0],
  };
}

/** Price of a market's YES in an event: tight mid, else last trade, else the listed price. */
function gammaYesPrice(m: GammaMarket): number | undefined {
  const b = num(m.bestBid), a = num(m.bestAsk);
  if (b !== undefined && a !== undefined && a > 0 && a - b <= 0.1) return (a + b) / 2;
  const l = num(m.lastTradePrice);
  if (l !== undefined && l > 0) return l;
  return num(arr(m.outcomePrices)[0]);
}

function gammaState(m: GammaMarket): AnswerState {
  if (!m.closed) return "open";
  const prices = arr(m.outcomePrices).map(Number);
  if (prices.length === 2 && prices.every((x) => x === 0.5)) return "void";
  if (prices[0] === 1 && prices[1] === 0) return "yes";
  if (prices[0] === 0 && prices[1] === 1) return "no";
  return "open"; // closed but not settled yet (or disputed)
}

/** A Polymarket event by slug (open or closed); the slug may also be one of its markets'. */
async function polymarketEvent(slug: string): Promise<MarketEvent> {
  let e: GammaEvent | null = null;
  try {
    e = await getJson<GammaEvent | null>(`${GAMMA}/events/slug/${encodeURIComponent(slug)}`);
  } catch (err) {
    if ((err as Error).message !== "Market not found") throw err;
  }
  if (!e?.slug) {
    // A market's slug (or link): use the event it belongs to.
    let parent: string | undefined;
    try { parent = (await getJson<GammaMarket | null>(`${GAMMA}/markets/slug/${encodeURIComponent(slug)}`))?.events?.[0]?.slug; } catch { /* not a market either */ }
    if (!parent) throw new Error(`Polymarket event "${slug}" not found`);
    e = await getJson<GammaEvent | null>(`${GAMMA}/events/slug/${encodeURIComponent(parent)}`);
    if (!e?.slug) throw new Error(`Polymarket event "${parent}" not found`);
  }
  // Leave out archived markets and placeholders (inactive and not closed: nobody can trade them).
  const answers: EventAnswer[] = (e.markets ?? [])
    .filter((m) => typeof m?.slug === "string" && m.slug && !m.archived && !(m.active === false && !m.closed))
    .map((m) => {
      const state = gammaState(m);
      return { id: m.slug!, name: (m.groupItemTitle ?? "").trim() || m.question || m.slug!, state, p: state === "yes" ? 1 : state === "no" ? 0 : state === "void" ? undefined : gammaYesPrice(m) };
    });
  return {
    spec: { provider: "polymarket", id: e.slug },
    title: e.title ?? e.slug,
    exclusive: e.negRisk === true,
    answers,
    endDate: day(e.endDate),
    url: `https://polymarket.com/event/${e.slug}`,
  };
}

/** Reads a market event (for a multiple-choice forecast): its answers, their prices and states. */
export async function lookupEvent(spec: MarketSpec, kalshiBase: string): Promise<MarketEvent> {
  if (spec.provider === "manifold") throw new Error("Manifold questions can't be linked to a multiple-choice forecast; only Kalshi and Polymarket events can.");
  return spec.provider === "kalshi" ? kalshiEvent(kalshiBase, spec.id) : polymarketEvent(spec.id);
}

export interface EventCheck {
  resolution: EventResolution;
  /** While open: the market's probability for each option (see `marketProbs`). */
  ps?: number[];
}

/** For a linked multiple-choice forecast: has its event settled, and if not, where is the market now? */
export async function checkEvent(spec: MarketSpec, optionMarkets: string[], kalshiBase: string): Promise<EventCheck> {
  const e = await lookupEvent(spec, kalshiBase);
  const resolution = eventResolution(e, optionMarkets);
  return resolution ? { resolution } : { resolution: null, ps: marketProbs(e, optionMarkets) };
}

// ---------- Public API ----------

export async function lookup(spec: MarketSpec, kalshiBase: string): Promise<MarketInfo> {
  if (spec.provider === "manifold") {
    const m = await manifoldMarket(spec.id);
    return {
      spec: { provider: "manifold", id: m.slug ?? spec.id },
      title: m.question ?? spec.id,
      p: manifoldP(m),
      endDate: m.closeTime ? new Date(m.closeTime).toISOString().slice(0, 10) : undefined,
      url: m.url,
    };
  }
  if (spec.provider === "kalshi") {
    const m = await kalshiLookup(kalshiBase, spec.id);
    const base = m.title ?? spec.id;
    const title = m.yes_sub_title && !base.includes(m.yes_sub_title) ? `${base} — ${m.yes_sub_title}` : base;
    return {
      spec: { provider: "kalshi", id: m.ticker ?? spec.id },
      title,
      p: kalshiP(m),
      endDate: day(m.expected_expiration_time ?? m.close_time),
    };
  }
  const m = await gammaMarket(spec.id);
  const outcomes = arr(m.outcomes);
  const idx = outcomeIndex(outcomes, spec.outcome);
  const token = arr(m.clobTokenIds)[idx];
  // Gamma prices lag; the CLOB midpoint is current.
  let p: number | undefined;
  if (token) {
    try { p = num((await getJson<ClobMidpoint | null>(`${CLOB}/midpoint?token_id=${token}`))?.mid); } catch { /* fall back below */ }
  }
  if (p === undefined) p = num(arr(m.outcomePrices)[idx]);
  const eventSlug = m.events?.[0]?.slug;
  return {
    spec: { provider: "polymarket", id: m.slug ?? spec.id, outcome: idx > 0 ? outcomes[idx] : undefined },
    title: m.question ?? spec.id,
    p,
    endDate: day(m.endDate ?? m.endDateIso),
    outcomes,
    url: eventSlug ? `https://polymarket.com/event/${eventSlug}` : undefined,
  };
}

/** Has the market resolved? Returns the result for the tracked outcome, or null if still open. */
export async function checkResolution(spec: MarketSpec, kalshiBase: string): Promise<Resolution> {
  if (spec.provider === "manifold") return manifoldResolution(await manifoldMarket(spec.id));
  if (spec.provider === "kalshi") {
    const m = await kalshiMarket(kalshiBase, spec.id);
    const r = (m.result ?? "").toLowerCase();
    if (r === "yes" || r === "no") return { result: r };
    if (r === "void" || r === "voided") return { result: "void" };
    return null;
  }
  // Prefer `?slug=&closed=true`: uncached, matches only closed markets. Freshly closed markets can be
  // missing from that query for a while, so fall back to the `/markets/slug/` path, which is CDN-cached for
  // ~5 minutes: at worst it still says "open" and the forecast resolves on a later check.
  const list = await getJson<GammaMarket[] | null>(`${GAMMA}/markets?slug=${encodeURIComponent(spec.id)}&closed=true`);
  const m = (Array.isArray(list) && list[0]) || (await gammaMarket(spec.id));
  if (!m || !m.closed) return null;
  const prices = arr(m.outcomePrices).map(Number);
  // Settled 50-50 (Polymarket's answer to an unresolvable question, e.g. an abandoned match): every
  // outcome pays half, so neither won. Like a cancelled market, that's void.
  if (prices.length > 0 && prices.every((x) => x === 0.5)) return { result: "void" };
  const winner = prices.findIndex((x) => x === 1);
  const allSettled = prices.length > 0 && prices.every((x) => x === 0 || x === 1);
  if (winner < 0 || !allSettled) return null; // closed but not yet settled (or disputed)
  const idx = outcomeIndex(arr(m.outcomes), spec.outcome);
  return { result: winner === idx ? "yes" : "no" };
}

export interface MarketCheck {
  resolution: Resolution;
  /** Current price for the tracked outcome while the market is still open. */
  p?: number;
}

/** Resolution check plus the current price (for "the market moved since your forecast" reminders). */
export async function checkMarket(spec: MarketSpec, kalshiBase: string): Promise<MarketCheck> {
  if (spec.provider === "manifold") {
    const m = await manifoldMarket(spec.id);
    const resolution = manifoldResolution(m);
    return resolution ? { resolution } : { resolution: null, p: manifoldP(m) };
  }
  if (spec.provider === "kalshi") {
    const m = await kalshiMarket(kalshiBase, spec.id);
    const r = (m.result ?? "").toLowerCase();
    if (r === "yes" || r === "no") return { resolution: { result: r } };
    if (r === "void" || r === "voided") return { resolution: { result: "void" } };
    return { resolution: null, p: kalshiP(m) };
  }
  const resolution = await checkResolution(spec, kalshiBase);
  if (resolution) return { resolution };
  return { resolution: null, p: (await lookup(spec, kalshiBase)).p };
}
