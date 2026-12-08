import { dayOf, fmtDate, fmtDateRange } from "./dates";
import { Dist, NumericResult, cdf, clean, fmtValue, levelsFor, parseNumber, quantileProblem } from "./numeric";
import { MarketCdf, marketCdfAt, marketQuantile, readable } from "./numeric-markets";
import { Scale, isDateScale } from "./scale";

/**
 * The pure parts of the number-forecast windows (numeric-modal.ts), kept apart so they can be tested:
 * reading what was typed, the market's points, and the "you vs the market" table.
 */

export interface NumericSettings {
  unit: string;
  step: number;
  min?: number;
  max?: number;
}

/** Unit, step and bounds as typed; a message if any of them isn't usable. */
export function parseSettings(unit: string, step: string, min: string, max: string): NumericSettings | string {
  const s = step.trim() ? parseNumber(step) : 0;
  if (s === undefined || s < 0) return "The step has to be a number, 0 or more (0 when any value is possible).";
  const lo = min.trim() ? parseNumber(min) : undefined;
  if (min.trim() && lo === undefined) return "The lowest possible value has to be a number (or left empty).";
  const hi = max.trim() ? parseNumber(max) : undefined;
  if (max.trim() && hi === undefined) return "The highest possible value has to be a number (or left empty).";
  if (lo !== undefined && hi !== undefined && !(lo < hi)) return "The lowest possible value has to be below the highest.";
  return { unit: unit.trim(), step: s, ...(lo !== undefined ? { min: lo } : {}), ...(hi !== undefined ? { max: hi } : {}) };
}

const LEVEL_NAMES: Record<string, string> = { "0.1": "10%", "0.25": "25%", "0.5": "50% (median)", "0.75": "75%", "0.9": "90%" };
export const levelName = (p: number) => LEVEL_NAMES[String(p)] ?? `${Math.round(p * 100)}%`;

/** Your points as typed (3 or 5 of them), checked against the settings; a message if they don't work. */
export function parsePoints(inputs: string[], s: NumericSettings): number[] | string {
  const levels = levelsFor(inputs.length);
  if (!levels) return "Give your 10%, 50% and 90% points (and optionally 25% and 75%).";
  const qs: number[] = [];
  for (let i = 0; i < inputs.length; i++) {
    if (!inputs[i].trim()) return `Enter your ${levelName(levels[i])} point.`;
    const v = parseNumber(inputs[i]);
    if (v === undefined) return `Your ${levelName(levels[i])} point isn't a number.`;
    qs.push(v);
  }
  return quantileProblem(qs, s.step, s.min, s.max) ?? qs;
}

/**
 * Your dates as picked (3 or 5, each YYYY-MM-DD from a date field), in order; a message if they don't
 * work. `today` (a day number): a point before it is refused, since it can't have happened already.
 */
export function parseDatePoints(inputs: string[], today?: number): number[] | string {
  const levels = levelsFor(inputs.length);
  if (!levels) return "Give your 10%, 50% and 90% dates (and optionally 25% and 75%).";
  const qs: number[] = [];
  for (let i = 0; i < inputs.length; i++) {
    if (!inputs[i].trim()) return `Pick your ${levelName(levels[i])} date.`;
    const d = dayOf(inputs[i]);
    if (d === undefined) return `Your ${levelName(levels[i])} date isn't a date.`;
    qs.push(d);
  }
  for (let i = 1; i < qs.length; i++) if (qs[i] < qs[i - 1]) return "Each date has to be on or after the one before: 10% ≤ 50% ≤ 90%.";
  if (today !== undefined && qs[0] < today) return "Your 10% date is in the past. If it has already happened, it isn't a forecast.";
  return qs;
}

/** Round to the step (or to 4 significant digits for continuous answers). */
export function roundTo(x: number, step: number): number {
  if (step > 0) return clean(Math.round(x / step) * step);
  if (x === 0) return 0;
  return Number(x.toPrecision(4));
}

/**
 * The market's points at the given levels, to one decimal finer than answers, to start your own from. Undefined
 * if it has too little of a reading or they wouldn't make a valid forecast (e.g. all in one step).
 */
export function marketPoints(c: MarketCdf | undefined, levels: number[], s: NumericSettings): number[] | undefined {
  if (!c || c.edges.length < 2 || c.openTop) return undefined;
  // One decimal finer than answers: rounding to the step itself can move a point by half a step, which
  // in a narrow market shifts most of a tail's chance into the next stretch.
  let qs = levels.map((p) => roundTo(marketQuantile(c, p), s.step / 10));
  if (s.min !== undefined) qs = qs.map((q) => Math.max(q, s.min!));
  if (s.max !== undefined) qs = qs.map((q) => Math.min(q, s.max!));
  return quantileProblem(qs, s.step, s.min, s.max) ? undefined : qs;
}

