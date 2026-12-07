import { requestUrl } from "obsidian";
import { MANIFOLD, ManifoldMarket } from "./api";
import { FatalFeedError, PollFeed } from "./poll-feed";
import { Quote } from "./types";

/** Manifold: public REST API, polled (no key). Yes/no questions only; the price is the YES probability. */
export class ManifoldFeed extends PollFeed {
  constructor(private slug: string, pollSeconds: () => number) {
    super(pollSeconds);
  }

  protected async poll(): Promise<Partial<Quote>> {
    const res = await requestUrl({ url: `${MANIFOLD}/slug/${encodeURIComponent(this.slug)}`, throw: false });
    if (res.status === 404) throw new FatalFeedError(`Manifold question ${this.slug} not found`);
    if (res.status === 429) throw new Error("Manifold rate limit (429), backing off");
    if (res.status >= 400) throw new Error(`Manifold HTTP ${res.status}`);
    const m = res.json as ManifoldMarket | null;
    if (!m?.slug) throw new Error("Unexpected Manifold response");
    if (m.outcomeType !== "BINARY") throw new FatalFeedError("Only yes/no Manifold questions can be shown");
    const p = typeof m.probability === "number" && m.probability >= 0 && m.probability <= 1 ? m.probability : undefined;
    const closed = m.isResolved || (m.closeTime !== undefined && m.closeTime <= Date.now());
    return {
      title: m.question ?? this.slug,
      outcome: "Yes",
      url: m.url,
      last: p,
      status: closed ? "stale" : "live",
      error: m.isResolved ? `Resolved ${m.resolution ?? ""}`.trim() : closed ? "Trading has closed" : undefined,
    };
  }
}
