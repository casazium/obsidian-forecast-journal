import { KB, ok, routes } from "../helpers";
import { __requests, __setRequestHandler } from "obsidian";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import {
  KALSHI_GAP_MS, KALSHI_RETRY_MS, KALSHI_SERIES, MAX_PRICE_AGE_DAYS, NARROW_TRIES, PricePoint, RangePracticeRecord, RangeQuestion, TRIES, applyRangePractice, asOfDay,
  clobPoints, eventUrl, fetchRangeQuestion, kalshiCandlePoints, kalshiEventCandlePoints, minDateIso, polymarketKind, practiceDist, practicePoints,
  priceAt, priceHistory, rangeAskedLine, rangePracticeStats, rangeQuestion, rangeRecord, rangeRevealLines, rangeStatsLine, readingAt, readingMarkets,
  scaleOf, scoreRangePractice,
} from "../../src/journal/practice-ranges";
import { BENCHMARK_DAYS } from "../../src/journal/practice";
import { lookupDateRange, lookupRange } from "../../src/journal/markets";
import { RangeSource } from "../../src/journal/numeric-markets";
import { dayOf, isoOf } from "../../src/journal/dates";
import { cdf, rps } from "../../src/journal/numeric";

const DAY = 86_400_000;
const D = (iso: string) => dayOf(iso)!;
const T = (iso: string) => Date.parse(iso);
const sec = (iso: string) => T(iso) / 1000;
const near = (a: number | undefined, b: number, eps = 1e-9) => assert.ok(a !== undefined && Math.abs(a - b) < eps, `${a} ≉ ${b}`);
const GAMMA = "https://gamma-api.polymarket.com";
const NOW = T("2026-12-08T12:00:00Z");

afterEach(() => { __setRequestHandler(null); mock.timers.reset(); });

/** Runs a promise while ticking mocked timers, for code that paces or retries (see priceHistory). */
const runWithTimers = async <X>(p: Promise<X>) => {
  let done = false;
  void p.finally(() => { done = true; }).catch(() => undefined);
  for (let i = 0; i < 400 && !done; i++) { await new Promise((r) => setImmediate(r)); mock.timers.tick(100); }
  return p;
};

// ---------- Fixtures ----------

/** Kalshi "CPI in Oct 2026": thresholds above 0.1 … 0.4%, settled at 0.3%, trading closed Nov 12. */
const KEV = "KXCPI-26OCT";
const CLOSE = "2026-11-12T13:29:00Z";
const kt = (floor: number, result: string, m: Record<string, unknown> = {}) => ({
  ticker: `${KEV}-T${floor}`, strike_type: "greater", floor_strike: floor, yes_sub_title: `Above ${floor}%`, result, status: "finalized", close_time: CLOSE, ...m,
});
const KMARKETS = [kt(0.1, "yes"), kt(0.2, "yes"), kt(0.3, "no"), kt(0.4, "no")];
const kalshiEvent = (markets: unknown[] = KMARKETS, m: Record<string, unknown> = {}) =>
  ok({ event: { event_ticker: KEV, title: "CPI in Oct 2026", mutually_exclusive: false, ...m }, markets });
/** A candle: closing bid and ask (live format: `close_dollars`). */
const candle = (iso: string, bid: number, ask: number, last?: number) => ({
  end_period_ts: sec(iso), yes_bid: { close_dollars: String(bid) }, yes_ask: { close_dollars: String(ask) }, price: last === undefined ? {} : { close_dollars: String(last) },
});
const ASOF_K = T(CLOSE) - BENCHMARK_DAYS * DAY;
const DAY_BEFORE = new Date(ASOF_K - DAY / 2).toISOString();
const kalshiCandles = (over: Record<string, unknown[]> = {}) => ok({
  market_tickers: KMARKETS.map((m) => m.ticker),
  market_candlesticks: [
    over.a ?? [candle(DAY_BEFORE, 0.9, 0.92)], over.b ?? [candle(DAY_BEFORE, 0.6, 0.62)],
    over.c ?? [candle(DAY_BEFORE, 0.2, 0.22)], over.d ?? [candle(DAY_BEFORE, 0.05, 0.07)],
  ],
});

/** Polymarket "X by...?": not by Mar 31, by Apr 30 (it happened Apr 1–30); the YES markets closed Apr 21. */
const pm = (g: string, prices: string, closedTime: string, token: string, m: Record<string, unknown> = {}) => ({
  slug: `x-by-${token}`, groupItemTitle: g, question: `X by ${g}?`, active: true, closed: true, outcomePrices: prices, closedTime,
  clobTokenIds: `["${token}", "no-${token}"]`, ...m,
});
const PMARKETS = [
  pm("March 31, 2026", '["0", "1"]', "2026-04-01 13:00:00+00", "t-mar"),
  pm("April 30, 2026", '["1", "0"]', "2026-04-21 00:00:00+00", "t-apr"),
  pm("June 30, 2026", '["1", "0"]', "2026-04-21 00:05:00+00", "t-jun"),
];
const pmEvent = (markets: unknown[] = PMARKETS, m: Record<string, unknown> = {}) => ok({ slug: "x-by", title: "X by...?", negRisk: false, closed: true, markets, ...m });
const hist = (pts: [string, number][]) => ok({ history: pts.map(([iso, p]) => ({ t: sec(iso), p })) });

const kalshiSrc = async (markets: unknown[] = KMARKETS) => { routes({ [`/events/${KEV}`]: kalshiEvent(markets) }); return lookupRange({ provider: "kalshi", id: KEV }, KB); };
const pmSrc = async (markets: unknown[] = PMARKETS, m: Record<string, unknown> = {}) => { routes({ "/events/slug/x-by": pmEvent(markets, m) }); return lookupDateRange({ provider: "polymarket", id: "x-by" }, KB, NOW); };
const question = (src: RangeSource, kind: "number" | "date") => { const q = rangeQuestion(src, kind); assert.ok(typeof q !== "string", String(q)); return q as RangeQuestion; };

// ---------- Past prices ----------

