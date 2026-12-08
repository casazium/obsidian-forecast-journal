import { FakeApp, KB, at, host, ok, routes } from "../helpers";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { Notice, __setRequestHandler } from "obsidian";
import {
  LOOKUP_FRESH_MS, RangeRead, changedEvent, isStale, linkCheck, numericLinkProblem, rangeLinkProblem, rangeLinkWarnings, readCdf, readForLink,
  sameRangeLabel,
} from "../../src/journal/link-numeric";
import { NumericForecast, numericFromFrontmatter, numericLinkPoint, ownNumericPoints, parseNumericHistory } from "../../src/journal/numeric-note";
import { linkNumeric, numericForFile, reviewLines } from "../../src/journal/numeric-store";
import { linkedLateNumeric, pointRps, scoreNumeric, summarizeNumeric } from "../../src/journal/numeric-scoring";
import { MarketCdf, RangeMarket, RangeSource, marketCdf } from "../../src/journal/numeric-markets";
import { DateMarketIn, dateSource } from "../../src/journal/date-markets";
import { lookupDateRange, lookupRange } from "../../src/journal/markets";
import { NUMERIC_COLUMNS, numericTable } from "../../src/journal/export";
import { checkAllResolutions } from "../../src/journal/resolver";
import { stamp } from "../../src/journal/history";
import { dayOf, localDay } from "../../src/journal/dates";
import { AnswerState } from "../../src/journal/events";
import { numericAttention } from "../../src/journal/attention";

afterEach(() => { __setRequestHandler(null); Notice.log.length = 0; mock.timers.reset(); });

const DAY = 86_400_000;
const near = (a: number | undefined, b: number, eps = 1e-9) => assert.ok(a !== undefined && Math.abs(a - b) < eps, `${a} ≈ ${b}`);
const D = (iso: string) => dayOf(iso)!;
const LINK_AT = at("2026-12-04 09:30");

// ---------- Fixtures ----------

const numFm = (fm: Record<string, unknown> = {}) => ({
  type: "forecast", kind: "number", question: "CPI YoY for November?", value_unit: "%", value_step: 0.1,
  quantiles: [3.4, 3.7, 4.1], quantiles_initial: [3.4, 3.7, 4.1], created: "2026-12-01", updated: "2026-12-01 10:00", status: "open",
  history: ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1"], ...fm,
});
const dateFm = (fm: Record<string, unknown> = {}) => ({
  type: "forecast", kind: "date", question: "When will GPT-6 be released?",
  quantiles: ["2027-02-15", "2027-05-01", "2027-10-01"], created: "2026-12-01", status: "open",
  history: ["2026-12-01 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01"], ...fm,
});
const read = (fm: Record<string, unknown>, path = "F/x.md"): NumericForecast => {
  const f = numericFromFrontmatter(path, "x", fm);
  if (!f) throw new Error(`not numeric: ${JSON.stringify(fm)}`);
  return f;
};
const num = (fm: Record<string, unknown> = {}) => read(numFm(fm));
const date = (fm: Record<string, unknown> = {}) => read(dateFm(fm));

/** A Kalshi ladder "Above k%" at step 0.1. */
const above = (k: number, p?: number, state: AnswerState = "open"): RangeMarket => ({
  id: `T${k}`, name: `Above ${k}%`, iv: { lo: k, loIncl: false, hiIncl: false }, state, ...(p !== undefined ? { p } : {}),
});
const ladder = (markets: RangeMarket[], s: Partial<RangeSource> = {}): RangeSource => ({
  spec: { provider: "kalshi", id: "KXCPIYOY-26NOV" }, title: "CPI in November", kind: "ladder", markets, step: 0.1, unit: "%", ...s,
});
// Above 3.6% at 72%, above 3.8% at 22%: P(≤ 3.65) = 28%, P(≤ 3.85) = 78%. Median ≈ 3.74, 80% range ≈ 3.52 – 3.96.
const CPI = ladder([above(3.6, 0.72), above(3.8, 0.22)]);
const cdfOf = (src: RangeSource, step = 0.1): MarketCdf => {
  const c = marketCdf(src, step);
  if (typeof c === "string") throw new Error(c);
  return c;
};

const TODAY = D("2026-12-04");
const dm = (deadline: string, p: number | undefined, state: AnswerState = "open", extra: Partial<DateMarketIn> = {}): DateMarketIn => ({
  id: deadline, name: deadline, deadline: D(deadline), state, ...(p !== undefined ? { p } : {}), ...extra,
});
const dates = (ms: DateMarketIn[], closed = false) => dateSource({ spec: { provider: "polymarket", id: "gpt6" }, title: "GPT-6 released by…?" }, ms, TODAY, TODAY, closed);
// 8% by Dec 31, 2026, 31% by Mar 31, 2027, 55% by Jun 30, 2027 (then nothing: the market's top is open).
const GPT6 = dates([dm("2026-12-31", 0.08), dm("2027-03-31", 0.31), dm("2027-06-30", 0.55)]);

// ---------- Checks ----------

