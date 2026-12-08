import { App, ButtonComponent, DropdownComponent, Modal, Notice, Setting, TFile, TextComponent } from "obsidian";
import { MarketSpec } from "../types";
import { MarketInfo, checkResolution, describeMarket, lookup, lookupEvent, parseMarketInput, savedMessage } from "./markets";
import { MAX_PICKED, MarketEvent, OTHER, answerChoices, carryOver, defaultPicks, describeEvent, eventOptions, eventProblem, eventResolution, keepPicks, marketProbs, savedMultiMessage } from "./events";
import { Forecast, MAX_OPTIONS, evenSplit, fmtPct, oddsHint, parseForecastInput, parseMultiInput } from "./schema";
import { createForecast, importForecasts, resolveForecast, resolveMulti, setResolves, updateForecast, updateMulti } from "./store";
import { ImportError, ImportResult, describeImport, parseImport } from "./importers";
import { DateForecastModal, NumericForecastModal } from "./numeric-modal";

export interface JournalHost {
  app: App;
  kalshiBase(): string;
  folder(): string;
  /** Hide the market price in New forecast until you've saved (optional: off if absent). */
  blindMode?(): boolean;
}

const LOOKUP_FRESH_MS = 60_000;

/**
 * Rows of option name + probability for a multiple-choice forecast, with a running total. With
 * `fixedNames` (updating an existing question) the names are labels and rows can't be added or removed.
 */
class OptionsEditor {
  constructor(private el: HTMLElement, public rows: { name: string; p: string }[], private fixedNames = false) { this.render(); }

  /** Names are fixed (an existing question, or answers picked from an event). */
  get fixed() { return this.fixedNames; }

  render() {
    const el = this.el;
    el.empty();
    el.addClass("fj-options");
    const list = el.createDiv({ cls: "fj-options-list" });
    const total = el.createDiv({ cls: "fj-muted fj-options-total" });
    const showTotal = () => {
      const sum = this.rows.reduce((a, r) => a + (Number(r.p.replace(/%$/, "").trim()) || 0), 0);
      const ok = Math.abs(sum - 100) <= 0.5;
      total.setText(`Total ${Math.round(sum * 10) / 10}%${ok ? "" : " (needs to be 100%)"}`);
      total.toggleClass("fj-error", !ok && this.rows.some((r) => r.p.trim()));
    };
    this.rows.forEach((r, i) => {
      const row = list.createDiv({ cls: "fj-option" });
      if (this.fixedNames) row.createSpan({ cls: "fj-option-name", text: r.name });
      else {
        const name = row.createEl("input", { type: "text", cls: "fj-option-name", attr: { placeholder: `Option ${i + 1}`, "aria-label": `Option ${i + 1} name` } });
        name.value = r.name;
        name.addEventListener("input", () => { r.name = name.value; });
      }
      const p = row.createEl("input", { type: "text", cls: "fj-option-p", attr: { placeholder: "%", "aria-label": `${r.name || `Option ${i + 1}`} probability`, inputmode: "decimal" } });
      p.value = r.p;
      p.addEventListener("input", () => { r.p = p.value; showTotal(); });
      if (!this.fixedNames && this.rows.length > 2) {
        new ButtonComponent(row).setIcon("x").setTooltip("Remove option").onClick(() => { this.rows.splice(i, 1); this.render(); });
      }
    });
    const bar = el.createDiv({ cls: "fj-options-bar" });
    if (!this.fixedNames) {
      new ButtonComponent(bar).setButtonText("Add option").setDisabled(this.rows.length >= MAX_OPTIONS)
        .onClick(() => { this.rows.push({ name: "", p: "" }); this.render(); });
    }
    new ButtonComponent(bar).setButtonText("Split evenly").onClick(() => {
      evenSplit(this.rows.length).forEach((v, i) => (this.rows[i].p = v));
      this.render();
    });
    showTotal();
  }
}

