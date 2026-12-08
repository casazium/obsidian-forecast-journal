import { requestUrl } from "obsidian";
import { GammaEvent, toNum } from "../api";
import { MarketSpec, priceOf } from "../types";
import { dateMarketEnded, dateResolution, polymarketDateTitle } from "./date-markets";
import { etDay, fmtDate, isoOf } from "./dates";
import { lookupDateRange, lookupRange, specToString } from "./markets";
import { Dist, LEVELS_3, NumericResult, central, inRange, pit, pitHistogram } from "./numeric";
import { MarketCdf, RangeMarket, RangeSource, liveEdges, marketCdf, marketQuantile, polymarketIntervals, rangeResolution, readable } from "./numeric-markets";
import { Coverage, coverage, marketRps } from "./numeric-scoring";
import { Scale, fmtX, isDateScale, marketX, rangeText, resultText } from "./scale";
import { parseDatePoints, parsePoints, roundTo } from "./numeric-form";
import { BENCHMARK_DAYS } from "./practice";
import { ANY_TOPIC, PracticeFilter, answerTopics, kalshiFits, notFoundMessage, polymarketTag, polymarketTagSlugs, topicsOf } from "./practice-topics";

/**
 * Practice with number and date questions: a Kalshi or Polymarket range event, or a Polymarket date
 * ladder, that has settled. You give your 10% / median / 90% as of a week before the answer was known;
 * then you see the answer, whether your ranges held it, and how you did against the market's reading
 * then (rebuilt from each market's daily price history). Records live in the plugin's data, never as
 * notes, so they never touch your real track record.
 */

const DAY = 86_400_000;
const GAMMA = "https://gamma-api.polymarket.com";
const CLOB = "https://clob.polymarket.com";

// ---------- Past prices ----------

/** A market's price at a time (ms), from its daily history. */
export interface PricePoint { t: number; p: number }

/** A price older than this at the as-of time isn't used: the market wasn't trading then. */
export const MAX_PRICE_AGE_DAYS = 3;

/** The latest price at or before `t`, if it's recent enough (see MAX_PRICE_AGE_DAYS). */
export function priceAt(pts: PricePoint[] | undefined, t: number): number | undefined {
  let best: PricePoint | undefined;
  for (const pt of pts ?? []) if (pt.t <= t && (!best || pt.t > best.t)) best = pt;
  return best && t - best.t <= MAX_PRICE_AGE_DAYS * DAY ? best.p : undefined;
}

const field = (o: unknown, k: string): number | undefined => {
  if (!o || typeof o !== "object") return undefined;
  const r = o as Record<string, unknown>;
  return toNum(r[`${k}_dollars`] ?? r[k]);
};
const inUnit = (p: number | undefined) => (p !== undefined && p >= 0 && p <= 1 ? p : undefined);

/**
 * Kalshi daily candlesticks as prices: each day's closing bid and ask (see priceOf), else its last trade.
 * Live candles give dollars in `close_dollars`, archived ones in `close`.
 */
