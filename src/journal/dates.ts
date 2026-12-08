import { NumericResult } from "./numeric";

/**
 * Calendar dates for date forecasts ("When will X happen?"). A date is a whole **day number**: days since
 * 1970-01-01, a calendar date with no time zone (computed in UTC so it never shifts). With a step of one
 * day, the number-forecast maths in numeric.ts works on dates unchanged. Everything here is pure.
 */

const DAY_MS = 86_400_000;

export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const SHORT = MONTHS.map((m) => m.slice(0, 3));

/** The day number of a calendar date, or undefined if there's no such date (2027-02-30). */
export function dayFromParts(y: number, m: number, d: number): number | undefined {
  if (![y, m, d].every(Number.isInteger) || m < 1 || m > 12 || d < 1 || y < 1000 || y > 9999) return undefined;
  const t = Date.UTC(y, m - 1, d);
  const back = new Date(t);
  if (back.getUTCDate() !== d || back.getUTCMonth() !== m - 1) return undefined;
  return t / DAY_MS;
}

/** The parts of a day number: [year, month 1–12, day]. */
export function partsOf(day: number): [number, number, number] {
  const t = new Date(Math.round(day) * DAY_MS);
  return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
}

/** "2027-05-01" -> its day number; undefined for anything else. */
export function dayOf(iso: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  return m ? dayFromParts(Number(m[1]), Number(m[2]), Number(m[3])) : undefined;
}

/** A day number as "YYYY-MM-DD". */
export const isoOf = (day: number): string => new Date(Math.round(day) * DAY_MS).toISOString().slice(0, 10);

/**
 * A date from frontmatter: "2027-05-01" (also with a time after it), or a Date object as some YAML parsers
 * and sync tools make of an unquoted date (its UTC date is the one written).
 */
export function fmDay(v: unknown): number | undefined {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return undefined;
    return dayFromParts(v.getUTCFullYear(), v.getUTCMonth() + 1, v.getUTCDate());
  }
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return /^\d{4}-\d{2}-\d{2}(?:$|[ T])/.test(s) ? dayOf(s.slice(0, 10)) : undefined;
}

/** The calendar day of a moment, where you are. */
export function localDay(t: number): number {
  const d = new Date(t);
  return dayFromParts(d.getFullYear(), d.getMonth() + 1, d.getDate())!;
}

const etFormat = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "numeric", day: "numeric" });

/** The calendar day of a moment in New York, where Kalshi and Polymarket deadlines are set. */
export function etDay(t: number): number {
  const parts = Object.fromEntries(etFormat.formatToParts(new Date(t)).map((p) => [p.type, p.value]));
  return dayFromParts(Number(parts.year), Number(parts.month), Number(parts.day))!;
}

/** "May 1, 2027". */
export function fmtDate(day: number): string {
  const [y, m, d] = partsOf(day);
  return `${SHORT[m - 1]} ${d}, ${y}`;
}

/** "May 1 – Jun 30, 2027", "Dec 20, 2026 – Jan 5, 2027", or one date when they're the same day. */
export function fmtDateRange(lo: number, hi: number): string {
  if (Math.round(lo) === Math.round(hi)) return fmtDate(lo);
  const [y1, m1, d1] = partsOf(lo), [y2] = partsOf(hi);
  return y1 === y2 ? `${SHORT[m1 - 1]} ${d1} – ${fmtDate(hi)}` : `${fmtDate(lo)} – ${fmtDate(hi)}`;
}

// ---------- Reading dates in text ----------

const MONTH_RE = String.raw`(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?`;
const monthNo = (s: string) => SHORT.findIndex((m) => s.toLowerCase().startsWith(m.toLowerCase())) + 1;

/** A date as text, perhaps with parts missing: "December 31, 2026", "December 31", "Oct 2026", "2028". */
export interface LooseDate { y?: number; m?: number; d?: number }

