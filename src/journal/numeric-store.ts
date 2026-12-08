import { App, TFile, stringifyYaml } from "obsidian";
import { MarketSpec } from "../types";
import { stamp } from "./history";
import { isoOf } from "./dates";
import { NumericResult, clean, quantileProblem } from "./numeric";
import { MarketCdf, liveEdges } from "./numeric-markets";
import { Scale, marketMedianText, rangeText, resultText } from "./scale";
import { NumericForecast, NumericPoint, formatNumericPoint, numericFromFrontmatter, ownNumericPoints } from "./numeric-note";
import { pointRps, scoreNumeric } from "./numeric-scoring";
import { numericLinkProblem } from "./link-numeric";
import { specToString } from "./markets";
import { nowStamp, today } from "./schema";
import { appendReview, appendToSection, plural, sanitizeName, uniquePath, verdict } from "./store";

/** Reading and writing numeric forecast notes (see numeric-note.ts for the format). */

export function listNumeric(app: App): NumericForecast[] {
  const out: NumericForecast[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    const f = numericFromFrontmatter(file.path, file.basename, app.metadataCache.getFileCache(file)?.frontmatter);
    if (f) out.push(f);
  }
  return out;
}

export function numericForFile(app: App, file: TFile | null): NumericForecast | null {
  if (!file) return null;
  return numericFromFrontmatter(file.path, file.basename, app.metadataCache.getFileCache(file)?.frontmatter);
}

export { marketMedian, rangeText, resultText } from "./scale";

export interface NewNumeric {
  /** A number (the default) or a date forecast. */
  kind?: "number" | "date";
  question: string;
  /** Your 10% / 50% / 90% points (or 10/25/50/75/90). */
  qs: number[];
  unit: string;
  step: number;
  min?: number;
  max?: number;
  /** A range event, and its CDF now (only its live edges are kept). */
  market?: MarketSpec;
  mkt?: MarketCdf;
  resolves?: string;
  topic?: string;
  reasoning?: string;
  blind?: boolean;
  /** A link to the note it was written in, for one saved from an inline forecast. */
  origin?: string;
}

const cleanQs = (qs: number[]) => qs.map(clean);

function check(qs: number[], step: number, min?: number, max?: number): void {
  const p = quantileProblem(qs, step, min, max);
  if (p) throw new Error(p);
}

/**
 * The market part of a point: live edges only, none if it had no reading or is already sure at every edge.
 * A date market's lower end and open top are kept (they aren't written, but come back from the point's time).
 */
export function mktPart(c: MarketCdf | undefined): MarketCdf | undefined {
  if (!c) return undefined;
  const live = liveEdges(c);
  if (!live.edges.length) return undefined;
  return { ...live, edges: live.edges.map(clean), cum: live.cum.map(clean) };
}

export function logLine(kind: string, qs?: number[], f?: Scale, mkt?: MarketCdf, note?: string, stampText = nowStamp()): string {
  const parts = [stampText, kind];
  if (qs && f) parts.push(`me ${rangeText(qs, f)}`);
  const med = f ? marketMedianText(f, mkt) : undefined;
  if (med !== undefined) parts.push(`market median ${med}`);
  return `- ${parts.join(" · ")}${note ? ` — ${note}` : ""}`;
}

/** Points as written in the note: numbers, or dates as YYYY-MM-DD. */
const fmQs = (qs: number[], dates: boolean) => (dates ? qs.map(isoOf) : qs);

