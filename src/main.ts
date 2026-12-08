import { App, MarkdownView, Notice, Plugin, PluginSettingTab, Setting, SettingDefinitionItem, TFile, normalizePath, requireApiVersion } from "obsidian";
import { MarketErrorEmbed, MarketEmbed } from "./embed";
import { MarketHub } from "./hub";
import { AttentionSettings, Observed } from "./journal/attention";
import { AttentionBlock, CHANGED_EVENT, DashboardHost, ForecastDashboard, attentionItems } from "./journal/dashboard";
import { ForecastChartBlock } from "./journal/forecast-chart";
import { inlineEditorExtension, inlinePostProcessor, saveAllDrafts } from "./journal/inline";
import { ImportModal, NewForecastModal, ResolveDateModal, ResolveForecastModal, UpdateForecastModal } from "./journal/modals";
import { exportCsv } from "./journal/export";
import { listNumeric, numericForFile } from "./journal/numeric-store";
import { DateForecastModal, NumericResolveModal, NumericUpdateModal } from "./journal/numeric-modal";
import { NumericForecast } from "./journal/numeric-note";
import { linkProblem } from "./journal/link";
import { LinkForecastModal, NumericLinkModal } from "./journal/link-modal";
import { numericLinkProblem } from "./journal/link-numeric";
import { BASES_MIN_VERSION, ensureBase, recreateBase } from "./journal/bases";
import { PracticeChange, PracticeRecord, applyPractice } from "./journal/practice";
import { PracticeModal } from "./journal/practice-modal";
import { RangePracticeChange, RangePracticeRecord, applyRangePractice } from "./journal/practice-ranges";
import { RangePracticeModal } from "./journal/practice-ranges-modal";
import { PracticeFilter, normalizeKind, normalizeTopic } from "./journal/practice-topics";
import { AUTO_CHECK_TICK_MS, autoCheckDue, checkAllResolutions } from "./journal/resolver";
import { ScoringMode } from "./journal/scoring";
import { today } from "./journal/schema";
import { forecastForFile, listForecasts, migrateHistories, setExcluded } from "./journal/store";
import { parseSpec } from "./types";

interface Settings {
  folder: string;
  autoCheckHours: number; // 0 = off
  kalshiBaseUrl: string;
  kalshiPollSeconds: number;
  scoringMode: ScoringMode;
  showLogScore: boolean;
  blindMode: boolean;
  lateDays: number;
  dueSoonDays: number;
  staleDays: number;
  driftPoints: number;
  dailyNotice: boolean;
}

const DEFAULTS: Settings = {
  folder: "Forecasts",
  autoCheckHours: 6,
  kalshiBaseUrl: "https://api.elections.kalshi.com/trade-api/v2",
  kalshiPollSeconds: 30,
  scoringMode: "time",
  showLogScore: false,
  blindMode: false,
  lateDays: 7,
  dueSoonDays: 7,
  staleDays: 30,
  driftPoints: 10,
  dailyNotice: true,
};

/** Machine-written state, kept apart from settings in data.json. */
interface State {
  observed: Record<string, Observed>;
  snoozed: Record<string, string>;
  lastNoticeDay?: string;
  /** Practice answers on resolved Manifold questions; never notes, never in your real stats. */
  practice?: PracticeRecord[];
  practiceSkipped?: string[];
  /** Practice answers on settled number and date questions (Kalshi and Polymarket); the same. */
  practiceRanges?: RangePracticeRecord[];
  /** What you chose to practice on: the yes/no topic, and the number and date topic and kind. */
  practiceTopic?: string;
  rangeFilter?: PracticeFilter;
}

const DASHBOARD_BLOCK = "```forecasts\n```\n";
const CHART_BLOCK = "```forecast-chart\n```";

export default class ForecastJournalPlugin extends Plugin implements DashboardHost {
  settings: Settings = { ...DEFAULTS };
  state: State = { observed: {}, snoozed: {} };
  hub!: MarketHub;
  private statusEl!: HTMLElement;
  /** When resolutions were last checked (or the plugin started): the schedule counts from here. */
  private lastCheckAt = Date.now();

