import { ButtonComponent, DropdownComponent, Modal, Notice, Setting, TFile } from "obsidian";
import { MarketSpec, PROVIDER_NAME } from "../types";
import { MarketEvent, describeEvent, marketProbs } from "./events";
import {
  eventLinkProblem, isCatchAll, mappingChoices, mappingProblem, mappingWarnings, marketProblem, marketWarnings,
  renamedOptions, sameQuestionLabel, suggestMapping,
} from "./link";
import { MarketInfo, describeMarket, lookup, lookupEvent, parseMarketInput, specToString } from "./markets";
import { RangeRead, changedEvent, isStale, linkCheck, readCdf, readForLink, sameRangeLabel } from "./link-numeric";
import { bucketRows } from "./numeric-form";
import { describeRange } from "./numeric-markets";
import { describeDates, renderBuckets } from "./numeric-modal";
import { NumericForecast, distOf } from "./numeric-note";
import { linkNumeric } from "./numeric-store";
import { marketMedianText, rangeText } from "./scale";
import { JournalHost } from "./modals";
import { Forecast, fmtPct, yourForecastText } from "./schema";
import { linkForecast } from "./store";

const LOOKUP_FRESH_MS = 60_000;
/** Dropdown value for the Other option (every answer not matched, and none of them). */
const OTHER_VALUE = "\u0000other";

export interface LinkHost extends JournalHost {
  lateDays(): number;
}

/**
 * Link a forecast made without a market to one now: a market for yes/no, an event for multiple choice.
 * Your forecast stays as it is; you're compared with the market from now on.
 */
export class LinkForecastModal extends Modal {
  private marketInput = "";
  private outcome: string | undefined;
  private info: MarketInfo | null = null;
  private event: MarketEvent | null = null;
  private readAt = 0;
  private confirmed = false;
  /** Multiple choice: the answer behind each option ("" for Other, null for none yet). */
  private mapping: (string | null)[] = [];
  private rename = true;

  private infoEl!: HTMLElement;
  private outcomeSetting!: Setting;
  private outcomeDrop!: DropdownComponent;
  private bodyEl!: HTMLElement;
  private warnEl!: HTMLElement;
  private errorEl!: HTMLElement;
  private linkBtn!: ButtonComponent;

  constructor(private host: LinkHost, private file: TFile, private f: Forecast, private onDone?: () => void) { super(host.app); }

  private get multi() { return !!this.f.options; }