export class NewForecastModal extends Modal {
  private marketInput = "";
  private info: MarketInfo | null = null;
  private infoAt = 0;
  private outcome: string | undefined;
  private question = "";
  private pInput = "";
  private resolves = "";
  private topic = "";
  private reasoning = "";
  /** What the last lookup filled in, so a new lookup can replace it but never what the user typed. */
  private autoQuestion = "";
  private autoResolves = "";

  private infoEl!: HTMLElement;
  private outcomeSetting!: Setting;
  private outcomeDrop!: DropdownComponent;
  private questionText!: TextComponent;
  private resolvesInput!: HTMLInputElement;
  private createBtn!: ButtonComponent;
  private errorEl!: HTMLElement;
  private multi = false;
  private options: OptionsEditor | null = null;
  /** Multiple choice linked to a market event: the event, when it was read, and the answers picked. */
  private event: MarketEvent | null = null;
  private eventAt = 0;
  private picks: string[] = [];
  private showAll = false;
  private pickerEl!: HTMLElement;
  private optionsEl!: HTMLElement;

  constructor(private host: JournalHost, prefillMarket?: string) {
    super(host.app);
    if (prefillMarket) this.marketInput = prefillMarket;
  }

  onOpen() {
    const { contentEl } = this;
    this.setTitle("New forecast");
    contentEl.addClass("fj-modal");

    // Yes/no settings are hidden for multiple choice and the options editor shown instead.
    const binaryEls: HTMLElement[] = [];
    let multiEl!: HTMLElement;
    new Setting(contentEl).setName("Kind").setDesc("Multiple choice: one answer out of several. Number: your range for a value. Date: when something will happen. Link any of them to a market event to be scored against the market.")
      .addDropdown((d) => d.addOption("binary", "Yes / no").addOption("multi", "Multiple choice").addOption("number", "Number").addOption("date", "Date").setValue("binary").onChange((v) => {
        if (v === "number" || v === "date") {
          // Its own window: carry over what's been typed.
          this.close();
          const prefill = { question: this.question, market: this.marketInput };
          (v === "number" ? new NumericForecastModal(this.host, prefill) : new DateForecastModal(this.host, prefill)).open();
          return;
        }
        this.multi = v === "multi";
        for (const e of binaryEls) e.toggle(!this.multi);
        this.outcomeSetting.settingEl.toggle(!this.multi && !!this.info?.outcomes && this.info.outcomes.length > 1);
        multiEl.toggle(this.multi);
        if (this.multi && !this.options) this.freeOptions();
        this.questionText.setPlaceholder(this.multi ? "Who will … ?" : "Will … by …?");
        this.errorEl.setText("");
        // The same link means a market for yes/no and an event for multiple choice: read it again.
        if (this.marketInput.trim()) void this.lookupNow();
        else this.renderInfo();
      }));

    const marketSetting = new Setting(contentEl)
      .setClass("fj-stack")
      .setName("Market (optional)")
      .setDesc("kalshi:TICKER, polymarket:slug, manifold:slug, or a kalshi.com, polymarket.com or manifold.markets link. Its price is saved next to yours so you can be scored against it. For multiple choice, a Kalshi or Polymarket event or a Manifold multiple choice question.")
      .addText((t) => {
        t.setPlaceholder("polymarket:will-…").setValue(this.marketInput).onChange((v) => {
          this.marketInput = v; this.info = null; this.outcome = undefined;
          if (this.event) { this.event = null; this.picks = []; this.renderPicker(); this.freeOptions(); }
          this.renderInfo();
        });
        t.inputEl.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); void this.lookupNow(); } });
        t.inputEl.addClass("fj-wide");
      })
      .addButton((b) => b.setButtonText("Look up").onClick(() => void this.lookupNow()));
    marketSetting.settingEl.addClass("fj-market-setting");
    this.infoEl = contentEl.createDiv({ cls: "fj-info" });

    this.outcomeSetting = new Setting(contentEl).setName("Outcome").setDesc("Which side your probability is for.")
      .addDropdown((d) => { this.outcomeDrop = d; d.onChange((v) => { this.outcome = v; void this.doLookup(); }); });
    this.outcomeSetting.settingEl.hide();

    new Setting(contentEl).setName("Question").addText((t) => {
      this.questionText = t;
      t.setPlaceholder("Will … by …?").onChange((v) => (this.question = v));
      t.inputEl.addClass("fj-wide");
    });

    binaryEls.push(probabilitySetting(contentEl, "Your probability", "Chance it resolves YES, e.g. 35%, or odds: 3:1, 1 in 4, +150.", "35%",
      (v) => (this.pInput = v)).settingEl);
    multiEl = contentEl.createDiv();
    this.pickerEl = multiEl.createDiv({ cls: "fj-picker" });
    this.pickerEl.hide();
    this.optionsEl = multiEl.createDiv();
    multiEl.hide();

    new Setting(contentEl).setName("Resolves on").setDesc("When you expect to know the answer.").then((s) => {
      this.resolvesInput = s.controlEl.createEl("input", { type: "date" });
      this.resolvesInput.addEventListener("change", () => (this.resolves = this.resolvesInput.value));
    });

    new Setting(contentEl).setName("Topic (optional)").setDesc("Used for the per-topic breakdown.")
      .addText((t) => t.setPlaceholder("Politics").onChange((v) => (this.topic = v.trim())));

    new Setting(contentEl).setName("Reasoning").setClass("fj-textarea").addTextArea((t) => {
      t.setPlaceholder("Why this number? What's the base rate?").onChange((v) => (this.reasoning = v));
      t.inputEl.rows = 4;
    });

    this.errorEl = contentEl.createDiv({ cls: "fj-error" });
    new Setting(contentEl).addButton((b) => {
      this.createBtn = b;
      b.setButtonText("Create forecast").setCta().onClick(() => void this.submit());
    });

    if (this.marketInput) void this.doLookup();
  }

  private blind() { return this.host.blindMode?.() ?? false; }

  private renderInfo(msg?: string, isError = false) {
    this.infoEl.empty();
    this.infoEl.toggleClass("fj-error", isError);
    if (msg) { this.infoEl.setText(msg); return; }
    if (this.multi) { if (this.event) this.infoEl.setText(describeEvent(this.event)); return; }
    if (this.info) this.infoEl.setText(describeMarket(this.info, this.blind()));
  }

  private lookupNow(): Promise<unknown> { return this.multi ? this.doEventLookup() : this.doLookup(); }

  /** Options you name yourself (no event), keeping any you'd already typed. */
  private freeOptions() {
    const rows = this.options && !this.options.fixed ? this.options.rows : [{ name: "", p: "" }, { name: "", p: "" }, { name: "", p: "" }];
    this.options = new OptionsEditor(this.optionsEl, rows);
  }

  /** Options from the picked answers, keeping the probabilities you'd typed for the ones still there. */
  private syncOptions() {
    if (!this.event) return;
    const built = eventOptions(this.event, this.picks);
    const names = typeof built === "string" ? [] : built.options;
    this.options = new OptionsEditor(this.optionsEl, carryOver(this.options?.rows ?? [], names), true);
    if (typeof built === "string") this.optionsEl.createDiv({ cls: "fj-muted", text: built });
  }

  /** The event's answers as checkboxes: the ones you pick become options; the rest count as Other. */
  private renderPicker() {
    const el = this.pickerEl;
    el.empty();
    if (!this.event) { el.hide(); return; }
    el.show();
    const blind = this.blind();
    const choices = answerChoices(this.event, blind);
    el.createDiv({
      cls: "fj-muted",
      text: `Pick up to ${MAX_PICKED} answers to give a probability each; the others count as "${OTHER}".${blind ? " Prices are hidden until you save (blind mode)." : ""}`,
    });
    const SHOWN = 12;
    const visible = this.showAll ? choices : choices.filter((c, i) => i < SHOWN || this.picks.includes(c.id));
    const list = el.createDiv({ cls: "fj-picker-list" });
    for (const c of visible) {
      const row = list.createEl("label", { cls: "fj-picker-row" });
      const box = row.createEl("input", { type: "checkbox" });
      box.checked = this.picks.includes(c.id);
      box.disabled = !box.checked && this.picks.length >= MAX_PICKED;
      row.createSpan({ cls: "fj-picker-name", text: c.name });
      if (!blind) row.createSpan({ cls: "fj-muted fj-num", text: fmtPct(c.p) });
      box.addEventListener("change", () => {
        const want = new Set(this.picks);
        if (box.checked) want.add(c.id); else want.delete(c.id);
        this.picks = choices.filter((a) => want.has(a.id)).map((a) => a.id);
        this.renderPicker();
        this.syncOptions();
      });
    }
    if (visible.length < choices.length) {
      new ButtonComponent(el).setButtonText(`Show all ${choices.length} answers`).onClick(() => { this.showAll = true; this.renderPicker(); });
    }
  }

  private async doEventLookup(): Promise<MarketEvent | null> {
    const parsed = parseMarketInput(this.marketInput);
    if (typeof parsed === "string") { this.renderInfo(parsed, true); return null; }
    this.renderInfo("Looking up…");
    try {
      const e = await lookupEvent(parsed, this.host.kalshiBase());
      const problem = eventProblem(e);
      if (problem) throw new Error(problem);
      const same = this.event?.spec.provider === e.spec.provider && this.event.spec.id === e.spec.id;
      this.event = e;
      this.eventAt = Date.now();
      // Picked by price, most likely first, except in blind mode, where that would give the market away.
      this.picks = same ? keepPicks(e, this.picks, this.blind()) : this.blind() ? [] : defaultPicks(e);
      if (!same) this.showAll = false;
      this.renderInfo();
      if (!this.question.trim() || this.question === this.autoQuestion) {
        this.question = this.autoQuestion = e.title;
        this.questionText.setValue(e.title);
      }
      if (!this.resolves || this.resolves === this.autoResolves) {
        this.resolves = this.autoResolves = e.endDate ?? "";
        this.resolvesInput.value = this.resolves;
      }
      this.renderPicker();
      this.syncOptions();
      return e;
    } catch (err) {
      const had = !!this.event;
      this.event = null;
      this.picks = [];
      this.renderPicker();
      if (had) this.freeOptions();
      this.renderInfo((err as Error).message, true);
      return null;
    }
  }

  private async doLookup(): Promise<MarketInfo | null> {
    const parsed = parseMarketInput(this.marketInput);
    if (typeof parsed === "string") { this.renderInfo(parsed, true); return null; }
    const spec: MarketSpec = { ...parsed, outcome: parsed.provider === "polymarket" ? this.outcome : undefined };
    this.renderInfo("Looking up…");
    try {
      const info = await lookup(spec, this.host.kalshiBase());
      this.info = info;
      this.infoAt = Date.now();
      this.renderInfo();
      if (!this.question.trim() || this.question === this.autoQuestion) {
        this.question = this.autoQuestion = info.title;
        this.questionText.setValue(info.title);
      }
      if (!this.resolves || this.resolves === this.autoResolves) {
        this.resolves = this.autoResolves = info.endDate ?? "";
        this.resolvesInput.value = this.resolves;
      }
      if (info.outcomes && info.outcomes.length > 1) {
        const current = Array.from(this.outcomeDrop.selectEl.options, (o) => o.value);
        if (current.join("\u0000") !== info.outcomes.join("\u0000")) {
          this.outcomeDrop.selectEl.empty();
          for (const o of info.outcomes) this.outcomeDrop.addOption(o, o);
        }
        this.outcomeDrop.setValue(info.spec.outcome ?? info.outcomes[0]);
        this.outcomeSetting.settingEl.show();
      } else {
        this.outcomeSetting.settingEl.hide();
      }
      return info;
    } catch (e) {
      this.info = null;
      this.renderInfo((e as Error).message, true);
      return null;
    }
  }

  private async submitMulti() {
    if (!this.question.trim()) { this.errorEl.setText("Enter the question."); return; }
    const linked = !!this.marketInput.trim();
    if (linked && !this.event) { this.errorEl.setText("Look up the event first, or clear the market field."); return; }
    const first = parseMultiInput(this.options?.rows ?? []);
    if (typeof first === "string") { this.errorEl.setText(first); return; }
    this.createBtn.setDisabled(true);
    try {
      let ev: MarketEvent | null = null;
      if (linked) {
        // Re-read the prices at the moment of committing so the pair is simultaneous.
        ev = this.event && Date.now() - this.eventAt < LOOKUP_FRESH_MS ? this.event : await this.doEventLookup();
        if (!ev) { this.errorEl.setText("Couldn't read the event. Fix it or clear the market field."); return; }
      }
      const built = ev ? eventOptions(ev, this.picks) : undefined;
      if (typeof built === "string") { this.errorEl.setText(built); return; }
      const parsed = parseMultiInput(this.options?.rows ?? []);
      if (typeof parsed === "string") { this.errorEl.setText(parsed); return; }
      if (built && parsed.options.join("\u0000") !== built.options.join("\u0000")) {
        this.errorEl.setText("The event's answers changed. Check the options and save again.");
        return;
      }
      const ms = ev && built ? marketProbs(ev, built.optionMarkets) : undefined;
      const file = await createForecast(this.app, this.host.folder(), {
        question: this.question.trim(), forecast: Math.max(...parsed.probs), options: parsed.options, probs: parsed.probs,
        ...(ev && built ? { market: ev.spec, optionMarkets: built.optionMarkets, marketProbs: ms, blind: this.blind() } : {}),
        resolves: this.resolves || undefined, topic: this.topic || undefined, reasoning: this.reasoning,
      });
      this.close();
      await this.app.workspace.getLeaf(false).openFile(file);
      new Notice(savedMultiMessage(parsed.options, ms, this.blind()), ms ? 8000 : undefined);
    } catch (e) {
      this.errorEl.setText((e as Error).message);
    } finally {
      this.createBtn.setDisabled(false);
    }
  }

  private async submit() {
    this.errorEl.setText("");
    if (this.multi) return this.submitMulti();
    const p = parseForecastInput(this.pInput);
    if (p === undefined || p <= 0 || p >= 1) { this.errorEl.setText("Enter a probability between 1% and 99%, or odds like 3:1."); return; }
    if (!this.question.trim()) { this.errorEl.setText("Enter the question."); return; }
    this.createBtn.setDisabled(true);
    try {
      let info: MarketInfo | null = null;
      if (this.marketInput.trim()) {
        // Re-read the price at the moment of committing so the pair is simultaneous.
        info = this.info && Date.now() - this.infoAt < LOOKUP_FRESH_MS ? this.info : await this.doLookup();
        if (!info) { this.errorEl.setText("Couldn't read the market. Fix it or clear the market field."); return; }
      }
      const file = await createForecast(this.app, this.host.folder(), {
        question: this.question.trim(),
        forecast: p,
        market: info?.spec,
        marketP: info?.p,
        resolves: this.resolves || undefined,
        topic: this.topic || undefined,
        reasoning: this.reasoning,
        blind: this.blind(),
      });
      this.close();
      await this.app.workspace.getLeaf(false).openFile(file);
      new Notice(savedMessage(p, info?.p, this.blind()), 8000);
    } catch (e) {
      this.errorEl.setText((e as Error).message);
    } finally {
      this.createBtn.setDisabled(false);
    }
  }

  onClose() { this.contentEl.empty(); }
}

