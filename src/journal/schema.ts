import { MarketSpec, PREFIXED_SPEC, makeSpec } from "../types";
import { HistoryPoint, parseHistory, parseStamp, synthesizeHistory } from "./history";

/**
 * A forecast is a note whose frontmatter has `type: forecast`.
 *
 *   type: forecast
 *   question: "Will X happen by Y?"
 *   market: polymarket:some-slug        # optional; or kalshi:TICKER, manifold:slug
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
 *   blind: true                         # made in blind mode, without seeing the market price
 *   linked_at: 2027-01-05 09:30         # linked to its market after it was made: compared with the
 *                                       # market only from then on
 *
 * Multiple choice: `options` lists the answers, `forecast` / `forecast_initial` hold one probability per
 * option in the same order (summing to 100%), and `result` names the option that won.
 *
 *   options: [Alice, Bob, Carol]
 *   forecast: [0.5, 0.3, 0.2]
 *   result: Bob
 *
 * It can be linked to a market event (a Kalshi event or Polymarket event where only one answer can win):
 * `market` names the event, `option_markets` the market behind each option ("" for the Other option,
 * which covers every answer you didn't pick), and `market_p` / `market_p_initial` the market's
 * probability for each option.
 *
 *   market: kalshi:KXNEWPOPE-70
 *   options: [Pietro Parolin, Luis Antonio Tagle, Other]
 *   option_markets: [KXNEWPOPE-70-PPAR, KXNEWPOPE-70-LANT, ""]
 *   market_p: [0.05, 0.07, 0.88]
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
  /** `blind: true`: your first forecast was made without seeing the market price (blind mode). */
  blind?: boolean;
  /**
   * ms; from `linked_at`, set when the forecast was linked to its market after it was made. You're
   * compared with the market only from the history point made then. Only read when there's a market.
   */
  linkedAt?: number;
  /**
   * Multiple choice only: the options, your latest and first probability for each (same order, summing
   * to 1), and the index of the option that won once resolved. `forecast` / `forecastInitial` then hold
   * the largest of those probabilities, and `result` is unset.
   */
  options?: string[];
  probs?: number[];
  probsInitial?: number[];
  winner?: number;
  /**
   * Multiple choice linked to a market event (`market` then names the event): the market behind each
   * option ("" for Other), and the market's latest and first probability for each option.
   */
  optionMarkets?: string[];
  marketProbs?: number[];
  marketProbsInitial?: number[];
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

const NUM = String.raw`(\d+(?:\.\d+)?|\.\d+)`;
const RATIO = new RegExp(String.raw`^${NUM}\s*(?::|\s+to\s+)\s*${NUM}(\s+against)?$`, "i");
const ONE_IN = new RegExp(String.raw`^${NUM}\s+in\s+${NUM}$`, "i");
const MONEYLINE = /^([+-])\s*(\d+(?:\.\d+)?)$/;
const round10 = (x: number) => Math.round(x * 1e10) / 1e10;

/**
 * Odds as a probability, or undefined if `s` isn't odds:
 * - "3:1" or "3 to 1": odds in favour (3 for, 1 against) = 75%; "3:1 against" = 25%.
 * - "1 in 4" = 25% (the first number can't exceed the second).
 * - American moneyline: "+150" = 40% (the underdog), "-200" = 66.7% (the favourite); at least 100 either way.
 */
export function parseOdds(input: string): number | undefined {
  const s = input.trim();
  const ratio = RATIO.exec(s);
  if (ratio) {
    const a = Number(ratio[1]), b = Number(ratio[2]);
    if (a + b <= 0) return undefined;
    return round10((ratio[3] ? b : a) / (a + b));
  }
  const oneIn = ONE_IN.exec(s);
  if (oneIn) {
    const a = Number(oneIn[1]), b = Number(oneIn[2]);
    return b > 0 && a <= b ? round10(a / b) : undefined;
  }
  const ml = MONEYLINE.exec(s);
  if (ml) {
    const n = Number(ml[2]);
    if (n < 100) return undefined;
    return round10(ml[1] === "+" ? 100 / (n + 100) : n / (n + 100));
  }
  return undefined;
}

/**
 * What you type as a forecast: a probability ("35", "35%", "0.35") or odds ("3:1", "1 in 4", "+150").
 * A leading + or − is only ever moneyline, so "+35" is refused rather than read as 35%.
 */
export function parseForecastInput(s: string): number | undefined {
  const odds = parseOdds(s);
  if (odds !== undefined) return odds;
  if (/^\s*[+-]/.test(s)) return undefined;
  return parseProbability(s);
}