describe("range practice: past prices", () => {
  const pts: PricePoint[] = [{ t: 1000 * DAY, p: 0.2 }, { t: 1002 * DAY, p: 0.4 }, { t: 1005 * DAY, p: 0.6 }];

  it("reads the latest price at or before the time", () => {
    assert.equal(priceAt(pts, 1002 * DAY), 0.4);
    assert.equal(priceAt(pts, 1003 * DAY), 0.4);
    assert.equal(priceAt(pts, 1005.5 * DAY), 0.6);
    assert.equal(priceAt([...pts].reverse(), 1003 * DAY), 0.4); // order doesn't matter
  });

  it("has none before the first price, or when the latest is too old", () => {
    assert.equal(priceAt(pts, 999 * DAY), undefined);
    assert.equal(priceAt(pts, (1005 + MAX_PRICE_AGE_DAYS) * DAY), 0.6);
    assert.equal(priceAt(pts, (1005 + MAX_PRICE_AGE_DAYS) * DAY + 1), undefined);
    assert.equal(priceAt([], 1000 * DAY), undefined);
    assert.equal(priceAt(undefined, 1000 * DAY), undefined);
  });

  it("reads Kalshi candles: closing bid and ask, else the last trade; live and archived formats", () => {
    assert.deepEqual(kalshiCandlePoints({ candlesticks: [
      candle("2026-11-02T04:00:00Z", 0.40, 0.44),
      // Archived candles give plain dollars.
      { end_period_ts: sec("2026-11-01T04:00:00Z"), yes_bid: { close: "0.10" }, yes_ask: { close: "0.12" }, price: { close: null } },
      // A wide spread: the last trade.
      candle("2026-11-03T04:00:00Z", 0.05, 0.60, 0.3),
      // A wide spread and no trade that day: the previous trade.
      { end_period_ts: sec("2026-11-04T04:00:00Z"), yes_bid: { close_dollars: "0.05" }, yes_ask: { close_dollars: "0.60" }, price: { previous_dollars: "0.31" } },
    ] }), [
      { t: T("2026-11-01T04:00:00Z"), p: 0.11 }, { t: T("2026-11-02T04:00:00Z"), p: 0.42 }, { t: T("2026-11-03T04:00:00Z"), p: 0.3 }, { t: T("2026-11-04T04:00:00Z"), p: 0.31 },
    ].map((x, i) => (i === 1 ? { t: x.t, p: (0.40 + 0.44) / 2 } : i === 0 ? { t: x.t, p: (0.10 + 0.12) / 2 } : x)));
  });

  it("leaves out Kalshi candles it can't read", () => {
    for (const bad of [null, {}, { candlesticks: "x" }, { candlesticks: null }]) assert.deepEqual(kalshiCandlePoints(bad), []);
    assert.deepEqual(kalshiCandlePoints({ candlesticks: [
      null, { yes_bid: { close: "0.1" } }, // no time
      { end_period_ts: 1, yes_bid: {}, yes_ask: {}, price: {} }, // no price
      { end_period_ts: 2, yes_bid: { close: "0.9" }, yes_ask: { close: "1.4" }, price: { close: "1.5" } }, // not a probability
    ] }), []);
  });

  it("reads a whole Kalshi event's candles by ticker", () => {
    const m = kalshiEventCandlePoints({ market_tickers: ["A", 7, "B", "C"], market_candlesticks: [[candle("2026-11-02T04:00:00Z", 0.4, 0.44)], [candle("2026-11-02T04:00:00Z", 0.1, 0.1)], [], "x"] });
    assert.deepEqual([...m.keys()], ["A"]);
    near(m.get("A")![0].p, 0.42);
    assert.equal(kalshiEventCandlePoints(null).size, 0);
    assert.equal(kalshiEventCandlePoints({ market_tickers: "A", market_candlesticks: [[]] }).size, 0);
  });

  it("reads Polymarket's price history, sorted, leaving out what isn't a price", () => {
    assert.deepEqual(clobPoints({ history: [{ t: 200, p: 0.5 }, { t: 100, p: "0.25" }, { t: 300, p: 2 }, { p: 0.1 }, null, { t: 400 }] }), [{ t: 100_000, p: 0.25 }, { t: 200_000, p: 0.5 }]);
    for (const bad of [null, {}, { history: {} }]) assert.deepEqual(clobPoints(bad), []);
  });
});

describe("range practice: priceHistory", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));

  it("reads a Kalshi event's prices in one request, keeping only the markets asked for", async () => {
    const src = await kalshiSrc();
    routes({ "/candlesticks": kalshiCandles() });
    const h = await priceHistory(src, src.markets.slice(0, 2), ASOF_K, ASOF_K, KB);
    assert.deepEqual([...h.keys()], [`${KEV}-T0.1`, `${KEV}-T0.2`]);
    assert.equal(__requests.length, 1);
    const from = Math.floor(ASOF_K / 1000) - MAX_PRICE_AGE_DAYS * 86_400, to = Math.ceil(ASOF_K / 1000) + 86_400;
    assert.equal(__requests[0], `${KB}/series/KXCPI/events/${KEV}/candlesticks?start_ts=${from}&end_ts=${to}&period_interval=1440`);
  });

  it("reads an archived Kalshi event's markets one at a time, spaced out", async () => {
    const src = await kalshiSrc();
    routes({
      "/series/": ok({ market_tickers: [], market_candlesticks: [] }),
      [`/historical/markets/${KEV}-T0.1/`]: ok({ candlesticks: [candle(DAY_BEFORE, 0.9, 0.92)] }),
      [`/historical/markets/${KEV}-T0.3/`]: ok({ candlesticks: [candle(DAY_BEFORE, 0.2, 0.22)] }),
    });
    const h = await runWithTimers(priceHistory(src, src.markets, ASOF_K, ASOF_K, KB));
    assert.deepEqual([...h.keys()], [`${KEV}-T0.1`, `${KEV}-T0.3`]);
    assert.deepEqual(__requests.map((u) => u.replace(/\?.*/, "")), [
      `${KB}/series/KXCPI/events/${KEV}/candlesticks`, ...KMARKETS.map((m) => `${KB}/historical/markets/${m.ticker}/candlesticks`),
    ]);
    assert.ok(KALSHI_GAP_MS > 0);
  });

  it("waits and tries once more when Kalshi says to slow down, then gives up", async () => {
    const src = await kalshiSrc();
    let n = 0;
    routes({ "/candlesticks": () => (++n === 1 ? { status: 429 } : kalshiCandles()) });
    const h = await runWithTimers(priceHistory(src, src.markets, ASOF_K, ASOF_K, KB));
    assert.equal(h.size, 4);
    assert.equal(n, 2);
    assert.ok(KALSHI_RETRY_MS >= 1000);
    routes({ "/candlesticks": { status: 429 } });
    await assert.rejects(runWithTimers(priceHistory(src, src.markets, ASOF_K, ASOF_K, KB)), /Rate limited/);
  });

  it("reads each Polymarket YES token's history; markets without a token or a history are left out", async () => {
    const src = await pmSrc([...PMARKETS, pm("July 31, 2026", '["1", "0"]', "2026-04-21 00:05:00+00", "t-jul", { clobTokenIds: undefined })]);
    assert.deepEqual(src.markets.map((m) => m.token), ["t-mar", "t-apr", "t-jun", undefined]);
    routes({ "market=t-mar&": hist([["2026-03-24T00:00:00Z", 0.1]]), "market=t-apr&": hist([]), "market=t-jun&": { status: 500 } });
    const h = await priceHistory(src, src.markets, 0, 0, KB);
    assert.deepEqual([...h.keys()], ["x-by-t-mar"]);
    assert.equal(__requests.length, 3);
    assert.equal(__requests[0], "https://clob.polymarket.com/prices-history?market=t-mar&interval=max&fidelity=1440");
  });
});

