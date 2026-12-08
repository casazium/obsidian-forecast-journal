import { App, MarkdownRenderChild, TFile, debounce } from "obsidian";
import { Observed } from "./attention";
import { BandStep, ChartFrame, ChartModel, ChartPoint, NumericChartModel, buildChartModel, buildNumericChartModel, chartFrame, pointAt, spreadLabels, timeTicks } from "./chart-model";
import { fmtValue } from "./numeric";
import { fmtDate, localDay } from "./dates";
import { fmtX } from "./scale";
import { NumericForecast } from "./numeric-note";
import { numericForFile, rangeText, resultText } from "./numeric-store";
import { stamp } from "./history";
import { Forecast, fmtPct } from "./schema";
import { forecastForFile } from "./store";

/**
 * The per-forecast chart: your probability and the market's over time, as step lines (each value
 * holds until the next update, as scoring reads them). Rendered by a ```forecast-chart block, which
 * charts the note it sits in, or the forecast linked inside it (`[[Forecasts/Will X]]`).
 */

const SVG = "http://www.w3.org/2000/svg";
const svgEl = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, parent?: Element) => {
  const e = activeDocument.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  parent?.appendChild(e);
  return e;
};

/** Steps as one SVG path, broken where a step doesn't start where the last one ended. */
function stepPath(steps: ChartModel["you"], x: (t: number) => number, y: (p: number) => number): string {
  let d = "";
  let lastTo: number | undefined;
  for (const s of steps) {
    d += s.from === lastTo ? ` V${y(s.p).toFixed(1)}` : ` M${x(s.from).toFixed(1)} ${y(s.p).toFixed(1)}`;
    d += ` H${x(s.to).toFixed(1)}`;
    lastTo = s.to;
  }
  return d.trim();
}

const endWord = (m: ChartModel) =>
  m.end.kind === "void" ? "Voided"
    : m.end.kind === "resolved" ? `Resolved ${m.end.winner ?? (m.end.result === "yes" ? "YES" : m.end.result === "no" ? "NO" : "")}`.trim() : "";

/** Grid, axis labels and the resolution marker, shared by both charts. */
function drawFrame(svg: SVGSVGElement, g: ChartFrame, m: ChartModel, x: (t: number) => number, y: (p: number) => number) {
  const { H, L, T, PW, PH } = g;
  for (const v of [0, 0.25, 0.5, 0.75, 1]) {
    svgEl("line", { x1: L, x2: L + PW, y1: y(v), y2: y(v), class: "fj-grid" }, svg);
    svgEl("text", { x: L - 6, y: y(v) + 3.5, class: "fj-axis-label", "text-anchor": "end" }, svg).textContent = `${v * 100}%`;
  }
  timeTicks(m.t0, m.t1, g.maxTicks).forEach((tk, i) => {
    const anchor = i === 0 && x(tk.t) - L < 20 ? "start" : "middle";
    svgEl("text", { x: x(tk.t), y: H - 8, class: "fj-axis-label", "text-anchor": anchor }, svg).textContent = tk.label;
  });
  if (m.end.kind !== "now") {
    svgEl("line", { x1: x(m.end.t), x2: x(m.end.t), y1: T - 2, y2: T + PH, class: "fj-fc-end" }, svg);
    // Above the plot, so it never sits on a line near 100%.
    svgEl("text", { x: x(m.end.t), y: T - 6, class: "fj-axis-label", "text-anchor": "end" }, svg).textContent = endWord(m);
  }
}

/**
 * Hover / keyboard: a crosshair that snaps to the nearest stop, and one tooltip (filled by `fill`) for
 * every series at that time.
 */
