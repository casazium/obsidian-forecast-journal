import { Component, MarkdownRenderChild, Notice, TFile, debounce } from "obsidian";
import { MarketHub, Subscription } from "../hub";
import { headline, MarketSpec } from "../types";
import { AnyAttentionItem, AttentionSettings, Observed, mergeAttention, needsAttention, numericAttention } from "./attention";
import { DateForecastModal, NumericForecastModal, NumericResolveModal, NumericUpdateModal } from "./numeric-modal";
import { NumericForecast } from "./numeric-note";
import { NumericSummary, summarizeNumeric } from "./numeric-scoring";
import { listNumeric, rangeText, resultText } from "./numeric-store";
import { marketMedianText } from "./scale";
import { InlineHost } from "./inline";
import { NewForecastModal, ResolveForecastModal, UpdateForecastModal } from "./modals";
import { linkProblem } from "./link";
import { LinkForecastModal, NumericLinkModal } from "./link-modal";
import { numericLinkProblem } from "./link-numeric";
import { ResolverHost, checkAllResolutions } from "./resolver";
import { CHANCE_LOG, CalibrationBin, SPARSE_BIN, ScoringMode, Summary, ownPoints, summarize } from "./scoring";
import { Forecast, fmtPct, isDue, today, yourForecastText } from "./schema";
import { listForecasts } from "./store";
import { stamp } from "./history";
import { PracticeRecord, practiceStats } from "./practice";
import { PRACTICE_ROWS, Verdict, practiceTrend, rangeRows, topicRows, yesNoRows } from "./practice-history";
import { RangePracticeRecord, rangePracticeStats } from "./practice-ranges";

export interface DashboardHost extends ResolverHost, InlineHost {
  hub: MarketHub;
  scoringMode(): ScoringMode;
  showLogScore(): boolean;
  /** Forecasts first made less than this many days before resolving are left out of absolute scores; 0 off. */
  lateDays(): number;
  attentionSettings(): AttentionSettings;
  observed(): Record<string, Observed>;
  snoozed(): Record<string, string>;
  snooze(path: string, days: number): Promise<void>;
  openDashboard(): Promise<void>;
  /** Practice answers (shown in their own section, never in your stats). */
  practice(): PracticeRecord[];
  rangePractice(): RangePracticeRecord[];
}

/** Workspace event fired when plugin state (observed prices, snoozes) changes. */
export const CHANGED_EVENT = "forecast-journal:changed";

export function attentionItems(host: DashboardHost): AnyAttentionItem[] {
  const args = [host.observed(), host.snoozed(), host.attentionSettings()] as const;
  return mergeAttention(needsAttention(listForecasts(host.app), ...args), numericAttention(listNumeric(host.app), ...args));
}

const isNumber = (f: AnyAttentionItem["f"]): f is NumericForecast => "kind" in f && (f.kind === "number" || f.kind === "date");

/** The "needs attention" list, shared by the dashboard and the `forecasts-attention` block. */
export function renderAttention(el: HTMLElement, host: DashboardHost, sourcePath: string, items: AnyAttentionItem[]) {
  const ul = el.createEl("ul", { cls: "fj-attn" });
  for (const { f, reasons } of items) {
    const li = ul.createEl("li", { cls: `fj-attn-item is-${reasons[0].kind}` });
    const head = li.createDiv({ cls: "fj-attn-head" });
    head.createEl("a", { text: f.question, cls: "fj-link" }).onclick = () =>
      void host.app.workspace.openLinkText(f.path, sourcePath, false);
    const you = isNumber(f) ? rangeText(f.qs, f) : yourForecastText(f);
    head.createSpan({ cls: "fj-muted", text: ` · you ${you}${f.resolves ? ` · resolves ${f.resolves}` : ""}` });
    const r = li.createEl("ul", { cls: "fj-attn-reasons" });
    for (const reason of reasons) {
      const ri = r.createEl("li", { cls: `is-${reason.kind}` });
      ri.createSpan({ cls: "fj-attn-tag", text: LABEL[reason.kind] });
      ri.createSpan({ text: ` ${reason.text}` });
    }
    const act = li.createDiv({ cls: "fj-attn-actions" });
    const file = host.app.vault.getAbstractFileByPath(f.path);
    if (!(file instanceof TFile)) continue;
    act.createEl("button", { text: "Update", cls: "fj-small" }).onclick = () =>
      (isNumber(f) ? new NumericUpdateModal(host, file, f) : new UpdateForecastModal(host, file, f)).open();
    act.createEl("button", { text: "Resolve", cls: "fj-small" }).onclick = () =>
      (isNumber(f) ? new NumericResolveModal(host, file, f) : new ResolveForecastModal(host, file, f)).open();
    if (reasons.some((x) => x.kind !== "overdue")) {
      act.createEl("button", { text: "Snooze 7 days", cls: "fj-small" }).onclick = () => void host.snooze(f.path, 7);
    }
  }
}

const LABEL: Record<string, string> = { overdue: "Overdue", drift: "Market moved", "due-soon": "Due soon", stale: "Stale" };

/** `forecasts-attention` block: the reminder list alone, e.g. for a daily note. */
export class AttentionBlock extends MarkdownRenderChild {
  constructor(el: HTMLElement, private host: DashboardHost, private sourcePath: string) { super(el); }
  onload() {
    const rerender = debounce(() => this.render(), 400, true);
    this.registerEvent(this.host.app.metadataCache.on("changed", rerender));
    this.registerEvent(this.host.app.metadataCache.on("resolved", rerender));
    this.registerEvent(this.host.app.workspace.on(CHANGED_EVENT as "quit", rerender));
    this.render();
  }
  private render() {
    const el = this.containerEl;
    el.empty();
    el.addClass("fj-dash");
    const items = attentionItems(this.host);
    if (!items.length) { el.createDiv({ cls: "fj-muted", text: "◎ No forecasts need attention." }); return; }
    const h = el.createDiv({ cls: "fj-attn-title" });
    h.createSpan({ text: `◎ ${items.length} forecast${items.length === 1 ? "" : "s"} need${items.length === 1 ? "s" : ""} attention · ` });
    h.createEl("a", { text: "dashboard", cls: "fj-link" }).onclick = () => void this.host.openDashboard();
    renderAttention(el, this.host, this.sourcePath, items);
  }
}

const SVG = "http://www.w3.org/2000/svg";
const svgEl = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, parent?: Element) => {
  const e = activeDocument.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  parent?.appendChild(e);
  return e;
};
const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
const b3 = (x?: number) => (x === undefined ? "—" : x.toFixed(3));
/** A skill score as a percentage: 0.123 -> "12%", 0.004 -> "0.4%". */
const pctSkill = (x: number) => { const v = Math.abs(x) * 100; return `${v < 1 ? v.toFixed(1) : Math.round(v)}%`; };
const chanceWords = (x: number) => (Math.abs(x) < 0.005 ? "same as" : `${pctSkill(x)} ${x > 0 ? "better than" : "worse than"}`);

