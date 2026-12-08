import { MarketSpec } from "../types";
import { AnswerState } from "./events";
import { NumericResult, clean, parseNumber, stepDecimals } from "./numeric";

/**
 * Range events as a distribution, for numeric forecasts. Everything here is pure; markets.ts reads the
 * events.
 *
 * - A **ladder** (most Kalshi economic series) has one market per strike, "Above 3.0%": each price is the
 *   chance the answer is above it, so the ladder is the market's CDF. Not mutually exclusive.
 * - **Brackets** (Kalshi weather, Polymarket ranges) split the line into ranges, one market each; only
 *   one can win, and their prices add up to about 1.
 *
 * Answers are reported to a `step` (whole degrees, 0.1 for CPI, 0.25 for the Fed rate; 0 when
 * continuous). A bound is turned into an **edge** halfway between two possible answers: "above 3.0"
 * with step 0.1 is "more than 3.05", "66° to 67°" with step 1 is 65.5–67.5. Your distribution and the
 * market's are compared at those edges.
 */

/** A range of answers, each end open (undefined) or a number that's in it (incl) or not. */
export interface Interval { lo?: number; loIncl: boolean; hi?: number; hiIncl: boolean }

export interface RangeMarket {
  id: string;
  name: string;
  iv: Interval;
  p?: number;
  state: AnswerState;
  /** Date ladders: when it closed (ms), if it has. */
  closedAt?: number;
  /** Polymarket: the CLOB token of its YES, for its price history (practice). */
  token?: string;
}

export interface RangeSource {
  spec: MarketSpec;
  title: string;
  kind: "ladder" | "brackets";
  markets: RangeMarket[];
  /** Best guess at what answers are reported to; the user can change it. */
  step: number;
  /** "%", "°F", "$"…, or "" when the titles don't say. */
  unit: string;
  /** Lowest possible answer, when the lowest range is closed ("0 cuts"). */
  min?: number;
  /** The exact answer, once Kalshi has settled the event. */
  value?: number;
  endDate?: string;
  url?: string;
  /** Once every market has settled: when trading stopped (ms), the earliest market close. */
  closedAt?: number;
  /**
   * A date ladder ("…by Dec 31, 2026?", "Before Jan 1, 2029"): answers are day numbers, and `today` is the
   * day it was read (where you are). Its CDF starts there and is open after the last deadline.
   */
  dates?: { today: number };
  /** Date ladders: markets left out as stale (past their deadline and never settled). */
  dropped?: string[];
  /**
   * A "…continues through …?" ladder, read the other way round: each market's price and state here are
   * already "it has ended by then" (see date-markets.ts).
   */
  until?: true;
}

/**
 * The market's CDF: P(answer ≤ edge) at each edge, edges increasing, values non-decreasing. `lo` / `hi`:
 * the outer edges of closed lowest / highest ranges (nothing below / above them), when there are any.
 */
export interface MarketCdf {
  edges: number[];
  cum: number[];
  lo?: number;
  hi?: number;
  /**
   * Dates: the market says nothing about how late after its last deadline, so there's no outer edge above
   * it. `marketQuantile` is Infinity past the last edge and `marketCdfAt` stays at the last edge's value
   * (a lower bound) beyond it. One edge is enough, with `lo` (the day of the reading) below it.
   */
  openTop?: boolean;
}

/** Enough of a reading for a median and a band: two edges, or one with a date market's lower end. */
export const readable = (c: MarketCdf): boolean => c.edges.length >= (c.openTop && c.lo !== undefined ? 1 : 2);

/** The market's prices may add up to this far from 100% before an event is refused. */
export const BRACKET_SUM_RANGE: [number, number] = [0.8, 1.2];
/** Edges where the market is already this sure either way aren't scored ("live" edges are inside). */
export const LIVE_EDGE = 0.01;

/** Kalshi series whose answers come in steps their strikes don't show. */
export const SERIES_STEP: Record<string, number> = {
  KXFED: 0.25, FED: 0.25, KXFEDDECISION: 0.25,
  KXPAYROLLS: 1000, PAYROLLS: 1000,
  KXCPIYOY: 0.1, KXCPI: 0.1, KXCPICORE: 0.1, KXCPICOREYOY: 0.1, CPI: 0.1,
  KXGDP: 0.1, GDP: 0.1,
  KXU3: 0.1, U3: 0.1,
};

const tol = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

// ---------- Reading the ranges ----------

