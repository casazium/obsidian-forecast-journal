import { manifold, ok, routes } from "../helpers";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { __requests, __setRequestHandler } from "obsidian";
import {
  AnswerQuote, EventQuote, RERANK_MS, STREAM_CAP, answerPrice, applyStream, byPrice, eventSummary, gammaEventQuote,
  kalshiEventQuote, manifoldEventQuote, mergeEvent, moveOf, rerank, settledSummary, shownAnswers, streamTokens,
} from "../../src/event-quote";
import { detectKind } from "../../src/detect";
import { KalshiEventFeed, ManifoldEventFeed, PolymarketEventFeed, REREAD_MS } from "../../src/event-feeds";
import { MarketHub } from "../../src/hub";
import { PolymarketSocket, TokenSink } from "../../src/polymarket";
import type { MarketSpec } from "../../src/types";

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

class FakeWS {
  static OPEN = 1;
  static all: FakeWS[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeWS.all.push(this); }
  send(d: string) { this.sent.push(d); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  msg(d: unknown) { this.onmessage?.({ data: typeof d === "string" ? d : JSON.stringify(d) }); }
  drop() { this.readyState = 3; this.onclose?.(); }
}
(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWS;
const lastWS = () => FakeWS.all[FakeWS.all.length - 1];
const subscribed = (ws: FakeWS) => (JSON.parse(ws.sent[0]) as { assets_ids: string[] }).assets_ids;

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
  FakeWS.all = [];
});
afterEach(() => { mock.timers.reset(); __setRequestHandler(null); });

const A = (id: string, o: Partial<AnswerQuote> = {}): AnswerQuote => ({ id, name: id.toUpperCase(), state: "open", live: true, ...o });
const E = (answers: AnswerQuote[], o: Partial<EventQuote> = {}): EventQuote => ({ exclusive: true, answers, ordered: false, ...o });
const near = (a: number | undefined, b: number) => assert.ok(a !== undefined && Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);
const ids = (e: EventQuote | AnswerQuote[]) => (Array.isArray(e) ? e : e.answers).map((a) => a.id);

// ---------- pure ----------

describe("answerPrice and moveOf", () => {
  it("prices settled answers at 1 or 0, void at nothing", () => {
    assert.equal(answerPrice(A("a", { state: "yes", bid: 0.2, ask: 0.3 })), 1);
    assert.equal(answerPrice(A("a", { state: "no", last: 0.9 })), 0);
    assert.equal(answerPrice(A("a", { state: "void", last: 0.4 })), undefined);
  });
  it("prices open and closed answers by their book, else Polymarket's listed price", () => {
    assert.equal(answerPrice(A("a", { bid: 0.4, ask: 0.5 })), 0.45);
    assert.equal(answerPrice(A("a", { state: "closed", bid: 0.1, ask: 0.9, last: 0.3 })), 0.3);
    assert.equal(answerPrice(A("a", { listed: 0.07 })), 0.07);
    assert.equal(answerPrice(A("a", { bid: 0.1, listed: 0.07 })), 0.07); // a one-sided book isn't a price
    assert.equal(answerPrice(A("a")), undefined);
  });
  it("measures moves in points from the baseline, rounded to 0.1", () => {
    assert.equal(moveOf(A("a", { base: 0.3, last: 0.3456 })), 4.6);
    assert.equal(moveOf(A("a", { base: 0.3, last: 0.25 })), -5);
    assert.equal(moveOf(A("a", { base: 0.3, last: 0.3 })), 0);
  });
  it("has no move without a baseline, without a price, or once settled", () => {
    assert.equal(moveOf(A("a", { last: 0.3 })), undefined);
    assert.equal(moveOf(A("a", { base: 0.3 })), undefined);
    assert.equal(moveOf(A("a", { base: 0.3, state: "yes" })), undefined);
    assert.equal(moveOf(A("a", { base: 0.3, state: "void" })), undefined);
  });
});

describe("byPrice", () => {
  it("puts open answers first by price, then unpriced by name, then closed, then settled", () => {
    const got = byPrice([
      A("s", { state: "no" }), A("c", { state: "closed", last: 0.9 }), A("z"), A("y"),
      A("lo", { last: 0.1 }), A("hi", { last: 0.6 }), A("tie2", { last: 0.3 }), A("tie1", { last: 0.3 }),
    ]);
    assert.deepEqual(ids(got), ["hi", "tie1", "tie2", "lo", "y", "z", "c", "s"]);
  });
});

describe("mergeEvent", () => {
  it("sorts a first read by price, and takes live prices as baselines", () => {
    const e = mergeEvent(undefined, E([A("a", { last: 0.2 }), A("b", { last: 0.5 }), A("c", { live: false, last: 0.3 })]), 0);
    assert.deepEqual(ids(e), ["b", "c", "a"]);
    assert.deepEqual(e.answers.map((a) => a.base), [0.5, undefined, 0.2]);
    assert.equal(e.rankedAt, 0);
  });
  it("keeps prices streamed live over a cached read, but takes the new state and name", () => {
    const prev = E([A("a", { bid: 0.4, ask: 0.42, base: 0.35, token: "t" })], { rankedAt: 0 });
    const e = mergeEvent(prev, E([A("a", { name: "Renamed", live: false, bid: 0.1, ask: 0.2, token: "t" })]), 1);
    assert.deepEqual([e.answers[0].bid, e.answers[0].ask, e.answers[0].live, e.answers[0].name, e.answers[0].base], [0.4, 0.42, true, "Renamed", 0.35]);
  });
  it("takes the cached read once the answer has settled or closed", () => {
    const prev = E([A("a", { bid: 0.4, ask: 0.42 }), A("b", { bid: 0.4, ask: 0.42 })], { rankedAt: 0 });
    const e = mergeEvent(prev, E([A("a", { live: false, state: "yes" }), A("b", { live: false, state: "closed", last: 0.9 })]), 1);
    assert.deepEqual(e.answers.map((a) => [a.state, a.live, a.last]), [["yes", false, undefined], ["closed", false, 0.9]]); // order kept within the minute
  });
  it("overwrites an answer that wasn't live with the new read, and keeps its baseline", () => {
    const prev = E([A("a", { live: false, last: 0.2, base: 0.1 })], { rankedAt: 0 });
    const e = mergeEvent(prev, E([A("a", { live: false, last: 0.3 })]), 1);
    assert.deepEqual([e.answers[0].last, e.answers[0].base], [0.3, 0.1]);
  });
  it("keeps the order for a minute, then re-sorts by price", () => {
    const prev = mergeEvent(undefined, E([A("a", { last: 0.5 }), A("b", { last: 0.3 })]), 0);
    const flipped = E([A("a", { last: 0.2 }), A("b", { last: 0.6 })]);
    assert.deepEqual(ids(mergeEvent(prev, flipped, RERANK_MS - 1)), ["a", "b"]);
    assert.equal(mergeEvent(prev, flipped, RERANK_MS - 1).rankedAt, 0);
    assert.deepEqual(ids(mergeEvent(prev, flipped, RERANK_MS)), ["b", "a"]);
  });
  it("re-sorts at once when answers come or go, or the last sort time is unknown", () => {
    const prev = mergeEvent(undefined, E([A("a", { last: 0.5 }), A("b", { last: 0.3 })]), 0);
    assert.deepEqual(ids(mergeEvent(prev, E([A("a", { last: 0.2 }), A("b", { last: 0.6 }), A("c", { last: 0.1 })]), 1)), ["b", "a", "c"]);
    assert.deepEqual(ids(mergeEvent(prev, E([A("a", { last: 0.2 }), A("c", { last: 0.6 })]), 1)), ["c", "a"]);
    assert.deepEqual(ids(mergeEvent({ ...prev, rankedAt: undefined }, E([A("a", { last: 0.2 }), A("b", { last: 0.6 })]), 1)), ["b", "a"]);
  });
  it("keeps an event's own order (ranges), unordered ones last by name", () => {
    const e = mergeEvent(undefined, E([A("hi", { order: 2, last: 0.9 }), A("lo", { order: 0, last: 0.1 }), A("z"), A("mid", { order: 1 }), A("y")], { ordered: true }), 5);
    assert.deepEqual(ids(e), ["lo", "mid", "hi", "y", "z"]);
    assert.equal(e.rankedAt, 5);
  });
});

