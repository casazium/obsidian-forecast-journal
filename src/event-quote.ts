import { GammaEvent, GammaMarket, KalshiEventResponse, KalshiMarket, ManifoldMarket, parseList, toNum } from "./api";
import { isManifoldMulti, manifoldAnswers } from "./manifold-multi";
import { priceOf } from "./types";

/**
 * Live event cards (```market``` blocks given a Kalshi event, Polymarket event or Manifold multiple choice question): the answers, their
 * prices, order, movement and footer text. Pure, so the feeds and the card share tested logic.
 */

/** Still trading; trading closed but no result yet; or settled YES / NO / void. */
export type AnswerStatus = "open" | "closed" | "yes" | "no" | "void";

export interface AnswerQuote {
  /** The answer's market: Kalshi ticker or Polymarket market slug. */
  id: string;
  name: string;
  /** Polymarket: the YES token streamed for this answer. */
  token?: string;
  state: AnswerStatus;
  bid?: number;
  ask?: number;
  last?: number;
  /** Polymarket's listed price, the last resort when there's no book or trade. */
  listed?: number;
  /** The first live price this session: moves are measured from it. */
  base?: number;
  /** Price read live (polled, or streamed) rather than from Polymarket's cached copy of the event. */
  live: boolean;
  /** Position in the event's own order (ranges, thresholds), when it has one. */
  order?: number;
}

export interface EventQuote {
  /** Only one answer can win. */
  exclusive: boolean;
  /** Answers in display order. */
  answers: AnswerQuote[];
  /** The order is the event's own (ranges, ladders), not by price. */
  ordered: boolean;
  /** When the answers were last put in price order. */
  rankedAt?: number;
}

/** Answers aren't re-sorted more often than this, so rows don't jump while you read. */
export const RERANK_MS = 60_000;
/** Most Polymarket answers streamed per card; the rest update from the event every few minutes. */
export const STREAM_CAP = 40;
/** How far past the cap an already-streamed answer can slip before it's dropped (fewer reconnects). */
export const STREAM_SLACK = 10;

const settled = (a: AnswerQuote) => a.state === "yes" || a.state === "no" || a.state === "void";

/** An answer's price: 1 or 0 once settled, nothing if void, else its book (see priceOf), else the listed price. */
export function answerPrice(a: AnswerQuote): number | undefined {
  if (a.state === "yes") return 1;
  if (a.state === "no") return 0;
  if (a.state === "void") return undefined;
  return priceOf(a.bid, a.ask, a.last) ?? a.listed;
}

/** Points moved since the first live price (rounded to 0.1 pt), or undefined if there's no baseline yet. */
export function moveOf(a: AnswerQuote): number | undefined {
  const p = answerPrice(a);
  if (a.base === undefined || p === undefined || settled(a)) return undefined;
  return Math.round((p - a.base) * 1000) / 10;
}

const byName = (a: AnswerQuote, b: AnswerQuote) => a.name.localeCompare(b.name);

/** Open answers by price (unpriced last, ties by name), then closed ones awaiting a result, then settled. */
export function byPrice(answers: AnswerQuote[]): AnswerQuote[] {
  const tier = (a: AnswerQuote) => (a.state === "open" ? 0 : a.state === "closed" ? 1 : 2);
  return [...answers].sort((a, b) => tier(a) - tier(b) || (answerPrice(b) ?? -1) - (answerPrice(a) ?? -1) || byName(a, b));
}

/** The event's own order: by `order`, then name. */
function byOrder(answers: AnswerQuote[]): AnswerQuote[] {
  return [...answers].sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || byName(a, b));
}

/**
 * A fresh read of the event merged into what the card already has. Prices streamed live aren't
 * overwritten by Polymarket's cached copy; each answer keeps its first live price as the baseline for
 * moves (or takes it now, if this read is live). Then the answers are put in order: the event's own, or
 * by price at most once a minute unless answers came or went.
 */
export function mergeEvent(prev: EventQuote | undefined, next: EventQuote, now: number): EventQuote {
  const old = new Map((prev?.answers ?? []).map((a) => [a.id, a]));
  const answers = next.answers.map((a) => {
    const p = old.get(a.id);
    const keepLive = !!p?.live && !a.live && a.state === "open";
    const merged: AnswerQuote = keepLive ? { ...a, bid: p.bid, ask: p.ask, last: p.last, live: true } : { ...a };
    merged.base = p?.base ?? (merged.live ? answerPrice(merged) : undefined);
    return merged;
  });
  if (next.ordered) return { ...next, answers: byOrder(answers), rankedAt: now };
  const sameSet = !!prev && prev.answers.length === answers.length && answers.every((a) => old.has(a.id));
  if (sameSet && prev.rankedAt !== undefined && now - prev.rankedAt < RERANK_MS) {
    const pos = new Map(prev.answers.map((a, i) => [a.id, i]));
    return { ...next, answers: answers.sort((a, b) => pos.get(a.id)! - pos.get(b.id)!), rankedAt: prev.rankedAt };
  }
  return { ...next, answers: byPrice(answers), rankedAt: now };
}

