import { FakeApp, KB, at, forecast, gamma, kalshiMarket, manifold, ok, routes } from "../helpers";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Notice, __setRequestHandler } from "obsidian";
import {
  GAP_WARNING, eventLinkProblem, isCatchAll, linkProblem, mappingChoices, mappingProblem, mappingWarnings, marketProblem,
  marketWarnings, normName, renamedOptions, sameQuestionLabel, suggestMapping,
} from "../../src/journal/link";
import { MarketInfo, lookup } from "../../src/journal/markets";
import { EventAnswer, MarketEvent } from "../../src/journal/events";
import { horizonParts, isLinkPoint, linkedLate, marketStart, ownPoints, scoreOne, summarize, timeWeighted } from "../../src/journal/scoring";
import { createForecast, forecastForFile, linkForecast, resolveForecast, resolveMulti, updateForecast } from "../../src/journal/store";
import { parseHistory, stamp } from "../../src/journal/history";
import { FORECAST_COLUMNS, forecastTable } from "../../src/journal/export";
import { needsAttention } from "../../src/journal/attention";
import { buildChartModel } from "../../src/journal/chart-model";

afterEach(() => { __setRequestHandler(null); Notice.log.length = 0; });

const DAY = 86_400_000;
const near = (a: number | undefined, b: number, eps = 1e-9) => assert.ok(a !== undefined && Math.abs(a - b) < eps, `${a} ≈ ${b}`);

const info = (i: Partial<MarketInfo> = {}): MarketInfo => ({ spec: { provider: "kalshi", id: "KXA" }, title: "Will A?", p: 0.5, ...i });
const ans = (id: string, name: string, p?: number, state: EventAnswer["state"] = "open"): EventAnswer => ({ id, name, p, state });
const event = (answers: EventAnswer[], e: Partial<MarketEvent> = {}): MarketEvent => ({
  spec: { provider: "kalshi", id: "KXEV" }, title: "Who wins?", exclusive: true, answers, ...e,
});
const multi = (fm: Record<string, unknown> = {}) => forecast({
  options: ["Alice", "Bob", "Carol"], forecast: [0.5, 0.3, 0.2], created: "2026-12-01", history: ["2026-12-01 10:00 · me 50% / 30% / 20%"], ...fm,
});

// ---------- Checks ----------

