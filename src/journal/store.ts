import { App, TFile, normalizePath, stringifyYaml } from "obsidian";
import { MarketSpec } from "../types";
import { TimeWeighted, brier, mcBrier, timeWeighted } from "./scoring";
import { HistoryPoint, formatPoint, parseHistory, stamp, synthesizeHistory } from "./history";
import { ImportSource, ImportedForecast } from "./importers";
import { Forecast, MAX_OPTIONS, fmtPct, fromFrontmatter, nowStamp, parseOptionMarkets, today } from "./schema";
import { linkProblem } from "./link";
import { roundToOne } from "./events";
import { specToString } from "./markets";
import { isIsoDate } from "./inline-parse";
import { numericFromFrontmatter } from "./numeric-note";

export function listForecasts(app: App): Forecast[] {
  const out: Forecast[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    const fm = app.metadataCache.getFileCache(file)?.frontmatter;
    const f = fromFrontmatter(file.path, file.basename, fm);
    if (f) out.push(f);
  }
  return out;
}

export function forecastForFile(app: App, file: TFile | null): Forecast | null {
  if (!file) return null;
  return fromFrontmatter(file.path, file.basename, app.metadataCache.getFileCache(file)?.frontmatter);
}

const round = (p: number) => Math.round(p * 10000) / 10000;

/**
 * A file name from a question: no characters that break links or paths on any platform, no leading dot
 * (Obsidian hides dotfiles), no trailing dots or spaces (Windows drops them, so the path wouldn't match),
 * at most 80 characters, never splitting an emoji.
 */