/** A probability field that also takes odds, showing what odds work out to ("= 75%") as you type. */
export function probabilitySetting(el: HTMLElement, name: string, desc: string, placeholder: string, onChange: (v: string) => void): Setting {
  const s = new Setting(el).setName(name).setDesc(desc);
  let hint!: HTMLElement;
  s.addText((t) => {
    t.setPlaceholder(placeholder).onChange((v) => { onChange(v); hint.setText(oddsHint(v)); });
    t.inputEl.addClass("fj-narrow");
  });
  hint = s.controlEl.createSpan({ cls: "fj-odds-hint" });
  s.controlEl.prepend(hint);
  return s;
}

/** A "Resolves on" date input, filled with the current date; empty means no date. */
export function resolvesField(el: HTMLElement, current: string | undefined, onChange: (v: string) => void): HTMLInputElement {
  let input!: HTMLInputElement;
  new Setting(el).setName("Resolves on").setDesc("When you expect to know the answer. Clear it if you don't know.").then((s) => {
    input = s.controlEl.createEl("input", { type: "date" });
    input.value = current ?? "";
    input.addEventListener("change", () => onChange(input.value));
  });
  return input;
}

export class UpdateForecastModal extends Modal {
  private pInput = "";
  private note = "";
  private resolves: string;