describe("rerank", () => {
  const e = E([A("a", { last: 0.1 }), A("b", { last: 0.9 })], { rankedAt: 0 });
  it("leaves the order alone within a minute, or for an ordered event", () => {
    assert.equal(rerank(e, RERANK_MS - 1), e);
    assert.equal(rerank({ ...e, ordered: true }, 10 * RERANK_MS).answers, e.answers);
  });
  it("re-sorts after a minute, or if it was never sorted", () => {
    assert.deepEqual(ids(rerank(e, RERANK_MS)), ["b", "a"]);
    assert.equal(rerank(e, RERANK_MS).rankedAt, RERANK_MS);
    assert.deepEqual(ids(rerank({ ...e, rankedAt: undefined }, 0)), ["b", "a"]);
  });
});

describe("applyStream", () => {
  const e = E([A("a", { token: "ta", live: false, bid: 0.1, ask: 0.9 }), A("b", { token: "tb", live: false })]);
  it("ignores a token no answer has (Polymarket also sends the NO side)", () => assert.equal(applyStream(e, "no-side", { bid: 0.5 }), undefined));
  it("applies the fields given, marks the answer live and takes its first price as the baseline", () => {
    const n = applyStream(e, "ta", { bid: 0.4, ask: 0.44 })!;
    assert.deepEqual([n.answers[0].bid, n.answers[0].ask, n.answers[0].live], [0.4, 0.44, true]);
    near(n.answers[0].base, 0.42);
    assert.equal(e.answers[0].bid, 0.1); // not mutated
    const m = applyStream(n, "ta", { last: 0.5 })!;
    assert.deepEqual([m.answers[0].bid, m.answers[0].last, m.answers[0].base], [0.4, 0.5, n.answers[0].base]);
    const k = applyStream(n, "ta", { bid: undefined, ask: 0.5 })!;
    assert.deepEqual([k.answers[0].bid, k.answers[0].ask], [0.4, 0.5]);
  });
  it("leaves the baseline unset while there's still no price", () => {
    const n = applyStream(e, "tb", { bid: 0.3 })!;
    assert.deepEqual([n.answers[1].live, n.answers[1].base], [true, undefined]);
    near(applyStream(n, "tb", { ask: 0.35 })!.answers[1].base, 0.325);
  });
});

describe("streamTokens", () => {
  const many = (n: number) => E(Array.from({ length: n }, (_, i) => A(`m${i}`, { token: `t${i}` })));
  it("streams the top open answers, up to the cap", () => {
    assert.deepEqual(streamTokens(many(5), new Set(), 3), ["t0", "t1", "t2"]);
    assert.equal(streamTokens(many(50), new Set()).length, STREAM_CAP);
  });
  it("skips answers that aren't trading or have no token", () => {
    const e = E([A("a", { token: "ta", state: "closed" }), A("b"), A("c", { token: "tc" }), A("d", { token: "td", state: "yes" })]);
    assert.deepEqual(streamTokens(e, new Set()), ["tc"]);
  });
  it("keeps an answer already streamed while it's within the slack, and drops it beyond", () => {
    const e = many(20);
    assert.deepEqual(streamTokens(e, new Set(["t4"]), 3, 2), ["t4", "t0", "t1"]);
    assert.deepEqual(streamTokens(e, new Set(["t5"]), 3, 2), ["t0", "t1", "t2"]);
    assert.deepEqual(streamTokens(e, new Set(["t0", "t3", "t4", "t1"]), 3, 2), ["t0", "t1", "t3"]);
  });
});

describe("eventSummary and settledSummary", () => {
  it("lists answers trading or awaiting a result, not settled ones", () =>
    assert.deepEqual(ids(shownAnswers(E([A("a"), A("b", { state: "closed" }), A("c", { state: "no" }), A("d", { state: "void" })]))), ["a", "b"]));
  it("totals what the listed answers trade at, saying when that includes a margin", () => {
    assert.equal(eventSummary(E([A("a", { last: 0.2 }), A("b", { last: 0.06 }), A("c"), A("d", { state: "closed", last: 0.5 }), A("e", { state: "yes" })])), "Listed answers total 26%");
    assert.equal(eventSummary(E([A("a", { last: 0.6 }), A("b", { last: 0.4 })])), "Listed answers total 100%");
    assert.equal(eventSummary(E([A("a", { last: 0.6 }), A("b", { last: 0.44 })])), "Prices add up to 104% (the extra is the market's margin)");
  });
  it("says several can win for an event that isn't exclusive", () =>
    assert.equal(eventSummary(E([A("a", { last: 0.9 }), A("b", { last: 0.9 })], { exclusive: false })), "Several answers can win"));
  it("has no result while anything trades or awaits one, or with no answers", () => {
    assert.equal(settledSummary(E([A("a", { state: "yes" }), A("b")])), undefined);
    assert.equal(settledSummary(E([A("a", { state: "yes" }), A("b", { state: "closed" })])), undefined);
    assert.equal(settledSummary(E([])), undefined);
  });
  it("names the winner, or winners", () => {
    assert.equal(settledSummary(E([A("a", { state: "no" }), A("b", { state: "yes", name: "Bea" })])), "Settled: Bea");
    assert.equal(settledSummary(E([A("a", { state: "yes" }), A("b", { state: "yes" })], { exclusive: false })), "Winners: A, B");
    assert.equal(settledSummary(E([A("a", { state: "yes" })], { exclusive: false })), "Winners: A");
    assert.equal(settledSummary(E([A("a", { state: "yes" }), A("b", { state: "yes" })])), "Winners: A, B");
  });
  it("says when nothing won, or everything was voided", () => {
    assert.equal(settledSummary(E([A("a", { state: "no" }), A("b", { state: "void" })])), "No answer won");
    assert.equal(settledSummary(E([A("a", { state: "void" }), A("b", { state: "void" })])), "Voided");
  });
});

