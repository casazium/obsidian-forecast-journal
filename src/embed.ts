import { MarkdownRenderChild } from "obsidian";
import { MarketHub, Subscription } from "./hub";
import { EventQuote, answerPrice, eventSummary, moveOf, settledSummary, shownAnswers } from "./event-quote";
import { MarketSpec, PROVIDER_NAME, Quote, headline } from "./types";

const pct = (v?: number, digits = 1) => (v === undefined ? "—" : `${(v * 100).toFixed(digits)}%`);

function ago(ms?: number): string {
  if (!ms) return "never";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
}

const STATUS_LABEL: Record<Quote["status"], string> = {
  connecting: "connecting",
  live: "live",
  stale: "stale",
  error: "error",
  paused: "paused (off screen)",
};

/** Answers an event card lists before "Show all": more for ranges, whose likely ones can sit mid-list. */
const EVENT_ROWS = 8;
const ORDERED_ROWS = 16;

export class MarketEmbed extends MarkdownRenderChild {
  private sub: Subscription | null = null;
  private observer: IntersectionObserver | null = null;
  private last: Quote | null = null;
  private clock: number | null = null;
  /** On screen now (the feed runs only then). */
  private visible = false;
  /** The block's spec has been looked up (or is being), so the card is built or about to be. */
  private looking = false;
  private unloaded = false;
  private resolved: MarketSpec | null = null;
  private showAll = false;

  private root!: HTMLElement;
  private answersEl!: HTMLElement;
  private emptyEl!: HTMLElement;
  private moreBtn!: HTMLButtonElement;
  /** One element set per row shown, reused on every update (rebuilding would eat clicks and hovers). */
  private rowEls: { row: HTMLElement; name: HTMLElement; fill: HTMLElement; p: HTMLElement; move: HTMLElement }[] = [];

  private titleEl!: HTMLElement;
  private probEl!: HTMLElement;
  private detailEl!: HTMLElement;
  private sparkEl!: HTMLElement;
  private statusEl!: HTMLElement;
  private dotEl!: HTMLElement;
  private errEl!: HTMLElement;

  constructor(containerEl: HTMLElement, private spec: MarketSpec, private hub: MarketHub) {
    super(containerEl);
  }

  onload() {
    this.root = this.containerEl.createDiv({ cls: "mkt-embed" });
    this.root.createDiv({ cls: "mkt-detail", text: `${PROVIDER_NAME[this.spec.provider]}: ${this.spec.id}` });

    // Look the block up, and run its feed, only while it's on screen.
    this.observer = new IntersectionObserver((entries) => {
      for (const en of entries) {
        this.visible = en.isIntersecting;
        this.sub?.setVisible(this.visible);
        if (this.visible && !this.looking) this.lookUp();
      }
    });
    this.observer.observe(this.root);

    // Refresh the "updated Xs ago" label.
    this.clock = window.setInterval(() => this.renderFooter(), 1000);
  }

  /** Is the block a market or an event? Then build that card. A failed lookup is tried again when it next shows. */
  private lookUp() {
    this.looking = true;
    this.hub.resolve(this.spec).then((spec) => {
      if (this.unloaded) return;
      this.resolved = spec;
      if (spec.kind === "event") this.buildEvent(spec); else this.buildMarket(spec);
      this.sub = this.hub.subscribe(spec, (q) => { this.last = q; this.render(); });
      this.sub.setVisible(this.visible);
    }, (e: Error) => {
      if (this.unloaded) return;
      this.looking = false;
      this.root.empty();
      this.root.createDiv({ cls: "mkt-error", text: `${e.message}. Trying again when this is next on screen.` });
    });
  }

  private buildFrame(spec: MarketSpec) {
    this.root.empty();
    const head = this.root.createDiv({ cls: "mkt-head" });
    head.createSpan({ cls: "mkt-provider", text: PROVIDER_NAME[spec.provider] });
    this.titleEl = head.createDiv({ cls: "mkt-title", text: spec.id });
    return head;
  }