/** A Kalshi market's range from its strike fields, or undefined if it isn't a range market. */
export function kalshiInterval(m: { strike_type?: string; floor_strike?: number; cap_strike?: number }): Interval | undefined {
  const f = typeof m.floor_strike === "number" && Number.isFinite(m.floor_strike) ? m.floor_strike : undefined;
  const c = typeof m.cap_strike === "number" && Number.isFinite(m.cap_strike) ? m.cap_strike : undefined;
  switch ((m.strike_type ?? "").toLowerCase()) {
    case "greater": return f !== undefined ? { lo: f, loIncl: false, hiIncl: false } : undefined;
    case "greater_or_equal": return f !== undefined ? { lo: f, loIncl: true, hiIncl: false } : undefined;
    case "less": return c !== undefined ? { hi: c, hiIncl: false, loIncl: false } : undefined;
    case "less_or_equal": return c !== undefined ? { hi: c, hiIncl: true, loIncl: false } : undefined;
    case "between": return f !== undefined && c !== undefined && f <= c ? { lo: f, loIncl: true, hi: c, hiIncl: true } : undefined;
    default: return undefined;
  }
}

/** "%", "°F", "°C", "°", "$" in a range's title, or "". */
export function unitOf(title: string): string {
  if (/%/.test(title)) return "%";
  const deg = /°\s*([CF])?/i.exec(title);
  if (deg) return deg[1] ? `°${deg[1].toUpperCase()}` : "°";
  return /\$/.test(title) ? "$" : "";
}

const NUM = String.raw`[+-]?\$?\s*\d[\d,]*(?:\.\d+)?(?:\s*(?:bn|[kmbt])(?![a-z]))?\s*(?:%|°\s*[CF]?)?`;
const RANGE_RE = new RegExp(String.raw`^(${NUM})\s*(?:-|–|—|to)\s*(${NUM})$`, "i");
const SUFFIX_RE = /(bn|[kmbt])\s*(?:%|°\s*[CF]?)?\s*$/i;
const LESS = /^(?:<|under|below|less than)\s*(.+)$/i;
const LESS_EQ = /^(?:≤|<=|at most)\s*(.+)$/i;
const MORE = /^(?:>|over|above|more than|greater than)\s*(.+)$/i;
const MORE_EQ = /^(?:≥|>=|at least)\s*(.+)$/i;
const OR_LESS = /^(.+?)\s*(?:or|and)\s*(?:below|less|fewer|lower|under)$/i;
const OR_MORE = /^(.+?)\s*(?:\+|(?:or|and)\s*(?:more|above|higher|greater|over|up))$/i;

/** One bracket title as written on Polymarket. `dash` marks "X-Y", whose upper end depends on the event. */
export interface Bracket { iv: Interval; dash: boolean; unit: string }

/**
 * Reads a bracket title: `<X`, `>X`, `≤X`, `≥X`, `under/over X`, `X+`, `X or more|above|higher`,
 * `X or below|less|fewer|lower`, `X-Y` / `X–Y` / `X to Y` (negatives too), a single `X`, `Negative`;
 * numbers with commas, k / m / b, %, °C / °F, $; a parenthetical tail ignored ("1 (25 bps)").
 * Undefined for anything else.
 */
export function parseBracket(title: string): Bracket | undefined {
  const t = title.replace(/−/g, "-").replace(/\s*\([^)]*\)\s*$/, "").trim();
  if (!t) return undefined;
  const unit = unitOf(t);
  if (/^negative$/i.test(t)) return { iv: { hi: 0, hiIncl: false, loIncl: false }, dash: false, unit };
  const n = (s: string) => parseNumber(s.replace(/°\s*[CF]?/gi, "").replace(/\s+/g, " "));
  let m: RegExpExecArray | null;
  if ((m = LESS_EQ.exec(t))) { const x = n(m[1]); return x === undefined ? undefined : { iv: { hi: x, hiIncl: true, loIncl: false }, dash: false, unit }; }
  if ((m = LESS.exec(t))) { const x = n(m[1]); return x === undefined ? undefined : { iv: { hi: x, hiIncl: false, loIncl: false }, dash: false, unit }; }
  if ((m = MORE_EQ.exec(t))) { const x = n(m[1]); return x === undefined ? undefined : { iv: { lo: x, loIncl: true, hiIncl: false }, dash: false, unit }; }
  if ((m = MORE.exec(t))) { const x = n(m[1]); return x === undefined ? undefined : { iv: { lo: x, loIncl: false, hiIncl: false }, dash: false, unit }; }
  if ((m = OR_LESS.exec(t))) { const x = n(m[1]); return x === undefined ? undefined : { iv: { hi: x, hiIncl: true, loIncl: false }, dash: false, unit }; }
  if ((m = OR_MORE.exec(t))) { const x = n(m[1]); return x === undefined ? undefined : { iv: { lo: x, loIncl: true, hiIncl: false }, dash: false, unit }; }
  if ((m = RANGE_RE.exec(t))) {
    // "120–121k": a suffix on one end only applies to both.
    let a = m[1].trim(), b = m[2].trim();
    const sa = SUFFIX_RE.exec(a), sb = SUFFIX_RE.exec(b);
    if (sb && !sa) a = `${a}${sb[1]}`;
    if (sa && !sb) b = `${b}${sa[1]}`;
    const lo = n(a), hi = n(b);
    if (lo === undefined || hi === undefined || !(lo < hi)) return undefined;
    return { iv: { lo, loIncl: true, hi, hiIncl: true }, dash: true, unit };
  }
  const x = n(t);
  return x === undefined ? undefined : { iv: { lo: x, loIncl: true, hi: x, hiIncl: true }, dash: false, unit };
}