/** Re-sorts by price if the last sort is a minute old (event order never changes). */
export function rerank(e: EventQuote, now: number): EventQuote {
  if (e.ordered || (e.rankedAt !== undefined && now - e.rankedAt < RERANK_MS)) return e;
  return { ...e, answers: byPrice(e.answers), rankedAt: now };
}

/**
 * A stream update for one token. Returns the updated event, or undefined if no answer has that token
 * (Polymarket also sends the NO side's changes). The answer becomes live and, the first time it has a
 * price, takes it as its baseline.
 */
export function applyStream(e: EventQuote, token: string, patch: { bid?: number; ask?: number; last?: number }): EventQuote | undefined {
  const i = e.answers.findIndex((a) => a.token === token);
  if (i < 0) return undefined;
  const a: AnswerQuote = { ...e.answers[i], live: true };
  if (patch.bid !== undefined) a.bid = patch.bid;
  if (patch.ask !== undefined) a.ask = patch.ask;
  if (patch.last !== undefined) a.last = patch.last;
  if (a.base === undefined) {
    const p = priceOf(a.bid, a.ask, a.last);
    if (p !== undefined) a.base = p;
  }
  const answers = [...e.answers];
  answers[i] = a;
  return { ...e, answers };
}

/**
 * Which tokens to stream: the open answers near the top of the display order, at most `cap`. One that's
 * already streamed stays while it's within `cap + slack`, so small reshuffles don't reconnect the socket.
 */
export function streamTokens(e: EventQuote, current: ReadonlySet<string>, cap = STREAM_CAP, slack = STREAM_SLACK): string[] {
  const open = e.answers.filter((a) => a.state === "open" && a.token).map((a) => a.token!);
  const keep = open.slice(0, cap + slack).filter((t) => current.has(t)).slice(0, cap);
  const out = new Set(keep);
  for (const t of open) {
    if (out.size >= cap) break;
    out.add(t);
  }
  return [...out];
}

/** The answers the card lists: still trading or awaiting a result, in display order. */
export function shownAnswers(e: EventQuote): AnswerQuote[] {
  return e.answers.filter((a) => !settled(a));
}

/**
 * The card's summary line. Exclusive events: what the listed answers add up to (over 100% is the
 * market's margin; under means answers aren't all listed or priced). Otherwise: several can win.
 */
export function eventSummary(e: EventQuote): string {
  if (!e.exclusive) return "Several answers can win";
  const total = shownAnswers(e).filter((a) => a.state === "open").reduce((s, a) => s + (answerPrice(a) ?? 0), 0);
  const pct = Math.round(total * 100);
  return pct > 100 ? `Prices add up to ${pct}% (the extra is the market's margin)` : `Listed answers total ${pct}%`;
}

/** Once nothing is trading or awaiting a result: who won. Undefined while the event is still going. */
export function settledSummary(e: EventQuote): string | undefined {
  if (!e.answers.length || shownAnswers(e).length) return undefined;
  const yes = e.answers.filter((a) => a.state === "yes").map((a) => a.name);
  if (yes.length === 1 && e.exclusive) return `Settled: ${yes[0]}`;
  if (yes.length) return `Winners: ${yes.join(", ")}`;
  return e.answers.every((a) => a.state === "void") ? "Voided" : "No answer won";
}

// ---------- Reading the events ----------

/** Kalshi market result/status → answer status. A market not active and without a result is awaiting one. */
function kalshiStatus(m: KalshiMarket): AnswerStatus {
  const r = (m.result ?? "").toLowerCase();
  if (r === "yes" || r === "no") return r;
  if (r === "void" || r === "voided") return "void";
  return !m.status || m.status === "active" ? "open" : "closed";
}

