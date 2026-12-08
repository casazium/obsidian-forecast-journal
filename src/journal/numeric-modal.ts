import { ButtonComponent, Modal, Notice, Setting, TFile, TextComponent } from "obsidian";
import { PROVIDER_NAME } from "../types";
import { lookupDateRange, lookupRange, parseMarketInput } from "./markets";
import { JournalHost, resolvesField } from "./modals";
import { LEVELS_3, LEVELS_5, NumericResult, fmtValue } from "./numeric";
import {
  BucketRow, NumericSettings, bucketRows, levelName, marketPoints, numericSavedMessage, parseAnswer, parseDatePoints, parsePoints, parseSettings,
} from "./numeric-form";
import { MarketCdf, RangeSource, describeRange, marketCdf, rangeResolution } from "./numeric-markets";
import { NumericForecast, distOf } from "./numeric-note";
import { createNumeric, rangeText, resolveNumeric, resultText, updateNumeric } from "./numeric-store";
import { Scale, marketMedianText } from "./scale";
import { dayOf, fmtDate, isoOf, localDay, parseDateAnswer } from "./dates";
import { confirmedAround, dateMarketEnded, dateResolution } from "./date-markets";
import { fmtPct } from "./schema";
import { setResolves } from "./store";

/**
 * The windows for number and date forecasts: new, update and resolve. The logic they use is in
 * numeric-form.ts (and dates.ts, date-markets.ts).
 */

const DATE_SCALE: Scale = { kind: "date", unit: "", step: 1 };

const LOOKUP_FRESH_MS = 60_000;

/** A range event read now, as its CDF at the given step; throws with a message if it can't be read as one number. */
export async function readRange(host: JournalHost, input: string, step?: number): Promise<{ src: RangeSource; cdf: MarketCdf }> {
  const parsed = parseMarketInput(input);
  if (typeof parsed === "string") throw new Error(parsed);
  const src = await lookupRange(parsed, host.kalshiBase());
  const c = marketCdf(src, step ?? src.step);
  if (typeof c === "string") throw new Error(c);
  return { src, cdf: c };
}

/** A date ladder read now, as its CDF; throws with a message if it isn't one. */
export async function readDates(host: JournalHost, input: string): Promise<{ src: RangeSource; cdf: MarketCdf }> {
  const parsed = parseMarketInput(input);
  if (typeof parsed === "string") throw new Error(parsed);
  const src = await lookupDateRange(parsed, host.kalshiBase());
  const c = marketCdf(src, 1);
  if (typeof c === "string") throw new Error(c);
  return { src, cdf: c };
}

/** "Polymarket event: GPT-6 released by…? · 4 deadlines trading · last Dec 31, 2027" (and what was left out as stale). */
export function describeDates(src: RangeSource): string {
  const n = src.markets.filter((m) => m.state === "open" && m.p !== undefined).length;
  const end = src.endDate ? dayOf(src.endDate) : undefined;
  const last = end !== undefined ? ` · last deadline ${fmtDate(end)}` : "";
  const dropped = src.dropped?.length ? ` · ${src.dropped.length} past deadline${src.dropped.length === 1 ? "" : "s"} never settled, left out` : "";
  return `${PROVIDER_NAME[src.spec.provider]} event: ${src.title} · ${n} deadline${n === 1 ? "" : "s"} trading${last}${dropped}`;
}

/** The "you vs the market" table under the points. */
export function renderBuckets(el: HTMLElement, rows: BucketRow[] | string | undefined, blind: boolean) {
  el.empty();
  if (rows === undefined) return;
  if (typeof rows === "string") { el.createDiv({ cls: "fj-muted", text: rows }); return; }
  const showMarket = !blind && rows.some((r) => r.market !== undefined);
  const table = el.createEl("table", { cls: "fj-table fj-buckets" });
  const hr = table.createEl("thead").createEl("tr");
  for (const h of ["Answer", "You", ...(showMarket ? ["Market"] : [])]) hr.createEl("th", { text: h });
  const tb = table.createEl("tbody");
  for (const r of rows) {
    const tr = tb.createEl("tr");
    tr.createEl("td", { text: r.label });
    tr.createEl("td", { text: fmtPct(r.you), cls: "fj-num" });
    if (showMarket) tr.createEl("td", { text: fmtPct(r.market), cls: "fj-num" });
  }
}