  // JournalHost / DashboardHost
  kalshiBase = () => this.settings.kalshiBaseUrl;
  folder = () => this.settings.folder;
  scoringMode = () => this.settings.scoringMode;
  showLogScore = () => this.settings.showLogScore;
  blindMode = () => this.settings.blindMode;
  lateDays = () => this.settings.lateDays;
  attentionSettings = (): AttentionSettings => ({
    dueSoonDays: this.settings.dueSoonDays, staleDays: this.settings.staleDays, driftPoints: this.settings.driftPoints,
  });
  observed = () => this.state.observed;
  practice = () => this.state.practice ?? [];
  practiceSkipped = () => this.state.practiceSkipped ?? [];
  async savePractice(change: PracticeChange) {
    Object.assign(this.state, applyPractice(this.state, change));
    await this.persist();
    if (change.record) this.notifyChanged(); // an open dashboard shows practice
  }
  practiceTopic = () => normalizeTopic(this.state.practiceTopic);
  async setPracticeTopic(topic: string) {
    this.state.practiceTopic = normalizeTopic(topic);
    await this.persist();
  }
  rangeFilter = (): PracticeFilter => ({ topic: normalizeTopic(this.state.rangeFilter?.topic), kind: normalizeKind(this.state.rangeFilter?.kind) });
  async setRangeFilter(f: PracticeFilter) {
    this.state.rangeFilter = { topic: normalizeTopic(f.topic), kind: normalizeKind(f.kind) };
    await this.persist();
  }
  rangePractice = () => this.state.practiceRanges ?? [];
  async saveRangePractice(change: RangePracticeChange) {
    this.state.practiceRanges = applyRangePractice(this.state.practiceRanges, change);
    await this.persist();
    if (change.record) this.notifyChanged();
  }
  snoozed = () => this.state.snoozed;
  recordObserved(path: string, p: number | number[] | { ended: string }) {
    if (typeof p === "object" && !Array.isArray(p)) {
      // A date market that ended without it happening: keep the last price seen (no drift is read from it).
      const prev = this.state.observed[path];
      this.state.observed[path] = { p: prev?.p ?? 0, at: 0, ended: p.ended };
      return;
    }
    this.state.observed[path] = Array.isArray(p) ? { p: Math.max(...p), ps: p, at: Date.now() } : { p, at: Date.now() };
  }
  notifyChanged() { this.app.workspace.trigger(CHANGED_EVENT); }
  async saveState() { await this.persist(); }
  async snooze(path: string, days: number) {
    const d = new Date(); d.setDate(d.getDate() + days);
    this.state.snoozed[path] = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    await this.persist();
    this.notifyChanged();
  }