  onOpen() {
    const { contentEl } = this;
    this.setTitle(this.multi ? "Link to a market event" : "Link to a market");
    contentEl.addClass("fj-modal");
    contentEl.createEl("p", { text: this.f.question, cls: "fj-q" });
    contentEl.createEl("p", {
      cls: "fj-muted",
      text: `You're at ${yourForecastText(this.f, 1)}. That stays as it is: from now on you're compared with the market, and the time before doesn't count against it.`,
    });

    new Setting(contentEl).setClass("fj-stack").setName(this.multi ? "Event" : "Market")
      .setDesc(this.multi
        ? "A Kalshi or Polymarket event, or a Manifold multiple choice question, where only one answer can win: kalshi:EVENT, polymarket:slug, manifold:slug, or its page link."
        : "kalshi:TICKER, polymarket:slug, manifold:slug, or a kalshi.com, polymarket.com or manifold.markets link.")
      .addText((t) => {
        t.setPlaceholder(this.multi ? "kalshi:KX…" : "polymarket:will-…").onChange((v) => {
          this.marketInput = v;
          this.info = null; this.event = null; this.outcome = undefined; this.confirmed = false;
          this.renderAll();
        });
        t.inputEl.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); void this.lookUp(); } });
        t.inputEl.addClass("fj-wide");
      })
      .addButton((b) => b.setButtonText("Look up").onClick(() => void this.lookUp()));
    this.infoEl = contentEl.createDiv({ cls: "fj-info" });

    this.outcomeSetting = new Setting(contentEl).setName("Outcome").setDesc("Which side your probability is for.")
      .addDropdown((d) => { this.outcomeDrop = d; d.onChange((v) => { this.outcome = v; this.confirmed = false; void this.lookUp(); }); });
    this.outcomeSetting.settingEl.hide();

    this.bodyEl = contentEl.createDiv();
    this.warnEl = contentEl.createDiv({ cls: "fj-link-warnings" });
    this.errorEl = contentEl.createDiv({ cls: "fj-error" });
    new Setting(contentEl).addButton((b) => {
      this.linkBtn = b;
      b.setButtonText("Link").setCta().onClick(() => void this.submit());
    });
    this.renderAll();
  }

  private parsed(): MarketSpec | string {
    const p = parseMarketInput(this.marketInput);
    if (typeof p === "string") return p;
    return { ...p, outcome: p.provider === "polymarket" ? this.outcome : undefined };
  }

  private async lookUp(): Promise<boolean> {
    const spec = this.parsed();
    if (typeof spec === "string") { this.infoEl.setText(spec); this.infoEl.addClass("fj-error"); return false; }
    this.infoEl.removeClass("fj-error");
    this.infoEl.setText("Looking up…");
    try {
      if (this.multi) {
        const e = await lookupEvent(spec, this.host.kalshiBase());
        const same = this.event?.spec.provider === e.spec.provider && this.event.spec.id === e.spec.id;
        this.event = e;
        if (!same) this.mapping = suggestMapping(this.f.options!, e);
      } else {
        this.info = await lookup(spec, this.host.kalshiBase());
      }
      this.readAt = Date.now();
      this.renderAll();
      return true;
    } catch (err) {
      this.info = null; this.event = null;
      this.renderAll();
      this.infoEl.setText((err as Error).message);
      this.infoEl.addClass("fj-error");
      return false;
    }
  }

  private renderAll() {
    this.infoEl.removeClass("fj-error");
    this.infoEl.setText(this.info ? describeMarket(this.info) : this.event ? describeEvent(this.event) : "");
    this.renderOutcome();
    this.bodyEl.empty();
    if (this.multi) this.renderMapping(); else this.renderConfirm();
    this.renderChecks();
  }

  private renderOutcome() {
    const outs = this.info?.outcomes;
    if (this.multi || !outs || outs.length < 2) { this.outcomeSetting.settingEl.hide(); return; }
    const current = Array.from(this.outcomeDrop.selectEl.options, (o) => o.value);
    if (current.join("\u0000") !== outs.join("\u0000")) {
      this.outcomeDrop.selectEl.empty();
      for (const o of outs) this.outcomeDrop.addOption(o, o);
    }
    this.outcomeDrop.setValue(this.info!.spec.outcome ?? outs[0]);
    this.outcomeSetting.settingEl.show();
  }

  /** Yes/no: the market's question next to yours, and a box saying your probability is for its YES. */
  private renderConfirm() {
    const i = this.info;
    if (!i) return;
    const cmp = this.bodyEl.createDiv({ cls: "fj-link-compare" });
    cmp.createDiv({ text: `Your question: ${this.f.question}` });
    cmp.createDiv({ text: `${PROVIDER_NAME[i.spec.provider]}: ${i.title}${i.spec.outcome ? ` (${i.spec.outcome})` : ""}` });
    new Setting(this.bodyEl).setName("Same question").setDesc(sameQuestionLabel(i))
      .addToggle((t) => t.setValue(this.confirmed).onChange((v) => { this.confirmed = v; this.renderChecks(); }));
  }

  /** Multiple choice: each option's answer, guessed by name, with a dropdown to change it. */
  private renderMapping() {
    const e = this.event;
    if (!e) return;
    const options = this.f.options!;
    const choices = mappingChoices(e);
    this.bodyEl.createDiv({ cls: "fj-muted", text: "The answer behind each option. Other covers every answer not matched to an option, and none of them winning." });
    options.forEach((name, k) => {
      new Setting(this.bodyEl).setName(name).setDesc(`You: ${fmtPct(this.f.probs![k], 1)}`).addDropdown((d) => {
        d.addOption("", "Pick an answer…");
        d.addOption(OTHER_VALUE, "Other (every answer not matched)");
        for (const a of choices) d.addOption(a.id, `${a.name} · ${a.state === "no" ? "settled NO" : fmtPct(a.p)}`);
        const m = this.mapping[k];
        d.setValue(m === null || m === undefined ? "" : m === "" ? OTHER_VALUE : m);
        d.onChange((v) => {
          this.mapping[k] = v === "" ? null : v === OTHER_VALUE ? "" : v;
          this.bodyEl.empty();
          this.renderMapping();
          this.renderChecks();
        });
      });
    });
    const other = this.mapping.indexOf("");
    if (other >= 0 && !isCatchAll(options[other])) {
      const to = renamedOptions(options, this.mapping, true)[other];
      new Setting(this.bodyEl).setName(`Rename "${options[other]}" to "${to}"`)
        .setDesc("So the note says what the option now stands for.")
        .addToggle((t) => t.setValue(this.rename).onChange((v) => { this.rename = v; }));
    }
  }

  /** What stops the link, or undefined; and the warnings that don't. */
  private problem(): string | undefined {
    if (this.multi) {
      if (!this.event) return "Look up the event first.";
      return mappingProblem(this.f.options!, this.mapping, this.event) ?? eventLinkProblem(this.event, this.mapping as string[]);
    }
    if (!this.info) return "Look up the market first.";
    return marketProblem(this.info) ?? (this.confirmed ? undefined : "Check that the market asks the same question first.");
  }

  private renderChecks() {
    this.warnEl.empty();
    const warnings = this.multi
      ? (this.event ? mappingWarnings(this.f, this.f.options!, this.mapping, this.event, this.host.lateDays()) : [])
      : (this.info ? marketWarnings(this.f, this.info, this.host.lateDays()) : []);
    for (const w of warnings) this.warnEl.createDiv({ cls: "fj-link-warning", text: `⚠ ${w}` });
    const p = this.problem();
    this.errorEl.setText(p && (this.info || this.event) ? p : "");
    this.linkBtn?.setDisabled(!!p);
  }

  private async submit() {
    if (this.problem()) { this.renderChecks(); return; }
    this.linkBtn.setDisabled(true);
    try {
      // Read the price again if it's more than a minute old, so the link point pairs you with the market now.
      if (Date.now() - this.readAt > LOOKUP_FRESH_MS) {
        const before = this.multi ? this.event!.spec : this.info!.spec;
        if (!(await this.lookUp())) return;
        const after = this.multi ? this.event!.spec : this.info!.spec;
        if (specToString(before) !== specToString(after) || before.outcome !== after.outcome) { this.errorEl.setText("The market changed. Check it and link again."); return; }
        const p = this.problem();
        if (p) { this.errorEl.setText(p); return; }
      }
      if (this.multi) {
        const e = this.event!, ids = this.mapping as string[];
        const options = renamedOptions(this.f.options!, ids, this.rename);
        await linkForecast(this.app, this.file, { market: e.spec, optionMarkets: ids, marketProbs: marketProbs(e, ids), options });
        new Notice(`Linked to the market. From now on you're compared with it.\n${e.title}`, 8000);
      } else {
        const i = this.info!;
        await linkForecast(this.app, this.file, { market: i.spec, marketP: i.p });
        new Notice(`Linked to the market (${fmtPct(i.p, 1)}; you're at ${fmtPct(this.f.forecast, 1)}). From now on you're compared with it.\n${i.title}`, 8000);
      }
      this.onDone?.();
      this.close();
    } catch (e) {
      this.errorEl.setText((e as Error).message);
    } finally {
      this.linkBtn.setDisabled(false);
    }
  }

  onClose() { this.contentEl.empty(); }
}