  constructor(private host: JournalHost, private file: TFile, private f: Forecast) { super(host.app); this.resolves = f.resolves ?? ""; }

  /** Saves a changed resolve date; returns false (after showing why) if it isn't a date. */
  private async saveResolves(err: HTMLElement): Promise<boolean> {
    try { await setResolves(this.app, this.file, this.resolves); return true; }
    catch (e) { err.setText((e as Error).message); return false; }
  }

  onOpen() {
    const { contentEl } = this;
    this.setTitle("Update forecast");
    contentEl.addClass("fj-modal");
    contentEl.createEl("p", { text: this.f.question, cls: "fj-q" });
    if (this.f.options && this.f.probs) { this.openMulti(this.f.options, this.f.probs); return; }
    contentEl.createEl("p", {
      cls: "fj-muted",
      text: `Currently ${fmtPct(this.f.forecast, 1)}${this.f.marketP !== undefined ? ` (market was ${fmtPct(this.f.marketP, 1)} then)` : ""}.`,
    });
    const pSetting = probabilitySetting(contentEl, "New probability", "e.g. 40%, or odds: 3:2, 2 in 5, +150.", "e.g. 40%", (v) => (this.pInput = v));
    window.setTimeout(() => pSetting.controlEl.querySelector("input")?.focus(), 0);
    new Setting(contentEl).setName("What changed?").addText((t) => {
      t.onChange((v) => (this.note = v));
      t.inputEl.addClass("fj-wide");
    });
    resolvesField(contentEl, this.f.resolves, (v) => (this.resolves = v));
    const err = contentEl.createDiv({ cls: "fj-error" });
    new Setting(contentEl).addButton((b) => b.setButtonText("Save update").setCta().onClick(async () => {
      const p = parseForecastInput(this.pInput);
      if (p === undefined || p <= 0 || p >= 1) { err.setText("Enter a probability between 1% and 99%, or odds like 3:1."); return; }
      b.setDisabled(true);
      let marketP: number | undefined;
      if (this.f.market) {
        try { marketP = (await lookup(this.f.market, this.host.kalshiBase())).p; }
        catch (e) { err.setText(`Couldn't read the market (${(e as Error).message}). Try again.`); b.setDisabled(false); return; }
      }
      if (!(await this.saveResolves(err))) { b.setDisabled(false); return; }
      await updateForecast(this.app, this.file, p, marketP, this.note.trim() || undefined);
      new Notice(`Forecast updated to ${fmtPct(p)}`);
      this.close();
    }));
  }