  async onload() {
    const data = ((await this.loadData()) ?? {}) as Partial<Settings> & { state?: Partial<State> };
    const { state, ...settings } = data;
    this.settings = { ...DEFAULTS, ...settings };
    this.state = { observed: {}, snoozed: {}, ...(state ?? {}) };
    this.hub = new MarketHub({
      baseUrl: () => this.settings.kalshiBaseUrl,
      pollSeconds: () => this.settings.kalshiPollSeconds,
    });

    this.registerMarkdownCodeBlockProcessor("market", (source, el, ctx) => {
      const spec = parseSpec(source);
      ctx.addChild(typeof spec === "string" ? new MarketErrorEmbed(el, spec) : new MarketEmbed(el, spec, this.hub));
    });
    this.registerMarkdownCodeBlockProcessor("forecasts", (_source, el, ctx) => {
      ctx.addChild(new ForecastDashboard(el, this, ctx.sourcePath));
    });
    this.registerMarkdownCodeBlockProcessor("forecasts-attention", (_source, el, ctx) => {
      ctx.addChild(new AttentionBlock(el, this, ctx.sourcePath));
    });
    // Your probability and the market's over time, for this note or a linked forecast.
    this.registerMarkdownCodeBlockProcessor("forecast-chart", (source, el, ctx) => {
      ctx.addChild(new ForecastChartBlock(el, this, source, ctx.sourcePath, CHANGED_EVENT));
    });
    // Inline forecasts: `fc 30% Question | market | date | #topic` anywhere in a note.
    this.registerMarkdownPostProcessor(inlinePostProcessor(this));
    this.registerEditorExtension(inlineEditorExtension(this));

    this.registerDomEvent(activeDocument, "visibilitychange", () =>
      this.hub.setDocumentVisible(activeDocument.visibilityState !== "hidden"));

    this.statusEl = this.addStatusBarItem();
    const refreshStatus = () => {
      const s = this.hub.stats();
      // Quiet unless something is streaming: an empty vault shouldn't show market jargon.
      this.statusEl.toggle(s.running > 0);
      this.statusEl.setText(`◎ ${s.running} live ${s.running === 1 ? "market" : "markets"}`);
      this.statusEl.setAttr("aria-label", `Polymarket stream: ${s.socket}`);
    };
    this.hub.socket.onState = refreshStatus;
    this.registerInterval(window.setInterval(refreshStatus, 2000));
    refreshStatus();

    this.addRibbonIcon("target", "Forecast dashboard", () => void this.openDashboard());

    this.addCommand({ id: "new-forecast", name: "New forecast", callback: () => new NewForecastModal(this).open() });
    this.addCommand({ id: "new-date-forecast", name: "New date forecast (when will it happen?)", callback: () => new DateForecastModal(this).open() });
    this.addCommand({ id: "practice", name: "Practice: forecast a resolved question", callback: () => new PracticeModal(this).open() });
    this.addCommand({ id: "practice-ranges", name: "Practice: forecast a settled number or date", callback: () => new RangePracticeModal(this).open() });
    this.addCommand({ id: "open-dashboard", name: "Open forecast dashboard", callback: () => void this.openDashboard() });
    // The base uses Group by and column summaries, which Bases gained in Obsidian 1.10.3.
    if (requireApiVersion(BASES_MIN_VERSION)) this.addCommand({
      id: "open-forecasts-base", name: "Open forecasts base (Bases table view)",
      callback: async () => {
        try {
          const { file, created } = await ensureBase(this.app, this.settings.folder);
          await this.app.workspace.getLeaf(false).openFile(file);
          if (created) new Notice(`Created ${file.path}: your forecasts as a Bases table. Edit its views freely.`);
        } catch (e) { new Notice(`Couldn't open the forecasts base: ${(e as Error).message}`); }
      },
    });
    // An existing base is never changed by updates; this writes the current one (keeping the old as a copy).
    if (requireApiVersion(BASES_MIN_VERSION)) this.addCommand({
      id: "recreate-forecasts-base", name: "Recreate forecasts base (keeps the old one as a copy)",
      callback: async () => {
        try {
          const { file, kept } = await recreateBase(this.app, this.settings.folder);
          await this.app.workspace.getLeaf(false).openFile(file);
          new Notice(`Wrote a fresh ${file.path}.${kept ? ` Your old one is now ${kept}.` : ""}`);
        } catch (e) { new Notice(`Couldn't recreate the forecasts base: ${(e as Error).message}`); }
      },
    });
    this.addCommand({
      id: "update-forecast", name: "Update this forecast",
      checkCallback: (checking) => this.withActiveForecast(checking, (file, f) => new UpdateForecastModal(this, file, f).open(),
        (file, f) => new NumericUpdateModal(this, file, f).open()),
    });
    this.addCommand({
      id: "link-forecast", name: "Link this forecast to a market",
      checkCallback: (checking) => this.withActiveForecast(checking, (file, f) => {
        const problem = linkProblem(f, this.app.metadataCache.getFileCache(file)?.frontmatter ?? {});
        if (problem) new Notice(problem);
        else new LinkForecastModal(this, file, f, () => this.notifyChanged()).open();
      }, (file, f) => {
        const problem = numericLinkProblem(f, this.app.metadataCache.getFileCache(file)?.frontmatter ?? {});
        if (problem) new Notice(problem);
        else new NumericLinkModal(this, file, f, () => this.notifyChanged()).open();
      }),
    });
    this.addCommand({
      id: "resolve-forecast", name: "Resolve this forecast",
      checkCallback: (checking) => this.withActiveForecast(checking, (file, f) => new ResolveForecastModal(this, file, f).open(),
        (file, f) => new NumericResolveModal(this, file, f).open()),
    });
    this.addCommand({
      id: "change-resolve-date", name: "Change this forecast's resolve date",
      checkCallback: (checking) => {
        const open = (file: TFile, f: { question: string; resolves?: string }) => new ResolveDateModal(this, file, f, () => this.notifyChanged()).open();
        return this.withActiveForecast(checking, open, open);
      },
    });
    // Two commands rather than one toggle, so the palette says what will happen.
    for (const exclude of [true, false]) {
      this.addCommand({
        id: exclude ? "exclude-from-stats" : "include-in-stats",
        name: exclude ? "Exclude this forecast from stats" : "Include this forecast in stats again",
        checkCallback: (checking) => {
          const file = this.app.workspace.getActiveFile();
          const f = forecastForFile(this.app, file) ?? numericForFile(this.app, file);
          if (!file || !f || f.excluded === exclude) return false;
          if (!checking) void setExcluded(this.app, file, exclude).then(() => {
            new Notice(exclude ? "Excluded from stats. It still shows in your open list until it resolves." : "Included in stats again.");
            this.notifyChanged();
          });
          return true;
        },
      });
    }
    this.addCommand({
      id: "insert-inline-forecast", name: "Insert inline forecast",
      editorCallback: (editor) => {
        const cur = editor.getCursor("from");
        editor.replaceSelection("`fc 50% `");
        editor.setCursor({ line: cur.line, ch: cur.ch + 8 }); // just before the closing backtick
      },
    });
    this.addCommand({
      id: "save-inline-forecasts", name: "Save inline forecasts in this note",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveViewOfType(MarkdownView)?.file;
        if (!file) return false;
        if (!checking) void saveAllDrafts(this, file).then((r) => new Notice(
          r.saved || r.errors.length
            ? `Saved ${r.saved} inline forecast${r.saved === 1 ? "" : "s"}.${r.errors.length ? `\n${r.errors.join("\n")}` : ""}`
            : "No unsaved inline forecasts in this note."));
        return true;
      },
    });
    this.addCommand({
      id: "insert-forecast-chart", name: "Insert forecast chart",
      editorCheckCallback: (checking, editor, ctx) => {
        if (!forecastForFile(this.app, ctx.file) && !numericForFile(this.app, ctx.file)) return false; // only in forecast notes; elsewhere, link one inside the block
        if (!checking) editor.replaceSelection(`${CHART_BLOCK}\n`);
        return true;
      },
    });
    this.addCommand({
      id: "export-csv", name: "Export forecasts to CSV",
      callback: () => void exportCsv(this.app, this.settings.folder, listForecasts(this.app), this.settings.scoringMode, listNumeric(this.app),
        { yesNo: this.practice(), ranges: this.rangePractice() })
        .then((paths) => new Notice(`Exported to ${paths.join(", ")}.`))
        .catch((e: Error) => new Notice(`Export failed: ${e.message}`)),
    });
    this.addCommand({
      id: "import-forecasts", name: "Import forecasts from Fatebook or PredictionBook",
      callback: () => new ImportModal(this, () => this.notifyChanged()).open(),
    });
    this.addCommand({ id: "check-resolutions", name: "Check market resolutions now", callback: () => void this.runCheck(true) });
    this.addCommand({
      id: "show-diagnostics", name: "Show market feed diagnostics",
      callback: () => {
        const s = this.hub.stats();
        new Notice(`Feeds: ${s.feeds} (${s.running} running)\nPolymarket socket: ${s.socket}\nWS messages this session: ${s.wsMessages}`, 8000);
      },
    });

