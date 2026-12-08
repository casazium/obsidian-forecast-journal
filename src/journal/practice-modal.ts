import { App, Modal, Setting } from "obsidian";
import { probabilitySetting } from "./modals";
import {
  PracticeChange, PracticeQuestion, PracticeRecord, QuestionDetail, askedLine, fetchDetail, fetchQuestion, marketBefore, practiceStats, revealLines, statsLine,
} from "./practice";
import { yesNoTrendLine } from "./practice-history";
import { PRACTICE_TOPICS, answerTopics, normalizeTopic } from "./practice-topics";
import { parseForecastInput, fmtPct } from "./schema";
import { SPARSE_BIN } from "./scoring";

export interface PracticeHost {
  app: App;
  practice(): PracticeRecord[];
  /** Ids of questions you skipped, so they don't come up again. */
  practiceSkipped(): string[];
  savePractice(change: PracticeChange): Promise<void>;
  /** The topic chosen to practice on ("any" for all). */
  practiceTopic(): string;
  setPracticeTopic(topic: string): Promise<void>;
}

/** A Topic dropdown: any topic, or one of the practice topics. */
export function topicSetting(el: HTMLElement, value: string, onChange: (topic: string) => void): Setting {
  return new Setting(el).setName("Topic").setClass("fj-practice-topic").addDropdown((d) => {
    d.addOption("any", "Any topic");
    for (const t of PRACTICE_TOPICS) d.addOption(t.id, t.label);
    d.setValue(normalizeTopic(value)).onChange(onChange);
  });
}

/** Forecast a resolved Manifold question, then see how you did. Kept out of your real stats. */
export class PracticeModal extends Modal {
  private gen = 0;

  constructor(private host: PracticeHost) { super(host.app); }

  onOpen() {
    this.setTitle("Practice forecast");
    this.contentEl.addClass("fj-modal");
    void this.next();
  }

  onClose() { this.gen++; this.contentEl.empty(); }

  private seen(): Set<string> {
    return new Set([...this.host.practice().map((r) => r.id), ...this.host.practiceSkipped()]);
  }

  private topic(): string { return normalizeTopic(this.host.practiceTopic()); }

  private header(el: HTMLElement) {
    topicSetting(el, this.topic(), (t) => {
      // A new choice: drop the question shown and find one on that topic.
      void this.host.setPracticeTopic(t).then(() => this.next(), () => this.next());
    });
    el.createDiv({ cls: "fj-muted fj-practice-stats", text: statsLine(practiceStats(this.host.practice())) });
    const trend = yesNoTrendLine(this.host.practice());
    if (trend) el.createDiv({ cls: "fj-muted fj-practice-stats", text: trend });
  }

  private async next() {
    const gen = ++this.gen;
    const el = this.contentEl;
    el.empty();
    this.header(el);
    el.createEl("p", { cls: "fj-muted", text: "Finding a resolved question on Manifold…" });
    let q: PracticeQuestion;
    try {
      q = await fetchQuestion(this.seen(), Math.random, this.topic());
    } catch (e) {
      if (gen !== this.gen) return;
      el.empty();
      this.header(el);
      el.createDiv({ cls: "fj-error", text: (e as Error).message });
      new Setting(el).addButton((b) => b.setButtonText("Try again").setCta().onClick(() => void this.next()));
      return;
    }
    if (gen !== this.gen) return;
    this.ask(q);
  }