/** A Kalshi `/events/{ticker}` response as an event card's answers (all live: it's polled). */
export function kalshiEventQuote(res: KalshiEventResponse | null | undefined): { title: string; event: EventQuote } | undefined {
  const ev = res?.event;
  if (!ev?.event_ticker) return undefined;
  const markets = (Array.isArray(res?.markets) ? res.markets : []).filter((m) => typeof m?.ticker === "string" && m.ticker);
  // Ranges and thresholds ("1.1% to 1.5%", "425+") read in their own order, not by price.
  // Only when every answer has a numeric bound: candidate lists come with strike_type "custom" and none.
  const strikes = markets.length > 0 && markets.every((m) => typeof m.floor_strike === "number" || typeof m.cap_strike === "number");
  const answers: AnswerQuote[] = markets.map((m) => ({
    id: m.ticker!,
    name: (m.yes_sub_title ?? "").trim() || m.ticker!,
    state: kalshiStatus(m),
    bid: toNum(m.yes_bid_dollars),
    ask: toNum(m.yes_ask_dollars),
    last: toNum(m.last_price_dollars),
    live: true,
  }));
  if (strikes) {
    // Rank by (floor, cap): "below x" first, "above y" last.
    const sorted = [...markets].sort((a, b) => (num(a.floor_strike, -Infinity) - num(b.floor_strike, -Infinity)) || (num(a.cap_strike, Infinity) - num(b.cap_strike, Infinity)));
    const pos = new Map(sorted.map((m, i) => [m.ticker, i]));
    for (const a of answers) a.order = pos.get(a.id);
  }
  const sub = (ev.sub_title ?? "").trim();
  const title = ev.title ?? ev.event_ticker;
  return { title: sub && !title.includes(sub) ? `${title} (${sub})` : title, event: { exclusive: ev.mutually_exclusive === true, answers, ordered: strikes } };
}

const num = (v: unknown, dflt: number) => (typeof v === "number" && Number.isFinite(v) ? v : dflt);

/** Gamma market → answer status. Closed without a clean 1/0 or 50-50 result is awaiting one. */
function gammaStatus(m: GammaMarket): AnswerStatus {
  if (!m.closed) return "open";
  const p = parseList(m.outcomePrices).map(Number);
  if (p.length === 2 && p[0] === 0.5 && p[1] === 0.5) return "void";
  if (p[0] === 1 && p[1] === 0) return "yes";
  if (p[0] === 0 && p[1] === 1) return "no";
  return "closed";
}

/** Answer names that are numbers or ranges ("<20", "20-39", "$100k+") read in the event's own order. */
const NUMERIC_NAME = /^[<>≤≥~]?\s*[$€£]?\d/;

/**
 * A Polymarket Gamma event as an event card's answers, seeded from Gamma's (cached) prices: not live
 * until the stream sends them. Archived markets and placeholders (inactive and not closed) are left out.
 */
export function gammaEventQuote(e: GammaEvent | null | undefined): { title: string; url: string; event: EventQuote } | undefined {
  if (!e?.slug) return undefined;
  const markets = (Array.isArray(e.markets) ? e.markets : [])
    .filter((m) => typeof m?.slug === "string" && m.slug && !m.archived && !(m.active === false && !m.closed));
  const answers: AnswerQuote[] = markets.map((m, i) => ({
    id: m.slug!,
    name: (m.groupItemTitle ?? "").trim() || m.question || m.slug!,
    token: parseList(m.clobTokenIds)[0] || undefined,
    state: gammaStatus(m),
    bid: toNum(m.bestBid),
    ask: toNum(m.bestAsk),
    last: toNum(m.lastTradePrice),
    listed: toNum(parseList(m.outcomePrices)[0]),
    live: false,
    order: num(Number(m.groupItemThreshold), i),
  }));
  const ordered = answers.length > 0 && answers.every((a) => NUMERIC_NAME.test(a.name));
  if (!ordered) for (const a of answers) delete a.order;
  return { title: e.title ?? e.slug, url: `https://polymarket.com/event/${e.slug}`, event: { exclusive: e.negRisk === true, answers, ordered } };
}

/**
 * A Manifold multiple choice question as an event card's answers (all live: it's polled). Manifold is an
 * automated market maker, so each answer has one probability and no book. Past its close time and not yet
 * resolved, the answers are awaiting a result. Undefined for anything that isn't a multiple choice question.
 */
export function manifoldEventQuote(m: ManifoldMarket | null | undefined, now: number): { title: string; url?: string; event: EventQuote } | undefined {
  if (!m?.slug || !isManifoldMulti(m)) return undefined;
  const closed = !m.isResolved && typeof m.closeTime === "number" && m.closeTime <= now;
  const answers: AnswerQuote[] = manifoldAnswers(m).map((a, i) => ({
    id: a.id,
    name: a.name,
    state: a.state === "open" && closed ? "closed" : a.state,
    ...(a.state === "open" && a.p !== undefined ? { listed: a.p } : {}),
    live: true,
    order: a.index ?? i,
  }));
  const ordered = answers.length > 0 && answers.every((a) => NUMERIC_NAME.test(a.name));
  if (!ordered) for (const a of answers) delete a.order;
  return { title: m.question ?? m.slug, ...(m.url ? { url: m.url } : {}), event: { exclusive: m.shouldAnswersSumToOne === true, answers, ordered } };
}
