import { App, TFile, stringifyYaml } from "obsidian";
import { MarketSpec } from "../types";
import { stamp } from "./history";
import { NumericResult, clean, fmtValue, quantileProblem } from "./numeric";
import { MarketCdf, liveEdges, marketQuantile } from "./numeric-markets";
import { NumericForecast, NumericPoint, formatNumericPoint, numericFromFrontmatter } from "./numeric-note";
import { pointRps, scoreNumeric } from "./numeric-scoring";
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

/**
 * "3.4 – 4.1% (median 3.75%)", or with five points "3.4 / 3.6 / 3.75 / 3.9 / 4.1%". The unit is given
 * once per range ("12,000 – 19,000 cars"), except "$", which goes on every number.
 */
export function rangeText(qs: number[], unit: string, step: number): string {
  const v = (x: number) => fmtValue(x, unit, step);
  const bare = (x: number) => (unit.trim() === "$" ? v(x) : fmtValue(x, "", step));
  if (qs.length === 3) {
    if (qs[0] === qs[2]) return v(qs[1]);
    return `${bare(qs[0])} – ${v(qs[2])} (median ${v(qs[1])})`;
  }
  return [...qs.slice(0, -1).map(bare), v(qs[qs.length - 1])].join(" / ");
}

/** "3.7%", "66–67°F", "under 38,000", "4.4% or more". */
export function resultText(r: NumericResult, unit: string, step: number): string {
  const v = (x: number) => fmtValue(x, unit, step);
  if ("value" in r) return v(r.value);
  if (r.lo !== undefined && r.hi !== undefined) return `${v(r.lo)} – ${v(r.hi)}`;
  if (r.hi !== undefined) return `${v(r.hi)} or less`;
  return r.lo !== undefined ? `${v(r.lo)} or more` : "unknown";
}

/** The market's median at a point, when it had enough of a reading. */
export const marketMedian = (c: MarketCdf | undefined): number | undefined => (c && c.edges.length >= 2 ? marketQuantile(c, 0.5) : undefined);

export interface NewNumeric {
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
}

const cleanQs = (qs: number[]) => qs.map(clean);

function check(qs: number[], step: number, min?: number, max?: number): void {
  const p = quantileProblem(qs, step, min, max);
  if (p) throw new Error(p);
}

/** The market part of a point: live edges only, none if it had no reading or is already sure at every edge. */
function mktPart(c: MarketCdf | undefined): MarketCdf | undefined {
  if (!c) return undefined;
  const live = liveEdges(c);
  return live.edges.length ? { edges: live.edges.map(clean), cum: live.cum.map(clean) } : undefined;
}

function logLine(kind: string, qs?: number[], f?: { unit: string; step: number }, mkt?: MarketCdf, note?: string): string {
  const parts = [nowStamp(), kind];
  if (qs && f) parts.push(`me ${rangeText(qs, f.unit, f.step)}`);
  const med = marketMedian(mkt);
  if (med !== undefined && f) parts.push(`market median ${fmtValue(med, f.unit, f.step)}`);
  return `- ${parts.join(" · ")}${note ? ` — ${note}` : ""}`;
}

export async function createNumeric(app: App, folder: string, d: NewNumeric, now = Date.now()): Promise<TFile> {
  const qs = cleanQs(d.qs);
  const step = Math.max(0, d.step);
  check(qs, step, d.min, d.max);
  if (d.market?.provider === "manifold") throw new Error("Manifold questions can't back a number forecast.");
  const mkt = d.market ? mktPart(d.mkt) : undefined;
  const fm: Record<string, unknown> = {
    type: "forecast",
    kind: "number",
    question: d.question,
    ...(d.market ? { market: specToString({ provider: d.market.provider, id: d.market.id }) } : {}),
    value_unit: d.unit.trim(),
    value_step: step,
    ...(d.min !== undefined ? { value_min: d.min } : {}),
    ...(d.max !== undefined ? { value_max: d.max } : {}),
    quantiles: qs,
    quantiles_initial: qs,
    created: today(),
    updated: nowStamp(),
    ...(d.resolves ? { resolves: d.resolves } : {}),
    ...(d.topic ? { topic: d.topic } : {}),
    ...(d.blind && d.market ? { blind: true } : {}),
    status: "open",
    history: [formatNumericPoint({ t: now, qs, ...(mkt ? { mkt } : {}) })],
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
    logLine("created", qs, { unit: d.unit.trim(), step }, mkt),
    "",
  ].join("\n");
  const path = await uniquePath(app, folder, sanitizeName(d.question));
  return app.vault.create(path, `---\n${stringifyYaml(fm)}---\n\n${body}`);
}