export async function createNumeric(app: App, folder: string, d: NewNumeric, now = Date.now()): Promise<TFile> {
  const dates = d.kind === "date";
  const qs = cleanQs(d.qs);
  const step = dates ? 1 : Math.max(0, d.step);
  const min = dates ? undefined : d.min, max = dates ? undefined : d.max;
  check(qs, step, min, max);
  if (dates && qs.some((q) => !Number.isInteger(q))) throw new Error("Each point has to be a date.");
  const what = dates ? "date" : "number";
  if (d.market?.provider === "manifold") throw new Error(`Manifold questions can't back a ${what} forecast.`);
  const mkt = d.market ? mktPart(d.mkt) : undefined;
  const scale: Scale = { kind: dates ? "date" : "number", unit: dates ? "" : d.unit.trim(), step };
  const fm: Record<string, unknown> = {
    type: "forecast",
    kind: what,
    question: d.question,
    ...(d.market ? { market: specToString({ provider: d.market.provider, id: d.market.id }) } : {}),
    ...(dates ? {} : {
      value_unit: d.unit.trim(),
      value_step: step,
      ...(min !== undefined ? { value_min: min } : {}),
      ...(max !== undefined ? { value_max: max } : {}),
    }),
    quantiles: fmQs(qs, dates),
    quantiles_initial: fmQs(qs, dates),
    created: today(),
    updated: nowStamp(),
    ...(d.resolves ? { resolves: d.resolves } : {}),
    ...(d.topic ? { topic: d.topic } : {}),
    ...(d.origin ? { origin: d.origin } : {}),
    ...(d.blind && d.market ? { blind: true } : {}),
    status: "open",
    history: [formatNumericPoint({ t: now, qs, ...(mkt ? { mkt } : {}) }, dates)],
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
    logLine("created", qs, scale, mkt),
    "",
  ].join("\n");
  const path = await uniquePath(app, folder, sanitizeName(d.question));
  return app.vault.create(path, `---\n${stringifyYaml(fm)}---\n\n${body}`);
}

/** New points, with the market's CDF at the same moment when it's linked (left out if it had none: never a stale one). */
export async function updateNumeric(app: App, file: TFile, qsIn: number[], mktIn?: MarketCdf, note?: string, now = Date.now()) {
  const f = numericForFile(app, file);
  if (!f) throw new Error("Not a number or date forecast.");
  if (f.status !== "open") throw new Error("This forecast is already resolved.");
  const dates = f.kind === "date";
  const qs = cleanQs(qsIn);
  if (qs.length !== f.qs.length) throw new Error(`Give the same ${f.qs.length} points as before.`);
  check(qs, f.step, f.min, f.max);
  if (dates && qs.some((q) => !Number.isInteger(q))) throw new Error("Each point has to be a date.");
  const mkt = f.market ? mktPart(mktIn) : undefined;
  const prior = f.history.filter((h) => h.t > 0);
  const point: NumericPoint = { t: Math.max(now, ...prior.map((h) => h.t)), qs, ...(mkt ? { mkt } : {}) };
  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    fm.history = [...prior.map((h) => formatNumericPoint(h, dates)), formatNumericPoint(point, dates)];
    fm.quantiles = fmQs(qs, dates);
    fm.updated = stamp(point.t);
  });
  await appendToSection(app, file, "## Log", logLine("updated", qs, f, mkt, note));
}

/**
 * Link a number or date forecast made without a market to a range event or date ladder now. Your points
 * don't change: a history point is added with them and the market's reading (`mkt`, at the forecast's
 * step), and `linked_at` (the same minute) marks where you start being compared with the market. `blind`
 * is removed. Throws if the forecast can't be linked or the market has no live reading.
 */
export async function linkNumeric(app: App, file: TFile, d: { market: MarketSpec; mkt: MarketCdf | undefined }, now = Date.now()): Promise<void> {
  const fmNow = app.metadataCache.getFileCache(file)?.frontmatter;
  const f = numericFromFrontmatter(file.path, file.basename, fmNow);
  if (!f) throw new Error("Not a number or date forecast.");
  const problem = numericLinkProblem(f, fmNow!, now);
  if (problem) throw new Error(problem);
  if (d.market.provider === "manifold") throw new Error(`Manifold questions can't back a ${f.kind} forecast.`);
  const mkt = mktPart(d.mkt);
  if (!mkt) throw new Error("The market has no reading to link with.");
  const dates = f.kind === "date";
  // numericLinkProblem made sure there's dated history. Never before your last forecast.
  const prior = f.history.filter((h) => h.t > 0);
  const t = Math.max(now, ...prior.map((h) => h.t));
  const spec = specToString({ provider: d.market.provider, id: d.market.id });
  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    fm.market = spec;
    delete fm.blind;
    fm.linked_at = stamp(t);
    fm.history = [...prior.map((h) => formatNumericPoint(h, dates)), formatNumericPoint({ t, qs: f.qs, mkt }, dates)];
  });
  await appendToSection(app, file, "## Log", logLine(`linked to ${spec}`, f.qs, f, mkt, undefined, stamp(t)));
}

