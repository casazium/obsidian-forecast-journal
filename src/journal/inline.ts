import { MarkdownRenderChild, MarkdownView, Notice, TFile, editorInfoField, editorLivePreviewField } from "obsidian";
import { Prec, RangeSetBuilder } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { MarketHub, Subscription } from "../hub";
import { headline } from "../types";
import { localDay } from "./dates";
import { InlineRangeDraft, isInlineForecast, parseInline } from "./inline-parse";
import { lookup, parseMarketInput, specToString } from "./markets";
import { JournalHost, UpdateForecastModal } from "./modals";
import { MarketCdf, RangeSource } from "./numeric-markets";
import { numericSavedMessage } from "./numeric-form";
import { NumericUpdateModal, readDates, readRange } from "./numeric-modal";
import { NumericForecast } from "./numeric-note";
import { createNumeric, numericForFile } from "./numeric-store";
import { Scale, marketMedianText, rangeText, resultText } from "./scale";
import { fmtPct, outcomeText, yourForecastText } from "./schema";
import { createForecast, forecastForFile } from "./store";

/**
 * Inline forecasts, written anywhere as inline code:
 *
 *   draft:  `fc 30% Will X happen by June? | polymarket:some-slug | 2027-06-30 | #Politics`
 *   number: `fc 3.1 / 3.4 / 3.8 What will CPI be? | kalshi:KXCPI-26DEC | unit % | step 0.1`
 *   date:   `fc 2027-03-01 / 2027-06-01 / 2027-12-01 When will X? | polymarket:some-slug`
 *   saved:  `fc [[Forecasts/Will X happen by June]]`
 *
 * Only the probability (or points) and question are required; the other parts are optional and in any order.
 * A draft renders as a chip with a Save button. Saving creates the forecast note (snapshotting the
 * market price at that moment) and rewrites the draft into the saved form, which renders as a live chip.
 */

export { isInlineForecast, parseInline } from "./inline-parse";
export type { InlineParse } from "./inline-parse";

/** Today as a day number, for refusing a date draft whose 10% date has passed. */
const today = () => localDay(Date.now());

/** Link text to the note `sourcePath` as seen from the forecast folder, where the new note will live. */
function originOf(host: JournalHost, sourcePath: string): string | undefined {
  const source = host.app.vault.getAbstractFileByPath(sourcePath);
  return source instanceof TFile ? `[[${host.app.metadataCache.fileToLinktext(source, `${host.folder()}/_.md`, true)}]]` : undefined;
}

/** Rewrite the draft into the saved form, linking to the new note. */
async function rewriteDraft(host: JournalHost, raw: string, sourcePath: string, file: TFile): Promise<void> {
  const saved = `\`fc [[${host.app.metadataCache.fileToLinktext(file, sourcePath, true)}]]\``;
  const replaced = await replaceInSource(host, sourcePath, `\`${raw}\``, saved);
  if (!replaced) new Notice("Forecast saved, but the inline text had changed so it wasn't rewritten. Link it by hand.");
}

/**
 * Create the number or date note for a range draft. With a market, its prices are read now; its unit, step
 * and lowest value apply unless the draft gives its own, and it says when to check (unless a date is given).
 */
async function saveRangeDraft(host: JournalHost, d: InlineRangeDraft, raw: string, sourcePath: string): Promise<TFile> {
  let src: RangeSource | undefined, mkt: MarketCdf | undefined;
  if (d.market) ({ src, cdf: mkt } = d.dates ? await readDates(host, d.market) : await readRange(host, d.market, d.step));
  const scale: Scale = d.dates
    ? { kind: "date", unit: "", step: 1 }
    : { kind: "number", unit: d.unit ?? src?.unit ?? "", step: d.step ?? src?.step ?? 0 };
  const min = d.dates ? undefined : d.min ?? src?.min;
  const file = await createNumeric(host.app, host.folder(), {
    kind: d.dates ? "date" : "number", question: d.question, qs: d.qs, unit: scale.unit, step: scale.step,
    ...(min !== undefined ? { min } : {}), ...(!d.dates && d.max !== undefined ? { max: d.max } : {}),
    ...(src && mkt ? { market: src.spec, mkt } : {}),
    resolves: d.resolves ?? src?.endDate, topic: d.topic, origin: originOf(host, sourcePath),
  });
  await rewriteDraft(host, raw, sourcePath, file);
  new Notice(numericSavedMessage(rangeText(d.qs, scale), marketMedianText(scale, mkt)), mkt ? 8000 : undefined);
  return file;
}

