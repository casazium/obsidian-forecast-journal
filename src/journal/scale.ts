import { fmtDate, fmtDateRange, isoOf } from "./dates";
import { NumericResult, clean, fmtValue } from "./numeric";
import { MarketCdf, marketQuantile, readable } from "./numeric-markets";

/**
 * How a number or date forecast's values read. Every value shown or written for one goes through here,
 * so a date never shows up as its day number. A NumericForecast is a Scale; so are a new forecast's settings.
 */
export interface Scale {
  /** Absent: a number. */
  kind?: "number" | "date";
  unit: string;
  step: number;
}

export const isDateScale = (s: Scale) => s.kind === "date";

/** One value: "3.75%", "$1,200", "May 1, 2027". */
export function fmtX(s: Scale, x: number): string {
  return isDateScale(s) ? fmtDate(x) : fmtValue(x, s.unit, s.step);
}

/** One value without its unit (for the low end of a range): "3.4", or "$3.4" since "$" goes on every number. */
function bareX(s: Scale, x: number): string {
  return s.unit.trim() === "$" ? fmtX(s, x) : fmtValue(x, "", s.step);
}

/**
 * Your points: "3.4 – 4.1% (median 3.75%)", "Feb 15 – Oct 1, 2027 (median May 1, 2027)", or with five
 * "3.4 / 3.6 / 3.75 / 3.9 / 4.1%". The unit is given once per range ("12,000 – 19,000 cars"), except "$".
 */
export function rangeText(qs: number[], s: Scale): string {
  if (isDateScale(s)) {
    if (qs.length === 3) return qs[0] === qs[2] ? fmtDate(qs[1]) : `${fmtDateRange(qs[0], qs[2])} (median ${fmtDate(qs[1])})`;
    return qs.map(fmtDate).join(" / ");
  }
  if (qs.length === 3) {
    if (qs[0] === qs[2]) return fmtX(s, qs[1]);
    return `${bareX(s, qs[0])} – ${fmtX(s, qs[2])} (median ${fmtX(s, qs[1])})`;
  }
  return [...qs.slice(0, -1).map((x) => bareX(s, x)), fmtX(s, qs[qs.length - 1])].join(" / ");
}

/** The answer: "3.7%", "66 – 67°F", "38,000 or less", "4.4% or more"; "Apr 12, 2027", "Apr 1 – Apr 30, 2027", "by …", "after …". */
export function resultText(r: NumericResult, s: Scale): string {
  if (isDateScale(s)) {
    if ("value" in r) return fmtDate(r.value);
    if (r.lo !== undefined && r.hi !== undefined) return fmtDateRange(r.lo, r.hi);
    if (r.hi !== undefined) return `by ${fmtDate(r.hi)}`;
    return r.lo !== undefined ? `after ${fmtDate(r.lo - 1)}` : "unknown";
  }
  const v = (x: number) => fmtX(s, x);
  if ("value" in r) return v(r.value);
  if (r.lo !== undefined && r.hi !== undefined) return `${v(r.lo)} – ${v(r.hi)}`;
  if (r.hi !== undefined) return `${v(r.hi)} or less`;
  return r.lo !== undefined ? `${v(r.lo)} or more` : "unknown";
}

/** The last day a date market's deadlines cover ("by" that day). */
export const lastDeadline = (c: MarketCdf): number => Math.round(c.edges[c.edges.length - 1] - 0.5);

/**
 * A value read off the market (its median, a point of its band). A date market can't say how late after
 * its last deadline (its `marketQuantile` is Infinity there): "after Dec 31, 2027".
 */
export function marketX(s: Scale, x: number, c: MarketCdf): string {
  return Number.isFinite(x) ? fmtX(s, x) : `after ${fmtDate(lastDeadline(c))}`;
}

/** The market's median at a point, when it had enough of a reading (Infinity: after a date market's last deadline). */
export const marketMedian = (c: MarketCdf | undefined): number | undefined => (c && readable(c) ? marketQuantile(c, 0.5) : undefined);

/** The market's median as text, or undefined without a reading. */
export function marketMedianText(s: Scale, c: MarketCdf | undefined): string | undefined {
  const m = marketMedian(c);
  return m === undefined ? undefined : marketX(s, m, c!);
}

/** A value for a CSV cell: the number, or a date as YYYY-MM-DD ("after YYYY-MM-DD" past a market's deadlines). */
export function cellX(s: Scale, x: number | undefined, c?: MarketCdf): string | number {
  if (x === undefined) return "";
  if (!isDateScale(s)) return clean(x);
  if (!Number.isFinite(x)) return c ? `after ${isoOf(lastDeadline(c))}` : "";
  return isoOf(x);
}

/**
 * A value read off the market for a CSV cell: as `cellX`, with a number rounded to a tenth of its step, as the
 * dashboard and the practice reveal show it (2.72 rather than 2.71666666667 for a step of 0.1). Without a step
 * it's left as it is.
 */
export function marketCell(s: Scale, x: number | undefined, c?: MarketCdf): string | number {
  if (x === undefined || isDateScale(s) || !Number.isFinite(x) || !(s.step > 0)) return cellX(s, x, c);
  const unit = s.step / 10;
  return clean(Math.round(x / unit) * unit);
}