/**
 * Phones show this table as one card per row (styles.css: `.is-phone .fj-stack`), so label each cell
 * with its column's header. Call once the table's rows are in.
 */
function stackOnPhones(table: HTMLTableElement) {
  table.addClass("fj-stack");
  const heads = Array.from(table.querySelectorAll("thead th"), (th) => th.textContent ?? "");
  table.querySelectorAll("tbody tr").forEach((tr) => {
    Array.from(tr.children).forEach((td, i) => td.setAttribute("data-label", heads[i] ?? ""));
  });
}

/** The market's probability for the option at `k`, or a dash. */
const optionMarket = (ps: number[] | undefined, k: number) => (ps?.[k] !== undefined ? fmtPct(ps[k]) : "—");

/** Live market price in a table cell; only streams while the cell is on screen. */
class LiveCell extends Component {
  private sub: Subscription | null = null;
  private obs: IntersectionObserver | null = null;
  constructor(private el: HTMLElement, private spec: MarketSpec, private hub: MarketHub, private yours: number) { super(); }
  onload() {
    this.el.setText("…");
    this.sub = this.hub.subscribe(this.spec, (q) => {
      const p = headline(q);
      this.el.empty();
      if (p === undefined) { this.el.setText(q.status === "error" ? "error" : "…"); this.el.title = q.error ?? ""; return; }
      this.el.createSpan({ text: fmtPct(p) });
      const gap = Math.round((this.yours - p) * 100);
      if (gap !== 0) this.el.createSpan({ cls: "fj-muted", text: ` (you ${gap > 0 ? "+" : "−"}${Math.abs(gap)})` });
      this.el.title = `${q.status} · ${q.transport === "stream" ? "streaming" : "polled"}`;
    });
    this.obs = new IntersectionObserver((es) => es.forEach((e) => this.sub?.setVisible(e.isIntersecting)));
    this.obs.observe(this.el);
  }
  onunload() { this.obs?.disconnect(); this.sub?.unsubscribe(); }
}

export class ForecastDashboard extends MarkdownRenderChild {
  private inner: Component | null = null;
  private tooltip!: HTMLElement;

  constructor(el: HTMLElement, private host: DashboardHost, private sourcePath: string) { super(el); }

  onload() {
    const rerender = debounce(() => this.render(), 400, true);
    this.registerEvent(this.host.app.metadataCache.on("changed", rerender));
    this.registerEvent(this.host.app.vault.on("delete", rerender));
    this.registerEvent(this.host.app.vault.on("rename", rerender));
    // The metadata cache may still be filling on startup.
    this.registerEvent(this.host.app.metadataCache.on("resolved", rerender));
    this.registerEvent(this.host.app.workspace.on(CHANGED_EVENT as "quit", rerender));
    this.render();
  }

  onunload() { this.inner?.unload(); }

  private open(path: string) {
    void this.host.app.workspace.openLinkText(path, this.sourcePath, false);
  }

  private fileFor(f: { path: string }): TFile | null {
    const file = this.host.app.vault.getAbstractFileByPath(f.path);
    return file instanceof TFile ? file : null;
  }

  private render() {
    this.inner?.unload();
    this.inner = new Component();
    this.inner.load();
    const root = this.containerEl;
    root.empty();
    root.addClass("fj-dash");
    this.tooltip = root.createDiv({ cls: "fj-tooltip" });

    const all = listForecasts(this.host.app);
    const s = summarize(all, this.host.scoringMode(), 10, this.host.lateDays());
    const numbers = listNumeric(this.host.app);
    const ns = summarizeNumeric(numbers, this.host.scoringMode(), this.host.lateDays());

    this.renderHeader(root, s, all, numbers);
    this.renderAttentionSection(root);
    this.renderCalibration(root, s);
    this.renderBreakdown(root, s);
    this.renderTopics(root, s);
    this.renderHorizons(root, s);
    this.renderOpen(root, all);
    this.renderResolved(root, s);
    this.renderNumbers(root, ns, numbers);
    this.renderPractice(root);
  }