  private buildFooter() {
    const foot = this.root.createDiv({ cls: "mkt-foot" });
    this.dotEl = foot.createSpan({ cls: "mkt-dot" });
    this.statusEl = foot.createSpan({ cls: "mkt-status" });
    this.errEl = this.root.createDiv({ cls: "mkt-error" });
  }

  private buildEvent(spec: MarketSpec) {
    this.root.addClass("mkt-event");
    this.buildFrame(spec);
    this.detailEl = this.root.createDiv({ cls: "mkt-detail" });
    this.answersEl = this.root.createDiv({ cls: "mkt-answers" });
    this.emptyEl = this.root.createDiv({ cls: "mkt-detail", text: "No answers listed" });
    this.emptyEl.hide();
    this.moreBtn = this.root.createDiv({ cls: "mkt-more" }).createEl("button", { cls: "mkt-more-btn" });
    this.moreBtn.hide();
    this.moreBtn.addEventListener("click", () => {
      this.showAll = !this.showAll;
      if (this.last?.event) this.renderEvent(this.last.event);
    });
    this.buildFooter();
  }

  private buildMarket(spec: MarketSpec) {
    this.buildFrame(spec);
    const body = this.root.createDiv({ cls: "mkt-body" });
    this.probEl = body.createDiv({ cls: "mkt-prob", text: "…" });
    this.sparkEl = body.createDiv({ cls: "mkt-spark" });
    this.detailEl = this.root.createDiv({ cls: "mkt-detail" });
    this.buildFooter();
  }

  onunload() {
    this.unloaded = true;
    this.observer?.disconnect();
    this.sub?.unsubscribe();
    if (this.clock !== null) window.clearInterval(this.clock);
  }

  private render() {
    const q = this.last;
    if (!q) return;
    if (q.title) {
      this.titleEl.empty();
      if (q.url) this.titleEl.createEl("a", { text: q.title, href: q.url, cls: "external-link" });
      else this.titleEl.setText(q.title);
    }
    if (q.event) { this.renderEvent(q.event); this.renderFooter(); return; }
    if (!this.probEl) return;
    const h = headline(q);
    this.probEl.setText(h === undefined ? "—" : pct(h, h < 0.1 || h > 0.9 ? 1 : 0));
    if (this.resolved?.provider === "manifold") {
      // An automated market maker: one probability, no order book to show.
      this.probEl.setAttr("title", "Manifold's current probability");
      this.detailEl.setText("Play-money market · no bid/ask");
    } else {
      this.probEl.setAttr("title", "Mid of bid/ask when the spread is ≤10 pts, else last trade");
      const outcome = q.outcome && q.outcome !== "Yes" ? `${q.outcome} · ` : "";
      this.detailEl.setText(`${outcome}bid ${pct(q.bid)} · ask ${pct(q.ask)} · last ${pct(q.last)}`);
    }
    this.renderSpark(q.history);
    this.renderFooter();
  }