    this.addSettingTab(new SettingsTab(this.app, this));

    this.app.workspace.onLayoutReady(() => {
      // Wait for the metadata cache before touching notes.
      const start = async () => {
        await migrateHistories(this.app);
        if (this.settings.autoCheckHours > 0) await this.runCheck(false);
        this.maybeDailyNotice();
      };
      window.setTimeout(() => void start(), 10_000);
    });
    // Checked every minute against the current setting, so changing it needs no restart.
    this.registerInterval(window.setInterval(() => {
      if (autoCheckDue(Date.now(), this.lastCheckAt, this.settings.autoCheckHours)) void this.runCheck(false);
    }, AUTO_CHECK_TICK_MS));
  }

  onunload() { this.hub?.dispose(); }

  /** Runs `run` for an open yes/no or multiple-choice forecast, `runNumeric` for an open number forecast (none: not offered). */
  private withActiveForecast(checking: boolean, run: (file: TFile, f: NonNullable<ReturnType<typeof forecastForFile>>) => void,
    runNumeric?: (file: TFile, f: NumericForecast) => void): boolean {
    const file = this.app.workspace.getActiveFile();
    if (!file) return false;
    const f = forecastForFile(this.app, file);
    const n = f ? null : numericForFile(this.app, file);
    // Only open forecasts can be updated or resolved.
    if (f?.status === "open") { if (!checking) run(file, f); return true; }
    if (n?.status === "open" && runNumeric) { if (!checking) runNumeric(file, n); return true; }
    return false;
  }

  /** At most once a day, if anything needs a look. Click it to open the dashboard. */
  private maybeDailyNotice() {
    if (!this.settings.dailyNotice || this.state.lastNoticeDay === today()) return;
    const items = attentionItems(this);
    if (!items.length) return;
    this.state.lastNoticeDay = today();
    void this.persist();
    const counts = new Map<string, number>();
    for (const it of items) counts.set(it.reasons[0].kind, (counts.get(it.reasons[0].kind) ?? 0) + 1);
    const words: Record<string, string> = { overdue: "overdue", drift: "market moved", "due-soon": "due soon", stale: "stale" };
    const detail = [...counts].map(([k, n]) => `${n} ${words[k]}`).join(" · ");
    const n = new Notice(`◎ ${items.length} forecast${items.length === 1 ? "" : "s"} need${items.length === 1 ? "s" : ""} attention\n${detail}\nClick to open the dashboard.`, 15_000);
    const el = n.messageEl;
    el.addClass("fj-clickable");
    el.addEventListener("click", () => void this.openDashboard());
  }

  /** Quiet unless something resolved (or the user asked). */
  private async runCheck(userAsked: boolean) {
    this.lastCheckAt = Date.now();
    const r = await checkAllResolutions(this);
    if (r.resolved.length) {
      const list = r.resolved.slice(0, 5).map((x) => `• ${x.question}: ${["yes", "no", "void"].includes(x.result) ? x.result.toUpperCase() : x.result}`).join("\n");
      new Notice(`${r.resolved.length} forecast${r.resolved.length === 1 ? "" : "s"} resolved:\n${list}`, 10_000);
    } else if (userAsked) {
      new Notice(`Checked ${r.checked} open market forecast${r.checked === 1 ? "" : "s"}: none resolved yet.${r.errors.length ? ` ${r.errors.length} errors (see console).` : ""}`);
    }
    if (r.errors.length) console.warn("[forecast-journal] resolution check errors", r.errors);
  }

  async openDashboard() {
    const dir = normalizePath(this.settings.folder);
    const path = normalizePath(`${dir}/Dashboard.md`);
    let file = this.app.vault.getAbstractFileByPath(path);
    if (!file) {
      if (dir && !this.app.vault.getAbstractFileByPath(dir)) await this.app.vault.createFolder(dir);
      file = await this.app.vault.create(path, DASHBOARD_BLOCK);
    }
    if (file instanceof TFile) {
      const leaf = this.app.workspace.getLeaf(false);
      await leaf.openFile(file);
      // The dashboard is interactive; show it rendered.
      const state = leaf.getViewState();
      if (state.type === "markdown") await leaf.setViewState({ ...state, state: { ...state.state, mode: "preview" } });
    }
  }

  private async persist() {
    // Drop state for forecasts that no longer exist or have expired snoozes.
    const t = today();
    for (const [p, until] of Object.entries(this.state.snoozed)) if (until <= t) delete this.state.snoozed[p];
    for (const p of Object.keys(this.state.observed)) if (!this.app.vault.getAbstractFileByPath(p)) delete this.state.observed[p];
    await this.saveData({ ...this.settings, state: this.state });
  }

  async saveSettings() { await this.persist(); this.notifyChanged(); }
}