export function sanitizeName(q: string): string {
  const clean = (s: string) => s.replace(/\s+/g, " ").replace(/^[\s.]+|[\s.]+$/g, "");
  let s = clean(q.replace(/[\\/:*?"<>|#^[\]]/g, ""));
  const chars = Array.from(s);
  if (chars.length > 80) s = clean(chars.slice(0, 80).join(""));
  return s || "Forecast";
}

export async function uniquePath(app: App, folder: string, name: string): Promise<string> {
  const dir = normalizePath(folder);
  if (dir && !app.vault.getAbstractFileByPath(dir)) await app.vault.createFolder(dir);
  for (let i = 1; ; i++) {
    const p = normalizePath(`${dir ? dir + "/" : ""}${name}${i > 1 ? ` (${i})` : ""}.md`);
    if (!app.vault.getAbstractFileByPath(p)) return p;
  }
}

function logLine(kind: string, you?: number | number[], market?: number | number[], note?: string): string {
  const parts = [nowStamp(), kind];
  const list = (ps: number[]) => ps.map((p) => fmtPct(p, 1)).join(" / ");
  if (Array.isArray(you)) parts.push(`me ${list(you)}`);
  else if (you !== undefined) parts.push(`me ${fmtPct(you, 1)}`);
  if (Array.isArray(market)) parts.push(`market ${list(market)}`);
  else if (market !== undefined) parts.push(`market ${fmtPct(market, 1)}`);
  return `- ${parts.join(" · ")}${note ? ` — ${note}` : ""}`;
}

export interface NewForecast {
  question: string;
  /** Yes/no: your probability of YES. Ignored for multiple choice (give `options` and `probs`). */
  forecast: number;
  /** Multiple choice: the options and one probability each, summing to 1. */
  options?: string[];
  probs?: number[];
  /**
   * Multiple choice linked to a market event (`market` is the event): the market behind each option ("" for
   * Other), and the market's probability for each option at this moment, if it has prices.
   */
  optionMarkets?: string[];
  marketProbs?: number[];
  market?: MarketSpec;
  marketP?: number;
  resolves?: string;
  topic?: string;
  reasoning?: string;
  /** Wikilink to the note this was captured from (inline forecasts). */
  origin?: string;
  /** Made in blind mode: you hadn't seen the market price. Recorded as `blind: true`. */
  blind?: boolean;
}

const point = (p: number, m?: number, t = Date.now()): string =>
  formatPoint({ t, p: round(p), ...(m !== undefined ? { m: round(m) } : {}) });
const multiPoint = (ps: number[], ms?: number[], t = Date.now()): string => formatPoint({ t, p: Math.max(...ps), ps, ...(ms ? { ms } : {}) });

/** Market probabilities for a multiple-choice forecast, one per option, summing to 1 (rounded), or undefined. */
function checkMarketProbs(n: number, ms: number[] | undefined): number[] | undefined {
  if (!ms) return undefined;
  if (ms.length !== n || ms.some((p) => !(p >= 0 && p <= 1)) || Math.abs(ms.reduce((a, b) => a + b, 0) - 1) > 0.005) {
    throw new Error("The market's probabilities don't fit the options.");
  }
  return roundToOne(ms);
}

/**
 * Option probabilities rounded to 4 places, nudging the largest so they still sum to exactly 1
 * (0.3333 × 3 would otherwise be 0.9999). Throws unless they're a valid multiple-choice forecast.
 */
export function roundProbs(options: string[], probs: number[]): number[] {
  if (options.length < 2 || options.length > MAX_OPTIONS) throw new Error(`A multiple-choice question needs 2 to ${MAX_OPTIONS} options.`);
  if (options.some((o) => !o.trim())) throw new Error("Every option needs a name.");
  if (new Set(options.map((o) => o.trim().toLowerCase())).size !== options.length) throw new Error("Each option needs a different name.");
  if (probs.length !== options.length || probs.some((p) => !(p >= 0 && p <= 1))) throw new Error("Give each option a probability from 0% to 100%.");
  const sum = probs.reduce((a, b) => a + b, 0);
  if (Math.abs(sum - 1) > 0.005) throw new Error(`The probabilities add up to ${fmtPct(sum, 1)}; they need to add up to 100%.`);
  const r = probs.map((p) => round(p / sum));
  const k = r.indexOf(Math.max(...r));
  r[k] = round(r[k] + 1 - r.reduce((a, b) => a + b, 0));
  return r;
}

export async function createForecast(app: App, folder: string, d: NewForecast): Promise<TFile> {
  if (d.options) return createMulti(app, folder, d);
  const fm: Record<string, unknown> = {
    type: "forecast",
    question: d.question,
    ...(d.market ? { market: specToString(d.market) } : {}),
    ...(d.market?.outcome ? { outcome: d.market.outcome } : {}),
    forecast: round(d.forecast),
    ...(d.marketP !== undefined ? { market_p: round(d.marketP) } : {}),
    forecast_initial: round(d.forecast),
    ...(d.marketP !== undefined ? { market_p_initial: round(d.marketP) } : {}),
    created: today(),
    updated: nowStamp(),
    ...(d.resolves ? { resolves: d.resolves } : {}),
    ...(d.topic ? { topic: d.topic } : {}),
    ...(d.origin ? { origin: d.origin } : {}),
    ...(d.blind && d.market ? { blind: true } : {}),
    status: "open",
    history: [point(d.forecast, d.marketP)],
  };
  const embed = d.market ? marketBlock(d.market) : [];
  // The chart fills in as you update; it charts the note it's in.
  const chart = ["```forecast-chart", "```", ""];
  const body = [
    ...embed,
    ...chart,
    "## Reasoning",
    d.reasoning?.trim() || "- ",
    "",
    "## What would change my mind",
    "- ",
    "",
    "## Log",
    logLine("created", d.forecast, d.marketP),
    "",
  ].join("\n");
  const path = await uniquePath(app, folder, sanitizeName(d.question));
  return app.vault.create(path, `---\n${stringifyYaml(fm)}---\n\n${body}`);
}

async function createMulti(app: App, folder: string, d: NewForecast): Promise<TFile> {
  const options = d.options!.map((o) => o.trim());
  const probs = roundProbs(options, d.probs ?? []);
  const linked = !!d.market && !!d.optionMarkets;
  if (linked && !parseOptionMarkets(d.optionMarkets, options.length)) {
    throw new Error("Each option needs its market (and only Other may have none).");
  }
  const ms = linked ? checkMarketProbs(options.length, d.marketProbs) : undefined;
  const fm: Record<string, unknown> = {
    type: "forecast",
    question: d.question,
    ...(linked ? { market: specToString(d.market!) } : {}),
    options,
    ...(linked ? { option_markets: d.optionMarkets } : {}),
    forecast: probs,
    ...(ms ? { market_p: ms } : {}),
    forecast_initial: probs,
    ...(ms ? { market_p_initial: ms } : {}),
    created: today(),
    updated: nowStamp(),
    ...(d.resolves ? { resolves: d.resolves } : {}),
    ...(d.topic ? { topic: d.topic } : {}),
    ...(d.origin ? { origin: d.origin } : {}),
    ...(d.blind && linked ? { blind: true } : {}),
    status: "open",
    history: [multiPoint(probs, ms)],
  };
  const body = [
    "```forecast-chart", "```", "",
    "## Reasoning",
    d.reasoning?.trim() || "- ",
    "",
    "## What would change my mind",
    "- ",
    "",
    "## Log",
    logLine("created", probs, ms),
    "",
  ].join("\n");
  const path = await uniquePath(app, folder, sanitizeName(d.question));
  return app.vault.create(path, `---\n${stringifyYaml(fm)}---\n\n${body}`);
}

/** A ```market``` block for the note: the market's live price (or an event's answers). */
function marketBlock(m: MarketSpec): string[] {
  return ["```market", specToString(m), ...(m.outcome ? [`outcome: ${m.outcome}`] : []), "```", ""];
}

/** Keep a note's own line endings (CRLF on some Windows setups) when we write to it. */
export const eolOf = (text: string): string => (text.includes("\r\n") ? "\r\n" : "\n");

/** Insert a line at the end of the "## Log" section (creating it if missing). */
export async function appendToSection(app: App, file: TFile, heading: string, line: string) {
  await app.vault.process(file, (text) => {
    const eol = eolOf(text);
    const lines = text.split(/\r?\n/);
    const h = lines.findIndex((l) => l.trim().toLowerCase() === heading.toLowerCase());
    if (h < 0) return `${text.replace(/\s*$/, "")}${eol}${eol}${heading}${eol}${line}${eol}`;
    let end = h + 1;
    while (end < lines.length && !/^#{1,6}\s/.test(lines[end])) end++;
    let insertAt = end;
    while (insertAt > h + 1 && lines[insertAt - 1].trim() === "") insertAt--;
    lines.splice(insertAt, 0, line);
    return lines.join(eol);
  });
}

/** History currently stored in a note, or the best reconstruction from its Log + frontmatter. */
async function currentHistory(app: App, file: TFile, fm: Record<string, unknown>): Promise<HistoryPoint[]> {
  const stored = parseHistory(fm.history);
  if (stored.length) return stored;
  const f = forecastForFile(app, file);
  if (!f) return [];
  const text = await app.vault.cachedRead(file);
  return synthesizeHistory(f, text);
}

export async function updateForecast(app: App, file: TFile, p: number, marketP: number | undefined, note?: string) {
  if (forecastForFile(app, file)?.options) throw new Error("This is a multiple-choice forecast: update each option's probability.");
  const fmNow = app.metadataCache.getFileCache(file)?.frontmatter ?? {};
  const prior = await currentHistory(app, file, fmNow);
  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    fm.history = [...prior.map(formatPoint), point(p, marketP)];
    fm.forecast = round(p);
    if (marketP !== undefined) fm.market_p = round(marketP);
    else delete fm.market_p; // never pair a new forecast with a stale market price
    fm.updated = nowStamp();
  });
  await appendToSection(app, file, "## Log", logLine("updated", p, marketP, note));
}

export async function resolveForecast(app: App, file: TFile, result: "yes" | "no" | "void", source: string) {
  const f = forecastForFile(app, file);
  if (f?.options) throw new Error("This is a multiple-choice forecast: resolve it to one of its options.");
  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    if (result === "void") { fm.status = "void"; delete fm.result; }
    else { fm.status = "resolved"; fm.result = result; }
    fm.resolved = today();
    fm.resolved_at = nowStamp();
    fm.resolution_source = source;
  });
  const label = result === "void" ? "VOID" : result.toUpperCase();
  await appendToSection(app, file, "## Log", logLine(`resolved ${label} (${source})`));
  if (!f || result === "void") return;
  const yes = result === "yes";
  const you = brier(f.forecast, yes);
  const mkt = f.marketP !== undefined ? brier(f.marketP, yes) : undefined;
  // The metadata cache may not have caught up with the write above, so pass the resolution time explicitly.
  const tw = timeWeighted({ ...f, resolvedAt: Date.now() }, yes);
  const lines = [
    `- Resolved **${label}** on ${today()}. Your last forecast was ${fmtPct(f.forecast, 1)}${f.marketP !== undefined ? `, the market ${fmtPct(f.marketP, 1)} at that time` : ""}.`,
    `- Brier, last forecast: you ${you.toFixed(3)}${mkt !== undefined ? ` · market ${mkt.toFixed(3)}` : ""} (lower is better).${verdict(you, mkt)}`,
  ];
  if (tw.points > 1 || tw.marketFrom !== undefined) {
    lines.push(`- Brier, averaged over time (${plural(tw.points, "forecast")}, each counted for as long as it stood): you ${tw.you.toFixed(3)}${tw.market !== undefined && tw.marketFrom === undefined ? ` · market ${tw.market.toFixed(3)}` : ""}.${tw.marketFrom === undefined ? verdict(tw.you, tw.market) : ""}`);
  }
  if (tw.market !== undefined && tw.marketFrom !== undefined) lines.push(sinceLink(tw));
  await appendReview(app, file, lines);
}