function attachHover(svg: SVGSVGElement, wrap: HTMLElement, g: ChartFrame, m: { t0: number; t1: number }, x: (t: number) => number, stops: { t: number }[], fill: (tip: HTMLElement, i: number) => void) {
  const { W, L, T, PW, PH } = g;
  const tooltip = wrap.createDiv({ cls: "fj-tooltip" });
  const cross = svgEl("line", { x1: 0, x2: 0, y1: T, y2: T + PH, class: "fj-fc-cross" }, svg);
  const hit = svgEl("rect", { x: L, y: T, width: PW, height: PH, class: "fj-hit" }, svg);
  let active = -1;
  const show = (i: number) => {
    active = i;
    const s = stops[i];
    cross.setAttribute("x1", String(x(s.t)));
    cross.setAttribute("x2", String(x(s.t)));
    cross.addClass("is-visible");
    tooltip.empty();
    fill(tooltip, i);
    const box = svg.getBoundingClientRect(), host = wrap.getBoundingClientRect();
    const scale = box.width / W;
    tooltip.setCssStyles({ left: `${box.left - host.left + x(s.t) * scale}px`, top: `${box.top - host.top + T * scale}px` });
    tooltip.addClass("is-visible");
  };
  const hide = () => { active = -1; cross.removeClass("is-visible"); tooltip.removeClass("is-visible"); };
  const nearest = (clientX: number) => {
    const box = svg.getBoundingClientRect();
    const t = m.t0 + (((clientX - box.left) / box.width) * W - L) / PW * (m.t1 - m.t0);
    let best = 0;
    stops.forEach((s, i) => { if (Math.abs(s.t - t) < Math.abs(stops[best].t - t)) best = i; });
    return best;
  };
  // pointerdown too, so a tap shows a value on a touch screen (pointermove alone needs a drag).
  hit.addEventListener("pointerdown", (e) => show(nearest(e.clientX)));
  hit.addEventListener("pointermove", (e) => show(nearest(e.clientX)));
  hit.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") hide(); });
  svg.addEventListener("blur", hide);
  svg.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const dir = e.key === "ArrowRight" ? 1 : -1;
      show(active < 0 ? (dir > 0 ? 0 : stops.length - 1) : Math.min(stops.length - 1, Math.max(0, active + dir)));
    } else if (e.key === "Escape") hide();
  });
}

/** Long option names are cut short in the end labels (the legend, tooltip and table have them whole). */
export const shortName = (s: string, max = 11) => (Array.from(s).length > max ? `${Array.from(s).slice(0, max - 1).join("")}…` : s);

