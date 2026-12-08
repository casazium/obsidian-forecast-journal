import { KB, ok, routes } from "../helpers";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { __setRequestHandler } from "obsidian";
import { apiTime, dayOf, datesIn, etDay, isoOf, localDay } from "../../src/journal/dates";
import {
  DateMarketIn, STALE_DAYS, byDay, confirmedAround, dateMarketEnded, dateQuestion, dateResolution, dateSource, deadlineProblem, describeDates,
  flipUntil, kalshiDeadline, polymarketDateTitle, polymarketDeadline, untilTitle,
} from "../../src/journal/date-markets";
import { lookupDateRange } from "../../src/journal/markets";
import { RangeMarket, RangeSource, marketCdf, marketQuantile } from "../../src/journal/numeric-markets";

afterEach(() => __setRequestHandler(null));

const D = (iso: string) => dayOf(iso)!;
const NOW = Date.parse("2026-12-07T17:00:00Z"); // noon in New York, Dec 7

describe("apiTime and datesIn", () => {
  it("reads Polymarket's closedTime in every shape it comes in", () => {
    assert.equal(apiTime("2026-10-01 19:58:33+00"), Date.parse("2026-10-01T19:58:33Z"));
    assert.equal(apiTime("2026-11-01 06:06:52.154167+00"), Date.parse("2026-11-01T06:06:52.154Z"));
    assert.equal(apiTime("2026-12-07 07:01:40.629111+00"), Date.parse("2026-12-07T07:01:40.629Z"));
    assert.equal(apiTime("2026-10-01T19:58:33Z"), Date.parse("2026-10-01T19:58:33Z"));
    assert.equal(apiTime("2026-09-19T00:37:14.761154Z"), Date.parse("2026-09-19T00:37:14.761Z"));
    assert.equal(apiTime("2026-10-01 19:58:33-05"), Date.parse("2026-10-02T00:58:33Z"));
    assert.equal(apiTime("2026-10-01T19:58"), Date.parse("2026-10-01T19:58:00Z"));
  });

  it("refuses what isn't a time", () => {
    for (const v of [undefined, null, 5, "", "  ", "soon", "2026-13-45 99:99:99+00"]) assert.equal(apiTime(v), undefined, String(v));
  });

  it("finds full dates in a question", () => {
    assert.deepEqual(datesIn("Russia military action against an EU country by September 30, 2026?"), [{ y: 2026, m: 9, d: 30 }]);
    assert.deepEqual(datesIn("Between Jan 1, 2027 and March 3rd 2027?"), [{ y: 2027, m: 1, d: 1 }, { y: 2027, m: 3, d: 3 }]);
    assert.deepEqual(datesIn("Netanyahu out by May 31?"), []);
    assert.deepEqual(datesIn("by February 30, 2027?"), []);
  });
});

