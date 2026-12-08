import { MarketSpec } from "../types";
import { parseStamp, stamp } from "./history";
import { dayOf, fmDay, isoOf, localDay } from "./dates";
import { Dist, NumericResult, clean, levelsFor, plain, quantileProblem } from "./numeric";
import { MarketCdf, dateFloor } from "./numeric-markets";
import { parseMarketField, truthy } from "./schema";

/**
 * A numeric forecast is a note with `type: forecast` and `kind: number`:
 *
 *   type: forecast
 *   kind: number
 *   question: CPI YoY for November 2026?
 *   value_unit: "%"                         # shown after numbers
 *   value_step: 0.1                         # what answers are reported to (0: continuous)
 *   value_min: 0                            # optional hard bounds
 *   value_max:
 *   quantiles: [3.4, 3.75, 4.1]             # your 10% / 50% / 90% points (or 10/25/50/75/90)
 *   quantiles_initial: [3.3, 3.7, 4.2]
 *   market: kalshi:KXCPIYOY-26NOV           # optional: a range event
 *   linked_at: 2026-12-04 09:30             # linked to it after the forecast was made: compared with it from then
 *   status: open | resolved | void
 *   result_value: 3.7                       # once known
 *   result_range: [66, 67]                  # or the range it's known to be in (either end may be empty)
 *   history:
 *     - "2026-12-07 17:39 · q 3.4 / 3.75 / 4.1 · mkt 3.55:12% 3.65:38% 3.75:70% 3.85:91%"
 *
 * The market part of a history point is its CDF at that moment, at its live edges only. Numeric notes
 * never have `forecast`, `market_p` or `result`, so the yes/no and multiple-choice code (and older
 * versions of the plugin) skip them. Fields are prefixed (`value_…`) because Obsidian gives a property
 * one type across the whole vault.
 *
 * A **date** forecast ("When will X happen?") is the same with `kind: date`, its points as dates and no
 * `value_…` fields:
 *
 *   kind: date
 *   quantiles: [2027-02-15, 2027-05-01, 2027-10-01]
 *   result_date: 2027-04-12                 # once known
 *   result_range: [2027-04-01, 2027-04-30]  # or the window it's known to be in ("not by 2027-12-31": [2028-01-01, ])
 *   history:
 *     - "2026-12-07 17:39 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · mkt 2026-12-31:8% 2027-06-30:31%"
 *
 * Inside, a date is its day number (dates.ts) with a step of 1, so the maths is the number forecast's. A
 * market part gives each deadline's chance that it has happened by then ("by 2026-12-31: 8%").
 */

export interface NumericPoint {
  /** ms epoch (local time). */
  t: number;
  /** Your points at the note's levels. */
  qs: number[];
  /** The market's CDF then (live edges only), when it's linked and had prices. */
  mkt?: MarketCdf;
}

export interface NumericForecast {
  kind: "number" | "date";
  path: string;
  basename: string;
  question: string;
  market?: MarketSpec;
  unit: string;
  step: number;
  min?: number;
  max?: number;
  /** Your latest and first points, and their levels (0.1/0.5/0.9 or 0.1/0.25/0.5/0.75/0.9). */
  qs: number[];
  qsInitial?: number[];
  levels: number[];
  created?: string;
  updated?: string;
  resolves?: string;
  topic?: string;
  status: "open" | "resolved" | "void";
  result?: NumericResult;
  resolvedOn?: string;
  resolvedAt?: number;
  source?: string;
  excluded: boolean;
  blind?: boolean;
  /**
   * ms; from `linked_at`, set when the forecast was linked to its market after it was made. A history point
   * at that minute pairs your forecast then with the market's first reading; it isn't a forecast you made.
   */
  linkedAt?: number;
  /** Every committed point, oldest first. Never empty. */
  history: NumericPoint[];
}

/** The note says it's a numeric forecast (whether or not the rest is valid). */
export const isNumericFm = (fm: Record<string, unknown> | undefined): boolean => fmKind(fm) !== undefined;

/** "number" or "date" for a number or date forecast note's `kind`; undefined for anything else. */
export function fmKind(fm: Record<string, unknown> | undefined): "number" | "date" | undefined {
  const k = fm && typeof fm.kind === "string" ? fm.kind.trim().toLowerCase() : "";
  return k === "number" || k === "date" ? k : undefined;
}

/** A number from frontmatter: a number, or a string as the Properties panel may store it. */
export function fmNumber(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string" || !v.trim()) return undefined;
  const n = Number(v.trim().replace(/,/g, ""));
  return Number.isFinite(n) ? n : undefined;
}