/** Text inputs for your 3 or 5 points, in a row. */
class PointsEditor {
  values: string[];
  /** `dates`: date pickers (values YYYY-MM-DD), not earlier than `min`. */
  constructor(private el: HTMLElement, initial: string[], private onChange: () => void, private dates?: { min?: string }) { this.values = initial; this.render(); }

  get levels() { return this.values.length === 5 ? LEVELS_5 : LEVELS_3; }

  set(values: string[]) { this.values = values; this.render(); this.onChange(); }

  /** Switch between 3 and 5 points, keeping the 10/50/90 ones. */
  setFive(five: boolean) {
    if (five === (this.values.length === 5)) return;
    const v = this.values;
    this.set(five ? [v[0], "", v[1], "", v[2]] : [v[0], v[2], v[4]]);
  }

  render() {
    this.el.empty();
    this.el.addClass("fj-points");
    this.values.forEach((val, i) => {
      const cell = this.el.createDiv({ cls: "fj-point" });
      const name = levelName(this.levels[i]);
      cell.createDiv({ cls: "fj-muted fj-point-label", text: name });
      const input = this.dates
        ? cell.createEl("input", { type: "date", attr: { "aria-label": `Your ${name} date`, ...(this.dates.min ? { min: this.dates.min } : {}) } })
        : cell.createEl("input", { type: "text", attr: { "aria-label": `Your ${name} point`, inputmode: "decimal" } });
      input.value = val;
      input.addEventListener(this.dates ? "change" : "input", () => { this.values[i] = input.value; this.onChange(); });
      if (this.dates) input.addEventListener("input", () => { this.values[i] = input.value; this.onChange(); });
    });
  }
}

const DATES_DESC = "Your 10% date: a 1 in 10 chance it happens before then. Median: as likely before as after. 90%: a 1 in 10 chance it happens later still. So 8 times in 10 it should happen between your 10% and 90% dates.";

const POINTS_DESC = "Your 10% point: a 1 in 10 chance the answer is below it. Median: as likely above as below. 90%: a 1 in 10 chance it's above. So 8 times in 10 the answer should land between your 10% and 90% points.";

export class NumericForecastModal extends Modal {
  private marketInput: string;
  private question: string;
  private unit = "";
  private step = "";
  private min = "";
  private max = "";
  private resolves = "";
  private topic = "";
  private reasoning = "";
  private src: RangeSource | null = null;
  private srcAt = 0;
  /** What the last lookup filled in, so a new lookup can replace it but never what the user typed. */
  private auto = { question: "", unit: "", step: "", min: "", resolves: "" };

  private infoEl!: HTMLElement;
  private bucketsEl!: HTMLElement;
  private errorEl!: HTMLElement;
  private startBtn!: ButtonComponent;
  private createBtn!: ButtonComponent;
  private points!: PointsEditor;
  private texts: Record<"question" | "unit" | "step" | "min" | "max", TextComponent> = {} as Record<"question" | "unit" | "step" | "min" | "max", TextComponent>;
  private resolvesInput!: HTMLInputElement;

  constructor(private host: JournalHost, prefill: { question?: string; market?: string } = {}) {
    super(host.app);
    this.question = prefill.question ?? "";
    this.marketInput = prefill.market ?? "";
  }

  private blind() { return this.host.blindMode?.() ?? false; }

