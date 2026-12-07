import { HistoryPoint } from "./history";
import { Forecast } from "./schema";

/** Brier score: (p - outcome)^2. 0 is perfect, 0.25 is a coin flip at 50%, lower is better. */
export const brier = (p: number, yes: boolean) => (p - (yes ? 1 : 0)) ** 2;

/**
 * Multiple-choice Brier: ½ · Σ (p_i − o_i)² over the options, where o is 1 for the option that won.
 * Halved so it's on the same 0–1 scale as the yes/no Brier above (with two options they're equal), and
 * the two can be averaged together. Spreading evenly over n options scores ½(1 − 1/n).
 */
export const mcBrier = (ps: number[], winner: number) => ps.reduce((a, p, i) => a + (p - (i === winner ? 1 : 0)) ** 2, 0) / 2;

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

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined);

/**
 * Scores of one history point once the forecast has resolved: yes/no by `yes`, multiple choice by the
 * forecast's winning option (the market's too, when the point has its probability for each option).
 */
function pointScores(f: Forecast, pt: HistoryPoint, yes: boolean) {
  if (f.options && pt.ps && f.winner !== undefined) {
    const w = f.winner, ms = pt.ms?.length === pt.ps.length ? pt.ms : undefined;
    return {
      you: mcBrier(pt.ps, w), log: logLoss(pt.ps[w], true),
      market: ms ? mcBrier(ms, w) : undefined, marketLog: ms ? logLoss(ms[w], true) : undefined,
    };
  }
  return {
    you: brier(pt.p, yes), log: logLoss(pt.p, yes),
    market: pt.m !== undefined ? brier(pt.m, yes) : undefined, marketLog: pt.m !== undefined ? logLoss(pt.m, yes) : undefined,
  };
}

/** A (probability, happened) pair for calibration: a yes/no forecast is one, each option of a multiple-choice one another. */
export interface CalPair { p: number; yes: boolean }

export interface TimeWeighted {
  /** Time-weighted mean Brier for you, over the forecast's whole life. */
  you: number;
  /**
   * The market's, over the time it was linked (all of it, unless it was linked later); undefined if any
   * point in that time lacks a market price.
   */
  market?: number;
  /** Time-weighted mean log loss for you (whole life), and for the market (as `market`). */
  logYou: number;
  logMarket?: number;
  /** Yours over the same time as the market's, for the head-to-head; set when `market` is. */
  youVsMarket?: number;
  logYouVsMarket?: number;
  /** Your mean probability over that same time (of YES, or of the option that won), and the market's. */
  meanPVsMarket?: number;
  meanMarketP?: number;
  /** ms: when the market's time starts, if it was linked after the forecast was made. */
  marketFrom?: number;
  /** Time-weighted mean of your probability (used for calibration in "time" mode); multiple choice: of the winner's. */
  meanP: number;
  /** Multiple choice: time-weighted mean of each option's probability. */
  meanPs?: number[];
  /** How many forecasts you made (the point written when it was linked later isn't one). */
  points: number;
}

/** The point has a market price (for multiple choice, one per option). */
const hasMarket = (f: Forecast, pt: HistoryPoint) => (f.options ? !!pt.ps && pt.ms?.length === pt.ps.length : pt.m !== undefined);

/**
 * Index (into history sorted by time) of the first point the market is compared from: 0, unless the
 * forecast was linked later (`linkedAt`), when it's the point written at the link. Points at the link's
 * minute without a market price (an update made the same minute, just before) are skipped. Past the end
 * when no point is that late, so the market isn't compared at all.
 */
export function marketStart(f: Forecast, h: HistoryPoint[]): number {
  if (f.linkedAt === undefined) return 0;
  let s = h.findIndex((pt) => pt.t >= f.linkedAt!);
  if (s < 0) return h.length;
  while (s < h.length - 1 && h[s].t === f.linkedAt && !hasMarket(f, h[s])) s++;
  return s;
}

/** The point written when the forecast was linked later: not a forecast you made. */
export const isLinkPoint = (f: Forecast, h: HistoryPoint[], i: number) => i > 0 && f.linkedAt !== undefined && h[i].t === f.linkedAt && i === marketStart(f, h);