export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** The review line for a forecast linked to its market after it was made: both of you over the same time. */
function sinceLink(tw: TimeWeighted): string {
  return `- Against the market since it was linked on ${stamp(tw.marketFrom!).slice(0, 10)}: you ${tw.youVsMarket!.toFixed(3)} · market ${tw.market!.toFixed(3)}.${verdict(tw.youVsMarket!, tw.market)}`;
}

export const verdict = (a: number, b?: number) => (b === undefined ? "" : a < b ? " You beat the market." : a > b ? " The market beat you." : " Tie with the market.");

/** Adds the `## Review` section (once: never a second one). */
export async function appendReview(app: App, file: TFile, lines: string[]) {
  lines.push("- What did I get right?", "- What did I miss?");
  await app.vault.process(file, (text) => {
    if (/^## Review\s*$/m.test(text)) return text;
    const eol = eolOf(text);
    return `${text.replace(/\s*$/, "")}${eol}${eol}## Review${eol}${lines.join(eol)}${eol}`;
  });
}

/**
 * A multiple-choice forecast's new probabilities (one per option, summing to 1), with the market's at the
 * same moment when it's linked to an event (leave them out if the market had no price: the stale ones
 * are then removed, never paired with the new forecast).
 */
export async function updateMulti(app: App, file: TFile, probs: number[], note?: string, marketProbs?: number[]) {
  const f = forecastForFile(app, file);
  if (!f?.options) throw new Error("Not a multiple-choice forecast.");
  const ps = roundProbs(f.options, probs);
  const ms = f.optionMarkets ? checkMarketProbs(f.options.length, marketProbs) : undefined;
  const prior = f.history.filter((h) => h.t > 0);
  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    fm.history = [...prior.map(formatPoint), multiPoint(ps, ms)];
    fm.forecast = ps;
    if (ms) fm.market_p = ms;
    else delete fm.market_p;
    fm.updated = nowStamp();
  });
  await appendToSection(app, file, "## Log", logLine("updated", ps, ms, note));
}