/** Create the forecast note for a draft and rewrite the draft text into the saved form. */
export async function saveDraft(host: JournalHost, raw: string, sourcePath: string): Promise<TFile> {
  const d = parseInline(raw, today());
  if (d?.kind === "range") return saveRangeDraft(host, d, raw, sourcePath);
  if (!d || d.kind !== "draft") throw new Error(d?.kind === "error" ? d.message : "Not a draft forecast");
  const app = host.app;
  let spec, marketP, resolves = d.resolves;
  if (d.market) {
    const parsed = parseMarketInput(d.market);
    if (typeof parsed === "string") throw new Error(parsed);
    const info = await lookup(parsed, host.kalshiBase());
    spec = info.spec;
    marketP = info.p;
    resolves = resolves ?? info.endDate;
  }
  const file = await createForecast(app, host.folder(), {
    question: d.question,
    forecast: d.p,
    market: spec,
    marketP,
    resolves,
    topic: d.topic,
    origin: originOf(host, sourcePath),
  });
  await rewriteDraft(host, raw, sourcePath, file);
  new Notice(`Forecast saved: ${fmtPct(d.p)}${marketP !== undefined ? ` (market ${fmtPct(marketP)})` : ""}`);
  return file;
}

/** Replace text in a note, through the open editor if there is one (so unsaved edits aren't lost). */
async function replaceInSource(host: JournalHost, path: string, from: string, to: string): Promise<boolean> {
  for (const leaf of host.app.workspace.getLeavesOfType("markdown")) {
    const view = leaf.view;
    if (view instanceof MarkdownView && view.file?.path === path && view.getMode() === "source") {
      const ed = view.editor;
      const text = ed.getValue();
      const i = text.indexOf(from);
      if (i < 0) return false;
      ed.replaceRange(to, ed.offsetToPos(i), ed.offsetToPos(i + from.length));
      return true;
    }
  }
  const file = host.app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile)) return false;
  let ok = false;
  await host.app.vault.process(file, (text) => {
    const i = text.indexOf(from);
    if (i < 0) return text;
    ok = true;
    return text.slice(0, i) + to + text.slice(i + from.length);
  });
  return ok;
}