/** New points, with the market's CDF at the same moment when it's linked (left out if it had none: never a stale one). */
export async function updateNumeric(app: App, file: TFile, qsIn: number[], mktIn?: MarketCdf, note?: string, now = Date.now()) {
  const f = numericForFile(app, file);
  if (!f) throw new Error("Not a number forecast.");
  if (f.status !== "open") throw new Error("This forecast is already resolved.");
  const qs = cleanQs(qsIn);
  if (qs.length !== f.qs.length) throw new Error(`Give the same ${f.qs.length} points as before.`);
  check(qs, f.step, f.min, f.max);
  const mkt = f.market ? mktPart(mktIn) : undefined;
  const prior = f.history.filter((h) => h.t > 0);
  const point: NumericPoint = { t: Math.max(now, ...prior.map((h) => h.t)), qs, ...(mkt ? { mkt } : {}) };
  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    fm.history = [...prior.map(formatNumericPoint), formatNumericPoint(point)];
    fm.quantiles = qs;
    fm.updated = stamp(point.t);
  });
  await appendToSection(app, file, "## Log", logLine("updated", qs, f, mkt, note));
}

/** Resolve a numeric forecast to its answer (or the range it's known to lie in), or void it. */
export async function resolveNumeric(app: App, file: TFile, r: NumericResult | "void", source: string, now = Date.now()) {
  const f = numericForFile(app, file);
  if (!f) throw new Error("Not a number forecast.");
  if (r !== "void") {
    const ends = "value" in r ? [r.value] : [r.lo, r.hi].filter((x): x is number => x !== undefined);
    if (!ends.length || ends.some((x) => !Number.isFinite(x))) throw new Error("Give the answer as a number.");
    if (!("value" in r) && r.lo !== undefined && r.hi !== undefined && r.lo > r.hi) throw new Error("The range's low end is above its high end.");
  }
  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    delete fm.result_value;
    delete fm.result_range;
    if (r === "void") fm.status = "void";
    else {
      fm.status = "resolved";
      if ("value" in r) fm.result_value = clean(r.value);
      else fm.result_range = [r.lo ?? null, r.hi ?? null];
    }
    fm.resolved = today();
    fm.resolved_at = stamp(now);
    fm.resolution_source = source;
  });
  const label = r === "void" ? "VOID" : resultText(r, f.unit, f.step);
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
  const med = marketMedian(last.mkt);
  const lines = [
    `- Resolved **${resultText(r, f.unit, f.step)}** on ${today()}. Your last forecast: ${rangeText(f.qs, f.unit, f.step)}${med !== undefined ? `; the market's median then ${fmtValue(med, f.unit, f.step)}` : ""}.`,
  ];
  const in80 = latest.latest.in80;
  if (in80 !== undefined) {
    const where = in80 ? "inside" : "outside";
    lines.push(`- The answer was ${where} your 80% range${latest.pit !== undefined ? `, at the ${ordinal(Math.min(99, Math.max(1, Math.round(latest.pit * 100))))} percentile of your forecast` : ""}.`);
  }
  const lr = pointRps(f, last, r);
  if (lr) lines.push(`- Against the market, last forecast (ranked probability score, lower is better): you ${lr.you.toFixed(3)} · market ${lr.market.toFixed(3)}.${verdict(lr.you, lr.market)}`);
  if (h.length > 1 && time.market !== undefined) {
    lines.push(`- Averaged over time (${plural(h.length, "forecast")}, each counted for as long as it stood): you ${time.you!.toFixed(3)} · market ${time.market.toFixed(3)}.${verdict(time.you!, time.market)}`);
  }
  return lines;
}