const kEvent = (markets: unknown[], ev: Record<string, unknown> = {}) => ({ event: { event_ticker: "KXEV-1", title: "Who wins?", mutually_exclusive: true, ...ev }, markets });
const kMkt = (t: string, o: Record<string, unknown> = {}) => ({ ticker: t, yes_sub_title: t.slice(-1), status: "active", yes_bid_dollars: "0.10", yes_ask_dollars: "0.12", last_price_dollars: "0.11", ...o });

describe("kalshiEventQuote", () => {
  it("is undefined without an event ticker", () => {
    assert.equal(kalshiEventQuote(null), undefined);
    assert.equal(kalshiEventQuote({ markets: [] }), undefined);
    assert.equal(kalshiEventQuote({ event: {} }), undefined);
  });
  it("reads the answers, their prices and states, all live", () => {
    const r = kalshiEventQuote(kEvent([
      kMkt("KXEV-1-A"), kMkt("KXEV-1-B", { status: undefined }), kMkt("KXEV-1-C", { status: "closed", result: "" }),
      kMkt("KXEV-1-D", { status: "finalized", result: "no" }), kMkt("KXEV-1-E", { status: "finalized", result: "YES" }),
      kMkt("KXEV-1-F", { result: "voided" }), kMkt("KXEV-1-G", { result: "void" }), kMkt("KXEV-1-H", { yes_sub_title: "  " }), kMkt("KXEV-1-I", { yes_sub_title: undefined }),
      { ticker: "" }, null, { yes_sub_title: "no ticker" },
    ]))!;
    assert.equal(r.title, "Who wins?");
    assert.deepEqual([r.event.exclusive, r.event.ordered], [true, false]);
    assert.deepEqual(r.event.answers.map((a) => [a.name, a.state]), [
      ["A", "open"], ["B", "open"], ["C", "closed"], ["D", "no"], ["E", "yes"], ["F", "void"], ["G", "void"], ["KXEV-1-H", "open"], ["KXEV-1-I", "open"],
    ]);
    assert.deepEqual([r.event.answers[0].bid, r.event.answers[0].ask, r.event.answers[0].last, r.event.answers[0].live], [0.1, 0.12, 0.11, true]);
  });
  it("adds the sub-title unless the title has it; isn't exclusive unless Kalshi says so", () => {
    assert.equal(kalshiEventQuote(kEvent([], { sub_title: "In 2027" }))!.title, "Who wins? (In 2027)");
    assert.equal(kalshiEventQuote(kEvent([], { title: "Who wins in 2027?", sub_title: "in 2027" }))!.title, "Who wins in 2027?");
    const r = kalshiEventQuote({ event: { event_ticker: "KXEV-2" }, markets: "nope" as never })!;
    assert.deepEqual([r.title, r.event.exclusive, r.event.answers], ["KXEV-2", false, []]);
  });
  it("keeps ranges and thresholds in their own order, lowest first", () => {
    const r = kalshiEventQuote(kEvent([
      kMkt("KXG-B", { yes_sub_title: "1.1 to 1.5", strike_type: "between", floor_strike: 1.1, cap_strike: 1.5 }),
      kMkt("KXG-TOP", { yes_sub_title: "Above 2", strike_type: "greater", floor_strike: 2 }),
      kMkt("KXG-LOW", { yes_sub_title: "Below 0.5", strike_type: "less", cap_strike: 0.5 }),
      kMkt("KXG-A", { yes_sub_title: "0.6 to 1.0", strike_type: "between", floor_strike: 0.6, cap_strike: 1 }),
    ]))!;
    assert.equal(r.event.ordered, true);
    assert.deepEqual(ids(mergeEvent(undefined, r.event, 0)), ["KXG-LOW", "KXG-A", "KXG-B", "KXG-TOP"]);
  });
  it("orders by price when answers are people (strike type custom, no bounds), or only some have bounds", () => {
    const people = kalshiEventQuote(kEvent([kMkt("KXN-A", { strike_type: "custom", custom_strike: { Holder: "A" } }), kMkt("KXN-B", { strike_type: "custom" })]))!;
    assert.equal(people.event.ordered, false);
    assert.deepEqual(people.event.answers.map((a) => a.order), [undefined, undefined]);
    assert.equal(kalshiEventQuote(kEvent([kMkt("KXN-A", { floor_strike: 5 }), kMkt("KXN-B")]))!.event.ordered, false);
    assert.equal(kalshiEventQuote(kEvent([]))!.event.ordered, false);
  });
  it("orders by floor alone when markets only give a floor (ladders), and by cap on equal floors", () => {
    const r = kalshiEventQuote(kEvent([kMkt("KXL-600", { floor_strike: 600 }), kMkt("KXL-425", { floor_strike: 425 }), kMkt("KXL-425B", { floor_strike: 425, cap_strike: 450 })]))!;
    assert.deepEqual(ids(mergeEvent(undefined, r.event, 0)), ["KXL-425B", "KXL-425", "KXL-600"]);
  });
});

const gMkt = (slug: string, o: Record<string, unknown> = {}) => ({
  slug, groupItemTitle: slug.toUpperCase(), question: `Will ${slug} win?`, clobTokenIds: `["y-${slug}","n-${slug}"]`,
  outcomePrices: '["0.2","0.8"]', bestBid: "0.19", bestAsk: "0.21", lastTradePrice: "0.2", active: true, closed: false, ...o,
});
const gEvent = (markets: unknown[], o: Record<string, unknown> = {}) => ({ slug: "ev", title: "Who wins?", negRisk: true, markets, ...o });

