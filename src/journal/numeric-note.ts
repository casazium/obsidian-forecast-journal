import { MarketSpec } from "../types";
import { parseStamp, stamp } from "./history";
import { Dist, NumericResult, clean, levelsFor, plain, quantileProblem } from "./numeric";
import { MarketCdf } from "./numeric-markets";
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
  kind: "number";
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
  /** Every committed point, oldest first. Never empty. */
  history: NumericPoint[];
}

/** The note says it's a numeric forecast (whether or not the rest is valid). */
export const isNumericFm = (fm: Record<string, unknown> | undefined): boolean =>
  !!fm && typeof fm.kind === "string" && fm.kind.trim().toLowerCase() === "number";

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

/** `result_range`: [lo, hi], either end empty for open; undefined unless at least one end is set and lo ≤ hi. */
export function parseResultRange(v: unknown): { lo?: number; hi?: number } | undefined {
  if (!Array.isArray(v) || v.length !== 2) return undefined;
  const end = (x: unknown) => (x === null || x === undefined || x === "" ? null : fmNumber(x));
  const lo = end(v[0]), hi = end(v[1]);
  if (lo === undefined || hi === undefined || (lo === null && hi === null)) return undefined;
  if (lo !== null && hi !== null && lo > hi) return undefined;
  return { ...(lo !== null ? { lo } : {}), ...(hi !== null ? { hi } : {}) };
}

// ---------- History ----------

const pctStr = (p: number) => `${Number((p * 100).toFixed(2))}%`;

/** "2026-12-07 17:39 · q 3.4 / 3.75 / 4.1 · mkt 3.55:12% 3.65:38%". */
export function formatNumericPoint(h: NumericPoint): string {
  const mkt = h.mkt && h.mkt.edges.length ? ` · mkt ${h.mkt.edges.map((e, i) => `${plain(e)}:${pctStr(h.mkt!.cum[i])}`).join(" ")}` : "";
  return `${stamp(h.t)} · q ${h.qs.map(plain).join(" / ")}${mkt}`;
}

const N = String.raw`-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?`;
const NPOINT_RE = new RegExp(String.raw`^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2})\s*·\s*q\s*(${N}(?:\s*\/\s*${N})*)(?:\s*·\s*mkt\s*(.*))?$`, "i");
const EDGE_RE = new RegExp(String.raw`^(${N}):(\d+(?:\.\d+)?)%$`, "i");

/** A history line, or undefined. A market part that doesn't read (or isn't increasing) is dropped. */
export function parseNumericPoint(s: unknown): NumericPoint | undefined {
  if (typeof s !== "string") return undefined;
  const m = NPOINT_RE.exec(s.trim());
  if (!m) return undefined;
  const t = parseStamp(m[1]);
  const qs = m[2].split("/").map((x) => Number(x.trim()));
  if (t === undefined || !levelsFor(qs.length) || qs.some((q) => !Number.isFinite(q))) return undefined;
  let mkt: MarketCdf | undefined;
  if (m[3]) {
    const edges: number[] = [], cum: number[] = [];
    let ok = true;
    for (const tok of m[3].trim().split(/\s+/)) {
      const e = EDGE_RE.exec(tok);
      if (!e) { ok = false; break; }
      edges.push(Number(e[1]));
      cum.push(clean(Number(e[2]) / 100));
    }
    ok = ok && edges.length > 0 && edges.every((x, i) => Number.isFinite(x) && (i === 0 || x > edges[i - 1]))
      && cum.every((c, i) => c >= 0 && c <= 1 && (i === 0 || c >= cum[i - 1]));
    if (ok) mkt = { edges, cum };
  }
  return { t, qs, ...(mkt ? { mkt } : {}) };
}

export function parseNumericHistory(v: unknown): NumericPoint[] {
  if (!Array.isArray(v)) return [];
  return v.map(parseNumericPoint).filter((x): x is NumericPoint => !!x).sort((a, b) => a.t - b.t);
}

// ---------- Parsing a note ----------

/** A numeric forecast from frontmatter, or null if this note isn't a (valid) one. */
export function numericFromFrontmatter(path: string, basename: string, fm: Record<string, unknown> | undefined): NumericForecast | null {
  if (!fm || (str(fm.type) ?? "").toLowerCase() !== "forecast" || !isNumericFm(fm)) return null;
  const qs = fmNumbers(fm.quantiles);
  const step = Math.max(0, fmNumber(fm.value_step) ?? 0);
  const min = fmNumber(fm.value_min), max = fmNumber(fm.value_max);
  if (!qs || quantileProblem(qs, step, min, max)) return null;
  const levels = levelsFor(qs.length)!;
  const qi = fmNumbers(fm.quantiles_initial);
  const qsInitial = qi && qi.length === qs.length && !quantileProblem(qi, step, min, max) ? qi : undefined;
  const rv = fmNumber(fm.result_value), rr = parseResultRange(fm.result_range);
  const result: NumericResult | undefined = rv !== undefined ? { value: rv } : rr;
  const rawStatus = (str(fm.status) ?? "open").toLowerCase();
  const status: NumericForecast["status"] = rawStatus === "void" ? "void" : rawStatus === "resolved" && result ? "resolved" : "open";
  const created = date(fm.created);
  const updated = str(fm.updated);
  const resolvedOn = date(fm.resolved);
  const resolvedAt = status === "open" ? undefined : parseStamp(str(fm.resolved_at) ?? "") ?? (resolvedOn ? parseStamp(resolvedOn) : undefined);
  let history = parseNumericHistory(fm.history).filter((h) => h.qs.length === qs.length);
  if (!history.length) {
    const t = parseStamp(updated ?? "") ?? parseStamp(created ?? "") ?? 0;
    history = [{ t, qs }];
  }
  const market = parseMarketField(fm.market, undefined);
  return {
    kind: "number",
    path, basename,
    question: str(fm.question) ?? basename,
    ...(market && market.provider !== "manifold" ? { market: { provider: market.provider, id: market.id } } : {}),
    unit: str(fm.value_unit)?.trim() ?? "",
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
    history,
  };
}

/** Your distribution: the latest points, or those of a history point. */
export const distOf = (f: NumericForecast, qs: number[] = f.qs): Dist => ({
  qs, levels: f.levels, step: f.step, ...(f.min !== undefined ? { min: f.min } : {}), ...(f.max !== undefined ? { max: f.max } : {}),
});
