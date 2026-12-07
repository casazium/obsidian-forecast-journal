import { Forecast } from "./schema";

/** Brier score: (p - outcome)^2. 0 is perfect, 0.25 is a coin flip at 50%, lower is better. */
export const brier = (p: number, yes: boolean) => (p - (yes ? 1 : 0)) ** 2;

/** Probabilities are clamped to this range for the log score, so one 0% or 100% miss can't score infinity. */
export const LOG_CLAMP = 0.01;

/**
 * Log score as a loss: -ln(probability you gave to what happened). 0 is perfect, ln 2 ≈ 0.693 is
 * always saying 50%, lower is better. Clamped to [1%, 99%], so the worst possible is about 4.6.
 */
export const logLoss = (p: number, yes: boolean) => {
  const q = Math.min(1 - LOG_CLAMP, Math.max(LOG_CLAMP, p));
  return -Math.log(yes ? q : 1 - q);
};

/** Brier score of always saying 50%. */
export const CHANCE_BRIER = 0.25;
/** Log loss of always saying 50%. */
export const CHANCE_LOG = Math.LN2;

/**
 * Skill score: 1 - yours / reference. +0.2 means 20% lower (better) than the reference, 0 the same,
 * negative worse. Undefined when the reference is a perfect 0 (no room to beat it).
 */
export const skill = (yours: number | undefined, reference: number | undefined): number | undefined =>
  yours === undefined || reference === undefined || reference <= 0 ? undefined : 1 - yours / reference;

export type ScoringMode = "time" | "latest";

export interface TimeWeighted {
  /** Time-weighted mean Brier for you. */
  you: number;
  /** Same intervals for the market price you recorded alongside; undefined if any point lacks one. */
  market?: number;
  /** Time-weighted mean log loss for you, and for the market on the same intervals. */
  logYou: number;
  logMarket?: number;
  /** Time-weighted mean of your probability (used for calibration in "time" mode). */
  meanP: number;
  /** How many forecast points contributed. */
  points: number;
}

/**
 * Each committed (you, market) pair is held from when you made it until your next update, the
 * last one until resolution. Scores are averaged over that time, so a late correction only counts
 * for the time it was in force, and the market is judged on exactly the same intervals.
 */
export function timeWeighted(f: Forecast, yes: boolean): TimeWeighted {
  const h = [...f.history].sort((a, b) => a.t - b.t);
  const lastT = h[h.length - 1].t;
  const end = Math.max(f.resolvedAt ?? lastT, lastT);
  const weights = h.map((pt, i) => Math.max(0, (i + 1 < h.length ? h[i + 1].t : end) - pt.t));
  const total = weights.reduce((a, b) => a + b, 0);
  // Zero total duration (e.g. created and resolved in the same minute): fall back to the latest point.
  const w = total > 0 ? weights.map((x) => x / total) : h.map((_, i) => (i === h.length - 1 ? 1 : 0));
  const sum = (fn: (i: number) => number) => w.reduce((acc, wi, i) => acc + wi * fn(i), 0);
  const allMarket = h.every((pt) => pt.m !== undefined);
  return {
    you: sum((i) => brier(h[i].p, yes)),
    market: allMarket ? sum((i) => brier(h[i].m!, yes)) : undefined,
    logYou: sum((i) => logLoss(h[i].p, yes)),
    logMarket: allMarket ? sum((i) => logLoss(h[i].m!, yes)) : undefined,
    meanP: sum((i) => h[i].p),
    points: h.length,
  };
}

export interface ScoredForecast {
  f: Forecast;
  yes: boolean;
  /** Score under the active mode. */
  you: number;
  market?: number;
  /** Log loss under the active mode. */
  logYou: number;
  logMarket?: number;
  /** Probability used for calibration under the active mode. */
  p: number;
  latest: { you: number; market?: number; logYou: number; logMarket?: number };
  time: TimeWeighted;
}

export interface CalibrationBin {
  lo: number;
  hi: number;
  n: number;
  meanForecast: number;
  hitRate: number;
  /** 95% Wilson interval for the true hit rate, given n forecasts in the bin. */
  ciLo: number;
  ciHi: number;
}

/** Bins with fewer forecasts than this are drawn faded: their hit rate is mostly noise. */
export const SPARSE_BIN = 5;

/**
 * Wilson score interval for a binomial proportion (95% by default). Unlike the plain ±1.96·SE
 * interval it stays inside [0, 1] and behaves sensibly at 0/n and n/n, which small bins hit often.
 */
export function wilson(hits: number, n: number, z = 1.96): { lo: number; hi: number } {
  if (n <= 0) return { lo: 0, hi: 1 };
  const p = hits / n, z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { lo: Math.max(0, center - half), hi: Math.min(1, center + half) };
}

export interface TopicRow {
  topic: string;
  n: number;
  you: number;
  vsMarketN: number;
  youVsMarket?: number;
  market?: number;
}

/**
 * Murphy's decomposition of the Brier score of your calibration probabilities (the latest, or the
 * time-weighted mean, per the scoring mode), over the calibration bins:
 *
 *   Brier ≈ reliability − resolution + uncertainty
 *
 * - reliability (calibration error, lower is better): how far each bin's average forecast is from how
 *   often those things happened;
 * - resolution (discrimination, higher is better): how far each bin's hit rate is from the overall
 *   base rate, i.e. how well you separate what happens from what doesn't;
 * - uncertainty (difficulty): base rate × (1 − base rate), the Brier of always forecasting the base rate.
 *
 * Exact when every forecast in a bin is the same number; otherwise off by the spread within bins,
 * which is reported as `withinBin` so the parts add up to `brier`.
 */
