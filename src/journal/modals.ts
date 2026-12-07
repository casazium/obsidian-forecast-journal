import { App, ButtonComponent, DropdownComponent, Modal, Notice, Setting, TFile, TextComponent } from "obsidian";
import { MarketSpec } from "../types";
import { MarketInfo, checkResolution, lookup, parseMarketInput } from "./markets";
import { Forecast, fmtPct, parseProbability } from "./schema";
import { createForecast, importForecasts, resolveForecast, updateForecast } from "./store";
import { ImportError, ImportResult, describeImport, parseImport } from "./importers";

export interface JournalHost {
  app: App;
  kalshiBase(): string;
  folder(): string;
}

const LOOKUP_FRESH_MS = 60_000;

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

  constructor(private host: JournalHost, prefillMarket?: string) {
    super(host.app);
    if (prefillMarket) this.marketInput = prefillMarket;
  }

  onOpen() {
    const { contentEl } = this;
    this.setTitle("New forecast");
    contentEl.addClass("fj-modal");

    new Setting(contentEl)
      .setClass("fj-stack")
      .setName("Market (optional)")
      .setDesc("kalshi:TICKER, polymarket:slug, or a polymarket.com link. Its price is saved next to yours so you can be scored against it.")
      .addText((t) => {
        t.setPlaceholder("polymarket:will-…").setValue(this.marketInput).onChange((v) => { this.marketInput = v; this.info = null; this.outcome = undefined; this.renderInfo(); });
        t.inputEl.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); void this.doLookup(); } });
        t.inputEl.addClass("fj-wide");
      })
      .addButton((b) => b.setButtonText("Look up").onClick(() => void this.doLookup()));
    this.infoEl = contentEl.createDiv({ cls: "fj-info" });

    this.outcomeSetting = new Setting(contentEl).setName("Outcome").setDesc("Which side your probability is for.")
      .addDropdown((d) => { this.outcomeDrop = d; d.onChange((v) => { this.outcome = v; void this.doLookup(); }); });
    this.outcomeSetting.settingEl.hide();

    new Setting(contentEl).setName("Question").addText((t) => {
      this.questionText = t;
      t.setPlaceholder("Will … by …?").onChange((v) => (this.question = v));
      t.inputEl.addClass("fj-wide");
    });

    new Setting(contentEl).setName("Your probability").setDesc("Chance it resolves YES, e.g. 35 or 35%.")
      .addText((t) => {
        t.setPlaceholder("35%").onChange((v) => (this.pInput = v));
        t.inputEl.addClass("fj-narrow");
      });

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

  private renderInfo(msg?: string, isError = false) {
    this.infoEl.empty();
    this.infoEl.toggleClass("fj-error", isError);
    if (msg) { this.infoEl.setText(msg); return; }
    const i = this.info;
    if (!i) return;
    const prov = i.spec.provider === "kalshi" ? "Kalshi" : "Polymarket";
    const side = i.spec.outcome ? ` (${i.spec.outcome})` : "";
    this.infoEl.setText(`${prov}: ${i.title}${side} · market now ${fmtPct(i.p, 1)}${i.endDate ? ` · ends ${i.endDate}` : ""}`);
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

  private async submit() {
    this.errorEl.setText("");
    const p = parseProbability(this.pInput);
    if (p === undefined || p <= 0 || p >= 1) { this.errorEl.setText("Enter a probability between 1% and 99%."); return; }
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
      });
      this.close();
      await this.app.workspace.getLeaf(false).openFile(file);
      new Notice(`Forecast saved: ${fmtPct(p)}${info?.p !== undefined ? ` (market ${fmtPct(info.p)})` : ""}`);
    } catch (e) {
      this.errorEl.setText((e as Error).message);
    } finally {
      this.createBtn.setDisabled(false);
    }
  }

  onClose() { this.contentEl.empty(); }
}

export class UpdateForecastModal extends Modal {
  private pInput = "";
  private note = "";

  constructor(private host: JournalHost, private file: TFile, private f: Forecast) { super(host.app); }

  onOpen() {
    const { contentEl } = this;
    this.setTitle("Update forecast");
    contentEl.addClass("fj-modal");
    contentEl.createEl("p", { text: this.f.question, cls: "fj-q" });
    contentEl.createEl("p", {
      cls: "fj-muted",
      text: `Currently ${fmtPct(this.f.forecast, 1)}${this.f.marketP !== undefined ? ` (market was ${fmtPct(this.f.marketP, 1)} then)` : ""}.`,
    });
    new Setting(contentEl).setName("New probability").addText((t) => {
      t.setPlaceholder("e.g. 40%").onChange((v) => (this.pInput = v));
      t.inputEl.addClass("fj-narrow");
      window.setTimeout(() => t.inputEl.focus(), 0);
    });
    new Setting(contentEl).setName("What changed?").addText((t) => {
      t.onChange((v) => (this.note = v));
      t.inputEl.addClass("fj-wide");
    });
    const err = contentEl.createDiv({ cls: "fj-error" });
    new Setting(contentEl).addButton((b) => b.setButtonText("Save update").setCta().onClick(async () => {
      const p = parseProbability(this.pInput);
      if (p === undefined || p <= 0 || p >= 1) { err.setText("Enter a probability between 1% and 99%."); return; }
      b.setDisabled(true);
      let marketP: number | undefined;
      if (this.f.market) {
        try { marketP = (await lookup(this.f.market, this.host.kalshiBase())).p; }
        catch (e) { err.setText(`Couldn't read the market (${(e as Error).message}). Try again.`); b.setDisabled(false); return; }
      }
      await updateForecast(this.app, this.file, p, marketP, this.note.trim() || undefined);
      new Notice(`Forecast updated to ${fmtPct(p)}`);
      this.close();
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
      text: "From Fatebook: the CSV from \"Export all your predictions\" in its menu. From PredictionBook: a JSON file saved from its API, or \"mine.csv\". Yes/no questions only; each becomes a forecast note. Importing the same file again skips what's already here.",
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