export interface BucketRow {
  label: string;
  /** Your chance for the bucket (from your points, so 10% / 40% / 40% / 10% with three). */
  you: number;
  /** The market's chance for it, when there's a reading. */
  market?: number;
}

/**
 * Your points cut the line into stretches ("below 3.4%", "3.4 – 3.75%", …; "before Feb 15, 2027", …):
 * your chance for each (10% / 40% / 40% / 10% with three points, by definition) and the market's for the
 * same stretch. The cuts are at the points themselves, as the scoring reads them: your 10% point is where
 * your chance of a lower answer reaches 10%. A date market can't say what happens after its last
 * deadline, so a stretch that runs past it has no market chance.
 */
export function bucketRows(d: Dist, scale: string | Scale, c?: MarketCdf): BucketRow[] {
  const s: Scale = typeof scale === "string" ? { unit: scale, step: d.step } : scale;
  const dates = isDateScale(s);
  const v = (x: number) => (dates ? fmtDate(x) : fmtValue(x, s.unit, d.step));
  const bare = (x: number) => (s.unit.trim() === "$" ? v(x) : fmtValue(x, "", d.step));
  // Distinct points only: equal points (allowed with a step) make no stretch of their own.
  const pts = d.qs.filter((q, i) => i === 0 || q !== d.qs[i - 1]);
  const F = (e: number) => cdf(d, e);
  const M = c && readable(c) ? (e: number) => marketCdfAt(c, e) : undefined;
  const last = c?.openTop ? c.edges[c.edges.length - 1] : Infinity;
  const rows: BucketRow[] = [];
  const add = (label: string, lo: number | undefined, hi: number | undefined) => {
    const at = (fn: (e: number) => number, e: number | undefined, dflt: number) => (e === undefined ? dflt : fn(e));
    const you = clean(at(F, hi, 1) - at(F, lo, 0));
    const known = hi !== undefined ? hi <= last : lo === undefined || lo <= last;
    rows.push({ label, you, ...(M && known ? { market: clean(Math.max(0, at(M, hi, 1) - at(M, lo, 0))) } : {}) });
  };
  const n = pts.length;
  add(dates ? `before ${v(pts[0])}` : `below ${v(pts[0])}`, undefined, pts[0]);
  for (let i = 0; i + 1 < n; i++) add(dates ? fmtDateRange(pts[i], pts[i + 1]) : `${bare(pts[i])} – ${v(pts[i + 1])}`, pts[i], pts[i + 1]);
  add(dates ? `after ${v(pts[n - 1])}` : `above ${v(pts[n - 1])}`, pts[n - 1], undefined);
  return rows;
}

/** What to say once a number forecast is saved. */
export function numericSavedMessage(qsText: string, marketMedianText: string | undefined, blind = false): string {
  if (!marketMedianText) return `Forecast saved: ${qsText}.`;
  return blind ? `Forecast saved: ${qsText}. The market's median was ${marketMedianText}.` : `Forecast saved: ${qsText} · market median ${marketMedianText}.`;
}

/** The answer as typed in Resolve: one number, or a range "66-67" / "66 to 67", or "under 38000" / "4.4 or more". */
export function parseAnswer(input: string): NumericResult | string {
  const s = input.trim();
  if (!s) return "Enter the answer.";
  const below = /^(?:under|below|less than|<=|<|≤)\s*(.+)$/i.exec(s) ?? /^(.+?)\s+or (?:less|lower|below)$/i.exec(s);
  if (below) { const x = parseNumber(below[1]); return x === undefined ? "The answer isn't a number." : { hi: x }; }
  const above = /^(?:over|above|more than|>=|>|≥)\s*(.+)$/i.exec(s) ?? /^(.+?)\s+or (?:more|higher|above)$/i.exec(s);
  if (above) { const x = parseNumber(above[1]); return x === undefined ? "The answer isn't a number." : { lo: x }; }
  // After the open ranges: "2.5% or less" would otherwise read as 2.5 with a unit.
  const one = parseNumber(s);
  if (one !== undefined) return { value: one };
  const range = /^(.+?)\s*(?:to|–|—|-(?=\s*[-−\d.$]))\s*(.+)$/i.exec(s);
  if (range) {
    const lo = parseNumber(range[1]), hi = parseNumber(range[2]);
    if (lo === undefined || hi === undefined) return "The answer isn't a number.";
    if (lo > hi) return "The range's low end is above its high end.";
    return lo === hi ? { value: lo } : { lo, hi };
  }
  return "The answer isn't a number.";
}
