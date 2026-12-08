import { Observed } from "./attention";
import { Forecast } from "./schema";
import { isLinkPoint } from "./scoring";
import { quantile } from "./numeric";
import { marketQuantile, readable } from "./numeric-markets";
import { dateTicks, localDay, tickLabel } from "./dates";
import { lastDeadline } from "./scale";
import { NumericForecast, distOf } from "./numeric-note";

/**
 * Everything the per-forecast chart draws, computed without the DOM so it can be tested.
 *
 * Both lines are step lines: each committed value holds until the next update (the last one until
 * resolution, or until now while open). That is exactly how time-weighted scoring reads them, so the
 * chart shows what was scored.
 */

export interface Step {
  /** ms */
  from: number;
  to: number;
  p: number;
}

export interface ChartPoint {
  t: number;
  you: number;
  market?: number;
  /** Multiple choice: your probability for each option. */
  ps?: number[];
  /** Multiple choice linked to a market event: the market's probability for each option. */
  ms?: number[];
}

export interface Tick {
  t: number;
  label: string;
}

export interface ChartModel {
  t0: number;
  t1: number;
  you: Step[];
  /** Market steps; a point without a recorded market price leaves a gap. */
  market: Step[];
  /** Every committed pair, oldest first (markers, tooltip, table). */
  points: ChartPoint[];
  /** Where the lines stop: the resolution, or now for an open forecast. */
  end: { t: number; kind: "resolved" | "void" | "now"; result?: "yes" | "no"; winner?: string };
  /**
   * Multiple choice: one step line per option, in the note's order (then `you` and `market` are unused),
   * and the market's for each option where the points have it.
   */
  options?: { name: string; steps: Step[]; market: Step[] }[];
  /** Latest market price seen by a background check after the last forecast (open forecasts only). */
  observed?: { t: number; p: number };
  /** Index into `points` of the point written when it was linked to its market later (not a forecast). */
  linkPoint?: number;
  ticks: Tick[];
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The chart for a forecast, or null if it has no dated history to draw. */
export function buildChartModel(f: Forecast, now: number, observed?: Observed): ChartModel | null {
  const h = [...f.history].filter((x) => x.t > 0).sort((a, b) => a.t - b.t);
  if (!h.length) return null;
  const lastT = h[h.length - 1].t;

  let end: ChartModel["end"];
  if (f.status === "open") end = { t: Math.max(now, lastT), kind: "now" };
  else end = {
    t: Math.max(f.resolvedAt ?? lastT, lastT), kind: f.status === "void" ? "void" : "resolved",
    ...(f.result ? { result: f.result } : {}), ...(f.options && f.winner !== undefined ? { winner: f.options[f.winner] } : {}),
  };

  const obs = f.status === "open" && observed && observed.at > lastT ? { t: observed.at, p: observed.p } : undefined;
  if (obs && obs.t > end.t) end.t = obs.t;

  const you: Step[] = [], market: Step[] = [];
  h.forEach((pt, i) => {
    const to = i + 1 < h.length ? h[i + 1].t : end.t;
    you.push({ from: pt.t, to, p: pt.p });
    if (pt.m !== undefined) market.push({ from: pt.t, to, p: pt.m });
  });

  const multi = f.options && h.every((pt) => pt.ps?.length === f.options!.length)
    ? f.options.map((name, k) => ({
      name,
      steps: you.map((s, i) => ({ from: s.from, to: s.to, p: h[i].ps![k] })),
      market: you.flatMap((s, i) => (h[i].ms ? [{ from: s.from, to: s.to, p: h[i].ms[k] }] : [])),
    }))
    : undefined;

  const link = h.findIndex((_, i) => isLinkPoint(f, h, i));
  const t0 = h[0].t;
  // A forecast made moments ago still gets a readable span.
  const t1 = Math.max(end.t, t0 + HOUR);
  return {
    t0, t1, you, market, end,
    points: h.map((x) => ({ t: x.t, you: x.p, ...(x.m !== undefined ? { market: x.m } : {}), ...(multi ? { ps: x.ps, ...(x.ms ? { ms: x.ms } : {}) } : {}) })),
    ...(multi ? { options: multi } : {}),
    ...(obs ? { observed: obs } : {}),
    ...(link >= 0 ? { linkPoint: link } : {}),
    ticks: timeTicks(t0, t1),
  };
}

const startOfDay = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d; };

