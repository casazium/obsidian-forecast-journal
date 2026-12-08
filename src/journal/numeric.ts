/**
 * Numeric forecasts: a question answered with a number ("CPI YoY for November?"). You give your 10%, 50%
 * and 90% points (optionally 25% and 75% too); this module turns them into a full distribution and
 * scores it. Everything here is pure.
 *
 * The distribution (`cdf`) is linear between the points you gave and has exponential tails beyond the
 * outer ones, whose density matches the outer segment's, so the tails fall off gradually instead of
 * stopping dead. Hard bounds (`min` / `max`, e.g. 0 for a count) cut the tails, and the mass beyond a
 * bound sits at the bound. When answers are reported to a `step` (whole degrees, 0.25 for the Fed rate),
 * points may be equal: a tie at v spreads its mass over [v − step/2, v + step/2].
 */

/** The probability levels of the points you give: 10 / 50 / 90, or 10 / 25 / 50 / 75 / 90. */
export const LEVELS_3 = [0.1, 0.5, 0.9];
export const LEVELS_5 = [0.1, 0.25, 0.5, 0.75, 0.9];

export const levelsFor = (n: number): number[] | undefined => (n === 3 ? LEVELS_3 : n === 5 ? LEVELS_5 : undefined);

export interface Dist {
  /** Your points, non-decreasing, at `levels`. */
  qs: number[];
  levels: number[];
  /** What answers are reported to (0 for continuous). */
  step: number;
  min?: number;
  max?: number;
  /**
   * Dates only: nothing can happen before this (the day the points were given, less half a day). Below
   * your lowest point the chance ramps up linearly from here instead of the exponential tail, so no chance
   * goes on days already past. Ignored when it isn't below your lowest point.
   */
  floor?: number;
}

/** A known answer: the exact value, or the range it's known to lie in (either end may be open). */
export type NumericResult = { value: number } | { lo?: number; hi?: number };

const SUFFIX: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9, bn: 1e9, t: 1e12 };

/** Round away binary noise: 0.1 + 0.2 is 0.3, 1.2k is 1200. */
export const clean = (x: number) => Number(x.toPrecision(12));

/**
 * "1,250", "1.2k", "3.4M", "$2b", "-0.5", "−0.5", "+3", "3.1%", "53°F", "4.00 %" -> a number; undefined
 * for anything else. A trailing unit (letters, %, °) is ignored, except k / m / b / bn / t, which scale.
 */
export function parseNumber(input: string): number | undefined {
  const s = input.trim().replace(/−/g, "-").replace(/^([+-]?)\s*\$\s*/, "$1").replace(/(\d),(?=\d{3}(?!\d))/g, "$1");
  const m = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(.*)$/.exec(s);
  if (!m) return undefined;
  let rest = m[2].trim(), mult = 1;
  const suf = /^(bn|[kmbt])(?![a-z])\s*(.*)$/i.exec(rest);
  if (suf) { mult = SUFFIX[suf[1].toLowerCase()]; rest = suf[2]; }
  if (!/^[%°a-z/ ]*$/i.test(rest)) return undefined;
  return clean(Number(m[1]) * mult);
}

/** Decimals a step needs: 0.25 -> 2, 0.1 -> 1, 1000 -> 0. */
export function stepDecimals(step: number): number {
  if (!(step > 0)) return 0;
  const s = String(clean(step));
  const e = /e-(\d+)$/.exec(s);
  if (e) return Number(e[1]);
  const dot = s.indexOf(".");
  return dot < 0 ? 0 : s.length - dot - 1;
}

/** A number as written in the note: plain, no grouping or suffix ("1200", "-3.25"). */
export const plain = (x: number) => String(clean(x));

/**
 * A number for display: grouped thousands from 10,000, to the step's decimals (more if the number has
 * them, up to two more; without a step, 0, 2 or 4 by size), with the unit: "%" and "°…" stick to it, "$" goes in front,
 * anything else follows after a space.
 */
export function fmtValue(x: number, unit = "", step = 0): string {
  // With a step: its decimals, or the number's own when it has more (a typed 3.75 with step 0.1), up to two more.
  const sd = stepDecimals(step);
  const dp = step > 0 ? Math.max(sd, Math.min(stepDecimals(Math.abs(clean(x)) % 1 || 0), sd + 2)) : Math.abs(x) >= 100 ? 0 : Math.abs(x) >= 1 ? 2 : 4;
  const fixed = Number(x.toFixed(Math.min(dp, 10)));
  const body = Math.abs(fixed) >= 10_000
    ? fixed.toLocaleString("en-US", { maximumFractionDigits: dp })
    : String(fixed);
  const u = unit.trim();
  if (!u) return body;
  if (u === "$") return fixed < 0 ? `-$${body.slice(1)}` : `$${body}`;
  if (u === "%" || u.startsWith("°")) return `${body}${u}`;
  return `${body} ${u}`;
}