/** Resolve a multiple-choice forecast to the option at `winner`, or void it. */
export async function resolveMulti(app: App, file: TFile, winner: number | "void", source: string) {
  const f = forecastForFile(app, file);
  if (!f?.options || !f.probs) throw new Error("Not a multiple-choice forecast.");
  if (winner !== "void" && !(Number.isInteger(winner) && winner >= 0 && winner < f.options.length)) throw new Error("No such option.");
  const name = winner === "void" ? undefined : f.options[winner];
  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    if (name === undefined) { fm.status = "void"; delete fm.result; }
    else { fm.status = "resolved"; fm.result = name; }
    fm.resolved = today();
    fm.resolved_at = nowStamp();
    fm.resolution_source = source;
  });
  await appendToSection(app, file, "## Log", logLine(`resolved ${name ?? "VOID"} (${source})`));
  if (winner === "void") return;
  const resolved = { ...f, status: "resolved" as const, winner, resolvedAt: Date.now() };
  const tw = timeWeighted(resolved);
  const ms = f.marketProbs, you = mcBrier(f.probs, winner), mkt = ms ? mcBrier(ms, winner) : undefined;
  const even = (0.5 * (1 - 1 / f.options.length)).toFixed(3);
  const lines = [
    `- Resolved **${name}** on ${today()}. Your last forecast gave it ${fmtPct(f.probs[winner], 1)} (${f.options.map((o, i) => `${o} ${fmtPct(f.probs![i], 1)}`).join(", ")})${ms ? `, the market ${fmtPct(ms[winner], 1)} at that time` : ""}.`,
    mkt === undefined
      ? `- Brier, last forecast: ${you.toFixed(3)} (lower is better; spreading evenly over the ${f.options.length} options would score ${even}).`
      : `- Brier, last forecast: you ${you.toFixed(3)} · market ${mkt.toFixed(3)} (lower is better; spreading evenly would score ${even}).${verdict(you, mkt)}`,
  ];
  if (tw.points > 1 || tw.marketFrom !== undefined) {
    lines.push(`- Brier, averaged over time (${plural(tw.points, "forecast")}, each counted for as long as it stood): ${tw.market !== undefined && tw.marketFrom === undefined ? `you ${tw.you.toFixed(3)} · market ${tw.market.toFixed(3)}.${verdict(tw.you, tw.market)}` : `${tw.you.toFixed(3)}.`}`);
  }
  if (tw.market !== undefined && tw.marketFrom !== undefined) lines.push(sinceLink(tw));
  await appendReview(app, file, lines);
}