/** "= 75%" after odds, so you can see how they were read; nothing for a plain probability. */
export function oddsHint(s: string): string {
  const p = parseOdds(s);
  return p === undefined ? "" : `= ${fmtPct(p, 1)}`;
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
  const m = PREFIXED_SPEC.exec(market.trim());
  if (!m) return undefined;
  const spec = makeSpec(m[1], m[2]);
  return { ...spec, outcome: spec.provider === "polymarket" && typeof outcome === "string" && outcome.trim() ? outcome.trim() : undefined };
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

/** Most options a multiple-choice question can have (each gets its own colour on the chart). */
export const MAX_OPTIONS = 8;
/** Option probabilities may be off 100% by this much (rounding when typed by hand); they're rescaled. */
export const SUM_TOLERANCE = 0.02;

/** 2 to MAX_OPTIONS distinct (ignoring case), non-empty option names, or undefined. */
export function parseOptions(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const names = v.map((x) => (typeof x === "string" || typeof x === "number" ? String(x).trim() : ""));
  if (names.length < 2 || names.length > MAX_OPTIONS || names.some((n) => !n)) return undefined;
  return new Set(names.map((n) => n.toLowerCase())).size === names.length ? names : undefined;
}

/**
 * One probability per option ("50%", 50 or 0.5 each), summing to 100% within SUM_TOLERANCE, rescaled
 * to sum exactly to 1. Undefined if the count is wrong, a value is unreadable, or the sum is off.
 */
export function parseProbs(v: unknown, n: number): number[] | undefined {
  if (!Array.isArray(v) || v.length !== n) return undefined;
  const sumsToOne = (ps: (number | undefined)[]): ps is number[] =>
    ps.every((p) => p !== undefined) && Math.abs(ps.reduce<number>((a, b) => a + b, 0) - 1) <= SUM_TOLERANCE;
  let ps = v.map(prob);
  // Plain numbers in a YAML list, like [50, 30, 20], are percentages.
  if (!sumsToOne(ps)) ps = v.map((x) => (typeof x === "number" ? prob(x / 100) : prob(x)));
  if (!sumsToOne(ps)) return undefined;
  const sum = ps.reduce((a, b) => a + b, 0);
  return ps.map((p) => Math.round((p / sum) * 1e10) / 1e10);
}

/**
 * One market id per option, as written in `option_markets`: each a ticker or slug, or "" for the Other
 * option (at most one). Undefined unless the count matches and at least one option has a market.
 */
export function parseOptionMarkets(v: unknown, n: number): string[] | undefined {
  if (!Array.isArray(v) || v.length !== n) return undefined;
  const ids = v.map((x) => (typeof x === "string" ? x.trim() : x === null || x === undefined ? "" : undefined));
  if (ids.some((x) => x === undefined)) return undefined;
  const named = (ids as string[]).filter(Boolean);
  if (!named.length || ids.length - named.length > 1 || new Set(named).size !== named.length) return undefined;
  return ids as string[];
}

const isMultiFm = (fm: Record<string, unknown>) => fm.options !== undefined && fm.options !== null;

/** Build a Forecast from frontmatter, or null if this note isn't a (valid) forecast. */
export function fromFrontmatter(path: string, basename: string, fm: Record<string, unknown> | undefined): Forecast | null {
  if (!fm || (str(fm.type) ?? "").toLowerCase() !== "forecast") return null;
  // Number and date forecasts (`kind: number` / `kind: date`) are their own type: see numeric-note.ts.
  if (typeof fm.kind === "string" && ["number", "date"].includes(fm.kind.trim().toLowerCase())) return null;
  if (isMultiFm(fm)) return multiFromFrontmatter(path, basename, fm);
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
    ...(truthy(fm.blind) ? { blind: true } : {}),
    ...linkedAtOf(fm, !!parseMarketField(fm.market, fm.outcome)),
    history,
    hasStoredHistory: stored.length > 0,
  };
}

/** `linked_at` as `{ linkedAt }` when the note has a market and the stamp can be read; otherwise nothing. */
function linkedAtOf(fm: Record<string, unknown>, linked: boolean): { linkedAt?: number } {
  if (!linked) return {};
  const t = parseStamp(str(fm.linked_at) ?? "");
  return t !== undefined ? { linkedAt: t } : {};
}

