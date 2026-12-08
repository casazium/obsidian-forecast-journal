import { requestUrl } from "obsidian";
import { GammaEvent, GammaMarket, KalshiEventResponse, MANIFOLD, ManifoldMarket } from "./api";
import { MarketSpec } from "./types";

const GAMMA = "https://gamma-api.polymarket.com";

/** One read: the JSON on 200, null on 404, and an error for anything else (rate limit, server, network). */
async function read<T>(url: string, site: string): Promise<T | null> {
  const res = await requestUrl({ url, throw: false });
  if (res.status === 404) return null;
  if (res.status === 429) throw new Error(`${site} rate limit (429), will retry`);
  if (res.status >= 400) throw new Error(`${site} HTTP ${res.status}`);
  return res.json as T;
}

/**
 * What a ```market``` block names: a single market (the spec as given), a one-market event (the spec of
 * that market), or an event with several markets (`kind: "event"`). A Manifold multiple choice question is
 * an event too. The market is tried first, since
 * that's what most blocks are. Anything neither site knows comes back as given, for the market card to
 * report "not found". Rate limits and server or network errors throw, so the caller can try again later.
 */
export async function detectKind(spec: MarketSpec, kalshiBase: string): Promise<MarketSpec> {
  if (spec.kind === "event") return spec;
  if (spec.provider === "manifold") {
    // A multiple choice question shows as an event card of its answers; anything else as a question.
    const m = await read<ManifoldMarket>(`${MANIFOLD}/slug/${encodeURIComponent(spec.id)}`, "Manifold");
    return m?.outcomeType === "MULTIPLE_CHOICE" && m.slug ? { provider: "manifold", id: m.slug, kind: "event" } : spec;
  }
  if (spec.provider === "kalshi") {
    const b = kalshiBase.replace(/\/$/, "");
    const id = encodeURIComponent(spec.id);
    if ((await read<unknown>(`${b}/markets/${id}`, "Kalshi")) !== null) return spec;
    const ev = await read<KalshiEventResponse>(`${b}/events/${id}?with_nested_markets=false`, "Kalshi");
    if (!ev?.event) return spec;
    const tickers = (Array.isArray(ev.markets) ? ev.markets : []).map((m) => m?.ticker).filter((t): t is string => typeof t === "string" && !!t);
    return tickers.length === 1 ? { provider: "kalshi", id: tickers[0] } : { provider: "kalshi", id: ev.event.event_ticker ?? spec.id, kind: "event" };
  }
  // Polymarket. An outcome line only makes sense for one market.
  if (spec.outcome) return spec;
  const id = encodeURIComponent(spec.id);
  const m = await read<GammaMarket>(`${GAMMA}/markets/slug/${id}`, "Polymarket");
  if (m?.slug) return spec;
  const ev = await read<GammaEvent>(`${GAMMA}/events/slug/${id}`, "Polymarket");
  if (!ev?.slug) return spec;
  // Placeholders (inactive and not closed) and archived markets aren't answers.
  const slugs = (Array.isArray(ev.markets) ? ev.markets : [])
    .filter((x) => typeof x?.slug === "string" && x.slug && !x.archived && !(x.active === false && !x.closed))
    .map((x) => x.slug!);
  return slugs.length === 1 ? { provider: "polymarket", id: slugs[0] } : { provider: "polymarket", id: ev.slug, kind: "event" };
}