describe("polymarketDateTitle", () => {
  it("accepts by / before events", () => {
    for (const t of ["Netanyahu out by...?", "Tesla and SpaceX merger officially announced by...?", "GTA VI released before 2027?", "Will Satoshi move any Bitcoin by...?"]) {
      assert.equal(polymarketDateTitle(t), undefined, t);
    }
  });

  it("accepts '…continues through …?' ladders, read as when it ends", () => {
    for (const t of ["Israel x Iran ceasefire continues through...?", "Will the ceasefire hold until...?", "Will the Iran ceasefire continue through May 20?"]) {
      assert.equal(polymarketDateTitle(t), undefined, t);
    }
  });

  it("refuses other 'still going' titles and titles that don't ask by when", () => {
    assert.match(polymarketDateTitle("Will Maduro still be in power by...?")!, /whether something is still going/);
    assert.match(polymarketDateTitle("Inflation continues to rise by...?")!, /still going/);
    assert.match(polymarketDateTitle("Ceasefire remains?")!, /still going/);
    assert.match(polymarketDateTitle("Fed decision in January?")!, /aren't dates/);
    assert.match(polymarketDateTitle("")!, /aren't dates/);
    // "Last" in a name isn't "lasts through".
    assert.match(polymarketDateTitle("Highest score on Humanity's Last Exam in 2026?")!, /aren't dates/);
  });
});

describe("polymarketDeadline", () => {
  it("takes a full date from the answer", () => {
    assert.equal(polymarketDeadline({ groupItemTitle: "December 31, 2026", question: "Will Satoshi move any Bitcoin in 2026?" }), D("2026-12-31"));
    assert.equal(polymarketDeadline({ groupItemTitle: "December 31, 2026", question: "Tesla and SpaceX merger officially announced by December 31?" }), D("2026-12-31"));
  });

  it("takes a missing year from the question", () => {
    assert.equal(polymarketDeadline({ groupItemTitle: "July 24", question: "US announces end of Iranian blockade by July 24, 2026?" }), D("2026-07-24"));
    assert.equal(polymarketDeadline({ groupItemTitle: "January 31", question: "Next Claude Opus (5.6+) released by January 31, 2027?", createdAt: "2026-12-01T15:43:25.841746Z" }), D("2027-01-31"));
  });

  it("else the first such day on or after the market was created (not the event)", () => {
    // Netanyahu: the event started 2025-07-24, but "July 31" was added on 2026-06-15.
    assert.equal(polymarketDeadline({ groupItemTitle: "July 31", question: "Netanyahu out by July 31?", createdAt: "2026-06-15T18:03:03.623752Z" }), D("2026-07-31"));
    assert.equal(polymarketDeadline({ groupItemTitle: "May 31", question: "Netanyahu out by May 31?", createdAt: "2026-04-27T16:58:21.39828Z" }), D("2026-05-31"));
    // Created after this year's date: next year's.
    assert.equal(polymarketDeadline({ groupItemTitle: "March 31", question: "X by March 31?", createdAt: "2026-05-02T00:00:00Z" }), D("2027-03-31"));
    // Created on the day itself (in New York): that day.
    assert.equal(polymarketDeadline({ groupItemTitle: "March 31", question: "X by March 31?", createdAt: "2026-04-01T02:00:00Z" }), D("2026-03-31"));
    // Feb 29: the next leap year.
    assert.equal(polymarketDeadline({ groupItemTitle: "February 29", question: "X by February 29?", createdAt: "2026-06-01T00:00:00Z" }), D("2028-02-29"));
    // startDate when there's no createdAt.
    assert.equal(polymarketDeadline({ groupItemTitle: "June 30", question: "X?", startDate: "2027-01-05T00:00:00Z" }), D("2027-06-30"));
  });

  it("reads the question when there's no answer label", () => {
    assert.equal(polymarketDeadline({ question: "GPT-6 released by June 30, 2027?" }), D("2027-06-30"));
    assert.equal(polymarketDeadline({ groupItemTitle: "  ", question: "GPT-6 released by June 30, 2027?" }), D("2027-06-30"));
    assert.equal(polymarketDeadline({ question: "GPT-6 released by June?" }), undefined);
    assert.equal(polymarketDeadline({ question: "Between Jan 1, 2027 and March 3, 2027?" }), undefined);
    assert.equal(polymarketDeadline({}), undefined);
  });

  it("refuses answers that aren't days", () => {
    for (const g of ["January 2027 Meeting", "Week 10", "November 4, 12:59 AM", "$3,000", "2027", "December 2026", "Yes", "the 2027-28 season"]) {
      assert.equal(polymarketDeadline({ groupItemTitle: g, question: `X by ${g}?`, createdAt: "2026-01-01T00:00:00Z" }), undefined, g);
    }
  });

  it("can't place a day without a year or a creation time", () => {
    assert.equal(polymarketDeadline({ groupItemTitle: "July 31", question: "X by July 31?" }), undefined);
    assert.equal(polymarketDeadline({ groupItemTitle: "July 31", question: "X by July 31?", createdAt: "garbage" }), undefined);
  });
});

describe("kalshiDeadline", () => {
  it("reads 'Before' as the day before", () => {
    assert.equal(kalshiDeadline("Before Jan 1, 2029"), D("2028-12-31"));
    assert.equal(kalshiDeadline("Before January 1, 2029"), D("2028-12-31"));
    assert.equal(kalshiDeadline("Before Nov 13, 2026"), D("2026-11-12"));
    assert.equal(kalshiDeadline("Before 2028"), D("2027-12-31"));
    assert.equal(kalshiDeadline("Before Oct 2026"), D("2026-09-30"));
    assert.equal(kalshiDeadline("before mar 1, 2028"), D("2028-02-29")); // a leap year
  });

  it("reads 'By' as through that day, month or year", () => {
    assert.equal(kalshiDeadline("By 2030"), D("2030-12-31"));
    assert.equal(kalshiDeadline("By Jun 30, 2027"), D("2027-06-30"));
    assert.equal(kalshiDeadline("By June 2027"), D("2027-06-30"));
  });

  it("takes a missing year from the nearest close", () => {
    assert.equal(kalshiDeadline("Before Jan 1", "2028-01-01T04:59:00Z"), D("2027-12-31"));
    assert.equal(kalshiDeadline("Before Jul 1", "2027-07-07T14:00:00Z"), D("2027-06-30"));
    assert.equal(kalshiDeadline("Before Jan 1", undefined), undefined);
    assert.equal(kalshiDeadline("Before Jan", "2028-01-01T04:59:00Z"), undefined);
  });

  it("refuses anything that isn't a deadline", () => {
    for (const s of ["Before the 2027-28 season", "Before the 2027 season", "At least $100", "Between 2027 and 2028?", "2028", "", "Before", "Before soon",
      "Harry Kane to sign with a Pro Football team before 2027"]) {
      assert.equal(kalshiDeadline(s, "2028-01-01T00:00:00Z"), undefined, s);
    }
  });
});

describe("deadlineProblem", () => {
  it("wants every market dated, once each", () => {
    assert.equal(deadlineProblem([1, 2, 3], "Polymarket"), undefined);
    assert.match(deadlineProblem([], "Kalshi")!, /no markets/);
    assert.match(deadlineProblem([1, undefined], "Polymarket")!, /Not every market/);
    assert.match(deadlineProblem([1, 1], "Polymarket")!, /same deadline/);
  });
});

// ---------- The ladder ----------

const mk = (id: string, deadline: string, state: RangeMarket["state"], p?: number, closedAt?: string) =>
  ({ id, name: id, deadline: D(deadline), state, ...(p !== undefined ? { p } : {}), ...(closedAt ? { closedAt: Date.parse(closedAt) } : {}) });
const BASE = { spec: { provider: "polymarket" as const, id: "x" }, title: "X by…?" };

describe("dateSource", () => {
  it("sorts by deadline and reads the open deadlines as the market's CDF", () => {
    const src = dateSource(BASE, [
      mk("dec", "2027-12-31", "open", 0.435), mk("sep", "2026-09-30", "no", undefined, "2026-10-01T06:15:26Z"),
      mk("jan", "2027-01-31", "open", 0.095), mk("jun", "2027-06-30", "open", 0.31), mk("dec26", "2026-12-31", "open", 0.077),
    ], D("2026-12-07"), D("2026-12-07"));
    assert.deepEqual(src.markets.map((m) => m.id), ["sep", "dec26", "jan", "jun", "dec"]);
    assert.equal(src.kind, "ladder");
    assert.equal(src.step, 1);
    assert.deepEqual(src.dates, { today: D("2026-12-07") });
    assert.equal(src.markets[0].closedAt, Date.parse("2026-10-01T06:15:26Z"));
    const c = marketCdf(src, 1);
    assert.ok(typeof c !== "string");
    assert.deepEqual(c.edges, ["2026-12-31", "2027-01-31", "2027-06-30", "2027-12-31"].map((x) => D(x) + 0.5));
    assert.deepEqual(c.cum, [0.077, 0.095, 0.31, 0.435]);
    assert.equal(c.lo, D("2026-12-07") - 0.5);
    assert.equal(c.openTop, true);
    // The market's median is past its last deadline.
    assert.equal(marketQuantile(c, 0.5), Infinity);
  });

  it("makes the prices non-decreasing, and reads one deadline", () => {
    const src = dateSource(BASE, [mk("a", "2027-01-31", "open", 0.3), mk("b", "2027-03-31", "open", 0.2)], D("2026-12-07"), D("2026-12-07"));
    const c = marketCdf(src, 1);
    assert.ok(typeof c !== "string");
    assert.deepEqual(c.cum, [0.25, 0.25]);
    const one = marketCdf(dateSource(BASE, [mk("a", "2027-01-31", "open", 0.3)], D("2026-12-07"), D("2026-12-07")), 1);
    assert.ok(typeof one !== "string");
    assert.deepEqual(one.edges, [D("2027-01-31") + 0.5]);
  });

  it("keeps a deadline that's passed but not settled out of the reading, then drops it as stale", () => {
    const ms = [mk("dec6", "2026-12-06", "open", 0.02), mk("dec13", "2026-12-13", "open", 0.4), mk("nov1", "2026-11-01", "open", 0.5), mk("nov29", "2026-11-29", "open", 0.5)];
    const src = dateSource(BASE, ms, D("2026-12-07"), D("2026-12-07"));
    // Nov 1 and Nov 29 (more than STALE_DAYS past) are dropped; Dec 6 (yesterday) waits for its answer.
    assert.equal(STALE_DAYS, 7);
    assert.deepEqual(src.dropped, ["nov1", "nov29"]);
    assert.deepEqual(src.markets.map((m) => m.id), ["dec6", "dec13"]);
    assert.equal(src.markets[0].state, "open");
    assert.equal(src.markets[0].p, undefined);
    const c = marketCdf(src, 1);
    assert.ok(typeof c !== "string");
    assert.deepEqual(c.edges, [D("2026-12-13") + 0.5]);
    // Exactly STALE_DAYS past still waits.
    assert.equal(dateSource(BASE, [mk("a", "2026-11-30", "open", 0.5)], D("2026-12-07"), D("2026-12-07")).dropped, undefined);
  });

  it("drops every unsettled market once the event has closed", () => {
    const src = dateSource(BASE, [mk("a", "2027-01-31", "open", 0.6), mk("b", "2026-10-31", "no")], D("2026-12-07"), D("2026-12-07"), true);
    assert.deepEqual(src.dropped, ["a"]);
    assert.deepEqual(src.markets.map((m) => m.id), ["b"]);
  });

  it("refuses a reading with nothing trading", () => {
    const src = dateSource(BASE, [mk("a", "2026-10-31", "no")], D("2026-12-07"), D("2026-12-07"));
    assert.match(marketCdf(src, 1) as string, /None of this event's deadlines/);
  });

  it("starts the reading at today even when New York is a day behind", () => {
    // Auckland on Dec 8 while it's still Dec 7 in New York: the Dec 7 deadline is still trading.
    const src = dateSource(BASE, [mk("a", "2026-12-07", "open", 0.1), mk("b", "2026-12-31", "open", 0.5)], D("2026-12-07"), D("2026-12-08"));
    const c = marketCdf(src, 1);
    assert.ok(typeof c !== "string");
    assert.ok(c.lo! < c.edges[0]);
    assert.equal(c.lo, D("2026-12-07") + 0.5 - 1);
  });
});

describe("dateResolution", () => {
  // Read on Dec 15, 2026: open markets with later deadlines are still trading.
  const src = (...ms: ReturnType<typeof mk>[]): RangeSource => dateSource(BASE, ms, D("2026-12-15"), D("2026-12-15"));

  it("pins the day between the last NO and the first YES", () => {
    // Kalshi Jensen Huang: Before Nov 12 no (by Nov 11), Before Nov 13 yes (by Nov 12).
    assert.deepEqual(dateResolution(src(mk("a", "2026-11-11", "no"), mk("b", "2026-11-12", "yes"), mk("c", "2026-12-31", "yes"))), { value: D("2026-11-12") });
  });

  it("gives a window when the deadlines are apart", () => {
    assert.deepEqual(dateResolution(src(mk("a", "2026-12-31", "no"), mk("b", "2027-03-31", "yes"), mk("c", "2027-06-30", "open", 0.99))),
      { lo: D("2027-01-01"), hi: D("2027-03-31") });
  });

  it("gives 'by' the first deadline when it's YES", () => {
    assert.deepEqual(dateResolution(src(mk("a", "2026-12-31", "yes"), mk("b", "2027-03-31", "yes"))), { hi: D("2026-12-31") });
  });

  it("waits while an earlier deadline is still open", () => {
    assert.equal(dateResolution(src(mk("a", "2026-12-31", "open", 0.5), mk("b", "2027-03-31", "yes"))), null);
    assert.equal(dateResolution(src(mk("a", "2026-12-31", "open", 0.5), mk("b", "2027-03-31", "open", 0.5))), null);
  });

  it("isn't blocked by a stale market that was dropped", () => {
    const s = dateSource(BASE, [mk("a", "2026-12-31", "no"), mk("stale", "2027-02-28", "open", 0.5), mk("b", "2027-03-31", "yes")], D("2027-06-01"), D("2027-06-01"));
    assert.deepEqual(s.dropped, ["stale"]);
    assert.deepEqual(dateResolution(s), { lo: D("2027-01-01"), hi: D("2027-03-31") });
  });

  it("skips voided markets, and is void when they all are", () => {
    assert.deepEqual(dateResolution(src(mk("a", "2026-12-31", "void"), mk("b", "2027-03-31", "yes"))), { hi: D("2027-03-31") });
    assert.deepEqual(dateResolution(src(mk("a", "2026-12-31", "void"), mk("b", "2027-03-31", "void"))), { void: true });
  });

  it("leaves 'every deadline NO' to you", () => {
    const s = src(mk("a", "2026-12-31", "no"), mk("b", "2027-03-31", "no"));
    assert.equal(dateResolution(s), null);
    assert.equal(dateMarketEnded(s), D("2027-03-31"));
  });

  it("refuses settlements that disagree", () => {
    assert.equal(dateResolution(src(mk("a", "2026-12-31", "yes"), mk("b", "2027-03-31", "no"))), null);
  });

  it("doesn't trust a NO that settled before its own deadline", () => {
    // Reppo: markets for 2027 deadlines settled NO in mid-2026.
    const early = src(mk("a", "2027-03-31", "no", undefined, "2026-06-11T12:00:00Z"), mk("b", "2027-06-30", "yes", undefined, "2027-05-02T12:00:00Z"));
    assert.equal(dateResolution(early), null);
    // On time (the morning after, New York time) is fine.
    const onTime = src(mk("a", "2027-03-31", "no", undefined, "2027-04-01T06:00:00Z"), mk("b", "2027-06-30", "yes", undefined, "2027-05-02T12:00:00Z"));
    assert.deepEqual(dateResolution(onTime), { lo: D("2027-04-01"), hi: D("2027-06-30") });
  });

  it("has nothing to say with no markets", () => {
    assert.equal(dateResolution({ ...src(), markets: [] }), null);
    assert.equal(dateMarketEnded({ ...src(), markets: [] }), undefined);
  });

  it("dateMarketEnded needs every deadline NO", () => {
    assert.equal(dateMarketEnded(src(mk("a", "2026-12-31", "no"), mk("b", "2027-03-31", "open", 0.1))), undefined);
    assert.equal(dateMarketEnded(src(mk("a", "2026-12-31", "no"), mk("b", "2027-03-31", "yes"))), undefined);
    assert.equal(dateMarketEnded(src(mk("a", "2026-12-31", "no"), mk("b", "2027-03-31", "void"))), D("2026-12-31"));
  });

  it("confirmedAround is the New York day the first YES closed", () => {
    const s = src(mk("a", "2026-12-31", "no"), mk("b", "2027-03-31", "yes", undefined, "2027-02-12T03:00:00Z"), mk("c", "2027-06-30", "yes", undefined, "2027-02-12T03:01:00Z"));
    assert.equal(confirmedAround(s), D("2027-02-11")); // 22:00 on Feb 11 in New York
    assert.equal(confirmedAround(src(mk("a", "2026-12-31", "yes"))), undefined);
  });

  it("byDay is an inclusive deadline", () => {
    assert.deepEqual(byDay(5), { hi: 5, hiIncl: true, loIncl: false });
  });
});

// ---------- Reading events ----------

const gm = (m: Record<string, unknown>) => ({ slug: String(m.groupItemTitle ?? m.question).toLowerCase().replace(/\W+/g, "-"), active: true, closed: false, outcomes: '["Yes","No"]', ...m });

describe("lookupDateRange: Polymarket", () => {
  it("reads a by-ladder, with closed and settled deadlines", async () => {
    routes({
      "/events/slug/tesla-spacex": ok({
        slug: "tesla-spacex", title: "Tesla and SpaceX merger officially announced by...?", negRisk: false, endDate: "2028-01-01T04:59:00Z",
        markets: [
          gm({ groupItemTitle: "December 31, 2026", question: "Tesla and SpaceX merger officially announced by December 31?", bestBid: "0.071", bestAsk: "0.083", createdAt: "2026-05-13T18:29:45Z" }),
          gm({ groupItemTitle: "September 30, 2026", question: "…by September 30?", closed: true, closedTime: "2026-10-01 06:15:26+00", outcomePrices: '["0", "1"]' }),
          gm({ groupItemTitle: "December 31, 2027", question: "…by December 31, 2027?", bestBid: "0.43", bestAsk: "0.44" }),
          gm({ groupItemTitle: "June 30, 2027", question: "…by June 30, 2027?", bestBid: "0.30", bestAsk: "0.32" }),
          gm({ groupItemTitle: "Old", question: "archived", archived: true }),
        ],
      }),
    });
    const src = await lookupDateRange({ provider: "polymarket", id: "tesla-spacex" }, KB, NOW);
    assert.equal(src.title, "Tesla and SpaceX merger officially announced by...?");
    assert.equal(src.url, "https://polymarket.com/event/tesla-spacex");
    assert.equal(src.endDate, "2027-12-31");
    assert.deepEqual(src.markets.map((m) => isoOf(m.iv.hi!)), ["2026-09-30", "2026-12-31", "2027-06-30", "2027-12-31"]);
    assert.deepEqual(src.markets.map((m) => m.state), ["no", "open", "open", "open"]);
    assert.equal(src.markets[0].closedAt, Date.parse("2026-10-01T06:15:26Z"));
    assert.equal(src.markets[1].p, 0.077);
    assert.equal(src.markets[0].p, undefined);
    assert.equal(src.markets[1].name, "December 31, 2026");
    assert.deepEqual(src.dates, { today: localDay(NOW) }); // your own date: Dec 8 already in Auckland
  });

  it("infers years, out of order (Netanyahu)", async () => {
    routes({
      "/events/slug/netanyahu": ok({
        slug: "netanyahu", title: "Netanyahu out by...?", negRisk: false,
        markets: [
          gm({ groupItemTitle: "May 31", question: "Netanyahu out by May 31?", createdAt: "2026-04-27T16:58:21.39828Z", closed: true, closedTime: "2026-06-01 06:31:27+00", outcomePrices: '["0", "1"]' }),
          gm({ groupItemTitle: "July 31", question: "Netanyahu out by July 31?", createdAt: "2026-06-15T18:03:03.623752Z", closed: true, closedTime: "2026-08-01 06:03:00+00", outcomePrices: '["0", "1"]' }),
          gm({ groupItemTitle: "December 31, 2026", question: "Netanyahu out by end of 2026?", createdAt: "2025-07-24T23:11:20Z", bestBid: "0.11", bestAsk: "0.12" }),
          gm({ groupItemTitle: "December 13, 2026", question: "Netanyahu out by December 13, 2026?", bestBid: "0.39", bestAsk: "0.40" }),
        ],
      }),
    });
    const src = await lookupDateRange({ provider: "polymarket", id: "netanyahu" }, KB, NOW);
    assert.deepEqual(src.markets.map((m) => isoOf(m.iv.hi!)), ["2026-05-31", "2026-07-31", "2026-12-13", "2026-12-31"]);
  });

  it("refuses multiple-choice, survival, non-date and duplicate events", async () => {
    const ev = (e: Record<string, unknown>) => routes({ "/events/slug/e": ok({ slug: "e", title: "X by...?", negRisk: false, markets: [], ...e }) });
    const look = () => lookupDateRange({ provider: "polymarket", id: "e" }, KB, NOW);
    ev({ negRisk: true });
    await assert.rejects(look(), /Only one market/);
    ev({ title: "Will Maduro still be in power by...?", markets: [gm({ groupItemTitle: "December 31, 2026", question: "…by December 31, 2026?" })] });
    await assert.rejects(look(), /still going/);
    ev({ title: "What will Gold (GC) hit__ by end of December?", markets: [gm({ groupItemTitle: "$3,000", question: "Will Gold hit $3,000 by December 31, 2026?" })] });
    await assert.rejects(look(), /Not every market/);
    ev({ title: "Fed rate cut by...?", markets: [gm({ groupItemTitle: "January 2027 Meeting", question: "Fed cut by January 2027 meeting?" })] });
    await assert.rejects(look(), /Not every market/);
    ev({ markets: [gm({ groupItemTitle: "December 31, 2026", question: "a" }), gm({ groupItemTitle: "Dec 31, 2026", question: "b", slug: "b" })] });
    await assert.rejects(look(), /same deadline/);
    ev({ markets: [] });
    await assert.rejects(look(), /no markets/);
  });

  it("refuses Manifold", async () => {
    await assert.rejects(lookupDateRange({ provider: "manifold", id: "x" }, KB, NOW), /Manifold/);
  });
});

describe("'…continues through …?' ladders", () => {
  it("knows them by a verb of lasting followed by through / until / past", () => {
    for (const t of [
      "Israel x Iran ceasefire continues through...?", "Will the Iran ceasefire continue through May 20?", "US-Iran effective ceasefire continues through...?",
      "Will the ceasefire hold until...?", "Truce holds through...?", "Government remains in office until...?", "Ceasefire remains in place through...?",
      "Starmer stays until...?", "Shutdown lasts beyond...?", "Coalition survives past...?", "Deal stays in effect till...?", "CONTINUES THROUGH...?",
    ]) assert.equal(untilTitle(t), true, t);
    for (const t of [
      "Netanyahu out by...?", "Highest score on Humanity's Last Exam in 2026?", "Will Maduro still be in power by...?", "Inflation continues to rise by...?",
      "Bitcoin above $100k through...?", "Ceasefire through...?", "Will the truce last?", "", "Discontinued through 2027?",
    ]) assert.equal(untilTitle(t), false, t);
  });

  it("asks when it ends, from what comes before the verb", () => {
    assert.equal(dateQuestion("Israel x Iran ceasefire continues through...?", true), "When will Israel x Iran ceasefire end?");
    assert.equal(dateQuestion("Will the Iran ceasefire continue through May 20?", true), "When will the Iran ceasefire end?");
    assert.equal(dateQuestion("  will the truce hold until...?", true), "When will the truce end?");
    assert.equal(dateQuestion("Ceasefire remains in place through...?", true), "When will Ceasefire end?");
    // Nothing before the verb, or not such a ladder: the title as it is.
    assert.equal(dateQuestion("Continues through...?", true), "Continues through...?");
    assert.equal(dateQuestion("Netanyahu out by...?", false), "Netanyahu out by...?");
    assert.equal(dateQuestion("Ceasefire continues through...?", false), "Ceasefire continues through...?");
  });

  it("reads each market the other way round: ended by its day", () => {
    const m: DateMarketIn = { id: "a", name: "July 18", deadline: D("2026-07-18"), state: "open", p: 0.685, closedAt: 5 };
    assert.deepEqual(flipUntil(m), { ...m, p: 0.315 });
    assert.equal(flipUntil({ ...m, p: 0.34 }).p, 0.66);
    assert.equal(flipUntil({ ...m, p: 0 }).p, 1);
    assert.equal(flipUntil({ ...m, p: 1 }).p, 0);
    assert.deepEqual([flipUntil({ ...m, state: "yes", p: undefined }).state, flipUntil({ ...m, state: "no", p: undefined }).state, flipUntil({ ...m, state: "void", p: undefined }).state], ["no", "yes", "void"]);
    const settled = flipUntil({ id: "b", name: "x", deadline: 1, state: "yes" });
    assert.ok(!("p" in settled));
    assert.equal(settled.state, "no");
  });

  // US x Iran on Dec 7: 97.2% still going through Dec 3 (settled since), 87.5% through Dec 7, 68.5% through Dec 15, …
  const usIran = (extra: Record<string, unknown>[] = []) => ok({
    slug: "us-iran", title: "US-Iran effective ceasefire continues through...?", negRisk: false, createdAt: "2026-11-30T18:00:00Z",
    markets: [
      gm({ groupItemTitle: "December 15, 2026", question: "US x Iran effective ceasefire continues through December 15, 2026?", outcomePrices: '["0.685", "0.315"]' }),
      gm({ groupItemTitle: "December 31, 2026", question: "…through December 31, 2026?", outcomePrices: '["0.34", "0.66"]' }),
      gm({ groupItemTitle: "January 31, 2027", question: "…through January 31, 2027?", outcomePrices: '["0.23", "0.77"]' }),
      gm({ groupItemTitle: "December 7, 2026", question: "…through December 7, 2026?", outcomePrices: '["0.875", "0.125"]' }),
      gm({ groupItemTitle: "December 3, 2026", question: "…through December 3, 2026?", closed: true, closedTime: "2026-12-06 22:00:00+00", outcomePrices: '["1", "0"]' }),
      ...extra,
    ],
  });

  it("reads an open one as the chance it has ended by each deadline", async () => {
    routes({ "/events/slug/us-iran": usIran() });
    const src = await lookupDateRange({ provider: "polymarket", id: "us-iran" }, KB, NOW);
    assert.equal(src.until, true);
    assert.equal(src.title, "US-Iran effective ceasefire continues through...?");
    assert.deepEqual(src.markets.map((m) => [isoOf(m.iv.hi!), m.state, m.p]), [
      ["2026-12-03", "no", undefined], ["2026-12-07", "open", 0.125], ["2026-12-15", "open", 0.315], ["2026-12-31", "open", 0.66], ["2027-01-31", "open", 0.77],
    ]);
    const c = marketCdf(src, 1);
    assert.ok(typeof c !== "string");
    assert.deepEqual(c.cum, [0.125, 0.315, 0.66, 0.77]);
    assert.equal(c.openTop, true);
    assert.equal(isoOf(Math.round(marketQuantile(c, 0.5))), "2026-12-24"); // 50% lies 54% of the way from Dec 15 (31.5%) to Dec 31 (66%)
    assert.match(describeDates(src), /^Polymarket event: US-Iran effective ceasefire continues through\.\.\.\? · 4 deadlines trading · last deadline Jan 31, 2027 · read as when it ends/);
    assert.equal(dateResolution(src), null);
    assert.equal(dateMarketEnded(src), undefined);
  });

  it("leaves by-ladders as they were", async () => {
    routes({ "/events/slug/by": ok({ slug: "by", title: "X by...?", negRisk: false, markets: [gm({ groupItemTitle: "December 31, 2026", question: "X by December 31, 2026?", outcomePrices: '["0.2", "0.8"]' })] }) });
    const src = await lookupDateRange({ provider: "polymarket", id: "by" }, KB, NOW);
    assert.ok(!("until" in src));
    assert.equal(src.markets[0].p, 0.2);
    assert.ok(!/when it ends/.test(describeDates(src)));
  });

  // The Iran ceasefire in May 2026: still going through May 24 (settled after its day), ended by May 27 (settled
  // NO on May 26, before its day: it had ended).
  const iran = (over: Record<string, Record<string, unknown>> = {}) => ok({
    slug: "iran", title: "Iran ceasefire continues through...?", negRisk: false, closed: true,
    markets: [
      ["May 20", '["1", "0"]', "2026-05-22 06:17:41+00"], ["May 21", '["1", "0"]', "2026-05-23 06:12:15+00"], ["May 22", '["1", "0"]', "2026-05-24 06:11:51+00"],
      ["May 24", '["1", "0"]', "2026-06-02 01:46:36+00"], ["May 27", '["0", "1"]', "2026-05-26 01:34:10+00"], ["May 31", '["0", "1"]', "2026-05-26 01:30:40+00"],
      ["June 7", '["0", "1"]', "2026-05-26 01:30:40+00"],
    ].map(([g, prices, closedTime]) => gm({
      groupItemTitle: g, question: `Will the Iran ceasefire continue through ${g}?`, closed: true, outcomePrices: prices, closedTime, createdAt: "2026-05-15T12:00:00Z", ...over[g],
    })),
  });

  it("resolves to the window between the last day it was still going and the first day it had ended", async () => {
    routes({ "/events/slug/iran": iran() });
    const src = await lookupDateRange({ provider: "polymarket", id: "iran" }, KB, NOW);
    assert.deepEqual(src.markets.map((m) => m.state), ["no", "no", "no", "no", "yes", "yes", "yes"]);
    assert.deepEqual(dateResolution(src), { lo: D("2026-05-25"), hi: D("2026-05-27") });
    // Its "ended" markets closed when the end was confirmed.
    assert.equal(confirmedAround(src), etDay(Date.parse("2026-05-26T01:30:40Z")));
    assert.equal(isoOf(confirmedAround(src)!), "2026-05-25");
  });

  it("pins the day when the last day still going is the day before the first ended", async () => {
    routes({ "/events/slug/iran": iran({ "May 27": { groupItemTitle: "May 25", question: "Will the Iran ceasefire continue through May 25?" } }) });
    assert.deepEqual(dateResolution(await lookupDateRange({ provider: "polymarket", id: "iran" }, KB, NOW)), { value: D("2026-05-25") });
  });

  it("doesn't resolve when the settlements disagree, or a 'still going' one settled before its own day", async () => {
    // Still going through June 7 after it had ended by May 27: contradictory.
    routes({ "/events/slug/iran": iran({ "June 7": { outcomePrices: '["1", "0"]', closedTime: "2026-06-09 00:00:00+00" } }) });
    assert.equal(dateResolution(await lookupDateRange({ provider: "polymarket", id: "iran" }, KB, NOW)), null);
    // "Still going through May 24" settled on May 20: closed early, so the bound isn't trusted.
    routes({ "/events/slug/iran": iran({ "May 24": { closedTime: "2026-05-20 12:00:00+00" } }) });
    assert.equal(dateResolution(await lookupDateRange({ provider: "polymarket", id: "iran" }, KB, NOW)), null);
  });

  it("says the market ended when it was still going through every deadline", async () => {
    const allYes = ok({
      slug: "held", title: "Truce holds through...?", negRisk: false, closed: true,
      markets: ["May 20", "May 31"].map((g, i) => gm({ groupItemTitle: `${g}, 2026`, question: `Truce holds through ${g}, 2026?`, closed: true, outcomePrices: '["1", "0"]', closedTime: `2026-06-0${i + 1} 00:00:00+00` })),
    });
    routes({ "/events/slug/held": allYes });
    const src = await lookupDateRange({ provider: "polymarket", id: "held" }, KB, NOW);
    assert.equal(dateResolution(src), null);
    assert.equal(dateMarketEnded(src), D("2026-05-31"));
  });

  it("is void when every market was voided", async () => {
    routes({ "/events/slug/iran": iran(Object.fromEntries(["May 20", "May 21", "May 22", "May 24", "May 27", "May 31", "June 7"].map((g) => [g, { outcomePrices: '["0.5", "0.5"]' }]))) });
    assert.deepEqual(dateResolution(await lookupDateRange({ provider: "polymarket", id: "iran" }, KB, NOW)), { void: true });
  });
});

describe("lookupDateRange: Kalshi", () => {
  const kev = (markets: Record<string, unknown>[], event: Record<string, unknown> = {}) =>
    routes({ "/events/KXGTA7": ok({ event: { event_ticker: "KXGTA7", title: "Grand Theft Auto VII · Release Date", mutually_exclusive: false, ...event }, markets }) });

  it("reads 'Before' markets as deadlines the day before", async () => {
    kev([
      { ticker: "KXGTA7-29JAN01", yes_sub_title: "Before Jan 1, 2029", yes_bid_dollars: "0.06", yes_ask_dollars: "0.14", last_price_dollars: "0.00", close_time: "2029-01-01T04:59:00Z" },
      { ticker: "KXGTA7-28JAN01", yes_sub_title: "Before Jan 1, 2028", yes_bid_dollars: "0.01", yes_ask_dollars: "0.05", last_price_dollars: "0.01", close_time: "2028-01-01T04:59:00Z" },
      { ticker: "KXGTA7-26NOV01", yes_sub_title: "Before Nov 1, 2026", result: "no", status: "finalized" },
    ]);
    const src = await lookupDateRange({ provider: "kalshi", id: "KXGTA7" }, KB, NOW);
    assert.equal(src.title, "Grand Theft Auto VII · Release Date");
    assert.equal(src.spec.id, "KXGTA7");
    assert.deepEqual(src.markets.map((m) => isoOf(m.iv.hi!)), ["2026-10-31", "2027-12-31", "2028-12-31"]);
    assert.deepEqual(src.markets.map((m) => m.state), ["no", "open", "open"]);
    assert.ok(Math.abs(src.markets[1].p! - 0.03) < 1e-12); // the midpoint of a tight spread
    assert.equal(src.endDate, "2028-12-31");
    assert.equal(src.value, undefined); // never a number result
  });

  it("refuses mutually exclusive events and season deadlines", async () => {
    kev([{ ticker: "A", yes_sub_title: "Before Jan 1, 2029" }], { mutually_exclusive: true });
    await assert.rejects(lookupDateRange({ provider: "kalshi", id: "KXGTA7" }, KB, NOW), /Only one market/);
    kev([{ ticker: "A", yes_sub_title: "Before the 2027-28 season" }, { ticker: "B", yes_sub_title: "Before Jan 1, 2029" }]);
    await assert.rejects(lookupDateRange({ provider: "kalshi", id: "KXGTA7" }, KB, NOW), /Not every market/);
  });
});

describe("lookupDateRange: fallbacks", () => {
  it("names a market by its question when it has no answer label, and a Kalshi event by its ticker without a title", async () => {
    routes({
      "/events/slug/q": ok({ slug: "q", title: "GPT-6 by...?", negRisk: false, markets: [{ slug: "m1", question: "GPT-6 released by June 30, 2027?", active: true }] }),
      "/events/KXNOTITLE": ok({ event: { event_ticker: "KXNOTITLE", mutually_exclusive: false }, markets: [{ ticker: "A", yes_sub_title: "Before 2031" }] }),
    });
    const pm = await lookupDateRange({ provider: "polymarket", id: "q" }, KB, NOW);
    assert.equal(pm.markets[0].name, "GPT-6 released by June 30, 2027?");
    assert.equal(pm.markets[0].iv.hi, D("2027-06-30"));
    const k = await lookupDateRange({ provider: "kalshi", id: "KXNOTITLE" }, KB, NOW);
    assert.equal(k.title, "KXNOTITLE");
    assert.equal(k.markets[0].iv.hi, D("2030-12-31"));
  });

  it("refuses an untitled Polymarket event and a Kalshi market without a subtitle", async () => {
    routes({
      "/events/slug/untitled": ok({ slug: "untitled", negRisk: false, markets: [] }),
      "/events/KXNOSUB": ok({ event: { event_ticker: "KXNOSUB", mutually_exclusive: false }, markets: [{ ticker: "A" }] }),
    });
    await assert.rejects(lookupDateRange({ provider: "polymarket", id: "untitled" }, KB, NOW), /aren't dates/);
    await assert.rejects(lookupDateRange({ provider: "kalshi", id: "KXNOSUB" }, KB, NOW), /Not every market/);
  });
});