/** Why these points can't make a distribution, or undefined. */
export function quantileProblem(qs: number[], step: number, min?: number, max?: number): string | undefined {
  if (!levelsFor(qs.length)) return "Give your 10%, 50% and 90% points (and optionally 25% and 75%).";
  if (qs.some((q) => !Number.isFinite(q))) return "Each point needs a number.";
  if (!(step >= 0)) return "The step can't be negative.";
  if (min !== undefined && max !== undefined && !(min < max)) return "The lowest possible value has to be below the highest.";
  for (let i = 1; i < qs.length; i++) {
    if (qs[i] < qs[i - 1]) return "Each point has to be at least the one before: 10% ≤ 50% ≤ 90%.";
    if (qs[i] === qs[i - 1] && !(step > 0)) return "Points can only be equal when answers come in steps (set the step, e.g. 1 for whole numbers).";
  }
  if (qs[0] === qs[qs.length - 1] && !(step > 0)) return "Your 10% and 90% points can't be the same.";
  if (min !== undefined && qs[0] < min) return `Your 10% point is below the lowest possible value (${plain(min)}).`;
  if (max !== undefined && qs[qs.length - 1] > max) return `Your 90% point is above the highest possible value (${plain(max)}).`;
  return undefined;
}

interface Knot { x: number; p: number }

/**
 * The knots of the linear middle: your points, with each run of equal points spread over its step
 * ([v − s/2, v + s/2], the run's levels spaced evenly across it). A spread knot never crosses a
 * neighbouring point: it's held at the neighbour, which makes a jump there.
 */
function knots(d: Dist): Knot[] {
  const ks: Knot[] = d.qs.map((x, i) => ({ x, p: d.levels[i] }));
  for (let i = 0; i < ks.length;) {
    let j = i;
    while (j + 1 < ks.length && ks[j + 1].x === ks[i].x) j++;
    if (j > i && d.step > 0) {
      const v = ks[i].x, lo = v - d.step / 2, hi = v + d.step / 2;
      for (let k = i; k <= j; k++) ks[k] = { x: lo + ((hi - lo) * (k - i)) / (j - i), p: ks[k].p };
    }
    i = j + 1;
  }
  // Keep them in order after spreading (a neighbour half a step away stays put; the spread knot stops there).
  for (let i = 1; i < ks.length; i++) if (ks[i].x < ks[i - 1].x) ks[i] = { ...ks[i], x: ks[i - 1].x };
  return ks;
}

/** A floor that's below the lowest knot (else the exponential tail is used). */
const hasFloor = (d: Dist, first: Knot) => d.floor !== undefined && d.floor < first.x;

/** Density of the first (or last) segment that has width, for the tail beyond it. */
function tailDensity(ks: Knot[], left: boolean): number {
  const order = left ? ks.map((_, i) => i).slice(0, -1) : ks.map((_, i) => i).slice(0, -1).reverse();
  for (const i of order) {
    const w = ks[i + 1].x - ks[i].x;
    if (w > 0) return (ks[i + 1].p - ks[i].p) / w;
  }
  return 1; // unreachable for valid points: the 10% and 90% points differ, or a step spreads them
}

/** Your probability that the answer is at most x. */
export function cdf(d: Dist, x: number): number {
  if (d.min !== undefined && x < d.min) return 0;
  if (d.max !== undefined && x >= d.max) return 1;
  const ks = knots(d);
  const first = ks[0], last = ks[ks.length - 1];
  if (x < first.x && hasFloor(d, first)) return x <= d.floor! ? 0 : (first.p * (x - d.floor!)) / (first.x - d.floor!);
  if (x < first.x) return first.p * Math.exp(((x - first.x) * tailDensity(ks, true)) / first.p);
  if (x >= last.x) return 1 - (1 - last.p) * Math.exp((-(x - last.x) * tailDensity(ks, false)) / (1 - last.p));
  let i = 0;
  while (ks[i + 1].x <= x) i++;
  const a = ks[i], b = ks[i + 1];
  return a.p + ((b.p - a.p) * (x - a.x)) / (b.x - a.x);
}

/** The value at probability p (0 < p < 1): the inverse of `cdf`, clipped to the bounds. */
export function quantile(d: Dist, p: number): number {
  const ks = knots(d);
  const first = ks[0], last = ks[ks.length - 1];
  let x: number;
  if (p <= first.p && hasFloor(d, first)) x = d.floor! + ((first.x - d.floor!) * Math.max(p, 0)) / first.p;
  else if (p <= first.p) x = first.x + (first.p * Math.log(Math.max(p, 1e-12) / first.p)) / tailDensity(ks, true);
  else if (p >= last.p) x = last.x - ((1 - last.p) * Math.log(Math.max(1 - p, 1e-12) / (1 - last.p))) / tailDensity(ks, false);
  else {
    let i = 0;
    while (ks[i + 1].p < p) i++;
    const a = ks[i], b = ks[i + 1];
    x = a.x + ((b.x - a.x) * (p - a.p)) / (b.p - a.p);
  }
  if (d.min !== undefined) x = Math.max(d.min, x);
  if (d.max !== undefined) x = Math.min(d.max, x);
  return clean(x);
}

/**
 * Whether the answer is at most `edge`: true / false, or undefined when a range result straddles it.
 * A range is lo ≤ value ≤ hi.
 */