export function kalshiCandlePoints(json: unknown): PricePoint[] {
  const cs = (json as { candlesticks?: unknown } | null)?.candlesticks;
  if (!Array.isArray(cs)) return [];
  const out: PricePoint[] = [];
  for (const c of cs as Record<string, unknown>[]) {
    const ts = toNum(c?.end_period_ts);
    if (ts === undefined) continue;
    const p = inUnit(priceOf(field(c.yes_bid, "close"), field(c.yes_ask, "close"), field(c.price, "close") ?? field(c.price, "previous")));
    if (p !== undefined) out.push({ t: ts * 1000, p });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Polymarket CLOB `prices-history`: `{ history: [{ t: seconds, p }] }`. */
export function clobPoints(json: unknown): PricePoint[] {
  const h = (json as { history?: unknown } | null)?.history;
  if (!Array.isArray(h)) return [];
  const out: PricePoint[] = [];
  for (const x of h as Record<string, unknown>[]) {
    const t = toNum(x?.t), p = inUnit(toNum(x?.p));
    if (t !== undefined && p !== undefined) out.push({ t: t * 1000, p });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** JSON, or undefined when there's none (404 and other errors); a rate limit stops everything. */
async function getJson(url: string): Promise<unknown> {
  const res = await requestUrl({ url, throw: false });
  if (res.status === 429) throw new Error("Rate limited, try again shortly");
  return res.status >= 400 ? undefined : (res.json as unknown);
}

/** How many Polymarket price histories are fetched at once. */
const PARALLEL = 4;
/** Gap between Kalshi requests one market at a time (Kalshi allows about 10 a second without a key). */
export const KALSHI_GAP_MS = 150;
/** Wait after Kalshi says to slow down, before trying once more. */
export const KALSHI_RETRY_MS = 2000;

const sleep = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

/** Runs `f`, and once more after a wait if it was rate limited. */
async function patiently<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (!/Rate limited/.test((e as Error).message)) throw e;
    await sleep(KALSHI_RETRY_MS);
    return f();
  }
}

/** A Kalshi JSON read that waits and tries once more when rate limited. */
const kalshiJson = (url: string) => patiently(() => getJson(url));

/** Kalshi's candlesticks for a whole event: `{ market_tickers: [...], market_candlesticks: [[...], ...] }`, by ticker. */
export function kalshiEventCandlePoints(json: unknown): Map<string, PricePoint[]> {
  const out = new Map<string, PricePoint[]>();
  const j = json as { market_tickers?: unknown; market_candlesticks?: unknown } | null;
  const ts: unknown[] = Array.isArray(j?.market_tickers) ? j.market_tickers : [];
  const cs: unknown[] = Array.isArray(j?.market_candlesticks) ? j.market_candlesticks : [];
  ts.forEach((t, i) => {
    const pts = typeof t === "string" ? kalshiCandlePoints({ candlesticks: cs[i] }) : [];
    if (pts.length) out.set(t as string, pts);
  });
  return out;
}

/**
 * Daily prices of `markets` (from `src`) around `from`–`to` (ms), by market id. Kalshi: the event's
 * candlesticks in one request; for an event in Kalshi's archive (settled a while ago), each market's,
 * one at a time. Polymarket: the CLOB's history of each YES token. A market with no history is left out.
 */
export async function priceHistory(src: RangeSource, markets: RangeMarket[], from: number, to: number, kalshiBase: string): Promise<Map<string, PricePoint[]>> {
  const out = new Map<string, PricePoint[]>();
  if (src.spec.provider === "kalshi") {
    const b = kalshiBase.replace(/\/$/, "");
    const range = `start_ts=${Math.floor(from / 1000) - MAX_PRICE_AGE_DAYS * 86_400}&end_ts=${Math.ceil(to / 1000) + 86_400}&period_interval=1440`;
    const series = src.spec.id.split("-")[0];
    const all = kalshiEventCandlePoints(await kalshiJson(`${b}/series/${encodeURIComponent(series)}/events/${encodeURIComponent(src.spec.id)}/candlesticks?${range}`));
    const wanted = new Set(markets.map((m) => m.id));
    for (const [t, pts] of all) if (wanted.has(t)) out.set(t, pts);
    if (out.size) return out;
    for (let i = 0; i < markets.length; i++) {
      if (i) await sleep(KALSHI_GAP_MS);
      const pts = kalshiCandlePoints(await kalshiJson(`${b}/historical/markets/${encodeURIComponent(markets[i].id)}/candlesticks?${range}`));
      if (pts.length) out.set(markets[i].id, pts);
    }
    return out;
  }
  const withToken = markets.filter((m) => m.token);
  for (let i = 0; i < withToken.length; i += PARALLEL) {
    const batch = withToken.slice(i, i + PARALLEL);
    const got = await Promise.all(batch.map(async (m) => clobPoints(await getJson(`${CLOB}/prices-history?market=${encodeURIComponent(m.token!)}&interval=max&fidelity=1440`))));
    batch.forEach((m, k) => { if (got[k].length) out.set(m.id, got[k]); });
  }
  return out;
}

// ---------- Questions ----------

export interface RangeQuestion {
  /** The event, as `kalshi:TICKER` / `polymarket:slug`. */
  id: string;
  kind: "number" | "date";
  /** The settled event. */
  src: RangeSource;
  /** When the answer was known (ms): trading stopped (numbers), or the deadline it happened by closed (dates). */
  knownAt: number;
  /** You forecast as of this time (ms), BENCHMARK_DAYS before `knownAt`. */
  asOf: number;
  result: NumericResult;
}

/** The New York day you forecast as of (date questions: the earliest date you can give). */
export const asOfDay = (q: { asOf: number }) => etDay(q.asOf);

/**
 * A settled event as a practice question, or why it can't be one: it hasn't settled on one answer, was
 * voided, or there's no telling when the answer was known.
 */
export function rangeQuestion(src: RangeSource, kind: "number" | "date"): RangeQuestion | string {
  const id = specToString(src.spec);
  if (kind === "number") {
    const r = rangeResolution(src, src.step);
    if (!r || "void" in r) return "It hasn't settled on an answer.";
    if (src.closedAt === undefined) return "There's no telling when it closed.";
    return { id, kind, src, knownAt: src.closedAt, asOf: src.closedAt - BENCHMARK_DAYS * DAY, result: r };
  }
  const r = dateResolution(src);
  if (r && "void" in r) return "It was voided.";
  const closes = (ms: RangeMarket[]) => ms.map((m) => m.closedAt).filter((t): t is number => t !== undefined);
  if (r) {
    // Known when the deadline it happened by closed (Polymarket closes it on confirmation), and no
    // later than the first day it can have happened: a week before that, it hadn't.
    const yes = closes(src.markets.filter((m) => m.state === "yes"));
    if (!yes.length) return "There's no telling when it was confirmed.";
    const first = "value" in r ? r.value : r.lo;
    if (first === undefined) return "It happened by its first deadline, so there's no telling when.";
    const knownAt = Math.min(...yes, first * DAY);
    return { id, kind, src, knownAt, asOf: knownAt - BENCHMARK_DAYS * DAY, result: r };
  }
  const ended = dateMarketEnded(src);
  if (ended === undefined) return "It hasn't settled on an answer.";
  // Every deadline NO: it didn't happen by the last one, known when that one closed.
  const last = closes(src.markets.filter((m) => m.state === "no" && m.iv.hi === ended));
  if (!last.length) return "There's no telling when its last deadline closed.";
  const knownAt = Math.max(...last);
  return { id, kind, src, knownAt, asOf: knownAt - BENCHMARK_DAYS * DAY, result: { lo: ended + 1 } };
}

/** The markets whose prices make up the reading: for dates, those whose deadline isn't past at the as-of day. */
export function readingMarkets(q: RangeQuestion): RangeMarket[] {
  if (q.kind === "number") return q.src.markets;
  const today = asOfDay(q);
  return q.src.markets.filter((m) => m.iv.hi !== undefined && m.iv.hi >= today);
}

/**
 * The market's reading at the as-of time, from the markets' price histories: the CDF the journal would
 * have recorded then (only its live edges). Undefined when there isn't enough of it (the event hadn't
 * started trading, or the market was already sure of the answer).
 */
export function readingAt(q: RangeQuestion, hist: Map<string, PricePoint[]>): MarketCdf | undefined {
  const ms: RangeMarket[] = [];
  for (const m of readingMarkets(q)) {
    const raw = priceAt(hist.get(m.id), q.asOf);
    if (raw === undefined) continue;
    // "…continues through D?" history is the chance it's still going: what's read is that it has ended.
    const p = q.src.until ? Math.round((1 - raw) * 1e6) / 1e6 : raw;
    ms.push({ ...m, state: "open", p });
  }
  const src: RangeSource = { ...q.src, markets: ms, ...(q.kind === "date" ? { dates: { today: asOfDay(q) } } : {}) };
  const c = marketCdf(src, q.kind === "date" ? 1 : q.src.step);
  if (typeof c === "string") return undefined;
  const live = liveEdges(c);
  return readable(live) && live.edges.length ? live : undefined;
}

/** Kalshi series of numbers with settled events that are open long enough to have a reading a week out. */
export const KALSHI_SERIES = [
  "KXCPIYOY", "KXCPI", "KXCPICORE", "KXCPICOREYOY", "KXPAYROLLS", "KXU3", "KXGDP", "KXAAAGASM", "KXFED", "KXJOBLESSCLAIMS",
];
/** Polymarket's closed events are drawn from the first PM_PAGES × 50 by volume. */
export const PM_PAGES = 10;
/** Events tried (looked up and their prices read) before giving up. */
export const TRIES = 6;
/** With a topic or kind chosen, fewer events fit (a topic like crypto has few usable ones), so more are tried. */
export const NARROW_TRIES = 12;

/** What an event in Polymarket's list could back, judging by its title and its markets' names alone. */
export function polymarketKind(e: GammaEvent): "number" | "date" | undefined {
  const title = e.title ?? "";
  if (e.negRisk !== true) return polymarketDateTitle(title) ? undefined : "date";
  const titles = (e.markets ?? []).map((m) => (m.groupItemTitle ?? "").trim() || m.question || "");
  return titles.length >= 3 && typeof polymarketIntervals(titles) !== "string" ? "number" : undefined;
}

/** An event to try, with the practice topics it belongs to. */
type Candidate = { spec: MarketSpec; kind: "number" | "date"; topics: string[] };

const pick = <T>(xs: T[], rand: () => number): T | undefined => (xs.length ? xs[Math.min(xs.length - 1, Math.floor(rand() * xs.length))] : undefined);

async function kalshiCandidate(b: string, avoid: ReadonlySet<string>, rand: () => number): Promise<Candidate | undefined> {
  const series = pick(KALSHI_SERIES, rand)!;
  const j = (await getJson(`${b}/events?status=settled&series_ticker=${series}&limit=200`)) as { events?: { event_ticker?: unknown }[] } | undefined;
  // Only events in the series' current format: older ones ("CPIYOY-22NOV") have strikes that don't read cleanly.
  const ids = (Array.isArray(j?.events) ? j.events : []).map((e) => e?.event_ticker)
    .filter((t): t is string => typeof t === "string" && t.startsWith(`${series}-`) && !avoid.has(`kalshi:${t}`));
  const id = pick(ids, rand);
  return id ? { spec: { provider: "kalshi", id }, kind: "number", topics: ["economy"] } : undefined;
}

/** A page of Polymarket's closed events by volume, on a tag or all. */
export function polymarketListUrl(page: number, tag?: string): string {
  return `${GAMMA}/events?closed=true&order=volume&ascending=false&limit=50&offset=${page * 50}${tag ? `&tag_slug=${encodeURIComponent(tag)}` : ""}`;
}

async function polymarketCandidate(avoid: ReadonlySet<string>, rand: () => number, f: PracticeFilter): Promise<Candidate | undefined> {
  const page = Math.min(PM_PAGES - 1, Math.floor(rand() * PM_PAGES));
  const list = await getJson(polymarketListUrl(page, polymarketTag(f.topic, rand)));
  const fits = (Array.isArray(list) ? (list as (GammaEvent & { tags?: unknown })[]) : [])
    .filter((e) => typeof e?.slug === "string" && e.slug && !avoid.has(`polymarket:${e.slug}`))
    .map((e) => ({ e, kind: polymarketKind(e) }))
    .filter((x): x is { e: GammaEvent & { slug: string; tags?: unknown }; kind: "number" | "date" } => !!x.kind && (f.kind === "any" || x.kind === f.kind));
  const c = pick(fits, rand);
  return c ? { spec: { provider: "polymarket", id: c.e.slug }, kind: c.kind, topics: answerTopics(topicsOf(polymarketTagSlugs(c.e.tags), "polymarket"), f.topic) } : undefined;
}

/** A practice question, the market's reading at its as-of time, and the practice topics it belongs to. */
export interface RangePick { q: RangeQuestion; reading: MarketCdf; topics: string[] }

const ANY_FILTER: PracticeFilter = { topic: ANY_TOPIC, kind: "any" };

/**
 * A settled number or date question you haven't practiced on (`seen`: event ids), with the market's
 * reading a week before the answer was known, on the topic and of the kind chosen (`filter`). Tries Kalshi
 * number events (economic data, so only for any topic or the economy) and Polymarket ladders and brackets
 * in turn; events that don't work are added to `tried` so they aren't looked up again.
 */
export async function fetchRangeQuestion(
  seen: ReadonlySet<string>, kalshiBase: string, tried: Set<string> = new Set(), rand: () => number = Math.random, now = Date.now(),
  filter: PracticeFilter = ANY_FILTER,
): Promise<RangePick> {
  const b = kalshiBase.replace(/\/$/, "");
  const avoid = new Set([...seen, ...tried]);
  const kalshi = kalshiFits(filter);
  const tries = filter.topic === ANY_TOPIC && filter.kind === "any" ? TRIES : NARROW_TRIES;
  for (let i = 0; i < tries; i++) {
    const fromKalshi = kalshi && rand() < 0.5;
    const c = await patiently(() => (fromKalshi ? kalshiCandidate(b, avoid, rand) : polymarketCandidate(avoid, rand, filter)));
    if (!c) continue;
    const id = specToString(c.spec);
    avoid.add(id);
    tried.add(id);
    let src: RangeSource;
    try {
      src = await patiently(() => (c.kind === "date" ? lookupDateRange(c.spec, b, now) : lookupRange(c.spec, b)));
    } catch (e) {
      if (/Rate limited/.test((e as Error).message)) throw e;
      continue;
    }
    const q = rangeQuestion(src, c.kind);
    if (typeof q === "string" || q.knownAt > now) continue;
    const hist = await priceHistory(src, readingMarkets(q), q.asOf, q.asOf, b);
    const reading = readingAt(q, hist);
    if (reading) return { q, reading, topics: c.topics };
  }
  throw new Error(notFoundMessage(filter));
}

// ---------- Answers and scores ----------

export interface RangePracticeRecord {
  /** The event: `kalshi:TICKER` / `polymarket:slug`. */
  id: string;
  title: string;
  url?: string;
  kind: "number" | "date";
  unit: string;
  step: number;
  min?: number;
  /** You forecast as of this time (ms). */
  asOf: number;
  /** Your 10%, median and 90%. */
  qs: number[];
  result: NumericResult;
  /** The market's reading at `asOf`. */
  mkt?: MarketCdf;
  /** When you answered (ms). */
  at: number;
  /** The practice topics it belongs to (see practice-topics.ts); absent on answers from before topics. */
  topics?: string[];
}

/** How a record's values read. */
export const scaleOf = (r: { kind: "number" | "date"; unit: string; step: number }): Scale => ({ kind: r.kind, unit: r.kind === "date" ? "" : r.unit, step: r.kind === "date" ? 1 : r.step });

/** Your distribution: a date one starts on the as-of day (nothing can have happened before). */
export function practiceDist(r: RangePracticeRecord): Dist {
  return {
    qs: r.qs, levels: LEVELS_3, step: r.kind === "date" ? 1 : r.step,
    ...(r.min !== undefined ? { min: r.min } : {}),
    ...(r.kind === "date" ? { floor: asOfDay(r) - 0.5 } : {}),
  };
}

export interface RangeScore {
  /** RPS against the market (lower is better; see `marketRps`), when there's a reading and the answer decides an edge. */
  you?: number;
  market?: number;
  /** Your 80% and 50% ranges held the answer (undefined when a range result straddles an edge). */
  in80?: boolean;
  in50?: boolean;
  pit?: number;
}

export function scoreRangePractice(r: RangePracticeRecord): RangeScore {
  const d = practiceDist(r);
  const [l80, h80] = central(0.8), [l50, h50] = central(0.5);
  const out: RangeScore = { in80: inRange(d, r.result, l80, h80), in50: inRange(d, r.result, l50, h50), pit: pit(d, r.result) };
  const vs = r.mkt ? marketRps(d, r.mkt, r.result) : undefined;
  if (vs) { out.you = vs.you; out.market = vs.market; }
  return out;
}

export interface RangePracticeStats {
  n: number;
  cover80: Coverage;
  cover50: Coverage;
  /** Against the market: answers with a score for both, the means, and how many you won and lost. */
  h2hN: number;
  you?: number;
  market?: number;
  wins: number;
  losses: number;
  pitBins: number[];
}

const EPS = 1e-9;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined);
const as01 = (b: boolean | undefined) => (b === undefined ? undefined : b ? 1 : 0);

/** A record that can be read: three finite points and an answer (older or hand-edited ones may not be). */
export function readableRangeRecord(r: RangePracticeRecord): boolean {
  return Array.isArray(r.qs) && r.qs.length === 3 && r.qs.every(Number.isFinite) && !!r.result && typeof r.result === "object";
}

export function rangePracticeStats(records: RangePracticeRecord[]): RangePracticeStats {
  const ok = records.filter(readableRangeRecord);
  const scores = ok.map(scoreRangePractice);
  const h2h = scores.filter((s) => s.you !== undefined && s.market !== undefined);
  return {
    n: ok.length,
    cover80: coverage(scores.map((s) => as01(s.in80))),
    cover50: coverage(scores.map((s) => as01(s.in50))),
    h2hN: h2h.length,
    you: mean(h2h.map((s) => s.you!)),
    market: mean(h2h.map((s) => s.market!)),
    wins: h2h.filter((s) => s.you! < s.market! - EPS).length,
    losses: h2h.filter((s) => s.you! > s.market! + EPS).length,
    pitBins: pitHistogram(scores.map((s) => s.pit).filter((p): p is number => p !== undefined), 5),
  };
}

const r3 = (x: number) => x.toFixed(3);
/** "held 3 of 4 (75%)", or that no answer has decided it yet (each was a range running across it). */
const held = (c: Coverage) => (c.n ? `held ${c.hits} of ${c.n}${c.rate !== undefined ? ` (${Math.round(c.rate * 100)}%)` : ""}` : "not decided yet");

/** One line on your range practice so far. */
export function rangeStatsLine(s: RangePracticeStats): string {
  if (!s.n) return "No range practice yet. 8 times in 10 the answer should land inside your 80% range (your 10% to 90%).";
  let out = `${s.n} practiced · your 80% ranges ${held(s.cover80)}, aim for 80% · 50% ranges ${held(s.cover50)}`;
  if (s.h2hN) out += ` · against the market a week out: you ${r3(s.you!)}, market ${r3(s.market!)} on ${s.h2hN}, won ${s.wins}, lost ${s.losses} (lower is better)`;
  return out;
}

/** What you're shown before answering. */
export function rangeAskedLine(q: RangeQuestion): string {
  const asOf = `Forecast as if it's ${fmtDate(asOfDay(q))}, a week before the answer could be known: the market's reading then is your benchmark.`;
  if (q.kind === "date") {
    const last = Math.max(...q.src.markets.map((m) => m.iv.hi ?? -Infinity));
    return `${asOf} Its last deadline is ${fmtDate(last)}; dates after that are fine ("not by then").`;
  }
  const s = scaleOf({ kind: q.kind, unit: q.src.unit, step: q.src.step });
  const unit = s.unit.trim(), step = s.step > 0 ? fmtX({ ...s, unit: "" }, s.step) : "";
  const how = unit && step ? ` Answers are in ${unit}, to ${step}.` : unit ? ` Answers are in ${unit}.` : step ? ` Answers are to ${step}.` : "";
  return `${asOf}${how}`;
}

/** A value read off the market, to a tenth of the step (the market's readings fall between steps). */
function marketText(s: Scale, x: number, c: MarketCdf): string {
  return marketX(s, Number.isFinite(x) && !isDateScale(s) && s.step > 0 ? roundTo(x, s.step / 10) : x, c);
}

/** The market's reading then, as "median X, 80% range A to B"; undefined without one. */
export function marketReading(r: RangePracticeRecord): string | undefined {
  if (!r.mkt) return undefined;
  const s = scaleOf(r);
  const x = (p: number) => marketText(s, marketQuantile(r.mkt!, p), r.mkt!);
  return `median ${x(0.5)}, 80% range ${x(0.1)} to ${x(0.9)}`;
}

/** The reveal: the answer, your ranges, the market's reading and the score against it. */
export function rangeRevealLines(r: RangePracticeRecord): string[] {
  const s = scaleOf(r);
  const sc = scoreRangePractice(r);
  const lines = [`The answer: ${resultText(r.result, s)}.`, `You said ${rangeText(r.qs, s)}.`];
  const held = (b: boolean | undefined, w: string) => (b === undefined ? `can't tell for your ${w} range` : `your ${w} range ${b ? "held it" : "missed it"}`);
  const cap = (t: string) => t[0].toUpperCase() + t.slice(1);
  lines.push(sc.in80 === undefined && sc.in50 === undefined
    ? "Can't tell if your ranges held it: the answer is only known as a range that runs across them."
    : `${cap(held(sc.in80, "80%"))}; ${held(sc.in50, "50%")}.`);
  if (!r.mkt) lines.push("No market reading from then to compare with.");
  else {
    lines.push(`The market then: ${marketReading(r)}.`);
    if (sc.you !== undefined && sc.market !== undefined) {
      const verdict = Math.abs(sc.you - sc.market) < EPS ? "A tie with the market." : sc.you < sc.market ? "You beat the market." : "The market did better.";
      lines.push(`Score against it (lower is better): you ${r3(sc.you)}, market ${r3(sc.market)}. ${verdict}`);
    }
  }
  return lines;
}

/**
 * Your points as typed (numbers) or picked (dates, YYYY-MM-DD) for a question, or what's wrong with them.
 * Dates can't be before the day you're forecasting from.
 */
export function practicePoints(q: RangeQuestion, inputs: string[]): number[] | string {
  if (q.kind === "number") return parsePoints(inputs, { unit: q.src.unit, step: q.src.step, ...(q.src.min !== undefined ? { min: q.src.min } : {}) });
  const qs = parseDatePoints(inputs);
  if (typeof qs === "string") return qs;
  return qs[0] < asOfDay(q) ? `Your 10% date is before ${fmtDate(asOfDay(q))}, the day you're forecasting from.` : qs;
}

/** The record for an answer. */
export function rangeRecord(q: RangeQuestion, qs: number[], reading: MarketCdf | undefined, at: number, topics: string[] = []): RangePracticeRecord {
  return {
    id: q.id, title: q.src.title, ...(q.src.url ? { url: q.src.url } : {}), kind: q.kind,
    unit: q.kind === "date" ? "" : q.src.unit, step: q.kind === "date" ? 1 : q.src.step,
    ...(q.kind === "number" && q.src.min !== undefined ? { min: q.src.min } : {}),
    asOf: q.asOf, qs, result: q.result, ...(reading ? { mkt: reading } : {}), at, ...(topics.length ? { topics } : {}),
  };
}

/** Where to see the event. */
export function eventUrl(r: { id: string; url?: string }): string | undefined {
  if (r.url) return r.url;
  const [provider, id] = [r.id.slice(0, r.id.indexOf(":")), r.id.slice(r.id.indexOf(":") + 1)];
  return provider === "kalshi" && id ? `https://kalshi.com/markets/${id.split("-")[0].toLowerCase()}/${id.toLowerCase()}` : undefined;
}

export interface RangePracticeChange { record?: RangePracticeRecord }

/** The range practice list after an answer: a new answer to an event already answered replaces the old one. */
export function applyRangePractice(list: RangePracticeRecord[] | undefined, change: RangePracticeChange): RangePracticeRecord[] {
  const r = change.record;
  const cur = list ?? [];
  return r ? [...cur.filter((x) => x.id !== r.id), r] : cur;
}

/** "2026-09-04", for date inputs' lowest allowed date. */
export const minDateIso = (q: RangeQuestion) => isoOf(asOfDay(q));

