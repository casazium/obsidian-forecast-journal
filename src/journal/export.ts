import { App, TFile, normalizePath } from "obsidian";
import { stamp } from "./history";
import { specToString } from "./markets";
import { Forecast, outcomeText, today } from "./schema";
import { ScoringMode, ownPoints, scoreOne } from "./scoring";
import { toCsv } from "./csv";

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

/** Writes both tables next to the dashboard (overwriting today's export if run twice). Returns the paths. */
export async function exportCsv(app: App, folder: string, all: Forecast[], mode: ScoringMode): Promise<string[]> {
  const dir = normalizePath(folder);
  if (dir && !app.vault.getAbstractFileByPath(dir)) await app.vault.createFolder(dir);
  const base = `${dir ? `${dir}/` : ""}Forecast export ${today()}`;
  const out: [string, string][] = [
    [normalizePath(`${base}.csv`), toCsv(forecastTable(all, mode))],
    [normalizePath(`${base} history.csv`), toCsv(historyTable(all))],
  ];
  for (const [path, text] of out) {
    const existing = app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) await app.vault.process(existing, () => text);
    else await app.vault.create(path, text);
  }
  return out.map(([p]) => p);
}