/** Resolve a numeric forecast to its answer (or the range it's known to lie in), or void it. */
export async function resolveNumeric(app: App, file: TFile, r: NumericResult | "void", source: string, now = Date.now()) {
  const f = numericForFile(app, file);
  if (!f) throw new Error("Not a number or date forecast.");
  const dates = f.kind === "date";
  if (r !== "void") {
    const ends = "value" in r ? [r.value] : [r.lo, r.hi].filter((x): x is number => x !== undefined);
    if (!ends.length || ends.some((x) => !Number.isFinite(x) || (dates && !Number.isInteger(x)))) throw new Error(dates ? "Give the answer as a date." : "Give the answer as a number.");
    if (!("value" in r) && r.lo !== undefined && r.hi !== undefined && r.lo > r.hi) throw new Error("The range's low end is above its high end.");
  }
  const w = (x: number) => (dates ? isoOf(x) : clean(x));
  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    delete fm.result_value;
    delete fm.result_date;
    delete fm.result_range;
    if (r === "void") fm.status = "void";
    else {
      fm.status = "resolved";
      if ("value" in r) fm[dates ? "result_date" : "result_value"] = w(r.value);
      else fm.result_range = [r.lo === undefined ? null : w(r.lo), r.hi === undefined ? null : w(r.hi)];
    }
    fm.resolved = today();
    fm.resolved_at = stamp(now);
    fm.resolution_source = source;
  });
  const label = r === "void" ? "VOID" : resultText(r, f);
  await appendToSection(app, file, "## Log", logLine(`resolved ${label} (${source})`));
  if (r === "void") return;
  await appendReview(app, file, reviewLines({ ...f, status: "resolved", result: r, resolvedAt: now }));
}

const ordinal = (n: number) => {
  const s = ["th", "st", "nd", "rd"], v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
};

/** The review written when a numeric forecast resolves. */
export function reviewLines(f: NumericForecast): string[] {
  const r = f.result!;
  const latest = scoreNumeric(f, "latest")!, time = scoreNumeric(f, "time")!;
  const h = [...f.history].sort((a, b) => a.t - b.t);
  const last = h[h.length - 1];
  const med = marketMedianText(f, last.mkt);
  const lines = [
    `- Resolved **${resultText(r, f)}** on ${today()}. Your last forecast: ${rangeText(f.qs, f)}${med !== undefined ? `; the market's median then ${med}` : ""}.`,
  ];
  const in80 = latest.latest.in80;
  if (in80 !== undefined) {
    const where = in80 ? "inside" : "outside";
    lines.push(`- The answer was ${where} your 80% range${latest.pit !== undefined ? `, at the ${ordinal(Math.min(99, Math.max(1, Math.round(latest.pit * 100))))} percentile of your forecast` : ""}.`);
  }
  const lr = pointRps(f, last, r);
  if (lr) lines.push(`- Against the market, last forecast (ranked probability score, lower is better): you ${lr.you.toFixed(3)} · market ${lr.market.toFixed(3)}.${verdict(lr.you, lr.market)}`);
  const own = ownNumericPoints(f, h).length;
  if (time.market !== undefined && time.marketFrom !== undefined) {
    // Linked later: only the time since the link counts against the market (said even with one reading, so it's clear).
    if (h.filter((pt) => pt.mkt).length > 1) {
      lines.push(`- Against the market since it was linked on ${stamp(time.marketFrom).slice(0, 10)}, averaged over time: you ${time.you!.toFixed(3)} · market ${time.market.toFixed(3)}.${verdict(time.you!, time.market)}`);
    } else {
      lines.push(`- Linked to the market on ${stamp(time.marketFrom).slice(0, 10)}: the time before doesn't count against it.`);
    }
  } else if (own > 1 && time.market !== undefined) {
    lines.push(`- Averaged over time (${plural(own, "forecast")}, each counted for as long as it stood): you ${time.you!.toFixed(3)} · market ${time.market.toFixed(3)}.${verdict(time.you!, time.market)}`);
  }
  return lines;
}