export interface Breakdown {
  n: number;
  baseRate: number;
  reliability: number;
  resolution: number;
  uncertainty: number;
  /** Mean Brier of the calibration probabilities (not time-weighted). */
  brier: number;
  /** brier − (reliability − resolution + uncertainty): the within-bin spread term. */
  withinBin: number;
}

export function breakdown(scored: ScoredForecast[], bins: CalibrationBin[]): Breakdown | undefined {
  const n = scored.length;
  if (!n) return undefined;
  const baseRate = scored.filter((s) => s.yes).length / n;
  const reliability = bins.reduce((a, b) => a + b.n * (b.meanForecast - b.hitRate) ** 2, 0) / n;
  const resolution = bins.reduce((a, b) => a + b.n * (b.hitRate - baseRate) ** 2, 0) / n;
  const uncertainty = baseRate * (1 - baseRate);
  const brierP = scored.reduce((a, s) => a + brier(s.p, s.yes), 0) / n;
  return { n, baseRate, reliability, resolution, uncertainty, brier: brierP, withinBin: brierP - (reliability - resolution + uncertainty) };
}

export interface Summary {
  mode: ScoringMode;
  open: number;
  resolved: number;
  voided: number;
  youAll?: number;
  h2hN: number;
  youH2H?: number;
  marketH2H?: number;
  /** marketH2H - youH2H: positive means you beat the market. */
  edge?: number;
  /** 1 − youH2H / marketH2H: positive means you beat the market (Brier). */
  skillVsMarket?: number;
  /** 1 − youAll / 0.25: positive means better than always saying 50% (Brier). */
  skillVsChance?: number;
  /** Mean log loss, over all resolved and head-to-head. */
  logAll?: number;
  logH2H?: number;
  marketLogH2H?: number;
  breakdown?: Breakdown;
  wins: number;
  losses: number;
  bins: CalibrationBin[];
  topics: TopicRow[];
  scored: ScoredForecast[];
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined);

export function scoreOne(f: Forecast, mode: ScoringMode): ScoredForecast | null {
  if (f.status !== "resolved" || !f.result) return null;
  const yes = f.result === "yes";
  const m = f.marketP;
  const latest = {
    you: brier(f.forecast, yes), market: m !== undefined ? brier(m, yes) : undefined,
    logYou: logLoss(f.forecast, yes), logMarket: m !== undefined ? logLoss(m, yes) : undefined,
  };
  const time = timeWeighted(f, yes);
  const active = mode === "time"
    ? { you: time.you, market: time.market, logYou: time.logYou, logMarket: time.logMarket, p: time.meanP }
    : { ...latest, p: f.forecast };
  return { f, yes, latest, time, ...active };
}

export function summarize(all: Forecast[], mode: ScoringMode = "time", binCount = 10): Summary {
  const scored = all.map((f) => scoreOne(f, mode)).filter((s): s is ScoredForecast => !!s);
  const h2h = scored.filter((s) => s.market !== undefined);
  const youH2H = mean(h2h.map((s) => s.you));
  const marketH2H = mean(h2h.map((s) => s.market!));
  const EPS = 1e-9;

  const bins: CalibrationBin[] = [];
  for (let i = 0; i < binCount; i++) {
    const lo = i / binCount, hi = (i + 1) / binCount;
    const inBin = scored.filter((s) => s.p >= lo && (i === binCount - 1 ? s.p <= hi : s.p < hi));
    if (!inBin.length) continue;
    const hits = inBin.filter((s) => s.yes).length;
    const ci = wilson(hits, inBin.length);
    bins.push({ lo, hi, n: inBin.length, meanForecast: mean(inBin.map((s) => s.p))!, hitRate: hits / inBin.length, ciLo: ci.lo, ciHi: ci.hi });
  }

  const byTopic = new Map<string, ScoredForecast[]>();
  for (const s of scored) {
    const t = s.f.topic ?? "(no topic)";
    byTopic.set(t, [...(byTopic.get(t) ?? []), s]);
  }
  const topics: TopicRow[] = [...byTopic.entries()].map(([topic, ss]) => {
    const h = ss.filter((s) => s.market !== undefined);
    return { topic, n: ss.length, you: mean(ss.map((s) => s.you))!, vsMarketN: h.length, youVsMarket: mean(h.map((s) => s.you)), market: mean(h.map((s) => s.market!)) };
  }).sort((a, b) => b.n - a.n || a.topic.localeCompare(b.topic));

  const youAll = mean(scored.map((s) => s.you));
  return {
    mode,
    open: all.filter((f) => f.status === "open").length,
    resolved: scored.length,
    voided: all.filter((f) => f.status === "void").length,
    youAll,
    h2hN: h2h.length,
    youH2H,
    marketH2H,
    edge: youH2H !== undefined && marketH2H !== undefined ? marketH2H - youH2H : undefined,
    skillVsMarket: skill(youH2H, marketH2H),
    skillVsChance: skill(youAll, CHANCE_BRIER),
    logAll: mean(scored.map((s) => s.logYou)),
    logH2H: mean(h2h.map((s) => s.logYou)),
    marketLogH2H: mean(h2h.map((s) => s.logMarket!)),
    breakdown: breakdown(scored, bins),
    wins: h2h.filter((s) => s.you < s.market! - EPS).length,
    losses: h2h.filter((s) => s.you > s.market! + EPS).length,
    bins,
    topics,
    scored,
  };
}