/** Leave a forecast out of every score (or put it back), and log the change. */
export async function setExcluded(app: App, file: TFile, excluded: boolean) {
  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    if (excluded) fm.exclude_from_stats = true;
    else delete fm.exclude_from_stats;
  });
  await appendToSection(app, file, "## Log", logLine(excluded ? "excluded from stats" : "included in stats again"));
}

/**
 * Change (or clear, with `undefined` or "") the date a forecast is expected to resolve, and log the change.
 * Throws on anything that isn't a real YYYY-MM-DD date. Returns false, writing nothing, if the date is unchanged.
 */
export async function setResolves(app: App, file: TFile, date: string | undefined): Promise<boolean> {
  const next = date?.trim() || undefined;
  if (next !== undefined && !isIsoDate(next)) throw new Error(`"${next}" isn't a date. Use YYYY-MM-DD.`);
  const cache = app.metadataCache.getFileCache(file)?.frontmatter;
  const before = forecastForFile(app, file) ?? numericFromFrontmatter(file.path, file.basename, cache);
  if (!before) throw new Error("This note isn't a forecast.");
  const prev = before.resolves;
  if (prev === next) return false;
  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    if (next) fm.resolves = next;
    else delete fm.resolves;
  });
  const what = !next ? `resolve date cleared (was ${prev})` : prev ? `resolve date moved from ${prev} to ${next}` : `resolve date set to ${next}`;
  await appendToSection(app, file, "## Log", logLine(what));
  return true;
}

const SOURCE_NAME: Record<ImportSource, string> = { fatebook: "Fatebook", predictionbook: "PredictionBook" };

/** `import_id` of every note already imported, so a second import of the same file skips them. */
function importedIds(app: App): Set<string> {
  const ids = new Set<string>();
  for (const file of app.vault.getMarkdownFiles()) {
    const v: unknown = app.metadataCache.getFileCache(file)?.frontmatter?.import_id;
    if (typeof v === "string") ids.add(v);
  }
  return ids;
}

export const importId = (f: ImportedForecast) => `${f.source}:${f.id}`;

/**
 * Writes each imported forecast as a note in `folder` (a forecast note like any other, with no market),
 * skipping any already imported. Returns how many were created and skipped.
 */
