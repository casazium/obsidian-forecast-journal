import { MarkdownRenderChild } from "obsidian";
import { MarketHub, Subscription } from "./hub";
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

export class MarketEmbed extends MarkdownRenderChild {
  private sub: Subscription | null = null;
  private observer: IntersectionObserver | null = null;
  private last: Quote | null = null;
  private clock: number | null = null;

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
    const root = this.containerEl.createDiv({ cls: "mkt-embed" });
    const head = root.createDiv({ cls: "mkt-head" });
    head.createSpan({ cls: "mkt-provider", text: PROVIDER_NAME[this.spec.provider] });
    this.titleEl = head.createDiv({ cls: "mkt-title", text: this.spec.id });
    const body = root.createDiv({ cls: "mkt-body" });
    this.probEl = body.createDiv({ cls: "mkt-prob", text: "…" });
    this.sparkEl = body.createDiv({ cls: "mkt-spark" });
    this.detailEl = root.createDiv({ cls: "mkt-detail" });
    const foot = root.createDiv({ cls: "mkt-foot" });
    this.dotEl = foot.createSpan({ cls: "mkt-dot" });
    this.statusEl = foot.createSpan({ cls: "mkt-status" });
    this.errEl = root.createDiv({ cls: "mkt-error" });

    this.sub = this.hub.subscribe(this.spec, (q) => { this.last = q; this.render(); });

    // Only run the feed while this embed is actually on screen.
    this.observer = new IntersectionObserver((entries) => {
      for (const en of entries) this.sub?.setVisible(en.isIntersecting);
    });
    this.observer.observe(root);

    // Refresh the "updated Xs ago" label.
    this.clock = window.setInterval(() => this.renderFooter(), 1000);
  }

  onunload() {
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
    const h = headline(q);
    this.probEl.setText(h === undefined ? "—" : pct(h, h < 0.1 || h > 0.9 ? 1 : 0));
    if (this.spec.provider === "manifold") {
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

  private renderFooter() {
    const q = this.last;
    if (!q) return;
    this.dotEl.className = `mkt-dot mkt-${q.status}`;
    const via = q.transport === "stream" ? "WebSocket stream" : "REST poll";
    this.statusEl.setText(`${STATUS_LABEL[q.status]} · ${via} · updated ${ago(q.updatedAt)} · ${q.updates} updates`);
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