/**
 * The ranges of a Polymarket bracket event from its titles. "X-Y" ranges share their ends in some
 * events ("3.4-3.7%", "3.7-4.0%": a value on the line goes to the higher range, so each is [X, Y)) and
 * leave a step between them in others ("56-57°F", "58-59°F": both ends in). Told apart by whether any
 * two neighbours share an end. A message if a title can't be read or the units differ.
 */
export function polymarketIntervals(titles: string[]): { ivs: Interval[]; unit: string } | string {
  const bs: Bracket[] = [];
  for (const t of titles) {
    const b = parseBracket(t);
    if (!b) return `Can't read the range "${t}". Only events whose answers are number ranges can back a number forecast; use a multiple-choice forecast instead.`;
    bs.push(b);
  }
  const units = [...new Set(bs.map((b) => b.unit).filter(Boolean))];
  if (units.length > 1) return `The ranges use different units (${units.join(", ")}).`;
  const dashes = bs.filter((b) => b.dash).map((b) => b.iv).sort((a, b) => a.lo! - b.lo!);
  const shared = dashes.some((d, i) => i > 0 && tol(dashes[i - 1].hi!, d.lo!));
  const ivs = bs.map((b) => (b.dash && shared ? { ...b.iv, hiIncl: false } : b.iv));
  return { ivs, unit: units[0] ?? "" };
}

// ---------- Steps and edges ----------

/**
 * What answers are reported to, guessed from the ranges: the gap between neighbouring ranges that
 * both include their ends (56-57, 58-59 → 1; single values 9, 10, 11 → 1), else a known Kalshi
 * series, else the decimals of the bounds (3.0, 3.1 → 0.1), else 0 (continuous).
 */
export function guessStep(ivs: Interval[], series?: string): number {
  const known = series ? SERIES_STEP[series.toUpperCase()] : undefined;
  if (known !== undefined) return known;
  const closed = ivs.filter((iv) => iv.lo !== undefined && iv.hi !== undefined).sort((a, b) => a.lo! - b.lo!);
  const gaps: number[] = [];
  for (let i = 1; i < closed.length; i++) {
    const a = closed[i - 1], b = closed[i];
    if (a.hiIncl && b.loIncl) {
      const g = clean(b.lo! - a.hi!);
      if (g > 0) gaps.push(g);
    }
  }
  if (gaps.length) return Math.min(...gaps);
  if (closed.length && closed.every((iv) => !iv.hiIncl)) return 0; // shared ends: continuous
  const bounds = ivs.flatMap((iv) => [iv.lo, iv.hi]).filter((x): x is number => x !== undefined);
  if (!bounds.length) return 0;
  const dp = Math.max(...bounds.map((x) => stepDecimals(Math.abs(x))));
  return dp > 0 ? clean(10 ** -dp) : 1;
}

/** A range's ends as edges, halfway between possible answers. Open ends stay undefined. */
export function edgeInterval(iv: Interval, step: number): { lo?: number; hi?: number } {
  const h = step / 2;
  return {
    lo: iv.lo === undefined ? undefined : clean(iv.loIncl ? iv.lo - h : iv.lo + h),
    hi: iv.hi === undefined ? undefined : clean(iv.hiIncl ? iv.hi + h : iv.hi - h),
  };
}

/** The answers a range holds, as inclusive values: "above 73" with step 1 is 74 and up. */
export function valueRange(iv: Interval, step: number): { lo?: number; hi?: number } {
  return {
    lo: iv.lo === undefined ? undefined : clean(iv.loIncl || !(step > 0) ? iv.lo : iv.lo + step),
    hi: iv.hi === undefined ? undefined : clean(iv.hiIncl || !(step > 0) ? iv.hi : iv.hi - step),
  };
}

