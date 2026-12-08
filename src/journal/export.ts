import { App, TFile, normalizePath } from "obsidian";
import { stamp } from "./history";
import { specToString } from "./markets";
import { Forecast, outcomeText, today } from "./schema";
import { ScoringMode, ownPoints, scoreOne } from "./scoring";
import { toCsv } from "./csv";
import { NumericForecast, ownNumericPoints } from "./numeric-note";
import { scoreNumeric } from "./numeric-scoring";
import { cellX, marketCell, marketMedian } from "./scale";
import { clean } from "./numeric";
import { PracticeRecord } from "./practice";
import { practiceTable, rangePracticeTable } from "./practice-history";
import { RangePracticeRecord } from "./practice-ranges";

/** Probabilities in the CSV are fractions (0.35), rounded to 4 places; scores to 4 places. */
const p4 = (x: number | undefined) => (x === undefined ? undefined : Math.round(x * 10000) / 10000);
/** Multiple choice: one probability per option, in `options` order, separated by "; ". */
const list = (ps: number[] | undefined) => ps?.map((p) => p4(p)).join("; ");

export const FORECAST_COLUMNS = [
  "question", "file", "topic", "options", "market", "outcome", "status", "result", "created", "resolves", "resolved",
  "forecast", "market_p", "forecast_initial", "market_p_initial", "updates", "your_brier", "market_brier",
  "your_log_score", "market_log_score", "excluded", "blind", "linked_at", "your_brier_vs_market", "your_log_score_vs_market",
] as const;

export const HISTORY_COLUMNS = ["question", "file", "time", "you", "market"] as const;

/**
 * One row per forecast. Multiple choice: `options` lists them ("; " between), `forecast` and
 * `forecast_initial` give one probability per option in the same order (and `market_p` /
 * `market_p_initial` the market's, when it's linked to an event), and `result` is the winner.
 * Scores follow the scoring mode (time-weighted or latest), are blank until it
 * resolves YES/NO, and are given even for excluded forecasts (the `excluded` column says which).
 * `updates` counts your forecasts (not the point written when it was linked to a market later).
 * `your_brier_vs_market` / `your_log_score_vs_market` are yours over the same time as the market's
 * scores: the same as `your_brier` / `your_log_score` unless it was linked later (`linked_at`).
 */
export function forecastTable(all: Forecast[], mode: ScoringMode): (string | number | undefined)[][] {
  const rows = [...all].sort((a, b) => (a.created ?? "").localeCompare(b.created ?? "") || a.path.localeCompare(b.path)).map((f) => {
    const s = scoreOne(f, mode);
    return [
      f.question, f.path, f.topic, f.options?.join("; "), f.market ? specToString(f.market) : undefined, f.market?.outcome, f.status,
      f.options ? outcomeText(f) : f.result, f.created, f.resolves, f.resolvedOn,
      f.options ? list(f.probs) : p4(f.forecast), f.options ? list(f.marketProbs) : p4(f.marketP),
      f.options ? list(f.probsInitial) : p4(f.forecastInitial), f.options ? list(f.marketProbsInitial) : p4(f.marketPInitial), ownPoints(f).filter((h) => h.t > 0).length,
      p4(s?.you), p4(s?.market), p4(s?.logYou), p4(s?.logMarket), f.excluded ? "yes" : "", f.blind ? "yes" : "",
      f.linkedAt !== undefined ? stamp(f.linkedAt) : undefined, p4(s?.youVsMarket), p4(s?.logYouVsMarket),
    ];
  });
  return [[...FORECAST_COLUMNS], ...rows];
}

/** One row per committed forecast (every history entry), oldest first within each question. */
export function historyTable(all: Forecast[]): (string | number | undefined)[][] {
  const rows: (string | number | undefined)[][] = [];
  for (const f of [...all].sort((a, b) => a.path.localeCompare(b.path))) {
    for (const h of f.history) if (h.t > 0) rows.push([f.question, f.path, stamp(h.t), h.ps ? list(h.ps) : p4(h.p), h.ps ? list(h.ms) : p4(h.m)]);
  }
  return [[...HISTORY_COLUMNS], ...rows];
}

export const NUMERIC_COLUMNS = [
  "question", "file", "topic", "market", "status", "kind", "unit", "step", "min", "max", "levels", "quantiles", "quantiles_initial",
  "created", "resolves", "resolved", "result_value", "result_low", "result_high", "updates", "in_80", "in_50", "pit",
  "your_rps", "market_rps", "excluded", "blind", "linked_at",
] as const;

export const NUMERIC_HISTORY_COLUMNS = ["question", "file", "time", "quantiles", "market_median"] as const;

const nums = (xs: number[] | undefined) => xs?.map((x) => clean(x)).join("; ");
/** Points as a cell: numbers, or a date forecast's as YYYY-MM-DD. */
const pts = (f: NumericForecast, xs: number[] | undefined) => xs?.map((x) => cellX(f, x)).join("; ");
/** One value as a cell (a date as YYYY-MM-DD). */
const one = (f: NumericForecast, x: number | undefined) => (x === undefined ? undefined : cellX(f, x));