describe("gammaEventQuote", () => {
  it("is undefined without a slug", () => {
    assert.equal(gammaEventQuote(null), undefined);
    assert.equal(gammaEventQuote({ title: "x" }), undefined);
  });
  it("reads answers, tokens, prices and states, none live yet; leaves out archived markets and placeholders", () => {
    const r = gammaEventQuote(gEvent([
      gMkt("a"), gMkt("b", { closed: true, outcomePrices: '["1","0"]' }), gMkt("c", { closed: true, outcomePrices: '["0","1"]' }),
      gMkt("d", { closed: true, outcomePrices: '["0.5","0.5"]' }), gMkt("e", { closed: true, outcomePrices: '["0.6","0.4"]' }),
      gMkt("arch", { archived: true }), gMkt("person-p", { active: false, outcomePrices: null }),
      gMkt("settled-inactive", { active: false, closed: true, outcomePrices: '["0","1"]' }),
      gMkt("f", { groupItemTitle: "", clobTokenIds: "[]" }), gMkt("g", { groupItemTitle: undefined, question: undefined }),
      { slug: "" }, null,
    ]))!;
    assert.deepEqual([r.title, r.url, r.event.exclusive, r.event.ordered], ["Who wins?", "https://polymarket.com/event/ev", true, false]);
    assert.deepEqual(r.event.answers.map((a) => [a.id, a.name, a.state, a.token]), [
      ["a", "A", "open", "y-a"], ["b", "B", "yes", "y-b"], ["c", "C", "no", "y-c"], ["d", "D", "void", "y-d"], ["e", "E", "closed", "y-e"],
      ["settled-inactive", "SETTLED-INACTIVE", "no", "y-settled-inactive"], ["f", "Will f win?", "open", undefined], ["g", "g", "open", "y-g"],
    ]);
    const a = r.event.answers[0];
    assert.deepEqual([a.bid, a.ask, a.last, a.listed, a.live, a.order], [0.19, 0.21, 0.2, 0.2, false, undefined]);
  });
  it("keeps numeric answers (counts, ranges) in Polymarket's order", () => {
    const r = gammaEventQuote(gEvent([
      gMkt("b", { groupItemTitle: "20-39", groupItemThreshold: "1" }), gMkt("a", { groupItemTitle: "<20", groupItemThreshold: 0 }),
      gMkt("c", { groupItemTitle: "$100k+", groupItemThreshold: undefined }),
    ], { negRisk: false, title: undefined }))!;
    assert.deepEqual([r.title, r.event.exclusive, r.event.ordered], ["ev", false, true]);
    assert.deepEqual(r.event.answers.map((x) => x.order), [1, 0, 2]); // missing threshold: its position
    assert.deepEqual(ids(mergeEvent(undefined, r.event, 0)), ["a", "b", "c"]);
  });
  it("orders by price when any answer isn't a number, or there are none", () => {
    assert.equal(gammaEventQuote(gEvent([gMkt("a", { groupItemTitle: "20-39" }), gMkt("b", { groupItemTitle: "Other" })]))!.event.ordered, false);
    assert.equal(gammaEventQuote(gEvent("x" as never))!.event.ordered, false);
  });
});

// ---------- detection ----------

const KB = "https://k.test/v2";

/** A Manifold multiple choice question and its answers. */
const mfMulti = (answers: unknown[], m: Record<string, unknown> = {}) => manifold({
  slug: "who", question: "Who wins?", url: "https://manifold.markets/u/who", outcomeType: "MULTIPLE_CHOICE", probability: undefined,
  shouldAnswersSumToOne: true, closeTime: Date.UTC(2099, 0, 1), answers, ...m,
});
const mfAns = (id: string, probability?: number, a: Record<string, unknown> = {}) => ({ id, text: id.toUpperCase(), probability, ...a });
const NOW = Date.UTC(2026, 11, 8);

describe("manifoldEventQuote", () => {
  it("lists the answers with their probabilities, all live, in price order", () => {
    const r = manifoldEventQuote(mfMulti([mfAns("a1", 0.2, { index: 0 }), mfAns("a2", 0.7, { index: 1 }), mfAns("a3", 0.1, { index: 2 })]), NOW)!;
    assert.deepEqual([r.title, r.url, r.event.exclusive, r.event.ordered], ["Who wins?", "https://manifold.markets/u/who", true, false]);
    assert.deepEqual(r.event.answers.map((a) => [a.id, a.name, a.state, answerPrice(a), a.live, a.order]), [
      ["a1", "A1", "open", 0.2, true, undefined], ["a2", "A2", "open", 0.7, true, undefined], ["a3", "A3", "open", 0.1, true, undefined],
    ]);
    assert.deepEqual(ids(byPrice(r.event.answers)), ["a2", "a1", "a3"]);
    assert.equal(eventSummary(r.event), "Listed answers total 100%");
  });
  it("keeps Manifold's order for answers that are numbers or ranges", () => {
    const r = manifoldEventQuote(mfMulti([mfAns("x", 0.5, { text: "10-20", index: 1 }), mfAns("y", 0.3, { text: "<10", index: 0 }), mfAns("z", 0.2, { text: "20+" })]), NOW)!;
    assert.equal(r.event.ordered, true);
    assert.deepEqual(r.event.answers.map((a) => a.order), [1, 0, 2]); // no index: its place in the list
  });
  it("says several can win when the answers needn't add up to 100%", () => {
    const r = manifoldEventQuote(mfMulti([mfAns("a1", 0.6), mfAns("a2", 0.7)], { shouldAnswersSumToOne: false }), NOW)!;
    assert.equal(r.event.exclusive, false);
    assert.equal(eventSummary(r.event), "Several answers can win");
  });
  it("marks answers awaiting a result once the question has closed", () => {
    const r = manifoldEventQuote(mfMulti([mfAns("a1", 0.6), mfAns("a2", 0.4)], { closeTime: NOW - 1 }), NOW)!;
    assert.deepEqual(r.event.answers.map((a) => a.state), ["closed", "closed"]);
    assert.equal(settledSummary(r.event), undefined);
  });
  it("shows the winner once resolved, and void when cancelled", () => {
    const won = manifoldEventQuote(mfMulti([mfAns("a1", 0.6), mfAns("a2", 0.4)], { isResolved: true, resolution: "a2", closeTime: NOW - 1 }), NOW)!;
    assert.deepEqual(won.event.answers.map((a) => [a.state, answerPrice(a)]), [["no", 0], ["yes", 1]]);
    assert.equal(settledSummary(won.event), "Settled: A2");
    const off = manifoldEventQuote(mfMulti([mfAns("a1", 0.6), mfAns("a2", 0.4)], { isResolved: true, resolution: "CANCEL" }), NOW)!;
    assert.equal(settledSummary(off.event), "Voided");
  });
  it("is undefined for anything that isn't a multiple choice question", () => {
    for (const m of [undefined, null, manifold(), { outcomeType: "MULTIPLE_CHOICE" }]) assert.equal(manifoldEventQuote(m as never, NOW), undefined);
  });
  it("leaves out the url when there is none", () => {
    assert.equal("url" in manifoldEventQuote(mfMulti([], { url: undefined }), NOW)!, false);
  });
});

