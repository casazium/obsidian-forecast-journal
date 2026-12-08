import { App, TFile, normalizePath } from "obsidian";

/**
 * A ready-made Obsidian Bases view of every forecast note: open ones by resolve date, overdue ones,
 * resolved ones with Brier scores, and everything by topic. Number and date forecasts show
 * their points ("3.4 / 3.75 / 4.1 %", "2027-02-15 / 2027-05-01 / 2027-10-01") and answer, without a Brier score. Bases can't read the history, so the Brier
 * columns score your last forecast; the dashboard has the time-weighted scores.
 */
export const BASE_FILE = `# Forecast Journal: every note with type: forecast. Edit freely; the plugin won't overwrite it.
filters:
  and:
    - 'type == "forecast"'
formulas:
  you: 'if(forecast.isType("number"), (forecast * 100).round() + "%", if(kind == "number", quantiles.join(" / ") + if(value_unit, " " + value_unit, ""), if(kind == "date", quantiles.join(" / "), "multiple choice")))'
  answer: 'if(kind == "number", if(result_value.isType("number"), result_value + if(value_unit, " " + value_unit, ""), result_range.join(" – ")), if(kind == "date", if(result_date, result_date, result_range.join(" – ")), result))'
  market: 'if(market_p.isType("number"), (market_p * 100).round() + "%", "")'
  gap: 'if(forecast.isType("number") && market_p.isType("number"), ((forecast - market_p) * 100).round(), "")'
  outcome: 'if(result == "yes", 1, if(result == "no", 0, ""))'
  your_brier: 'if(formula.outcome.isType("number") && forecast.isType("number"), ((forecast - formula.outcome) * (forecast - formula.outcome)).round(3), "")'
  market_brier: 'if(formula.outcome.isType("number") && market_p.isType("number"), ((market_p - formula.outcome) * (market_p - formula.outcome)).round(3), "")'
properties:
  file.name:
    displayName: Question
  formula.you:
    displayName: You
  formula.market:
    displayName: Market
  formula.gap:
    displayName: You − market (pts)
  formula.your_brier:
    displayName: Your Brier (last forecast)
  formula.market_brier:
    displayName: Market Brier
  note.resolves:
    displayName: Resolves
  note.resolved:
    displayName: Resolved
  formula.answer:
    displayName: Result
  note.topic:
    displayName: Topic
  note.status:
    displayName: Status
views:
  - type: table
    name: Open
    filters:
      and:
        - 'status == "open"'
    order:
      - file.name
      - formula.you
      - formula.market
      - formula.gap
      - resolves
      - topic
    sort:
      - property: resolves
        direction: ASC
  - type: table
    name: Due
    filters:
      and:
        - 'status == "open"'
        - 'resolves <= today()'
    order:
      - file.name
      - formula.you
      - formula.market
      - resolves
      - topic
    sort:
      - property: resolves
        direction: ASC
  - type: table
    name: Resolved
    filters:
      and:
        - 'status == "resolved"'
    order:
      - file.name
      - formula.answer
      - formula.you
      - formula.market
      - formula.your_brier
      - formula.market_brier
      - resolved
      - topic
    sort:
      - property: resolved
        direction: DESC
    summaries:
      formula.your_brier: Average
      formula.market_brier: Average
  - type: table
    name: By topic
    groupBy:
      property: topic
      direction: ASC
    order:
      - file.name
      - status
      - formula.you
      - formula.market
      - resolves
`;

export const BASE_NAME = "Forecasts.base";
/** Group by and column summaries, which `BASE_FILE` uses, reached public Obsidian in 1.10.3. */
export const BASES_MIN_VERSION = "1.10.3";

/**
 * Replaces the forecast folder's base with a fresh `BASE_FILE`, keeping the old one beside it as
 * "Forecasts (old).base" (or "(old 2)", …) so no edit is lost. Returns the new file and the old one's path.
 */
export async function recreateBase(app: App, folder: string): Promise<{ file: TFile; kept?: string }> {
  const dir = normalizePath(folder);
  const path = normalizePath(`${dir}/${BASE_NAME}`);
  const existing = app.vault.getAbstractFileByPath(path);
  if (existing && !(existing instanceof TFile)) throw new Error(`${path} exists and isn't a file`);
  let kept: string | undefined;
  if (existing instanceof TFile) {
    for (let i = 1; ; i++) {
      const p = normalizePath(`${dir}/Forecasts (old${i > 1 ? ` ${i}` : ""}).base`);
      if (!app.vault.getAbstractFileByPath(p)) { kept = p; break; }
    }
    await app.fileManager.renameFile(existing, kept);
  }
  const { file } = await ensureBase(app, folder);
  return { file, ...(kept ? { kept } : {}) };
}

/** The forecast folder's base: created with `BASE_FILE` if it isn't there, never overwritten. */
export async function ensureBase(app: App, folder: string): Promise<{ file: TFile; created: boolean }> {
  const dir = normalizePath(folder);
  const path = normalizePath(`${dir}/${BASE_NAME}`);
  const existing = app.vault.getAbstractFileByPath(path);
  if (existing instanceof TFile) return { file: existing, created: false };
  if (existing) throw new Error(`${path} exists and isn't a file`);
  if (dir && !app.vault.getAbstractFileByPath(dir)) await app.vault.createFolder(dir);
  return { file: await app.vault.create(path, BASE_FILE), created: true };
}