describe("linkProblem", () => {
  const open = (fm: Record<string, unknown> = {}) => forecast({ forecast: 0.3, created: "2026-12-01", ...fm });

  it("lets an open forecast without a market be linked, yes/no or multiple choice", () => {
    assert.equal(linkProblem(open(), {}), undefined);
    assert.equal(linkProblem(open(), { market: "", outcome: "No" }), undefined); // an empty field is no market
    assert.equal(linkProblem(open(), { market: null }), undefined);
    assert.equal(linkProblem(multi(), { option_markets: [] }), "This note has an option_markets field without a market it fits. Fix it or remove it first.");
    assert.equal(linkProblem(multi(), { option_markets: "  " }), undefined);
    assert.equal(linkProblem(multi(), {}), undefined);
  });

  it("refuses resolved, void and already linked forecasts", () => {
    assert.match(linkProblem(open({ result: "yes" }), {})!, /this one is resolved/);
    assert.match(linkProblem(open({ status: "void" }), {})!, /this one is void/);
    assert.match(linkProblem(multi({ result: "Bob" }), {})!, /this one is resolved/);
    assert.equal(linkProblem(open({ market: "kalshi:KXA" }), { market: "kalshi:KXA" }), "This forecast is already linked to a market.");
    const linked = multi({ market: "kalshi:KXEV", option_markets: ["A", "B", ""] });
    assert.equal(linkProblem(linked, {}), "This forecast is already linked to a market.");
  });

  it("refuses a market field it can't read rather than replace it", () => {
    assert.match(linkProblem(open(), { market: "nonsense" })!, /market field that can't be read \("nonsense"\)/);
    // A multiple-choice forecast whose option_markets don't fit isn't linked, but its market field is still there.
    assert.match(linkProblem(multi({ market: "kalshi:KXEV", option_markets: ["A"] }), { market: "kalshi:KXEV" })!, /can't be read/);
    assert.match(linkProblem(multi({ market: "manifold:x" }), { market: "manifold:x" })!, /can't be read/);
  });

  it("refuses a forecast with no dates, since when you made it is unknown", () => {
    assert.match(linkProblem(forecast({ forecast: 0.3 }), {})!, /no dates/);
    assert.match(linkProblem(forecast({ options: ["A", "B"], forecast: [0.5, 0.5] }), {})!, /no dates/);
    assert.equal(linkProblem(forecast({ forecast: 0.3, updated: "2026-12-01 10:00" }), {}), undefined);
  });
});

describe("marketProblem", () => {
  it("refuses settled and closed markets, and ones without a price", () => {
    assert.equal(marketProblem(info({ closed: "settled" })), "This market has already settled.");
    assert.match(marketProblem(info({ closed: "closed" }))!, /closed/);
    assert.match(marketProblem(info({ p: undefined }))!, /no price/);
    assert.equal(marketProblem(info()), undefined);
    assert.equal(marketProblem(info({ p: 0 })), undefined);
  });
});

describe("marketWarnings", () => {
  const now = at("2026-12-10 12:00");
  const f = (fm: Record<string, unknown> = {}) => forecast({ forecast: 0.3, created: "2026-12-01", ...fm });

  it("warns when you and the market are far apart, which may mean the opposite question", () => {
    assert.match(marketWarnings(f(), info({ p: 0.75 }), 0, now)[0], /You're at 30% and the market at 75%\. .*opposite/);
    assert.deepEqual(marketWarnings(f(), info({ p: 0.3 + GAP_WARNING }), 0, now), []); // exactly at the limit
    assert.deepEqual(marketWarnings(f(), info({ p: undefined }), 0, now), []);
    assert.equal(marketWarnings(f({ forecast: 0.9 }), info({ p: 0.4 }), 0, now).length, 1);
  });

  it("warns about a late link: within the late window of the resolve date", () => {
    assert.match(marketWarnings(f({ resolves: "2026-12-13" }), info(), 7, now)[0], /resolves in 2 days, so the link is late/);
    assert.match(marketWarnings(f({ resolves: "2026-12-12" }), info(), 7, now)[0], /resolves in 1 day,/);
    assert.match(marketWarnings(f({ resolves: "2026-12-01" }), info(), 7, now)[0], /resolves about now/);
    assert.match(marketWarnings(f({ resolves: "2026-12-10" }), info(), 7, now)[0], /resolves about now/);
    assert.deepEqual(marketWarnings(f({ resolves: "2026-12-20" }), info(), 7, now), []);
    assert.deepEqual(marketWarnings(f({ resolves: "2026-12-13" }), info(), 0, now), []); // turned off
    assert.deepEqual(marketWarnings(f(), info(), 7, now), []); // no resolve date
    assert.equal(marketWarnings(f({ resolves: "2026-12-11" }), info({ p: 0.9 }), 7, now).length, 2);
  });

  it("uses the time now by default", () => {
    assert.deepEqual(marketWarnings(f({ resolves: "2999-01-01" }), info(), 7), []);
  });
});

describe("sameQuestionLabel", () => {
  it("names the side your probability is for, and says only YES can be linked off Polymarket", () => {
    assert.equal(sameQuestionLabel(info({ spec: { provider: "polymarket", id: "s", outcome: "No" } })), `My probability is for this market's "No".`);
    assert.equal(sameQuestionLabel(info({ spec: { provider: "polymarket", id: "s" } })), "My probability is for this market's YES.");
    assert.match(sameQuestionLabel(info()), /YES \(on Kalshi only YES can be linked/);
    assert.match(sameQuestionLabel(info({ spec: { provider: "manifold", id: "m" } })), /on Manifold only YES/);
  });
});

// ---------- Multiple choice ----------

describe("normName and isCatchAll", () => {
  it("ignores case, accents, punctuation and spacing", () => {
    assert.equal(normName("  José  Ramos-Horta! "), "jose ramos horta");
    assert.equal(normName("Ætna"), "ætna");
    assert.equal(normName("???"), "");
  });
  it("knows the names of a catch-all option", () => {
    for (const n of ["Other", "other", "Any other", "OTHERS", "Anything else", "Someone else", "None of the above", "other."]) assert.ok(isCatchAll(n), n);
    for (const n of ["Otherwise", "Mother", "Alice", ""]) assert.ok(!isCatchAll(n), n);
  });
});

describe("suggestMapping", () => {
  const e = event([ans("A", "Alice Smith", 0.5), ans("B", "Bob", 0.2), ans("C", "Carol", 0.1), ans("D", "Bobby", 0.05)]);

  it("matches by name ignoring case and accents, and Other to the catch-all", () => {
    assert.deepEqual(suggestMapping(["alice smith", "BOB", "Other"], e), ["A", "B", ""]);
    const ev = event([ans("J", "José", 0.4), ans("K", "Kim", 0.4)]);
    assert.deepEqual(suggestMapping(["Jose", "Kim"], ev), ["J", "K"]);
  });

  it("matches an option inside an answer's longer name, by whole words only", () => {
    assert.deepEqual(suggestMapping(["Alice", "Carol"], e), ["A", "C"]);
    const q = event([ans("A", "Will Alice win?", 0.5), ans("B", "Will Bobby win?", 0.3)]);
    assert.deepEqual(suggestMapping(["Alice", "Bob"], q), ["A", null]); // "Bob" isn't "Bobby"
    // An exact match wins over one inside a longer name.
    assert.deepEqual(suggestMapping(["Bob"], e), ["B"]);
  });

  it("leaves ambiguous options for you to pick", () => {
    const twins = event([ans("A1", "Alex", 0.3), ans("A2", "alex", 0.3), ans("B", "Will Sam or Pat win?", 0.1)]);
    assert.deepEqual(suggestMapping(["Alex"], twins), [null]); // two answers with the same name
    const two = event([ans("A", "Will Sam or Pat win?", 0.3), ans("B", "Kim", 0.1)]);
    assert.deepEqual(suggestMapping(["Sam", "Pat", "Kim"], two), [null, null, "B"]); // two options, one answer
    const within = event([ans("A", "Alex Jones", 0.3), ans("B", "Alex Smith", 0.3)]);
    assert.deepEqual(suggestMapping(["Alex"], within), [null]);
    assert.deepEqual(suggestMapping(["Other", "Any other", "Kim"], two), [null, null, "B"]); // two catch-alls
    assert.deepEqual(suggestMapping(["Nobody", "???"], e), [null, null]);
  });

  it("takes an option named Other as the catch-all, even when the event has a market called Other", () => {
    const poly = event([ans("x", "Xi", 0.6), ans("o", "Other", 0.2)]);
    assert.deepEqual(suggestMapping(["Xi", "Other"], poly), ["x", ""]);
  });

  it("never suggests a voided answer, but does one settled NO", () => {
    const v = event([ans("A", "Alice", undefined, "void"), ans("B", "Bob", 0, "no"), ans("C", "Carol", 0.9)]);
    assert.deepEqual(suggestMapping(["Alice", "Bob", "Carol"], v), [null, "B", "C"]);
  });
});

describe("mappingProblem", () => {
  const e = event([ans("A", "Alice", 0.5), ans("B", "Bob", 0.3), ans("V", "Vic", undefined, "void")]);
  const opts = ["Alice", "Bob", "Carol"];

  it("accepts every option matched, with at most one Other", () => {
    assert.equal(mappingProblem(opts, ["A", "B", ""], e), undefined);
    assert.equal(mappingProblem(["Alice", "Bob"], ["A", "B"], e), undefined);
    assert.equal(mappingProblem(["Alice", "Rest"], ["A", ""], e), undefined);
  });

  it("says what to fix", () => {
    assert.equal(mappingProblem(opts, ["A", "B"], e), "Every option needs an answer.");
    assert.equal(mappingProblem(opts, ["A", null, ""], e), `Pick an answer for "Bob", or make it Other.`);
    assert.equal(mappingProblem(opts, ["A", "", ""], e), "Only one option can be Other.");
    assert.equal(mappingProblem(["X"], [""], e), "Match at least one option to an answer.");
    assert.equal(mappingProblem(opts, ["A", "Z", ""], e), `"Bob" is matched to an answer that isn't in this event.`);
    assert.equal(mappingProblem(opts, ["A", "A", ""], e), `"Alice" and "Bob" are matched to the same answer.`);
    assert.equal(mappingProblem(opts, ["A", "V", ""], e), `"Vic" was voided; match "Bob" to another answer, or make it Other.`);
  });
});

describe("eventLinkProblem", () => {
  const ids = ["A", "B", ""];
  it("refuses events where several answers can win, or too few are trading", () => {
    assert.match(eventLinkProblem(event([ans("A", "A", 0.5), ans("B", "B", 0.3)], { exclusive: false }), ids)!, /More than one answer/);
    assert.match(eventLinkProblem(event([ans("A", "A", 0.5), ans("B", "B", 0, "no")]), ids)!, /fewer than two answers/);
  });
  it("refuses an event that has settled", () => {
    // Every answer but one settled; an answer you matched won.
    const e = event([ans("A", "A", 1, "yes"), ans("B", "B", 0.3), ans("C", "C", 0.2)]);
    assert.equal(eventLinkProblem(e, ids), "This event has already settled.");
  });
  it("refuses a matched answer without a price", () => {
    assert.match(eventLinkProblem(event([ans("A", "A"), ans("B", "B", 0.3), ans("C", "C", 0.1)]), ids)!, /no price yet/);
  });
  it("accepts an open event with prices", () => {
    assert.equal(eventLinkProblem(event([ans("A", "A", 0.5), ans("B", "B", 0.3), ans("C", "C", 0.1)]), ids), undefined);
  });
});

describe("mappingWarnings", () => {
  const now = at("2026-12-10 12:00");
  const f = multi();
  const opts = f.options!;

  it("warns that with no Other option, a win by any other answer voids the forecast", () => {
    const e = event([ans("A", "Alice", 0.4), ans("B", "Bob", 0.3), ans("C", "Carol", 0.2), ans("D", "Dan", 0.05), ans("E", "Eve", 0, "no")]);
    const [w] = mappingWarnings(f, opts, ["A", "B", "C"], e, 0, now);
    assert.equal(w, "No option is Other, so the forecast will be voided if an answer without an option wins (Dan), an answer added to the event later wins, or none of them does.");
    const all = event([ans("A", "Alice", 0.5), ans("B", "Bob", 0.3), ans("C", "Carol", 0.2)]);
    assert.equal(mappingWarnings(f, opts, ["A", "B", "C"], all, 0, now)[0], "No option is Other, so the forecast will be voided if an answer added to the event later wins, or none of them does.");
    const many = event([ans("A", "Alice", 0.4), ...["P", "Q", "R", "S", "T", "U"].map((x) => ans(x, x, 0.01))]);
    assert.match(mappingWarnings(f, ["Alice", "Bob"], ["A", null], many, 0, now)[0], /\(P, Q, R, S and 2 more\)/);
  });

  it("warns when an option not named like a catch-all becomes Other", () => {
    const e = event([ans("A", "Alice", 0.5), ans("B", "Bob", 0.3), ans("D", "Dan", 0.1)]);
    assert.equal(mappingWarnings(f, opts, ["A", "B", ""], e, 0, now)[0],
      `"Carol" will stand for every answer not matched to an option (and for none of them winning), so your 20% for it becomes your probability of all of those.`);
    assert.deepEqual(mappingWarnings(f, ["Alice", "Bob", "Other"], ["A", "B", ""], e, 0, now), []);
  });

  it("warns about a late link", () => {
    const e = event([ans("A", "Alice", 0.5), ans("B", "Bob", 0.3)]);
    const soon = multi({ resolves: "2026-12-12" });
    assert.deepEqual(mappingWarnings(soon, ["Alice", "Bob", "Other"], ["A", "B", ""], e, 7, now).length, 1);
    assert.deepEqual(mappingWarnings(soon, ["Alice", "Bob", "Other"], ["A", "B", ""], e, 7).length, 1); // now by default
  });
});

describe("renamedOptions", () => {
  it("renames the Other option to Other when asked, unless it's already a catch-all", () => {
    assert.deepEqual(renamedOptions(["Alice", "Bob", "Carol"], ["A", "B", ""], true), ["Alice", "Bob", "Other"]);
    assert.deepEqual(renamedOptions(["Alice", "Bob", "Carol"], ["A", "B", ""], false), ["Alice", "Bob", "Carol"]);
    assert.deepEqual(renamedOptions(["Alice", "Rest", "Anything else"], ["A", "B", ""], true), ["Alice", "Rest", "Anything else"]);
    assert.deepEqual(renamedOptions(["Alice", "Bob"], ["A", "B"], true), ["Alice", "Bob"]);
  });
  it("uses Any other when an answer's option is already called Other", () => {
    assert.deepEqual(renamedOptions(["Other", "Bob", "Carol"], ["O", "B", ""], true), ["Other", "Bob", "Any other"]);
  });
});

describe("mappingChoices", () => {
  it("lists answers still trading or settled NO, most likely first, then by name", () => {
    const e = event([ans("C", "Carol", 0.1), ans("V", "Vic", undefined, "void"), ans("Y", "Yan", 1, "yes"), ans("N", "Ned", 0, "no"),
      ans("A", "Alice", 0.5), ans("U", "Uma"), ans("B", "Bea", 0.1), ans("T", "Tom")]);
    assert.deepEqual(mappingChoices(e).map((a) => a.id), ["A", "B", "C", "N", "T", "U"]);
  });
});

// ---------- Market state on lookup ----------

describe("lookup: whether the market still trades", () => {
  const K = { provider: "kalshi" as const, id: "KXTEST" };
  const kalshi = async (m: Record<string, unknown>) => { routes({ "/markets/": kalshiMarket({ yes_bid_dollars: 0.4, yes_ask_dollars: 0.44, ...m }) }); return (await lookup(K, KB)).closed; };

  it("reads Kalshi's result and status", async () => {
    assert.equal(await kalshi({}), undefined);
    assert.equal(await kalshi({ status: "active" }), undefined);
    assert.equal(await kalshi({ status: "initialized" }), undefined);
    assert.equal(await kalshi({ status: "closed" }), "closed");
    assert.equal(await kalshi({ status: "inactive" }), "closed");
    assert.equal(await kalshi({ status: "determined" }), "settled");
    assert.equal(await kalshi({ status: "finalized" }), "settled");
    assert.equal(await kalshi({ status: "settled" }), "settled");
    assert.equal(await kalshi({ status: "Active", result: "YES" }), "settled");
    assert.equal(await kalshi({ result: "voided" }), "settled");
    assert.equal(await kalshi({ result: "" }), undefined);
  });

  it("reads Polymarket's closed flag and settlement", async () => {
    const poly = async (m: Record<string, unknown>) => {
      routes({ "/markets/slug/": ok(gamma(m)), "/midpoint": ok({ mid: "0.41" }) });
      return (await lookup({ provider: "polymarket", id: "test-market" }, KB)).closed;
    };
    assert.equal(await poly({}), undefined);
    assert.equal(await poly({ closed: true, outcomePrices: '["1","0"]' }), "settled");
    assert.equal(await poly({ closed: true, outcomePrices: '["0.5","0.5"]' }), "settled");
    assert.equal(await poly({ closed: true, outcomePrices: '["0.97","0.03"]' }), "closed");
  });

  it("reads Manifold's resolution and close time", async () => {
    const mani = async (m: Record<string, unknown>) => {
      routes({ "/slug/": ok(manifold(m)) });
      return (await lookup({ provider: "manifold", id: "will-it-happen" }, KB)).closed;
    };
    assert.equal(await mani({ closeTime: Date.now() + DAY }), undefined);
    assert.equal(await mani({ closeTime: undefined }), undefined);
    assert.equal(await mani({ closeTime: Date.now() - DAY }), "closed");
    assert.equal(await mani({ isResolved: true, resolution: "YES" }), "settled");
  });
});

// ---------- Reading linked_at ----------

describe("linked_at", () => {
  it("is read when the note has a market", () => {
    assert.equal(forecast({ forecast: 0.3, market: "kalshi:KXA", linked_at: "2026-12-03 09:30" }).linkedAt, at("2026-12-03 09:30"));
    assert.equal(multi({ market: "kalshi:KXEV", option_markets: ["A", "B", ""], linked_at: "2026-12-03 09:30" }).linkedAt, at("2026-12-03 09:30"));
  });
  it("is ignored without a market, or when it isn't a date", () => {
    assert.ok(!("linkedAt" in forecast({ forecast: 0.3, linked_at: "2026-12-03 09:30" })));
    assert.ok(!("linkedAt" in multi({ linked_at: "2026-12-03 09:30" })));
    assert.ok(!("linkedAt" in multi({ market: "kalshi:KXEV", option_markets: ["A"], linked_at: "2026-12-03 09:30" })));
    assert.ok(!("linkedAt" in forecast({ forecast: 0.3, market: "kalshi:KXA", linked_at: "soon" })));
    assert.ok(!("linkedAt" in forecast({ forecast: 0.3, market: "kalshi:KXA", linked_at: ["2026-12-03"] })));
    assert.equal(forecast({ forecast: 0.3, market: "kalshi:KXA", linked_at: "2026-12-03" }).linkedAt, at("2026-12-03 00:00"));
  });
});

// ---------- Scoring ----------

/** Made 2 Dec at 5%, linked 4 Dec (market 20%), updated 5 Dec to 99% (market 30%), resolved YES 6 Dec. */
const linkedLater = (fm: Record<string, unknown> = {}) => forecast({
  forecast: 0.99, market: "kalshi:KXA", market_p: 0.3, created: "2026-12-02", linked_at: "2026-12-04 00:00",
  history: ["2026-12-02 00:00 · me 5%", "2026-12-04 00:00 · me 5% · mkt 20%", "2026-12-05 00:00 · me 99% · mkt 30%"],
  result: "yes", resolved_at: "2026-12-06 00:00", ...fm,
});

describe("scoring a forecast linked later", () => {
  it("scores you over the whole life, and the market (and you against it) only from the link", () => {
    const tw = timeWeighted(linkedLater(), true);
    near(tw.you, (2 * 0.9025 + 0.9025 + 0.0001) / 4);
    near(tw.market, (0.64 + 0.49) / 2);
    near(tw.youVsMarket, (0.9025 + 0.0001) / 2);
    near(tw.logYouVsMarket, (-Math.log(0.05) - Math.log(0.99)) / 2);
    near(tw.logMarket, (-Math.log(0.2) - Math.log(0.3)) / 2);
    near(tw.meanPVsMarket, (0.05 + 0.99) / 2);
    near(tw.meanMarketP, 0.25);
    near(tw.meanP, (3 * 0.05 + 0.99) / 4);
    assert.equal(tw.marketFrom, at("2026-12-04 00:00"));
    assert.equal(tw.points, 2); // the link point isn't a forecast
  });

  it("leaves a forecast linked from the start exactly as before", () => {
    const f = forecast({ forecast: 0.9, market: "kalshi:KXA", market_p: 0.5, result: "yes", resolved_at: "2026-12-05 00:00",
      history: ["2026-12-01 00:00 · me 50% · mkt 40%", "2026-12-03 00:00 · me 90% · mkt 50%"] });
    const tw = timeWeighted(f, true);
    near(tw.you, (2 * 0.25 + 2 * 0.01) / 4);
    near(tw.market, (2 * 0.36 + 2 * 0.25) / 4);
    assert.equal(tw.youVsMarket, tw.you);
    assert.equal(tw.logYouVsMarket, tw.logYou);
    assert.ok(!("marketFrom" in tw));
    assert.equal(tw.points, 2);
    // A gap in the market's prices still means no market score.
    const gap = forecast({ forecast: 0.9, market: "kalshi:KXA", result: "yes", history: ["2026-12-01 00:00 · me 50%", "2026-12-03 00:00 · me 90% · mkt 50%"] });
    const g = timeWeighted(gap, true);
    assert.deepEqual([g.market, g.youVsMarket, g.meanMarketP], [undefined, undefined, undefined]);
  });

  it("gives no market score when a point after the link has no price", () => {
    const f = linkedLater({ history: ["2026-12-02 00:00 · me 5%", "2026-12-04 00:00 · me 5% · mkt 20%", "2026-12-05 00:00 · me 99%"] });
    assert.equal(timeWeighted(f, true).market, undefined);
  });

  it("gives no market score when linked_at is after the last point", () => {
    const f = linkedLater({ linked_at: "2026-12-05 12:00" });
    const tw = timeWeighted(f, true);
    assert.equal(tw.market, undefined);
    assert.equal(tw.points, 3);
    assert.equal(marketStart(f, f.history), 3);
  });

  it("scores as before when linked_at can't be read (here: no market for the first point)", () => {
    assert.equal(timeWeighted(linkedLater({ linked_at: "garbage" }), true).market, undefined);
  });

  it("skips an update made in the same minute just before the link", () => {
    const f = linkedLater({ history: ["2026-12-02 00:00 · me 5%", "2026-12-04 00:00 · me 5%", "2026-12-04 00:00 · me 5% · mkt 20%", "2026-12-05 00:00 · me 99% · mkt 30%"] });
    const tw = timeWeighted(f, true);
    near(tw.market, (0.64 + 0.49) / 2);
    assert.equal(marketStart(f, f.history), 2);
    assert.equal(tw.points, 3);
  });

  it("falls back to the last point when the market's time has no length", () => {
    const f = linkedLater({ resolved_at: "2026-12-04 00:00", history: ["2026-12-02 00:00 · me 5%", "2026-12-04 00:00 · me 5% · mkt 20%"] });
    const tw = timeWeighted(f, true);
    near(tw.market, 0.64);
    near(tw.youVsMarket, 0.9025);
    assert.equal(tw.points, 1);
  });

  it("picks out the link point", () => {
    const f = linkedLater();
    const h = f.history;
    assert.deepEqual(h.map((_, i) => isLinkPoint(f, h, i)), [false, true, false]);
    assert.deepEqual(ownPoints(f).map((x) => x.p), [0.05, 0.99]);
    const plain = forecast({ forecast: 0.3, history: ["2026-12-02 00:00 · me 5%", "2026-12-04 00:00 · me 30%"] });
    assert.equal(ownPoints(plain).length, 2);
    // The first point is never a link point, even if linked_at says so.
    const odd = linkedLater({ linked_at: "2026-12-02 00:00" });
    assert.deepEqual(odd.history.map((_, i) => isLinkPoint(odd, odd.history, i)), [false, false, false]);
  });

  it("scores multiple choice linked later the same way", () => {
    const f = forecast({
      options: ["A", "B"], forecast: [0.9, 0.1], market: "kalshi:KXEV", option_markets: ["KA", ""], market_p: [0.6, 0.4],
      linked_at: "2026-12-04 00:00", result: "A", resolved_at: "2026-12-06 00:00",
      history: ["2026-12-02 00:00 · me 50% / 50%", "2026-12-04 00:00 · me 50% / 50% · mkt 40% / 60%", "2026-12-05 00:00 · me 90% / 10% · mkt 60% / 40%"],
    });
    const tw = timeWeighted(f);
    near(tw.you, (3 * 0.25 + 0.01) / 4);
    near(tw.market, (0.36 + 0.16) / 2);
    near(tw.youVsMarket, (0.25 + 0.01) / 2);
    near(tw.meanMarketP, 0.5);
    assert.equal(tw.points, 2);
  });
});

describe("scoreOne and summarize with links", () => {
  it("compares you with the market over the same time: a win the whole-life score would hide", () => {
    const s = scoreOne(linkedLater(), "time")!;
    assert.ok(s.you > s.market!); // whole life, you were worse
    assert.ok(s.youVsMarket! < s.market!); // since the link, you were better
    const sum = summarize([linkedLater()], "time");
    assert.deepEqual([sum.h2hN, sum.wins, sum.losses], [1, 1, 0]);
    near(sum.youH2H, s.youVsMarket!);
    near(sum.logH2H, s.logYouVsMarket!);
    near(sum.youAll, s.you);
    near(sum.topics[0].youVsMarket, s.youVsMarket!);
    near(sum.topics[0].you, s.you);
  });

  it("uses your last forecast against the market's last price in latest mode", () => {
    const s = scoreOne(linkedLater(), "latest")!;
    near(s.youVsMarket, 0.0001);
    near(s.market, 0.49);
    assert.equal(s.logYouVsMarket, s.logYou);
    const none = scoreOne(forecast({ forecast: 0.3, result: "no" }), "latest")!;
    assert.ok(!("youVsMarket" in none));
    const noneTime = scoreOne(forecast({ forecast: 0.3, result: "no" }), "time")!;
    assert.ok(!("youVsMarket" in noneTime));
  });

  it("marks a link made within the late window as linked late", () => {
    const f = linkedLater();
    assert.equal(linkedLate(f, 7), true); // linked 2 days before resolving
    assert.equal(linkedLate(f, 1), false);
    assert.equal(linkedLate(f, 0), false);
    assert.equal(linkedLate(forecast({ forecast: 0.3, result: "yes", resolved_at: "2026-12-06 00:00" }), 7), false);
    assert.equal(linkedLate(linkedLater({ resolved_at: undefined, resolved: undefined }), 7), false);
    assert.deepEqual(summarize([f], "time", 10, 7).scored.map((s) => s.linkedLate), [true]);
    assert.deepEqual(summarize([f], "time", 10, 0).scored.map((s) => s.linkedLate), [false]);
  });
});

describe("horizonParts with a link", () => {
  it("has no market in buckets that reach back before the link", () => {
    // Made 60 days out, linked 10 days out, resolved: the 1–4 week bucket and under-a-week bucket have the market.
    const f = forecast({
      forecast: 0.8, market: "kalshi:KXA", market_p: 0.6, linked_at: "2027-01-22 00:00", result: "yes", resolved_at: "2027-02-01 00:00",
      history: ["2026-12-03 00:00 · me 70%", "2027-01-22 00:00 · me 70% · mkt 60%"],
    });
    const parts = horizonParts(f, true, "time");
    assert.deepEqual(parts.map((p) => [p.bucket, p.market !== undefined]), [[0, true], [1, false], [2, false]]);
  });

  it("puts the latest forecast in the bucket for when you made it, not when it was linked", () => {
    const f = forecast({
      forecast: 0.7, market: "kalshi:KXA", market_p: 0.6, linked_at: "2027-01-29 00:00", result: "yes", resolved_at: "2027-02-01 00:00",
      history: ["2026-12-20 00:00 · me 70%", "2027-01-29 00:00 · me 70% · mkt 60%"],
    });
    const [p] = horizonParts(f, true, "latest");
    assert.equal(p.bucket, 2); // made 43 days out
    near(p.market, 0.16);
    const late = forecast({ ...{ forecast: 0.7, market: "kalshi:KXA", market_p: 0.6, linked_at: "2027-01-30 00:00", result: "yes", resolved_at: "2027-02-01 00:00" },
      history: ["2026-12-20 00:00 · me 70%", "2027-01-29 00:00 · me 70% · mkt 60%"] });
    assert.ok(!("market" in horizonParts(late, true, "latest")[0])); // linked_at after the last point
  });
});

describe("other readers", () => {
  it("exports linked_at and your scores over the market's time", () => {
    const row = Object.fromEntries(FORECAST_COLUMNS.map((c, i) => [c, forecastTable([linkedLater()], "time")[1][i]]));
    assert.equal(row.linked_at, "2026-12-04 00:00");
    assert.equal(row.updates, 2);
    assert.equal(row.your_brier_vs_market, Math.round(((0.9025 + 0.0001) / 2) * 10000) / 10000);
    assert.equal(row.your_log_score_vs_market, Math.round(((-Math.log(0.05) - Math.log(0.99)) / 2) * 10000) / 10000);
  });

  it("doesn't count the link as an update for the not-updated reminder", () => {
    const f = forecast({ forecast: 0.3, market: "kalshi:KXA", market_p: 0.4, linked_at: "2026-12-20 00:00",
      history: ["2026-12-01 00:00 · me 30%", "2026-12-20 00:00 · me 30% · mkt 40%"] });
    const items = needsAttention([f], {}, {}, { dueSoonDays: 0, staleDays: 14, driftPoints: 10 }, new Date(at("2026-12-21 00:00")));
    assert.deepEqual(items[0].reasons.map((r) => r.text), ["Not updated in 20 days"]);
    // The market's move since the link still counts as drift.
    const moved = needsAttention([f], { [f.path]: { p: 0.6, at: at("2026-12-20 12:00") } }, {}, { dueSoonDays: 0, staleDays: 60, driftPoints: 10 }, new Date(at("2026-12-21 00:00")));
    assert.match(moved[0].reasons[0].text, /Market moved up 20 pts/);
  });

  it("labels the link point on the chart", () => {
    const m = buildChartModel(linkedLater(), at("2026-12-07 00:00"))!;
    assert.equal(m.linkPoint, 1);
    assert.equal(m.market[0].from, at("2026-12-04 00:00")); // the market line starts at the link
    assert.ok(!("linkPoint" in buildChartModel(forecast({ forecast: 0.3, history: ["2026-12-01 00:00 · me 30%"] }), at("2026-12-07 00:00"))!));
  });
});

// ---------- Writing the link ----------

const LINK_AT = at("2026-12-04 09:30");

describe("linkForecast (yes/no)", () => {
  const note = (app: FakeApp, fm: Record<string, unknown> = {}, body = "\n```forecast-chart\n```\n\n## Reasoning\n- \n\n## Log\n- 2026-12-01 10:00 · created · me 30.0%\n") =>
    app.add("F/q.md", { type: "forecast", question: "Will it?", forecast: 0.3, forecast_initial: 0.3, created: "2026-12-01", updated: "2026-12-01 10:00",
      status: "open", history: ["2026-12-01 10:00 · me 30%"], ...fm }, body);

  it("adds the market, a history point at the link and its time, a market block and a log line", async () => {
    const app = new FakeApp();
    const file = note(app, { market_p_initial: 0.9, blind: true, outcome: "stray" });
    await linkForecast(app as never, file, { market: { provider: "polymarket", id: "slug", outcome: "No" }, marketP: 0.41056 }, LINK_AT);
    const fm = app.fm(file.path);
    assert.deepEqual([fm.market, fm.outcome, fm.market_p, fm.linked_at, fm.forecast, fm.updated], ["polymarket:slug", "No", 0.4106, "2026-12-04 09:30", 0.3, "2026-12-01 10:00"]);
    assert.ok(!("market_p_initial" in fm) && !("blind" in fm));
    assert.deepEqual(parseHistory(fm.history).map((h) => [stamp(h.t), h.p, h.m]), [["2026-12-01 10:00", 0.3, undefined], ["2026-12-04 09:30", 0.3, 0.4106]]);
    const body = app.body(file.path);
    assert.match(body, /^\n```market\npolymarket:slug\noutcome: No\n```\n\n```forecast-chart\n```/);
    assert.match(body, /## Log\n- 2026-12-01 10:00 · created · me 30\.0%\n- .* · linked to polymarket:slug \(No\) · me 30\.0% · market 41\.1%\n$/);
    const f = forecastForFile(app as never, file)!;
    assert.equal(f.linkedAt, LINK_AT);
    assert.equal(timeWeighted(f).marketFrom, LINK_AT);
    assert.equal(linkProblem(f, fm), "This forecast is already linked to a market.");
  });

  it("drops an outcome left in the note when the market has none", async () => {
    const app = new FakeApp();
    const file = note(app, { outcome: "No" });
    await linkForecast(app as never, file, { market: { provider: "kalshi", id: "KXA" }, marketP: 0.5 }, LINK_AT);
    assert.ok(!("outcome" in app.fm(file.path)));
    assert.match(app.body(file.path), /```market\nkalshi:KXA\n```/);
    assert.match(app.body(file.path), /linked to kalshi:KXA · me 30\.0% · market 50\.0%/);
  });

  it("refuses what it can't link, writing nothing", async () => {
    const app = new FakeApp();
    const file = note(app);
    const before = app.read(file.path);
    const k = { provider: "kalshi" as const, id: "KXA" };
    await assert.rejects(linkForecast(app as never, file, { market: k }, LINK_AT), /no price/);
    await assert.rejects(linkForecast(app as never, file, { market: k, marketP: 1.5 }, LINK_AT), /no price/);
    await assert.rejects(linkForecast(app as never, file, { market: k, marketP: 0.5, optionMarkets: ["A"] }, LINK_AT), /one market/);
    assert.equal(app.read(file.path), before);
    const resolved = app.add("F/r.md", { type: "forecast", forecast: 0.3, created: "2026-12-01", result: "yes" });
    await assert.rejects(linkForecast(app as never, resolved, { market: k, marketP: 0.5 }), /this one is resolved/);
    const linked = app.add("F/l.md", { type: "forecast", forecast: 0.3, created: "2026-12-01", market: "kalshi:KXB" });
    await assert.rejects(linkForecast(app as never, linked, { market: k, marketP: 0.5 }), /already linked/);
    const plain = app.add("F/p.md", { title: "not a forecast" });
    await assert.rejects(linkForecast(app as never, plain, { market: k, marketP: 0.5 }), /isn't a forecast/);
    const bad = app.add("F/b.md", { type: "forecast", forecast: 0.3, created: "2026-12-01", market: "what" });
    await assert.rejects(linkForecast(app as never, bad, { market: k, marketP: 0.5 }), /can't be read/);
  });

  it("refuses a note without dates, including when its history can't be rebuilt", async () => {
    const app = new FakeApp();
    const k = { provider: "kalshi" as const, id: "KXA" };
    const undated = app.add("F/u.md", { type: "forecast", forecast: 0.3 });
    await assert.rejects(linkForecast(app as never, undated, { market: k, marketP: 0.5 }), /no dates/);
  });

  it("builds the earlier history from the Log when the note has no history field", async () => {
    const app = new FakeApp();
    const file = app.add("F/old.md", { type: "forecast", forecast: 0.4, forecast_initial: 0.3, created: "2026-11-01", updated: "2026-11-05 08:00" },
      "## Log\n- 2026-11-01 09:00 · created · me 30.0%\n- 2026-11-05 08:00 · updated · me 40.0%\n");
    await linkForecast(app as never, file, { market: { provider: "kalshi", id: "KXA" }, marketP: 0.5 }, LINK_AT);
    assert.deepEqual(parseHistory(app.fm(file.path).history).map((h) => [stamp(h.t), h.p, h.m]),
      [["2026-11-01 09:00", 0.3, undefined], ["2026-11-05 08:00", 0.4, undefined], ["2026-12-04 09:30", 0.4, 0.5]]);
    // No chart block or Reasoning: the market block goes above the first heading.
    assert.match(app.body(file.path), /^```market\nkalshi:KXA\n```\n\n## Log/);
  });

  it("never puts the link before your last forecast", async () => {
    const app = new FakeApp();
    const file = note(app);
    await linkForecast(app as never, file, { market: { provider: "kalshi", id: "KXA" }, marketP: 0.5 }, at("2026-11-01 00:00"));
    const fm = app.fm(file.path);
    assert.equal(fm.linked_at, "2026-12-01 10:00");
    const f = forecastForFile(app as never, file)!;
    assert.deepEqual(f.history.map((h) => h.m), [undefined, 0.5]);
    const tw = timeWeighted({ ...f, resolvedAt: at("2026-12-05 00:00") }, true);
    near(tw.market, 0.25);
    assert.equal(tw.points, 1);
  });

  it("adds the market block at the end when there's nothing to put it above, and not twice", async () => {
    const app = new FakeApp();
    const k = { provider: "kalshi" as const, id: "KXA" };
    const bare = note(app, {}, "Just text.\n");
    await linkForecast(app as never, bare, { market: k, marketP: 0.5 }, LINK_AT);
    assert.match(app.body(bare.path), /^Just text\.\n\n```market\nkalshi:KXA\n```\n\n## Log\n- .* · linked to kalshi:KXA/);
    const had = app.add("F/h.md", { type: "forecast", forecast: 0.3, created: "2026-12-01", history: ["2026-12-01 10:00 · me 30%"] },
      "```market\nkalshi:OLD\n```\n## Log\n");
    await linkForecast(app as never, had, { market: k, marketP: 0.5 }, LINK_AT);
    assert.equal((app.body(had.path).match(/```market/g) ?? []).length, 1);
  });

  it("keeps Windows line endings", async () => {
    const app = new FakeApp();
    const file = note(app, {}, "\r\n```forecast-chart\r\n```\r\n\r\n## Log\r\n- 2026-12-01 10:00 · created · me 30.0%\r\n");
    await linkForecast(app as never, file, { market: { provider: "kalshi", id: "KXA" }, marketP: 0.5 }, LINK_AT);
    const body = app.body(file.path);
    assert.match(body, /\r\n```market\r\nkalshi:KXA\r\n```\r\n\r\n```forecast-chart/);
    assert.doesNotMatch(body.replace(/\r\n/g, ""), /\n/);
  });

  it("is then updated, and resolved with a review comparing you since the link", async () => {
    const app = new FakeApp();
    const file = note(app);
    await linkForecast(app as never, file, { market: { provider: "kalshi", id: "KXA" }, marketP: 0.5 }, at("2026-12-04 09:30"));
    await updateForecast(app as never, file, 0.8, 0.6);
    await resolveForecast(app as never, file, "yes", "manual");
    const body = app.body(file.path);
    assert.match(body, /- Brier, averaged over time \(2 forecasts, each counted for as long as it stood\): you \d\.\d{3}\.\n/);
    assert.match(body, /- Against the market since it was linked on 2026-12-04: you \d\.\d{3} · market \d\.\d{3}\. (You beat the market|The market beat you|Tie with the market)\./);
  });

  it("shows the since-the-link line even with a single forecast of yours", async () => {
    const app = new FakeApp();
    const file = note(app);
    await linkForecast(app as never, file, { market: { provider: "kalshi", id: "KXA" }, marketP: 0.5 }, at("2026-12-04 09:30"));
    await resolveForecast(app as never, file, "no", "manual");
    const body = app.body(file.path);
    assert.match(body, /- Brier, averaged over time \(1 forecast, each counted for as long as it stood\): you \d\.\d{3}\.\n- Against the market since it was linked on 2026-12-04: you 0\.090 · market 0\.250\. You beat the market\./);
  });
});

describe("linkForecast (multiple choice)", () => {
  const ev = { provider: "kalshi" as const, id: "KXEV" };
  const note = (app: FakeApp, fm: Record<string, unknown> = {}) => app.add("F/m.md", {
    type: "forecast", question: "Who?", options: ["Alice", "Bob", "Carol"], forecast: [0.5, 0.3, 0.2], forecast_initial: [0.5, 0.3, 0.2],
    created: "2026-12-01", status: "open", history: ["2026-12-01 10:00 · me 50% / 30% / 20%"], ...fm,
  }, "\n```forecast-chart\n```\n\n## Log\n- 2026-12-01 10:00 · created · me 50.0% / 30.0% / 20.0%\n");

  it("writes the event, each option's answer, the market's probabilities and the link point", async () => {
    const app = new FakeApp();
    const file = note(app, { blind: true, market_p_initial: [0.3, 0.3, 0.4] });
    await linkForecast(app as never, file, { market: ev, optionMarkets: ["KA", "KB", ""], marketProbs: [0.4, 0.35, 0.25] }, LINK_AT);
    const fm = app.fm(file.path);
    assert.deepEqual([fm.market, fm.options, fm.option_markets, fm.market_p, fm.linked_at],
      ["kalshi:KXEV", ["Alice", "Bob", "Carol"], ["KA", "KB", ""], [0.4, 0.35, 0.25], "2026-12-04 09:30"]);
    assert.ok(!("market_p_initial" in fm) && !("blind" in fm) && !("outcome" in fm));
    assert.deepEqual(parseHistory(fm.history).map((h) => [h.ps, h.ms]), [[[0.5, 0.3, 0.2], undefined], [[0.5, 0.3, 0.2], [0.4, 0.35, 0.25]]]);
    assert.match(app.body(file.path), /^\n```market\nkalshi:KXEV\n```\n\n```forecast-chart/);
    assert.match(app.body(file.path), /· linked to kalshi:KXEV · me 50\.0% \/ 30\.0% \/ 20\.0% · market 40\.0% \/ 35\.0% \/ 25\.0%\n$/);
    const f = forecastForFile(app as never, file)!;
    assert.deepEqual([f.optionMarkets, f.marketProbs, f.linkedAt, f.blind], [["KA", "KB", ""], [0.4, 0.35, 0.25], LINK_AT, undefined]);
  });

  it("renames the Other option when asked, and logs it", async () => {
    const app = new FakeApp();
    const file = note(app);
    await linkForecast(app as never, file, { market: ev, optionMarkets: ["KA", "KB", ""], marketProbs: [0.4, 0.35, 0.25], options: ["Alice", "Bob", "Other"] }, LINK_AT);
    assert.deepEqual(app.fm(file.path).options, ["Alice", "Bob", "Other"]);
    assert.match(app.body(file.path), /linked to kalshi:KXEV \("Carol" renamed to Other\)/);
  });

  it("links a Manifold multiple choice question, its answers' ids as the option markets", async () => {
    const app = new FakeApp();
    const file = note(app);
    await linkForecast(app as never, file, { market: { provider: "manifold", id: "who-wins" }, optionMarkets: ["a1", "a2", ""], marketProbs: [0.4, 0.35, 0.25] }, LINK_AT);
    const fm = app.fm(file.path);
    assert.deepEqual([fm.market, fm.option_markets, fm.market_p], ["manifold:who-wins", ["a1", "a2", ""], [0.4, 0.35, 0.25]]);
    assert.match(app.body(file.path), /^\n```market\nmanifold:who-wins\n```\n/);
    const f = forecastForFile(app as never, file)!;
    assert.deepEqual([f.market, f.optionMarkets, f.marketProbs], [{ provider: "manifold", id: "who-wins", outcome: undefined }, ["a1", "a2", ""], [0.4, 0.35, 0.25]]);
  });

  it("refuses bad links, writing nothing", async () => {
    const app = new FakeApp();
    const file = note(app);
    const before = app.read(file.path);
    const good = { market: ev, optionMarkets: ["KA", "KB", ""], marketProbs: [0.4, 0.35, 0.25] };
    await assert.rejects(linkForecast(app as never, file, { ...good, optionMarkets: undefined }, LINK_AT), /needs its answer/);
    await assert.rejects(linkForecast(app as never, file, { ...good, optionMarkets: ["KA", "", ""] }, LINK_AT), /needs its answer/);
    await assert.rejects(linkForecast(app as never, file, { ...good, marketProbs: undefined }, LINK_AT), /no prices/);
    await assert.rejects(linkForecast(app as never, file, { ...good, marketProbs: [0.5, 0.5, 0.5] }, LINK_AT), /don't fit/);
    await assert.rejects(linkForecast(app as never, file, { ...good, options: ["Alicia", "Bob", "Carol"] }, LINK_AT), /Only the Other option can be renamed/);
    await assert.rejects(linkForecast(app as never, file, { ...good, options: ["Alice", "Bob", "bob"] }, LINK_AT), /different name/);
    await assert.rejects(linkForecast(app as never, file, { ...good, options: ["Alice", "Bob"] }, LINK_AT), /probability/);
    await assert.rejects(linkForecast(app as never, file, { market: ev, optionMarkets: ["KA", "KB", "KC"], marketProbs: [0.4, 0.35, 0.25], options: ["Alice", "Bob", "Cee"] }, LINK_AT), /Only the Other option/);
    assert.equal(app.read(file.path), before);
    const undated = app.add("F/u.md", { type: "forecast", options: ["A", "B"], forecast: [0.5, 0.5] });
    await assert.rejects(linkForecast(app as never, undated, { market: ev, optionMarkets: ["KA", ""], marketProbs: [0.5, 0.5] }), /no dates/);
  });

  it("is then resolved with a review comparing you since the link", async () => {
    const app = new FakeApp();
    const file = note(app);
    await linkForecast(app as never, file, { market: ev, optionMarkets: ["KA", "KB", ""], marketProbs: [0.4, 0.35, 0.25] }, LINK_AT);
    await resolveMulti(app as never, file, 0, "manual");
    assert.match(app.body(file.path), /- Brier, averaged over time \(1 forecast, each counted for as long as it stood\): \d\.\d{3}\.\n- Against the market since it was linked on 2026-12-04: you 0\.190 · market 0\.272\. You beat the market\./);
  });
});

describe("a multiple-choice forecast whose links don't fit", () => {
  it("can't sneak past the checks through linkForecast on a resolved note", async () => {
    const app = new FakeApp();
    const file = app.add("F/m.md", { type: "forecast", options: ["A", "B"], forecast: [0.5, 0.5], created: "2026-12-01", result: "A" });
    await assert.rejects(linkForecast(app as never, file, { market: { provider: "kalshi", id: "E" }, optionMarkets: ["KA", ""], marketProbs: [0.5, 0.5] }), /resolved/);
  });
});

describe("createForecast leaves linked_at out", () => {
  it("so a forecast linked from the start scores as it always has", async () => {
    const app = new FakeApp();
    const file = await createForecast(app as never, "F", { question: "Q", forecast: 0.3, market: { provider: "kalshi", id: "KXA" }, marketP: 0.4 });
    assert.ok(!("linked_at" in app.fm(file.path)));
    assert.ok(!("linkedAt" in forecastForFile(app as never, file)!));
  });
});