describe("detectKind", () => {
  it("leaves known events and Polymarket outcomes alone, without asking", async () => {
    routes({});
    const e: MarketSpec = { provider: "kalshi", id: "KXEV", kind: "event" };
    assert.equal(await detectKind(e, KB), e);
    const o: MarketSpec = { provider: "polymarket", id: "s", outcome: "No" };
    assert.equal(await detectKind(o, KB), o);
    assert.equal(__requests.length, 0);
  });
  it("Manifold: a multiple choice question is an event (under the slug Manifold gives); anything else is a question", async () => {
    routes({ "/v0/slug/who": ok(mfMulti([mfAns("a1", 0.5)], { slug: "who-2" })) });
    assert.deepEqual(await detectKind({ provider: "manifold", id: "who" }, KB), { provider: "manifold", id: "who-2", kind: "event" });
    assert.equal(__requests.length, 1);
    for (const body of [manifold(), manifold({ outcomeType: "PSEUDO_NUMERIC" }), { outcomeType: "MULTIPLE_CHOICE" }, null]) {
      routes({ "/v0/slug/": ok(body) });
      const s: MarketSpec = { provider: "manifold", id: "q" };
      assert.equal(await detectKind(s, KB), s, JSON.stringify(body));
    }
    routes({});
    const gone: MarketSpec = { provider: "manifold", id: "gone" };
    assert.equal(await detectKind(gone, KB), gone); // the card says not found
  });
  it("Manifold: rate limits and server errors throw", async () => {
    for (const [r, msg] of [[{ status: 429 }, /Manifold rate limit/], [{ status: 503 }, /Manifold HTTP 503/]] as const) {
      routes({ "/v0/slug/": r });
      await assert.rejects(detectKind({ provider: "manifold", id: "q" }, KB), msg);
    }
  });
  it("Kalshi: a market is a market (one request)", async () => {
    routes({ "/markets/KXM": ok({ market: { ticker: "KXM" } }) });
    const s: MarketSpec = { provider: "kalshi", id: "KXM" };
    assert.equal(await detectKind(s, KB + "/"), s);
    assert.deepEqual(__requests, ["https://k.test/v2/markets/KXM"]);
  });
  it("Kalshi: an event with several markets is an event; with one, it's that market", async () => {
    routes({ "/events/KXEV": ok(kEvent([kMkt("KXEV-1-A"), kMkt("KXEV-1-B"), { ticker: "" }])) });
    assert.deepEqual(await detectKind({ provider: "kalshi", id: "KXEV" }, KB), { provider: "kalshi", id: "KXEV-1", kind: "event" });
    routes({ "/events/KXONE": ok(kEvent([kMkt("KXONE-A")])) });
    assert.deepEqual(await detectKind({ provider: "kalshi", id: "KXONE" }, KB), { provider: "kalshi", id: "KXONE-A" });
  });
  it("Kalshi: an event without its ticker keeps the one given; one without markets is still an event", async () => {
    routes({ "/events/KXEV": ok({ event: { title: "x" }, markets: "nope" }) });
    assert.deepEqual(await detectKind({ provider: "kalshi", id: "KXEV" }, KB), { provider: "kalshi", id: "KXEV", kind: "event" });
  });
  it("Kalshi: neither a market nor an event is left as given, for the card to say not found", async () => {
    routes({});
    const s: MarketSpec = { provider: "kalshi", id: "KXNOPE" };
    assert.equal(await detectKind(s, KB), s);
    routes({ "/events/": ok({ markets: [] }) });
    assert.equal(await detectKind(s, KB), s);
  });
  it("Kalshi: rate limits and server errors throw, so they're asked again later", async () => {
    routes({ "/markets/": { status: 429 } });
    await assert.rejects(detectKind({ provider: "kalshi", id: "KXM" }, KB), /Kalshi rate limit \(429\), will retry/);
    routes({ "/events/": { status: 503 } });
    await assert.rejects(detectKind({ provider: "kalshi", id: "KXM" }, KB), /Kalshi HTTP 503/);
  });
  it("Polymarket: a market is a market; an event with several answers is an event", async () => {
    routes({ "/markets/slug/m": ok({ slug: "m" }) });
    assert.deepEqual(await detectKind({ provider: "polymarket", id: "m" }, KB), { provider: "polymarket", id: "m" });
    routes({ "/events/slug/ev": ok(gEvent([gMkt("a"), gMkt("b"), gMkt("p", { active: false })])) });
    assert.deepEqual(await detectKind({ provider: "polymarket", id: "ev" }, KB), { provider: "polymarket", id: "ev", kind: "event" });
  });
  it("Polymarket: an event with one real answer (placeholders aside) is that market", async () => {
    routes({ "/events/slug/ev": ok(gEvent([gMkt("only"), gMkt("p", { active: false }), gMkt("x", { archived: true }), { slug: "" }, null])) });
    assert.deepEqual(await detectKind({ provider: "polymarket", id: "ev" }, KB), { provider: "polymarket", id: "only" });
  });
  it("Polymarket: a market body without a slug, or an event without markets, are handled", async () => {
    routes({ "/markets/slug/": ok({}), "/events/slug/": ok({ slug: "ev", markets: "x" }) });
    assert.deepEqual(await detectKind({ provider: "polymarket", id: "ev" }, KB), { provider: "polymarket", id: "ev", kind: "event" });
    routes({ "/events/slug/": ok({}) });
    assert.deepEqual(await detectKind({ provider: "polymarket", id: "nope" }, KB), { provider: "polymarket", id: "nope" });
  });
  it("Polymarket: errors throw", async () => {
    routes({ "/markets/slug/": { status: 429 } });
    await assert.rejects(detectKind({ provider: "polymarket", id: "m" }, KB), /Polymarket rate limit/);
    routes({ "/events/slug/": { status: 500 } });
    await assert.rejects(detectKind({ provider: "polymarket", id: "m" }, KB), /Polymarket HTTP 500/);
  });
});