/**
 * One row per number or date forecast (`kind`). `levels` are the probabilities of your points ("0.1; 0.5;
 * 0.9"), `quantiles` the points at them (dates as YYYY-MM-DD, with the result in `result_value` /
 * `result_low` / `result_high` the same way; a date forecast has no unit or step). `in_80` / `in_50` say whether the answer was inside your 80% and 50% ranges (1 / 0, or
 * the share of the time in the time-weighted mode), `pit` where it fell in your latest forecast (0–1), and
 * `your_rps` / `market_rps` the ranked probability scores against the market (since `linked_at`, if it was
 * linked to its market after it was made). `updates` counts your forecasts, not the point written at the link.
 */
export function numericTable(all: NumericForecast[], mode: ScoringMode): (string | number | undefined)[][] {
  const rows = [...all].sort((a, b) => (a.created ?? "").localeCompare(b.created ?? "") || a.path.localeCompare(b.path)).map((f) => {
    const s = scoreNumeric(f, mode);
    const r = f.result;
    return [
      f.question, f.path, f.topic, f.market ? specToString(f.market) : undefined, f.status, f.kind, f.unit || undefined,
      f.kind === "date" ? undefined : f.step, f.min, f.max,
      nums(f.levels), pts(f, f.qs), pts(f, f.qsInitial), f.created, f.resolves, f.resolvedOn,
      one(f, r && "value" in r ? r.value : undefined), one(f, r && !("value" in r) ? r.lo : undefined), one(f, r && !("value" in r) ? r.hi : undefined),
      ownNumericPoints(f).filter((h) => h.t > 0).length, p4(s?.in80), p4(s?.in50), p4(s?.pit), p4(s?.you), p4(s?.market),
      f.excluded ? "yes" : "", f.blind ? "yes" : "", f.linkedAt !== undefined ? stamp(f.linkedAt) : undefined,
    ];
  });
  return [[...NUMERIC_COLUMNS], ...rows];
}

/**
 * One row per committed number or date forecast, with the market's median at that moment when it had a
 * reading ("after YYYY-MM-DD" when a date market's median is past its last deadline).
 */
export function numericHistoryTable(all: NumericForecast[]): (string | number | undefined)[][] {
  const rows: (string | number | undefined)[][] = [];
  for (const f of [...all].sort((a, b) => a.path.localeCompare(b.path))) {
    for (const h of f.history) {
      if (h.t <= 0) continue;
      const med = marketMedian(h.mkt);
      rows.push([f.question, f.path, stamp(h.t), pts(f, h.qs), med !== undefined ? marketCell(f, med, h.mkt) : undefined]);
    }
  }
  return [[...NUMERIC_HISTORY_COLUMNS], ...rows];
}

/** Your practice answers, for the export: yes/no, and numbers and dates. */
export interface PracticeExport { yesNo?: PracticeRecord[]; ranges?: RangePracticeRecord[] }

/**
 * Writes the tables next to the dashboard (overwriting today's export if run twice): forecasts and their
 * history, plus two for number forecasts and one for each kind of practice when there are any. Returns
 * the paths.
 */
export async function exportCsv(
  app: App, folder: string, all: Forecast[], mode: ScoringMode, numeric: NumericForecast[] = [], practice: PracticeExport = {},
): Promise<string[]> {
  const dir = normalizePath(folder);
  if (dir && !app.vault.getAbstractFileByPath(dir)) await app.vault.createFolder(dir);
  const base = `${dir ? `${dir}/` : ""}Forecast export ${today()}`;
  const yesNo = practiceTable(practice.yesNo ?? []), ranges = rangePracticeTable(practice.ranges ?? []);
  const out: [string, string][] = [
    [normalizePath(`${base}.csv`), toCsv(forecastTable(all, mode))],
    [normalizePath(`${base} history.csv`), toCsv(historyTable(all))],
    ...(numeric.length ? [
      [normalizePath(`${base} numbers.csv`), toCsv(numericTable(numeric, mode))],
      [normalizePath(`${base} numbers history.csv`), toCsv(numericHistoryTable(numeric))],
    ] as [string, string][] : []),
    // Only answers it can read make a row; a header alone isn't worth a file.
    ...(yesNo.length > 1 ? [[normalizePath(`${base} practice.csv`), toCsv(yesNo)]] as [string, string][] : []),
    ...(ranges.length > 1 ? [[normalizePath(`${base} practice ranges.csv`), toCsv(ranges)]] as [string, string][] : []),
  ];
  for (const [path, text] of out) {
    const existing = app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) await app.vault.process(existing, () => text);
    else await app.vault.create(path, text);
  }
  return out.map(([p]) => p);
}
