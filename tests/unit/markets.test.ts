import { KB, gamma, kalshiMarket, manifold, ok, routes } from "../helpers";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { __requests, __setRequestHandler } from "obsidian";
import { checkMarket, checkResolution, describeMarket, lookup, lookupEvent, lookupRange, savedMessage } from "../../src/journal/markets";
import { rangeResolution } from "../../src/journal/numeric-markets";

const K = { provider: "kalshi" as const, id: "KXTEST" };
const P = { provider: "polymarket" as const, id: "test-market" };

afterEach(() => __setRequestHandler(null));

describe("Kalshi lookup", () => {
  it("reads title, mid price and expected end date", async () => {
    routes({ "/markets/KXTEST": kalshiMarket({ yes_bid_dollars: "0.40", yes_ask_dollars: "0.44", last_price_dollars: "0.30", expected_expiration_time: "2027-03-01T15:00:00Z", close_time: "2027-04-01T00:00:00Z" }) });
    const i = await lookup(K, KB);
    assert.deepEqual([i.spec, i.title, i.endDate], [{ provider: "kalshi", id: "KXTEST" }, "Test market", "2027-03-01"]);
    assert.ok(Math.abs(i.p! - 0.42) < 1e-9);
    assert.equal(__requests[0], `${KB}/markets/KXTEST`);
  });

  it("uses the canonical ticker the API returns", async () => {
    routes({ "/markets/": kalshiMarket({ ticker: "KXTEST-REAL" }) });
    assert.equal((await lookup(K, KB)).spec.id, "KXTEST-REAL");
  });

  it("appends the yes sub-title unless the title already has it", async () => {
    routes({ "/markets/": kalshiMarket({ title: "World Cup winner", yes_sub_title: "Spain" }) });
    assert.equal((await lookup(K, KB)).title, "World Cup winner — Spain");
    routes({ "/markets/": kalshiMarket({ title: "Will Spain win?", yes_sub_title: "Spain" }) });
    assert.equal((await lookup(K, KB)).title, "Will Spain win?");
    routes({ "/markets/": ok({ market: {} }) });
    assert.equal((await lookup(K, KB)).title, "KXTEST");
  });

  it("falls back to close time for the end date", async () => {
    routes({ "/markets/": kalshiMarket({ close_time: "2027-04-01T00:00:00Z" }) });
    assert.equal((await lookup(K, KB)).endDate, "2027-04-01");
    routes({ "/markets/": kalshiMarket({}) });
    assert.equal((await lookup(K, KB)).endDate, undefined);
  });

  describe("price", () => {
    const priceOf = async (m: Record<string, unknown>) => { routes({ "/markets/": kalshiMarket(m) }); return (await lookup(K, KB)).p; };
    it("prefers the mid when the spread is 10 points or less", async () =>
      assert.ok(Math.abs((await priceOf({ yes_bid_dollars: 0.4, yes_ask_dollars: 0.5, last_price_dollars: 0.9 }))! - 0.45) < 1e-9));
    it("still uses the mid at exactly 10 points", async () =>
      assert.equal(await priceOf({ yes_bid_dollars: 0, yes_ask_dollars: 0.1, last_price_dollars: 0.9 }), 0.05));
    it("uses the last trade when the spread is wide", async () =>
      assert.equal(await priceOf({ yes_bid_dollars: 0.1, yes_ask_dollars: 0.9, last_price_dollars: 0.3 }), 0.3));
    it("uses a wide mid when there is no last trade", async () => {
      assert.equal(await priceOf({ yes_bid_dollars: 0.1, yes_ask_dollars: 0.9, last_price_dollars: 0 }), 0.5);
      assert.equal(await priceOf({ yes_bid_dollars: 0.1, yes_ask_dollars: 0.9 }), 0.5);
    });
    it("ignores an empty book (ask 0)", async () => {
      assert.equal(await priceOf({ yes_bid_dollars: 0, yes_ask_dollars: 0, last_price_dollars: 0.2 }), 0.2);
      assert.equal(await priceOf({ yes_bid_dollars: 0, yes_ask_dollars: 0 }), undefined);
    });
    it("has no price when nothing is quoted", async () => assert.equal(await priceOf({ yes_bid_dollars: "", last_price_dollars: "abc" }), undefined));
  });

  it("tolerates a trailing slash on the base URL and encodes the ticker", async () => {
    routes({ "/markets/": kalshiMarket({}) });
    await lookup({ provider: "kalshi", id: "A B/C" }, KB + "/");
    assert.equal(__requests[0], `${KB}/markets/A%20B%2FC`);
  });

  const errors: [string, unknown, RegExp][] = [
    ["404", { status: 404 }, /Kalshi market or event "KXTEST" not found$/],
    ["429", { status: 429 }, /Rate limited/],
    ["500", { status: 500 }, /Error: HTTP 500$/],
    ["no market field", { status: 200, json: { error: "x" } }, /Unexpected Kalshi response/],
    ["null body", { status: 200, json: null }, /Unexpected Kalshi response/],
  ];
  for (const [name, res, msg] of errors) {
    it(`fails clearly on ${name}`, async () => {
      __setRequestHandler(() => res as never);
      await assert.rejects(lookup(K, KB), msg);
    });
  }
});