describe("MarketHub.resolve", () => {
  const hub = () => new MarketHub({ baseUrl: () => KB, pollSeconds: () => 30 });
  it("looks each spec up once per session, shared by every block", async () => {
    routes({ "/events/KXEV": ok(kEvent([kMkt("KXEV-1-A"), kMkt("KXEV-1-B")])) });
    const h = hub();
    const s: MarketSpec = { provider: "kalshi", id: "KXEV" };
    const p1 = h.resolve(s), p2 = h.resolve({ ...s });
    assert.equal(p1, p2);
    assert.deepEqual(await p1, { provider: "kalshi", id: "KXEV-1", kind: "event" });
    await h.resolve(s);
    assert.equal(__requests.length, 2); // /markets then /events, once
    h.dispose();
  });
  it("forgets a failed lookup, so the next one asks again", async () => {
    routes({ "/markets/": { status: 429 } });
    const h = hub();
    const s: MarketSpec = { provider: "kalshi", id: "KXM" };
    await assert.rejects(h.resolve(s));
    await flush();
    routes({ "/markets/": ok({ market: {} }) });
    assert.deepEqual(await h.resolve(s), s);
    h.dispose();
  });
  it("starts an event feed for an event spec", async () => {
    routes({ "/events/KXEV": ok(kEvent([kMkt("KXEV-1-A"), kMkt("KXEV-1-B")])), "/events/slug/ev": ok(gEvent([gMkt("a"), gMkt("b")])) });
    const h = hub();
    const got: string[] = [];
    const k = h.subscribe({ provider: "kalshi", id: "KXEV", kind: "event" }, (q) => { if (q.event) got.push("k"); });
    const p = h.subscribe({ provider: "polymarket", id: "ev", kind: "event" }, (q) => { if (q.event) got.push("p"); });
    k.setVisible(true);
    p.setVisible(true);
    await flush();
    mock.timers.tick(300);
    assert.deepEqual(got.sort(), ["k", "p"]);
    assert.ok(__requests.some((u) => u.includes("/events/KXEV?with_nested_markets=false")));
    assert.ok(__requests.some((u) => u.includes("/events/slug/ev")));
    k.unsubscribe();
    p.unsubscribe();
    h.dispose();
  });
  it("starts a Manifold event feed for a Manifold event spec, and a question feed otherwise", async () => {
    routes({ "/v0/slug/who": ok(mfMulti([mfAns("a1", 0.6), mfAns("a2", 0.4)])), "/v0/slug/will-it-happen": ok(manifold()) });
    const h = hub();
    const got: string[] = [];
    const e = h.subscribe({ provider: "manifold", id: "who", kind: "event" }, (q) => { if (q.event) got.push("event"); });
    const m = h.subscribe({ provider: "manifold", id: "will-it-happen" }, (q) => { if (q.last !== undefined) got.push("question"); });
    e.setVisible(true);
    m.setVisible(true);
    await flush();
    mock.timers.tick(300);
    await flush();
    assert.deepEqual(got.sort(), ["event", "question"]);
    e.unsubscribe();
    m.unsubscribe();
    h.dispose();
  });
});

// ---------- the shared socket ----------

class Sink implements TokenSink {
  got: [string, number | undefined][] = [];
  downs = 0;
  streamUpdate(p: { bid?: number; last?: number }, token: string) { this.got.push([token, p.bid ?? p.last]); }
  socketDown() { this.downs++; }
}

describe("PolymarketSocket with several sinks per token", () => {
  it("sends a token's updates to every sink, and resubscribes only when the token set changes", () => {
    const sock = new PolymarketSocket();
    const a = new Sink(), b = new Sink();
    sock.register("t1", a);
    mock.timers.tick(300);
    lastWS().open();
    const conns = FakeWS.all.length;
    sock.register("t1", b); // same token: no reconnect
    mock.timers.tick(300);
    assert.equal(FakeWS.all.length, conns);
    assert.equal(sock.tokens, 1);
    lastWS().msg({ event_type: "best_bid_ask", asset_id: "t1", best_bid: "0.4" });
    assert.deepEqual([a.got, b.got], [[["t1", 0.4]], [["t1", 0.4]]]);
    sock.unregister("t1", a); // b still wants it: no reconnect, b keeps receiving
    mock.timers.tick(300);
    assert.equal(FakeWS.all.length, conns);
    lastWS().msg({ event_type: "last_trade_price", asset_id: "t1", price: "0.5" });
    assert.deepEqual([a.got.length, b.got[1]], [1, ["t1", 0.5]]);
    sock.unregister("t1", a); // not registered any more: nothing happens
    sock.unregister("t9", a);
    sock.unregister("t1", b); // last one: unsubscribe
    mock.timers.tick(300);
    assert.equal(sock.tokens, 0);
    sock.dispose();
  });
  it("tells each sink once when the socket drops, however many tokens it has", () => {
    const sock = new PolymarketSocket();
    const a = new Sink(), b = new Sink();
    sock.register("t1", a);
    sock.register("t2", a);
    sock.register("t2", b);
    mock.timers.tick(300);
    lastWS().open();
    lastWS().drop();
    assert.deepEqual([a.downs, b.downs], [1, 1]);
    sock.dispose();
  });
  it("a book for a token nobody wants is ignored", () => {
    const sock = new PolymarketSocket();
    const a = new Sink();
    sock.register("t1", a);
    mock.timers.tick(300);
    lastWS().open();
    lastWS().msg({ event_type: "book", asset_id: "t2", bids: [{ price: "0.5" }], asks: [] });
    assert.equal(a.got.length, 0);
    sock.dispose();
  });
});

// ---------- feeds ----------

describe("KalshiEventFeed", () => {
  const opts = { baseUrl: () => KB, pollSeconds: () => 30 };
  it("polls the event and publishes its answers, ranked, with baselines", async () => {
    let bid = "0.30";
    routes({ "/events/KXEV-1": () => ok(kEvent([kMkt("KXEV-1-A"), kMkt("KXEV-1-B", { yes_bid_dollars: bid, yes_ask_dollars: "0.32" })], { sub_title: "2027" })) });
    const f = new KalshiEventFeed("KXEV-1", opts);
    f.start();
    await flush();
    assert.deepEqual([f.quote.title, f.quote.status, f.quote.error, f.quote.transport], ["Who wins? (2027)", "live", undefined, "poll"]);
    assert.deepEqual(ids(f.quote.event!), ["KXEV-1-B", "KXEV-1-A"]);
    assert.equal(f.quote.event!.answers[0].base, 0.31);
    assert.deepEqual(f.quote.history, []); // events record no headline history
    bid = "0.02";
    mock.timers.tick(30_000);
    await flush();
    assert.deepEqual(ids(f.quote.event!), ["KXEV-1-B", "KXEV-1-A"]); // re-sorted at most once a minute
    assert.equal(moveOf(f.quote.event!.answers[0]), -20); // spread now 30 pts: last trade 11% against 31%
    mock.timers.tick(30_000);
    await flush();
    assert.deepEqual(ids(f.quote.event!), ["KXEV-1-A", "KXEV-1-B"]);
    f.dispose();
  });
  it("marks a settled event stale", async () => {
    routes({ "/events/": ok(kEvent([kMkt("KXEV-1-A", { result: "yes" }), kMkt("KXEV-1-B", { result: "no" })])) });
    const f = new KalshiEventFeed("KXEV-1", opts);
    f.start();
    await flush();
    assert.equal(f.quote.status, "stale");
    assert.equal(settledSummary(f.quote.event!), "Settled: A");
    f.dispose();
  });
  it("gives up on an unknown event, backs off on 429, reports server errors and odd bodies", async () => {
    routes({});
    const f = new KalshiEventFeed("KXNOPE", opts);
    f.start();
    await flush();
    assert.deepEqual([f.quote.status, f.quote.error, f.running], ["error", "Kalshi event KXNOPE not found", false]);
    for (const [r, msg] of [[{ status: 429 }, "Kalshi rate limit (429), backing off"], [{ status: 500 }, "Kalshi HTTP 500"], [ok({ markets: [] }), "Unexpected Kalshi response"]] as const) {
      routes({ "/events/": r });
      const g = new KalshiEventFeed("KXEV-1", opts);
      g.start();
      await flush();
      assert.equal(g.quote.error, msg);
      g.dispose();
    }
    f.dispose();
  });
});

