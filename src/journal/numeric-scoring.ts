import { Dist, NumericResult, cdf, central, extendEdges, inRange, pit, pitHistogram, quantile, rps } from "./numeric";
import { MarketCdf, marketCdfAt, readable } from "./numeric-markets";
import { NumericForecast, NumericPoint, distOf, numericLinkPoint, ownNumericPoints } from "./numeric-note";
import { ScoringMode, wilson } from "./scoring";

/**
 * Scores for numeric forecasts. They're kept apart from the Brier scores of yes/no and multiple-choice
 * questions: against the market by ranked probability score (RPS) at the market's own edges (carried on past
 * its ends when you or the answer are beyond them), and your ranges by how often they held the answer (coverage) and where in them it fell (PIT).
 */

const DAY = 86_400_000;
const EPS = 1e-9;

/** How much of your forecast's time each point stood for, as weights summing to 1 (the last point alone if no time passed). */
function weights(f: NumericForecast, h: NumericPoint[]): number[] {
  const lastT = h[h.length - 1].t;
  const end = Math.max(f.resolvedAt ?? lastT, lastT);
  const w = h.map((pt, i) => Math.max(0, (i + 1 < h.length ? h[i + 1].t : end) - pt.t));
  const total = w.reduce((a, b) => a + b, 0);
  return total > 0 ? w.map((x) => x / total) : h.map((_, i) => (i === h.length - 1 ? 1 : 0));
}

/**
 * RPS of you and the market against the answer: at the market's edges, carried on past its ends at its
 * usual spacing out to your 10% and 90% points and the answer (see `extendEdges`), so a forecast far off
 * is scored for how far off it is. Past its ends the market's chance stays what it gave at its end edge.
 * Undefined without a market reading or when the answer decides no edge.
 */
export function marketRps(d: Dist, mkt: { edges: number[]; cum: number[] }, r: NumericResult): { you: number; market: number } | undefined {
  const n = mkt.edges.length;
  if (!n) return undefined;
  const known = "value" in r ? [r.value] : [r.lo, r.hi].filter((x): x is number => x !== undefined);
  const lo = Math.min(quantile(d, 0.1), ...known), hi = Math.max(quantile(d, 0.9), ...known);
  const edges = extendEdges(mkt.edges, lo, hi, { min: d.min, max: d.max });
  const cum = new Map(mkt.edges.map((e, i) => [e, mkt.cum[i]]));
  const M = (e: number) => cum.get(e) ?? (e < mkt.edges[0] ? mkt.cum[0] : mkt.cum[n - 1]);
  const you = rps((e) => cdf(d, e), edges, r);
  const market = rps(M, edges, r);
  return you === undefined || market === undefined ? undefined : { you, market };
}

/** RPS of you and the market at one point (see `marketRps`); undefined without a market reading. */
export function pointRps(f: NumericForecast, pt: NumericPoint, r: NumericResult): { you: number; market: number } | undefined {
  if (!pt.mkt?.edges.length) return undefined;
  return marketRps(distOf(f, pt.qs, pt.t), pt.mkt, r);
}

export interface NumericScore {
  f: NumericForecast;
  result: NumericResult;
  /** Where the answer fell in your latest distribution. */
  pit?: number;
  /** Your 80% and 50% ranges held the answer: 1 / 0 for your latest, or the share of the time they did. Undefined when a range result straddles them. */
  in80?: number;
  in50?: number;
  /** RPS against the market, under the active mode, over the time it had a reading. */
  you?: number;
  market?: number;
  latest: { you?: number; market?: number; in80?: number; in50?: number };
  /** How many forecasts you made (the point written when it was linked later isn't one). */
  points: number;
  /** ms: when the market's time starts, if it was linked after the forecast was made (you're compared with it from then). */
  marketFrom?: number;
  /** First made too close to resolution to count in your coverage (see `isLate`). Set by `summarizeNumeric`. */
  late: boolean;
  /** Linked to its market too close to resolution (see `linkedLateNumeric`). Set by `summarizeNumeric`. */
  linkedLate: boolean;
}

const as01 = (b: boolean | undefined) => (b === undefined ? undefined : b ? 1 : 0);

/** Time-weighted mean of `fn` over the points where it's defined (their weights rescaled); undefined if none. */
function weighted(w: number[], vals: (number | undefined)[]): number | undefined {
  let sum = 0, tot = 0;
  vals.forEach((v, i) => { if (v !== undefined) { sum += w[i] * v; tot += w[i]; } });
  if (tot > 0) return sum / tot;
  // No time on any defined point (all on the same minute): the latest defined one.
  for (let i = vals.length - 1; i >= 0; i--) if (vals[i] !== undefined) return vals[i];
  return undefined;
}