  onOpen() {
    const { contentEl } = this;
    this.setTitle("New number forecast");
    contentEl.addClass("fj-modal");
    contentEl.createEl("p", { cls: "fj-muted", text: "A forecast of a number (an inflation rate, a temperature, a price): your range for it rather than one probability." });

    new Setting(contentEl).setClass("fj-stack").setName("Market (optional)")
      .setDesc("A Kalshi or Polymarket event that splits the answer into ranges or thresholds (kalshi:KXCPIYOY-26NOV, or a link). You're scored against it.")
      .addText((t) => {
        t.setPlaceholder("kalshi:KX…").setValue(this.marketInput).onChange((v) => { this.marketInput = v; this.src = null; this.renderInfo(); this.refresh(); });
        t.inputEl.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); void this.doLookup(); } });
        t.inputEl.addClass("fj-wide");
      })
      .addButton((b) => b.setButtonText("Look up").onClick(() => void this.doLookup()));
    this.infoEl = contentEl.createDiv({ cls: "fj-info" });

    const text = (key: keyof typeof this.texts, name: string, desc: string, placeholder: string, cls: string) =>
      new Setting(contentEl).setName(name).setDesc(desc).addText((t) => {
        this.texts[key] = t;
        t.setPlaceholder(placeholder).setValue(this[key]).onChange((v) => { this[key] = v; this.refresh(); });
        t.inputEl.addClass(cls);
      });
    text("question", "Question", "", "CPI inflation for November 2026?", "fj-wide");
    text("unit", "Unit (optional)", "Shown with the numbers: %, °F, $, people…", "%", "fj-narrow");
    text("step", "Step", "What answers are reported to: 0.1 for one decimal, 1 for whole numbers, 0 if any value is possible.", "0.1", "fj-narrow");
    text("min", "Lowest possible (optional)", "A hard floor, e.g. 0 for a count.", "", "fj-narrow");
    text("max", "Highest possible (optional)", "A hard ceiling, e.g. 100 for a percentage of a whole.", "", "fj-narrow");

    const pts = new Setting(contentEl).setClass("fj-stack").setName("Your range").setDesc(POINTS_DESC);
    this.points = new PointsEditor(pts.controlEl.createDiv(), ["", "", ""], () => this.refresh());
    new Setting(contentEl).setName("Add 25% and 75% points").setDesc("Five points instead of three, for a forecast that isn't symmetric.")
      .addToggle((t) => t.setValue(false).onChange((v) => this.points.setFive(v)))
      .addButton((b) => {
        this.startBtn = b;
        b.setButtonText("Start from the market's numbers").onClick(() => this.startFromMarket());
      });
    this.bucketsEl = contentEl.createDiv({ cls: "fj-buckets-wrap" });

    this.resolvesInput = resolvesField(contentEl, undefined, (v) => (this.resolves = v));
    new Setting(contentEl).setName("Topic (optional)").setDesc("Used for the per-topic breakdown.")
      .addText((t) => t.setPlaceholder("Economy").onChange((v) => (this.topic = v.trim())));
    new Setting(contentEl).setName("Reasoning").setClass("fj-textarea").addTextArea((t) => {
      t.setPlaceholder("Why this range? What's the base rate?").onChange((v) => (this.reasoning = v));
      t.inputEl.rows = 4;
    });

    this.errorEl = contentEl.createDiv({ cls: "fj-error" });
    new Setting(contentEl).addButton((b) => {
      this.createBtn = b;
      b.setButtonText("Create forecast").setCta().onClick(() => void this.submit());
    });
    this.refresh();
    if (this.marketInput.trim()) void this.doLookup();
  }

  private settings(): NumericSettings | string { return parseSettings(this.unit, this.step, this.min, this.max); }

  /** The market's CDF at the current step, or undefined (no market, or it can't be read at this step). */
  private cdf(): MarketCdf | undefined {
    if (!this.src) return undefined;
    const s = this.settings();
    const c = marketCdf(this.src, typeof s === "string" ? this.src.step : s.step);
    return typeof c === "string" ? undefined : c;
  }

  private renderInfo(msg?: string, isError = false) {
    this.infoEl.empty();
    this.infoEl.toggleClass("fj-error", isError);
    if (msg) { this.infoEl.setText(msg); return; }
    if (!this.src) return;
    const s = this.settings();
    const med = typeof s === "string" ? undefined : marketMedianText(s, this.cdf());
    const medText = med !== undefined ? ` · median ${med}` : "";
    this.infoEl.setText(`${describeRange(this.src, PROVIDER_NAME[this.src.spec.provider])}${this.blind() ? " · its numbers are hidden until you save (blind mode)" : medText}`);
  }

  /** Redraw what depends on the fields: the table, and whether "Start from the market's numbers" can be used. */
  private refresh() {
    const s = this.settings();
    const c = this.cdf();
    this.startBtn.setDisabled(this.blind() || typeof s === "string" || !marketPoints(c, this.points.levels, s));
    this.startBtn.buttonEl.toggle(!!this.src && !this.blind());
    if (typeof s === "string") { renderBuckets(this.bucketsEl, s, this.blind()); return; }
    const qs = this.points.values.every((v) => !v.trim()) ? undefined : parsePoints(this.points.values, s);
    if (qs === undefined || typeof qs === "string") { renderBuckets(this.bucketsEl, qs, this.blind()); return; }
    renderBuckets(this.bucketsEl, bucketRows({ qs, levels: this.points.levels, ...s }, s.unit, c), this.blind());
  }

  private startFromMarket() {
    const s = this.settings();
    if (typeof s === "string") return;
    const qs = marketPoints(this.cdf(), this.points.levels, s);
    if (qs) this.points.set(qs.map(String));
  }

  /** Fill a field from the lookup unless the user has typed something else there. */
  private fill(key: "question" | "unit" | "step" | "min", value: string) {
    if (this[key].trim() && this[key] !== this.auto[key]) return;
    this[key] = this.auto[key] = value;
    this.texts[key].setValue(value);
  }

  private async doLookup(): Promise<RangeSource | null> {
    if (!this.marketInput.trim()) { this.src = null; this.renderInfo(); this.refresh(); return null; }
    this.renderInfo("Looking up…");
    try {
      const { src } = await readRange(this.host, this.marketInput);
      this.src = src;
      this.srcAt = Date.now();
      this.fill("question", src.title);
      this.fill("unit", src.unit);
      this.fill("step", String(src.step));
      this.fill("min", src.min !== undefined ? String(src.min) : "");
      if (!this.resolves || this.resolves === this.auto.resolves) {
        this.resolves = this.auto.resolves = src.endDate ?? "";
        this.resolvesInput.value = this.resolves;
      }
      this.renderInfo();
      this.refresh();
      return src;
    } catch (e) {
      this.src = null;
      this.renderInfo((e as Error).message, true);
      this.refresh();
      return null;
    }
  }

  private async submit() {
    this.errorEl.setText("");
    if (!this.question.trim()) { this.errorEl.setText("Enter the question."); return; }
    const s = this.settings();
    if (typeof s === "string") { this.errorEl.setText(s); return; }
    const qs = parsePoints(this.points.values, s);
    if (typeof qs === "string") { this.errorEl.setText(qs); return; }
    this.createBtn.setDisabled(true);
    try {
      let mkt: MarketCdf | undefined;
      if (this.marketInput.trim()) {
        // Re-read the prices at the moment of committing so the pair is simultaneous.
        const src = this.src && Date.now() - this.srcAt < LOOKUP_FRESH_MS ? this.src : await this.doLookup();
        if (!src) { this.errorEl.setText("Couldn't read the market. Fix it or clear the market field."); return; }
        mkt = this.cdf();
        if (!mkt) { this.errorEl.setText(`The market can't be read at a step of ${s.step}. Use its step (${src.step}).`); return; }
      }
      const file = await createNumeric(this.app, this.host.folder(), {
        question: this.question.trim(), qs, ...s,
        ...(this.src && mkt ? { market: this.src.spec, mkt, blind: this.blind() } : {}),
        resolves: this.resolves || undefined, topic: this.topic || undefined, reasoning: this.reasoning,
      });
      this.close();
      await this.app.workspace.getLeaf(false).openFile(file);
      new Notice(numericSavedMessage(rangeText(qs, s), marketMedianText(s, mkt), this.blind()), mkt ? 8000 : undefined);
    } catch (e) {
      this.errorEl.setText((e as Error).message);
    } finally {
      this.createBtn.setDisabled(false);
    }
  }

  onClose() { this.contentEl.empty(); }
}