describe("ManifoldEventFeed", () => {
  it("polls the question and publishes its answers, ranked, with baselines", async () => {
    let p = 0.3;
    routes({ "/v0/slug/who": () => ok(mfMulti([mfAns("a1", 0.6), mfAns("a2", p)])) });
    const f = new ManifoldEventFeed("who", () => 30);
    f.start();
    await flush();
    assert.equal(__requests[0], "https://api.manifold.markets/v0/slug/who");
    assert.deepEqual([f.quote.title, f.quote.url, f.quote.status, f.quote.error, f.quote.transport], ["Who wins?", "https://manifold.markets/u/who", "live", undefined, "poll"]);
    assert.deepEqual(ids(f.quote.event!), ["a1", "a2"]);
    assert.equal(f.quote.event!.answers[1].base, 0.3);
    p = 0.5;
    mock.timers.tick(30_000);
    await flush();
    assert.equal(moveOf(f.quote.event!.answers.find((a) => a.id === "a2")!), 20);
    f.dispose();
  });
  it("marks a resolved question stale", async () => {
    routes({ "/v0/slug/": ok(mfMulti([mfAns("a1", 0.6), mfAns("a2", 0.4)], { isResolved: true, resolution: "a1" })) });
    const f = new ManifoldEventFeed("who", () => 30);
    f.start();
    await flush();
    assert.equal(f.quote.status, "stale");
    assert.equal(settledSummary(f.quote.event!), "Settled: A1");
    f.dispose();
  });
  it("gives up on an unknown question or one that isn't multiple choice; backs off on 429, reports errors and odd bodies", async () => {
    for (const [r, msg] of [[{ status: 404 }, "Manifold question gone not found"], [ok(manifold()), "This Manifold question is no longer multiple choice"]] as const) {
      routes({ "/v0/slug/": r });
      const f = new ManifoldEventFeed("gone", () => 30);
      f.start();
      await flush();
      assert.deepEqual([f.quote.status, f.quote.error, f.running], ["error", msg, false]);
      f.dispose();
    }
    for (const [r, msg] of [[{ status: 429 }, "Manifold rate limit (429), backing off"], [{ status: 500 }, "Manifold HTTP 500"], [ok(null), "Unexpected Manifold response"], [ok({ outcomeType: "MULTIPLE_CHOICE" }), "Unexpected Manifold response"]] as const) {
      routes({ "/v0/slug/": r });
      const g = new ManifoldEventFeed("who", () => 30);
      g.start();
      await flush();
      assert.equal(g.quote.error, msg);
      assert.equal(g.running, true);
      g.dispose();
    }
  });
});