/** Save every draft in a note, in order. */
export async function saveAllDrafts(host: JournalHost, file: TFile): Promise<{ saved: number; errors: string[] }> {
  const text = await host.app.vault.cachedRead(file);
  const raws = [...text.matchAll(/`(fc\s[^`\n]+)`/gi)].map((m) => m[1]);
  let saved = 0;
  const errors: string[] = [];
  for (const raw of raws) {
    const d = parseInline(raw, today());
    if (d?.kind === "error") errors.push(`${raw}: ${d.message}`);
    if (d?.kind !== "draft" && d?.kind !== "range") continue;
    try { await saveDraft(host, raw, file.path); saved++; } catch (e) { errors.push(`${d.question}: ${(e as Error).message}`); }
  }
  return { saved, errors };
}

// ---------------------------------------------------------------- chip

/** A range draft's points as the chip shows them (no unit yet if it comes from the market). */
export function draftRangeText(d: InlineRangeDraft): string {
  return rangeText(d.qs, d.dates ? { kind: "date", unit: "", step: 1 } : { kind: "number", unit: d.unit ?? "", step: d.step ?? 0 });
}

export interface InlineHost extends JournalHost {
  hub: MarketHub;
}

/** Render an inline forecast chip into `el`. Returns a cleanup function. */
export function renderChip(el: HTMLElement, raw: string, sourcePath: string, host: InlineHost): () => void {
  const app = host.app;
  const cleanups: (() => void)[] = [];
  const cleanupAll = () => { while (cleanups.length) cleanups.pop()!(); };
  el.addClass("fj-inline");

  const draw = () => {
    cleanupAll();
    el.empty();
    el.removeClass("is-draft", "is-error", "is-resolved");
    const parsed = parseInline(raw, today());
    if (!parsed) return;

    if (parsed.kind === "error") {
      el.addClass("is-error");
      el.createSpan({ cls: "fj-inline-icon", text: "◎" });
      el.createSpan({ text: parsed.message });
      el.title = raw;
      return;
    }

    if (parsed.kind === "draft" || parsed.kind === "range") {
      el.addClass("is-draft");
      el.createSpan({ cls: "fj-inline-icon", text: "◎" });
      el.createSpan({ cls: "fj-inline-p", text: parsed.kind === "draft" ? fmtPct(parsed.p) : draftRangeText(parsed) });
      el.createSpan({ cls: "fj-inline-q", text: parsed.question });
      const meta = [parsed.market, parsed.resolves && `by ${parsed.resolves}`, parsed.topic && `#${parsed.topic}`].filter(Boolean).join(" · ");
      if (meta) el.createSpan({ cls: "fj-inline-meta", text: meta });
      const btn = el.createEl("button", { cls: "fj-inline-btn mod-cta", text: "Save forecast" });
      btn.onclick = async (e) => {
        e.preventDefault(); e.stopPropagation();
        btn.disabled = true; btn.setText("Saving…");
        try { await saveDraft(host, raw, sourcePath); }
        catch (err) { new Notice(`Couldn't save forecast: ${(err as Error).message}`); btn.disabled = false; btn.setText("Save forecast"); }
      };
      return;
    }

    // saved
    const file = app.metadataCache.getFirstLinkpathDest(parsed.link, sourcePath);
    const f = forecastForFile(app, file);
    const nf = f ? null : numericForFile(app, file);
    if (file && nf) {
      const ref = app.metadataCache.on("changed", (changed) => { if (changed.path === file.path) safeDraw(); });
      cleanups.push(() => app.metadataCache.offref(ref));
      drawNumeric(el, file, nf);
      return;
    }
    if (!file || !f) {
      el.addClass("is-error");
      el.createSpan({ cls: "fj-inline-icon", text: "◎" });
      el.createSpan({ text: file ? `${parsed.link} isn't a forecast note` : `Forecast note not found: ${parsed.link}` });
      // A just-saved note may not be indexed yet: redraw once the cache knows it.
      const ref = app.metadataCache.on("changed", () => {
        const now = app.metadataCache.getFirstLinkpathDest(parsed.link, sourcePath);
        if (now && (forecastForFile(app, now) || numericForFile(app, now))) safeDraw();
      });
      cleanups.push(() => app.metadataCache.offref(ref));
      return;
    }
    // Redraw when the forecast note changes (update, resolve).
    const ref = app.metadataCache.on("changed", (changed) => { if (changed.path === file.path) safeDraw(); });
    cleanups.push(() => app.metadataCache.offref(ref));

    el.createSpan({ cls: "fj-inline-icon", text: "◎" });
    const q = el.createEl("a", { cls: "fj-inline-q fj-link", text: f.question });
    q.onclick = (e) => { e.preventDefault(); e.stopPropagation(); void app.workspace.openLinkText(file.path, sourcePath, false); };
    el.createSpan({ cls: "fj-inline-p", text: `you ${yourForecastText(f)}` });

    if (f.status === "resolved") {
      el.addClass("is-resolved");
      el.createSpan({ cls: "fj-inline-meta", text: `resolved ${outcomeText(f) ?? ""}` });
      return;
    }
    if (f.status === "void") { el.createSpan({ cls: "fj-inline-meta", text: "void" }); return; }

    // A multiple-choice forecast's market is a whole event, which has no single live price.
    if (f.market && !f.options) {
      const live = el.createSpan({ cls: "fj-inline-meta", text: "mkt …" });
      // Subscribe only once the chip is actually on screen, so a chip that never gets attached
      // (or whose owner forgets to unload it) can't keep a feed running.
      let sub: Subscription | null = null;
      const obs = new IntersectionObserver((es) => es.forEach((x) => {
        if (x.isIntersecting && !sub) {
          sub = host.hub.subscribe(f.market!, (qt) => {
            const p = headline(qt);
            live.setText(p === undefined ? "mkt —" : `mkt ${fmtPct(p)}`);
            live.title = `${specToString(f.market!)} · ${qt.status}`;
          });
        }
        sub?.setVisible(x.isIntersecting);
      }));
      obs.observe(el);
      cleanups.push(() => { obs.disconnect(); sub?.unsubscribe(); sub = null; });
    }
    if (f.resolves) el.createSpan({ cls: "fj-inline-meta", text: `by ${f.resolves}` });
    const up = el.createEl("button", { cls: "fj-inline-btn", text: "Update" });
    up.onclick = (e) => { e.preventDefault(); e.stopPropagation(); new UpdateForecastModal(host, file, f).open(); };
  };

  /** A saved number or date forecast: your range, the answer once known, when it resolves and Update. */
  const drawNumeric = (el: HTMLElement, file: TFile, f: NumericForecast) => {
    el.createSpan({ cls: "fj-inline-icon", text: "◎" });
    const q = el.createEl("a", { cls: "fj-inline-q fj-link", text: f.question });
    q.onclick = (e) => { e.preventDefault(); e.stopPropagation(); void app.workspace.openLinkText(file.path, sourcePath, false); };
    el.createSpan({ cls: "fj-inline-p", text: `you ${rangeText(f.qs, f)}` });
    if (f.status === "resolved" && f.result) {
      el.addClass("is-resolved");
      el.createSpan({ cls: "fj-inline-meta", text: `resolved ${resultText(f.result, f)}` });
      return;
    }
    if (f.status === "void") { el.createSpan({ cls: "fj-inline-meta", text: "void" }); return; }
    if (f.resolves) el.createSpan({ cls: "fj-inline-meta", text: `by ${f.resolves}` });
    const up = el.createEl("button", { cls: "fj-inline-btn", text: "Update" });
    up.onclick = (e) => { e.preventDefault(); e.stopPropagation(); new NumericUpdateModal(host, file, f).open(); };
  };

  const safeDraw = () => {
    try { draw(); }
    catch (e) {
      console.error("[forecast-journal] inline chip failed", raw, e);
      el.empty(); el.addClass("is-error");
      el.createSpan({ cls: "fj-inline-icon", text: "◎" });
      el.createSpan({ text: `Couldn't show this forecast: ${(e as Error).message}` });
    }
  };
  safeDraw();
  return () => { cleanupAll(); };
}