/**
 * At most `max` tick marks inside [t0, t1]: on the hour for spans under two days ("14:00", or "Dec 7"
 * at midnight), at local midnights up to about five months ("Dec 6", with the year added when the
 * span crosses New Year), and at month starts beyond ("Dec 2026", then "2027").
 */
export function timeTicks(t0: number, t1: number, max = 5): Tick[] {
  const span = t1 - t0;
  const days = span / DAY;
  const out: Tick[] = [];
  if (days < 2) {
    const step = [1, 2, 3, 6, 12, 24].find((s) => span / HOUR / s <= max) ?? 24;
    const d = new Date(t0);
    d.setMinutes(0, 0, 0);
    if (d.getTime() < t0) d.setHours(d.getHours() + 1);
    while (d.getHours() % step !== 0) d.setHours(d.getHours() + 1);
    for (; d.getTime() <= t1; d.setHours(d.getHours() + step)) {
      out.push({ t: d.getTime(), label: d.getHours() === 0 ? `${MONTHS[d.getMonth()]} ${d.getDate()}` : `${String(d.getHours()).padStart(2, "0")}:00` });
    }
  } else if (days <= max * 31) {
    const step = [1, 2, 7, 14, 28].find((s) => days / s <= max) ?? 28;
    const d = startOfDay(t0);
    if (d.getTime() < t0) d.setDate(d.getDate() + 1);
    const crossesYear = new Date(t0).getFullYear() !== new Date(t1).getFullYear();
    for (; d.getTime() <= t1; d.setDate(d.getDate() + step)) {
      out.push({ t: d.getTime(), label: `${MONTHS[d.getMonth()]} ${d.getDate()}${crossesYear ? ` ’${String(d.getFullYear()).slice(2)}` : ""}` });
    }
  } else {
    const months = days / 30.44;
    const step = [1, 2, 3, 6, 12, 24].find((s) => months / s <= max) ?? 24;
    const d = startOfDay(t0);
    d.setDate(1);
    if (d.getTime() < t0) d.setMonth(d.getMonth() + 1);
    // Align multi-month steps to calendar quarters / halves / years.
    while (step > 1 && d.getMonth() % Math.min(step, 12) !== 0) d.setMonth(d.getMonth() + 1);
    for (; d.getTime() <= t1; d.setMonth(d.getMonth() + step)) {
      out.push({ t: d.getTime(), label: step >= 12 ? String(d.getFullYear()) : `${MONTHS[d.getMonth()]} ${d.getFullYear()}` });
    }
  }
  return out;
}

/**
 * The chart's drawing frame, in SVG units: width W and height H, margins L/R/T/B (the right one holds
 * the end labels), the plot area PW × PH, and how many time ticks fit. The SVG scales to the column it's
 * in, so a phone gets a narrower frame: drawn at nearly full size there, its text stays legible.
 */
export interface ChartFrame { W: number; H: number; L: number; R: number; T: number; B: number; PW: number; PH: number; maxTicks: number }

export function chartFrame(compact: boolean): ChartFrame {
  const [W, H, L, R, T, B, maxTicks] = compact ? [380, 240, 36, 78, 20, 26, 4] : [560, 226, 40, 92, 20, 26, 5];
  return { W, H, L, R, T, B, PW: W - L - R, PH: H - T - B, maxTicks };
}

/**
 * Vertical positions for end-of-line labels: each as close to its line as possible, at least `gap`
 * apart, kept inside [top, bottom]. Input order is preserved in the output.
 */
export function spreadLabels(ys: number[], gap: number, top: number, bottom: number): number[] {
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  const pos = order.map((o) => Math.min(Math.max(o.y, top), bottom));
  for (let k = 1; k < pos.length; k++) pos[k] = Math.max(pos[k], pos[k - 1] + gap);
  // Pushed past the bottom: shift the stack up, then re-apply the gap from the top.
  const over = pos[pos.length - 1] - bottom;
  if (over > 0) for (let k = 0; k < pos.length; k++) pos[k] -= over;
  for (let k = 0; k < pos.length; k++) if (pos[k] < top) pos[k] = k === 0 ? top : Math.max(top, pos[k - 1] + gap);
  // Not enough room for the gaps: overlap rather than leave the plot.
  for (let k = 0; k < pos.length; k++) pos[k] = Math.min(pos[k], bottom);
  const out = new Array<number>(ys.length);
  order.forEach((o, k) => { out[o.i] = pos[k]; });
  return out;
}

/** Index of the committed point in force at time t (the last one at or before t). */
export function pointAt(points: ChartPoint[], t: number): number {
  let i = 0;
  while (i + 1 < points.length && points[i + 1].t <= t) i++;
  return i;
}