  private openMulti(options: string[], probs: number[]) {
    const { contentEl } = this;
    contentEl.createEl("p", { cls: "fj-muted", text: "Your new probability for each option:" });
    const editor = new OptionsEditor(contentEl.createDiv(), options.map((name, i) => ({ name, p: String(Math.round(probs[i] * 1000) / 10) })), true);
    new Setting(contentEl).setName("What changed?").addText((t) => {
      t.onChange((v) => (this.note = v));
      t.inputEl.addClass("fj-wide");
    });
    resolvesField(contentEl, this.f.resolves, (v) => (this.resolves = v));
    const err = contentEl.createDiv({ cls: "fj-error" });
    new Setting(contentEl).addButton((b) => b.setButtonText("Save update").setCta().onClick(async () => {
      const parsed = parseMultiInput(editor.rows);
      if (typeof parsed === "string") { err.setText(parsed); return; }
      b.setDisabled(true);
      // Linked to an event: read the market's probabilities now, so the pair is simultaneous.
      let ms: number[] | undefined;
      if (this.f.market && this.f.optionMarkets) {
        try { ms = marketProbs(await lookupEvent(this.f.market, this.host.kalshiBase()), this.f.optionMarkets); }
        catch (e) { err.setText(`Couldn't read the market (${(e as Error).message}). Try again.`); b.setDisabled(false); return; }
      }
      if (!(await this.saveResolves(err))) { b.setDisabled(false); return; }
      try {
        await updateMulti(this.app, this.file, parsed.probs, this.note.trim() || undefined, ms);
        new Notice(savedMultiMessage(options, ms).replace("Forecast saved", "Forecast updated"));
        this.close();
      } catch (e) { err.setText((e as Error).message); b.setDisabled(false); }
    }));
  }