const LATE_DESC = "Forecasts first made less than this many days before their question resolved are left out of your Brier, log score, calibration and topics (anyone scores well when the answer is nearly known). They still count against the market. 0 counts every forecast.";
const NETWORK_NOTE = "Read-only market data: Kalshi (REST), Polymarket (Gamma/CLOB REST + public WebSocket) and Manifold (REST). No accounts, no API keys, no trading. Live prices are fetched only for market blocks on screen; resolution checks run on the schedule above.";

type NumberKey = "autoCheckHours" | "lateDays" | "dueSoonDays" | "staleDays" | "driftPoints" | "kalshiPollSeconds";
const MIN: Record<NumberKey, number> = { autoCheckHours: 0, lateDays: 0, dueSoonDays: 0, staleDays: 1, driftPoints: 1, kalshiPollSeconds: 10 };

class SettingsTab extends PluginSettingTab {
  constructor(app: App, private plugin: ForecastJournalPlugin) { super(app, plugin); }

  /** Obsidian 1.13+: declarative settings (searchable). Older versions use display() below. */
  getSettingDefinitions(): SettingDefinitionItem[] {
    const minMsg = (k: NumberKey) => (v: number) => (Number.isFinite(v) && v >= MIN[k] ? undefined : `Must be ${MIN[k]} or more`);
    return [
      { name: "Forecast folder", desc: "Where new forecast notes and the dashboard go. Notes with `type: forecast` anywhere in the vault are included.",
        control: { type: "folder", key: "folder", defaultValue: DEFAULTS.folder } },
      { name: "Check resolutions every (hours)", desc: "0 turns automatic checks off. Also runs shortly after startup. Changes apply right away.",
        control: { type: "number", key: "autoCheckHours", min: 0, step: "any", validate: minMsg("autoCheckHours") } },
      { name: "Scoring", desc: "Time-weighted counts every forecast for as long as it stood, so a late correction can't erase an early miss. Latest scores only your final forecast.",
        control: { type: "dropdown", key: "scoringMode", options: { time: "Time-weighted over your history", latest: "Latest forecast only" } } },
      { name: "Show log score", desc: "Add a log score tile to the dashboard, alongside Brier. It punishes confident misses much harder, as Metaculus does.",
        control: { type: "toggle", key: "showLogScore" } },
      { name: "Blind mode", desc: "Don't show the market price in New forecast until you've saved your own number, so it can't anchor you. You see it right after, and on every later update. Forecasts made this way are marked `blind: true`.",
        control: { type: "toggle", key: "blindMode" } },
      { name: "Late forecasts (days)", desc: LATE_DESC,
        control: { type: "number", key: "lateDays", min: 0, validate: minMsg("lateDays") } },
      { type: "group", heading: "Reminders", items: [
        { name: "Due soon (days)", desc: "Flag open forecasts this many days before their resolve date.",
          control: { type: "number", key: "dueSoonDays", min: 0, validate: minMsg("dueSoonDays") } },
        { name: "Stale after (days)", desc: "Flag open forecasts you haven't updated in this long.",
          control: { type: "number", key: "staleDays", min: 1, validate: minMsg("staleDays") } },
        { name: "Market moved (points)", desc: "Flag when a background check sees the market this many percentage points away from where it was at your last forecast.",
          control: { type: "number", key: "driftPoints", min: 1, validate: minMsg("driftPoints") } },
        { name: "Daily notice", desc: "Once a day after startup, show a notice if any forecast needs attention. Put a `forecasts-attention` code block in your daily note template for the same list there.",
          control: { type: "toggle", key: "dailyNotice" } },
      ] },
      { type: "group", heading: "Market data", items: [
        { name: "Poll interval (seconds)", desc: "How often live Kalshi and Manifold prices are refreshed (Polymarket streams). Minimum 10.",
          control: { type: "number", key: "kalshiPollSeconds", min: 10, validate: minMsg("kalshiPollSeconds") } },
        { name: "Kalshi API base URL", desc: "Change this if Kalshi moves hosts.",
          control: { type: "text", key: "kalshiBaseUrl", placeholder: DEFAULTS.kalshiBaseUrl } },
        { name: "Network use", desc: NETWORK_NOTE },
      ] },
    ];
  }