// ---------- Number forecasts ----------

export interface BandStep {
  from: number;
  to: number;
  /** 10%, 25%, median, 75%, 90% points. */
  lo80: number;
  lo50: number;
  mid: number;
  hi50: number;
  hi80: number;
  /**
   * A date market's last deadline: past it the market can't say, and its points there are Infinity
   * (drawn at the top of the chart, labelled "after" this day).
   */
  last?: number;
}

export interface NumericChartModel {
  t0: number;
  t1: number;
  you: BandStep[];
  /** The market's implied points at each forecast where it had a reading (gaps where it didn't). */
  market: BandStep[];
  /** Value axis: its range and tick values. */
  y0: number;
  y1: number;
  yTicks: number[];
  /** Dates: the ticks' labels ("May 2027"), and the value axis is days. */
  yLabels?: string[];
  /** Dates: draw where "today" was over time (nothing can happen below it). */
  today?: boolean;
  end: { t: number; kind: "resolved" | "void" | "now" };
  /** The answer, or the range it's known to be in (an open end runs off the chart). */
  result?: { lo?: number; hi?: number };
  ticks: Tick[];
}

/** Up to about `max` round tick values covering [lo, hi]. */
export function niceTicks(lo: number, hi: number, max = 5): number[] {
  if (!(hi > lo)) return [lo];
  const raw = (hi - lo) / Math.max(1, max - 1);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => (hi - lo) / s <= max - 1 + 1e-9) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

/** The chart for a number forecast, or null if it has no dated history. */
export function buildNumericChartModel(f: NumericForecast, now: number): NumericChartModel | null {
  const h = [...f.history].filter((x) => x.t > 0).sort((a, b) => a.t - b.t);
  if (!h.length) return null;
  const lastT = h[h.length - 1].t;
  const end: NumericChartModel["end"] = f.status === "open" ? { t: Math.max(now, lastT), kind: "now" }
    : { t: Math.max(f.resolvedAt ?? lastT, lastT), kind: f.status === "void" ? "void" : "resolved" };
  const to = (i: number) => (i + 1 < h.length ? h[i + 1].t : end.t);
  const dates = f.kind === "date";
  const you = h.map((pt, i): BandStep => {
    const d = distOf(f, pt.qs, pt.t);
    const q = (p: number) => quantile(d, p);
    return { from: pt.t, to: to(i), lo80: q(0.1), lo50: q(0.25), mid: q(0.5), hi50: q(0.75), hi80: q(0.9) };
  });
  const market = h.flatMap((pt, i): BandStep[] => {
    const c = pt.mkt;
    if (!c || !readable(c)) return [];
    const q = (p: number) => marketQuantile(c, p);
    return [{ from: pt.t, to: to(i), lo80: q(0.1), lo50: q(0.25), mid: q(0.5), hi50: q(0.75), hi80: q(0.9), ...(c.openTop ? { last: lastDeadline(c) } : {}) }];
  });
  const r = f.status === "resolved" && f.result ? ("value" in f.result ? { lo: f.result.value, hi: f.result.value } : f.result) : undefined;
  // A date market's "after its last deadline" is off the top: the last deadline shows instead.
  const vals = [...you, ...market].flatMap((s) => [s.lo80, s.hi80, ...(s.last !== undefined ? [s.last] : [])]).filter(Number.isFinite);
  if (r?.lo !== undefined) vals.push(r.lo);
  if (r?.hi !== undefined) vals.push(r.hi);
  const t0 = h[0].t;
  const t1 = Math.max(end.t, t0 + HOUR);
  if (dates) vals.push(localDay(t0), localDay(t1));
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = (hi - lo) * 0.08 || Math.max(Math.abs(lo) * 0.05, f.step || 1);
  lo -= dates ? Math.max(pad, 3) : pad; hi += dates ? Math.max(pad, 3) : pad;
  if (f.min !== undefined) lo = Math.max(lo, f.min);
  if (f.max !== undefined) hi = Math.min(hi, f.max);
  const yTicks = (dates ? dateTicks(lo, hi) : niceTicks(lo, hi)).filter((v) => v >= lo && v <= hi);
  return {
    t0, t1, you, market, y0: lo, y1: hi, yTicks, end, ...(r ? { result: r } : {}), ticks: timeTicks(t0, t1),
    ...(dates ? { yLabels: yTicks.map((t) => tickLabel(t, yTicks)), today: true } : {}),
  };
}