describe("PolymarketEventFeed", () => {
  const evs = (markets: unknown[], o: Record<string, unknown> = {}) => routes({ "/events/slug/ev": ok(gEvent(markets, o)) });
  const start = async (sock = new PolymarketSocket()) => {
    const f = new PolymarketEventFeed("ev", sock);
    f.start();
    f.start(); // no-op
    await flush();
    return { f, sock };
  };

  it("reads the event, streams its answers' YES tokens, and goes live on the first prices", async () => {
    evs([gMkt("a", { bestBid: "0.50", bestAsk: "0.52" }), gMkt("b", { bestBid: "0.30", bestAsk: "0.32" }), gMkt("c", { closed: true, outcomePrices: '["0","1"]' })]);
    const { f, sock } = await start();
    assert.deepEqual([f.quote.title, f.quote.url, f.quote.status, f.quote.transport], ["Who wins?", "https://polymarket.com/event/ev", "connecting", "stream"]);
    assert.deepEqual(f.quote.event!.answers.map((a) => [a.id, a.live, a.base]), [["a", false, undefined], ["b", false, undefined], ["c", false, undefined]]);
    mock.timers.tick(300);
    const ws = lastWS();
    ws.open();
    assert.deepEqual(subscribed(ws), ["y-a", "y-b"]);
    ws.msg({ event_type: "book", asset_id: "y-b", bids: [{ price: "0.40" }], asks: [{ price: "0.42" }] });
    ws.msg({ event_type: "price_change", price_changes: [{ asset_id: "n-b", best_bid: "0.58", best_ask: "0.60" }] }); // the NO side
    const b = f.quote.event!.answers.find((a) => a.id === "b")!;
    assert.deepEqual([b.live, b.bid, b.ask, f.quote.status], [true, 0.4, 0.42, "live"]);
    near(b.base, 0.41);
    assert.equal(f.quote.event!.answers.find((a) => a.id === "a")!.base, undefined); // Gamma's cached seed isn't a baseline
    f.dispose();
    sock.dispose();
  });

  it("re-reads every 5 minutes, keeping streamed prices and noticing answers that settle", async () => {
    let bClosed = false;
    routes({ "/events/slug/ev": () => ok(gEvent([gMkt("a"), gMkt("b", bClosed ? { closed: true, outcomePrices: '["1","0"]' } : {}), gMkt("c")])) });
    const { f, sock } = await start();
    mock.timers.tick(300);
    lastWS().open();
    lastWS().msg({ event_type: "best_bid_ask", asset_id: "y-a", best_bid: "0.70", best_ask: "0.72" });
    bClosed = true;
    const before = __requests.length;
    mock.timers.tick(REREAD_MS);
    await flush();
    assert.equal(__requests.length, before + 1);
    const a = f.quote.event!.answers.find((x) => x.id === "a")!;
    assert.deepEqual([a.bid, a.ask, a.live], [0.7, 0.72, true]);
    assert.equal(f.quote.event!.answers.find((x) => x.id === "b")!.state, "yes");
    assert.equal(f.quote.status, "live");
    mock.timers.tick(300); // b settled: its token is dropped
    lastWS().open();
    assert.deepEqual(subscribed(lastWS()), ["y-a", "y-c"]);
    f.dispose();
    sock.dispose();
  });

  it("re-sorts on a stream update once a minute has passed, and streams the new top answers", async () => {
    evs(Array.from({ length: 60 }, (_, i) => gMkt(`m${String(i).padStart(2, "0")}`, { bestBid: String(0.6 - i / 200), bestAsk: String(0.605 - i / 200) })));
    const { f, sock } = await start();
    mock.timers.tick(300);
    lastWS().open();
    assert.equal(subscribed(lastWS()).length, STREAM_CAP);
    assert.ok(!subscribed(lastWS()).includes("y-m40"));
    assert.equal(f.quote.event!.answers.filter((a) => a.state === "open" && !a.live).length, 60);
    // Within the minute a big move doesn't re-sort.
    lastWS().msg({ event_type: "best_bid_ask", asset_id: "y-m00", best_bid: "0.001", best_ask: "0.002" });
    assert.equal(f.quote.event!.answers[0].id, "m00");
    mock.timers.tick(RERANK_MS);
    // A minute on, m00 drops to the bottom, beyond the cap and its slack: m40 is streamed instead.
    lastWS().msg({ event_type: "best_bid_ask", asset_id: "y-m00", best_bid: "0.001", best_ask: "0.002" });
    assert.equal(f.quote.event!.answers[59].id, "m00");
    mock.timers.tick(300);
    lastWS().open();
    assert.ok(!subscribed(lastWS()).includes("y-m00"));
    assert.ok(subscribed(lastWS()).includes("y-m40"));
    assert.equal(f.quote.event!.answers.find((a) => a.id === "m00")!.live, false); // no longer streamed: dimmed
    f.dispose();
    sock.dispose();
  });

  it("stopping during the read neither subscribes nor schedules another read", async () => {
    let release!: () => void;
    __setRequestHandler(() => new Promise((r) => { release = () => r(ok(gEvent([gMkt("a"), gMkt("b")]))); }));
    const sock = new PolymarketSocket();
    const f = new PolymarketEventFeed("ev", sock);
    f.start();
    await flush();
    f.stop();
    release();
    await flush();
    assert.equal(f.quote.event, undefined);
    assert.equal(sock.tokens, 0);
    evs([gMkt("a"), gMkt("b")]);
    f.start(); // reads again: one timer, not two
    await flush();
    const n = __requests.length;
    mock.timers.tick(REREAD_MS);
    await flush();
    assert.equal(__requests.length, n + 1);
    assert.equal(f.quote.status, "connecting");
    f.dispose();
    sock.dispose();
  });

  it("a network failure that lands after a stop is ignored", async () => {
    let fail!: () => void;
    __setRequestHandler(() => new Promise((_, rej) => { fail = () => rej(new Error("offline")); }));
    const sock = new PolymarketSocket();
    const f = new PolymarketEventFeed("ev", sock);
    f.start();
    await flush();
    f.stop();
    fail();
    await flush();
    assert.deepEqual([f.quote.status, f.quote.error], ["paused", undefined]);
    const n = __requests.length;
    mock.timers.tick(REREAD_MS);
    await flush();
    assert.equal(__requests.length, n); // no read scheduled
    f.dispose();
    sock.dispose();
  });

  it("pauses when stopped, unsubscribing its tokens, and resumes stale", async () => {
    evs([gMkt("a"), gMkt("b")]);
    const { f, sock } = await start();
    assert.equal(sock.tokens, 2);
    f.stop();
    assert.deepEqual([f.quote.status, sock.tokens], ["paused", 0]);
    f.start();
    assert.equal(f.quote.status, "stale");
    await flush();
    assert.equal(sock.tokens, 2);
    f.dispose();
    sock.dispose();
  });

  it("a settled event is stale and streams nothing; one with nothing to stream is stale too", async () => {
    evs([gMkt("a", { closed: true, outcomePrices: '["1","0"]' }), gMkt("b", { closed: true, outcomePrices: '["0","1"]' })]);
    let { f, sock } = await start();
    assert.deepEqual([f.quote.status, sock.tokens, settledSummary(f.quote.event!)], ["stale", 0, "Settled: A"]);
    f.dispose();
    evs([gMkt("a", { clobTokenIds: "[]" }), gMkt("b", { clobTokenIds: "[]" })]);
    ({ f, sock } = await start(sock));
    assert.deepEqual([f.quote.status, sock.tokens], ["stale", 0]);
    f.dispose();
    sock.dispose();
  });

  it("gives up on an unknown event, and reports other errors (stale once it has answers), retrying later", async () => {
    routes({});
    let { f, sock } = await start();
    assert.deepEqual([f.quote.status, f.quote.error, f.running], ["error", 'Polymarket event "ev" not found', false]);
    f.start(); // gave up
    await flush();
    assert.equal(f.running, false);
    routes({ "/events/slug/ev": { status: 500 } });
    ({ f, sock } = await start(sock));
    assert.deepEqual([f.quote.status, f.quote.error], ["error", "Polymarket HTTP 500"]);
    evs([gMkt("a"), gMkt("b")]);
    mock.timers.tick(REREAD_MS);
    await flush();
    assert.deepEqual([f.quote.status, f.quote.error], ["connecting", undefined]);
    routes({ "/events/slug/ev": ok({}) });
    mock.timers.tick(REREAD_MS);
    await flush();
    assert.deepEqual([f.quote.status, f.quote.error], ["stale", "Unexpected Polymarket response"]);
    f.dispose();
    sock.dispose();
  });

  it("marks itself stale when the socket drops, and ignores stream updates before the event is read", async () => {
    let release!: () => void;
    __setRequestHandler(() => new Promise((r) => { release = () => r(ok(gEvent([gMkt("a"), gMkt("b")]))); }));
    const sock = new PolymarketSocket();
    const f = new PolymarketEventFeed("ev", sock);
    f.start();
    f.streamUpdate({ bid: 0.5 }, "y-a");
    assert.equal(f.quote.updates, 0);
    release();
    await flush();
    mock.timers.tick(300);
    lastWS().open();
    lastWS().drop();
    assert.deepEqual([f.quote.status, f.quote.error], ["stale", "Stream disconnected, reconnecting…"]);
    f.dispose();
    sock.dispose();
  });

  it("an event card and a market card on the same answer both stay live", async () => {
    evs([gMkt("a"), gMkt("b")]);
    const sock = new PolymarketSocket();
    const market = new Sink();
    sock.register("y-a", market);
    const { f } = await start(sock);
    mock.timers.tick(300);
    lastWS().open();
    lastWS().msg({ event_type: "last_trade_price", asset_id: "y-a", price: "0.33" });
    assert.deepEqual([market.got, f.quote.event!.answers.find((a) => a.id === "a")!.last], [[["y-a", 0.33]], 0.33]);
    f.stop(); // the event card leaves; the market card keeps its stream
    mock.timers.tick(300);
    lastWS().open();
    assert.deepEqual(subscribed(lastWS()), ["y-a"]);
    f.dispose();
    sock.dispose();
  });
});