  getControlValue(key: string): unknown {
    return this.plugin.settings[key as keyof Settings];
  }

  /** Save through the plugin so its machine state (observed prices, snoozes) is kept alongside. */
  async setControlValue(key: string, value: unknown): Promise<void> {
    const s = this.plugin.settings as unknown as Record<string, unknown>;
    if (key === "folder" || key === "kalshiBaseUrl") {
      const v = typeof value === "string" ? value.trim() : "";
      s[key] = v || DEFAULTS[key];
    } else {
      s[key] = value;
    }
    await this.plugin.saveSettings();
  }

  /** Fallback for Obsidian versions before 1.13. */
  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: NETWORK_NOTE.replace("schedule above", "schedule below"),
    });
    new Setting(containerEl).setName("Forecast folder").setDesc("Where new forecast notes and the dashboard go. Notes with `type: forecast` anywhere in the vault are included.")
      .addText((t) => t.setValue(this.plugin.settings.folder).onChange(async (v) => {
        this.plugin.settings.folder = v.trim() || DEFAULTS.folder; await this.plugin.saveSettings();
      }));
    new Setting(containerEl).setName("Check resolutions every (hours)").setDesc("0 turns automatic checks off. Also runs shortly after startup. Changes apply right away.")
      .addText((t) => t.setValue(String(this.plugin.settings.autoCheckHours)).onChange(async (v) => {
        const n = Number(v);
        if (Number.isFinite(n) && n >= 0) { this.plugin.settings.autoCheckHours = n; await this.plugin.saveSettings(); }
      }));
    new Setting(containerEl).setName("Scoring").setDesc("Time-weighted counts every forecast for as long as it stood, so a late correction can't erase an early miss. Latest scores only your final forecast.")
      .addDropdown((d) => d.addOption("time", "Time-weighted over your history").addOption("latest", "Latest forecast only")
        .setValue(this.plugin.settings.scoringMode).onChange(async (v) => {
          this.plugin.settings.scoringMode = v as ScoringMode; await this.plugin.saveSettings();
        }));
    new Setting(containerEl).setName("Show log score").setDesc("Add a log score tile to the dashboard, alongside Brier. It punishes confident misses much harder, as Metaculus does.")
      .addToggle((t) => t.setValue(this.plugin.settings.showLogScore).onChange(async (v) => {
        this.plugin.settings.showLogScore = v; await this.plugin.saveSettings();
      }));
    new Setting(containerEl).setName("Blind mode").setDesc("Don't show the market price in New forecast until you've saved your own number, so it can't anchor you. You see it right after, and on every later update. Forecasts made this way are marked `blind: true`.")
      .addToggle((t) => t.setValue(this.plugin.settings.blindMode).onChange(async (v) => {
        this.plugin.settings.blindMode = v; await this.plugin.saveSettings();
      }));
    new Setting(containerEl).setName("Late forecasts (days)").setDesc(LATE_DESC)
      .addText((t) => t.setValue(String(this.plugin.settings.lateDays)).onChange(async (v) => {
        const n = Number(v);
        if (Number.isFinite(n) && n >= 0) { this.plugin.settings.lateDays = n; await this.plugin.saveSettings(); }
      }));

    new Setting(containerEl).setName("Reminders").setHeading();
    const num = (name: string, desc: string, key: "dueSoonDays" | "staleDays" | "driftPoints", min: number) =>
      new Setting(containerEl).setName(name).setDesc(desc).addText((t) => t.setValue(String(this.plugin.settings[key])).onChange(async (v) => {
        const n = Number(v);
        if (Number.isFinite(n) && n >= min) { this.plugin.settings[key] = n; await this.plugin.saveSettings(); }
      }));
    num("Due soon (days)", "Flag open forecasts this many days before their resolve date.", "dueSoonDays", 0);
    num("Stale after (days)", "Flag open forecasts you haven't updated in this long.", "staleDays", 1);
    num("Market moved (points)", "Flag when a background check sees the market this many percentage points away from where it was at your last forecast.", "driftPoints", 1);
    new Setting(containerEl).setName("Daily notice").setDesc("Once a day after startup, show a notice if any forecast needs attention. Put a `forecasts-attention` code block in your daily note template for the same list there.")
      .addToggle((t) => t.setValue(this.plugin.settings.dailyNotice).onChange(async (v) => {
        this.plugin.settings.dailyNotice = v; await this.plugin.saveSettings();
      }));

    new Setting(containerEl).setName("Market data").setHeading();
    new Setting(containerEl).setName("Poll interval (seconds)").setDesc("How often live Kalshi and Manifold prices are refreshed (Polymarket streams). Minimum 10.")
      .addText((t) => t.setValue(String(this.plugin.settings.kalshiPollSeconds)).onChange(async (v) => {
        const n = Number(v);
        if (Number.isFinite(n) && n >= 10) { this.plugin.settings.kalshiPollSeconds = n; await this.plugin.saveSettings(); }
      }));
    new Setting(containerEl).setName("Kalshi API base URL").setDesc("Change this if Kalshi moves hosts.")
      .addText((t) => t.setValue(this.plugin.settings.kalshiBaseUrl).onChange(async (v) => {
        this.plugin.settings.kalshiBaseUrl = v.trim() || DEFAULTS.kalshiBaseUrl; await this.plugin.saveSettings();
      }));
  }
}