export function scoreNumeric(f: NumericForecast, mode: ScoringMode): NumericScore | null {
  if (f.status !== "resolved" || !f.result) return null;
  const r = f.result;
  const h = [...f.history].sort((a, b) => a.t - b.t);
  const w = weights(f, h);
  const [l80, h80] = central(0.8), [l50, h50] = central(0.5);
  const cover = (pt: NumericPoint, lo: number, hi: number) => as01(inRange(distOf(f, pt.qs, pt.t), r, lo, hi));
  const last = h[h.length - 1];
  const lastRps = pointRps(f, last, r);
  const latest = { you: lastRps?.you, market: lastRps?.market, in80: cover({ t: last.t, qs: f.qs }, l80, h80), in50: cover({ t: last.t, qs: f.qs }, l50, h50) };
  let active = latest;
  if (mode === "time") {
    const rs = h.map((pt) => pointRps(f, pt, r));
    const withMarket = rs.map((x) => x !== undefined);
    const anyMarket = withMarket.some(Boolean);
    active = {
      you: anyMarket ? weighted(w, rs.map((x) => x?.you)) : undefined,
      market: anyMarket ? weighted(w, rs.map((x) => x?.market)) : undefined,
      in80: weighted(w, h.map((pt) => cover(pt, l80, h80))),
      in50: weighted(w, h.map((pt) => cover(pt, l50, h50))),
    };
  }
  return {
    f, result: r, pit: pit(distOf(f, f.qs, last.t), r),
    in80: active.in80, in50: active.in50,
    ...(active.you !== undefined && active.market !== undefined ? { you: active.you, market: active.market } : {}),
    latest, points: ownNumericPoints(f, h).length,
    ...(numericLinkPoint(f, h) >= 0 ? { marketFrom: f.linkedAt } : {}),
    late: false, linkedLate: false,
  };
}

/** First made less than `lateDays` days before it resolved (0 or less turns the check off). */
export function isLateNumeric(f: NumericForecast, lateDays: number): boolean {
  if (!(lateDays > 0) || f.resolvedAt === undefined || !f.history.length) return false;
  return f.resolvedAt - Math.min(...f.history.map((h) => h.t)) < lateDays * DAY;
}

/** Linked to its market less than `lateDays` days before it resolved (0 or less turns the check off). */
export function linkedLateNumeric(f: NumericForecast, lateDays: number): boolean {
  return lateDays > 0 && f.linkedAt !== undefined && f.resolvedAt !== undefined && f.resolvedAt - f.linkedAt < lateDays * DAY;
}

export interface Coverage {
  /** Answers inside the range (fractional in time mode), out of n. */
  hits: number;
  n: number;
  /** The share, and its 95% interval; undefined with nothing to count. */
  rate?: number;
  lo?: number;
  hi?: number;
}

export function coverage(vals: (number | undefined)[]): Coverage {
  const xs = vals.filter((v): v is number => v !== undefined);
  const hits = xs.reduce((a, b) => a + b, 0);
  if (!xs.length) return { hits: 0, n: 0 };
  const ci = wilson(hits, xs.length);
  return { hits, n: xs.length, rate: hits / xs.length, lo: ci.lo, hi: ci.hi };
}

export interface NumericSummary {
  open: number;
  resolved: number;
  voided: number;
  excluded: number;
  late: number;
  /** Linked to their market too close to resolution (still counted against it, as for yes/no). */
  linkedLate: number;
  scored: NumericScore[];
  /** Your 80% and 50% ranges: how often they held the answer (should be about 80% and 50%). Late ones left out. */
  cover80: Coverage;
  cover50: Coverage;
  /**
   * Resolved on time but left out of the 80% coverage: the answer is only known as a range that straddles
   * your range's edge (typically a date forecast resolved "not by …").
   */
  undetermined: number;
  /** Where answers fell in your distributions, in 5 bins (a flat histogram is well calibrated). */
  pits: number[];
  pitBins: number[];
  /** Against the market (late ones included, as for yes/no). */
  h2hN: number;
  you?: number;
  market?: number;
  /** market − you: positive means you beat it. */
  edge?: number;
  wins: number;
  losses: number;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined);

export function summarizeNumeric(everything: NumericForecast[], mode: ScoringMode = "time", lateDays = 0): NumericSummary {
  const all = everything.filter((f) => !f.excluded);
  const scored = all.map((f) => scoreNumeric(f, mode)).filter((s): s is NumericScore => !!s);
  for (const s of scored) { s.late = isLateNumeric(s.f, lateDays); s.linkedLate = linkedLateNumeric(s.f, lateDays); }
  const onTime = scored.filter((s) => !s.late);
  const h2h = scored.filter((s) => s.market !== undefined);
  const you = mean(h2h.map((s) => s.you!)), market = mean(h2h.map((s) => s.market!));
  const pits = onTime.map((s) => s.pit).filter((p): p is number => p !== undefined);
  return {
    open: everything.filter((f) => f.status === "open").length,
    resolved: scored.length,
    voided: everything.filter((f) => f.status === "void").length,
    excluded: everything.length - all.length,
    late: scored.length - onTime.length,
    linkedLate: scored.filter((s) => s.linkedLate).length,
    scored,
    cover80: coverage(onTime.map((s) => s.in80)),
    undetermined: onTime.filter((s) => s.in80 === undefined).length,
    cover50: coverage(onTime.map((s) => s.in50)),
    pits,
    pitBins: pitHistogram(pits, 5),
    h2hN: h2h.length,
    you, market,
    edge: you !== undefined && market !== undefined ? market - you : undefined,
    wins: h2h.filter((s) => s.you! < s.market! - EPS).length,
    losses: h2h.filter((s) => s.you! > s.market! + EPS).length,
  };
}

/**
 * The market's chance that the answer lands in your 80% range (for "the market moved" reminders). For a
 * date market whose deadlines end inside your range, its chance up to the last deadline.
 */
export function marketInRange(f: NumericForecast, c: MarketCdf, qs: number[] = f.qs): number | undefined {
  if (!readable(c)) return undefined;
  const h = f.step / 2;
  return marketCdfAt(c, qs[qs.length - 1] + h) - marketCdfAt(c, qs[0] - h);
}