  onClose() { this.contentEl.empty(); }
}

/** Change only the resolve date, without making a new forecast. */
export class ResolveDateModal extends Modal {
  private resolves: string;

  constructor(host: JournalHost, private file: TFile, private f: { question: string; resolves?: string }, private onSaved?: () => void) {
    super(host.app);
    this.resolves = f.resolves ?? "";
  }

  onOpen() {
    const { contentEl } = this;
    this.setTitle("Change resolve date");
    contentEl.addClass("fj-modal");
    contentEl.createEl("p", { text: this.f.question, cls: "fj-q" });
    const input = resolvesField(contentEl, this.f.resolves, (v) => (this.resolves = v));
    window.setTimeout(() => input.focus(), 0);
    const err = contentEl.createDiv({ cls: "fj-error" });
    new Setting(contentEl).addButton((b) => b.setButtonText("Save").setCta().onClick(async () => {
      b.setDisabled(true);
      try {
        const changed = await setResolves(this.app, this.file, this.resolves);
        new Notice(!changed ? "Resolve date unchanged" : this.resolves ? `Resolves on ${this.resolves}` : "Resolve date cleared");
        this.onSaved?.();
        this.close();
      } catch (e) { err.setText((e as Error).message); b.setDisabled(false); }
    }));
  }