/** A list of numbers (each a number or a numeric string), or a "1, 2, 3" string; undefined if any isn't one. */
export function fmNumbers(v: unknown): number[] | undefined {
  const items = Array.isArray(v) ? v : typeof v === "string" && v.includes(",") ? v.split(/\s*,\s*/) : undefined;
  if (!items) return undefined;
  const ns = items.map(fmNumber);
  return ns.every((n): n is number => n !== undefined) ? ns : undefined;
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" ? (v.trim() === "" ? undefined : v) : typeof v === "number" || typeof v === "boolean" ? String(v) : undefined;
const date = (v: unknown) => {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? undefined : v.toISOString().slice(0, 10);
  const d = str(v)?.slice(0, 10);
  return d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : undefined;
};

/** A list of dates (each a date string or Date), or a "2027-01-01, 2027-02-01" string; undefined if any isn't one. */
export function fmDays(v: unknown): number[] | undefined {
  const items = Array.isArray(v) ? v : typeof v === "string" && v.includes(",") ? v.split(/\s*,\s*/) : undefined;
  if (!items) return undefined;
  const ns = items.map(fmDay);
  return ns.every((n): n is number => n !== undefined) ? ns : undefined;
}

/** `result_range`: [lo, hi], either end empty for open; undefined unless at least one end is set and lo ≤ hi. Dates with `dates`. */
export function parseResultRange(v: unknown, dates = false): { lo?: number; hi?: number } | undefined {
  if (!Array.isArray(v) || v.length !== 2) return undefined;
  const end = (x: unknown) => (x === null || x === undefined || x === "" ? null : dates ? fmDay(x) : fmNumber(x));
  const lo = end(v[0]), hi = end(v[1]);
  if (lo === undefined || hi === undefined || (lo === null && hi === null)) return undefined;
  if (lo !== null && hi !== null && lo > hi) return undefined;
  return { ...(lo !== null ? { lo } : {}), ...(hi !== null ? { hi } : {}) };
}

// ---------- History ----------

const pctStr = (p: number) => `${Number((p * 100).toFixed(2))}%`;

/** "2026-12-07 17:39 · q 3.4 / 3.75 / 4.1 · mkt 3.55:12% 3.65:38%". */
/**
 * "2026-12-07 17:39 · q 3.4 / 3.75 / 4.1 · mkt 3.55:12% 3.65:38%". For a date forecast (`dates`), points
 * and deadlines are written as dates: an edge (half a day after the deadline) as its deadline.
 */
export function formatNumericPoint(h: NumericPoint, dates = false): string {
  const q = dates ? (x: number) => isoOf(x) : plain;
  const e = dates ? (x: number) => isoOf(x - 0.5) : plain;
  const mkt = h.mkt && h.mkt.edges.length ? ` · mkt ${h.mkt.edges.map((x, i) => `${e(x)}:${pctStr(h.mkt!.cum[i])}`).join(" ")}` : "";
  return `${stamp(h.t)} · q ${h.qs.map(q).join(" / ")}${mkt}`;
}

const N = String.raw`-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?`;
const DT = String.raw`\d{4}-\d{2}-\d{2}`;
const V = String.raw`(?:${DT}(?![ T]\d)|${N})`;
const NPOINT_RE = new RegExp(String.raw`^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2})\s*·\s*q\s*(${V}(?:\s*\/\s*${V})*)(?:\s*·\s*mkt\s*(.*))?$`, "i");
const EDGE_RE = new RegExp(String.raw`^(${DT}|${N}):(\d+(?:\.\d+)?)%$`, "i");

/**
 * A history line, or undefined. A market part that doesn't read (or isn't increasing) is dropped. With
 * `dates`, values are dates (numbers refused) and a market part gets its lower end (the day of the point)
 * and open top; without, dates are refused.
 */
export function parseNumericPoint(s: unknown, dates = false): NumericPoint | undefined {
  if (typeof s !== "string") return undefined;
  const m = NPOINT_RE.exec(s.trim());
  if (!m) return undefined;
  const t = parseStamp(m[1]);
  const val = (x: string) => (dates ? dayOf(x) ?? NaN : /^\d{4}-\d{2}-\d{2}$/.test(x) ? NaN : Number(x));
  const qs = m[2].split("/").map((x) => val(x.trim()));
  if (t === undefined || !levelsFor(qs.length) || qs.some((q) => !Number.isFinite(q))) return undefined;
  let mkt: MarketCdf | undefined;
  if (m[3]) {
    const edges: number[] = [], cum: number[] = [];
    let ok = true;
    for (const tok of m[3].trim().split(/\s+/)) {
      const e = EDGE_RE.exec(tok);
      if (!e) { ok = false; break; }
      edges.push(dates ? val(e[1]) + 0.5 : val(e[1]));
      cum.push(clean(Number(e[2]) / 100));
    }
    ok = ok && edges.length > 0 && edges.every((x, i) => Number.isFinite(x) && (i === 0 || x > edges[i - 1]))
      && cum.every((c, i) => c >= 0 && c <= 1 && (i === 0 || c >= cum[i - 1]));
    if (ok) mkt = dates ? { edges, cum, lo: dateFloor(localDay(t), edges), openTop: true } : { edges, cum };
  }
  return { t, qs, ...(mkt ? { mkt } : {}) };
}

export function parseNumericHistory(v: unknown, dates = false): NumericPoint[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => parseNumericPoint(x, dates)).filter((x): x is NumericPoint => !!x).sort((a, b) => a.t - b.t);
}