  private renderHeader(root: HTMLElement, s: Summary, all: Forecast[], numbers: NumericForecast[]) {
    const bar = root.createDiv({ cls: "fj-actions" });
    bar.createEl("button", { text: "New forecast", cls: "mod-cta" }).onclick = () => new NewForecastModal(this.host).open();
    bar.createEl("button", { text: "New number forecast" }).onclick = () => new NumericForecastModal(this.host).open();
    bar.createEl("button", { text: "New date forecast" }).onclick = () => new DateForecastModal(this.host).open();
    const check = bar.createEl("button", { text: "Check resolutions" });
    check.onclick = async () => {
      check.disabled = true; check.setText("Checking…");
      try {
        const r = await checkAllResolutions(this.host);
        new Notice(`Checked ${r.checked} open market forecasts: ${r.resolved.length} resolved${r.errors.length ? `, ${r.errors.length} errors` : ""}.`);
      } finally { check.disabled = false; check.setText("Check resolutions"); }
    };

    const tiles = root.createDiv({ cls: "fj-tiles" });
    const tile = (label: string, value: string, sub: string) => {
      const t = tiles.createDiv({ cls: "fj-tile" });
      t.createDiv({ cls: "fj-tile-label", text: label });
      t.createDiv({ cls: "fj-tile-value", text: value });
      t.createDiv({ cls: "fj-tile-sub", text: sub });
    };
    const qs = `${s.h2hN} question${s.h2hN === 1 ? "" : "s"}`;
    if (s.skillVsMarket !== undefined) {
      // Skill: how much lower (better) your Brier is than the market's, as a share of the market's.
      const tie = Math.abs(s.skillVsMarket) < 0.005, better = s.skillVsMarket > 0;
      tile("You vs the market",
        tie ? "Even" : `${better ? "▲" : "▼"} ${pctSkill(s.skillVsMarket)}`,
        `${tie ? "About the same Brier as" : better ? "Lower (better) Brier than" : "Higher (worse) Brier than"} the market over ${qs}: ${b3(s.youH2H)} vs ${b3(s.marketH2H)} · won ${s.wins}, lost ${s.losses}`);
    } else if (s.edge !== undefined) {
      tile("You vs the market", "—", `The market scored a perfect 0 over ${qs}: nothing to beat`);
    } else {
      tile("You vs the market", "—", "Resolve a forecast that has a market to see this");
    }
    const how = s.mode === "time" ? "each forecast averaged over the time it stood" : "last forecast before resolution";
    const vsChance = s.skillVsChance === undefined ? "" : ` · ${chanceWords(s.skillVsChance)} always saying 50% (0.250)`;
    const onTime = s.resolved - s.late;
    const allLate = s.resolved > 0 && onTime === 0;
    const allLateSub = `All ${s.resolved} resolved forecast${s.resolved === 1 ? " was" : "s were"} first made in the last ${days(this.host.lateDays())} before resolving, so none counts here yet`;
    tile("Your Brier score", b3(s.youAll), allLate ? allLateSub : s.resolved
      ? `Mean over ${onTime} resolved${s.late ? `, not counting ${s.late} late` : ""} (${how}) · 0 is perfect${vsChance}`
      : "No resolved forecasts yet");
    if (this.host.showLogScore()) {
      const vsM = s.logH2H !== undefined ? ` · vs the market: ${b3(s.logH2H)} vs ${b3(s.marketLogH2H)}` : "";
      tile("Your log score", b3(s.logAll), allLate ? allLateSub + vsM : s.resolved
        ? `0 is perfect, ${CHANCE_LOG.toFixed(3)} is always 50%; punishes confident misses${vsM}`
        : "No resolved forecasts yet");
    }
    const due = [...all, ...numbers].filter((f) => isDue(f)).length;
    const open = s.open + numbers.filter((f) => f.status === "open").length;
    const voided = s.voided + numbers.filter((f) => f.status === "void").length;
    tile("Open", String(open), due ? `${due} past their resolve date` : `${voided ? `${voided} voided · ` : ""}none overdue`);
    if (s.excluded) {
      const done = s.excludedResolved ? ` (${s.excludedResolved} resolved)` : "";
      root.createDiv({ cls: "fj-muted fj-note", text: `${s.excluded} forecast${s.excluded === 1 ? " is" : "s are"} excluded from stats${done} and left out of every score below. Run "Include this forecast in stats again" in one to bring it back.` });
    }
    if (s.late) {
      const avg = s.lateYou !== undefined ? ` (their Brier: ${b3(s.lateYou)})` : "";
      root.createDiv({ cls: "fj-muted fj-note", text: `${s.late} late forecast${s.late === 1 ? "" : "s"}${avg}, first made less than ${days(this.host.lateDays())} before resolving, ${s.late === 1 ? "is" : "are"} left out of your Brier, log score, calibration and topics: by then the answer is usually clear. They still count against the market, which was just as close. Change the cutoff in settings (0 counts everything).` });
    }
    if (s.h2hN > 0 && s.h2hN < 20) root.createDiv({ cls: "fj-muted fj-note", text: `Only ${s.h2hN} scored head-to-head: differences this small are mostly luck. Keep going.` });
  }

  private renderAttentionSection(root: HTMLElement) {
    const items = attentionItems(this.host);
    if (!items.length) return;
    root.createEl("h4", { text: `Needs attention (${items.length})` });
    renderAttention(root, this.host, this.sourcePath, items);
  }

  /** Murphy decomposition: why the Brier score is what it is. */
  private renderBreakdown(root: HTMLElement, s: Summary) {
    const b = s.breakdown;
    if (!b) return;
    root.createEl("h4", { text: "What's in your Brier score" });
    const table = root.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table fj-breakdown" });
    const hr = table.createEl("thead").createEl("tr");
    for (const h of ["Part", "Score", "Better is", "What it measures"]) hr.createEl("th", { text: h });
    const tb = table.createEl("tbody");
    const row = (name: string, v: number, better: string, what: string) => {
      const tr = tb.createEl("tr");
      tr.createEl("td", { text: name });
      tr.createEl("td", { text: b3(v), cls: "fj-num" });
      tr.createEl("td", { text: better });
      tr.createEl("td", { text: what, cls: "fj-muted" });
    };
    row("Calibration error", b.reliability, "lower", "How far your forecasts are from how often things happened: do your 70%s happen 70% of the time?");
    row("Discrimination", b.resolution, "higher", "How well your forecasts separate what happens from what doesn't. Saying the same number for everything scores 0.");
    const multi = s.scored.some((x) => x.f.options);
    row("Difficulty", b.uncertainty, "(not yours)", multi
      ? `What always forecasting the base rate would score: ${fmtPct(b.baseRate)} of the things you forecast happened (each multiple-choice option counts as one).`
      : `What always forecasting the base rate would score: ${fmtPct(b.baseRate)} of your questions resolved YES.`);
    stackOnPhones(table);
    const spread = Math.abs(b.withinBin) >= 0.0005 ? ` ${b.withinBin > 0 ? "+" : "−"} ${b3(Math.abs(b.withinBin))} (forecasts that differ within a 10% bin)` : "";
    const basis = (s.mode === "time" ? " Uses each forecast's time-averaged probability, so it can differ a little from the time-weighted Brier above." : "")
      + (multi ? " Each option of a multiple-choice question is scored here as its own yes/no forecast, as in the calibration chart." : "");
    root.createDiv({
      cls: "fj-muted fj-note",
      text: `Brier = calibration error − discrimination + difficulty: ${b3(b.reliability)} − ${b3(b.resolution)} + ${b3(b.uncertainty)}${spread} = ${b3(b.brier)}.${basis}`,
    });
    root.createDiv({
      cls: "fj-muted fj-note",
      text: "To improve: fix calibration by moving your numbers toward what actually happens; gain discrimination by going further from 50% when you have real evidence.",
    });
  }

  private renderCalibration(root: HTMLElement, s: Summary) {
    root.createEl("h4", { text: "Calibration" });
    if (!s.bins.length) {
      root.createDiv({ cls: "fj-muted", text: s.resolved && s.late === s.resolved
        ? "Appears once a forecast you made early enough resolves (late forecasts aren't counted here)."
        : "Appears once forecasts resolve: are your 70%s right about 70% of the time?" });
      return;
    }
    const wrap = root.createDiv({ cls: "fj-calib" });
    this.calibrationChart(wrap.createDiv({ cls: "fj-chart" }), s.bins);

    // Table view of the same data (accessible, and exact numbers).
    const table = wrap.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
    const hr = table.createEl("thead").createEl("tr");
    for (const h of ["Your forecast", "Count", "Avg forecast", "Happened", "Plausible range"]) hr.createEl("th", { text: h });
    const tb = table.createEl("tbody");
    for (const bin of s.bins) {
      const tr = tb.createEl("tr", { cls: bin.n < SPARSE_BIN ? "fj-sparse" : "" });
      tr.createEl("td", { text: `${Math.round(bin.lo * 100)}–${Math.round(bin.hi * 100)}%`, cls: "fj-num" });
      tr.createEl("td", { text: String(bin.n), cls: "fj-num" });
      tr.createEl("td", { text: fmtPct(bin.meanForecast), cls: "fj-num" });
      tr.createEl("td", { text: fmtPct(bin.hitRate), cls: "fj-num" });
      tr.createEl("td", { text: `${fmtPct(bin.ciLo)}–${fmtPct(bin.ciHi)}`, cls: "fj-num" });
    }
    root.createDiv({
      cls: "fj-muted fj-note",
      text: `Bars show the 95% plausible range for how often each bin's forecasts really come true, given how few there are. A bar that crosses the diagonal is consistent with good calibration. Faded bins have fewer than ${SPARSE_BIN} forecasts.${s.scored.some((x) => x.f.options) ? " Each option of a multiple-choice question counts as one forecast here." : ""}`,
    });
  }

