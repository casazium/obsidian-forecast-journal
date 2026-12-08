import { App, Modal, Setting } from "obsidian";
import { PROVIDER_NAME } from "../types";
import { DATES_DESC, POINTS_DESC, PointsEditor } from "./numeric-modal";
import { PracticeChange } from "./practice";
import { rangeTrendLine } from "./practice-history";
import { topicSetting } from "./practice-modal";
import { PracticeFilter, RANGE_KINDS, RangeKindFilter, normalizeKind, normalizeTopic } from "./practice-topics";
import {
  RangePick, RangePracticeChange, RangePracticeRecord, RangePracticeStats, eventUrl, fetchRangeQuestion, minDateIso, practicePoints, rangeAskedLine,
  rangePracticeStats, rangeRecord, rangeRevealLines, rangeStatsLine, scoreRangePractice,
} from "./practice-ranges";

export interface RangePracticeHost {
  app: App;
  kalshiBase(): string;
  rangePractice(): RangePracticeRecord[];
  /** Ids skipped in either kind of practice, so they don't come up again. */
  practiceSkipped(): string[];
  saveRangePractice(change: RangePracticeChange): Promise<void>;
  savePractice(change: PracticeChange): Promise<void>;
  /** The topic and kind chosen to practice on. */
  rangeFilter(): PracticeFilter;
  setRangeFilter(filter: PracticeFilter): Promise<void>;
}

/** Bins of where answers fell in your ranges, as the reveal's table labels them. */
const PIT_LABELS = ["Below your 20% point", "20–40%", "40–60% (middle)", "60–80%", "Above your 80% point"];

/**
 * Forecast a settled number or date question as of a week before its answer was known, then see how you
 * did against the market then. Kept out of your real stats.
 */
export class RangePracticeModal extends Modal {
  private gen = 0;
  /** Events looked at this session that couldn't be used, so they aren't looked up again. */
  private tried = new Set<string>();
  /** The next question, fetched while you answer this one. */
  private upcoming: Promise<RangePick> | null = null;

  constructor(private host: RangePracticeHost) { super(host.app); }

  onOpen() {
    this.setTitle("Practice: numbers and dates");
    this.contentEl.addClass("fj-modal");
    void this.next();
  }

  onClose() { this.gen++; this.upcoming = null; this.contentEl.empty(); }

  private seen(): Set<string> {
    return new Set([...this.host.rangePractice().map((r) => r.id), ...this.host.practiceSkipped()]);
  }

  private stats(): RangePracticeStats { return rangePracticeStats(this.host.rangePractice()); }

  private filter(): PracticeFilter {
    const f = this.host.rangeFilter();
    return { topic: normalizeTopic(f?.topic), kind: normalizeKind(f?.kind) };
  }

  /** A new choice: drop the question shown (and the one found ahead) and find one that fits. */
  private choose(change: Partial<PracticeFilter>) {
    this.upcoming = null;
    void this.host.setRangeFilter({ ...this.filter(), ...change }).then(() => this.next(), () => this.next());
  }

  private header(el: HTMLElement) {
    const f = this.filter();
    topicSetting(el, f.topic, (topic) => this.choose({ topic }));
    new Setting(el).setName("Kind").setClass("fj-practice-topic").addDropdown((d) => {
      for (const k of RANGE_KINDS) d.addOption(k.id, k.label);
      d.setValue(f.kind).onChange((v) => this.choose({ kind: v as RangeKindFilter }));
    });
    el.createDiv({ cls: "fj-muted fj-practice-stats", text: rangeStatsLine(this.stats()) });
    const trend = rangeTrendLine(this.host.rangePractice());
    if (trend) el.createDiv({ cls: "fj-muted fj-practice-stats", text: trend });
  }

  private fetch(seen: Set<string> = this.seen()): Promise<RangePick> {
    return fetchRangeQuestion(seen, this.host.kalshiBase(), this.tried, Math.random, Date.now(), this.filter());
  }

  private async next() {
    const gen = ++this.gen;
    const el = this.contentEl;
    el.empty();
    this.header(el);
    el.createEl("p", { cls: "fj-muted", text: "Finding a settled question and reading the market's prices from back then (this can take a few seconds)…" });
    let pick: RangePick;
    try {
      const pending = this.upcoming;
      this.upcoming = null;
      pick = pending ? await pending.catch(() => this.fetch()) : await this.fetch();
      // Answered or skipped in the meantime (another window): find another.
      if (this.seen().has(pick.q.id)) pick = await this.fetch();
    } catch (e) {
      if (gen !== this.gen) return;
      el.empty();
      this.header(el);
      el.createDiv({ cls: "fj-error", text: (e as Error).message });
      new Setting(el).addButton((b) => b.setButtonText("Try again").setCta().onClick(() => void this.next()));
      return;
    }
    if (gen !== this.gen) return;
    this.ask(pick);
  }