/**
 * The whole of `s` as a date: "2027-05-01", "May 1, 2027", "May 1 2027", "1 May 2027", "May 1" (no year),
 * "May 2027", "2027". Undefined for anything else (slashed dates are ambiguous, so they're refused).
 */
export function parseLooseDate(s: string): LooseDate | undefined {
  const t = s.trim().replace(/\s+/g, " ").replace(/(\d)(?:st|nd|rd|th)\b/gi, "$1");
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (m) return dayOf(t) === undefined ? undefined : { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
  const check = (r: LooseDate): LooseDate | undefined => {
    if (r.d !== undefined && (r.d < 1 || r.d > 31)) return undefined;
    // A full date must exist; without a year, Feb 29 is fine (some year has it).
    if (r.y !== undefined && r.d !== undefined && dayFromParts(r.y, r.m!, r.d) === undefined) return undefined;
    if (r.y === undefined && r.d !== undefined && dayFromParts(2028, r.m!, r.d) === undefined) return undefined;
    return r;
  };
  m = new RegExp(String.raw`^${MONTH_RE} (\d{1,2})(?:,? (\d{4}))?$`, "i").exec(t);
  if (m) return check({ m: monthNo(m[1]), d: Number(m[2]), ...(m[3] ? { y: Number(m[3]) } : {}) });
  m = new RegExp(String.raw`^(\d{1,2}) ${MONTH_RE},? (\d{4})$`, "i").exec(t);
  if (m) return check({ m: monthNo(m[2]), d: Number(m[1]), y: Number(m[3]) });
  m = new RegExp(String.raw`^${MONTH_RE},? (\d{4})$`, "i").exec(t);
  if (m) return { m: monthNo(m[1]), y: Number(m[2]) };
  m = /^(\d{4})$/.exec(t);
  if (m && Number(m[1]) >= 1900) return { y: Number(m[1]) };
  return undefined;
}

/** The days a full-year loose date covers: a day, a month or a year. Undefined without a year. */
export function windowOf(r: LooseDate): { lo: number; hi: number } | undefined {
  if (r.y === undefined) return undefined;
  if (r.m === undefined) return { lo: dayFromParts(r.y, 1, 1)!, hi: dayFromParts(r.y, 12, 31)! };
  if (r.d === undefined) {
    const lo = dayFromParts(r.y, r.m, 1)!;
    const next = r.m === 12 ? dayFromParts(r.y + 1, 1, 1)! : dayFromParts(r.y, r.m + 1, 1)!;
    return { lo, hi: next - 1 };
  }
  const d = dayFromParts(r.y, r.m, r.d)!;
  return { lo: d, hi: d };
}

/**
 * A date answer as typed in Resolve: "2027-04-12", "April 12, 2027", "April 2027" (some day that month),
 * "Apr 1 – Apr 30, 2027", "2027-04-01 to 2027-04-30", "before May 2027", "by May 1, 2027",
 * "after June 2027", "not by 2027-12-31". A message if it can't be read.
 */
export function parseDateAnswer(input: string): NumericResult | string {
  const s = input.trim();
  if (!s) return "Enter the date.";
  const win = (t: string) => { const r = parseLooseDate(t); return r ? windowOf(r) : undefined; };
  const NOT = "That isn't a date (try 2027-04-12, April 12, 2027 or April 2027).";
  let m = /^(?:before|earlier than)\s+(.+)$/i.exec(s);
  if (m) { const w = win(m[1]); return w ? { hi: w.lo - 1 } : NOT; }
  m = /^(?:by|on or before|no later than)\s+(.+)$/i.exec(s);
  if (m) { const w = win(m[1]); return w ? { hi: w.hi } : NOT; }
  m = /^(?:not by|after|later than)\s+(.+)$/i.exec(s);
  if (m) { const w = win(m[1]); return w ? { lo: w.hi + 1 } : NOT; }
  const one = win(s);
  if (one) return one.lo === one.hi ? { value: one.lo } : one;
  m = /^(.+?)\s*(?:\bto\b|–|—|\s-\s)\s*(.+)$/i.exec(s);
  if (m) {
    let a = parseLooseDate(m[1]);
    const b = parseLooseDate(m[2]);
    // "Apr 1 – Apr 30, 2027": the first date takes the second's year.
    if (a && b && a.y === undefined && b.y !== undefined) a = { ...a, y: b.y };
    const wa = a ? windowOf(a) : undefined, wb = b ? windowOf(b) : undefined;
    if (!wa || !wb) return NOT;
    if (wa.lo > wb.hi) return "The first date is after the second.";
    return wa.lo === wb.hi ? { value: wa.lo } : { lo: wa.lo, hi: wb.hi };
  }
  return NOT;
}

// ---------- Axis ticks ----------

const DAY_STEPS = [1, 2, 7, 14];
const MONTH_STEPS = [1, 2, 3, 6, 12, 24, 60, 120];

/** Day numbers for at most `max` ticks between lo and hi: days, weeks, or the first of months / years. */
export function dateTicks(lo: number, hi: number, max = 5): number[] {
  if (!(hi > lo)) return [Math.round(lo)];
  for (const s of DAY_STEPS) {
    const first = Math.ceil(lo / s) * s;
    if (Math.floor((hi - first) / s) + 1 <= max) {
      const out: number[] = [];
      for (let d = first; d <= hi; d += s) out.push(d);
      if (out.length) return out;
    }
  }
  const [y0, m0] = partsOf(Math.ceil(lo));
  for (const s of MONTH_STEPS) {
    const out: number[] = [];
    // Month index from year 0, aligned to the step (quarters start in Jan / Apr / Jul / Oct).
    let k = Math.ceil((y0 * 12 + (m0 - 1)) / s) * s;
    for (;; k += s) {
      const d = dayFromParts(Math.floor(k / 12), (k % 12) + 1, 1)!;
      if (d < lo) continue;
      if (d > hi) break;
      out.push(d);
    }
    if (out.length <= max && out.length) return out;
  }
  return [Math.round(lo)];
}

/** A tick's label: "May 1" for days, "May 2027" for months, "2027" for years. */
export function tickLabel(day: number, ticks: number[]): string {
  const [y, m, d] = partsOf(day);
  if (ticks.some((t) => partsOf(t)[2] !== 1)) return `${SHORT[m - 1]} ${d}`;
  if (ticks.length > 1 && ticks.every((t) => partsOf(t)[1] === 1)) return String(y);
  return `${SHORT[m - 1]} ${y}`;
}

// ---------- Times from the market APIs ----------

/**
 * A timestamp from Kalshi or Polymarket as ms, or undefined. Polymarket's `closedTime` is
 * "2026-11-01 06:06:52.154167+00": a space, six fraction digits and a bare "+00" offset, which Safari's
 * engine (Obsidian on iOS) refuses, so it's put in ISO form first.
 */
export function apiTime(s: unknown): number | undefined {
  if (typeof s !== "string" || !s.trim()) return undefined;
  let t = s.trim().replace(" ", "T");
  t = t.replace(/(\.\d{3})\d+/, "$1").replace(/([+-]\d{2})$/, "$1:00").replace(/\+00:00$/, "Z");
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(t)) t += "Z";
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? undefined : ms;
}

/** Full dates written in text ("…by December 1, 2026?"), in order. */
export function datesIn(text: string): { y: number; m: number; d: number }[] {
  const re = new RegExp(String.raw`\b${MONTH_RE}\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b`, "gi");
  const out: { y: number; m: number; d: number }[] = [];
  for (const m of text.matchAll(re)) {
    const r = { y: Number(m[3]), m: monthNo(m[1]), d: Number(m[2]) };
    if (dayFromParts(r.y, r.m, r.d) !== undefined) out.push(r);
  }
  return out;
}