  /** The event's answers, most likely first (or in the event's own order), with moves since the card opened. */
  private renderEvent(e: EventQuote) {
    const done = settledSummary(e);
    this.detailEl.setText(done ?? eventSummary(e));
    const rows = shownAnswers(e);
    this.emptyEl.toggle(!rows.length && !done);
    const limit = e.ordered ? ORDERED_ROWS : EVENT_ROWS;
    const shown = this.showAll ? rows : rows.slice(0, limit);
    while (this.rowEls.length < shown.length) {
      const row = this.answersEl.createDiv({ cls: "mkt-answer" });
      const name = row.createSpan({ cls: "mkt-answer-name" });
      const fill = row.createSpan({ cls: "mkt-answer-bar" }).createSpan({ cls: "mkt-answer-fill" });
      const p = row.createSpan({ cls: "mkt-answer-p" });
      const move = row.createSpan({ cls: "mkt-answer-move" });
      this.rowEls.push({ row, name, fill, p, move });
    }
    while (this.rowEls.length > shown.length) this.rowEls.pop()!.row.remove();
    shown.forEach((a, i) => {
      const el = this.rowEls[i];
      const p = answerPrice(a);
      el.row.toggleClass("is-stale", !a.live);
      el.row.toggleClass("is-closed", a.state === "closed");
      const why = a.state === "closed" ? "Trading has closed; waiting for the result" : !a.live ? "Not streamed: updated from Polymarket every 5 minutes" : "";
      if (why) el.row.setAttr("title", why); else el.row.removeAttribute("title");
      el.name.setText(a.name);
      el.fill.setCssStyles({ width: `${Math.round((p ?? 0) * 100)}%` });
      el.p.setText(p === undefined ? "—" : pct(p, p < 0.1 || p > 0.9 ? 1 : 0));
      const m = moveOf(a);
      const show = m !== undefined && Math.abs(m) >= 0.5;
      el.move.setText(show ? `${m > 0 ? "▲" : "▼"} ${Math.abs(m).toFixed(1)}` : "");
      el.move.toggleClass("is-up", show && m > 0);
      el.move.toggleClass("is-down", show && m < 0);
      if (show) el.move.setAttr("title", `${m > 0 ? "Up" : "Down"} ${Math.abs(m).toFixed(1)} points since this card started`);
      else el.move.removeAttribute("title");
    });
    this.moreBtn.toggle(rows.length > limit);
    this.moreBtn.setText(this.showAll ? "Show fewer" : `Show all ${rows.length} answers`);
  }

  private renderFooter() {
    const q = this.last;
    if (!q || !this.dotEl) return;
    this.dotEl.className = `mkt-dot mkt-${q.status}`;
    const via = q.transport === "stream" ? "WebSocket stream" : "REST poll";
    const slow = q.event?.answers.filter((a) => a.state === "open" && !a.live).length ?? 0;
    const note = q.event ? (slow ? ` · ${slow} answer${slow === 1 ? "" : "s"} every 5 min` : "") : ` · ${q.updates} updates`;
    this.statusEl.setText(`${STATUS_LABEL[q.status]} · ${via} · updated ${ago(q.updatedAt)}${note}`);
    this.errEl.setText(q.error ?? "");
    this.errEl.toggleClass("is-hidden", !q.error);
  }

  private renderSpark(history: [number, number][]) {
    this.sparkEl.empty();
    if (history.length < 2) {
      this.sparkEl.setAttr("title", "Price changes this session will draw here");
      return;
    }
    const W = 120, H = 32;
    const ys = history.map((p) => p[1]);
    let lo = Math.min(...ys), hi = Math.max(...ys);
    if (hi - lo < 0.02) { const mid = (hi + lo) / 2; lo = mid - 0.01; hi = mid + 0.01; }
    const t0 = history[0][0], t1 = history[history.length - 1][0] || t0 + 1;
    const pts = history.map(([t, y]) => {
      const x = t1 === t0 ? W : ((t - t0) / (t1 - t0)) * W;
      return `${x.toFixed(1)},${(H - ((y - lo) / (hi - lo)) * H).toFixed(1)}`;
    }).join(" ");
    const ns = "http://www.w3.org/2000/svg";
    const svg = activeDocument.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("width", String(W));
    svg.setAttribute("height", String(H));
    const line = activeDocument.createElementNS(ns, "polyline");
    line.setAttribute("points", pts);
    line.setAttribute("fill", "none");
    line.setAttribute("stroke", "currentColor");
    line.setAttribute("stroke-width", "1.5");
    svg.appendChild(line);
    this.sparkEl.appendChild(svg);
    this.sparkEl.setAttr("title", `${history.length} price changes this session (${pct(lo)}–${pct(hi)})`);
  }
}

export class MarketErrorEmbed extends MarkdownRenderChild {
  constructor(el: HTMLElement, private msg: string) { super(el); }
  onload() {
    this.containerEl.createDiv({ cls: "mkt-embed mkt-invalid", text: this.msg });
  }
}
