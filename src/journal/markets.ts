import { requestUrl } from "obsidian";
import { ClobMidpoint, GammaEvent, GammaMarket, KalshiEventResponse, KalshiMarket, KalshiMarketResponse, MANIFOLD, ManifoldMarket, parseList, toNum } from "../api";
import { MarketSpec, PROVIDER_NAME, priceOf } from "../types";
import { fmtPct } from "./schema";
import { isManifoldMulti, manifoldAnswers } from "../manifold-multi";
import { AnswerState, EventAnswer, EventResolution, MarketEvent, eventResolution, marketProbs } from "./events";
import { RangeMarket, RangeSource, guessStep, kalshiInterval, polymarketIntervals, unitOf } from "./numeric-markets";
import { DateMarketIn, dateSource, deadlineProblem, flipUntil, kalshiDeadline, polymarketDateTitle, polymarketDeadline, untilTitle } from "./date-markets";
import { apiTime, etDay, isoOf, localDay } from "./dates";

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
  /** No longer trading: "settled" once the result is in, "closed" while it's awaited (the price is frozen). */
  closed?: "settled" | "closed";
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

// The parser is pure and also used by ```market``` blocks, so it lives in types.ts.
export { parseMarketInput } from "../types";

export function specToString(s: MarketSpec): string {
  return `${s.provider}:${s.id}`;
}

// ---------- Kalshi ----------

/**
 * A Kalshi market. Kalshi moves markets that settled a while ago (about two months) out of `/markets` into
 * `/historical/markets`, so a ticker `/markets` doesn't know is looked for there too.
 */
async function kalshiMarket(base: string, ticker: string): Promise<KalshiMarket> {
  const b = base.replace(/\/$/, ""), t = encodeURIComponent(ticker);
  let j: KalshiMarketResponse | null;
  try {
    j = await getJson<KalshiMarketResponse | null>(`${b}/markets/${t}`);
  } catch (e) {
    if ((e as Error).message !== "Market not found") throw e;
    j = await getJson<KalshiMarketResponse | null>(`${b}/historical/markets/${t}`);
  }
  if (!j?.market) throw new Error("Unexpected Kalshi response");
  return j.market;
}

/**
 * An event's markets. An event whose markets have moved to Kalshi's historical archive (see kalshiMarket)
 * still answers `/events/{ticker}`, with no markets: they're fetched from the archive then.
 */
async function kalshiEventMarkets(base: string, ev: KalshiEventResponse | null, ticker: string): Promise<KalshiMarket[]> {
  const valid = (ms: unknown) => (Array.isArray(ms) ? (ms as KalshiMarket[]) : []).filter((m) => typeof m?.ticker === "string" && m.ticker);
  const ms = valid(ev?.markets);
  if (ms.length) return ms;
  let old: { markets?: unknown } | null = null;
  try {
    old = await getJson<{ markets?: unknown } | null>(`${base.replace(/\/$/, "")}/historical/markets?event_ticker=${encodeURIComponent(ticker)}&limit=1000`);
  } catch (e) {
    if ((e as Error).message !== "Market not found") throw e;
  }
  return valid(old?.markets);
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
  const ms = await kalshiEventMarkets(base, ev, ev?.event?.event_ticker ?? ticker);
  if (ms.length === 1) return ms[0];
  if (!ms.length) throw new Error(`Kalshi event "${ticker}" has no markets`);
  const open = ms.filter((m) => !m.status || KALSHI_OPEN.includes(m.status));
  const sample = (open.length ? open : ms).slice(0, 4).map((m) => `kalshi:${m.ticker}${m.yes_sub_title ? ` (${m.yes_sub_title})` : ""}`).join(", ");
  throw new Error(`That's a Kalshi event with ${ms.length} markets. Choose Multiple choice to forecast the whole event, or use one market's ticker, e.g. ${sample}`);
}

/** Kalshi statuses of a market still trading (anything else has closed or settled). */
const KALSHI_OPEN = ["active", "open", "initialized"];

function kalshiClosed(m: KalshiMarket): MarketInfo["closed"] {
  if (["yes", "no", "void", "voided"].includes((m.result ?? "").toLowerCase())) return "settled";
  const st = (m.status ?? "").toLowerCase();
  if (!st || KALSHI_OPEN.includes(st)) return undefined;
  return ["settled", "finalized", "determined"].includes(st) ? "settled" : "closed";
}

const kalshiP = (m: KalshiMarket) => priceOf(num(m.yes_bid_dollars), num(m.yes_ask_dollars), num(m.last_price_dollars));