/** Multiple choice: one line per option, in a fixed colour order, with direct labels, legend and table. */
function drawMultiChart(el: HTMLElement, m: ChartModel, g: ChartFrame) {
  const { W, H, L, T, PW, PH } = g;
  const opts = m.options!;
  const legend = el.createDiv({ cls: "fj-fc-legend" });
  opts.forEach((o, i) => {
    const item = legend.createSpan({ cls: "fj-fc-key" });
    item.createSpan({ cls: `fj-fc-swatch is-opt-${i}` });
    item.createSpan({ text: o.name });
  });
  const hasMarket = opts.some((o) => o.market.length);
  if (hasMarket) {
    const item = legend.createSpan({ cls: "fj-fc-key" });
    item.createSpan({ cls: "fj-fc-swatch is-mkt-key" });
    item.createSpan({ text: "Market (dashed)" });
  }
  legend.createSpan({ cls: "fj-muted fj-fc-note", text: "Each value holds until the next update, as it's scored." });

  const wrap = el.createDiv({ cls: "fj-fc-plot" });
  const x = (t: number) => L + ((t - m.t0) / (m.t1 - m.t0)) * PW;
  const y = (p: number) => T + (1 - p) * PH;
  const svg = svgEl("svg", {
    viewBox: `0 0 ${W} ${H}`, class: "fj-svg", role: "img", tabindex: 0,
    "aria-label": `Your probability${hasMarket ? " and the market's" : ""} for each of ${opts.length} options over time, ${m.points.length} update${m.points.length === 1 ? "" : "s"}. Use the arrow keys to step through them; the table below has every value.`,
  });
  wrap.appendChild(svg);
  drawFrame(svg, g, m, x, y);

  // Market lines first, under yours; later options first, so the first option sits on top where lines overlap.
  for (let i = opts.length - 1; i >= 0; i--) {
    if (opts[i].market.length) svgEl("path", { d: stepPath(opts[i].market, x, y), class: `fj-fc-line is-opt-${i} is-mkt` }, svg);
  }
  for (let i = opts.length - 1; i >= 0; i--) svgEl("path", { d: stepPath(opts[i].steps, x, y), class: `fj-fc-line is-opt-${i}` }, svg);
  for (let i = opts.length - 1; i >= 0; i--) {
    for (const pt of m.points) svgEl("circle", { cx: x(pt.t), cy: y(pt.ps![i]), r: 4, class: `fj-fc-dot is-opt-${i}` }, svg);
  }

  const last = m.points[m.points.length - 1].ps!;
  const ys = spreadLabels(last.map((p) => y(p)), 13, T + 4, T + PH);
  opts.forEach((o, i) => {
    svgEl("text", { x: L + PW + 8, y: ys[i] + 4, class: "fj-fc-label" }, svg).textContent = `${shortName(o.name)} ${fmtPct(last[i])}`;
  });

  attachHover(svg, wrap, g, m, x, m.points, (tip, i) => {
    tip.createDiv({ cls: "fj-fc-tip-head", text: `${stamp(m.points[i].t)} · ${i === 0 ? "First forecast" : i === m.linkPoint ? "Linked to the market" : "Update"}` });
    opts.forEach((o, k) => {
      const r = tip.createDiv({ cls: "fj-fc-tip-row" });
      r.createSpan({ cls: `fj-fc-swatch is-opt-${k}` });
      const ms = m.points[i].ms;
      r.createSpan({ text: `${o.name} ${fmtPct(m.points[i].ps![k])}${ms ? ` · market ${fmtPct(ms[k])}` : ""}` });
    });
  });

  const details = el.createEl("details", { cls: "fj-fc-table" });
  details.createEl("summary", { text: "Table" });
  const table = details.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
  const hr = table.createEl("thead").createEl("tr");
  for (const h of ["When", ...opts.map((o) => o.name)]) hr.createEl("th", { text: h });
  const tb = table.createEl("tbody");
  for (const p of m.points) {
    const tr = tb.createEl("tr");
    tr.createEl("td", { text: stamp(p.t), cls: "fj-num" });
    p.ps!.forEach((v, k) => tr.createEl("td", { text: `${fmtPct(v, 1)}${p.ms ? ` · mkt ${fmtPct(p.ms[k], 1)}` : ""}`, cls: "fj-num" }));
  }
  if (m.end.kind !== "now") {
    const tr = tb.createEl("tr", { cls: "fj-muted" });
    tr.createEl("td", { text: stamp(m.end.t), cls: "fj-num" });
    tr.createEl("td", { text: endWord(m), attr: { colspan: String(opts.length) } });
  }
}