  onClose() { this.contentEl.empty(); }
}

export class ResolveForecastModal extends Modal {
  constructor(private host: JournalHost, private file: TFile, private f: Forecast) { super(host.app); }

  onOpen() {
    const { contentEl } = this;
    this.setTitle("Resolve forecast");
    contentEl.addClass("fj-modal");
    contentEl.createEl("p", { text: this.f.question, cls: "fj-q" });
    if (this.f.options) {
      const pick = async (w: number | "void", source = "manual") => {
        await resolveMulti(this.app, this.file, w, source);
        new Notice(`Resolved ${w === "void" ? "VOID" : this.f.options![w]}`);
        this.close();
      };
      if (this.f.market && this.f.optionMarkets) {
        const marketEl = contentEl.createDiv({ cls: "fj-info", text: "Checking the market…" });
        const spec = this.f.market, ids = this.f.optionMarkets, options = this.f.options;
        lookupEvent(spec, this.host.kalshiBase()).then((e) => {
          const r = eventResolution(e, ids);
          marketEl.empty();
          if (!r) { marketEl.setText("The event hasn't resolved yet. You can still resolve manually."); return; }
          const w = "winner" in r ? r.winner : "void";
          marketEl.setText(`The event resolved: ${w === "void" ? "VOID" : options[w]}. `);
          new ButtonComponent(marketEl).setButtonText("Use market result").setCta().onClick(() => void pick(w, spec.provider));
        }).catch((e) => marketEl.setText(`Couldn't check the market: ${(e as Error).message}`));
      }
      const s = new Setting(contentEl).setClass("fj-stack").setName("Which happened?");
      this.f.options.forEach((o, i) => {
        s.addButton((b) => { b.setButtonText(o).onClick(() => void pick(i)); });
      });
      new Setting(contentEl).addButton((b) => b.setButtonText("Void").setTooltip("Question was cancelled or ambiguous: excluded from scores")
        .onClick(() => void pick("void")));
      return;
    }
    const marketEl = contentEl.createDiv({ cls: "fj-info" });

    const done = async (r: "yes" | "no" | "void", source: string) => {
      await resolveForecast(this.app, this.file, r, source);
      new Notice(`Resolved ${r.toUpperCase()}`);
      this.close();
    };

    if (this.f.market) {
      marketEl.setText("Checking the market…");
      const spec = this.f.market;
      checkResolution(spec, this.host.kalshiBase()).then((r) => {
        marketEl.empty();
        if (!r) { marketEl.setText("The market hasn't resolved yet. You can still resolve manually."); return; }
        marketEl.setText(`The market resolved ${r.result.toUpperCase()}. `);
        new ButtonComponent(marketEl).setButtonText(`Use market result`).setCta()
          .onClick(() => void done(r.result, spec.provider));
      }).catch((e) => marketEl.setText(`Couldn't check the market: ${(e as Error).message}`));
    }

    new Setting(contentEl).setName("Resolve manually")
      .addButton((b) => b.setButtonText("Yes").onClick(() => void done("yes", "manual")))
      .addButton((b) => b.setButtonText("No").onClick(() => void done("no", "manual")))
      .addButton((b) => b.setButtonText("Void").setTooltip("Question was cancelled or ambiguous: excluded from scores")
        .onClick(() => void done("void", "manual")));
  }