export class NumericUpdateModal extends Modal {
  private note = "";
  private resolves: string;
  private cdf: MarketCdf | undefined;
  private cdfAt = 0;
  private points!: PointsEditor;
  private bucketsEl!: HTMLElement;
  private infoEl!: HTMLElement;

  constructor(private host: JournalHost, private file: TFile, private f: NumericForecast) { super(host.app); this.resolves = f.resolves ?? ""; }

  private get dates() { return this.f.kind === "date"; }

  private parse(): number[] | string {
    return this.dates ? parseDatePoints(this.points.values, localDay(Date.now())) : parsePoints(this.points.values, this.settings);
  }

  private get settings(): NumericSettings { return { unit: this.f.unit, step: this.f.step, ...(this.f.min !== undefined ? { min: this.f.min } : {}), ...(this.f.max !== undefined ? { max: this.f.max } : {}) }; }

  onOpen() {
    const { contentEl } = this;
    const f = this.f;
    this.setTitle("Update forecast");
    contentEl.addClass("fj-modal");
    contentEl.createEl("p", { text: f.question, cls: "fj-q" });
    contentEl.createEl("p", { cls: "fj-muted", text: `Currently ${rangeText(f.qs, f)}.` });
    this.infoEl = contentEl.createDiv({ cls: "fj-info" });
    const pts = new Setting(contentEl).setClass("fj-stack").setName(this.dates ? "Your new dates" : "Your new range").setDesc(this.dates ? DATES_DESC : POINTS_DESC);
    this.points = this.dates
      ? new PointsEditor(pts.controlEl.createDiv(), f.qs.map(isoOf), () => this.refresh(), { min: isoOf(localDay(Date.now())) })
      : new PointsEditor(pts.controlEl.createDiv(), f.qs.map(String), () => this.refresh());
    this.bucketsEl = contentEl.createDiv({ cls: "fj-buckets-wrap" });
    new Setting(contentEl).setName("What changed?").addText((t) => { t.onChange((v) => (this.note = v)); t.inputEl.addClass("fj-wide"); });
    resolvesField(contentEl, f.resolves, (v) => (this.resolves = v));
    const err = contentEl.createDiv({ cls: "fj-error" });
    new Setting(contentEl).addButton((b) => b.setButtonText("Save update").setCta().onClick(async () => {
      const qs = this.parse();
      if (typeof qs === "string") { err.setText(qs); return; }
      b.setDisabled(true);
      try {
        if (f.market && Date.now() - this.cdfAt >= LOOKUP_FRESH_MS) await this.readMarket();
        if (f.market && !this.cdf) { err.setText("Couldn't read the market. Try again."); return; }
        await setResolves(this.app, this.file, this.resolves);
        await updateNumeric(this.app, this.file, qs, this.cdf, this.note.trim() || undefined);
        new Notice(`Forecast updated to ${rangeText(qs, f)}`);
        this.close();
      } catch (e) { err.setText((e as Error).message); }
      finally { b.setDisabled(false); }
    }));
    this.refresh();
    if (f.market) void this.readMarket();
  }