// ---------- Questions ----------

describe("range practice: rangeQuestion", () => {
  it("asks a settled number as of a week before trading closed", async () => {
    const src = await kalshiSrc();
    const q = question(src, "number");
    assert.deepEqual([q.id, q.kind, q.knownAt, q.asOf], [`kalshi:${KEV}`, "number", T(CLOSE), T(CLOSE) - 7 * DAY]);
    assert.deepEqual(q.result, { value: 0.3 });
    assert.equal(BENCHMARK_DAYS, 7);
  });

  it("won't ask a number that hasn't settled, was voided, or whose close is unknown", async () => {
    assert.match(rangeQuestion(await kalshiSrc([kt(0.1, ""), kt(0.2, "no")]), "number") as string, /hasn't settled/);
    assert.match(rangeQuestion(await kalshiSrc(KMARKETS.map((m) => ({ ...m, result: "void" }))), "number") as string, /hasn't settled/);
    assert.match(rangeQuestion(await kalshiSrc(KMARKETS.map((m) => ({ ...m, close_time: undefined }))), "number") as string, /when it closed/);
    // Settlements that disagree (above 0.3 YES but above 0.2 NO).
    assert.match(rangeQuestion(await kalshiSrc([kt(0.2, "no"), kt(0.3, "yes")]), "number") as string, /hasn't settled/);
  });

  it("asks a date as of a week before the earliest it can have happened", async () => {
    const q = question(await pmSrc(), "date");
    assert.deepEqual(q.result, { lo: D("2026-04-01"), hi: D("2026-04-30") });
    // The YES markets closed on Apr 21, but it can have happened as early as Apr 1.
    assert.equal(q.knownAt, D("2026-04-01") * DAY);
    assert.equal(isoOf(asOfDay(q)), "2026-03-24");
    assert.equal(minDateIso(q), "2026-03-24");
  });

  it("uses the YES market's close when that comes first", async () => {
    const early = PMARKETS.map((m, i) => (i === 1 ? { ...m, closedTime: "2026-03-28 10:00:00+00" } : m));
    // (The NO on Mar 31 closed after this YES: fine, it closed after its own deadline.)
    const q = question(await pmSrc(early), "date");
    assert.equal(q.knownAt, T("2026-03-28T10:00:00Z"));
  });

  it("asks a ladder that ended with every deadline NO: the answer is after the last one", async () => {
    const allNo = PMARKETS.map((m, i) => ({ ...m, outcomePrices: '["0", "1"]', closedTime: ["2026-04-01 13:00:00+00", "2026-05-01 13:00:00+00", "2026-07-01 13:00:00+00"][i] }));
    const q = question(await pmSrc(allNo), "date");
    assert.deepEqual(q.result, { lo: D("2026-07-01") });
    assert.equal(q.knownAt, T("2026-07-01T13:00:00Z"));
    assert.match(rangeQuestion(await pmSrc(allNo.map((m, i) => (i === 2 ? { ...m, closedTime: undefined } : m))), "date") as string, /last deadline closed/);
  });

  it("won't ask a date that happened by the first deadline, was voided, is open, or has no close times", async () => {
    const first = PMARKETS.map((m, i) => (i === 0 ? { ...m, outcomePrices: '["1", "0"]' } : m));
    assert.match(rangeQuestion(await pmSrc(first), "date") as string, /by its first deadline/);
    assert.match(rangeQuestion(await pmSrc(PMARKETS.map((m) => ({ ...m, outcomePrices: '["0.5", "0.5"]' }))), "date") as string, /voided/);
    assert.match(rangeQuestion(await pmSrc(PMARKETS.map((m) => ({ ...m, closed: false, outcomePrices: '["0.5", "0.4"]' })), { closed: false }), "date") as string, /hasn't settled/);
    assert.match(rangeQuestion(await pmSrc(PMARKETS.map((m) => ({ ...m, closedTime: undefined }))), "date") as string, /confirmed/);
  });

  it("asks a '…continues through …?' ladder as when it ended", async () => {
    const until = [
      pm("March 31, 2026", '["1", "0"]', "2026-04-02 13:00:00+00", "t-mar", { question: "Truce continues through March 31, 2026?" }),
      pm("April 30, 2026", '["0", "1"]', "2026-04-15 09:00:00+00", "t-apr", { question: "Truce continues through April 30, 2026?" }),
    ];
    const src = await pmSrc(until, { title: "Truce continues through...?" });
    assert.equal(src.until, true);
    const q = question(src, "date");
    assert.deepEqual(q.result, { lo: D("2026-04-01"), hi: D("2026-04-30") });
    assert.equal(q.knownAt, D("2026-04-01") * DAY);
  });
});

describe("range practice: the market's reading back then", () => {
  it("rebuilds a Kalshi ladder's CDF from its prices a week out", async () => {
    const q = question(await kalshiSrc(), "number");
    const h = kalshiEventCandlePoints((kalshiCandles().json));
    const c = readingAt(q, h)!;
    assert.deepEqual(c.edges, [0.15, 0.25, 0.35, 0.45]);
    assert.deepEqual(c.cum, [0.09, 0.39, 0.79, 0.94]);
  });

  it("has no reading when too few markets had prices, or the market was already sure", async () => {
    const q = question(await kalshiSrc(), "number");
    // Only one threshold priced: not enough for a ladder.
    assert.equal(readingAt(q, kalshiEventCandlePoints(kalshiCandles({ a: [], b: [], c: [] }).json)), undefined);
    // Prices too old to count (the event wasn't trading a week out).
    const old = new Date(ASOF_K - (MAX_PRICE_AGE_DAYS + 1) * DAY).toISOString();
    assert.equal(readingAt(q, kalshiEventCandlePoints(kalshiCandles({ a: [candle(old, 0.9, 0.92)], b: [candle(old, 0.6, 0.62)], c: [candle(old, 0.2, 0.22)], d: [candle(old, 0.05, 0.07)] }).json)), undefined);
    // All but sure: every edge outside 1–99%.
    const sure = [candle(DAY_BEFORE, 0.995, 1)], none = [candle(DAY_BEFORE, 0, 0.005)];
    assert.equal(readingAt(q, kalshiEventCandlePoints(kalshiCandles({ a: sure, b: sure, c: none, d: none }).json)), undefined);
    // A threshold that's sure is dropped, the rest kept.
    const c = readingAt(q, kalshiEventCandlePoints(kalshiCandles({ a: sure }).json))!;
    assert.deepEqual(c.edges, [0.25, 0.35, 0.45]);
  });

  it("reads a date ladder from the as-of day: open at the top, floor at that day", async () => {
    const q = question(await pmSrc(), "date");
    assert.deepEqual(readingMarkets(q).map((m) => m.id), ["x-by-t-mar", "x-by-t-apr", "x-by-t-jun"]);
    const h = new Map([["x-by-t-mar", [{ t: T("2026-03-24T00:00:00Z"), p: 0.1 }]], ["x-by-t-apr", [{ t: T("2026-03-24T00:00:00Z"), p: 0.4 }]], ["x-by-t-jun", [{ t: T("2026-03-24T00:00:00Z"), p: 0.7 }]]]);
    const c = readingAt(q, h)!;
    assert.deepEqual(c.edges, [D("2026-03-31") + 0.5, D("2026-04-30") + 0.5, D("2026-06-30") + 0.5]);
    assert.deepEqual(c.cum, [0.1, 0.4, 0.7]);
    assert.equal(c.openTop, true);
    assert.equal(c.lo, D("2026-03-24") - 0.5);
  });

  it("leaves out deadlines already past on the as-of day", async () => {
    const early = [pm("March 20, 2026", '["0", "1"]', "2026-03-21 13:00:00+00", "t-m20"), ...PMARKETS];
    const q = question(await pmSrc(early), "date");
    assert.deepEqual(readingMarkets(q).map((m) => m.id), ["x-by-t-mar", "x-by-t-apr", "x-by-t-jun"]);
  });

  it("reads a '…continues through …?' ladder's prices the other way round", async () => {
    const until = [
      pm("March 31, 2026", '["1", "0"]', "2026-04-02 13:00:00+00", "t-mar", { question: "Truce continues through March 31, 2026?" }),
      pm("April 30, 2026", '["0", "1"]', "2026-04-15 09:00:00+00", "t-apr", { question: "Truce continues through April 30, 2026?" }),
    ];
    const q = question(await pmSrc(until, { title: "Truce continues through...?" }), "date");
    const h = new Map([["x-by-t-mar", [{ t: T("2026-03-24T00:00:00Z"), p: 0.8 }]], ["x-by-t-apr", [{ t: T("2026-03-24T00:00:00Z"), p: 0.3 }]]]);
    assert.deepEqual(readingAt(q, h)!.cum, [0.2, 0.7]);
  });

  it("reads Polymarket brackets, and has no reading when brackets are missing", async () => {
    const br = (g: string, yes: boolean, token: string) => ({ slug: `cpi-${token}`, groupItemTitle: g, active: true, closed: true, outcomePrices: yes ? '["1", "0"]' : '["0", "1"]', closedTime: "2026-11-12 13:30:00+00", clobTokenIds: `["${token}", "n"]` });
    routes({ "/events/slug/cpi": ok({ slug: "cpi", title: "CPI in October?", negRisk: true, closed: true, markets: [br("<3.0%", false, "a"), br("3.0-3.2%", false, "b"), br("3.3-3.5%", true, "c"), br(">3.5%", false, "d")] }) });
    const src = await lookupRange({ provider: "polymarket", id: "cpi" }, KB);
    assert.equal(src.closedAt, T("2026-11-12T13:30:00Z"));
    const q = question(src, "number");
    assert.deepEqual(q.result, { lo: 3.3, hi: 3.5 });
    const at = (p: number) => [{ t: q.asOf - DAY, p }];
    const c = readingAt(q, new Map([["cpi-a", at(0.1)], ["cpi-b", at(0.3)], ["cpi-c", at(0.4)], ["cpi-d", at(0.2)]]))!;
    assert.deepEqual(c.edges, [2.95, 3.25, 3.55]);
    assert.deepEqual(c.cum, [0.1, 0.4, 0.8]);
    assert.equal(readingAt(q, new Map([["cpi-a", at(0.1)], ["cpi-c", at(0.4)]])), undefined);
  });
});

describe("range practice: which Polymarket events can be asked", () => {
  const ev = (title: string, negRisk: boolean, names: string[] = []) => ({ slug: "s", title, negRisk, markets: names.map((g) => ({ groupItemTitle: g })) });

  it("takes date ladders ('…by …?', '…continues through …?') and number brackets", () => {
    assert.equal(polymarketKind(ev("X by...?", false)), "date");
    assert.equal(polymarketKind(ev("Truce continues through...?", false)), "date");
    assert.equal(polymarketKind(ev("CPI in October?", true, ["<3.0%", "3.0-3.2%", "3.3-3.5%", ">3.5%"])), "number");
  });

  it("leaves out the rest", () => {
    assert.equal(polymarketKind(ev("Fed decision in January?", false)), undefined); // not a "by" title
    assert.equal(polymarketKind(ev("Will Maduro still be in power by...?", false)), undefined);
    assert.equal(polymarketKind(ev("World Cup Winner", true, ["Spain", "France", "Brazil"])), undefined);
    assert.equal(polymarketKind(ev("CPI in October?", true, ["<3.0%", ">3.0%"])), undefined); // too few ranges
    assert.equal(polymarketKind({ negRisk: true }), undefined);
    assert.equal(polymarketKind({}), undefined);
  });
});

describe("range practice: fetchRangeQuestion", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  /** Random numbers in this order, then 0. */
  const seq = (...xs: number[]) => () => (xs.length ? xs.shift()! : 0);
  const KX = KALSHI_SERIES.indexOf("KXCPI") / KALSHI_SERIES.length + 0.001;

  const kalshiRoutes = (extra: Record<string, unknown> = {}) => routes({
    "/events?status=settled&series_ticker=KXCPI&": ok({ events: [{ event_ticker: "CPI-21JUN" }, { event_ticker: KEV }, { event_ticker: 5 }] }),
    "/candlesticks": kalshiCandles(),
    [`/events/${KEV}?`]: kalshiEvent(),
    ...extra,
  } as never);

  it("finds a settled Kalshi number, with the market's reading a week out", async () => {
    kalshiRoutes();
    const tried = new Set<string>();
    const { q, reading } = await runWithTimers(fetchRangeQuestion(new Set(), KB, tried, seq(0.1, KX, 0), NOW));
    assert.equal(q.id, `kalshi:${KEV}`);
    assert.deepEqual(reading.cum, [0.09, 0.39, 0.79, 0.94]);
    assert.deepEqual([...tried], [`kalshi:${KEV}`]);
    // Only events in the series' current format ("KXCPI-…") are asked.
    assert.ok(!__requests.some((u) => u.includes("CPI-21JUN")));
  });

  it("finds a settled Polymarket date ladder", async () => {
    routes({
      "/events?closed=true": ok([{ slug: "fed", title: "Fed decision?", negRisk: false }, { slug: "x-by", title: "X by...?", negRisk: false, markets: [] }]),
      "/events/slug/x-by": pmEvent(),
      "market=t-mar&": hist([["2026-03-24T00:00:00Z", 0.1]]), "market=t-apr&": hist([["2026-03-24T00:00:00Z", 0.4]]), "market=t-jun&": hist([["2026-03-24T00:00:00Z", 0.7]]),
    });
    const { q, reading } = await runWithTimers(fetchRangeQuestion(new Set(), KB, new Set(), seq(0.9, 0.35, 0), NOW));
    assert.equal(q.id, "polymarket:x-by");
    assert.deepEqual(reading.cum, [0.1, 0.4, 0.7]);
    assert.equal(__requests[0], `${GAMMA}/events?closed=true&order=volume&ascending=false&limit=50&offset=150`);
  });

  it("skips what you've seen or it has tried, and gives up after a few tries", async () => {
    kalshiRoutes();
    await assert.rejects(runWithTimers(fetchRangeQuestion(new Set([`kalshi:${KEV}`]), KB, new Set(), seq(0.1, KX), NOW)), /Couldn't find a new practice question/);
    await assert.rejects(runWithTimers(fetchRangeQuestion(new Set(), KB, new Set([`kalshi:${KEV}`]), seq(0.1, KX), NOW)), /Couldn't find/);
    assert.ok(TRIES >= 3);
  });

  it("passes over events it can't use: unreadable, unsettled, settled after now, no reading then", async () => {
    const tryWith = async (extra: Record<string, unknown>, now = NOW) => {
      kalshiRoutes(extra);
      const tried = new Set<string>();
      await assert.rejects(runWithTimers(fetchRangeQuestion(new Set(), KB, tried, seq(0.1, KX), now)), /Couldn't find/);
      assert.ok(tried.has(`kalshi:${KEV}`)); // not looked up again
    };
    await tryWith({ [`/events/${KEV}?`]: { status: 500 } });
    await tryWith({ [`/events/${KEV}?`]: kalshiEvent([kt(0.1, ""), kt(0.2, "")]) });
    await tryWith({}, T(CLOSE) - 1);
    await tryWith({ "/candlesticks": kalshiCandles({ a: [], b: [], c: [] }) });
  });

  it("waits out a rate limit once, and stops on a second", async () => {
    let n = 0;
    kalshiRoutes({ [`/events/${KEV}?`]: () => (++n === 1 ? { status: 429 } : kalshiEvent()) });
    const { q } = await runWithTimers(fetchRangeQuestion(new Set(), KB, new Set(), seq(0.1, KX, 0), NOW));
    assert.equal(q.id, `kalshi:${KEV}`);
    kalshiRoutes({ [`/events/${KEV}?`]: { status: 429 } });
    await assert.rejects(runWithTimers(fetchRangeQuestion(new Set(), KB, new Set(), seq(0.1, KX, 0), NOW)), /Rate limited/);
  });
});

describe("range practice: choosing a topic and kind", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  const seq = (...xs: number[]) => () => (xs.length ? xs.shift()! : 0);
  const KX = KALSHI_SERIES.indexOf("KXCPI") / KALSHI_SERIES.length + 0.001;
  const LADDER = { slug: "x-by", title: "X by...?", negRisk: false, markets: [] };
  const BRACKETS = { slug: "cpi", title: "CPI in October?", negRisk: true, markets: ["<3.0%", "3.0-3.2%", "3.3-3.5%", ">3.5%"].map((g) => ({ groupItemTitle: g })) };
  const ladderRoutes = (list: unknown[]) => routes({
    "/events?closed=true": ok(list),
    "/events/slug/x-by": pmEvent(),
    "market=t-mar&": hist([["2026-03-24T00:00:00Z", 0.1]]), "market=t-apr&": hist([["2026-03-24T00:00:00Z", 0.4]]), "market=t-jun&": hist([["2026-03-24T00:00:00Z", 0.7]]),
  });
  const kalshiRoutes = () => routes({
    "/events?status=settled&series_ticker=KXCPI&": ok({ events: [{ event_ticker: KEV }] }),
    "/candlesticks": kalshiCandles(),
    [`/events/${KEV}?`]: kalshiEvent(),
  } as never);

  it("searches Polymarket on the topic's tag and never asks Kalshi for another topic", async () => {
    ladderRoutes([{ ...LADDER, tags: [{ slug: "crypto" }, { slug: "politics" }] }]);
    const pick = await runWithTimers(fetchRangeQuestion(new Set(), KB, new Set(), seq(0.1, 0, 0), NOW, { topic: "crypto", kind: "any" }));
    assert.equal(pick.q.id, "polymarket:x-by");
    assert.deepEqual(pick.topics, ["politics", "crypto"]);
    assert.equal(__requests[0], `${GAMMA}/events?closed=true&order=volume&ascending=false&limit=50&offset=50&tag_slug=crypto`);
    assert.ok(!__requests.some((u) => u.startsWith(KB)));
  });

  it("records the topic chosen when the event's tags have none of ours, and none on any topic", async () => {
    ladderRoutes([{ ...LADDER, tags: [{ slug: "memecoins" }] }]);
    assert.deepEqual((await runWithTimers(fetchRangeQuestion(new Set(), KB, new Set(), seq(0, 0, 0), NOW, { topic: "crypto", kind: "any" }))).topics, ["crypto"]);
    ladderRoutes([{ ...LADDER, tags: "crypto" }]);
    assert.deepEqual((await runWithTimers(fetchRangeQuestion(new Set(), KB, new Set(), seq(0.9, 0, 0), NOW, { topic: "any", kind: "any" }))).topics, []);
    ladderRoutes([LADDER]);
    assert.deepEqual((await runWithTimers(fetchRangeQuestion(new Set(), KB, new Set(), seq(0.9, 0, 0), NOW))).topics, []);
  });

  it("counts a Kalshi event as the economy, on any topic or the economy", async () => {
    for (const topic of ["any", "economy"]) {
      kalshiRoutes();
      const pick = await runWithTimers(fetchRangeQuestion(new Set(), KB, new Set(), seq(0.1, KX, 0), NOW, { topic, kind: "number" }));
      assert.equal(pick.q.id, `kalshi:${KEV}`, topic);
      assert.deepEqual(pick.topics, ["economy"]);
    }
  });

  it("asks only for dates when dates are chosen: no Kalshi, no brackets", async () => {
    ladderRoutes([BRACKETS, LADDER]);
    // 0.1 would pick Kalshi on any kind; dates never do, so it goes to the list, and only the ladder fits.
    const pick = await runWithTimers(fetchRangeQuestion(new Set(), KB, new Set(), seq(0.1, 0, 0), NOW, { topic: "any", kind: "date" }));
    assert.equal(pick.q.kind, "date");
    assert.ok(!__requests.some((u) => u.startsWith(KB)));
  });

  it("asks only for numbers when numbers are chosen, and says so when there are none", async () => {
    ladderRoutes([LADDER]);
    await assert.rejects(
      runWithTimers(fetchRangeQuestion(new Set(), KB, new Set(), () => 0.9, NOW, { topic: "any", kind: "number" })),
      (e: Error) => e.message === "Couldn't find a new number practice question. Try again later, or choose another kind.",
    );
    assert.ok(!__requests.some((u) => u.includes("/events/slug/x-by"))); // the ladder isn't looked up
  });

  it("names the topic when nothing on it can be found", async () => {
    ladderRoutes([]);
    await assert.rejects(
      runWithTimers(fetchRangeQuestion(new Set(), KB, new Set(), seq(), NOW, { topic: "sports", kind: "date" })),
      (e: Error) => e.message === "Couldn't find a new date practice question on Sports. Try again later, or choose another topic or kind.",
    );
    assert.ok(__requests.length > 0 && __requests.every((u) => u.includes("&tag_slug=sports")));
  });

  it("tries more events with a topic or kind chosen, since fewer fit", async () => {
    const lists = (filter?: { topic: string; kind: "any" | "number" | "date" }) => {
      ladderRoutes([]);
      return runWithTimers(fetchRangeQuestion(new Set(), KB, new Set(), () => 0.9, NOW, filter)).catch(() => __requests.filter((u) => u.includes("/events?closed=true")).length);
    };
    assert.equal(await lists(), TRIES);
    assert.equal(await lists({ topic: "any", kind: "any" }), TRIES);
    assert.equal(await lists({ topic: "crypto", kind: "any" }), NARROW_TRIES);
    assert.equal(await lists({ topic: "any", kind: "date" }), NARROW_TRIES);
    assert.ok(NARROW_TRIES > TRIES);
  });

  it("keeps an answer's topics on its record, and none when there are none", async () => {
    const q = question(await pmSrc(), "date");
    assert.deepEqual(rangeRecord(q, [D("2026-04-01"), D("2026-05-01"), D("2026-06-01")], undefined, 9, ["tech"]).topics, ["tech"]);
    assert.ok(!("topics" in rangeRecord(q, [D("2026-04-01"), D("2026-05-01"), D("2026-06-01")], undefined, 9, [])));
    assert.ok(!("topics" in rangeRecord(q, [D("2026-04-01"), D("2026-05-01"), D("2026-06-01")], undefined, 9)));
  });
});

// ---------- Answers and scores ----------

const NUM: RangePracticeRecord = {
  id: `kalshi:${KEV}`, title: "CPI in Oct 2026", kind: "number", unit: "%", step: 0.1, asOf: ASOF_K, qs: [0.1, 0.3, 0.5],
  result: { value: 0.3 }, mkt: { edges: [0.15, 0.25, 0.35, 0.45], cum: [0.09, 0.39, 0.79, 0.94] }, at: 5,
};
const DATE: RangePracticeRecord = {
  id: "polymarket:x-by", title: "X by...?", url: "https://polymarket.com/event/x-by", kind: "date", unit: "", step: 1, asOf: D("2026-03-25") * DAY,
  qs: [D("2026-03-28"), D("2026-04-20"), D("2026-08-01")], result: { lo: D("2026-04-01"), hi: D("2026-04-30") },
  mkt: { edges: [D("2026-03-31") + 0.5, D("2026-04-30") + 0.5, D("2026-06-30") + 0.5], cum: [0.1, 0.4, 0.7], lo: D("2026-03-24") - 0.5, openTop: true }, at: 6,
};

describe("range practice: scores", () => {
  it("scores your ranges and your RPS against the market's at its edges", () => {
    const s = scoreRangePractice(NUM);
    assert.deepEqual([s.in80, s.in50], [true, true]);
    near(s.pit, 0.5);
    const d = practiceDist(NUM);
    // The market's edges and one more 0.1 out on each side, to your 10% and 90% points (0.1 and 0.5).
    const edges = [0.05, ...NUM.mkt!.edges, 0.55];
    near(s.you, rps((e) => cdf(d, e), edges, NUM.result)!);
    near(s.market, rps((e) => (e < 0.1 ? 0.09 : e > 0.5 ? 0.94 : NUM.mkt!.cum[NUM.mkt!.edges.indexOf(e)]), edges, NUM.result)!);
  });

  it("doesn't call a range far off the answer a win over the market", () => {
    const gas: RangePracticeRecord = {
      id: "kalshi:KXAAAGASM-26JUL31", title: "Gas prices in the US this month?", kind: "number", unit: "", step: 0.01, asOf: ASOF_K,
      qs: [3, 3.2, 3.4], result: { value: 4.106 }, at: 7,
      mkt: { edges: [4.105, 4.125, 4.145, 4.165, 4.185, 4.205, 4.225, 4.245, 4.265, 4.285, 4.305, 4.405, 4.505], cum: [0.015, 0.035, 0.085, 0.115, 0.195, 0.29, 0.415, 0.55, 0.705, 0.805, 0.84, 0.965, 0.985] },
    };
    const s = scoreRangePractice(gas);
    assert.ok(s.you! > s.market!);
    assert.match(rangeRevealLines(gas).at(-1)!, /The market did better\.$/);
    assert.match(rangeRevealLines({ ...gas, qs: [4.0, 4.1, 4.2] }).at(-1)!, /You beat the market\.$/);
  });

  it("misses when the answer is outside, and has no RPS without a reading", () => {
    const s = scoreRangePractice({ ...NUM, qs: [0.5, 0.6, 0.7], mkt: undefined });
    assert.deepEqual([s.in80, s.in50, s.you, s.market], [false, false, undefined, undefined]);
    near(s.pit, 0, 0.1);
  });

  it("can't tell for a range result that runs across your range, but still scores what it can", () => {
    const s = scoreRangePractice(DATE);
    assert.equal(s.in80, true); // Apr 1–30 is inside Mar 28 – Aug 1
    const wide = scoreRangePractice({ ...DATE, qs: [D("2026-04-15"), D("2026-05-01"), D("2026-06-01")] });
    assert.equal(wide.in80, undefined); // Apr 1–30 straddles your 10% date
    assert.ok(wide.you !== undefined && wide.market !== undefined);
  });

  it("starts a date forecast on the as-of day", () => {
    assert.deepEqual(practiceDist(DATE), { qs: DATE.qs, levels: [0.1, 0.5, 0.9], step: 1, floor: D("2026-03-24") - 0.5 });
    assert.deepEqual(practiceDist({ ...NUM, min: 0 }), { qs: NUM.qs, levels: [0.1, 0.5, 0.9], step: 0.1, min: 0 });
  });

  it("sums up coverage, the score against the market, and where answers fell", () => {
    const miss = { ...NUM, id: "b", qs: [0.5, 0.6, 0.7] }, noMkt = { ...NUM, id: "c", mkt: undefined };
    const s = rangePracticeStats([NUM, miss, noMkt, DATE]);
    assert.equal(s.n, 4);
    assert.deepEqual([s.cover80.hits, s.cover80.n], [3, 4]);
    assert.equal(s.h2hN, 3);
    assert.equal(s.wins + s.losses <= 3, true);
    assert.equal(s.pitBins.reduce((a, b) => a + b, 0), 4);
    const empty = rangePracticeStats([]);
    assert.deepEqual([empty.n, empty.h2hN, empty.you, empty.cover80.n], [0, 0, undefined, 0]);
  });

  it("ignores records it can't read", () => {
    const bad = [{ ...NUM, qs: [1, 2] }, { ...NUM, qs: [1, NaN, 3] }, { ...NUM, result: null }, { ...NUM, qs: "x" }] as unknown as RangePracticeRecord[];
    assert.equal(rangePracticeStats([...bad, NUM]).n, 1);
  });

  it("counts wins and losses against the market", () => {
    const beat = { ...NUM, id: "w", qs: [0.25, 0.3, 0.35] }, lost = { ...NUM, id: "l", qs: [0.0, 0.5, 1.0] };
    const s = rangePracticeStats([beat, lost]);
    assert.deepEqual([s.wins, s.losses], [1, 1]);
  });
});

describe("range practice: what's shown", () => {
  it("says how you've done so far", () => {
    assert.match(rangeStatsLine(rangePracticeStats([])), /^No range practice yet/);
    const line = rangeStatsLine(rangePracticeStats([NUM, { ...NUM, id: "b", qs: [0.5, 0.6, 0.7] }]));
    assert.match(line, /^2 practiced · your 80% ranges held 1 of 2 \(50%\), aim for 80% · 50% ranges held 1 of 2 \(50%\) · against the market a week out: you \d\.\d{3}, market \d\.\d{3} on 2, won \d, lost \d/);
    assert.ok(!/against the market/.test(rangeStatsLine(rangePracticeStats([{ ...NUM, mkt: undefined }]))));
    // An answer known only as a range across both of your ranges decides neither.
    const undecided = { ...DATE, qs: [D("2026-04-15"), D("2026-04-20"), D("2026-04-25")], mkt: undefined };
    assert.equal(rangeStatsLine(rangePracticeStats([undecided])), "1 practiced · your 80% ranges not decided yet, aim for 80% · 50% ranges not decided yet");
  });

  it("asks a number with its unit and step, as of a week before", async () => {
    const q = question(await kalshiSrc(), "number");
    assert.equal(rangeAskedLine(q), "Forecast as if it's Nov 5, 2026, a week before the answer could be known: the market's reading then is your benchmark. Answers are in %, to 0.1.");
    assert.match(rangeAskedLine({ ...q, src: { ...q.src, unit: "" } }), / Answers are to 0\.1\.$/);
    assert.match(rangeAskedLine({ ...q, src: { ...q.src, step: 0 } }), / Answers are in %\.$/);
    assert.match(rangeAskedLine({ ...q, src: { ...q.src, unit: "", step: 0 } }), /your benchmark\.$/);
  });

  it("asks a date with its last deadline", async () => {
    const q = question(await pmSrc(), "date");
    assert.equal(rangeAskedLine(q), "Forecast as if it's Mar 24, 2026, a week before the answer could be known: the market's reading then is your benchmark. Its last deadline is Jun 30, 2026; dates after that are fine (\"not by then\").");
  });

  it("reveals the answer, your ranges and the market's", () => {
    const lines = rangeRevealLines(NUM);
    assert.equal(lines[0], "The answer: 0.3%.");
    assert.equal(lines[1], "You said 0.1 – 0.5% (median 0.3%).");
    assert.equal(lines[2], "Your 80% range held it; your 50% range held it.");
    // 10%: 0.15 + 0.1 × 0.01/0.30; median 0.25 + 0.1 × 0.11/0.40; 90%: 0.35 + 0.1 × 0.11/0.15 (to a tenth of the step).
    assert.equal(lines[3], "The market then: median 0.28%, 80% range 0.15% to 0.42%.");
    assert.match(lines[4], /^Score against it \(lower is better\): you \d\.\d{3}, market \d\.\d{3}\. (You beat the market|The market did better)\.$/);
    assert.equal(lines.length, 5);
  });

  it("rounds the market's readings to a tenth of the step", () => {
    const l = rangeRevealLines({ ...NUM, mkt: { edges: [0.15, 0.25, 0.35, 0.45], cum: [0.091234, 0.391234, 0.791234, 0.94] } })[3];
    assert.ok(!/\d\.\d{3,}%/.test(l), l);
  });

  it("says when it can't tell, when there's no reading, and on a tie", () => {
    const wide = rangeRevealLines({ ...DATE, qs: [D("2026-04-15"), D("2026-05-01"), D("2026-06-01")], mkt: undefined });
    assert.equal(wide[0], "The answer: Apr 1 – Apr 30, 2026.");
    assert.equal(wide[2], "Can't tell if your ranges held it: the answer is only known as a range that runs across them.");
    assert.equal(wide[3], "No market reading from then to compare with.");
    // Your 80% range (Mar 25 – Aug 1) holds Apr 1–30; your 50% range (about Apr 3 – Jun 22) runs across it.
    const half = rangeRevealLines({ ...DATE, qs: [D("2026-03-25"), D("2026-04-15"), D("2026-08-01")] })[2];
    assert.equal(half, "Your 80% range held it; can't tell for your 50% range.");
    const missed = rangeRevealLines({ ...NUM, qs: [0.5, 0.6, 0.7] })[2];
    assert.equal(missed, "Your 80% range missed it; your 50% range missed it.");
    const tie = rangeRevealLines({ ...NUM, mkt: { edges: [0.25], cum: [0.5] } });
    assert.ok(tie.some((l) => /A tie with the market|You beat|The market did better/.test(l)));
  });

  it("says a date market's high end is after its last deadline", () => {
    // 10% falls on the end of Mar 31 (read as Apr 1); 90% is past the last deadline, where the market says nothing.
    assert.equal(rangeRevealLines(DATE)[3], "The market then: median May 21, 2026, 80% range Apr 1, 2026 to after Jun 30, 2026.");
  });

  it("reads values as dates or numbers", () => {
    assert.deepEqual(scaleOf(DATE), { kind: "date", unit: "", step: 1 });
    assert.deepEqual(scaleOf(NUM), { kind: "number", unit: "%", step: 0.1 });
  });
});

describe("range practice: answering", () => {
  it("takes numbers checked against the event's step and lowest value", async () => {
    const q = question(await kalshiSrc(), "number");
    assert.deepEqual(practicePoints(q, ["0.1", "0.3", "0.5"]), [0.1, 0.3, 0.5]);
    assert.match(practicePoints(q, ["0.1", "", "0.5"]) as string, /median/);
    assert.match(practicePoints(q, ["0.5", "0.3", "0.1"]) as string, /./);
    assert.match(practicePoints({ ...q, src: { ...q.src, min: 0 } }, ["-1", "0.3", "0.5"]) as string, /./);
  });

  it("takes dates from the as-of day on, not before", async () => {
    const q = question(await pmSrc(), "date");
    assert.deepEqual(practicePoints(q, ["2026-03-24", "2026-04-20", "2026-08-01"]), [D("2026-03-24"), D("2026-04-20"), D("2026-08-01")]);
    assert.equal(practicePoints(q, ["2026-03-23", "2026-04-20", "2026-08-01"]), "Your 10% date is before Mar 24, 2026, the day you're forecasting from.");
    assert.match(practicePoints(q, ["2026-05-01", "2026-04-20", "2026-08-01"]) as string, /on or after/);
    assert.match(practicePoints(q, ["", "2026-04-20", "2026-08-01"]) as string, /Pick your 10%/);
  });

  it("records the answer with the reading", async () => {
    const q = question(await kalshiSrc(), "number");
    const r = rangeRecord(q, [0.1, 0.3, 0.5], NUM.mkt, 5);
    assert.deepEqual(r, { ...NUM, id: `kalshi:${KEV}` });
    const pq = question(await pmSrc(), "date");
    const d = rangeRecord(pq, DATE.qs, undefined, 6);
    assert.deepEqual([d.kind, d.unit, d.step, d.url, "mkt" in d, "min" in d], ["date", "", 1, "https://polymarket.com/event/x-by", false, false]);
    assert.equal(rangeRecord({ ...q, src: { ...q.src, min: 0 } }, [0.1, 0.3, 0.5], undefined, 1).min, 0);
  });

  it("links to the event", () => {
    assert.equal(eventUrl(DATE), "https://polymarket.com/event/x-by");
    assert.equal(eventUrl(NUM), "https://kalshi.com/markets/kxcpi/kxcpi-26oct");
    assert.equal(eventUrl({ id: "polymarket:x" }), undefined);
    assert.equal(eventUrl({ id: "nothing" }), undefined);
  });

  it("keeps one answer per event, the latest", () => {
    assert.deepEqual(applyRangePractice(undefined, {}), []);
    const one = applyRangePractice(undefined, { record: NUM });
    assert.deepEqual(one, [NUM]);
    const two = applyRangePractice(one, { record: DATE });
    assert.deepEqual(two.map((r) => r.id), [NUM.id, DATE.id]);
    const again = applyRangePractice(two, { record: { ...NUM, at: 9 } });
    assert.deepEqual(again.map((r) => [r.id, r.at]), [[DATE.id, 6], [NUM.id, 9]]);
    assert.equal(applyRangePractice(two, {}), two);
  });
});


describe("range lookups: when trading stopped, and each market's price-history token", () => {
  it("gives a settled Kalshi event's earliest close, and none while any market is open", async () => {
    const src = await kalshiSrc([kt(0.1, "yes", { close_time: "2026-11-12T15:00:00Z" }), kt(0.2, "no")]);
    assert.equal(src.closedAt, T(CLOSE));
    assert.equal((await kalshiSrc([kt(0.1, "yes"), kt(0.2, "", { status: "active" })])).closedAt, undefined);
    assert.equal((await kalshiSrc(KMARKETS.map((m) => ({ ...m, close_time: "soon" })))).closedAt, undefined);
  });

  it("gives Polymarket markets their YES token, if they have one", async () => {
    const src = await pmSrc([PMARKETS[0], { ...PMARKETS[1], clobTokenIds: '["  ", "n"]' }, { ...PMARKETS[2], clobTokenIds: "[]" }]);
    assert.deepEqual(src.markets.map((m) => m.token), ["t-mar", undefined, undefined]);
  });

  it("gives no close to Polymarket brackets still trading", async () => {
    const br = (g: string, closed: boolean) => ({ slug: g, groupItemTitle: g, active: true, closed, outcomePrices: closed ? '["0", "1"]' : '["0.3", "0.7"]', closedTime: closed ? "2026-11-12 13:30:00+00" : undefined });
    routes({ "/events/slug/cpi": ok({ slug: "cpi", title: "CPI?", negRisk: true, markets: [br("<3.0%", true), br("3.0-3.2%", false), br(">3.2%", false)] }) });
    assert.equal((await lookupRange({ provider: "polymarket", id: "cpi" }, KB)).closedAt, undefined);
  });
});