  onClose() { this.contentEl.empty(); }
}

/** Import forecasts from a Fatebook or PredictionBook export file. */
export class ImportModal extends Modal {
  private text = "";
  private result: ImportResult | null = null;
  private who: string | undefined;

  constructor(private host: JournalHost, private done: () => void) { super(host.app); }

  onOpen() {
    const { contentEl } = this;
    this.setTitle("Import forecasts");
    contentEl.addClass("fj-modal");
    contentEl.createEl("p", {
      cls: "fj-muted",
      text: "From Fatebook: the CSV from \"Export all your predictions\" in its menu. From PredictionBook: a JSON file saved from its API, or \"mine.csv\". Yes/no and Fatebook multiple-choice questions; each becomes a forecast note. Importing the same file again skips what's already here.",
    });
    const input = contentEl.createEl("input", { type: "file", attr: { accept: ".csv,.json,text/csv,application/json" } });
    const whoEl = contentEl.createDiv();
    const info = contentEl.createDiv({ cls: "fj-info" });
    const err = contentEl.createDiv({ cls: "fj-error" });
    let btn!: ButtonComponent;
    new Setting(contentEl).addButton((b) => {
      btn = b.setButtonText("Import").setCta().setDisabled(true).onClick(async () => {
        if (!this.result?.forecasts.length) return;
        btn.setDisabled(true);
        const r = await importForecasts(this.app, this.host.folder(), this.result.forecasts);
        new Notice(`Imported ${r.created} forecast${r.created === 1 ? "" : "s"}${r.existing ? `; ${r.existing} were already imported` : ""}.`);
        this.done();
        this.close();
      });
    });

    const parse = () => {
      err.setText(""); info.setText(""); this.result = null;
      try {
        this.result = parseImport(this.text, this.who);
        info.setText(describeImport(this.result));
      } catch (e) {
        err.setText(e instanceof ImportError ? e.message : `Couldn't read the file: ${(e as Error).message}`);
      }
      btn.setDisabled(!this.result?.forecasts.length);
    };

    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      this.text = await file.text();
      this.who = undefined;
      parse();
      whoEl.empty();
      const names = this.result?.forecasters ?? [];
      if (names.length > 1) {
        this.who = names[0];
        new Setting(whoEl).setName("Which forecaster are you?").setDesc("The export has everyone's forecasts on questions you can see.")
          .addDropdown((d) => {
            for (const n of names) d.addOption(n, n);
            d.setValue(names[0]).onChange((v) => { this.who = v; parse(); });
          });
      }
    };
  }

  onClose() { this.contentEl.empty(); }
}