describe("Kalshi lookup from an event ticker (a kalshi.com page link)", () => {
  const E = { provider: "kalshi" as const, id: "KXEV-26" };
  const mkt = (ticker: string, m: Record<string, unknown> = {}) => ({ ticker, title: "Event title", yes_sub_title: ticker.slice(-3), ...m });
  const event = (markets: unknown) => ok({ event: { event_ticker: "KXEV-26", title: "Event title" }, markets });

  it("uses an event's only market, saved under the market's ticker", async () => {
    routes({ "/markets/KXEV-26": { status: 404 }, "/events/KXEV-26": event([mkt("KXEV-26-ONE", { yes_bid_dollars: "0.30", yes_ask_dollars: "0.34" })]) });
    const i = await lookup(E, KB);
    assert.deepEqual(i.spec, { provider: "kalshi", id: "KXEV-26-ONE" });
    assert.ok(Math.abs(i.p! - 0.32) < 1e-9);
    assert.deepEqual(__requests, [`${KB}/markets/KXEV-26`, `${KB}/historical/markets/KXEV-26`, `${KB}/events/KXEV-26?with_nested_markets=false`]);
  });
  it("doesn't ask for the event when the ticker is a market", async () => {
    routes({ "/markets/KXEV-26": kalshiMarket({ ticker: "KXEV-26" }) });
    await lookup(E, KB);
    assert.equal(__requests.length, 1);
  });
  it("encodes the ticker and drops a trailing slash from the base", async () => {
    routes({ "/markets/": { status: 404 }, "/events/": event([mkt("X")]) });
    await lookup({ provider: "kalshi", id: "A B" }, KB + "/");
    assert.equal(__requests[1], `${KB}/historical/markets/A%20B`);
    assert.equal(__requests[2], `${KB}/events/A%20B?with_nested_markets=false`);
  });
  it("lists open markets to choose from when there are several", async () => {
    routes({ "/markets/": { status: 404 }, "/events/": event([
      mkt("KXEV-26-OLD", { status: "settled" }), mkt("KXEV-26-AAA", { status: "active" }), mkt("KXEV-26-BBB", { yes_sub_title: "" }),
      mkt("KXEV-26-CCC", { status: "open" }), mkt("KXEV-26-DDD", { status: "initialized" }), mkt("KXEV-26-EEE", { status: "active" }),
    ]) });
    await assert.rejects(lookup(E, KB), (e: Error) => {
      assert.equal(e.message, "That's a Kalshi event with 6 markets. Choose Multiple choice to forecast the whole event, or use one market's ticker, e.g. kalshi:KXEV-26-AAA (AAA), kalshi:KXEV-26-BBB, kalshi:KXEV-26-CCC (CCC), kalshi:KXEV-26-DDD (DDD)");
      return true;
    });
  });
  it("falls back to closed markets when none are open", async () => {
    routes({ "/markets/": { status: 404 }, "/events/": event([mkt("KXEV-26-A", { status: "settled", yes_sub_title: "A" }), mkt("KXEV-26-B", { status: "closed", yes_sub_title: "B" })]) });
    await assert.rejects(lookup(E, KB), /with 2 markets\. Choose Multiple choice to forecast the whole event, or use one market's ticker, e\.g\. kalshi:KXEV-26-A \(A\), kalshi:KXEV-26-B \(B\)$/);
  });
  it("ignores market entries without a ticker", async () => {
    routes({ "/markets/": { status: 404 }, "/events/": event([null, {}, { ticker: "" }, { ticker: 5 }, mkt("KXEV-26-ONE")]) });
    assert.equal((await lookup(E, KB)).spec.id, "KXEV-26-ONE");
  });
  for (const [name, body] of [["no markets", []], ["markets missing", undefined], ["markets not a list", "x"]] as const) {
    it(`refuses an event with ${name}`, async () => {
      routes({ "/markets/": { status: 404 }, "/events/": ok({ event: {}, markets: body }) });
      await assert.rejects(lookup(E, KB), /Kalshi event "KXEV-26" has no markets/);
    });
  }
  it("refuses a null event body", async () => {
    routes({ "/markets/": { status: 404 }, "/events/": ok(null) });
    await assert.rejects(lookup(E, KB), /has no markets/);
  });
  it("says neither exists when both 404", async () => {
    routes({});
    await assert.rejects(lookup(E, KB), /^Error: Kalshi market or event "KXEV-26" not found$/);
  });
  it("passes on other market errors without trying the event", async () => {
    routes({ "/markets/": { status: 500 }, "/events/": event([mkt("X")]) });
    await assert.rejects(lookup(E, KB), /HTTP 500/);
    assert.equal(__requests.length, 1);
  });
  it("passes on other event errors", async () => {
    routes({ "/markets/": { status: 404 }, "/events/": { status: 429 } });
    await assert.rejects(lookup(E, KB), /Rate limited/);
  });
  it("only lookup falls back: resolution checks use the saved market ticker", async () => {
    routes({ "/markets/": { status: 404 }, "/events/": event([mkt("X", { result: "yes" })]) });
    await assert.rejects(checkResolution(E, KB), /Market not found/);
    await assert.rejects(checkMarket(E, KB), /Market not found/);
    assert.ok(__requests.every((u) => !u.includes("/events/")));
  });
});

describe("Kalshi's historical archive (markets that settled a while ago)", () => {
  const H = (ticker: string, m: Record<string, unknown> = {}) => ({ ticker, title: "CPI", status: "finalized", ...m });
  const CPI = [
    H("KXCPIYOY-26AUG-T3.2", { strike_type: "greater", floor_strike: 3.2, yes_sub_title: "Above 3.2%", result: "yes", expiration_value: "Above 3.3%" }),
    H("KXCPIYOY-26AUG-T3.3", { strike_type: "greater", floor_strike: 3.3, yes_sub_title: "Above 3.3%", result: "yes", expiration_value: "Above 3.3%" }),
    H("KXCPIYOY-26AUG-T3.4", { strike_type: "greater", floor_strike: 3.4, yes_sub_title: "Above 3.4%", result: "no", expiration_value: "Above 3.3%" }),
  ];
  const archivedEvent = ok({ event: { event_ticker: "KXCPIYOY-26AUG", title: "Inflation in August 2026 (CPI YoY)", mutually_exclusive: false }, markets: [] });

  it("finds a market /markets no longer knows, and resolves it", async () => {
    routes({ "/historical/markets/KXOLD": ok({ market: { ticker: "KXOLD", title: "Old", result: "yes", status: "finalized" } }), "/markets/KXOLD": { status: 404 } });
    assert.equal((await lookup({ provider: "kalshi", id: "KXOLD" }, KB)).closed, "settled");
    assert.deepEqual(await checkResolution({ provider: "kalshi", id: "KXOLD" }, KB), { result: "yes" });
    assert.deepEqual(__requests.slice(0, 2), [`${KB}/markets/KXOLD`, `${KB}/historical/markets/KXOLD`]);
  });

  it("doesn't ask the archive for a market /markets has, and passes on other errors", async () => {
    routes({ "/markets/KXNEW": kalshiMarket({ ticker: "KXNEW" }) });
    await lookup({ provider: "kalshi", id: "KXNEW" }, KB);
    assert.equal(__requests.length, 1);
    routes({ "/historical/markets/KXOLD": { status: 500 }, "/markets/KXOLD": { status: 404 } });
    await assert.rejects(checkResolution({ provider: "kalshi", id: "KXOLD" }, KB), /HTTP 500/);
  });

  it("says neither has it when both 404", async () => {
    routes({});
    await assert.rejects(lookup({ provider: "kalshi", id: "KXGONE" }, KB), /Kalshi market or event "KXGONE" not found/);
  });

  it("reads an archived event's markets from the archive", async () => {
    routes({ "/events/KXCPIYOY-26AUG": archivedEvent, "/historical/markets?event_ticker=KXCPIYOY-26AUG": ok({ markets: CPI, cursor: "" }) });
    const src = await lookupRange({ provider: "kalshi", id: "KXCPIYOY-26AUG" }, KB);
    assert.deepEqual(src.markets.map((m) => [m.id, m.state]), [["KXCPIYOY-26AUG-T3.2", "yes"], ["KXCPIYOY-26AUG-T3.3", "yes"], ["KXCPIYOY-26AUG-T3.4", "no"]]);
    assert.equal(src.value, undefined); // "Above 3.3%" isn't a number: the answer comes from the markets
    assert.deepEqual(rangeResolution(src, src.step), { value: 3.4 });
    assert.equal(__requests[1], `${KB}/historical/markets?event_ticker=KXCPIYOY-26AUG&limit=1000`);
    const ev = await lookupEvent({ provider: "kalshi", id: "KXCPIYOY-26AUG" }, KB);
    assert.equal(ev.answers.length, 3);
  });

  it("doesn't ask the archive when the event lists its markets", async () => {
    routes({ "/events/KXCPIYOY-26AUG": ok({ event: { event_ticker: "KXCPIYOY-26AUG", title: "CPI", mutually_exclusive: false }, markets: CPI }) });
    await lookupRange({ provider: "kalshi", id: "KXCPIYOY-26AUG" }, KB);
    assert.equal(__requests.length, 1);
  });

  it("refuses an event with no markets in either place, and skips archive entries without a ticker", async () => {
    routes({ "/events/KXCPIYOY-26AUG": archivedEvent, "/historical/markets?event_ticker=": ok({ markets: [] }) });
    await assert.rejects(lookupRange({ provider: "kalshi", id: "KXCPIYOY-26AUG" }, KB), /has no markets/);
    routes({ "/events/KXCPIYOY-26AUG": archivedEvent });
    await assert.rejects(lookupRange({ provider: "kalshi", id: "KXCPIYOY-26AUG" }, KB), /has no markets/);
    routes({ "/events/KXCPIYOY-26AUG": archivedEvent, "/historical/markets?event_ticker=": ok({ markets: [{ title: "no ticker" }, null, CPI[0]] }) });
    assert.equal((await lookupRange({ provider: "kalshi", id: "KXCPIYOY-26AUG" }, KB)).markets.length, 1);
    routes({ "/events/KXCPIYOY-26AUG": archivedEvent, "/historical/markets?event_ticker=": ok({ markets: "x" }) });
    await assert.rejects(lookupRange({ provider: "kalshi", id: "KXCPIYOY-26AUG" }, KB), /has no markets/);
    routes({ "/events/KXCPIYOY-26AUG": archivedEvent, "/historical/markets?event_ticker=": { status: 429 } });
    await assert.rejects(lookupRange({ provider: "kalshi", id: "KXCPIYOY-26AUG" }, KB), /Rate limited/);
  });

  it("uses an archived event's only market when looked up by event ticker", async () => {
    routes({ "/events/KXEV-26": ok({ event: { event_ticker: "KXEV-26", title: "E" }, markets: [] }), "/historical/markets?event_ticker=KXEV-26": ok({ markets: [H("KXEV-26-ONE", { result: "no" })] }) });
    const i = await lookup({ provider: "kalshi", id: "KXEV-26" }, KB);
    assert.deepEqual(i.spec, { provider: "kalshi", id: "KXEV-26-ONE" });
  });
});

describe("Polymarket lookup", () => {
  it("reads the market and the CLOB midpoint for the first outcome", async () => {
    routes({ "/markets/slug/test-market": ok(gamma()), "midpoint?token_id=tok-yes": ok({ mid: "0.42" }) });
    const i = await lookup(P, KB);
    assert.deepEqual(i, {
      spec: { provider: "polymarket", id: "test-market", outcome: undefined },
      title: "Will it happen?", p: 0.42, endDate: "2027-06-30", outcomes: ["Yes", "No"], url: "https://polymarket.com/event/test-event",
    });
  });

  it("tracks another outcome by name, case-insensitively", async () => {
    routes({ "/markets/slug/": ok(gamma()), "midpoint?token_id=tok-no": ok({ mid: "0.58" }) });
    const i = await lookup({ ...P, outcome: "no" }, KB);
    assert.deepEqual([i.spec.outcome, i.p], ["No", 0.58]);
  });

  it("drops the outcome from the spec when it's the first one", async () => {
    routes({ "/markets/slug/": ok(gamma()), midpoint: ok({ mid: "0.4" }) });
    assert.equal((await lookup({ ...P, outcome: "Yes" }, KB)).spec.outcome, undefined);
  });

  it("rejects an outcome the market doesn't have", async () => {
    routes({ "/markets/slug/": ok(gamma()) });
    await assert.rejects(lookup({ ...P, outcome: "Maybe" }, KB), /Outcome "Maybe" not in \[Yes, No\]/);
  });

  it("falls back to Gamma's price when the midpoint fails or is empty", async () => {
    routes({ "/markets/slug/": ok(gamma()), midpoint: { status: 500 } });
    assert.equal((await lookup(P, KB)).p, 0.4);
    routes({ "/markets/slug/": ok(gamma()), midpoint: ok({}) });
    assert.equal((await lookup({ ...P, outcome: "No" }, KB)).p, 0.6);
  });

  it("skips the midpoint when there's no token", async () => {
    routes({ "/markets/slug/": ok(gamma({ clobTokenIds: undefined })) });
    assert.equal((await lookup(P, KB)).p, 0.4);
    assert.ok(!__requests.some((u) => u.includes("midpoint")));
  });

  it("copes with list fields given as real arrays, and with missing fields", async () => {
    routes({ "/markets/slug/": ok({ slug: "s", outcomes: ["Up", "Down"], outcomePrices: [] }) });
    const i = await lookup(P, KB);
    assert.deepEqual([i.title, i.p, i.endDate, i.url, i.outcomes], ["test-market", undefined, undefined, undefined, ["Up", "Down"]]);
  });

  it("uses endDateIso when endDate is missing", async () => {
    routes({ "/markets/slug/": ok(gamma({ endDate: undefined, endDateIso: "2027-01-05" })), midpoint: ok({ mid: "0.4" }) });
    assert.equal((await lookup(P, KB)).endDate, "2027-01-05");
  });

  describe("event slugs", () => {
    it("accepts an event with exactly one market", async () => {
      routes({ "/markets/slug/": { status: 404 }, "/events?slug=the-event": ok([{ markets: [gamma({ slug: "only-market" })] }]), midpoint: ok({ mid: "0.4" }) });
      assert.equal((await lookup({ ...P, id: "the-event" }, KB)).spec.id, "only-market");
    });
    it("lists a few market slugs for a multi-market event", async () => {
      const ms = ["a", "b", "c", "d", "e"].map((s) => ({ slug: s }));
      routes({ "/markets/slug/": { status: 404 }, "/events?slug=": ok([{ markets: ms }]) });
      await assert.rejects(lookup(P, KB), /That's an event with 5 markets\. Choose Multiple choice to forecast the whole event, or use one market's slug, e\.g\. a, b, c, d$/);
    });
    it("shows ? for event markets without a slug", async () => {
      routes({ "/markets/slug/": { status: 404 }, "/events?slug=": ok([{ markets: [{ slug: "a" }, {}] }]) });
      await assert.rejects(lookup(P, KB), /e\.g\. a, \?$/);
    });
    it("keeps the requested slug if the event's only market has none", async () => {
      routes({ "/markets/slug/": { status: 404 }, "/events?slug=": ok([{ markets: [gamma({ slug: undefined })] }]), midpoint: ok({ mid: "0.4" }) });
      assert.equal((await lookup(P, KB)).spec.id, "test-market");
    });
    it("says not found when neither exists", async () => {
      routes({ "/markets/slug/": { status: 404 }, "/events?slug=": ok([]) });
      await assert.rejects(lookup(P, KB), /Polymarket market "test-market" not found/);
    });
    it("treats a market response without a slug as not found", async () => {
      routes({ "/markets/slug/": ok({}), "/events?slug=": ok(null) });
      await assert.rejects(lookup(P, KB), /not found/);
    });
    it("passes server errors through instead of trying the event", async () => {
      routes({ "/markets/slug/": { status: 503 } });
      await assert.rejects(lookup(P, KB), /HTTP 503/);
      assert.equal(__requests.length, 1);
    });
  });
});

describe("checkResolution", () => {
  for (const [result, want] of [["yes", { result: "yes" }], ["no", { result: "no" }], ["YES", { result: "yes" }], ["void", { result: "void" }], ["voided", { result: "void" }], ["", null], [undefined, null], ["scalar", null]] as const) {
    it(`Kalshi result ${JSON.stringify(result)} → ${JSON.stringify(want)}`, async () => {
      routes({ "/markets/": kalshiMarket({ result }) });
      assert.deepEqual(await checkResolution(K, KB), want);
    });
  }

  const settled = (prices: string, extra: Record<string, unknown> = {}) => ok([gamma({ closed: true, outcomePrices: prices, ...extra })]);
  it("Polymarket: the tracked outcome won", async () => {
    routes({ "closed=true": settled('["1","0"]') });
    assert.deepEqual(await checkResolution(P, KB), { result: "yes" });
  });
  it("Polymarket: the tracked outcome lost", async () => {
    routes({ "closed=true": settled('["1","0"]') });
    assert.deepEqual(await checkResolution({ ...P, outcome: "No" }, KB), { result: "no" });
    routes({ "closed=true": settled('["0","1"]') });
    assert.deepEqual(await checkResolution(P, KB), { result: "no" });
  });
  it("Polymarket: closed but not settled yet stays open", async () => {
    routes({ "closed=true": settled('["0.99","0.01"]') });
    assert.equal(await checkResolution(P, KB), null);
    routes({ "closed=true": settled("[]") });
    assert.equal(await checkResolution(P, KB), null);
    routes({ "closed=true": settled('["0.5","0.49"]') });
    assert.equal(await checkResolution(P, KB), null);
  });
  it("Polymarket: a market settled 50-50 is void, whichever outcome you track", async () => {
    for (const prices of ['["0.5","0.5"]', '["0.5", "0.5"]', '[".5","0.50"]', '["0.5","0.5","0.5"]']) {
      routes({ "closed=true": settled(prices) });
      assert.deepEqual(await checkResolution(P, KB), { result: "void" }, prices);
      assert.deepEqual(await checkResolution({ ...P, outcome: "No" }, KB), { result: "void" }, prices);
    }
  });
  it("Polymarket: 50-50 prices on a market that's still open mean nothing", async () => {
    routes({ "closed=true": ok([]), "/markets/slug/": ok(gamma({ outcomePrices: '["0.5","0.5"]' })) });
    assert.equal(await checkResolution(P, KB), null);
  });
  it("Polymarket: half-settled prices aren't 50-50", async () => {
    for (const prices of ['["0.5","0"]', '["1","0.5"]', '["0.5","1"]']) {
      routes({ "closed=true": settled(prices) });
      assert.equal(await checkResolution(P, KB), null, prices);
    }
  });
  it("Polymarket: falls back to the market path when the closed query misses", async () => {
    routes({ "closed=true": ok([]), "/markets/slug/": ok(gamma({ closed: true, outcomePrices: '["0","1"]' })) });
    assert.deepEqual(await checkResolution(P, KB), { result: "no" });
  });
  it("Polymarket: an open market is unresolved", async () => {
    routes({ "closed=true": ok([]), "/markets/slug/": ok(gamma()) });
    assert.equal(await checkResolution(P, KB), null);
  });
  it("Polymarket: a tracked outcome that vanished is an error, not a silent result", async () => {
    routes({ "closed=true": settled('["1","0"]') });
    await assert.rejects(checkResolution({ ...P, outcome: "Maybe" }, KB), /Outcome "Maybe"/);
  });
  it("Polymarket: queries closed markets uncached by slug", async () => {
    routes({ "closed=true": settled('["1","0"]') });
    await checkResolution({ ...P, id: "a b" }, KB);
    assert.equal(__requests[0], "https://gamma-api.polymarket.com/markets?slug=a%20b&closed=true");
  });
});

describe("checkMarket", () => {
  it("Kalshi: returns the result when settled", async () => {
    routes({ "/markets/": kalshiMarket({ result: "no", yes_bid_dollars: 0.01, yes_ask_dollars: 0.02 }) });
    assert.deepEqual(await checkMarket(K, KB), { resolution: { result: "no" } });
    routes({ "/markets/": kalshiMarket({ result: "void" }) });
    assert.deepEqual(await checkMarket(K, KB), { resolution: { result: "void" } });
  });
  it("Kalshi: returns the current price while open, in one request", async () => {
    routes({ "/markets/": kalshiMarket({ result: "", yes_bid_dollars: 0.3, yes_ask_dollars: 0.34 }) });
    const r = await checkMarket(K, KB);
    assert.equal(r.resolution, null);
    assert.ok(Math.abs(r.p! - 0.32) < 1e-9);
    assert.equal(__requests.length, 1);
  });
  it("Polymarket: returns the result when settled", async () => {
    routes({ "closed=true": ok([gamma({ closed: true, outcomePrices: '["1","0"]' })]) });
    assert.deepEqual(await checkMarket(P, KB), { resolution: { result: "yes" } });
  });
  it("Polymarket: a 50-50 settlement is void, not a price", async () => {
    routes({ "closed=true": ok([gamma({ closed: true, outcomePrices: '["0.5","0.5"]' })]) });
    assert.deepEqual(await checkMarket(P, KB), { resolution: { result: "void" } });
  });
  it("Polymarket: returns the current price while open", async () => {
    routes({ "closed=true": ok([]), "/markets/slug/": ok(gamma()), midpoint: ok({ mid: "0.47" }) });
    assert.deepEqual(await checkMarket(P, KB), { resolution: null, p: 0.47 });
  });
});

describe("blind mode messages", () => {
  const info = { spec: { provider: "polymarket" as const, id: "slug", outcome: "No" }, title: "Will X?", p: 0.4106, endDate: "2027-01-01" };

  it("shows the price after a lookup normally", () => {
    assert.equal(describeMarket(info), "Polymarket: Will X? (No) · market now 41.1% · ends 2027-01-01");
    assert.equal(describeMarket({ spec: { provider: "kalshi", id: "KXA" }, title: "A" }), "Kalshi: A · no price yet");
  });
  it("leaves the price out in blind mode, and says so", () => {
    const text = describeMarket(info, true);
    assert.equal(text, "Polymarket: Will X? (No) · price hidden until you save (blind mode) · ends 2027-01-01");
    assert.doesNotMatch(text, /41/);
    assert.doesNotMatch(describeMarket({ ...info, title: "Will X?", p: 0.07 }, true), /7%/);
  });
  it("reveals where the market was once you've saved", () => {
    assert.equal(savedMessage(0.35, 0.52, true), "Forecast saved: 35%. The market was at 52%: you're 17 points below it.");
    assert.equal(savedMessage(0.6, 0.59, true), "Forecast saved: 60%. The market was at 59%: you're 1 point above it.");
    assert.equal(savedMessage(0.5, 0.501, true), "Forecast saved: 50%. The market was at 50%, exactly where you are.");
  });
  it("is the usual message otherwise, or without a market", () => {
    assert.equal(savedMessage(0.35, 0.52), "Forecast saved: 35% (market 52%)");
    assert.equal(savedMessage(0.35, undefined), "Forecast saved: 35%");
    assert.equal(savedMessage(0.35, undefined, true), "Forecast saved: 35%");
  });
});

describe("Manifold", () => {
  const M = { provider: "manifold" as const, id: "will-it-happen" };

  it("lookup reads the question, probability, close date and link", async () => {
    routes({ "/v0/slug/": ok(manifold()) });
    assert.deepEqual(await lookup(M, KB), {
      spec: M, title: "Will it happen?", p: 0.37, endDate: "2027-06-30", url: "https://manifold.markets/someone/will-it-happen",
    });
    assert.deepEqual(__requests, ["https://api.manifold.markets/v0/slug/will-it-happen"]);
  });

  it("lookup encodes the slug and keeps Manifold's own slug", async () => {
    routes({ "/v0/slug/": ok(manifold({ slug: "canonical" })) });
    const info = await lookup({ ...M, id: "a b" }, KB);
    assert.equal(__requests[0], "https://api.manifold.markets/v0/slug/a%20b");
    assert.equal(info.spec.id, "canonical");
  });

  it("lookup copes with missing fields", async () => {
    routes({ "/v0/slug/": ok({ slug: "s", outcomeType: "BINARY" }) });
    assert.deepEqual(await lookup(M, KB), { spec: { provider: "manifold", id: "s" }, title: "will-it-happen", p: undefined, endDate: undefined, url: undefined });
  });

  for (const p of [-0.1, 1.5, "0.4", null, NaN]) {
    it(`lookup drops an unusable probability (${String(p)})`, async () => {
      routes({ "/v0/slug/": ok(manifold({ probability: p })) });
      const got = (await lookup(M, KB)).p;
      assert.equal(got, p === "0.4" ? 0.4 : undefined);
    });
  }
  it("lookup keeps 0 and 1 as prices", async () => {
    for (const p of [0, 1]) {
      routes({ "/v0/slug/": ok(manifold({ probability: p })) });
      assert.equal((await lookup(M, KB)).p, p);
    }
  });

  for (const [type, words] of [["PSEUDO_NUMERIC", "pseudo numeric"], [undefined, "non-binary"]] as const) {
    it(`refuses a ${String(type)} question`, async () => {
      routes({ "/v0/slug/": ok(manifold({ outcomeType: type })) });
      await assert.rejects(lookup(M, KB), new RegExp(`That's a ${words} question; only yes/no and multiple choice Manifold questions can be linked`));
      await assert.rejects(checkResolution(M, KB), /only yes\/no and multiple choice/);
      await assert.rejects(checkMarket(M, KB), /only yes\/no and multiple choice/);
    });
  }
  it("points a multiple choice question at the multiple-choice kind, for a yes/no forecast", async () => {
    routes({ "/v0/slug/": ok(manifold({ outcomeType: "MULTIPLE_CHOICE" })) });
    await assert.rejects(lookup(M, KB), /That's a multiple choice question; set Kind to Multiple choice/);
    await assert.rejects(checkResolution(M, KB), /set Kind to Multiple choice/);
  });

  it("says which question wasn't found", async () => {
    routes({});
    await assert.rejects(lookup(M, KB), /Manifold question "will-it-happen" not found/);
  });
  it("passes other HTTP errors through", async () => {
    routes({ "/v0/slug/": { status: 429 } });
    await assert.rejects(lookup(M, KB), /Rate limited/);
    routes({ "/v0/slug/": { status: 500 } });
    await assert.rejects(lookup(M, KB), /HTTP 500/);
  });
  for (const body of [null, {}, { question: "no slug" }]) {
    it(`rejects an unexpected body ${JSON.stringify(body)}`, async () => {
      routes({ "/v0/slug/": ok(body) });
      await assert.rejects(lookup(M, KB), /Unexpected Manifold response/);
    });
  }

  const resolutions: [boolean, string | null, unknown][] = [
    [true, "YES", { result: "yes" }], [true, "NO", { result: "no" }], [true, "yes", { result: "yes" }],
    [true, "CANCEL", { result: "void" }], [true, "MKT", { result: "void" }],
    [true, null, null], [true, "WEIRD", null], [false, "YES", null], [false, null, null],
  ];
  for (const [isResolved, resolution, want] of resolutions) {
    it(`checkResolution: isResolved ${isResolved}, ${String(resolution)} → ${JSON.stringify(want)}`, async () => {
      routes({ "/v0/slug/": ok(manifold({ isResolved, resolution })) });
      assert.deepEqual(await checkResolution(M, KB), want);
    });
  }

  it("checkResolution stays open when isResolved is missing, whatever resolution says", async () => {
    routes({ "/v0/slug/": ok(manifold({ isResolved: undefined, resolution: "YES" })) });
    assert.equal(await checkResolution(M, KB), null);
  });

  it("checkMarket returns the result once resolved", async () => {
    routes({ "/v0/slug/": ok(manifold({ isResolved: true, resolution: "NO" })) });
    assert.deepEqual(await checkMarket(M, KB), { resolution: { result: "no" } });
  });
  it("checkMarket returns the price while open, in one request", async () => {
    routes({ "/v0/slug/": ok(manifold()) });
    assert.deepEqual(await checkMarket(M, KB), { resolution: null, p: 0.37 });
    assert.equal(__requests.length, 1);
  });

  it("describeMarket names Manifold", () => {
    assert.equal(describeMarket({ spec: M, title: "Will it happen?", p: 0.37, endDate: "2027-06-30" }), "Manifold: Will it happen? · market now 37.0% · ends 2027-06-30");
    assert.equal(describeMarket({ spec: M, title: "Will it happen?", p: 0.37 }, true), "Manifold: Will it happen? · price hidden until you save (blind mode)");
  });
});