  private async readMarket() {
    const f = this.f;
    this.infoEl.removeClass("fj-error");
    this.infoEl.setText("Reading the market…");
    try {
      const input = `${f.market!.provider}:${f.market!.id}`;
      const { src, cdf } = this.dates ? await readDates(this.host, input) : await readRange(this.host, input, f.step);
      this.cdf = cdf;
      this.cdfAt = Date.now();
      const med = marketMedianText(f, cdf);
      this.infoEl.setText(`${this.dates ? describeDates(src) : describeRange(src, PROVIDER_NAME[src.spec.provider])}${med !== undefined ? ` · median ${med}` : ""}`);
    } catch (e) {
      this.cdf = undefined;
      this.infoEl.addClass("fj-error");
      this.infoEl.setText(`Couldn't read the market: ${(e as Error).message}`);
    }
    this.refresh();
  }

  private refresh() {
    const qs = this.parse();
    renderBuckets(this.bucketsEl, typeof qs === "string" ? qs : bucketRows(distOf(this.f, qs, Date.now()), this.f, this.cdf), false);
  }

  onClose() { this.contentEl.empty(); }
}

export class NumericResolveModal extends Modal {
  constructor(private host: JournalHost, private file: TFile, private f: NumericForecast) { super(host.app); }

  onOpen() {
    const { contentEl } = this;
    const f = this.f;
    this.setTitle("Resolve forecast");
    contentEl.addClass("fj-modal");
    contentEl.createEl("p", { text: f.question, cls: "fj-q" });
    const done = async (r: Parameters<typeof resolveNumeric>[2], source: string) => {
      await resolveNumeric(this.app, this.file, r, source);
      new Notice(`Resolved ${r === "void" ? "VOID" : resultText(r, f)}`);
      this.close();
    };
    if (f.market && f.kind === "date") {
      const marketEl = contentEl.createDiv({ cls: "fj-info", text: "Checking the market…" });
      const spec = f.market;
      lookupDateRange(spec, this.host.kalshiBase()).then((src) => {
        marketEl.empty();
        const r = dateResolution(src);
        if (r) {
          const around = confirmedAround(src);
          const label = "void" in r ? "VOID" : resultText(r, f);
          marketEl.setText(`The market settled: ${label}.${around !== undefined && !("void" in r) ? ` Its markets closed around ${fmtDate(around)}, roughly when it was confirmed; if you know the day, enter it below.` : ""} `);
          new ButtonComponent(marketEl).setButtonText("Use market result").setCta().onClick(() => void done("void" in r ? "void" : r, spec.provider));
          return;
        }
        const ended = dateMarketEnded(src);
        if (ended !== undefined) {
          marketEl.setText(`Every deadline settled NO: it didn't happen by ${fmtDate(ended)}. If it has happened since, enter the date below. `);
          new ButtonComponent(marketEl).setButtonText(`Resolve: not by ${fmtDate(ended)}`).onClick(() => void done({ lo: ended + 1 }, spec.provider));
          return;
        }
        marketEl.setText("The market hasn't settled yet. You can still resolve by hand.");
      }).catch((e) => marketEl.setText(`Couldn't check the market: ${(e as Error).message}`));
    } else if (f.market) {
      const marketEl = contentEl.createDiv({ cls: "fj-info", text: "Checking the market…" });
      const spec = f.market;
      lookupRange(spec, this.host.kalshiBase()).then((src) => {
        const r = rangeResolution(src, f.step);
        marketEl.empty();
        if (!r) { marketEl.setText("The market hasn't settled yet. You can still resolve by hand."); return; }
        const label = "void" in r ? "VOID" : resultText(r, f);
        marketEl.setText(`The market settled: ${label}. `);
        new ButtonComponent(marketEl).setButtonText("Use market result").setCta().onClick(() => void done("void" in r ? "void" : r, spec.provider));
      }).catch((e) => marketEl.setText(`Couldn't check the market: ${(e as Error).message}`));
    }
    let answer = "";
    const dates = f.kind === "date";
    const err = contentEl.createDiv({ cls: "fj-error" });
    const save = () => {
      const r: NumericResult | string = dates ? parseDateAnswer(answer) : parseAnswer(answer);
      if (typeof r === "string") { err.setText(r); return; }
      void done(r, "manual").catch((e) => err.setText((e as Error).message));
    };
    const desc = dates
      ? "The date it happened (pick it, or type it), or what's known: April 2027, Apr 1 – Apr 30, 2027, not by 2027-12-31."
      : "A number, or the range it's known to be in: 66-67, under 38000, 4.4 or more.";
    new Setting(contentEl).setName(dates ? "When it happened" : "The answer").setDesc(desc)
      .addText((t) => {
        t.setPlaceholder(`e.g. ${dates ? isoOf(f.qs[Math.floor(f.qs.length / 2)]) : fmtValue(f.qs[Math.floor(f.qs.length / 2)], f.unit, f.step)}`).onChange((v) => (answer = v));
        t.inputEl.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); save(); } });
        window.setTimeout(() => t.inputEl.focus(), 0);
        if (dates) {
          // A picker that fills the field, for the common case of a known day.
          const pick = t.inputEl.parentElement!.createEl("input", { type: "date", attr: { "aria-label": "Pick the date" } });
          pick.addEventListener("change", () => { if (pick.value) { answer = pick.value; t.setValue(pick.value); } });
        }
      })
      .addButton((b) => b.setButtonText("Resolve").setCta().onClick(save));
    new Setting(contentEl).addButton((b) => b.setButtonText("Void").setTooltip("Question was cancelled or ambiguous: excluded from scores")
      .onClick(() => void done("void", "manual")));
  }

  onClose() { this.contentEl.empty(); }
}