export function atMost(r: NumericResult, edge: number): boolean | undefined {
  if ("value" in r) return r.value <= edge;
  if (r.hi !== undefined && r.hi <= edge) return true;
  if (r.lo !== undefined && r.lo > edge) return false;
  return undefined;
}

/**
 * Ranked probability score over `edges`: the mean of (F(e) − [answer ≤ e])². 0 is perfect, lower is
 * better, on the 0–1 scale of a Brier score (with one edge it is one). Edges a range result straddles are
 * left out; undefined if none is left.
 */
export function rps(F: (e: number) => number, edges: number[], r: NumericResult): number | undefined {
  let sum = 0, n = 0;
  for (const e of edges) {
    const o = atMost(r, e);
    if (o === undefined) continue;
    sum += (F(e) - (o ? 1 : 0)) ** 2;
    n++;
  }
  return n ? sum / n : undefined;
}

/** The most cut-offs `extendEdges` adds on each side of a market's own. */
export const MAX_EXTRA_EDGES = 100;

/**
 * A market's edges (ascending), carried on past its ends at its usual spacing (the median gap between its
 * edges) out to `lo` below and `hi` above, so a forecast far from the market's range is scored for how far
 * off it is. A side that would need more than `MAX_EXTRA_EDGES` spaces them wider instead. Edges past
 * `min` or at or past `max`, where the answer is certain, are left out. With fewer than two edges there's no
 * spacing to go by, so they're returned as they are.
 */
export function extendEdges(edges: number[], lo: number, hi: number, bounds: { min?: number; max?: number } = {}): number[] {
  if (edges.length < 2 || !Number.isFinite(lo) || !Number.isFinite(hi)) return [...edges];
  const gaps = edges.slice(1).map((e, i) => e - edges[i]).filter((g) => g > 0).sort((a, b) => a - b);
  if (!gaps.length) return [...edges];
  const g = gaps[Math.floor((gaps.length - 1) / 2)];
  const side = (from: number, to: number, dir: -1 | 1): number[] => {
    const span = (to - from) * dir;
    if (!(span > 0)) return [];
    let n = Math.ceil(span / g - 1e-9), gap = g;
    if (n > MAX_EXTRA_EDGES) { n = MAX_EXTRA_EDGES; gap = span / n; }
    return Array.from({ length: n }, (_, k) => clean(from + dir * (k + 1) * gap));
  };
  const first = edges[0], last = edges[edges.length - 1];
  const below = side(first, lo, -1).reverse().filter((e) => bounds.min === undefined || e >= bounds.min);
  const above = side(last, hi, 1).filter((e) => bounds.max === undefined || e < bounds.max);
  return [...below, ...edges, ...above];
}

/**
 * Where the answer fell in your distribution (0–1; a well-calibrated forecaster's land evenly). With a
 * step, the middle of the answer's step. A range result uses the middle of its range's probability; an
 * open-ended one has none.
 */
export function pit(d: Dist, r: NumericResult): number | undefined {
  if ("value" in r) {
    if (d.step > 0) return (cdf(d, r.value - d.step / 2) + cdf(d, r.value + d.step / 2)) / 2;
    return cdf(d, r.value);
  }
  if (r.lo === undefined || r.hi === undefined) return undefined;
  return (cdf(d, r.lo - d.step / 2) + cdf(d, r.hi + d.step / 2)) / 2;
}

/**
 * Was the answer inside your central range from level `lo` to `hi` (e.g. 0.1–0.9), ends included? With a
 * step, an answer is inside when some of the range's probability falls in its step. A range result is inside
 * when all of it is, outside when none of it is, and undefined when it's partly in.
 */
export function inRange(d: Dist, r: NumericResult, lo: number, hi: number): boolean | undefined {
  const h = d.step / 2;
  const F = (x: number) => (x === -Infinity ? 0 : x === Infinity ? 1 : cdf(d, x));
  // Continuous: the range's own ends are in it. With steps: some probability must be in the answer's step.
  const below = (a: number, b: number) => (h > 0 ? a < b : a <= b);
  const above = (a: number, b: number) => (h > 0 ? a > b : a >= b);
  const inside = (v: number) => below(F(v - h), hi) && above(F(v + h), lo);
  if ("value" in r) return inside(r.value);
  const rl = r.lo ?? -Infinity, rh = r.hi ?? Infinity;
  if (above(F(rl + h), lo) && below(F(rh - h), hi)) return true;
  if (!above(F(rh + h), lo) || !below(F(rl - h), hi)) return false;
  return undefined;
}

/** The levels a central range of this width runs between: 0.8 -> [0.1, 0.9]. */
export const central = (width: number): [number, number] => [clean((1 - width) / 2), clean((1 + width) / 2)];

/** Counts of PIT values in `bins` equal bins (a value of exactly 1 goes in the last). */
export function pitHistogram(pits: number[], bins = 5): number[] {
  const counts = new Array<number>(bins).fill(0);
  for (const u of pits) counts[Math.min(bins - 1, Math.max(0, Math.floor(u * bins)))]++;
  return counts;
}