/** Your forecasts, oldest first, without the point written when it was linked later. */
export function ownPoints(f: Forecast): HistoryPoint[] {
  const h = [...f.history].sort((a, b) => a.t - b.t);
  return h.filter((_, i) => !isLinkPoint(f, h, i));
}

/**
 * Each committed (you, market) pair is held from when you made it until your next update, the
 * last one until resolution. Scores are averaged over that time, so a late correction only counts
 * for the time it was in force, and the market is judged on exactly the same intervals.
 */
export function timeWeighted(f: Forecast, yes = false): TimeWeighted {
  const h = [...f.history].sort((a, b) => a.t - b.t);
  const lastT = h[h.length - 1].t;
  const end = Math.max(f.resolvedAt ?? lastT, lastT);
  const weights = h.map((pt, i) => Math.max(0, (i + 1 < h.length ? h[i + 1].t : end) - pt.t));
  const total = weights.reduce((a, b) => a + b, 0);
  // Zero total duration (e.g. created and resolved in the same minute): fall back to the latest point.
  const w = total > 0 ? weights.map((x) => x / total) : h.map((_, i) => (i === h.length - 1 ? 1 : 0));
  const sum = (fn: (i: number) => number) => w.reduce((acc, wi, i) => acc + wi * fn(i), 0);
  const sc = h.map((pt) => pointScores(f, pt, yes));
  const multi = f.options && f.winner !== undefined && h.every((pt) => pt.ps);
  const pOf = (i: number) => (multi ? h[i].ps![f.winner!] : h[i].p);
  // The market's time: from `marketStart`, weighted the same way, and you over exactly that time too.
  const s = marketStart(f, h);
  const marketOk = s < h.length && sc.slice(s).every((x) => x.market !== undefined);
  const ws = weights.map((x, i) => (i < s ? 0 : x));
  const wsTotal = ws.reduce((a, b) => a + b, 0);
  const wm = wsTotal > 0 ? ws.map((x) => x / wsTotal) : h.map((_, i) => (i === h.length - 1 ? 1 : 0));
  const sumM = (fn: (i: number) => number) => wm.reduce((acc, wi, i) => acc + (wi ? wi * fn(i) : 0), 0);
  return {
    you: sum((i) => sc[i].you),
    market: marketOk ? sumM((i) => sc[i].market!) : undefined,
    logYou: sum((i) => sc[i].log),
    logMarket: marketOk ? sumM((i) => sc[i].marketLog!) : undefined,
    ...(marketOk ? {
      youVsMarket: sumM((i) => sc[i].you), logYouVsMarket: sumM((i) => sc[i].log), meanPVsMarket: sumM(pOf),
      meanMarketP: sumM((i) => (multi ? h[i].ms![f.winner!] : h[i].m!)),
    } : {}),
    ...(marketOk && s > 0 ? { marketFrom: h[s].t } : {}),
    meanP: sum(pOf),
    ...(multi ? { meanPs: f.options!.map((_, k) => sum((i) => h[i].ps![k])) } : {}),
    points: h.length - (h.some((_, i) => isLinkPoint(f, h, i)) ? 1 : 0),
  };
}