  private ask(q: PracticeQuestion) {
    const gen = this.gen;
    const el = this.contentEl;
    el.empty();
    this.header(el);
    // Fetch the benchmark now so the reveal is instant; a failure just means no comparison. The
    // detail (description and topics) too; without it, the answer is recorded under the topic chosen.
    const market = marketBefore(q).catch(() => undefined);
    const topic = this.topic();
    let detail: Promise<QuestionDetail | undefined> = fetchDetail(q.id).catch(() => undefined);
    el.createEl("p", { cls: "fj-q", text: q.question });
    el.createDiv({ cls: "fj-muted", text: `${askedLine(q)} ${q.bettors} traders.` });

    const details = el.createEl("details", { cls: "fj-practice-desc" });
    details.createEl("summary", { text: "Description (may give the answer away)" });
    const body = details.createDiv({ cls: "fj-muted", text: "Loading…" });
    let loaded = false;
    details.addEventListener("toggle", () => {
      if (!details.open || loaded) return;
      loaded = true;
      void detail.then((d) => {
        if (d) { body.setText(d.description || "No description."); return; }
        // Failed: try again now, and on the next open if that fails too.
        detail = fetchDetail(q.id).catch(() => undefined);
        void detail.then((again) => {
          if (again) body.setText(again.description || "No description.");
          else { loaded = false; body.setText("Couldn't load it. Close and open this again to retry."); }
        });
      });
    });

    let input = "";
    const pSetting = probabilitySetting(el, "Your probability", "Chance it resolved YES, e.g. 35%, or odds: 3:1, 1 in 4, +150.", "35%", (v) => (input = v));
    const inputEl = pSetting.controlEl.querySelector("input");
    window.setTimeout(() => inputEl?.focus(), 0);
    const err = el.createDiv({ cls: "fj-error" });

    let busy = false;
    const submit = async () => {
      if (busy) return;
      const p = parseForecastInput(input);
      if (p === undefined || p <= 0 || p >= 1) { err.setText("Enter a probability between 1% and 99%, or odds like 3:1."); return; }
      busy = true;
      const [marketP, d] = await Promise.all([market, detail]);
      if (gen !== this.gen) return;
      const topics = answerTopics(d?.topics ?? [], topic);
      const record: PracticeRecord = {
        id: q.id, question: q.question, p, yes: q.yes, at: Date.now(), ...(q.url ? { url: q.url } : {}),
        ...(marketP !== undefined ? { marketP } : {}), ...(topics.length ? { topics } : {}),
      };
      try { await this.host.savePractice({ record }); } catch (e) { err.setText((e as Error).message); busy = false; return; }
      this.reveal(q, p, marketP);
    };
    inputEl?.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); void submit(); } });

    new Setting(el)
      .addButton((b) => b.setButtonText("Skip").setTooltip("Skip this one (for good), e.g. if you already know the answer").onClick(async () => {
        b.setDisabled(true);
        await this.host.savePractice({ skipped: q.id }).catch(() => undefined);
        void this.next();
      }))
      .addButton((b) => b.setButtonText("Submit").setCta().onClick(() => void submit()));
  }

  private reveal(q: PracticeQuestion, p: number, marketP: number | undefined) {
    const el = this.contentEl;
    el.empty();
    this.header(el);
    el.createEl("p", { cls: "fj-q", text: q.question });
    const box = el.createDiv({ cls: `fj-practice-reveal ${q.yes ? "fj-yes" : "fj-no"}` });
    for (const line of revealLines(q, p, marketP)) box.createDiv({ text: line });
    if (q.url) el.createEl("a", { text: "See it on Manifold", href: q.url, cls: "external-link" });
    this.calibration(el);
    new Setting(el)
      .addButton((b) => b.setButtonText("Done").onClick(() => this.close()))
      .addButton((b) => { b.setButtonText("Next question").setCta().onClick(() => void this.next()); window.setTimeout(() => b.buttonEl.focus(), 0); });
  }

  private calibration(el: HTMLElement) {
    const s = practiceStats(this.host.practice());
    if (s.n < SPARSE_BIN) return;
    el.createEl("h4", { text: "Practice calibration" });
    const table = el.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
    const hr = table.createEl("thead").createEl("tr");
    for (const h of ["You said", "Count", "Avg", "Happened", "Plausible range"]) hr.createEl("th", { text: h });
    const tb = table.createEl("tbody");
    for (const bin of s.bins) {
      const tr = tb.createEl("tr", { cls: bin.n < SPARSE_BIN ? "fj-sparse" : "" });
      tr.createEl("td", { text: `${Math.round(bin.lo * 100)}–${Math.round(bin.hi * 100)}%`, cls: "fj-num" });
      tr.createEl("td", { text: String(bin.n), cls: "fj-num" });
      tr.createEl("td", { text: fmtPct(bin.meanForecast), cls: "fj-num" });
      tr.createEl("td", { text: fmtPct(bin.hitRate), cls: "fj-num" });
      tr.createEl("td", { text: `${fmtPct(bin.ciLo)}–${fmtPct(bin.ciHi)}`, cls: "fj-num" });
    }
  }
}