/** Pool-adjacent-violators: the closest non-decreasing sequence (equal weights). */
export function isotonic(ys: number[]): number[] {
  const blocks: { sum: number; n: number }[] = [];
  for (const y of ys) {
    blocks.push({ sum: y, n: 1 });
    while (blocks.length > 1) {
      const b = blocks[blocks.length - 1], a = blocks[blocks.length - 2];
      if (a.sum / a.n <= b.sum / b.n) break;
      blocks.splice(blocks.length - 2, 2, { sum: a.sum + b.sum, n: a.n + b.n });
    }
  }
  return blocks.flatMap((b) => new Array<number>(b.n).fill(b.sum / b.n));
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/**
 * The market's CDF with answers in `step`s, or why it can't have one. Brackets must cover the line
 * without gaps or overlaps (each end may be closed: the lowest and highest possible answers), and
 * their prices add up to within BRACKET_SUM_RANGE (then scaled to 1). A ladder's strikes are made
 * non-decreasing. Only markets still trading count.
 */
export function marketCdf(src: RangeSource, step: number): MarketCdf | string {
  const open = src.markets.filter((m) => m.state === "open");
  if (src.kind === "brackets") {
    if (open.length < 3) return "This event has fewer than three ranges still trading.";
    const bs = open.map((m) => ({ ...edgeInterval(m.iv, step), p: m.p ?? 0 }))
      .sort((a, b) => (a.lo ?? -Infinity) - (b.lo ?? -Infinity));
    for (let i = 1; i < bs.length; i++) {
      const a = bs[i - 1].hi, b = bs[i].lo;
      if (a === undefined || b === undefined || !tol(a, b)) {
        return step > 0 || a === undefined || b === undefined
          ? "The ranges don't fit together (a gap or an overlap), so they can't be read as one number. Check the step."
          : "The ranges don't fit together (a gap or an overlap). Set the step the answer is reported to (e.g. 1 for whole numbers).";
      }
    }
    const sum = bs.reduce((a, b) => a + b.p, 0);
    if (sum < BRACKET_SUM_RANGE[0] || sum > BRACKET_SUM_RANGE[1]) return `The market's prices for the ranges add up to ${pct(sum)}, too far from 100% to read.`;
    const edges: number[] = [], cum: number[] = [];
    let run = 0;
    for (let i = 0; i < bs.length - 1; i++) {
      run += bs[i].p / sum;
      edges.push(bs[i].hi!);
      cum.push(Math.min(1, clean(run)));
    }
    const first = bs[0].lo, last = bs[bs.length - 1].hi;
    return { edges, cum, ...(first !== undefined ? { lo: first } : {}), ...(last !== undefined ? { hi: last } : {}) };
  }
  const pts: { e: number; c: number }[] = [];
  for (const m of open) {
    if (m.p === undefined) continue;
    const ei = edgeInterval(m.iv, step);
    if (ei.lo !== undefined && ei.hi !== undefined) return "This event mixes ranges with thresholds, so it can't be read as one number.";
    if (ei.lo !== undefined) pts.push({ e: ei.lo, c: 1 - m.p });
    else if (ei.hi !== undefined) pts.push({ e: ei.hi, c: m.p });
  }
  pts.sort((a, b) => a.e - b.e);
  const merged: { e: number; c: number; n: number }[] = [];
  for (const p of pts) {
    const last = merged[merged.length - 1];
    if (last && tol(last.e, p.e)) { last.c += p.c; last.n++; } else merged.push({ ...p, n: 1 });
  }
  if (src.dates) {
    if (!merged.length) return "None of this event's deadlines are still trading.";
    const cum = isotonic(merged.map((m) => m.c / m.n)).map((c) => clean(Math.min(1, Math.max(0, c))));
    const edges = merged.map((m) => m.e);
    return { edges, cum, lo: dateFloor(src.dates.today, edges), openTop: true };
  }
  if (merged.length < 2) return "This event has fewer than two thresholds still trading.";
  const cum = isotonic(merged.map((m) => m.c / m.n)).map((c) => clean(Math.min(1, Math.max(0, c))));
  return { edges: merged.map((m) => m.e), cum };
}

/**
 * A date market's lower end: the day it was read (from half a day before it), kept below its first
 * deadline (which can be today, or, ahead of New York, look like yesterday).
 */
export const dateFloor = (today: number, edges: number[]): number => Math.min(today - 0.5, edges[0] - 1);

/** The edges where the market isn't already all but certain (LIVE_EDGE ≤ P ≤ 1 − LIVE_EDGE). A date market keeps its lower end and open top. */
export function liveEdges(c: MarketCdf): MarketCdf {
  const keep = c.cum.map((x) => x >= LIVE_EDGE - 1e-12 && x <= 1 - LIVE_EDGE + 1e-12);
  const out: MarketCdf = { edges: c.edges.filter((_, i) => keep[i]), cum: c.cum.filter((_, i) => keep[i]) };
  if (c.openTop) {
    out.openTop = true;
    if (c.lo !== undefined && out.edges.length) out.lo = Math.min(c.lo, out.edges[0] - 1);
  }
  return out;
}

/** The outer edges below the first and above the last: closed ends, else as wide as the neighbouring range. */
function outer(c: MarketCdf): [number, number] {
  const e = c.edges, n = e.length;
  return [c.lo ?? e[0] - (e[1] - e[0]), c.openTop ? Infinity : c.hi ?? e[n - 1] + (e[n - 1] - e[n - 2])];
}

/**
 * The market's value at probability p: linear inside each range, including the outer ones (from a
 * closed end, or a range as wide as its neighbour). Needs a `readable` CDF. Infinity past a date
 * market's last deadline.
 */
export function marketQuantile(c: MarketCdf, p: number): number {
  const e = [outer(c)[0], ...c.edges, outer(c)[1]], cum = [0, ...c.cum, 1];
  const q = Math.min(1, Math.max(0, p));
  let i = 0;
  while (i < e.length - 2 && cum[i + 1] < q) i++;
  const span = cum[i + 1] - cum[i];
  return clean(span > 0 ? e[i] + ((e[i + 1] - e[i]) * (q - cum[i])) / span : e[i]);
}

/** The market's CDF at any x, linear between its edges as marketQuantile; 0 below the outer edge, 1 above. */
export function marketCdfAt(c: MarketCdf, x: number): number {
  const e = [outer(c)[0], ...c.edges, outer(c)[1]], cum = [0, ...c.cum, 1];
  if (x <= e[0]) return 0;
  if (x >= e[e.length - 1]) return 1;
  let i = 0;
  while (e[i + 1] < x) i++;
  return cum[i] + ((cum[i + 1] - cum[i]) * (x - e[i])) / (e[i + 1] - e[i]);
}

// ---------- Resolution ----------

export type RangeResolution = NumericResult | { void: true } | null;

/**
 * Has the event settled, and on what? Kalshi's exact value when it has one. Otherwise brackets: the
 * range that settled YES (one step wide pins the value); a ladder: what its settled strikes say
 * between them. Void if every market was voided. Null while open, or if the settlements disagree.
 */
export function rangeResolution(src: RangeSource, step: number): RangeResolution {
  const ms = src.markets;
  if (!ms.length || ms.some((m) => m.state === "open")) return null;
  if (src.value !== undefined && Number.isFinite(src.value)) return { value: src.value };
  if (ms.every((m) => m.state === "void")) return { void: true };
  const pin = (r: { lo?: number; hi?: number }): NumericResult =>
    r.lo !== undefined && r.hi !== undefined && tol(r.lo, r.hi) ? { value: r.lo } : r;
  if (src.kind === "brackets") {
    const yes = ms.filter((m) => m.state === "yes");
    return yes.length === 1 ? pin(valueRange(yes[0].iv, step)) : null;
  }
  // Ladder: each settled strike bounds the answer from one side.
  let lo = -Infinity, hi = Infinity;
  for (const m of ms) {
    if (m.state !== "yes" && m.state !== "no") continue;
    const v = valueRange(m.iv, step);
    const above = m.iv.hi === undefined; // "above k": the answer is ≥ v.lo if YES, < v.lo if NO
    const bound = above ? v.lo! : v.hi!;
    const below = (x: number) => (step > 0 ? clean(x - step) : x);
    const over = (x: number) => (step > 0 ? clean(x + step) : x);
    if (above === (m.state === "yes")) lo = Math.max(lo, above ? bound : over(bound));
    else hi = Math.min(hi, above ? below(bound) : bound);
  }
  if (lo > hi) return null;
  return pin({ lo: Number.isFinite(lo) ? lo : undefined, hi: Number.isFinite(hi) ? hi : undefined });
}

/** "Kalshi event: CPI YoY in November · 21 thresholds · ends 2026-12-10". */
export function describeRange(src: RangeSource, provider: string): string {
  const n = src.markets.filter((m) => m.state === "open").length;
  const what = src.kind === "ladder" ? "threshold" : "range";
  return `${provider} event: ${src.title} · ${n} ${what}${n === 1 ? "" : "s"} trading${src.endDate ? ` · ends ${src.endDate}` : ""}`;
}