  private ask(pick: RangePick) {
    const { q, reading, topics } = pick;
    const gen = this.gen;
    const el = this.contentEl;
    el.empty();
    this.header(el);
    // Look for the next one now, so it's ready when you are (a failure just means looking again then).
    const seen = this.seen();
    seen.add(q.id);
    this.upcoming = this.fetch(seen);
    this.upcoming.catch(() => undefined);

    el.createEl("p", { cls: "fj-q", text: q.src.title });
    el.createDiv({ cls: "fj-muted", text: `${PROVIDER_NAME[q.src.spec.provider]} ${q.kind === "date" ? "date ladder" : "event"}. ${rangeAskedLine(q)}` });
    el.createDiv({ cls: "fj-muted fj-practice-desc", text: q.kind === "date" ? DATES_DESC : POINTS_DESC });

    const points = new PointsEditor(el.createDiv(), ["", "", ""], () => err.setText(""), q.kind === "date" ? { min: minDateIso(q) } : undefined);
    const err = el.createDiv({ cls: "fj-error" });
    window.setTimeout(() => el.querySelector<HTMLInputElement>(".fj-point input")?.focus(), 0);

    let busy = false;
    const submit = async () => {
      if (busy) return;
      const qs = practicePoints(q, points.values);
      if (typeof qs === "string") { err.setText(qs); return; }
      busy = true;
      const record = rangeRecord(q, qs, reading, Date.now(), topics);
      try { await this.host.saveRangePractice({ record }); } catch (e) { err.setText((e as Error).message); busy = false; return; }
      if (gen !== this.gen) return;
      this.reveal(record);
    };
    el.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") { e.preventDefault(); void submit(); } });

    new Setting(el)
      .addButton((b) => b.setButtonText("Skip").setTooltip("Skip this one (for good), e.g. if you already know the answer").onClick(async () => {
        b.setDisabled(true);
        await this.host.savePractice({ skipped: q.id }).catch(() => undefined);
        void this.next();
      }))
      .addButton((b) => b.setButtonText("Submit").setCta().onClick(() => void submit()));
  }

  private reveal(r: RangePracticeRecord) {
    const el = this.contentEl;
    el.empty();
    this.header(el);
    el.createEl("p", { cls: "fj-q", text: r.title });
    const held = scoreRangePractice(r).in80;
    const box = el.createDiv({ cls: `fj-practice-reveal${held === undefined ? "" : held ? " fj-yes" : " fj-no"}` });
    for (const line of rangeRevealLines(r)) box.createDiv({ text: line });
    const url = eventUrl(r);
    if (url) el.createEl("a", { text: `See it on ${r.id.startsWith("kalshi:") ? "Kalshi" : "Polymarket"}`, href: url, cls: "external-link" });
    this.whereAnswersFell(el);
    new Setting(el)
      .addButton((b) => b.setButtonText("Done").onClick(() => this.close()))
      .addButton((b) => { b.setButtonText("Next question").setCta().onClick(() => void this.next()); window.setTimeout(() => b.buttonEl.focus(), 0); });
  }

  /** After a few answers: where they fell within your ranges (even across the five is well calibrated). */
  private whereAnswersFell(el: HTMLElement) {
    const s = this.stats();
    const n = s.pitBins.reduce((a, b) => a + b, 0);
    if (n < 5) return;
    el.createEl("h4", { text: "Where answers fell in your ranges" });
    el.createDiv({ cls: "fj-muted", text: "Well calibrated ranges put about a fifth of answers in each row. Many at the ends: your ranges are too narrow. Many in the middle: too wide." });
    const table = el.createDiv({ cls: "fj-table-scroll" }).createEl("table", { cls: "fj-table" });
    const hr = table.createEl("thead").createEl("tr");
    for (const h of ["Where", "Answers", "Share"]) hr.createEl("th", { text: h });
    const tb = table.createEl("tbody");
    s.pitBins.forEach((c, i) => {
      const tr = tb.createEl("tr");
      tr.createEl("td", { text: PIT_LABELS[i] });
      tr.createEl("td", { text: String(c), cls: "fj-num" });
      tr.createEl("td", { text: `${Math.round((c / n) * 100)}%`, cls: "fj-num" });
    });
  }
}