/** A new date forecast ("When will X happen?"): your 10% / 50% / 90% dates, optionally against a date ladder. */
export class DateForecastModal extends Modal {
  private marketInput: string;
  private question: string;
  private resolves = "";
  private topic = "";
  private reasoning = "";
  private src: RangeSource | null = null;
  private srcCdf: MarketCdf | undefined;
  private srcAt = 0;
  /** The question the last lookup filled in, so a new lookup can replace it but never what the user typed. */
  private autoQuestion = "";

  private infoEl!: HTMLElement;
  private bucketsEl!: HTMLElement;
  private errorEl!: HTMLElement;
  private createBtn!: ButtonComponent;
  private points!: PointsEditor;
  private questionText!: TextComponent;

  constructor(private host: JournalHost, prefill: { question?: string; market?: string } = {}) {
    super(host.app);
    this.question = prefill.question ?? "";
    this.marketInput = prefill.market ?? "";
  }

  private blind() { return this.host.blindMode?.() ?? false; }
  private today() { return localDay(Date.now()); }

  onOpen() {
    const { contentEl } = this;
    this.setTitle("New date forecast");
    contentEl.addClass("fj-modal");
    contentEl.createEl("p", { cls: "fj-muted", text: "A forecast of when something will happen (a release, a resignation, a deal): your range of dates for it." });

    new Setting(contentEl).setClass("fj-stack").setName("Market (optional)")
      .setDesc("A Polymarket \"…by December 31?\" event or a Kalshi \"When will…?\" event with \"Before …\" markets (a link works). You're scored against it at its deadlines.")
      .addText((t) => {
        t.setPlaceholder("polymarket:… or kalshi:KX…").setValue(this.marketInput).onChange((v) => { this.marketInput = v; this.src = null; this.srcCdf = undefined; this.renderInfo(); this.refresh(); });
        t.inputEl.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); void this.doLookup(); } });
        t.inputEl.addClass("fj-wide");
      })
      .addButton((b) => b.setButtonText("Look up").onClick(() => void this.doLookup()));
    this.infoEl = contentEl.createDiv({ cls: "fj-info" });

    new Setting(contentEl).setName("Question").addText((t) => {
      this.questionText = t;
      t.setPlaceholder("When will GPT-6 be released?").setValue(this.question).onChange((v) => (this.question = v));
      t.inputEl.addClass("fj-wide");
    });

    const pts = new Setting(contentEl).setClass("fj-stack").setName("Your dates").setDesc(DATES_DESC);
    this.points = new PointsEditor(pts.controlEl.createDiv(), ["", "", ""], () => this.refresh(), { min: isoOf(this.today()) });
    new Setting(contentEl).setName("Add 25% and 75% dates").setDesc("Five dates instead of three, for a forecast that isn't symmetric.")
      .addToggle((t) => t.setValue(false).onChange((v) => this.points.setFive(v)));
    this.bucketsEl = contentEl.createDiv({ cls: "fj-buckets-wrap" });

    resolvesField(contentEl, undefined, (v) => (this.resolves = v));
    new Setting(contentEl).setName("Topic (optional)").setDesc("Used for the per-topic breakdown.")
      .addText((t) => t.setPlaceholder("AI").onChange((v) => (this.topic = v.trim())));
    new Setting(contentEl).setName("Reasoning").setClass("fj-textarea").addTextArea((t) => {
      t.setPlaceholder("Why these dates? What has to happen first?").onChange((v) => (this.reasoning = v));
      t.inputEl.rows = 4;
    });

    this.errorEl = contentEl.createDiv({ cls: "fj-error" });
    new Setting(contentEl).addButton((b) => {
      this.createBtn = b;
      b.setButtonText("Create forecast").setCta().onClick(() => void this.submit());
    });
    this.refresh();
    if (this.marketInput.trim()) void this.doLookup();
  }

  private renderInfo(msg?: string, isError = false) {
    this.infoEl.empty();
    this.infoEl.toggleClass("fj-error", isError);
    if (msg) { this.infoEl.setText(msg); return; }
    if (!this.src) return;
    const med = marketMedianText(DATE_SCALE, this.srcCdf);
    this.infoEl.setText(`${describeDates(this.src)}${this.blind() ? " · its dates are hidden until you save (blind mode)" : med !== undefined ? ` · median ${med}` : ""}`);
  }

  private refresh() {
    const blank = this.points.values.every((v) => !v.trim());
    const qs = blank ? undefined : parseDatePoints(this.points.values, this.today());
    if (qs === undefined || typeof qs === "string") { renderBuckets(this.bucketsEl, qs, this.blind()); return; }
    const d = { qs, levels: this.points.levels, step: 1, floor: this.today() - 0.5 };
    renderBuckets(this.bucketsEl, bucketRows(d, DATE_SCALE, this.srcCdf), this.blind());
  }

  private async doLookup(): Promise<RangeSource | null> {
    if (!this.marketInput.trim()) { this.src = null; this.srcCdf = undefined; this.renderInfo(); this.refresh(); return null; }
    this.renderInfo("Looking up…");
    try {
      const { src, cdf } = await readDates(this.host, this.marketInput);
      this.src = src;
      this.srcCdf = cdf;
      this.srcAt = Date.now();
      if (!this.question.trim() || this.question === this.autoQuestion) {
        this.question = this.autoQuestion = src.title;
        this.questionText.setValue(src.title);
      }
      this.renderInfo();
      this.refresh();
      return src;
    } catch (e) {
      this.src = null;
      this.srcCdf = undefined;
      this.renderInfo((e as Error).message, true);
      this.refresh();
      return null;
    }
  }

  private async submit() {
    this.errorEl.setText("");
    if (!this.question.trim()) { this.errorEl.setText("Enter the question."); return; }
    const qs = parseDatePoints(this.points.values, this.today());
    if (typeof qs === "string") { this.errorEl.setText(qs); return; }
    this.createBtn.setDisabled(true);
    try {
      let mkt: MarketCdf | undefined;
      if (this.marketInput.trim()) {
        // Re-read the prices at the moment of committing so the pair is simultaneous.
        const src = this.src && Date.now() - this.srcAt < LOOKUP_FRESH_MS ? this.src : await this.doLookup();
        if (!src || !this.srcCdf) { this.errorEl.setText("Couldn't read the market. Fix it or clear the market field."); return; }
        mkt = this.srcCdf;
      }
      const file = await createNumeric(this.app, this.host.folder(), {
        kind: "date", question: this.question.trim(), qs, unit: "", step: 1,
        ...(this.src && mkt ? { market: this.src.spec, mkt, blind: this.blind() } : {}),
        resolves: this.resolves || undefined, topic: this.topic || undefined, reasoning: this.reasoning,
      });
      this.close();
      await this.app.workspace.getLeaf(false).openFile(file);
      new Notice(numericSavedMessage(rangeText(qs, DATE_SCALE), marketMedianText(DATE_SCALE, mkt), this.blind()), mkt ? 8000 : undefined);
    } catch (e) {
      this.errorEl.setText((e as Error).message);
    } finally {
      this.createBtn.setDisabled(false);
    }
  }

  onClose() { this.contentEl.empty(); }
}