// ---------- Parsing a note ----------

/** A numeric forecast from frontmatter, or null if this note isn't a (valid) one. */
export function numericFromFrontmatter(path: string, basename: string, fm: Record<string, unknown> | undefined): NumericForecast | null {
  if (!fm || (str(fm.type) ?? "").toLowerCase() !== "forecast") return null;
  const kind = fmKind(fm);
  if (!kind) return null;
  const dates = kind === "date";
  const list = dates ? fmDays : fmNumbers;
  const qs = list(fm.quantiles);
  const step = dates ? 1 : Math.max(0, fmNumber(fm.value_step) ?? 0);
  const min = dates ? undefined : fmNumber(fm.value_min), max = dates ? undefined : fmNumber(fm.value_max);
  if (!qs || quantileProblem(qs, step, min, max)) return null;
  const levels = levelsFor(qs.length)!;
  const qi = list(fm.quantiles_initial);
  const qsInitial = qi && qi.length === qs.length && !quantileProblem(qi, step, min, max) ? qi : undefined;
  const rv = dates ? fmDay(fm.result_date) : fmNumber(fm.result_value), rr = parseResultRange(fm.result_range, dates);
  const result: NumericResult | undefined = rv !== undefined ? { value: rv } : rr;
  const rawStatus = (str(fm.status) ?? "open").toLowerCase();
  const status: NumericForecast["status"] = rawStatus === "void" ? "void" : rawStatus === "resolved" && result ? "resolved" : "open";
  const created = date(fm.created);
  const updated = str(fm.updated);
  const resolvedOn = date(fm.resolved);
  const resolvedAt = status === "open" ? undefined : parseStamp(str(fm.resolved_at) ?? "") ?? (resolvedOn ? parseStamp(resolvedOn) : undefined);
  let history = parseNumericHistory(fm.history, dates).filter((h) => h.qs.length === qs.length);
  if (!history.length) {
    const t = parseStamp(updated ?? "") ?? parseStamp(created ?? "") ?? 0;
    history = [{ t, qs }];
  }
  const market = parseMarketField(fm.market, undefined);
  const linked = !!market && market.provider !== "manifold";
  const linkedAt = linked ? parseStamp(str(fm.linked_at) ?? "") : undefined;
  return {
    kind,
    path, basename,
    question: str(fm.question) ?? basename,
    ...(linked ? { market: { provider: market.provider, id: market.id } } : {}),
    unit: dates ? "" : str(fm.value_unit)?.trim() ?? "",
    step,
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    qs, levels,
    ...(qsInitial ? { qsInitial } : {}),
    created, updated,
    resolves: date(fm.resolves),
    topic: str(fm.topic)?.trim() || undefined,
    status,
    ...(status === "resolved" ? { result } : {}),
    resolvedOn, resolvedAt,
    source: str(fm.resolution_source),
    excluded: truthy(fm.exclude_from_stats),
    ...(truthy(fm.blind) ? { blind: true } : {}),
    ...(linkedAt !== undefined ? { linkedAt } : {}),
    history,
  };
}

/**
 * Your distribution: the latest points, or those of a history point. A date forecast's starts on the day
 * the points were given (`t`, by default the latest point's time): nothing can have happened before.
 */
export const distOf = (f: NumericForecast, qs: number[] = f.qs, t: number = f.history[f.history.length - 1].t): Dist => ({
  qs, levels: f.levels, step: f.step, ...(f.min !== undefined ? { min: f.min } : {}), ...(f.max !== undefined ? { max: f.max } : {}),
  ...(f.kind === "date" && t > 0 ? { floor: localDay(t) - 0.5 } : {}),
});

/**
 * Index into `h` (oldest first) of the point written when the forecast was linked to its market later, or
 * -1: the first point with a market reading, at `linkedAt`, after one of yours. It isn't a forecast you made.
 */
export function numericLinkPoint(f: NumericForecast, h: NumericPoint[] = f.history): number {
  if (f.linkedAt === undefined) return -1;
  const i = h.findIndex((pt) => pt.mkt !== undefined);
  return i > 0 && h[i].t === f.linkedAt ? i : -1;
}

/** Your forecasts, oldest first, without the point written when it was linked later. */
export function ownNumericPoints(f: NumericForecast, h: NumericPoint[] = f.history): NumericPoint[] {
  const k = numericLinkPoint(f, h);
  return k < 0 ? h : h.filter((_, i) => i !== k);
}