  private calibrationChart(el: HTMLElement, bins: CalibrationBin[]) {
    const W = 300, H = 260, L = 44, R = 12, T = 10, B = 40;
    const pw = W - L - R, ph = H - T - B;
    const x = (v: number) => L + v * pw, y = (v: number) => T + (1 - v) * ph;
    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "fj-svg", role: "img", "aria-label": "Calibration: how often your forecasts came true at each probability" });
    el.appendChild(svg);

    for (const v of [0, 0.25, 0.5, 0.75, 1]) {
      svgEl("line", { x1: x(0), x2: x(1), y1: y(v), y2: y(v), class: "fj-grid" }, svg);
      svgEl("text", { x: L - 6, y: y(v) + 4, class: "fj-axis-label", "text-anchor": "end" }, svg).textContent = `${v * 100}%`;
      svgEl("text", { x: x(v), y: H - B + 16, class: "fj-axis-label", "text-anchor": "middle" }, svg).textContent = `${v * 100}%`;
    }
    svgEl("line", { x1: x(0), y1: y(0), x2: x(1), y2: y(1), class: "fj-diag" }, svg);
    svgEl("text", { x: x(0.62), y: y(0.62) - 6, class: "fj-axis-label fj-diag-label", transform: `rotate(-${(Math.atan(ph / pw) * 180) / Math.PI} ${x(0.62)} ${y(0.62) - 6})`, "text-anchor": "middle" }, svg)
      .textContent = "perfectly calibrated";
    svgEl("text", { x: L + pw / 2, y: H - 4, class: "fj-axis-title", "text-anchor": "middle" }, svg).textContent = "Your forecast";
    svgEl("text", { x: 12, y: T + ph / 2, class: "fj-axis-title", "text-anchor": "middle", transform: `rotate(-90 12 ${T + ph / 2})` }, svg).textContent = "How often it happened";

    const maxN = Math.max(...bins.map((b) => b.n));
    for (const b of bins) {
      const cx = x(b.meanForecast), cy = y(b.hitRate);
      const r = 4 + 5 * Math.sqrt(b.n / maxN); // ≥ 8px markers, area grows with count
      const g = svgEl("g", { class: b.n < SPARSE_BIN ? "fj-bin is-sparse" : "fj-bin" }, svg);
      // 95% Wilson interval for the hit rate, drawn behind the dot.
      svgEl("line", { x1: cx, x2: cx, y1: y(b.ciLo), y2: y(b.ciHi), class: "fj-ci" }, g);
      for (const v of [b.ciLo, b.ciHi]) svgEl("line", { x1: cx - 4, x2: cx + 4, y1: y(v), y2: y(v), class: "fj-ci" }, g);
      svgEl("circle", { cx, cy, r, class: "fj-dot" }, g);
      const hit = svgEl("circle", { cx, cy, r: Math.max(r + 6, 12), class: "fj-hit" }, svg);
      const text = `${Math.round(b.lo * 100)}–${Math.round(b.hi * 100)}% bin · ${b.n} forecast${b.n === 1 ? "" : "s"}\nYou said ${fmtPct(b.meanForecast)} on average · happened ${fmtPct(b.hitRate)}\n95% plausible range: ${fmtPct(b.ciLo)}–${fmtPct(b.ciHi)}${b.n < SPARSE_BIN ? " (too few to judge)" : ""}`;
      // Hover with a mouse; a tap on a touch screen (pointerdown) shows it until you tap elsewhere.
      hit.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") this.showTip(text, hit); });
      hit.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") this.tooltip.removeClass("is-visible"); });
      hit.addEventListener("pointerdown", (e) => { e.stopPropagation(); this.showTip(text, hit); });
    }
    svg.addEventListener("pointerdown", () => this.tooltip.removeClass("is-visible"));
  }

  private showTip(text: string, target: Element) {
    const box = target.getBoundingClientRect(), host = this.containerEl.getBoundingClientRect();
    this.tooltip.setText(text);
    this.tooltip.setCssStyles({ left: `${box.left - host.left + box.width / 2}px`, top: `${box.top - host.top}px` });
    this.tooltip.addClass("is-visible");
  }

  private renderTopics(root: HTMLElement, s: Summary) {
    if (s.topics.length < 2 && !(s.topics.length === 1 && s.topics[0].topic !== "(no topic)")) return;
    root.createEl("h4", { text: "By topic" });
    const table = root.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
    const hr = table.createEl("thead").createEl("tr");
    for (const h of ["Topic", "Resolved", "Your Brier", "vs market (you / market)"]) hr.createEl("th", { text: h });
    const tb = table.createEl("tbody");
    for (const t of s.topics) {
      const tr = tb.createEl("tr");
      tr.createEl("td", { text: t.topic });
      tr.createEl("td", { text: String(t.n), cls: "fj-num" });
      tr.createEl("td", { text: b3(t.you), cls: "fj-num" });
      tr.createEl("td", { cls: "fj-num", text: t.vsMarketN ? `${b3(t.youVsMarket)} / ${b3(t.market)} (n=${t.vsMarketN})` : "—" });
    }
  }

  private renderHorizons(root: HTMLElement, s: Summary) {
    if (s.horizons.length < 2) return; // one bucket says nothing the tiles don't
    root.createEl("h4", { text: "By time to resolution" });
    const table = root.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
    const hr = table.createEl("thead").createEl("tr");
    for (const h of ["Time before resolution", "Forecasts", "Your Brier", "vs market (you / market)"]) hr.createEl("th", { text: h });
    const tb = table.createEl("tbody");
    for (const r of s.horizons) {
      const tr = tb.createEl("tr");
      tr.createEl("td", { text: r.label });
      tr.createEl("td", { text: String(r.n), cls: "fj-num" });
      tr.createEl("td", { text: b3(r.you), cls: "fj-num" });
      tr.createEl("td", { cls: "fj-num", text: r.vsMarketN ? `${b3(r.youVsMarket)} / ${b3(r.market)} (n=${r.vsMarketN})` : "—" });
    }
    root.createDiv({
      cls: "fj-muted fj-note",
      text: s.mode === "time"
        ? "Each forecast counts in every row its life overlapped, scored on what you said at that distance from resolution. Far-out questions are usually harder: compare yourself with the market in the same row, not across rows."
        : "Your last forecast on each question, by how long before resolution you made it. Compare yourself with the market in the same row, not across rows.",
    });
  }

  private renderOpen(root: HTMLElement, all: Forecast[]) {
    const open = all.filter((f) => f.status === "open").sort((a, b) => (a.resolves ?? "9999").localeCompare(b.resolves ?? "9999"));
    root.createEl("h4", { text: `Open forecasts (${open.length})` });
    if (!open.length) { root.createDiv({ cls: "fj-muted", text: "None yet. Use New forecast above, or type `fc 30% Will it happen?` as inline code in any note and run \"Save inline forecasts in this note\"." }); return; }
    const table = root.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
    const hr = table.createEl("thead").createEl("tr");
    for (const h of ["Question", "You", "Market then", "Market now", "Resolves", ""]) hr.createEl("th", { text: h });
    const tb = table.createEl("tbody");
    const t = today();
    for (const f of open) {
      const tr = tb.createEl("tr");
      const q = tr.createEl("td");
      q.createEl("a", { text: f.question, cls: "fj-link" }).onclick = () => this.open(f.path);
      if (f.topic) q.createSpan({ cls: "fj-chip", text: f.topic });
      if (f.excluded) q.createSpan({ cls: "fj-chip fj-chip-muted", text: "not scored" });
      const you = tr.createEl("td", { text: yourForecastText(f), cls: "fj-num" });
      if (f.options && f.probs) you.title = f.options.map((o, i) => `${o}: ${fmtPct(f.probs![i], 1)}`).join("\n");
      if (f.options && f.probs) {
        // A linked multiple-choice forecast: the market on your most likely option, then and at the last check.
        const k = f.probs.indexOf(Math.max(...f.probs));
        const obs = this.host.observed()[f.path];
        const then = tr.createEl("td", { text: f.optionMarkets ? optionMarket(f.marketProbs, k) : "—", cls: "fj-num" });
        const now = tr.createEl("td", { text: f.optionMarkets ? optionMarket(obs?.ps?.length === f.options.length ? obs.ps : undefined, k) : "—", cls: "fj-num" });
        if (f.optionMarkets) {
          then.title = `The market on ${f.options[k]} when you last forecast`;
          now.title = obs?.ps ? `The market on ${f.options[k]} at the last background check (${new Date(obs.at).toLocaleString()})` : "Not checked yet: runs in the background, or use Check resolutions";
        }
      } else {
        tr.createEl("td", { text: fmtPct(f.marketP), cls: "fj-num" });
        const now = tr.createEl("td", { cls: "fj-num" });
        if (f.market) this.inner!.addChild(new LiveCell(now, f.market, this.host.hub, f.forecast));
        else now.setText("—");
      }
      tr.createEl("td", { text: f.resolves ?? "—", cls: f.resolves && f.resolves <= t ? "fj-num fj-overdue" : "fj-num" });
      const act = tr.createEl("td");
      act.createEl("button", { text: "Update", cls: "fj-small" }).onclick = () => {
        const file = this.fileFor(f);
        if (file) new UpdateForecastModal(this.host, file, f).open();
      };
      if (!f.market) {
        const link = act.createEl("button", { text: "Link", cls: "fj-small" });
        link.title = "Link this forecast to a market, to be compared with it from now on";
        link.onclick = () => {
          const file = this.fileFor(f);
          if (!file) return;
          const problem = linkProblem(f, this.host.app.metadataCache.getFileCache(file)?.frontmatter ?? {});
          if (problem) new Notice(problem);
          else new LinkForecastModal(this.host, file, f).open();
        };
      }
    }
    stackOnPhones(table);
  }

  private renderResolved(root: HTMLElement, s: Summary) {
    if (!s.scored.length) return;
    root.createEl("h4", { text: `Resolved (${s.scored.length})` });
    const table = root.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
    const hr = table.createEl("thead").createEl("tr");
    const tw = s.mode === "time";
    for (const h of ["Question", "Result", tw ? "You (avg)" : "You", tw ? "Market (avg)" : "Market", "Forecasts", "Your Brier", "Market Brier", "Better"]) hr.createEl("th", { text: h });
    const tb = table.createEl("tbody");
    const rows = [...s.scored].sort((a, b) => (b.f.resolvedOn ?? "").localeCompare(a.f.resolvedOn ?? ""));
    for (const r of rows) {
      const tr = tb.createEl("tr");
      const q = tr.createEl("td");
      q.createEl("a", { text: r.f.question, cls: "fj-link" }).onclick = () => this.open(r.f.path);
      if (r.late) {
        q.createSpan({ cls: "fj-chip fj-chip-muted", text: "late" })
          .setAttr("title", `First made less than ${days(this.host.lateDays())} before it resolved: not in your Brier or calibration, still counted against the market`);
      }
      // Linked to its market after it was made: both of you over the time since the link, side by side.
      const since = tw ? r.time.marketFrom : undefined;
      const sinceText = since !== undefined ? `since the link on ${stamp(since).slice(0, 10)}` : "";
      if (since !== undefined) {
        q.createSpan({ cls: "fj-chip fj-chip-muted", text: `market since ${stamp(since).slice(0, 10)}` })
          .setAttr("title", "Linked to its market after it was made: compared with the market only from then on");
      }
      if (r.linkedLate) {
        q.createSpan({ cls: "fj-chip fj-chip-muted", text: "linked late" })
          .setAttr("title", `Linked to its market less than ${days(this.host.lateDays())} before it resolved, when the answer was nearly known`);
      }
      tr.createEl("td", { text: r.outcome });
      const you = tr.createEl("td", { text: fmtPct(since !== undefined ? r.time.meanPVsMarket : r.p), cls: "fj-num" });
      if (r.f.options) you.title = "Multiple choice: your probability for the option that happened";
      if (since !== undefined) you.title = `${you.title ? `${you.title}, ` : ""}${sinceText} (over the whole forecast: ${fmtPct(r.p)})`;
      const mAvg = tw ? r.time.meanMarketP : r.f.options ? (r.f.winner !== undefined ? r.f.marketProbs?.[r.f.winner] : undefined) : r.f.marketP;
      tr.createEl("td", { text: fmtPct(mAvg), cls: "fj-num" });
      const n = ownPoints(r.f).length;
      const hist = tr.createEl("td", { text: String(n), cls: "fj-num" });
      hist.title = r.f.history.map((h) => `${new Date(h.t).toLocaleString()}: you ${h.ps ? h.ps.map((p) => fmtPct(p)).join(" / ") : fmtPct(h.p)}${h.ms ? `, market ${h.ms.map((p) => fmtPct(p)).join(" / ")}` : h.m !== undefined ? `, market ${fmtPct(h.m)}` : ""}`).join("\n");
      const yb = tr.createEl("td", { text: b3(since !== undefined ? r.youVsMarket : r.you), cls: "fj-num" });
      if (since !== undefined) yb.title = `${sinceText[0].toUpperCase()}${sinceText.slice(1)}; over the whole forecast: ${b3(r.you)}`;
      tr.createEl("td", { text: b3(r.market), cls: "fj-num" });
      const mine = r.youVsMarket ?? r.you;
      const verdict = r.market === undefined ? "" : mine < r.market ? "✓ you" : mine > r.market ? "market" : "tie";
      tr.createEl("td", { text: verdict, cls: "fj-muted" });
    }
    stackOnPhones(table);
  }

  /** Number forecasts, scored apart from the Brier scores above: how often your ranges held the answer, and against the market. */
  private renderNumbers(root: HTMLElement, ns: NumericSummary, numbers: NumericForecast[]) {
    if (!numbers.length) return;
    const anyDates = numbers.some((f) => f.kind === "date");
    const what = anyDates ? (numbers.some((f) => f.kind === "number") ? "number or date" : "date") : "number";
    root.createEl("h4", { text: anyDates ? (what === "date" ? "Date forecasts" : "Number and date forecasts") : "Number forecasts" });
    const tiles = root.createDiv({ cls: "fj-tiles" });
    const tile = (label: string, value: string, sub: string) => {
      const t = tiles.createDiv({ cls: "fj-tile" });
      t.createDiv({ cls: "fj-tile-label", text: label });
      t.createDiv({ cls: "fj-tile-value", text: value });
      t.createDiv({ cls: "fj-tile-sub", text: sub });
    };
    const n1 = (x: number) => String(Math.round(x * 10) / 10);
    for (const [width, c] of [[80, ns.cover80], [50, ns.cover50]] as const) {
      const unknown = ns.undetermined ? ` · ${ns.undetermined} not counted (only known as "not by …", which doesn't say which side of your range it fell)` : "";
      tile(`Your ${width}% ranges`, c.rate === undefined ? "—" : fmtPct(c.rate),
        c.rate === undefined ? `Appears once a ${what} forecast resolves${unknown}`
          : `Held the answer ${n1(c.hits)} of ${c.n} times; should be about ${width}% · plausible range ${fmtPct(c.lo)}–${fmtPct(c.hi)}${unknown}`);
    }
    if (ns.edge !== undefined && ns.market! > 0) {
      const skill = ns.edge / ns.market!;
      const tie = Math.abs(skill) < 0.005;
      tile("You vs the market", tie ? "Even" : `${skill > 0 ? "▲" : "▼"} ${pctSkill(skill)}`,
        `Ranked probability score over ${ns.h2hN} question${ns.h2hN === 1 ? "" : "s"}, lower is better: ${b3(ns.you)} vs ${b3(ns.market)} · won ${ns.wins}, lost ${ns.losses}`);
    } else {
      tile("You vs the market", "—", `Resolve a ${what} forecast that has a market to see this`);
    }
    const notes: string[] = [];
    if (ns.excluded) notes.push(`${ns.excluded} excluded from stats.`);
    if (ns.linkedLate) notes.push(`${ns.linkedLate} linked late (to their market less than ${days(this.host.lateDays())} before resolving): still counted against it.`);
    if (ns.late) notes.push(`${ns.late} late (first made less than ${days(this.host.lateDays())} before resolving): left out of your ranges, still counted against the market.`);
    if (ns.cover80.n > 0 && ns.cover80.n < 10) notes.push(`Only ${ns.cover80.n} resolved: too few to say much about your ranges yet.`);
    if (notes.length) root.createDiv({ cls: "fj-muted fj-note", text: notes.join(" ") });
    if (ns.pits.length) this.pitChart(root.createDiv({ cls: "fj-chart fj-pit" }), ns.pitBins);

    const open = numbers.filter((f) => f.status === "open").sort((a, b) => (a.resolves ?? "9999").localeCompare(b.resolves ?? "9999"));
    if (open.length) {
      root.createEl("h5", { text: `Open (${open.length})` });
      const table = root.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
      const hr = table.createEl("thead").createEl("tr");
      for (const h of ["Question", "You", "Market median", "Resolves", ""]) hr.createEl("th", { text: h });
      const tb = table.createEl("tbody");
      const t = today();
      for (const f of open) {
        const tr = tb.createEl("tr");
        const q = tr.createEl("td");
        q.createEl("a", { text: f.question, cls: "fj-link" }).onclick = () => this.open(f.path);
        if (f.topic) q.createSpan({ cls: "fj-chip", text: f.topic });
        if (f.kind === "date") q.createSpan({ cls: "fj-chip", text: "date" });
        if (f.excluded) q.createSpan({ cls: "fj-chip fj-chip-muted", text: "not scored" });
        tr.createEl("td", { text: rangeText(f.qs, f) });
        tr.createEl("td", { text: marketMedianText(f, f.history[f.history.length - 1].mkt) ?? "—", cls: "fj-num" });
        tr.createEl("td", { text: f.resolves ?? "—", cls: f.resolves && f.resolves <= t ? "fj-num fj-overdue" : "fj-num" });
        const act = tr.createEl("td");
        act.createEl("button", { text: "Update", cls: "fj-small" }).onclick = () => {
          const file = this.fileFor(f);
          if (file) new NumericUpdateModal(this.host, file, f).open();
        };
        act.createEl("button", { text: "Resolve", cls: "fj-small" }).onclick = () => {
          const file = this.fileFor(f);
          if (file) new NumericResolveModal(this.host, file, f).open();
        };
        if (!f.market) {
          const link = act.createEl("button", { text: "Link", cls: "fj-small" });
          link.title = "Link this forecast to a market, to be compared with it from now on";
          link.onclick = () => {
            const file = this.fileFor(f);
            if (!file) return;
            const problem = numericLinkProblem(f, this.host.app.metadataCache.getFileCache(file)?.frontmatter ?? {});
            if (problem) new Notice(problem);
            else new NumericLinkModal(this.host, file, f).open();
          };
        }
      }
      stackOnPhones(table);
    }

    if (ns.scored.length) {
      root.createEl("h5", { text: `Resolved (${ns.scored.length})` });
      const table = root.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
      const hr = table.createEl("thead").createEl("tr");
      const tw = this.host.scoringMode() === "time";
      for (const h of ["Question", "Answer", "Your last range", tw ? "In 80% (of the time)" : "In 80%", "Your score", "Market score", ""]) hr.createEl("th", { text: h });
      const tb = table.createEl("tbody");
      for (const r of [...ns.scored].sort((a, b) => (b.f.resolvedOn ?? "").localeCompare(a.f.resolvedOn ?? ""))) {
        const f = r.f;
        const tr = tb.createEl("tr");
        const q = tr.createEl("td");
        q.createEl("a", { text: f.question, cls: "fj-link" }).onclick = () => this.open(f.path);
        if (f.kind === "date") q.createSpan({ cls: "fj-chip", text: "date" });
        if (r.late) q.createSpan({ cls: "fj-chip fj-chip-muted", text: "late" });
        if (r.marketFrom !== undefined && r.market !== undefined) {
          q.createSpan({ cls: "fj-chip fj-chip-muted", text: `market since ${stamp(r.marketFrom).slice(0, 10)}` })
            .setAttr("title", "Linked to its market after it was made: compared with the market only from then on");
        }
        if (r.linkedLate) {
          q.createSpan({ cls: "fj-chip fj-chip-muted", text: "linked late" })
            .setAttr("title", `Linked to its market less than ${days(this.host.lateDays())} before it resolved, when the answer was nearly known`);
        }
        tr.createEl("td", { text: resultText(r.result, f), cls: "fj-num" });
        tr.createEl("td", { text: rangeText(f.qs, f) });
        tr.createEl("td", { text: r.in80 === undefined ? "—" : tw && r.points > 1 ? fmtPct(r.in80) : r.in80 >= 0.5 ? "yes" : "no", cls: "fj-num" });
        tr.createEl("td", { text: b3(r.you), cls: "fj-num" });
        tr.createEl("td", { text: b3(r.market), cls: "fj-num" });
        const verdict = r.market === undefined ? "" : r.you! < r.market ? "✓ you" : r.you! > r.market ? "market" : "tie";
        tr.createEl("td", { text: verdict, cls: "fj-muted" });
      }
      stackOnPhones(table);
      root.createDiv({ cls: "fj-muted fj-note", text: `Scores against the market are ranked probability scores at the market's own range edges${anyDates ? " (or deadlines)" : ""}, carried on past its ends when your range or the answer is beyond them: 0 is perfect, lower is better.` });
    }
  }

  /** Where answers fell within your forecasts, in fifths: about even bars means your ranges are the right width. */
  private pitChart(el: HTMLElement, bins: number[]) {
    const W = 300, H = 170, L = 30, R = 10, T = 10, B = 40;
    const pw = W - L - R, ph = H - T - B;
    const n = bins.reduce((a, b) => a + b, 0);
    const top = Math.max(1, ...bins, Math.ceil(n / bins.length));
    const y = (v: number) => T + (1 - v / top) * ph;
    const names = ["lowest fifth", "second fifth", "middle fifth", "fourth fifth", "highest fifth"];
    const svg = svgEl("svg", {
      viewBox: `0 0 ${W} ${H}`, class: "fj-svg", role: "img",
      "aria-label": `Where ${n} answer${n === 1 ? "" : "s"} fell within your forecasts: ${bins.map((b, i) => `${b} in the ${names[i]}`).join(", ")}. About even bars means your ranges are the right width.`,
    });
    el.appendChild(svg);
    for (const v of [0, top]) {
      svgEl("line", { x1: L, x2: L + pw, y1: y(v), y2: y(v), class: "fj-grid" }, svg);
      svgEl("text", { x: L - 6, y: y(v) + 4, class: "fj-axis-label", "text-anchor": "end" }, svg).textContent = String(v);
    }
    const slot = pw / bins.length, bw = slot - 4;
    bins.forEach((b, i) => {
      const x0 = L + i * slot + 2;
      if (b > 0) svgEl("rect", { x: x0, y: y(b), width: bw, height: y(0) - y(b), rx: 2, class: "fj-pit-bar" }, svg);
      svgEl("text", { x: x0 + bw / 2, y: H - B + 14, class: "fj-axis-label", "text-anchor": "middle" }, svg).textContent = `${i * 20}–${i * 20 + 20}`;
      const hit = svgEl("rect", { x: x0, y: T, width: bw, height: ph, class: "fj-hit" }, svg);
      const text = `${b} answer${b === 1 ? "" : "s"} in the ${names[i]} of your forecast (${i * 20}th–${i * 20 + 20}th percentile)`;
      hit.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") this.showTip(text, hit); });
      hit.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") this.tooltip.removeClass("is-visible"); });
      hit.addEventListener("pointerdown", (e) => { e.stopPropagation(); this.showTip(text, hit); });
    });
    // What well-sized ranges would give: the same in every fifth.
    svgEl("line", { x1: L, x2: L + pw, y1: y(n / bins.length), y2: y(n / bins.length), class: "fj-pit-expect" }, svg);
    svgEl("text", { x: L + pw / 2, y: H - 4, class: "fj-axis-title", "text-anchor": "middle" }, svg).textContent = "Where the answer fell in your forecast (percentile)";
    el.createDiv({ cls: "fj-muted fj-note", text: "The dashed line is what well-sized ranges would give: the same count in every fifth. Tall outer bars mean your ranges are too narrow; a tall middle, too wide." });
  }

  /** Practice answers, kept apart from everything above: how you did, and the latest of each kind. */
  private renderPractice(root: HTMLElement) {
    const yesNo = yesNoRows(this.host.practice()), ranges = rangeRows(this.host.rangePractice());
    if (!yesNo.length && !ranges.length) return;
    root.createEl("h4", { text: "Practice" });
    root.createDiv({ cls: "fj-muted fj-note", text: "Questions that had already resolved, answered as of a week before (Practice commands). Kept apart from your stats above." });
    const tiles = root.createDiv({ cls: "fj-tiles" });
    const tile = (label: string, value: string, sub: string) => {
      const t = tiles.createDiv({ cls: "fj-tile" });
      t.createDiv({ cls: "fj-tile-label", text: label });
      t.createDiv({ cls: "fj-tile-value", text: value });
      t.createDiv({ cls: "fj-tile-sub", text: sub });
    };
    const record = (w: number, l: number) => `won ${w}, lost ${l}`;
    if (yesNo.length) {
      const st = practiceStats(this.host.practice());
      const wins = yesNo.filter((r) => r.verdict === "you").length, losses = yesNo.filter((r) => r.verdict === "market").length;
      tile("Yes/no practice", b3(st.you),
        `Brier over ${st.n}, lower is better${st.vsMarketN ? ` · the market a week out ${b3(st.market)} on ${st.vsMarketN} (you ${b3(st.youVsMarket)}), ${record(wins, losses)}` : ""}`);
    }
    if (ranges.length) {
      const st = rangePracticeStats(this.host.rangePractice());
      const c = st.cover80;
      tile("Practice 80% ranges", c.rate === undefined ? "—" : fmtPct(c.rate),
        c.rate === undefined ? `${st.n} answered; none decided yet` : `Held the answer ${c.hits} of ${c.n} times; should be about 80%`);
      tile("Number and date practice vs the market", st.h2hN ? record(st.wins, st.losses) : "—",
        st.h2hN ? `Ranked probability score over ${st.h2hN}, lower is better: you ${b3(st.you)}, market ${b3(st.market)}` : "No market readings to compare with yet");
    }
    const verdictCell = (tr: HTMLElement, v: Verdict | undefined) => tr.createEl("td", { text: v === "you" ? "✓ you" : v ?? "", cls: "fj-muted" });
    const question = (td: HTMLElement, text: string, url: string | undefined) => {
      if (url) td.createEl("a", { text, href: url, cls: "external-link" });
      else td.setText(text);
    };
    const more = (shown: number, all: number) => {
      if (all > shown) root.createDiv({ cls: "fj-muted fj-note", text: `The latest ${shown} of ${all}. Export forecasts to CSV has them all.` });
    };
    const day = (at: number) => (Number.isFinite(at) ? stamp(at).slice(0, 10) : "");

    const trend = practiceTrend(yesNo, ranges);
    if (trend.length) {
      root.createEl("h5", { text: "Trend" });
      const table = root.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
      const hr = table.createEl("thead").createEl("tr");
      for (const h of ["Answers", "Yes/no Brier", "You vs the market", "80% ranges held"]) hr.createEl("th", { text: h });
      const tb = table.createEl("tbody");
      for (const t of trend) {
        const tr = tb.createEl("tr");
        tr.createEl("td", { text: t.label });
        tr.createEl("td", { text: t.brier === undefined ? "—" : `${b3(t.brier)} (${t.yesNo})`, cls: "fj-num" });
        tr.createEl("td", { text: t.vsMarketN ? `${b3(t.youVsMarket)} vs ${b3(t.market)} (${t.vsMarketN})` : "—", cls: "fj-num" });
        tr.createEl("td", { text: t.decided ? `${t.held} of ${t.decided} (${fmtPct(t.held / t.decided)})` : "—", cls: "fj-num" });
      }
      stackOnPhones(table);
      root.createDiv({ cls: "fj-muted fj-note", text: "Your latest answers of each kind against all of them. Lower Brier is better; 80% ranges should hold the answer about 80% of the time." });
    }

    const topics = topicRows(yesNo, ranges);
    if (topics.length) {
      root.createEl("h5", { text: "By topic" });
      const table = root.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
      const hr = table.createEl("thead").createEl("tr");
      for (const h of ["Topic", "Answers", "Yes/no Brier", "80% ranges held", "Vs the market"]) hr.createEl("th", { text: h });
      const tb = table.createEl("tbody");
      for (const t of topics) {
        const tr = tb.createEl("tr");
        tr.createEl("td", { text: t.label });
        tr.createEl("td", { text: String(t.yesNo + t.ranges), cls: "fj-num" });
        tr.createEl("td", { text: t.brier === undefined ? "—" : `${b3(t.brier)} (${t.yesNo})`, cls: "fj-num" });
        tr.createEl("td", { text: t.decided ? `${t.held} of ${t.decided}` : "—", cls: "fj-num" });
        tr.createEl("td", { text: t.wins + t.losses ? record(t.wins, t.losses) : "—", cls: "fj-num" });
      }
      stackOnPhones(table);
      root.createDiv({ cls: "fj-muted fj-note", text: "An answer on two topics counts in both. Other: answers from before topics were kept, or on none of them." });
    }

    if (yesNo.length) {
      root.createEl("h5", { text: `Yes/no practice (${yesNo.length})` });
      const table = root.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
      const hr = table.createEl("thead").createEl("tr");
      for (const h of ["Question", "Answered", "You", "Market", "Result", "Your Brier", "Market Brier", "Better"]) hr.createEl("th", { text: h });
      const tb = table.createEl("tbody");
      for (const r of yesNo.slice(0, PRACTICE_ROWS)) {
        const tr = tb.createEl("tr");
        question(tr.createEl("td"), r.record.question, r.record.url);
        tr.createEl("td", { text: day(r.record.at), cls: "fj-num" });
        tr.createEl("td", { text: fmtPct(r.record.p), cls: "fj-num" });
        tr.createEl("td", { text: r.record.marketP == null ? "—" : fmtPct(r.record.marketP), cls: "fj-num" });
        tr.createEl("td", { text: r.record.yes ? "YES" : "NO" });
        tr.createEl("td", { text: b3(r.you), cls: "fj-num" });
        tr.createEl("td", { text: b3(r.market), cls: "fj-num" });
        verdictCell(tr, r.verdict);
      }
      stackOnPhones(table);
      more(Math.min(PRACTICE_ROWS, yesNo.length), yesNo.length);
    }

    if (ranges.length) {
      root.createEl("h5", { text: `Number and date practice (${ranges.length})` });
      const table = root.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
      const hr = table.createEl("thead").createEl("tr");
      for (const h of ["Question", "Answered", "You", "Answer", "Market then", "80% range", "Better"]) hr.createEl("th", { text: h });
      const tb = table.createEl("tbody");
      for (const r of ranges.slice(0, PRACTICE_ROWS)) {
        const tr = tb.createEl("tr");
        question(tr.createEl("td"), r.record.title, r.url);
        tr.createEl("td", { text: day(r.record.at), cls: "fj-num" });
        tr.createEl("td", { text: r.yours });
        tr.createEl("td", { text: r.answer });
        tr.createEl("td", { text: r.market ?? "—" });
        tr.createEl("td", { text: r.in80 === undefined ? "can't tell" : r.in80 ? "held it" : "missed" });
        const v = verdictCell(tr, r.verdict);
        if (r.you !== undefined) v.title = `Ranked probability score, lower is better: you ${b3(r.you)}, market ${b3(r.marketScore)}`;
      }
      stackOnPhones(table);
      more(Math.min(PRACTICE_ROWS, ranges.length), ranges.length);
    }
  }
}