export async function importForecasts(app: App, folder: string, items: ImportedForecast[]): Promise<{ created: number; existing: number }> {
  const have = importedIds(app);
  let created = 0, existing = 0;
  for (const f of items) {
    const id = importId(f);
    if (have.has(id)) { existing++; continue; }
    have.add(id);
    const first = f.history[0], last = f.history[f.history.length - 1];
    const resolvedAt = f.status !== "open" ? f.resolvedAt ?? last.t : undefined;
    // Multiple choice: one probability per option at every point, rounded to still add up to 100%.
    const multi = f.options && f.history.every((h) => h.ps?.length === f.options!.length) ? f.options : undefined;
    const ps = (h: HistoryPoint) => roundToOne(h.ps!);
    const winner = multi && f.status === "resolved" && f.winner !== undefined ? multi[f.winner] : undefined;
    const fm: Record<string, unknown> = {
      type: "forecast",
      question: f.question,
      ...(multi ? { options: multi } : {}),
      forecast: multi ? ps(last) : round(last.p),
      forecast_initial: multi ? ps(first) : round(first.p),
      created: stamp(first.t).slice(0, 10),
      updated: stamp(last.t),
      ...(f.resolves ? { resolves: f.resolves } : {}),
      ...(f.topic ? { topic: f.topic } : {}),
      status: f.status,
      ...(multi ? (winner !== undefined ? { result: winner } : {}) : f.result ? { result: f.result } : {}),
      ...(resolvedAt !== undefined ? { resolved: stamp(resolvedAt).slice(0, 10), resolved_at: stamp(resolvedAt), resolution_source: f.source } : {}),
      imported_from: SOURCE_NAME[f.source],
      import_id: id,
      history: f.history.map((h) => {
        if (!multi) return formatPoint({ t: h.t, p: round(h.p) });
        const r = ps(h);
        return formatPoint({ t: h.t, p: Math.max(...r), ps: r });
      }),
    };
    const outcome = f.status === "void" ? "void" : winner !== undefined ? `resolved ${winner}` : !multi && f.result ? `resolved ${f.result.toUpperCase()}` : "open";
    const body = [
      "```forecast-chart", "```", "",
      "## Reasoning",
      f.notes?.trim() || "- ",
      "",
      "## Log",
      logLine(`imported from ${SOURCE_NAME[f.source]} (${f.history.length} forecast${f.history.length === 1 ? "" : "s"}, ${outcome})`),
      "",
    ].join("\n");
    const path = await uniquePath(app, folder, sanitizeName(f.question));
    await app.vault.create(path, `---\n${stringifyYaml(fm)}---\n\n${body}`);
    created++;
  }
  return { created, existing };
}

/** One-time: give notes written before `history` existed a history field (from their Log lines). */
export async function migrateHistories(app: App): Promise<number> {
  let n = 0;
  for (const file of app.vault.getMarkdownFiles()) {
    const fm = app.metadataCache.getFileCache(file)?.frontmatter;
    const f = fromFrontmatter(file.path, file.basename, fm);
    if (!f || f.hasStoredHistory) continue;
    const hist = synthesizeHistory(f, await app.vault.cachedRead(file));
    if (!hist.length) continue;
    await app.fileManager.processFrontMatter(file, (x: Record<string, unknown>) => { if (!x.history) x.history = hist.map(formatPoint); });
    n++;
  }
  return n;
}

/** What linking writes: the market (for multiple choice, the event and each option's answer) and its price now. */
export interface LinkData {
  market: MarketSpec;
  /** Yes/no: the market's price now. */
  marketP?: number;
  /** Multiple choice: each option's answer ("" for Other) and the market's probability for each option now. */
  optionMarkets?: string[];
  marketProbs?: number[];
  /** Multiple choice: new option names (only the Other option may be renamed), else the current ones. */
  options?: string[];
}

/**
 * Link a forecast made without a market to one now. Your forecast doesn't change: a history point is
 * added with it and the market's price, and `linked_at` (the same minute) marks where you start being
 * compared with the market. Anything left from an earlier market (`market_p_initial`, `blind`) is removed,
 * and a ```market``` block is added unless the note has one. Throws if the forecast can't be linked.
 */