describe("numericLinkProblem", () => {
  it("lets an open number or date forecast without a market be linked", () => {
    assert.equal(numericLinkProblem(num(), {}), undefined);
    assert.equal(numericLinkProblem(date(), {}, LINK_AT), undefined);
    assert.equal(numericLinkProblem(num(), { market: "" }), undefined);
    assert.equal(numericLinkProblem(num(), { market: "   " }), undefined);
    assert.equal(numericLinkProblem(num(), { market: null }), undefined);
  });

  it("refuses resolved, void and already linked forecasts", () => {
    assert.match(numericLinkProblem(num({ status: "resolved", result_value: 3.7 }), {})!, /this one is resolved/);
    assert.match(numericLinkProblem(num({ status: "void" }), {})!, /this one is void/);
    assert.match(numericLinkProblem(date({ status: "resolved", result_date: "2027-03-01" }), {})!, /this one is resolved/);
    const linked = num({ market: "kalshi:KX" });
    assert.equal(numericLinkProblem(linked, { market: "kalshi:KX" }), "This forecast is already linked to a market.");
  });

  it("refuses a market field it can't read rather than replace it, and says when it's Manifold", () => {
    assert.match(numericLinkProblem(num({ market: "nonsense" }), { market: "nonsense" })!, /market field that can't be read \("nonsense"\)/);
    assert.equal(numericLinkProblem(num({ market: "manifold:x" }), { market: "manifold:x" }),
      "This note's market is a Manifold question, which can't back a number forecast. Remove it first.");
    assert.match(numericLinkProblem(date({ market: "manifold:x" }), { market: "manifold:x" }, LINK_AT)!, /can't back a date forecast/);
    assert.match(numericLinkProblem(num(), { market: 42 })!, /can't be read \("42"\)/);
  });

  it("refuses a forecast with no dates (when it was made is unknown)", () => {
    const undated = num({ history: undefined, created: undefined, updated: undefined });
    assert.equal(undated.history[0].t, 0);
    assert.match(numericLinkProblem(undated, {})!, /no dates/);
  });
});

describe("rangeLinkProblem", () => {
  it("accepts an open event that reads as a distribution", () => {
    assert.equal(rangeLinkProblem(num(), CPI, cdfOf(CPI)), undefined);
    assert.equal(rangeLinkProblem(date(), GPT6, cdfOf(GPT6, 1)), undefined);
  });

  it("refuses a settled range event", () => {
    const settled = ladder([above(3.6, undefined, "yes"), above(3.8, undefined, "no")], { value: 3.7 });
    assert.equal(rangeLinkProblem(num(), settled, marketCdf(settled, 0.1)), "This event has already settled.");
    const voided = ladder([above(3.6, undefined, "void"), above(3.8, undefined, "void")]);
    assert.equal(rangeLinkProblem(num(), voided, marketCdf(voided, 0.1)), "This event has already settled.");
  });

  it("refuses a date ladder that has settled, or ended with every deadline NO", () => {
    const happened = dates([dm("2026-11-30", undefined, "no"), dm("2026-12-31", undefined, "yes"), dm("2027-03-31", 0.99)]);
    assert.equal(rangeLinkProblem(date(), happened, marketCdf(happened, 1)), "This event has already settled.");
    const ended = dates([dm("2026-10-31", undefined, "no"), dm("2026-11-30", undefined, "no")]);
    assert.match(rangeLinkProblem(date(), ended, marketCdf(ended, 1))!, /Every deadline in this event has settled NO/);
    const voided = dates([dm("2026-12-31", undefined, "void")]);
    assert.equal(rangeLinkProblem(date(), voided, marketCdf(voided, 1)), "This event has already settled.");
  });

  it("passes on why the event can't be read", () => {
    const one = ladder([above(3.6, 0.72)]);
    assert.match(rangeLinkProblem(num(), one, marketCdf(one, 0.1))!, /fewer than two thresholds/);
    // A forecast's step that doesn't fit the brackets.
    assert.equal(rangeLinkProblem(num(), CPI, "The ranges don't fit together."), "The ranges don't fit together.");
  });

  it("refuses a reading with too little in it, or one the market is already sure of", () => {
    assert.match(rangeLinkProblem(num(), CPI, { edges: [3.65], cum: [0.3] })!, /no prices to read yet/);
    assert.match(rangeLinkProblem(num(), CPI, { edges: [3.65, 3.85], cum: [0, 1] })!, /already all but sure/);
    assert.match(rangeLinkProblem(num(), CPI, { edges: [3.65, 3.85], cum: [0.995, 1] })!, /already all but sure/);
    assert.match(rangeLinkProblem(date(), GPT6, { edges: [TODAY + 27.5], cum: [0.001], lo: TODAY - 0.5, openTop: true })!, /already all but sure/);
    // One live edge is enough.
    assert.equal(rangeLinkProblem(num(), CPI, { edges: [3.65, 3.85], cum: [0.5, 1] }), undefined);
  });
});

describe("rangeLinkWarnings", () => {
  const NOW = at("2026-12-04 09:00");

  it("has nothing to say when the event fits", () => {
    assert.deepEqual(rangeLinkWarnings(num(), CPI, cdfOf(CPI), 7, NOW), []);
    assert.deepEqual(rangeLinkWarnings(date({ quantiles: ["2027-01-15", "2027-04-01", "2027-06-15"] }), GPT6, cdfOf(GPT6, 1), 7, NOW), []);
  });

  it("warns when the market's unit isn't yours, ignoring case, spaces and a leading 'in'", () => {
    const w = rangeLinkWarnings(num({ value_unit: "°F" }), CPI, cdfOf(CPI), 0, NOW);
    assert.deepEqual(w, ["The market is in % and your forecast in °F. Check they measure the same thing."]);
    assert.deepEqual(rangeLinkWarnings(num({ value_unit: "in %" }), CPI, cdfOf(CPI), 0, NOW), []);
    assert.deepEqual(rangeLinkWarnings(num({ value_unit: "DEG F" }), ladder(CPI.markets, { unit: "deg f" }), cdfOf(CPI), 0, NOW), []);
    // No unit on either side: nothing to compare.
    assert.deepEqual(rangeLinkWarnings(num({ value_unit: "" }), CPI, cdfOf(CPI), 0, NOW), []);
    assert.deepEqual(rangeLinkWarnings(num(), ladder(CPI.markets, { unit: "" }), cdfOf(CPI), 0, NOW), []);
  });

  it("warns when your median is outside the market's 80% range, either side", () => {
    const high = rangeLinkWarnings(num({ quantiles: [4.2, 4.5, 4.9] }), CPI, cdfOf(CPI), 0, NOW);
    assert.equal(high.length, 1);
    assert.match(high[0], /^Your median \(4\.5%\) is outside the market's 80% range \(3\.5\d*% to 3\.9\d*%\)\. Check the event asks your question\.$/);
    const low = rangeLinkWarnings(num({ quantiles: [2.8, 3.0, 3.2] }), CPI, cdfOf(CPI), 0, NOW);
    assert.match(low[0], /Your median \(3%\)/);
    // A five-point forecast's median is its middle point.
    assert.deepEqual(rangeLinkWarnings(num({ quantiles: [2.0, 3.0, 3.7, 4.4, 5.0] }), CPI, cdfOf(CPI), 0, NOW), []);
    // Without a readable reading there's nothing to compare.
    assert.deepEqual(rangeLinkWarnings(num({ quantiles: [8, 9, 10] }), CPI, { edges: [3.65], cum: [0.3] }, 0, NOW), []);
  });

  it("says a date median past the market's last deadline as 'after' it", () => {
    // The market is at 55% by Jun 30, 2027, so its 90% point is after its last deadline: a median before 10% is outside.
    const early = rangeLinkWarnings(date({ quantiles: ["2026-12-10", "2026-12-12", "2027-01-15"] }), GPT6, cdfOf(GPT6, 1), 0, NOW);
    assert.equal(early.length, 1);
    assert.match(early[0], /^Your median \(Dec 12, 2026\) is outside the market's 80% range \(.+ to after Jun 30, 2027\)/);
  });

  it("warns when a date market's deadlines end before your 90% date", () => {
    const w = rangeLinkWarnings(date(), GPT6, cdfOf(GPT6, 1), 0, NOW);
    assert.deepEqual(w, ["The market's last deadline is Jun 30, 2027, before your 90% date, so it can't say how likely anything after then is. You're compared with it only up to its deadlines."]);
    // On the last deadline exactly: covered.
    assert.deepEqual(rangeLinkWarnings(date({ quantiles: ["2027-01-15", "2027-04-01", "2027-06-30"] }), GPT6, cdfOf(GPT6, 1), 0, NOW), []);
  });

  it("warns when the forecast resolves soon, unless the check is off", () => {
    const soon = num({ resolves: "2026-12-08" });
    const w = rangeLinkWarnings(soon, CPI, cdfOf(CPI), 7, NOW);
    assert.equal(w.length, 1);
    assert.match(w[0], /^This resolves in 3 days, so the link is late/);
    assert.deepEqual(rangeLinkWarnings(soon, CPI, cdfOf(CPI), 0, NOW), []);
    assert.deepEqual(rangeLinkWarnings(num({ resolves: "2027-01-08" }), CPI, cdfOf(CPI), 7, NOW), []);
    assert.match(rangeLinkWarnings(num({ resolves: "2026-12-01" }), CPI, cdfOf(CPI), 7, NOW)[0], /resolves about now/);
  });

  it("can give several warnings at once, in order", () => {
    const w = rangeLinkWarnings(num({ value_unit: "pts", quantiles: [8, 9, 10], resolves: "2026-12-05" }), CPI, cdfOf(CPI), 7, NOW);
    assert.equal(w.length, 3);
    assert.match(w[0], /in % and your forecast in pts/);
    assert.match(w[1], /Your median \(9 pts\)/);
    assert.match(w[2], /link is late/);
  });
});

describe("sameRangeLabel", () => {
  it("names the unit for numbers, and the event's question for dates", () => {
    assert.equal(sameRangeLabel(num()), "This event asks my question, in the same unit (%).");
    assert.equal(sameRangeLabel(num({ value_unit: "" })), "This event asks my question.");
    assert.equal(sameRangeLabel(date()), "This event asks when the same thing happens as my question.");
  });
});

describe("linking a date forecast whose 10% date has passed", () => {
  // Made Nov 25 with a 10% date of Dec 1; linking on Dec 8 would start its chances on Dec 8 with nothing for
  // the days before, which the old points can't be read as.
  const stale = () => date({ quantiles: ["2026-12-01", "2027-03-01", "2027-09-01"], history: ["2026-11-25 09:00 · q 2026-12-01 / 2027-03-01 / 2027-09-01"] });

  it("is refused, asking for an update first", () => {
    assert.equal(numericLinkProblem(stale(), {}, at("2026-12-08 10:00")),
      "Your 10% date (Dec 1, 2026) has passed, so your forecast no longer says what you expect from today. Update it first (Update this forecast), then link it.");
    assert.match(numericLinkProblem(stale(), {}, at("2026-12-02 00:00"))!, /has passed/);
  });

  it("is allowed on the 10% date itself and before it", () => {
    assert.equal(numericLinkProblem(stale(), {}, at("2026-12-01 23:59")), undefined);
    assert.equal(numericLinkProblem(stale(), {}, at("2026-11-30 10:00")), undefined);
  });

  it("checks only date forecasts", () => {
    assert.equal(numericLinkProblem(num({ quantiles: [1, 2, 3] }), {}, at("2030-01-01 00:00")), undefined);
  });

  it("checks the other problems first", () => {
    assert.match(numericLinkProblem(date({ quantiles: ["2026-12-01", "2027-03-01", "2027-09-01"], status: "void" }), {}, at("2026-12-08 10:00"))!, /this one is void/);
  });

  it("is refused when writing too, leaving the note as it was", async () => {
    const app = new FakeApp();
    const file = app.add("F/d.md", dateFm({ quantiles: ["2026-12-01", "2027-03-01", "2027-09-01"], history: ["2026-11-25 09:00 · q 2026-12-01 / 2027-03-01 / 2027-09-01"] }));
    const before = app.read(file.path);
    await assert.rejects(linkNumeric(app as never, file, { market: { provider: "polymarket", id: "gpt6" }, mkt: cdfOf(GPT6, 1) }, at("2026-12-08 10:00")), /10% date \(Dec 1, 2026\) has passed/);
    assert.equal(app.read(file.path), before);
    // After an update to dates from today, it links.
    app.add("F/d.md", dateFm({ quantiles: ["2026-12-20", "2027-03-01", "2027-09-01"], history: ["2026-11-25 09:00 · q 2026-12-01 / 2027-03-01 / 2027-09-01", "2026-12-08 09:00 · q 2026-12-20 / 2027-03-01 / 2027-09-01"] }));
    await linkNumeric(app as never, file, { market: { provider: "polymarket", id: "gpt6" }, mkt: cdfOf(GPT6, 1) }, at("2026-12-08 10:00"));
    assert.equal(app.fm(file.path).linked_at, "2026-12-08 10:00");
  });
});

// ---------- The Link window's steps ----------

describe("the Link window's steps", () => {
  const km = (ticker: string, m: Record<string, unknown>) => ({ ticker, yes_bid_dollars: "0.40", yes_ask_dollars: "0.44", ...m });
  const cpiLadder = ok({ event: { event_ticker: "KXCPIYOY-26NOV", title: "CPI in November", mutually_exclusive: false }, markets: [
    km("T3.6", { strike_type: "greater", floor_strike: 3.6, yes_sub_title: "Above 3.6%", yes_bid_dollars: "0.70", yes_ask_dollars: "0.74" }),
    km("T3.8", { strike_type: "greater", floor_strike: 3.8, yes_sub_title: "Above 3.8%", yes_bid_dollars: "0.20", yes_ask_dollars: "0.24" }),
  ] });
  const whenLadder = ok({ event: { event_ticker: "KXWHEN", title: "When will X happen?", mutually_exclusive: false }, markets: [
    km("A", { yes_sub_title: "Before 2028", yes_bid_dollars: "0.30", yes_ask_dollars: "0.32", close_time: "2027-12-31T23:59:00Z" }),
    km("B", { yes_sub_title: "Before 2030", yes_bid_dollars: "0.60", yes_ask_dollars: "0.62", close_time: "2029-12-31T23:59:00Z" }),
  ] });
  const gm = (g: string, m: Record<string, unknown>) => ({ slug: g.replace(/\W+/g, "-"), groupItemTitle: g, question: `X by ${g}?`, active: true, ...m });
  const byLadder = ok({ slug: "x-by", title: "X by...?", negRisk: false, markets: [
    gm("December 31, 2027", { bestBid: "0.20", bestAsk: "0.22" }), gm("December 31, 2029", { bestBid: "0.50", bestAsk: "0.52" }),
  ] });
  const futureDate = () => date({ quantiles: ["2027-06-01", "2028-06-01", "2029-06-01"] });

  it("reads a range event for a number forecast, at the forecast's step", async () => {
    routes({ "/events/KXCPIYOY-26NOV": cpiLadder });
    const r = await readForLink(num(), "kalshi:KXCPIYOY-26NOV", KB, LINK_AT);
    assert.equal(r.src.spec.id, "KXCPIYOY-26NOV");
    assert.deepEqual(r.cdf, { edges: [3.65, 3.85], cum: [0.28, 0.78] });
    // A page link works as well as the short form.
    const byLink = await readForLink(num(), "https://kalshi.com/markets/kxcpiyoy/cpi/KXCPIYOY-26NOV", KB, LINK_AT);
    assert.equal(byLink.src.spec.id, "KXCPIYOY-26NOV");
  });

  it("reads a date ladder for a date forecast, Kalshi or Polymarket", async () => {
    routes({ "/events/KXWHEN": whenLadder, "/events/slug/x-by": byLadder });
    const k = await readForLink(futureDate(), "kalshi:KXWHEN", KB, LINK_AT);
    const kc = readCdf(k)!;
    assert.deepEqual(kc.edges, [D("2027-12-31") + 0.5, D("2029-12-31") + 0.5]);
    assert.deepEqual(kc.cum, [0.31, 0.61]);
    assert.equal(kc.openTop, true);
    const p = await readForLink(futureDate(), "polymarket:x-by", KB, LINK_AT);
    assert.deepEqual(readCdf(p)!.cum, [0.21, 0.51]);
  });

  it("refuses the wrong kind of event for the forecast, and input that isn't a market", async () => {
    routes({ "/events/KXCPIYOY-26NOV": cpiLadder, "/events/slug/x-by": byLadder, "/events/KXWHEN": whenLadder });
    await assert.rejects(readForLink(futureDate(), "kalshi:KXCPIYOY-26NOV", KB, LINK_AT), /Not every market in that Kalshi event is a date/);
    await assert.rejects(readForLink(num(), "polymarket:x-by", KB, LINK_AT), /More than one range in that Polymarket event can win/);
    await assert.rejects(readForLink(num(), "kalshi:KXWHEN", KB, LINK_AT), /aren't number ranges or thresholds/);
    await assert.rejects(readForLink(num(), "manifold:some-q", KB, LINK_AT), /Manifold questions can't back a number forecast/);
    await assert.rejects(readForLink(futureDate(), "manifold:some-q", KB, LINK_AT), /Manifold questions can't back a date forecast/);
    await assert.rejects(readForLink(num(), "", KB, LINK_AT));
    await assert.rejects(readForLink(num(), "what is this", KB, LINK_AT));
    await assert.rejects(readForLink(num(), "kalshi:KXGONE", KB, LINK_AT), /not found/);
  });

  it("keeps an event it can't read as one number, with the reason, so the window can say why", async () => {
    routes({ "/events/KXONE": ok({ event: { event_ticker: "KXONE", mutually_exclusive: false }, markets: [km("T1", { strike_type: "greater", floor_strike: 1 })] }) });
    const r = await readForLink(num(), "kalshi:KXONE", KB, LINK_AT);
    assert.equal(typeof r.cdf, "string");
    assert.equal(readCdf(r), undefined);
    const c = linkCheck(num(), r, true, 7, LINK_AT);
    assert.match(c.problem!, /fewer than two thresholds/);
    assert.deepEqual(c.warnings, []);
  });

  it("says what stops the link, in order: nothing looked up, the event, then the tick", () => {
    const r: RangeRead = { src: CPI, cdf: cdfOf(CPI) };
    assert.deepEqual(linkCheck(num(), null, true, 7, LINK_AT), { problem: "Look up the event first.", warnings: [] });
    assert.deepEqual(linkCheck(num(), r, false, 7, LINK_AT), { problem: "Check that the event asks the same question first.", warnings: [] });
    assert.deepEqual(linkCheck(num(), r, true, 7, LINK_AT), { warnings: [] });
    const settled = ladder([above(3.6, undefined, "yes"), above(3.8, undefined, "no")], { value: 3.7 });
    assert.equal(linkCheck(num(), { src: settled, cdf: marketCdf(settled, 0.1) }, false, 7, LINK_AT).problem, "This event has already settled.");
    // Warnings show whether or not it's ticked.
    const off = linkCheck(num({ quantiles: [8, 9, 10] }), r, false, 7, LINK_AT);
    assert.equal(off.warnings.length, 1);
    assert.match(off.problem!, /Check that the event/);
    assert.equal(linkCheck(num({ quantiles: [8, 9, 10] }), r, true, 7, LINK_AT).problem, undefined);
  });

  it("reads again after a minute, and stops if the event it reads is another one", () => {
    assert.equal(LOOKUP_FRESH_MS, 60_000);
    assert.equal(isStale(1000, 1000 + 60_000), false);
    assert.equal(isStale(1000, 1000 + 60_001), true);
    assert.equal(isStale(1000, 1000), false);
    const a: RangeRead = { src: CPI, cdf: cdfOf(CPI) };
    assert.equal(changedEvent(a, { src: ladder(CPI.markets), cdf: "x" }), undefined);
    assert.equal(changedEvent(a, { src: ladder(CPI.markets, { spec: { provider: "kalshi", id: "KXOTHER" } }), cdf: cdfOf(CPI) }), "The market changed. Check it and link again.");
    assert.ok(changedEvent(a, { src: ladder(CPI.markets, { spec: { provider: "polymarket", id: "KXCPIYOY-26NOV" } }), cdf: cdfOf(CPI) }));
  });
});

// ---------- Reading linked_at ----------

describe("linked_at in numeric notes", () => {
  it("is read only with a market, and only when it parses", () => {
    assert.equal(num({ market: "kalshi:KX", linked_at: "2026-12-04 09:30" }).linkedAt, LINK_AT);
    assert.equal(num({ linked_at: "2026-12-04 09:30" }).linkedAt, undefined);
    assert.equal(num({ market: "manifold:x", linked_at: "2026-12-04 09:30" }).linkedAt, undefined);
    assert.equal(num({ market: "kalshi:KX", linked_at: "soon" }).linkedAt, undefined);
    assert.equal(num({ market: "kalshi:KX" }).linkedAt, undefined);
  });

  it("finds the point written at the link: the first market reading, at linked_at, after one of yours", () => {
    const linked = num({ market: "kalshi:KX", linked_at: "2026-12-04 09:30", history: [
      "2026-12-01 10:00 · q 3.4 / 3.7 / 4.1", "2026-12-04 09:30 · q 3.4 / 3.7 / 4.1 · mkt 3.65:28% 3.85:78%", "2026-12-06 10:00 · q 3.5 / 3.7 / 3.9 · mkt 3.65:20%",
    ] });
    assert.equal(numericLinkPoint(linked), 1);
    assert.deepEqual(ownNumericPoints(linked).map((h) => stamp(h.t)), ["2026-12-01 10:00", "2026-12-06 10:00"]);
    // Not linked later: every point is yours.
    const made = num({ market: "kalshi:KX", history: ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1 · mkt 3.65:28%"] });
    assert.equal(numericLinkPoint(made), -1);
    assert.equal(ownNumericPoints(made).length, 1);
    // A linked_at that matches no point (edited by hand), or a first reading that isn't at it.
    assert.equal(numericLinkPoint(num({ market: "kalshi:KX", linked_at: "2026-12-05 00:00", history: linked.history.map(() => "") })), -1);
    assert.equal(numericLinkPoint(num({ market: "kalshi:KX", linked_at: "2026-12-05 00:00", history: [
      "2026-12-01 10:00 · q 3.4 / 3.7 / 4.1", "2026-12-04 09:30 · q 3.4 / 3.7 / 4.1 · mkt 3.65:28%"] })), -1);
    // A reading on the very first point isn't a link point (nothing of yours came before it).
    assert.equal(numericLinkPoint(num({ market: "kalshi:KX", linked_at: "2026-12-01 10:00", history: ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1 · mkt 3.65:28%"] })), -1);
  });
});

// ---------- Writing the link ----------

describe("linkNumeric", () => {
  const body = "\n```forecast-chart\n```\n\n## Reasoning\n- \n\n## Log\n- 2026-12-01 10:00 · created · me 3.4 – 4.1% (median 3.7%)\n";

  it("adds the market, a point with your forecast and its reading, linked_at and a log line; your points stay", async () => {
    const app = new FakeApp();
    const file = app.add("F/cpi.md", numFm({ blind: true }), body);
    await linkNumeric(app as never, file, { market: { provider: "kalshi", id: "KXCPIYOY-26NOV", outcome: "stray" }, mkt: cdfOf(CPI) }, LINK_AT);
    const fm = app.fm(file.path);
    assert.equal(fm.market, "kalshi:KXCPIYOY-26NOV");
    assert.equal(fm.linked_at, "2026-12-04 09:30");
    assert.ok(!("blind" in fm));
    assert.deepEqual(fm.quantiles, [3.4, 3.7, 4.1]);
    assert.equal(fm.updated, "2026-12-01 10:00"); // not an update of yours
    assert.deepEqual(fm.history, ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1", "2026-12-04 09:30 · q 3.4 / 3.7 / 4.1 · mkt 3.65:28% 3.85:78%"]);
    assert.match(app.body(file.path), /## Log\n- 2026-12-01 10:00 · created · me 3\.4 – 4\.1% \(median 3\.7%\)\n- 2026-12-04 09:30 · linked to kalshi:KXCPIYOY-26NOV · me 3\.4 – 4\.1% \(median 3\.7%\) · market median 3\.7\d*%\n$/);
    assert.ok(!/```market/.test(app.body(file.path))); // range events have no market block
    const f = numericForFile(app as never, file)!;
    assert.equal(f.linkedAt, LINK_AT);
    assert.deepEqual(f.market, { provider: "kalshi", id: "KXCPIYOY-26NOV" });
    assert.equal(numericLinkPoint(f), 1);
    assert.equal(numericLinkProblem(f, fm), "This forecast is already linked to a market.");
  });

  it("keeps only the live edges of the reading", async () => {
    const app = new FakeApp();
    const file = app.add("F/cpi.md", numFm());
    await linkNumeric(app as never, file, { market: { provider: "polymarket", id: "cpi" }, mkt: { edges: [3.45, 3.65, 3.85, 4.05], cum: [0.004, 0.28, 0.78, 0.999] } }, LINK_AT);
    assert.equal(app.fm(file.path).history[1], "2026-12-04 09:30 · q 3.4 / 3.7 / 4.1 · mkt 3.65:28% 3.85:78%");
  });

  it("writes a date forecast's reading as deadlines", async () => {
    const app = new FakeApp();
    const file = app.add("F/gpt6.md", dateFm(), "## Log\n");
    await linkNumeric(app as never, file, { market: { provider: "polymarket", id: "gpt6" }, mkt: cdfOf(GPT6, 1) }, LINK_AT);
    const fm = app.fm(file.path);
    assert.deepEqual(fm.history, [
      "2026-12-01 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01",
      "2026-12-04 09:30 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · mkt 2026-12-31:8% 2027-03-31:31% 2027-06-30:55%",
    ]);
    assert.deepEqual(fm.quantiles, ["2027-02-15", "2027-05-01", "2027-10-01"]);
    assert.match(app.body(file.path), /linked to polymarket:gpt6 · me Feb 15 – Oct 1, 2027 \(median May 1, 2027\) · market median /);
    const f = numericForFile(app as never, file)!;
    assert.equal(f.history[1].mkt!.openTop, true);
    assert.equal(numericLinkPoint(f), 1);
  });

  it("never goes back before your last forecast", async () => {
    const app = new FakeApp();
    const file = app.add("F/cpi.md", numFm({ history: ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1", "2026-12-09 08:00 · q 3.4 / 3.7 / 4.1"] }));
    await linkNumeric(app as never, file, { market: { provider: "kalshi", id: "KX" }, mkt: cdfOf(CPI) }, LINK_AT);
    const fm = app.fm(file.path);
    assert.equal(fm.linked_at, "2026-12-09 08:00");
    assert.equal(parseNumericHistory(fm.history).length, 3);
    assert.equal(numericLinkPoint(numericForFile(app as never, file)!), 2);
  });

  it("refuses what it can't link, writing nothing", async () => {
    const app = new FakeApp();
    const file = app.add("F/cpi.md", numFm(), body);
    const before = app.read(file.path);
    const k = { provider: "kalshi" as const, id: "KX" };
    await assert.rejects(linkNumeric(app as never, file, { market: k, mkt: undefined }, LINK_AT), /no reading/);
    await assert.rejects(linkNumeric(app as never, file, { market: k, mkt: { edges: [3.65, 3.85], cum: [0, 1] } }, LINK_AT), /no reading/);
    await assert.rejects(linkNumeric(app as never, file, { market: { provider: "manifold", id: "m" }, mkt: cdfOf(CPI) }, LINK_AT), /Manifold questions can't back a number forecast/);
    assert.equal(app.read(file.path), before);
    assert.deepEqual(app.writes, []);
    const yesno = app.add("F/y.md", { type: "forecast", forecast: 0.3, created: "2026-12-01" });
    await assert.rejects(linkNumeric(app as never, yesno, { market: k, mkt: cdfOf(CPI) }), /Not a number or date forecast/);
    const done = app.add("F/d.md", numFm({ status: "resolved", result_value: 3.7 }));
    await assert.rejects(linkNumeric(app as never, done, { market: k, mkt: cdfOf(CPI) }), /this one is resolved/);
    const linked = app.add("F/l.md", numFm({ market: "kalshi:KXB" }));
    await assert.rejects(linkNumeric(app as never, linked, { market: k, mkt: cdfOf(CPI) }), /already linked/);
    const bad = app.add("F/b.md", numFm({ market: "what" }));
    await assert.rejects(linkNumeric(app as never, bad, { market: k, mkt: cdfOf(CPI) }), /can't be read/);
    const undated = app.add("F/u.md", numFm({ history: undefined, created: undefined, updated: undefined }));
    await assert.rejects(linkNumeric(app as never, undated, { market: k, mkt: cdfOf(CPI) }), /no dates/);
  });
});

// ---------- Scoring from the link on ----------

describe("scoring a forecast linked later", () => {
  const hist = [
    "2026-12-01 10:00 · q 3 / 3.4 / 3.6",                                  // yours, far off: no market then
    "2026-12-04 10:00 · q 3 / 3.4 / 3.6 · mkt 3.65:28% 3.85:78%",           // the link point
    "2026-12-07 10:00 · q 3.5 / 3.7 / 3.9 · mkt 3.65:20% 3.85:85%",         // an update after it
  ];
  const linked = (fm: Record<string, unknown> = {}) => num({
    market: "kalshi:KX", linked_at: "2026-12-04 10:00", status: "resolved", result_value: 3.7, resolved_at: "2026-12-10 10:00",
    quantiles: [3.5, 3.7, 3.9], history: hist, ...fm,
  });

  it("compares you with the market only from the link on, and doesn't count the link point as a forecast", () => {
    const f = linked();
    const s = scoreNumeric(f, "time")!;
    const r1 = pointRps(f, f.history[1], { value: 3.7 })!, r2 = pointRps(f, f.history[2], { value: 3.7 })!;
    near(s.you, (r1.you + r2.you) / 2); // three days each since the link
    near(s.market, (r1.market + r2.market) / 2);
    assert.equal(s.points, 2);
    assert.equal(s.marketFrom, at("2026-12-04 10:00"));
    // Your ranges still count over the whole forecast: out for six days, in for three.
    near(s.in80, 1 / 3);
    const latest = scoreNumeric(f, "latest")!;
    near(latest.you, r2.you);
    assert.equal(latest.marketFrom, at("2026-12-04 10:00"));
  });

  it("has no marketFrom when made with its market, or when linked_at matches no point", () => {
    assert.equal(scoreNumeric(num({ market: "kalshi:KX", status: "resolved", result_value: 3.7, history: [hist[1]] }), "time")!.marketFrom, undefined);
    const odd = linked({ linked_at: "2026-12-05 00:00" });
    const s = scoreNumeric(odd, "time")!;
    assert.equal(s.marketFrom, undefined);
    assert.equal(s.points, 3);
  });

  it("knows a late link, and counts it in the summary while keeping it against the market", () => {
    const f = linked({ linked_at: "2026-12-04 10:00", resolved_at: "2026-12-06 10:00", history: hist.slice(0, 2) });
    assert.equal(linkedLateNumeric(f, 7), true);
    assert.equal(linkedLateNumeric(f, 1), false);
    assert.equal(linkedLateNumeric(f, 0), false);
    assert.equal(linkedLateNumeric(linked({ linked_at: undefined }), 7), false);
    assert.equal(linkedLateNumeric(num({ market: "kalshi:KX", linked_at: "2026-12-04 10:00" }), 7), false); // still open
    const s = summarizeNumeric([f, linked()], "time", 3); // linked 2 and 6 days before resolving
    assert.equal(s.linkedLate, 1);
    assert.equal(s.h2hN, 2);
    assert.deepEqual(s.scored.map((x) => x.linkedLate), [true, false]);
    assert.equal(summarizeNumeric([f], "time", 0).linkedLate, 0);
  });

  it("writes a review that says the market counts from the link", () => {
    const two = reviewLines(linked());
    assert.match(two[two.length - 1], /^- Against the market since it was linked on 2026-12-04, averaged over time: you \d\.\d{3} · market \d\.\d{3}\./);
    assert.ok(!two.some((l) => /Averaged over time \(/.test(l)));
    const one = reviewLines(linked({ history: hist.slice(0, 2), quantiles: [3, 3.4, 3.6] }));
    assert.equal(one[one.length - 1], "- Linked to the market on 2026-12-04: the time before doesn't count against it.");
    assert.ok(one.some((l) => /Against the market, last forecast/.test(l)));
  });

  it("counts only your own forecasts in the review of one made with its market", () => {
    const made = num({ market: "kalshi:KX", status: "resolved", result_value: 3.7, resolved_at: "2026-12-10 10:00", quantiles: [3.5, 3.7, 3.9], history: hist.slice(1) });
    assert.match(reviewLines(made).at(-1)!, /^- Averaged over time \(2 forecasts, each counted/);
    const single = num({ market: "kalshi:KX", status: "resolved", result_value: 3.7, history: [hist[1]] });
    assert.ok(!reviewLines(single).some((l) => /Averaged over time|since it was linked/.test(l)));
  });

  it("puts linked_at in the CSV, and leaves the link point out of the updates", () => {
    const t = numericTable([linked(), num({}, )], "time");
    assert.equal(t[0].at(-1), "linked_at");
    assert.deepEqual(t[0], [...NUMERIC_COLUMNS]);
    const row = (i: number) => Object.fromEntries(NUMERIC_COLUMNS.map((c, k) => [c, t[i][k]]));
    const rows = [row(1), row(2)];
    const l = rows.find((r) => r.status === "resolved")!, o = rows.find((r) => r.status === "open")!;
    assert.equal(l.linked_at, "2026-12-04 10:00");
    assert.equal(l.updates, 2);
    assert.equal(o.linked_at, undefined);
    assert.equal(o.updates, 1);
  });
});

// ---------- Reminders ----------

describe("reminders for a forecast linked later", () => {
  const S = { dueSoonDays: 7, staleDays: 30, driftPoints: 10 };
  const now = new Date(at("2026-12-08 12:00"));
  const linked = (h: string[]) => num({ market: "kalshi:KX", linked_at: "2026-12-07 10:00", quantiles: [3.5, 3.7, 3.9], history: h });

  it("doesn't count the link as an update for 'Not updated'", () => {
    const old = linked(["2026-10-01 10:00 · q 3.5 / 3.7 / 3.9", "2026-12-07 10:00 · q 3.5 / 3.7 / 3.9 · mkt 3.45:10% 3.95:80%"]);
    assert.deepEqual(numericAttention([old], {}, {}, S, now).map((i) => i.reasons.map((r) => r.kind)), [["stale"]]);
    const recent = linked(["2026-11-20 10:00 · q 3.5 / 3.7 / 3.9", "2026-12-07 10:00 · q 3.5 / 3.7 / 3.9 · mkt 3.45:10% 3.95:80%"]);
    assert.equal(numericAttention([recent], {}, {}, S, now).length, 0);
  });

  it("flags the market moving since the link", () => {
    const f = linked(["2026-11-20 10:00 · q 3.5 / 3.7 / 3.9", "2026-12-07 10:00 · q 3.5 / 3.7 / 3.9 · mkt 3.45:10% 3.95:80%"]);
    const moved = numericAttention([f], { [f.path]: { p: 0.45, at: at("2026-12-08 09:00") } }, {}, S, now);
    assert.deepEqual(moved[0].reasons.map((r) => r.kind), ["drift"]);
  });
});

// ---------- End to end ----------

describe("linking a forecast to a live event, then resolving it", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  const runWithTimers = async <T>(p: Promise<T>) => {
    for (let i = 0; i < 60; i++) { await new Promise((r) => setImmediate(r)); mock.timers.tick(250); }
    return p;
  };
  const km = (ticker: string, m: Record<string, unknown>) => ({ ticker, yes_bid_dollars: "0.40", yes_ask_dollars: "0.44", ...m });
  const kalshiLadder = (result?: string) => ok({ event: { event_ticker: "KXCPIYOY-26NOV", title: "CPI in November", mutually_exclusive: false }, markets: [
    km("T3.6", { strike_type: "greater", floor_strike: 3.6, yes_sub_title: "Above 3.6%", yes_bid_dollars: "0.70", yes_ask_dollars: "0.74", ...(result ? { result: "yes", expiration_value: result } : {}) }),
    km("T3.8", { strike_type: "greater", floor_strike: 3.8, yes_sub_title: "Above 3.8%", yes_bid_dollars: "0.20", yes_ask_dollars: "0.24", ...(result ? { result: "no", expiration_value: result } : {}) }),
  ] });

  it("reads the event, links, and then resolves from the market with the score counted from the link", async () => {
    const app = new FakeApp();
    const file = app.add("F/cpi.md", numFm({ quantiles: [3.5, 3.7, 3.9], history: ["2026-12-01 10:00 · q 3.5 / 3.7 / 3.9"] }), "## Log\n");
    let settled: string | undefined;
    routes({ "/events/KXCPIYOY-26NOV": () => kalshiLadder(settled) });
    const f = numericForFile(app as never, file)!;
    const src = await runWithTimers(lookupRange({ provider: "kalshi", id: "KXCPIYOY-26NOV" }, KB));
    const c = marketCdf(src, f.step);
    assert.equal(rangeLinkProblem(f, src, c), undefined);
    assert.deepEqual(rangeLinkWarnings(f, src, c as MarketCdf, 7, LINK_AT), []);
    await linkNumeric(app as never, file, { market: src.spec, mkt: c as MarketCdf }, LINK_AT);
    assert.equal(app.fm(file.path).history[1], "2026-12-04 09:30 · q 3.5 / 3.7 / 3.9 · mkt 3.65:28% 3.85:78%");

    settled = "3.7";
    const h = { ...host(app), recordObserved: () => {}, saveState: async () => {}, notifyChanged: () => {} } as never;
    const r = await runWithTimers(checkAllResolutions(h));
    assert.deepEqual(r.resolved, [{ question: "CPI YoY for November?", result: "3.7%", path: "F/cpi.md" }]);
    const done = numericForFile(app as never, file)!;
    const s = scoreNumeric(done, "time")!;
    near(s.market, pointRps(done, done.history[1], { value: 3.7 })!.market);
    assert.equal(s.marketFrom, LINK_AT);
    assert.equal(s.points, 1);
    assert.match(app.body(file.path), /Linked to the market on 2026-12-04: the time before doesn't count against it\./);
  });

  it("links to Polymarket brackets, and writes a five-point forecast's link point", async () => {
    mock.timers.reset();
    const app = new FakeApp();
    const five = numFm({ quantiles: [3.0, 3.2, 3.4, 3.6, 3.8], quantiles_initial: [3.0, 3.2, 3.4, 3.6, 3.8], history: ["2026-12-01 10:00 · q 3 / 3.2 / 3.4 / 3.6 / 3.8"] });
    const file = app.add("F/five.md", five, "## Log\n");
    const pm = (t: string, p: string) => ({ slug: t.replace(/\W+/g, "-"), groupItemTitle: t, active: true, outcomePrices: `["${p}","${(1 - Number(p)).toFixed(2)}"]` });
    routes({ "/events/slug/cpi-dec": ok({ slug: "cpi-dec", title: "CPI in December?", negRisk: true, markets: [
      pm("<3.0%", "0.10"), pm("3.0-3.2%", "0.30"), pm("3.3-3.5%", "0.40"), pm(">3.5%", "0.20"),
    ] }) });
    const f = numericForFile(app as never, file)!;
    const r = await readForLink(f, "polymarket:cpi-dec", KB, LINK_AT);
    assert.equal(r.src.kind, "brackets");
    assert.deepEqual(linkCheck(f, r, true, 7, LINK_AT), { warnings: [] });
    await linkNumeric(app as never, file, { market: r.src.spec, mkt: readCdf(r) }, LINK_AT);
    assert.equal(app.fm(file.path).history[1], "2026-12-04 09:30 · q 3 / 3.2 / 3.4 / 3.6 / 3.8 · mkt 2.95:10% 3.25:40% 3.55:80%");
    const linked = numericForFile(app as never, file)!;
    assert.deepEqual(linked.levels, [0.1, 0.25, 0.5, 0.75, 0.9]);
    assert.equal(numericLinkPoint(linked), 1);
  });

  it("links a forecast without a step (any value) to a ladder", async () => {
    mock.timers.reset();
    const app = new FakeApp();
    const file = app.add("F/c.md", numFm({ value_step: 0, quantiles: [3.5, 3.7, 3.9] }));
    routes({ "/events/KXCPIYOY-26NOV": kalshiLadder() });
    const f = numericForFile(app as never, file)!;
    assert.equal(f.step, 0);
    const r = await readForLink(f, "kalshi:KXCPIYOY-26NOV", KB, LINK_AT);
    // With no step, "above 3.6" starts right at 3.6.
    assert.deepEqual(readCdf(r), { edges: [3.6, 3.8], cum: [0.28, 0.78] });
    await linkNumeric(app as never, file, { market: r.src.spec, mkt: readCdf(r) }, LINK_AT);
    assert.equal(app.fm(file.path).history[1], "2026-12-04 09:30 · q 3.5 / 3.7 / 3.9 · mkt 3.6:28% 3.8:78%");
  });

  it("links a date forecast to a Kalshi 'When will…?' ladder and resolves it when a deadline settles YES", async () => {
    const app = new FakeApp();
    const file = app.add("F/when.md", dateFm({ quantiles: ["2027-06-01", "2028-06-01", "2029-06-01"], history: ["2026-12-01 10:00 · q 2027-06-01 / 2028-06-01 / 2029-06-01"] }), "## Log\n");
    let settled = false;
    routes({ "/events/KXWHEN": () => ok({ event: { event_ticker: "KXWHEN", title: "When will X happen?", mutually_exclusive: false }, markets: [
      km("A", { yes_sub_title: "Before 2028", ...(settled ? { result: "no" } : { yes_bid_dollars: "0.30", yes_ask_dollars: "0.32" }), close_time: "2027-12-31T23:59:00Z" }),
      km("B", { yes_sub_title: "Before 2029", ...(settled ? { result: "yes" } : { yes_bid_dollars: "0.60", yes_ask_dollars: "0.62" }), close_time: "2028-12-31T23:59:00Z" }),
    ] }) });
    const f = numericForFile(app as never, file)!;
    const r = await runWithTimers(readForLink(f, "kalshi:KXWHEN", KB, LINK_AT));
    const c = linkCheck(f, r, true, 7, LINK_AT);
    assert.equal(c.problem, undefined);
    assert.deepEqual(c.warnings.map((w) => w.slice(0, 44)), ["The market's last deadline is Dec 31, 2028, "]); // your 90% date is Jun 1, 2029
    await linkNumeric(app as never, file, { market: r.src.spec, mkt: readCdf(r) }, LINK_AT);
    assert.equal(app.fm(file.path).history[1], "2026-12-04 09:30 · q 2027-06-01 / 2028-06-01 / 2029-06-01 · mkt 2027-12-31:31% 2028-12-31:61%");
    settled = true;
    const h = { ...host(app), recordObserved: () => {}, saveState: async () => {}, notifyChanged: () => {} } as never;
    const res = await runWithTimers(checkAllResolutions(h));
    assert.deepEqual(res.resolved.map((x) => x.result), ["Jan 1 – Dec 31, 2028"]);
    const s = scoreNumeric(numericForFile(app as never, file)!, "time")!;
    assert.equal(s.marketFrom, LINK_AT);
    assert.ok(s.market !== undefined && s.you !== undefined);
  });

  it("reads a Polymarket date ladder and links a date forecast to it", async () => {
    mock.timers.reset();
    const app = new FakeApp();
    const file = app.add("F/gpt6.md", dateFm({ quantiles: ["2031-02-15", "2031-05-01", "2031-10-01"], history: ["2026-12-01 10:00 · q 2031-02-15 / 2031-05-01 / 2031-10-01"] }), "## Log\n");
    const gm = (g: string, m: Record<string, unknown>) => ({ slug: g.replace(/\W+/g, "-"), groupItemTitle: g, question: `X by ${g}?`, active: true, ...m });
    routes({ "/events/slug/x-by": ok({ slug: "x-by", title: "X by...?", negRisk: false, markets: [
      gm("December 31, 2030", { bestBid: "0.20", bestAsk: "0.22" }), gm("June 30, 2031", { bestBid: "0.50", bestAsk: "0.52" }), gm("December 31, 2031", { bestBid: "0.70", bestAsk: "0.72" }),
    ] }) });
    const f = numericForFile(app as never, file)!;
    const src = await lookupDateRange({ provider: "polymarket", id: "x-by" }, KB, LINK_AT);
    const c = marketCdf(src, 1) as MarketCdf;
    assert.equal(rangeLinkProblem(f, src, c), undefined);
    assert.deepEqual(rangeLinkWarnings(f, src, c, 7, LINK_AT), []);
    await linkNumeric(app as never, file, { market: src.spec, mkt: c }, LINK_AT);
    assert.equal(app.fm(file.path).history[1], "2026-12-04 09:30 · q 2031-02-15 / 2031-05-01 / 2031-10-01 · mkt 2030-12-31:21% 2031-06-30:51% 2031-12-31:71%");
    assert.equal(app.fm(file.path).market, "polymarket:x-by");
    void localDay; void DAY;
  });

  it("links 'When will it end?' to a '…continues through …?' ladder and resolves it when it has ended", async () => {
    mock.timers.reset();
    const app = new FakeApp();
    const file = app.add("F/truce.md", dateFm({ question: "When will the truce end?", quantiles: ["2026-12-10", "2027-01-15", "2027-06-01"], history: ["2026-12-01 10:00 · q 2026-12-10 / 2027-01-15 / 2027-06-01"] }), "## Log\n");
    let settled = false;
    const tm = (g: string, bid: string, ask: string, result: "1" | "0", closedTime: string) => ({
      slug: g.replace(/\W+/g, "-"), groupItemTitle: g, question: `Truce continues through ${g}?`, active: true,
      ...(settled ? { closed: true, outcomePrices: `["${result}", "${1 - Number(result)}"]`, closedTime } : { bestBid: bid, bestAsk: ask }),
    });
    routes({ "/events/slug/truce": () => ok({ slug: "truce", title: "Truce continues through...?", negRisk: false, markets: [
      // Still going through Dec 15 (settled two days after it), ended by Dec 31 and Mar 31 (settled on Dec 20, when it ended).
      tm("December 15, 2026", "0.69", "0.71", "1", "2026-12-17 12:00:00+00"),
      tm("December 31, 2026", "0.39", "0.41", "0", "2026-12-20 15:00:00+00"),
      tm("March 31, 2027", "0.19", "0.21", "0", "2026-12-20 15:00:00+00"),
    ] }) });
    const f = numericForFile(app as never, file)!;
    const r = await readForLink(f, "polymarket:truce", KB, LINK_AT);
    assert.equal(r.src.until, true);
    // Read as the chance it has ended by each deadline.
    assert.deepEqual(readCdf(r)?.cum, [0.3, 0.6, 0.8]);
    const c = linkCheck(f, r, true, 7, LINK_AT);
    assert.equal(c.problem, undefined);
    assert.deepEqual(c.warnings.map((w) => w.slice(0, 44)), ["The market's last deadline is Mar 31, 2027, "]);
    await linkNumeric(app as never, file, { market: r.src.spec, mkt: readCdf(r) }, LINK_AT);
    assert.equal(app.fm(file.path).history[1], "2026-12-04 09:30 · q 2026-12-10 / 2027-01-15 / 2027-06-01 · mkt 2026-12-15:30% 2026-12-31:60% 2027-03-31:80%");

    settled = true;
    const h = { ...host(app), recordObserved: () => {}, saveState: async () => {}, notifyChanged: () => {} } as never;
    const res = await checkAllResolutions(h);
    assert.deepEqual(res.resolved.map((x) => x.result), ["Dec 16 – Dec 31, 2026"]);
    const done = numericForFile(app as never, file)!;
    assert.equal(done.status, "resolved");
    const s = scoreNumeric(done, "time")!;
    assert.equal(s.marketFrom, LINK_AT);
    assert.ok(s.market !== undefined && s.you !== undefined);
  });
});