/** Draw the chart for `model` into `el` (emptied first), in the compact frame on phones. */
export function drawForecastChart(el: HTMLElement, m: ChartModel, compact = activeDocument.body.hasClass("is-phone")) {
  el.empty();
  el.addClass("fj-fc");
  const g = chartFrame(compact);
  if (m.options) { drawMultiChart(el, m, g); return; }
  const { W, H, L, T, PW, PH } = g;

  const legend = el.createDiv({ cls: "fj-fc-legend" });
  for (const [cls, name] of [["is-you", "You"], ["is-market", "Market"]] as const) {
    if (cls === "is-market" && !m.market.length && !m.observed) continue;
    const item = legend.createSpan({ cls: "fj-fc-key" });
    item.createSpan({ cls: `fj-fc-swatch ${cls}` });
    item.createSpan({ text: name });
  }
  if (m.observed) {
    const item = legend.createSpan({ cls: "fj-fc-key" });
    item.createSpan({ cls: "fj-fc-ring" });
    item.createSpan({ text: "Market at last check" });
  }
  legend.createSpan({ cls: "fj-muted fj-fc-note", text: "Each value holds until the next update, as it's scored." });

  const wrap = el.createDiv({ cls: "fj-fc-plot" });
  const x = (t: number) => L + ((t - m.t0) / (m.t1 - m.t0)) * PW;
  const y = (p: number) => T + (1 - p) * PH;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${W} ${H}`, class: "fj-svg", role: "img", tabindex: 0,
    "aria-label": `Your forecast and the market over time, ${m.points.length} update${m.points.length === 1 ? "" : "s"}. Use the arrow keys to step through them; the table below has every value.`,
  });
  wrap.appendChild(svg);
  drawFrame(svg, g, m, x, y);

  // Lines under markers; market first so yours sits on top where they meet.
  if (m.market.length) svgEl("path", { d: stepPath(m.market, x, y), class: "fj-fc-line is-market" }, svg);
  svgEl("path", { d: stepPath(m.you, x, y), class: "fj-fc-line is-you" }, svg);
  for (const pt of m.points) {
    if (pt.market !== undefined) svgEl("circle", { cx: x(pt.t), cy: y(pt.market), r: 4, class: "fj-fc-dot is-market" }, svg);
  }
  for (const pt of m.points) svgEl("circle", { cx: x(pt.t), cy: y(pt.you), r: 4, class: "fj-fc-dot is-you" }, svg);
  if (m.observed) svgEl("circle", { cx: x(m.observed.t), cy: y(m.observed.p), r: 4, class: "fj-fc-dot is-observed" }, svg);

  // Direct labels at the right: your latest, and the market's latest known price.
  const lastYou = m.you[m.you.length - 1].p;
  const lastMarket = m.observed?.p ?? m.market[m.market.length - 1]?.p;
  const labels: { text: string; cls: string; y: number }[] = [{ text: `You ${fmtPct(lastYou)}`, cls: "is-you", y: y(lastYou) }];
  if (lastMarket !== undefined) labels.push({ text: `Market ${fmtPct(lastMarket)}`, cls: "is-market", y: y(lastMarket) });
  const ys = spreadLabels(labels.map((l) => l.y), 13, T + 4, T + PH);
  labels.forEach((l, i) => {
    svgEl("text", { x: L + PW + 8, y: ys[i] + 4, class: `fj-fc-label ${l.cls}` }, svg).textContent = l.text;
  });

  // Hover / keyboard: a crosshair that snaps to the nearest update, and one tooltip for both series.
  const stops: { t: number; you?: number; market?: number; note: string }[] = m.points.map((p, i) => ({
    t: p.t, you: p.you, market: p.market, note: i === 0 ? "First forecast" : i === m.linkPoint ? "Linked to the market" : "Update",
  }));
  if (m.observed) stops.push({ t: m.observed.t, market: m.observed.p, note: "Market at the last background check" });
  attachHover(svg, wrap, g, m, x, stops, (tooltip, i) => {
    const s = stops[i];
    tooltip.createDiv({ cls: "fj-fc-tip-head", text: `${stamp(s.t)} · ${s.note}` });
    const row = (cls: string, name: string, v?: number) => {
      const r = tooltip.createDiv({ cls: "fj-fc-tip-row" });
      r.createSpan({ cls: `fj-fc-swatch ${cls}` });
      r.createSpan({ text: `${name} ${fmtPct(v)}` });
    };
    // "In force" values: an observation doesn't change your number, and a point without a market price shows a dash.
    const youNow = s.you ?? m.points[pointAt(m.points, s.t)].you;
    row("is-you", "You", youNow);
    if (m.market.length || m.observed) row("is-market", "Market", s.market);
  });

  renderTable(el.createEl("details", { cls: "fj-fc-table" }), m.points, m);
}

function renderTable(details: HTMLElement, points: ChartPoint[], m: ChartModel) {
  details.createEl("summary", { text: "Table" });
  const table = details.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
  const hr = table.createEl("thead").createEl("tr");
  for (const h of ["When", "You", "Market", "Change"]) hr.createEl("th", { text: h });
  const tb = table.createEl("tbody");
  points.forEach((p, i) => {
    const tr = tb.createEl("tr");
    tr.createEl("td", { text: stamp(p.t), cls: "fj-num" });
    tr.createEl("td", { text: fmtPct(p.you, 1), cls: "fj-num" });
    tr.createEl("td", { text: fmtPct(p.market, 1), cls: "fj-num" });
    const d = i ? Math.round((p.you - points[i - 1].you) * 1000) / 10 : undefined;
    tr.createEl("td", { text: d === undefined ? "—" : d === 0 ? "0" : `${d > 0 ? "+" : "−"}${Math.abs(d)} pts`, cls: "fj-num" });
  });
  if (m.observed) {
    const tr = tb.createEl("tr", { cls: "fj-muted" });
    tr.createEl("td", { text: stamp(m.observed.t), cls: "fj-num" });
    tr.createEl("td", { text: "—", cls: "fj-num" });
    tr.createEl("td", { text: fmtPct(m.observed.p, 1), cls: "fj-num" });
    tr.createEl("td", { text: "last check" });
  }
  if (m.end.kind !== "now") {
    const tr = tb.createEl("tr", { cls: "fj-muted" });
    tr.createEl("td", { text: stamp(m.end.t), cls: "fj-num" });
    tr.createEl("td", { text: endWord(m), attr: { colspan: "3" } });
  }
}

export interface ChartHost {
  app: App;
  observed(): Record<string, Observed>;
}

/** The forecast a ```forecast-chart block points at: a [[link]] in the block, else the note it's in. */
export function chartTarget(host: ChartHost, source: string, sourcePath: string): TFile | null {
  const link = /\[\[([^\]|#]+)/.exec(source)?.[1]?.trim();
  if (link) return host.app.metadataCache.getFirstLinkpathDest(link, sourcePath);
  const f = host.app.vault.getAbstractFileByPath(sourcePath);
  return f instanceof TFile ? f : null;
}

/** What a chart block shows: a forecast's chart, a number or date forecast's chart, or a message. */
export type ChartContent = { forecast: Forecast } | { numeric: NumericForecast } | { message: string };

export const CHART_NOT_FOUND = "◎ Forecast chart: linked note not found.";
export const CHART_READING = "◎ Reading the forecast…";
export const CHART_NOT_FORECAST = "◎ Not a forecast note, so there's nothing to chart.";

/**
 * What to chart for a block's target note. A note Obsidian hasn't read yet (a forecast just made, for a
 * moment) is waited for rather than called "not a forecast"; the block redraws once it's read.
 */
export function chartContent(app: App, file: TFile | null): ChartContent {
  if (!file) return { message: CHART_NOT_FOUND };
  if (file.extension === "md" && !app.metadataCache.getFileCache(file)) return { message: CHART_READING };
  const f = forecastForFile(app, file);
  if (f) return { forecast: f };
  const n = numericForFile(app, file);
  return n ? { numeric: n } : { message: CHART_NOT_FORECAST };
}

export class ForecastChartBlock extends MarkdownRenderChild {
  constructor(el: HTMLElement, private host: ChartHost, private source: string, private sourcePath: string, private changedEvent: string) { super(el); }

  onload() {
    const rerender = debounce(() => this.render(), 300, true);
    this.registerEvent(this.host.app.metadataCache.on("changed", (file) => { if (file.path === this.target()?.path) rerender(); }));
    this.registerEvent(this.host.app.metadataCache.on("resolved", rerender));
    this.registerEvent(this.host.app.workspace.on(this.changedEvent as "quit", rerender));
    this.render();
  }

  private target() { return chartTarget(this.host, this.source, this.sourcePath); }

  private render() {
    const el = this.containerEl;
    const file = this.target();
    const c = chartContent(this.host.app, file);
    if ("message" in c) {
      el.empty();
      el.createDiv({ cls: "fj-muted", text: c.message });
      return;
    }
    if ("numeric" in c) {
      const n = c.numeric;
      const model = buildNumericChartModel(n, Date.now());
      if (model) drawNumericChart(el, model, n);
      else { el.empty(); el.createDiv({ cls: "fj-muted", text: "◎ This forecast has no dated history to chart yet. It will after its next update." }); }
      return;
    }
    const f = c.forecast;
    const model = buildChartModel(f, Date.now(), file ? this.host.observed()[file.path] : undefined);
    if (!model) {
      el.empty();
      el.createDiv({ cls: "fj-muted", text: "◎ This forecast has no dated history to chart yet. It will after its next update." });
      return;
    }
    drawForecastChart(el, model);
  }
}

/** Steps of one value as an SVG path (as stepPath, for a band's edge or median). */
const bandPath = (steps: BandStep[], key: "lo80" | "lo50" | "mid" | "hi50" | "hi80", x: (t: number) => number, y: (v: number) => number) =>
  stepPath(steps.map((s) => ({ from: s.from, to: s.to, p: s[key] })), x, y);

/**
 * A number forecast over time: your median as a line inside your 50% and 80% ranges (shaded), the
 * market's median and 80% range dashed, and the answer once known.
 */
export function drawNumericChart(el: HTMLElement, m: NumericChartModel, f: NumericForecast, compact = activeDocument.body.hasClass("is-phone")) {
  el.empty();
  el.addClass("fj-fc");
  const base = chartFrame(compact);
  const dates = f.kind === "date";
  const v = (x: number) => (dates ? fmtDate(x) : fmtValue(x, "", f.step));
  // A market point past a date market's last deadline is Infinity: say "after" that day.
  const mv = (x: number, s: BandStep) => (Number.isFinite(x) ? v(x) : `after ${fmtDate(s.last!)}`);
  const mFull = (x: number, s: BandStep) => (Number.isFinite(x) ? fmtX(f, x) : `after ${fmtDate(s.last!)}`);
  const tickText = (i: number) => m.yLabels?.[i] ?? v(m.yTicks[i]);
  // Room on the left for the longest value label.
  const L = Math.max(base.L, 8 + 6.2 * Math.max(...m.yTicks.map((_, i) => tickText(i).length)));
  // The end labels: your latest median, the market's, and the answer (texts here, positions once drawn).
  const lastYou = m.you[m.you.length - 1].mid;
  const lastMarket = m.market[m.market.length - 1];
  const r = m.result;
  const ends: { text: string; cls: string; at: number }[] = [{ text: `You ${v(lastYou)}`, cls: "is-you", at: lastYou }];
  if (lastMarket) ends.push({ text: `Market ${mv(lastMarket.mid, lastMarket)}`, cls: "is-market", at: lastMarket.mid });
  if (r && (r.lo !== undefined || r.hi !== undefined)) {
    const at = r.lo !== undefined && r.hi !== undefined ? (r.lo + r.hi) / 2 : (r.lo ?? r.hi)!;
    const text = dates && f.result ? resultText(f.result, f)
      : r.lo === r.hi ? v(at) : r.lo === undefined ? `≤${v(r.hi!)}` : r.hi === undefined ? `≥${v(r.lo)}` : `${v(r.lo)}–${v(r.hi)}`;
    ends.push({ text: `Answer ${text}`, cls: "is-result", at });
  }
  // Room on the right for the longest of them (dates run long: "Market after Jun 30, 2027"), within reason.
  const R = Math.min(Math.max(base.R, 12 + 6.2 * Math.max(...ends.map((e) => e.text.length))), base.W * 0.4);
  const g: ChartFrame = { ...base, L, R, PW: base.W - L - R };
  const { W, H, T, PW, PH } = g;
  const hasMarket = m.market.length > 0;

  const legend = el.createDiv({ cls: "fj-fc-legend" });
  const key = (cls: string, name: string) => {
    const item = legend.createSpan({ cls: "fj-fc-key" });
    item.createSpan({ cls: `fj-fc-swatch ${cls}` });
    item.createSpan({ text: name });
  };
  key("is-you", dates ? "Your median date" : "Your median");
  key("is-band", "Your 50% and 80% ranges");
  if (m.today) key("is-today", "Today (nothing can happen before it)");
  if (hasMarket) key("is-market", "Market median and 80% (dashed)");
  if (m.result) key("is-result", "Answer");
  if (f.unit) legend.createSpan({ cls: "fj-muted fj-fc-note", text: `Values in ${f.unit}.` });

  const wrap = el.createDiv({ cls: "fj-fc-plot" });
  const x = (t: number) => L + ((t - m.t0) / (m.t1 - m.t0)) * PW;
  const y = (val: number) => T + (1 - (Math.min(Math.max(val, m.y0), m.y1) - m.y0) / (m.y1 - m.y0)) * PH;
  const svg = svgEl("svg", {
    viewBox: `0 0 ${W} ${H}`, class: "fj-svg", role: "img", tabindex: 0,
    "aria-label": `Your ${dates ? "dates" : "range for the answer"}${hasMarket ? " and the market's" : ""} over time, ${m.you.length} forecast${m.you.length === 1 ? "" : "s"}. Use the arrow keys to step through them; the table below has every value.`,
  });
  wrap.appendChild(svg);

  m.yTicks.forEach((t, i) => {
    svgEl("line", { x1: L, x2: L + PW, y1: y(t), y2: y(t), class: "fj-grid" }, svg);
    svgEl("text", { x: L - 6, y: y(t) + 3.5, class: "fj-axis-label", "text-anchor": "end" }, svg).textContent = tickText(i);
  });
  if (m.today) {
    // Where today was, as time passes: the date of each moment.
    svgEl("line", { x1: x(m.t0), x2: x(m.t1), y1: y(localDay(m.t0)), y2: y(localDay(m.t1)), class: "fj-fc-today" }, svg);
  }
  timeTicks(m.t0, m.t1, g.maxTicks).forEach((tk, i) => {
    const anchor = i === 0 && x(tk.t) - L < 20 ? "start" : "middle";
    svgEl("text", { x: x(tk.t), y: H - 8, class: "fj-axis-label", "text-anchor": anchor }, svg).textContent = tk.label;
  });
  if (m.end.kind !== "now") {
    svgEl("line", { x1: x(m.end.t), x2: x(m.end.t), y1: T - 2, y2: T + PH, class: "fj-fc-end" }, svg);
    svgEl("text", { x: x(m.end.t), y: T - 6, class: "fj-axis-label", "text-anchor": "end" }, svg).textContent = m.end.kind === "void" ? "Voided" : "Resolved";
  }

  // Bands first, then the answer, the market's lines, and your median on top.
  for (const s of m.you) {
    svgEl("rect", { x: x(s.from), y: y(s.hi80), width: Math.max(0, x(s.to) - x(s.from)), height: Math.max(0, y(s.lo80) - y(s.hi80)), class: "fj-band is-80" }, svg);
    svgEl("rect", { x: x(s.from), y: y(s.hi50), width: Math.max(0, x(s.to) - x(s.from)), height: Math.max(0, y(s.lo50) - y(s.hi50)), class: "fj-band is-50" }, svg);
  }
  if (m.result) {
    const r = m.result;
    if (r.lo !== undefined && r.hi !== undefined && r.lo === r.hi) {
      svgEl("line", { x1: L, x2: L + PW, y1: y(r.lo), y2: y(r.lo), class: "fj-fc-result" }, svg);
    } else {
      const top = r.hi !== undefined ? y(r.hi) : T, bottom = r.lo !== undefined ? y(r.lo) : T + PH;
      svgEl("rect", { x: L, y: top, width: PW, height: Math.max(1, bottom - top), class: "fj-fc-result-band" }, svg);
    }
  }
  if (hasMarket) {
    for (const k of ["lo80", "hi80"] as const) svgEl("path", { d: bandPath(m.market, k, x, y), class: "fj-fc-line is-market is-edge" }, svg);
    svgEl("path", { d: bandPath(m.market, "mid", x, y), class: "fj-fc-line is-market is-dashed" }, svg);
  }
  svgEl("path", { d: bandPath(m.you, "mid", x, y), class: "fj-fc-line is-you" }, svg);
  for (const s of m.you) svgEl("circle", { cx: x(s.from), cy: y(s.mid), r: 4, class: "fj-fc-dot is-you" }, svg);

  const labels = ends.map((e) => ({ text: e.text, cls: e.cls, y: y(e.at) }));
  const ys = spreadLabels(labels.map((l) => l.y), 13, T + 4, T + PH);
  labels.forEach((l, i) => {
    svgEl("text", { x: L + PW + 8, y: ys[i] + 4, class: `fj-fc-label ${l.cls}` }, svg).textContent = l.text;
  });

  const qsAt = (i: number) => f.history.filter((h) => h.t > 0).sort((a, b) => a.t - b.t)[i]?.qs;
  const marketAt = (t: number) => m.market.find((s) => s.from === t);
  attachHover(svg, wrap, g, m, x, m.you.map((s) => ({ t: s.from })), (tip, i) => {
    const s = m.you[i];
    tip.createDiv({ cls: "fj-fc-tip-head", text: `${stamp(s.from)} · ${i === 0 ? "First forecast" : "Update"}` });
    const row = (cls: string, text: string) => {
      const rr = tip.createDiv({ cls: "fj-fc-tip-row" });
      rr.createSpan({ cls: `fj-fc-swatch ${cls}` });
      rr.createSpan({ text });
    };
    const qs = qsAt(i);
    row("is-you", `You ${qs ? rangeText(qs, f) : v(s.mid)}`);
    const mk = marketAt(s.from);
    if (hasMarket) row("is-market", mk ? `Market median ${mFull(mk.mid, mk)} · 80%: ${mv(mk.lo80, mk)} – ${mv(mk.hi80, mk)}` : "Market —");
  });

  const details = el.createEl("details", { cls: "fj-fc-table" });
  details.createEl("summary", { text: "Table" });
  const table = details.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
  const hr = table.createEl("thead").createEl("tr");
  for (const h of ["When", "You", ...(hasMarket ? ["Market median", "Market 80%"] : [])]) hr.createEl("th", { text: h });
  const tb = table.createEl("tbody");
  m.you.forEach((s, i) => {
    const tr = tb.createEl("tr");
    tr.createEl("td", { text: stamp(s.from), cls: "fj-num" });
    const qs = qsAt(i);
    tr.createEl("td", { text: qs ? rangeText(qs, f) : v(s.mid), cls: "fj-num" });
    if (hasMarket) {
      const mk = marketAt(s.from);
      tr.createEl("td", { text: mk ? mFull(mk.mid, mk) : "—", cls: "fj-num" });
      tr.createEl("td", { text: mk ? `${mv(mk.lo80, mk)} – ${mv(mk.hi80, mk)}` : "—", cls: "fj-num" });
    }
  });
  if (m.end.kind !== "now") {
    const tr = tb.createEl("tr", { cls: "fj-muted" });
    tr.createEl("td", { text: stamp(m.end.t), cls: "fj-num" });
    tr.createEl("td", { text: m.end.kind === "void" ? "Voided" : `Resolved ${f.result ? resultTextFor(f) : ""}`.trim(), attr: { colspan: hasMarket ? "3" : "1" } });
  }
}

const resultTextFor = (f: NumericForecast) => (f.result ? resultText(f.result, f) : "");