export async function linkForecast(app: App, file: TFile, d: LinkData, now = Date.now()): Promise<void> {
  const fmNow = app.metadataCache.getFileCache(file)?.frontmatter;
  const f = fromFrontmatter(file.path, file.basename, fmNow);
  if (!f) throw new Error("This note isn't a forecast.");
  const problem = linkProblem(f, fmNow!);
  if (problem) throw new Error(problem);
  if (f.options) return linkMulti(app, file, f, d, now);
  if (d.optionMarkets) throw new Error("A yes/no forecast links to one market, not to an event's answers.");
  if (d.marketP === undefined || !(d.marketP >= 0 && d.marketP <= 1)) throw new Error("The market has no price to link with.");
  // linkProblem made sure there's dated history.
  const prior = (await currentHistory(app, file, fmNow!)).filter((h) => h.t > 0);
  // Never before your last forecast: the link point has to come after it.
  const t = Math.max(now, ...prior.map((h) => h.t));
  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    fm.market = specToString(d.market);
    if (d.market.outcome) fm.outcome = d.market.outcome; else delete fm.outcome;
    fm.market_p = round(d.marketP!);
    delete fm.market_p_initial;
    delete fm.blind;
    fm.linked_at = stamp(t);
    fm.history = [...prior.map(formatPoint), point(f.forecast, d.marketP, t)];
  });
  await addMarketBlock(app, file, d.market);
  await appendToSection(app, file, "## Log", logLine(`linked to ${specToString(d.market)}${d.market.outcome ? ` (${d.market.outcome})` : ""}`, f.forecast, d.marketP));
}

async function linkMulti(app: App, file: TFile, f: Forecast, d: LinkData, now: number): Promise<void> {
  const n = f.options!.length;
  const ids = d.optionMarkets ? parseOptionMarkets(d.optionMarkets, n) : undefined;
  if (!ids) throw new Error("Each option needs its answer (and only Other may have none).");
  const ms = checkMarketProbs(n, d.marketProbs);
  if (!ms) throw new Error("The market has no prices to link with.");
  const options = d.options ?? f.options!;
  roundProbs(options, f.probs!); // throws on bad names
  const k = ids.indexOf("");
  if (options.some((o, i) => i !== k && o !== f.options![i])) throw new Error("Only the Other option can be renamed.");
  const prior = f.history.filter((h) => h.t > 0);
  const t = Math.max(now, ...prior.map((h) => h.t));
  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    fm.market = specToString(d.market);
    delete fm.outcome;
    fm.options = options;
    fm.option_markets = ids;
    fm.market_p = ms;
    delete fm.market_p_initial;
    delete fm.blind;
    fm.linked_at = stamp(t);
    fm.history = [...prior.map(formatPoint), multiPoint(f.probs!, ms, t)];
  });
  await addMarketBlock(app, file, d.market);
  const renamed = k >= 0 && options[k] !== f.options![k] ? ` ("${f.options![k]}" renamed to ${options[k]})` : "";
  await appendToSection(app, file, "## Log", logLine(`linked to ${specToString(d.market)}${renamed}`, f.probs, ms));
}

/** Adds a ```market``` block above the chart (or the first heading), unless the note has one already. */
async function addMarketBlock(app: App, file: TFile, m: MarketSpec) {
  await app.vault.process(file, (text) => {
    if (/^\s*```market\s*$/m.test(text)) return text;
    const eol = eolOf(text);
    const lines = text.split(/\r?\n/);
    // Past the frontmatter (a forecast always has it).
    const start = lines.findIndex((l, i) => i > 0 && l.trim() === "---") + 1;
    const at = (re: RegExp) => { const i = lines.findIndex((l, j) => j >= start && re.test(l)); return i; };
    let i = at(/^\s*```forecast-chart\s*$/);
    if (i < 0) i = at(/^#{1,6}\s/);
    if (i < 0) {
      // Nothing to go above: at the end.
      return `${text.replace(/\s*$/, "")}${eol}${eol}${marketBlock(m).join(eol)}`;
    }
    lines.splice(i, 0, ...marketBlock(m));
    return lines.join(eol);
  });
}