// ---------------------------------------------------------------- Reading view

/** Owns a chip's listeners. The chip is drawn up front (see below); this only cleans up. */
class InlineChild extends MarkdownRenderChild {
  constructor(el: HTMLElement, private dispose: () => void) { super(el); }
  onunload() { this.dispose(); }
}

export function inlinePostProcessor(host: InlineHost) {
  return (el: HTMLElement, ctx: { sourcePath: string; addChild: (c: MarkdownRenderChild) => void }) => {
    el.querySelectorAll("code").forEach((code) => {
      if (code.closest("pre")) return;
      const raw = code.textContent ?? "";
      if (!isInlineForecast(raw)) return;
      const holder = createSpan();
      code.replaceWith(holder);
      // Draw now rather than in onload: Obsidian may re-render sections in the background and
      // load their children late (or never), which would leave an empty chip.
      ctx.addChild(new InlineChild(holder, renderChip(holder, raw, ctx.sourcePath, host)));
    });
  };
}

// ---------------------------------------------------------------- Live Preview

const disposers = new WeakMap<HTMLElement, () => void>();

class ChipWidget extends WidgetType {
  constructor(private raw: string, private sourcePath: string, private host: InlineHost) { super(); }
  eq(other: ChipWidget) { return other.raw === this.raw && other.sourcePath === this.sourcePath; }
  toDOM(): HTMLElement {
    const el = createSpan();
    disposers.set(el, renderChip(el, this.raw, this.sourcePath, this.host));
    return el;
  }
  destroy(dom: HTMLElement) { disposers.get(dom)?.(); disposers.delete(dom); }
  ignoreEvent() { return true; } // our buttons/links handle their own clicks
}

const INLINE_RE = /`(fc\s[^`\n]+)`/gi;

function buildDecorations(view: EditorView, host: InlineHost): DecorationSet {
  if (!view.state.field(editorLivePreviewField, false)) return Decoration.none;
  const sourcePath = view.state.field(editorInfoField, false)?.file?.path ?? "";
  const builder = new RangeSetBuilder<Decoration>();
  const sel = view.state.selection.ranges;
  const tree = syntaxTree(view.state);
  // Decorate the whole note: visibleRanges can be stale after the editor was hidden behind Reading
  // view, which left chips missing. Only very large notes fall back to the rendered viewport.
  const doc = view.state.doc;
  const ranges = doc.length <= 200_000 ? [{ from: 0, to: doc.length }] : [view.viewport];
  for (const { from, to } of ranges) {
    const text = view.state.doc.sliceString(from, to);
    for (const m of text.matchAll(INLINE_RE)) {
      const start = from + m.index, end = start + m[0].length;
      // Show the source while the cursor is inside it, like Obsidian does for other syntax.
      if (sel.some((r) => r.from <= end && r.to >= start)) continue;
      // Leave fenced code blocks alone.
      const node = tree.resolveInner(start + 1, 1);
      if (/codeblock|code-block/i.test(node.name)) continue;
      builder.add(start, end, Decoration.replace({ widget: new ChipWidget(m[1], sourcePath, host) }));
    }
  }
  return builder.finish();
}

export function inlineEditorExtension(host: InlineHost) {
  // Highest precedence: Obsidian's own Live Preview decorations for inline code overlap ours, and
  // after the editor is reconfigured (e.g. switching from Reading view) they would otherwise win.
  return Prec.highest(ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    constructor(view: EditorView) { this.decorations = buildDecorations(view, host); }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || u.geometryChanged || u.selectionSet ||
u.startState.field(editorLivePreviewField, false) !== u.state.field(editorLivePreviewField, false)) {
        this.decorations = buildDecorations(u.view, host);
      }
    }
  }, { decorations: (v) => v.decorations }));
}
