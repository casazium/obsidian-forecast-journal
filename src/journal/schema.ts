import { MarketSpec } from "../types";
import { HistoryPoint, parseHistory, parseStamp, synthesizeHistory } from "./history";

/**
 * A forecast is a note whose frontmatter has `type: forecast`.
 *
 *   type: forecast
 *   question: "Will X happen by Y?"
 *   market: polymarket:some-slug        # optional
 *   outcome: No                         # optional, Polymarket only
 *   forecast: 0.35                      # your latest probability
 *   market_p: 0.52                      # market price when you made that forecast
 *   forecast_initial / market_p_initial # first pair, never changed
 *   created / updated / resolves        # dates
 *   topic: Politics                     # optional, for the per-topic breakdown
 *   status: open | resolved | void
 *   result: yes | no                    # once resolved
 *   resolved: 2027-03-19
 *   resolution_source: kalshi | polymarket | manual
 *   exclude_from_stats: true            # optional: keep out of every score on the dashboard
 *
 * Scoring always pairs `forecast` with `market_p` taken at the same moment, so
 * "you vs the market" compares like with like.
 */
export interface Forecast {
  path: string;
  basename: string;
  question: string;
  market?: MarketSpec;
  forecast: number;
  marketP?: number;
  forecastInitial?: number;
  marketPInitial?: number;
  created?: string;
  updated?: string;
  resolves?: string;
  topic?: string;
  status: "open" | "resolved" | "void";
  result?: "yes" | "no";
  resolvedOn?: string;
  /** ms; from `resolved_at` (or the `resolved` date) */
  resolvedAt?: number;
  source?: string;
  /** Link back to the note an inline forecast was written in, if any. */
  origin?: string;
  /** `exclude_from_stats: true`: left out of every score, calibration and breakdown. */
  excluded: boolean;
  /** Every committed (you, market) pair, oldest first. Never empty. */
  history: HistoryPoint[];
  /** False when `history` was reconstructed because the note has no `history` field yet. */
  hasStoredHistory: boolean;
}

const prob = (v: unknown): number | undefined => {
  if (v === null || v === undefined || v === "") return undefined;
  const n = typeof v === "number" ? v : typeof v === "string" ? parseProbability(v) : undefined;
  return n !== undefined && n >= 0 && n <= 1 ? n : undefined;
};

/**
 * "35", "35%", "0.35" -> 0.35. A bare number of 1 or more is a percentage ("1" is 1%, as in an inline
 * forecast), below 1 a fraction. Results are rounded to 10 decimals so "99.9%" is exactly 0.999.
 */
export function parseProbability(s: string): number | undefined {
  const raw = s.trim();
  const percent = raw.endsWith("%"); // "1%" and "0.5%" are percentages, whatever their size
  const t = raw.replace(/%$/, "").trim();
  if (!t) return undefined;
  const n = Number(t);
  if (!Number.isFinite(n)) return undefined;
  const p = Math.round((percent || n >= 1 ? n / 100 : n) * 1e10) / 1e10;
  return p >= 0 && p <= 1 ? p : undefined;
}

export function fmtPct(p?: number, digits = 0): string {
  if (p === undefined) return "—";
  const v = p * 100;
  // Keep one decimal for extreme prices so 0.4% doesn't read as 0%.
  const d = digits === 0 && v > 0 && v < 100 && (v < 1 || v > 99) ? 1 : digits;
  return `${v.toFixed(d)}%`;
}

export function parseMarketField(market: unknown, outcome: unknown): MarketSpec | undefined {
  if (typeof market !== "string") return undefined;
  const m = /^(kalshi|polymarket)\s*:\s*(\S+)$/i.exec(market.trim());
  if (!m) return undefined;
  const provider = m[1].toLowerCase() as MarketSpec["provider"];
  return {
    provider,
    id: provider === "kalshi" ? m[2].toUpperCase() : m[2],
    outcome: provider === "polymarket" && typeof outcome === "string" && outcome.trim() ? outcome.trim() : undefined,
  };
}

/** Scalar frontmatter value as a string; objects and lists aren't valid here. */
const str = (v: unknown): string | undefined =>
  typeof v === "string" ? (v === "" ? undefined : v) : typeof v === "number" || typeof v === "boolean" ? String(v) : undefined;
// YAML may turn dates into Date objects in some tools; normalise to YYYY-MM-DD, and ignore anything
// that isn't a date (so "resolves: someday" can't sort as a date or trip the reminders).
const date = (v: unknown) => {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? undefined : v.toISOString().slice(0, 10);
  const d = str(v)?.slice(0, 10);
  return d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : undefined;
};

/** true / "true" / "yes" / "1" (any case); anything else, including a missing field, is false. */
export const truthy = (v: unknown): boolean =>
  v === true || v === 1 || (typeof v === "string" && ["true", "yes", "1"].includes(v.trim().toLowerCase()));

/** Build a Forecast from frontmatter, or null if this note isn't a (valid) forecast. */
export function fromFrontmatter(path: string, basename: string, fm: Record<string, unknown> | undefined): Forecast | null {
  if (!fm || (str(fm.type) ?? "").toLowerCase() !== "forecast") return null;
  const forecast = prob(fm.forecast);
  if (forecast === undefined) return null;
  const rawStatus = (str(fm.status) ?? "open").toLowerCase();
  // `result: yes` is the boolean true to a YAML 1.1 parser (some sync tools and editors), so accept both.
  const rawResult = fm.result === true ? "yes" : fm.result === false ? "no" : (str(fm.result) ?? "").toLowerCase();
  const result = rawResult === "yes" || rawResult === "no" ? rawResult : undefined;
  const status: Forecast["status"] = rawStatus === "void" ? "void" : result ? "resolved" : "open";
  const marketP = prob(fm.market_p);
  const forecastInitial = prob(fm.forecast_initial);
  const marketPInitial = prob(fm.market_p_initial);
  const created = date(fm.created);
  const updated = str(fm.updated);
  const stored = parseHistory(fm.history);
  let history = stored.length ? stored : synthesizeHistory({ created, updated, forecast, marketP, forecastInitial, marketPInitial });
  if (!history.length) history = [{ t: 0, p: forecast, ...(marketP !== undefined ? { m: marketP } : {}) }];
  return {
    path,
    basename,
    question: str(fm.question) ?? basename,
    market: parseMarketField(fm.market, fm.outcome),
    forecast,
    marketP,
    forecastInitial,
    marketPInitial,
    created,
    updated,
    resolves: date(fm.resolves),
    topic: str(fm.topic),
    status,
    result,
    resolvedOn: date(fm.resolved),
    resolvedAt: parseStamp(str(fm.resolved_at) ?? "") ?? parseStamp(date(fm.resolved) ?? ""),
    source: str(fm.resolution_source),
    origin: str(fm.origin),
    excluded: truthy(fm.exclude_from_stats),
    history,
    hasStoredHistory: stored.length > 0,
  };
}

export function today(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function nowStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${today()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function isDue(f: Forecast, on = today()): boolean {
  return f.status === "open" && !!f.resolves && f.resolves <= on;
}