function multiFromFrontmatter(path: string, basename: string, fm: Record<string, unknown>): Forecast | null {
  const options = parseOptions(fm.options);
  if (!options) return null;
  const probs = parseProbs(fm.forecast, options.length);
  if (!probs) return null;
  const probsInitial = parseProbs(fm.forecast_initial, options.length);
  const rawResult = (str(fm.result) ?? "").trim().toLowerCase();
  const w = rawResult ? options.findIndex((o) => o.toLowerCase() === rawResult) : -1;
  const status: Forecast["status"] = (str(fm.status) ?? "").toLowerCase() === "void" ? "void" : w >= 0 ? "resolved" : "open";
  const created = date(fm.created);
  const updated = str(fm.updated);
  // A market only counts with a market per option; then the market's probabilities are read too.
  const event = parseMarketField(fm.market, undefined);
  const optionMarkets = event && event.provider !== "manifold" ? parseOptionMarkets(fm.option_markets, options.length) : undefined;
  const linked = !!optionMarkets;
  const marketProbs = linked ? parseProbs(fm.market_p, options.length) : undefined;
  const marketProbsInitial = linked ? parseProbs(fm.market_p_initial, options.length) : undefined;
  // History entries must have one value per option; anything else (a stray yes/no entry) is ignored.
  const stored = parseHistory(fm.history).filter((h) => h.ps?.length === options.length)
    .map((h) => (linked || !h.ms ? h : { t: h.t, p: h.p, ps: h.ps }));
  let history = stored;
  if (!history.length) {
    const t0 = parseStamp(created ?? "") ?? parseStamp(updated ?? ""), t1 = parseStamp(updated ?? "") ?? t0;
    const pt = (t: number, ps: number[], ms?: number[]) => ({ t, p: Math.max(...ps), ps, ...(ms ? { ms } : {}) });
    const first = marketProbsInitial ?? marketProbs;
    history = t0 === undefined || t1 === undefined ? [pt(0, probs, marketProbs)]
      : probsInitial && t1 > t0 && probsInitial.some((p, i) => p !== probs[i]) ? [pt(t0, probsInitial, first), pt(t1, probs, marketProbs)]
      : [pt(Math.max(t0, t1), probs, marketProbs)];
  }
  return {
    path,
    basename,
    question: str(fm.question) ?? basename,
    ...(linked ? { market: event, optionMarkets } : {}),
    forecast: Math.max(...probs),
    forecastInitial: probsInitial ? Math.max(...probsInitial) : undefined,
    created,
    updated,
    resolves: date(fm.resolves),
    topic: str(fm.topic),
    status,
    resolvedOn: date(fm.resolved),
    resolvedAt: parseStamp(str(fm.resolved_at) ?? "") ?? parseStamp(date(fm.resolved) ?? ""),
    source: str(fm.resolution_source),
    origin: str(fm.origin),
    excluded: truthy(fm.exclude_from_stats),
    ...(linked && truthy(fm.blind) ? { blind: true } : {}),
    ...linkedAtOf(fm, linked),
    history,
    hasStoredHistory: stored.length > 0,
    options,
    ...(marketProbs ? { marketProbs } : {}),
    ...(marketProbsInitial ? { marketProbsInitial } : {}),
    probs,
    ...(probsInitial ? { probsInitial } : {}),
    ...(status === "resolved" ? { winner: w } : {}),
  };
}

/**
 * The multiple-choice form: option names and typed probabilities ("50", "50%"; blank rows are dropped)
 * to options and probabilities, or a message saying what to fix. Probabilities must add up to 100%
 * (within half a point, for rounding).
 */
export function parseMultiInput(rows: { name: string; p: string }[]): { options: string[]; probs: number[] } | string {
  const used = rows.map((r) => ({ name: r.name.trim(), p: r.p.trim() })).filter((r) => r.name || r.p);
  if (used.length < 2) return "Add at least two options.";
  if (used.length > MAX_OPTIONS) return `At most ${MAX_OPTIONS} options.`;
  if (used.some((r) => !r.name)) return "Every option needs a name.";
  if (new Set(used.map((r) => r.name.toLowerCase())).size !== used.length) return "Each option needs a different name.";
  const probs: number[] = [];
  for (const r of used) {
    // Each one is a percentage, so "0.5" is half a percent, not 50%.
    const n = Number(r.p.replace(/%$/, "").trim());
    if (!r.p || !Number.isFinite(n) || n < 0 || n > 100) return `Give "${r.name}" a probability from 0 to 100%.`;
    probs.push(Math.round(n * 1e8) / 1e10);
  }
  const sum = probs.reduce((a, b) => a + b, 0);
  if (Math.abs(sum - 1) > 0.005) return `The probabilities add up to ${fmtPct(sum, 1)}; they need to add up to 100%.`;
  return { options: used.map((r) => r.name), probs };
}

/** n whole percentages that add up to 100, as even as possible ("34", "33", "33"). */
export function evenSplit(n: number): string[] {
  const base = Math.floor(100 / n), extra = 100 - base * n;
  return Array.from({ length: n }, (_, i) => String(base + (i < extra ? 1 : 0)));
}

/** The option you currently think most likely (first on ties). Multiple choice only. */
export function leader(f: Forecast): { name: string; p: number } | undefined {
  if (!f.options || !f.probs) return undefined;
  let k = 0;
  f.probs.forEach((p, i) => { if (p > f.probs![k]) k = i; });
  return { name: f.options[k], p: f.probs[k] };
}

/** "35%" for yes/no; "Alice 50%" (your most likely option) for multiple choice. */
export function yourForecastText(f: Forecast, digits = 0): string {
  const l = leader(f);
  return l ? `${l.name} ${fmtPct(l.p, digits)}` : fmtPct(f.forecast, digits);
}

/** "YES" / "NO", or the winning option's name; undefined until resolved. */
export function outcomeText(f: Forecast): string | undefined {
  if (f.options) return f.winner !== undefined ? f.options[f.winner] : undefined;
  return f.result?.toUpperCase();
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

export function isDue(f: { status: string; resolves?: string }, on = today()): boolean {
  return f.status === "open" && !!f.resolves && f.resolves <= on;
}