export interface ScoredForecast {
  f: Forecast;
  /** Yes/no: whether it resolved YES. Multiple choice: always false (see `outcome`). */
  yes: boolean;
  /** "Yes" / "No", or the winning option. */
  outcome: string;
  /** Calibration pairs under the active mode: one for yes/no, one per option for multiple choice. */
  pairs: CalPair[];
  /** Score under the active mode. */
  you: number;
  market?: number;
  /** Log loss under the active mode. */
  logYou: number;
  logMarket?: number;
  /**
   * Yours over the same time as `market` (set when it is): what's compared with the market. The same as
   * `you` unless the forecast was linked to its market after it was made.
   */
  youVsMarket?: number;
  logYouVsMarket?: number;
  /** Your probability under the active mode: of YES, or of the option that won. */
  p: number;
  latest: { you: number; market?: number; logYou: number; logMarket?: number };
  time: TimeWeighted;
  /** First made too close to resolution to count in your absolute scores (see `isLate`). Set by `summarize`. */
  late: boolean;
  /** Linked to its market too close to resolution (see `linkedLate`). Set by `summarize`. */
  linkedLate: boolean;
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

/** Equal-width calibration bins over [0, 1] (the last one includes 1); empty bins are left out. */
export function calibrationBins(pairs: CalPair[], binCount = 10): CalibrationBin[] {
  const bins: CalibrationBin[] = [];
  for (let i = 0; i < binCount; i++) {
    const lo = i / binCount, hi = (i + 1) / binCount;
    const inBin = pairs.filter((s) => s.p >= lo && (i === binCount - 1 ? s.p <= hi : s.p < hi));
    if (!inBin.length) continue;
    const hits = inBin.filter((s) => s.yes).length;
    const ci = wilson(hits, inBin.length);
    bins.push({ lo, hi, n: inBin.length, meanForecast: mean(inBin.map((s) => s.p))!, hitRate: hits / inBin.length, ciLo: ci.lo, ciHi: ci.hi });
  }
  return bins;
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

export function breakdown(scored: CalPair[], bins: CalibrationBin[]): Breakdown | undefined {
  const n = scored.length;
  if (!n) return undefined;
  const baseRate = scored.filter((s) => s.yes).length / n;
  const reliability = bins.reduce((a, b) => a + b.n * (b.meanForecast - b.hitRate) ** 2, 0) / n;
  const resolution = bins.reduce((a, b) => a + b.n * (b.hitRate - baseRate) ** 2, 0) / n;
  const uncertainty = baseRate * (1 - baseRate);
  const brierP = scored.reduce((a, s) => a + brier(s.p, s.yes), 0) / n;
  return { n, baseRate, reliability, resolution, uncertainty, brier: brierP, withinBin: brierP - (reliability - resolution + uncertainty) };
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Time-to-resolution buckets: [from, to) in ms before resolution. */
export const HORIZONS: { label: string; from: number; to: number }[] = [
  { label: "Under a week", from: 0, to: 7 * DAY },
  { label: "1–4 weeks", from: 7 * DAY, to: 30 * DAY },
  { label: "1–3 months", from: 30 * DAY, to: 91 * DAY },
  { label: "3–12 months", from: 91 * DAY, to: 365 * DAY },
  { label: "Over a year", from: 365 * DAY, to: Infinity },
];

/** One forecast's score within one horizon bucket. */
export interface HorizonPart {
  bucket: number;
  you: number;
  /** Undefined if any interval in this bucket lacks a market price. */
  market?: number;
}

/** Index into HORIZONS for a time-to-resolution (negative counts as 0). */
export const horizonBucket = (ms: number) => HORIZONS.findIndex((h) => Math.max(0, ms) < h.to);

/**
 * Splits one resolved forecast's score by how far from resolution it was when each value stood.
 *
 * Time mode: every held interval (as in `timeWeighted`) is cut at the bucket edges, counted back from
 * the resolution time, and each bucket gets the time-weighted Brier of the part of the forecast's life
 * that fell in it, for you and for the market over the same stretch. A forecast made four months out
 * and updated weekly counts in four buckets, each judged on what you said at that distance.
 *
 * Latest mode: only your last forecast counts, in the bucket for how long before resolution you made it.
 *
 * Forecasts without dated history (no `created`, no `history`) have no known horizon and return [].
 */
export function horizonParts(f: Forecast, yes: boolean, mode: ScoringMode): HorizonPart[] {
  const h = [...f.history].sort((a, b) => a.t - b.t);
  if (h[0].t <= 0) return [];
  const lastT = h[h.length - 1].t;
  const end = Math.max(f.resolvedAt ?? lastT, lastT);
  const last = h[h.length - 1];
  const s = marketStart(f, h);
  const latestOnly = (): HorizonPart[] => {
    const sc = pointScores(f, last, yes);
    // In the bucket for when you made your last forecast (not when it was linked to the market).
    const made = h.filter((_, i) => !isLinkPoint(f, h, i));
    const t = made[made.length - 1].t;
    return [{ bucket: horizonBucket(end - t), you: sc.you, ...(sc.market !== undefined && s < h.length ? { market: sc.market } : {}) }];
  };
  if (mode === "latest" || end - h[0].t <= 0) return latestOnly();

  const acc = HORIZONS.map(() => ({ w: 0, you: 0, market: 0, marketOk: true }));
  h.forEach((pt, i) => {
    const a = pt.t, b = i + 1 < h.length ? h[i + 1].t : end;
    const sc = pointScores(f, pt, yes);
    HORIZONS.forEach((hz, k) => {
      // Bucket k covers times in [end − to, end − from).
      const w = Math.min(b, end - hz.from) - Math.max(a, end - hz.to);
      if (w <= 0) return;
      const x = acc[k];
      x.w += w;
      x.you += w * sc.you;
      if (sc.market === undefined || i < s) x.marketOk = false;
      else x.market += w * sc.market;
    });
  });
  return acc.flatMap((x, bucket) => (x.w > 0
    ? [{ bucket, you: x.you / x.w, ...(x.marketOk ? { market: x.market / x.w } : {}) }]
    : []));
}

export interface HorizonRow {
  label: string;
  /** Resolved forecasts with any time in this bucket. */
  n: number;
  you: number;
  vsMarketN: number;
  youVsMarket?: number;
  market?: number;
}

export function horizonRows(scored: ScoredForecast[], mode: ScoringMode): HorizonRow[] {
  const per = HORIZONS.map(() => [] as HorizonPart[]);
  for (const s of scored) for (const part of horizonParts(s.f, s.yes, mode)) per[part.bucket].push(part);
  return per.flatMap((parts, k) => {
    if (!parts.length) return [];
    const h = parts.filter((p) => p.market !== undefined);
    return [{
      label: HORIZONS[k].label, n: parts.length, you: mean(parts.map((p) => p.you))!,
      vsMarketN: h.length, youVsMarket: mean(h.map((p) => p.you)), market: mean(h.map((p) => p.market!)),
    }];
  });
}

export interface Summary {
  mode: ScoringMode;
  open: number;
  resolved: number;
  voided: number;
  /** Forecasts marked `exclude_from_stats` (any status). They count in open/voided, never in a score. */
  excluded: number;
  /** Of those, how many are resolved YES/NO, i.e. would otherwise have been scored. */
  excludedResolved: number;
  /**
   * Resolved forecasts first made less than `lateDays` before resolution. A forecast made when the answer is
   * nearly known scores well whoever makes it, so these are left out of your absolute scores (youAll,
   * skillVsChance, logAll, calibration, breakdown, topics). They stay head-to-head with the market, which
   * was just as close to the answer, and in the time-to-resolution table, which is about exactly that.
   */
  late: number;
  /** Mean Brier of the late forecasts, to show what leaving them out changed. */
  lateYou?: number;
  /** Over resolved forecasts that aren't late. */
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
  horizons: HorizonRow[];
  scored: ScoredForecast[];
}

export function scoreOne(f: Forecast, mode: ScoringMode): ScoredForecast | null {
  if (f.status !== "resolved") return null;
  if (f.options) return scoreMulti(f, mode);
  if (!f.result) return null;
  const yes = f.result === "yes";
  const m = f.marketP;
  const latest = {
    you: brier(f.forecast, yes), market: m !== undefined ? brier(m, yes) : undefined,
    logYou: logLoss(f.forecast, yes), logMarket: m !== undefined ? logLoss(m, yes) : undefined,
  };
  const time = timeWeighted(f, yes);
  const active = activeScores(mode, time, latest, f.forecast);
  return { f, yes, outcome: yes ? "Yes" : "No", pairs: [{ p: active.p, yes }], latest, time, ...active, late: false, linkedLate: false };
}

/** Scores under the active mode, with yours over the market's time when the market has a score. */
function activeScores(mode: ScoringMode, time: TimeWeighted, latest: ScoredForecast["latest"], p: number) {
  if (mode === "time") {
    return {
      you: time.you, market: time.market, logYou: time.logYou, logMarket: time.logMarket, p: time.meanP,
      ...(time.market !== undefined ? { youVsMarket: time.youVsMarket, logYouVsMarket: time.logYouVsMarket } : {}),
    };
  }
  return { ...latest, p, ...(latest.market !== undefined ? { youVsMarket: latest.you, logYouVsMarket: latest.logYou } : {}) };
}

function scoreMulti(f: Forecast, mode: ScoringMode): ScoredForecast | null {
  const w = f.winner, probs = f.probs;
  if (w === undefined || !probs) return null;
  const ms = f.marketProbs?.length === probs.length ? f.marketProbs : undefined;
  const latest = {
    you: mcBrier(probs, w), logYou: logLoss(probs[w], true),
    market: ms ? mcBrier(ms, w) : undefined, logMarket: ms ? logLoss(ms[w], true) : undefined,
  };
  const time = timeWeighted(f);
  const ps = mode === "time" && time.meanPs ? time.meanPs : probs;
  const active = activeScores(mode, time, latest, probs[w]);
  return {
    f, yes: false, outcome: f.options![w], pairs: ps.map((p, i) => ({ p, yes: i === w })),
    latest, time, ...active, late: false, linkedLate: false,
  };
}

/**
 * Whether a resolved forecast was first made less than `lateDays` days before it resolved. Needs both
 * dates; 0 (or less) turns the check off.
 */
export function isLate(f: Forecast, lateDays: number): boolean {
  if (!(lateDays > 0) || f.resolvedAt === undefined || !f.history.length) return false;
  const first = Math.min(...f.history.map((h) => h.t));
  return f.resolvedAt - first < lateDays * DAY;
}

/** Linked to its market less than `lateDays` days before it resolved (0 or less turns the check off). */
export function linkedLate(f: Forecast, lateDays: number): boolean {
  return lateDays > 0 && f.linkedAt !== undefined && f.resolvedAt !== undefined && f.resolvedAt - f.linkedAt < lateDays * DAY;
}

export function summarize(everything: Forecast[], mode: ScoringMode = "time", binCount = 10, lateDays = 0): Summary {
  const all = everything.filter((f) => !f.excluded);
  const scored = all.map((f) => scoreOne(f, mode)).filter((s): s is ScoredForecast => !!s);
  for (const s of scored) { s.late = isLate(s.f, lateDays); s.linkedLate = linkedLate(s.f, lateDays); }
  // Absolute scores leave late forecasts out; head-to-head with the market keeps them.
  const onTime = scored.filter((s) => !s.late);
  const late = scored.filter((s) => s.late);
  const h2h = scored.filter((s) => s.market !== undefined);
  const youH2H = mean(h2h.map((s) => s.youVsMarket!));
  const marketH2H = mean(h2h.map((s) => s.market!));
  const EPS = 1e-9;

  const pairs = onTime.flatMap((s) => s.pairs);
  const bins = calibrationBins(pairs, binCount);

  const byTopic = new Map<string, ScoredForecast[]>();
  for (const s of onTime) {
    const t = s.f.topic ?? "(no topic)";
    byTopic.set(t, [...(byTopic.get(t) ?? []), s]);
  }
  const topics: TopicRow[] = [...byTopic.entries()].map(([topic, ss]) => {
    const h = ss.filter((s) => s.market !== undefined);
    return { topic, n: ss.length, you: mean(ss.map((s) => s.you))!, vsMarketN: h.length, youVsMarket: mean(h.map((s) => s.youVsMarket!)), market: mean(h.map((s) => s.market!)) };
  }).sort((a, b) => b.n - a.n || a.topic.localeCompare(b.topic));

  const youAll = mean(onTime.map((s) => s.you));
  return {
    mode,
    // Excluded forecasts still need resolving, so they still count as open (or void).
    open: everything.filter((f) => f.status === "open").length,
    resolved: scored.length,
    voided: everything.filter((f) => f.status === "void").length,
    excluded: everything.length - all.length,
    excludedResolved: everything.filter((f) => f.excluded && f.status === "resolved").length,
    late: late.length,
    lateYou: mean(late.map((s) => s.you)),
    youAll,
    h2hN: h2h.length,
    youH2H,
    marketH2H,
    edge: youH2H !== undefined && marketH2H !== undefined ? marketH2H - youH2H : undefined,
    skillVsMarket: skill(youH2H, marketH2H),
    skillVsChance: skill(youAll, CHANCE_BRIER),
    logAll: mean(onTime.map((s) => s.logYou)),
    logH2H: mean(h2h.map((s) => s.logYouVsMarket!)),
    marketLogH2H: mean(h2h.map((s) => s.logMarket!)),
    breakdown: breakdown(pairs, bins),
    wins: h2h.filter((s) => s.youVsMarket! < s.market! - EPS).length,
    losses: h2h.filter((s) => s.youVsMarket! > s.market! + EPS).length,
    bins,
    topics,
    horizons: horizonRows(scored, mode),
    scored,
  };
}