/** The earliest of these close times (ms), once none of `states` is open; else undefined. */
function closedAtOf(states: AnswerState[], times: (string | undefined)[]): number | undefined {
  if (!states.length || states.some((s) => s === "open")) return undefined;
  const ts = times.map((t) => apiTime(t)).filter((t): t is number => t !== undefined);
  return ts.length ? Math.min(...ts) : undefined;
}

/** A Polymarket market's YES token on the CLOB (its first outcome's), for price history. */
function yesToken(m: GammaMarket): string | undefined {
  const t = arr(m.clobTokenIds)[0];
  return typeof t === "string" && t.trim() ? t.trim() : undefined;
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

/** A Manifold question by slug, of any kind. */
async function manifoldRaw(slug: string): Promise<ManifoldMarket & { slug: string }> {
  let m: ManifoldMarket | null;
  try {
    m = await getJson<ManifoldMarket | null>(`${MANIFOLD}/slug/${encodeURIComponent(slug)}`);
  } catch (e) {
    if ((e as Error).message === "Market not found") throw new Error(`Manifold question "${slug}" not found`);
    throw e;
  }
  if (!m?.slug) throw new Error("Unexpected Manifold response");
  return m as ManifoldMarket & { slug: string };
}

const kindName = (m: ManifoldMarket) => (m.outcomeType ?? "non-binary").toLowerCase().replace(/_/g, " ");

/** A yes/no Manifold question. */
async function manifoldMarket(slug: string): Promise<ManifoldMarket> {
  const m = await manifoldRaw(slug);
  if (m.outcomeType === "MULTIPLE_CHOICE") {
    throw new Error("That's a multiple choice question; set Kind to Multiple choice to forecast it, or link it to a multiple-choice forecast.");
  }
  if (m.outcomeType !== "BINARY") throw new Error(`That's a ${kindName(m)} question; only yes/no and multiple choice Manifold questions can be linked`);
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

/** A Kalshi event's response, from its ticker or one of its markets'. */
async function kalshiEventRaw(base: string, ticker: string): Promise<{ ev: KalshiEventResponse & { event: { event_ticker: string } }; markets: KalshiMarket[] }> {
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
  const markets = await kalshiEventMarkets(base, ev, ev.event.event_ticker);
  return { ev: ev as KalshiEventResponse & { event: { event_ticker: string } }, markets };
}

const kalshiState = (m: KalshiMarket): AnswerState => KALSHI_SETTLED[(m.result ?? "").toLowerCase()] ?? "open";
const kalshiEnd = (markets: KalshiMarket[]) => markets.map((m) => day(m.expected_expiration_time ?? m.close_time)).filter((d): d is string => !!d).sort()[0];

/** A Kalshi event from `GET /events/{ticker}`; the ticker may also be one of its markets'. */
async function kalshiEvent(base: string, ticker: string): Promise<MarketEvent> {
  const { ev, markets } = await kalshiEventRaw(base, ticker);
  const answers: EventAnswer[] = markets
    .map((m) => {
      const state = kalshiState(m);
      return { id: m.ticker!, name: (m.yes_sub_title ?? "").trim() || m.ticker!, state, p: state === "yes" ? 1 : state === "no" ? 0 : state === "void" ? undefined : kalshiP(m) };
    });
  return {
    spec: { provider: "kalshi", id: ev.event.event_ticker },
    title: ev.event.title ?? ev.event.event_ticker,
    exclusive: ev.event.mutually_exclusive === true,
    answers,
    endDate: kalshiEnd(markets),
  };
}

/** Price of a market's YES in an event (see priceOf), else Polymarket's listed price. */
function gammaYesPrice(m: GammaMarket): number | undefined {
  return priceOf(num(m.bestBid), num(m.bestAsk), num(m.lastTradePrice)) ?? num(arr(m.outcomePrices)[0]);
}

function gammaState(m: GammaMarket): AnswerState {
  if (!m.closed) return "open";
  const prices = arr(m.outcomePrices).map(Number);
  if (prices.length === 2 && prices.every((x) => x === 0.5)) return "void";
  if (prices[0] === 1 && prices[1] === 0) return "yes";
  if (prices[0] === 0 && prices[1] === 1) return "no";
  return "open"; // closed but not settled yet (or disputed)
}

/** A Polymarket event by slug (open or closed), from its slug or one of its markets'. */
async function polymarketEventRaw(slug: string): Promise<GammaEvent & { slug: string }> {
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
  return e as GammaEvent & { slug: string };
}

/** An event's markets, leaving out archived ones and placeholders (inactive and not closed: nobody can trade them). */
const gammaLive = (e: GammaEvent) => (e.markets ?? []).filter((m) => typeof m?.slug === "string" && m.slug && !m.archived && !(m.active === false && !m.closed));

/** A Polymarket event by slug (open or closed); the slug may also be one of its markets'. */
async function polymarketEvent(slug: string): Promise<MarketEvent> {
  const e = await polymarketEventRaw(slug);
  const answers: EventAnswer[] = gammaLive(e)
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

/** A Manifold multiple-choice question as an event: one answer per option it offers. */
async function manifoldEvent(slug: string): Promise<MarketEvent> {
  const m = await manifoldRaw(slug);
  if (!isManifoldMulti(m)) {
    throw new Error(m.outcomeType === "BINARY"
      ? "That's a yes/no Manifold question; set Kind to Yes/no to forecast it."
      : `That's a ${kindName(m)} question; only multiple choice Manifold questions can back a multiple-choice forecast.`);
  }
  const answers: EventAnswer[] = manifoldAnswers(m).map(({ id, name, p, state }) => ({ id, name, state, ...(p !== undefined ? { p } : {}) }));
  return {
    spec: { provider: "manifold", id: m.slug },
    title: m.question ?? m.slug,
    exclusive: m.shouldAnswersSumToOne === true,
    answers,
    endDate: typeof m.closeTime === "number" ? day(new Date(m.closeTime).toISOString()) : undefined,
    url: m.url,
  };
}

/** Reads a market event (for a multiple-choice forecast): its answers, their prices and states. */
export async function lookupEvent(spec: MarketSpec, kalshiBase: string): Promise<MarketEvent> {
  if (spec.provider === "manifold") return manifoldEvent(spec.id);
  return spec.provider === "kalshi" ? kalshiEvent(kalshiBase, spec.id) : polymarketEvent(spec.id);
}

/**
 * Reads a range event for a numeric forecast: a Kalshi ladder ("Above 3.0%", …) or bracket event, or a
 * Polymarket bracket event ("<58,000", "58,000-60,000", …). Throws if it isn't one.
 */
export async function lookupRange(spec: MarketSpec, kalshiBase: string): Promise<RangeSource> {
  if (spec.provider === "manifold") throw new Error("Manifold questions can't back a number forecast; only Kalshi and Polymarket range events can.");
  if (spec.provider === "kalshi") {
    const { ev, markets } = await kalshiEventRaw(kalshiBase, spec.id);
    const ms: RangeMarket[] = [];
    for (const m of markets) {
      const iv = kalshiInterval(m);
      if (!iv) throw new Error("That Kalshi event's markets aren't number ranges or thresholds, so it can't back a number forecast.");
      const state = kalshiState(m);
      ms.push({ id: m.ticker!, name: (m.yes_sub_title ?? "").trim() || m.ticker!, iv, state, p: state === "open" ? kalshiP(m) : undefined });
    }
    if (!ms.length) throw new Error("That Kalshi event has no markets.");
    const bounded = ms.some((m) => m.iv.lo !== undefined && m.iv.hi !== undefined);
    const exclusive = ev.event.mutually_exclusive === true;
    if (!exclusive && bounded) throw new Error("That Kalshi event has ranges more than one of which can win, so it can't be read as one number.");
    const settled = markets.find((m) => kalshiState(m) !== "open" && num(m.expiration_value) !== undefined);
    const series = ev.event.event_ticker.split("-")[0];
    const units = [...new Set(ms.map((m) => unitOf(m.name)).filter(Boolean))];
    const closedAt = closedAtOf(ms.map((m) => m.state), markets.map((m) => m.close_time));
    return {
      spec: { provider: "kalshi", id: ev.event.event_ticker },
      title: ev.event.title ?? ev.event.event_ticker,
      kind: exclusive ? "brackets" : "ladder",
      markets: ms,
      step: guessStep(ms.map((m) => m.iv), series),
      unit: units.length === 1 ? units[0] : "",
      ...(settled ? { value: num(settled.expiration_value) } : {}),
      endDate: kalshiEnd(markets),
      ...(closedAt !== undefined ? { closedAt } : {}),
    };
  }
  const e = await polymarketEventRaw(spec.id);
  if (e.negRisk !== true) throw new Error("More than one range in that Polymarket event can win, so it can't be read as one number.");
  const live = gammaLive(e);
  const titles = live.map((m) => (m.groupItemTitle ?? "").trim() || m.question || m.slug!);
  const read = polymarketIntervals(titles);
  if (typeof read === "string") throw new Error(read);
  const ms: RangeMarket[] = live.map((m, i) => {
    const state = gammaState(m);
    const token = yesToken(m);
    return { id: m.slug!, name: titles[i], iv: read.ivs[i], state, p: state === "open" ? gammaYesPrice(m) : undefined, ...(token ? { token } : {}) };
  });
  const closedAt = closedAtOf(ms.map((m) => m.state), live.map((m) => m.closedTime));
  const lowest = [...read.ivs].sort((a, b) => (a.lo ?? -Infinity) - (b.lo ?? -Infinity))[0];
  return {
    spec: { provider: "polymarket", id: e.slug },
    title: e.title ?? e.slug,
    kind: "brackets",
    markets: ms,
    step: guessStep(read.ivs),
    unit: read.unit,
    ...(lowest?.lo !== undefined && lowest.loIncl ? { min: lowest.lo } : {}),
    endDate: day(e.endDate),
    url: `https://polymarket.com/event/${e.slug}`,
    ...(closedAt !== undefined ? { closedAt } : {}),
  };
}

/**
 * Reads a date ladder for a date forecast: a Polymarket "…by December 31, 2026?" event or a Kalshi "When
 * will…?" event whose markets are "Before Jan 1, 2029", or a Polymarket "…continues through …?" event read
 * as when it ends (`until`). Throws if it isn't one (see date-markets.ts).
 */
export async function lookupDateRange(spec: MarketSpec, kalshiBase: string, now = Date.now()): Promise<RangeSource> {
  if (spec.provider === "manifold") throw new Error("Manifold questions can't back a date forecast; only Kalshi and Polymarket events with dated markets can.");
  const todayEt = etDay(now), today = localDay(now);
  if (spec.provider === "kalshi") {
    const { ev, markets } = await kalshiEventRaw(kalshiBase, spec.id);
    if (ev.event.mutually_exclusive === true) throw new Error("Only one market in that Kalshi event can win, so it isn't a \"when will…\" ladder.");
    const subs = markets.map((m) => (m.yes_sub_title ?? "").trim());
    const days = markets.map((m, i) => kalshiDeadline(subs[i], m.close_time));
    const bad = deadlineProblem(days, "Kalshi");
    if (bad) throw new Error(bad);
    const ms: DateMarketIn[] = markets.map((m, i) => {
      const state = kalshiState(m);
      return { id: m.ticker!, name: subs[i], deadline: days[i]!, state, ...(state === "open" ? { p: kalshiP(m) } : {}) };
    });
    return dateSource({
      spec: { provider: "kalshi", id: ev.event.event_ticker },
      title: ev.event.title ?? ev.event.event_ticker,
      endDate: isoOf(Math.max(...(days as number[]))),
    }, ms, todayEt, today);
  }
  const e = await polymarketEventRaw(spec.id);
  if (e.negRisk === true) throw new Error("Only one market in that Polymarket event can win, so it isn't a \"by when\" ladder.");
  const title = e.title ?? "";
  const titleProblem = polymarketDateTitle(title);
  if (titleProblem) throw new Error(titleProblem);
  const live = gammaLive(e);
  const days = live.map(polymarketDeadline);
  const bad = deadlineProblem(days, "Polymarket");
  if (bad) throw new Error(bad);
  const until = untilTitle(title);
  const ms: DateMarketIn[] = live.map((m, i) => {
    const state = gammaState(m);
    const closedAt = apiTime(m.closedTime);
    const token = yesToken(m);
    const read: DateMarketIn = {
      // A market with no answer label has its date in its question (see polymarketDeadline).
      id: m.slug!, name: (m.groupItemTitle ?? "").trim() || m.question!, deadline: days[i]!, state,
      ...(state === "open" ? { p: gammaYesPrice(m) } : {}),
      ...(closedAt !== undefined ? { closedAt } : {}),
      ...(token ? { token } : {}),
    };
    // "…continues through D?": still going at D. What's forecast is when it ends.
    return until ? flipUntil(read) : read;
  });
  return dateSource({
    spec: { provider: "polymarket", id: e.slug },
    title,
    ...(until ? { until: true as const } : {}),
    endDate: isoOf(Math.max(...(days as number[]))),
    url: `https://polymarket.com/event/${e.slug}`,
  }, ms, todayEt, today, e.closed === true);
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
      ...(m.isResolved ? { closed: "settled" as const } : typeof m.closeTime === "number" && m.closeTime <= Date.now() ? { closed: "closed" as const } : {}),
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
      ...(kalshiClosed(m) ? { closed: kalshiClosed(m) } : {}),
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
    ...(m.closed ? { closed: gammaState(m) === "open" ? "closed" as const : "settled" as const } : {}),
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