/**
 * Link a number or date forecast made without a market to a range event (numbers) or a date ladder
 * (dates). Your points stay as they are; you're compared with the market from now on.
 */
export class NumericLinkModal extends Modal {
  private marketInput = "";
  private read: RangeRead | null = null;
  private readAt = 0;
  private confirmed = false;

  private infoEl!: HTMLElement;
  private bodyEl!: HTMLElement;
  private warnEl!: HTMLElement;
  private errorEl!: HTMLElement;
  private linkBtn!: ButtonComponent;

  constructor(private host: LinkHost, private file: TFile, private f: NumericForecast, private onDone?: () => void) { super(host.app); }

  private get dates() { return this.f.kind === "date"; }

  onOpen() {
    const { contentEl } = this;
    this.setTitle(this.dates ? "Link to a date market" : "Link to a range market");
    contentEl.addClass("fj-modal");
    contentEl.createEl("p", { text: this.f.question, cls: "fj-q" });
    contentEl.createEl("p", {
      cls: "fj-muted",
      text: `You're at ${rangeText(this.f.qs, this.f)}. That stays as it is: from now on you're compared with the market, and the time before doesn't count against it.`,
    });
    new Setting(contentEl).setClass("fj-stack").setName("Event")
      .setDesc(this.dates
        ? "A Polymarket \"…by December 31?\" event or a Kalshi \"When will…?\" event: polymarket:slug, kalshi:EVENT, or its page link."
        : "A Kalshi or Polymarket event of ranges or thresholds of one number: kalshi:EVENT, polymarket:slug, or its page link.")
      .addText((t) => {
        t.setPlaceholder(this.dates ? "polymarket:…-by-…" : "kalshi:KX…").onChange((v) => {
          this.marketInput = v;
          this.read = null; this.confirmed = false;
          this.renderAll();
        });
        t.inputEl.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); void this.lookUp(); } });
        t.inputEl.addClass("fj-wide");
      })
      .addButton((b) => b.setButtonText("Look up").onClick(() => void this.lookUp()));
    this.infoEl = contentEl.createDiv({ cls: "fj-info" });
    this.bodyEl = contentEl.createDiv();
    this.warnEl = contentEl.createDiv({ cls: "fj-link-warnings" });
    this.errorEl = contentEl.createDiv({ cls: "fj-error" });
    new Setting(contentEl).addButton((b) => {
      this.linkBtn = b;
      b.setButtonText("Link").setCta().onClick(() => void this.submit());
    });
    this.renderAll();
  }

  private async lookUp(): Promise<boolean> {
    this.infoEl.removeClass("fj-error");
    this.infoEl.setText("Looking up…");
    try {
      this.read = await readForLink(this.f, this.marketInput, this.host.kalshiBase());
      this.readAt = Date.now();
      this.renderAll();
      return true;
    } catch (err) {
      this.read = null;
      this.renderAll();
      this.infoEl.setText((err as Error).message);
      this.infoEl.addClass("fj-error");
      return false;
    }
  }

  private renderAll() {
    this.infoEl.removeClass("fj-error");
    const r = this.read, c = readCdf(r);
    const med = c ? marketMedianText(this.f, c) : undefined;
    this.infoEl.setText(r ? `${this.dates ? describeDates(r.src) : describeRange(r.src, PROVIDER_NAME[r.src.spec.provider])}${med !== undefined ? ` · median ${med}` : ""}` : "");
    this.bodyEl.empty();
    if (r) {
      const cmp = this.bodyEl.createDiv({ cls: "fj-link-compare" });
      cmp.createDiv({ text: `Your question: ${this.f.question}` });
      cmp.createDiv({ text: `${PROVIDER_NAME[r.src.spec.provider]}: ${r.src.title}` });
      if (c) renderBuckets(this.bodyEl.createDiv({ cls: "fj-buckets-wrap" }), bucketRows(distOf(this.f, this.f.qs, Date.now()), this.f, c), false);
      new Setting(this.bodyEl).setName("Same question").setDesc(sameRangeLabel(this.f))
        .addToggle((t) => t.setValue(this.confirmed).onChange((v) => { this.confirmed = v; this.renderChecks(); }));
    }
    this.renderChecks();
  }

  private check() { return linkCheck(this.f, this.read, this.confirmed, this.host.lateDays()); }

  private renderChecks() {
    this.warnEl.empty();
    const { problem, warnings } = this.check();
    for (const w of warnings) this.warnEl.createDiv({ cls: "fj-link-warning", text: `⚠ ${w}` });
    this.errorEl.setText(problem && this.read ? problem : "");
    this.linkBtn?.setDisabled(!!problem);
  }

  private async submit() {
    if (this.check().problem) { this.renderChecks(); return; }
    this.linkBtn.setDisabled(true);
    try {
      if (isStale(this.readAt)) {
        const before = this.read!;
        if (!(await this.lookUp())) return;
        const changed = changedEvent(before, this.read!);
        if (changed) { this.errorEl.setText(changed); return; }
        const p = this.check().problem;
        if (p) { this.errorEl.setText(p); return; }
      }
      const r = this.read!, c = readCdf(r)!;
      await linkNumeric(this.app, this.file, { market: r.src.spec, mkt: c });
      const med = marketMedianText(this.f, c);
      new Notice(`Linked to the market${med !== undefined ? ` (median ${med}; you're at ${rangeText(this.f.qs, this.f)})` : ""}. From now on you're compared with it.\n${r.src.title}`, 8000);
      this.onDone?.();
      this.close();
    } catch (e) {
      this.errorEl.setText((e as Error).message);
    } finally {
      this.linkBtn.setDisabled(false);
    }
  }

  onClose() { this.contentEl.empty(); }
}
