import { FakeApp, host, ok, routes } from "../helpers";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Notice, __setRequestHandler } from "obsidian";
import { dayOf } from "../../src/journal/dates";
import { InlineRangeDraft, parseInline } from "../../src/journal/inline-parse";
import { draftRangeText, saveAllDrafts, saveDraft } from "../../src/journal/inline";
import { numericForFile } from "../../src/journal/numeric-store";

const D = (iso: string) => dayOf(iso)!;
const range = (raw: string, today?: number) => {
  const r = parseInline(raw, today);
  assert.equal(r?.kind, "range", `${raw} → ${JSON.stringify(r)}`);
  return r as InlineRangeDraft;
};
const error = (raw: string, today?: number) => {
  const r = parseInline(raw, today);
  assert.equal(r?.kind, "error", `${raw} → ${JSON.stringify(r)}`);
  return (r as { message: string }).message;
};

describe("inline number forecasts (parseInline)", () => {
  it("reads three points and the question", () => {
    assert.deepEqual(parseInline("fc 3.1 / 3.4 / 3.8 What will CPI be in December?"), {
      kind: "range", dates: false, qs: [3.1, 3.4, 3.8], question: "What will CPI be in December?",
    });
    assert.deepEqual(range("fc 3.1/3.4/3.8 Q?").qs, [3.1, 3.4, 3.8]); // no spaces
    assert.deepEqual(range("FC   1 /  2   / 3   Q?").qs, [1, 2, 3]);
  });

  it("reads five points (with the 25% and 75% points)", () => {
    assert.deepEqual(range("fc 1 / 2 / 3 / 4 / 5 Q?").qs, [1, 2, 3, 4, 5]);
  });

  it("reads numbers as the number form does: signs, grouping, $, suffixes and units", () => {
    assert.deepEqual(range("fc -2 / 0 / 2.5 Q?").qs, [-2, 0, 2.5]);
    assert.deepEqual(range("fc 1,200 / 1,500 / 2,000 Q?").qs, [1200, 1500, 2000]);
    assert.deepEqual(range("fc $90 / $100 / $120 Q?").qs, [90, 100, 120]);
    assert.deepEqual(range("fc 150k / 200k / 1.2m Q?").qs, [150000, 200000, 1200000]);
    assert.deepEqual(range("fc 3% / 3.5% / 4% Q?").qs, [3, 3.5, 4]);
    assert.deepEqual(range("fc .5 / .75 / 1 Q?").qs, [0.5, 0.75, 1]);
  });

  it("reads the market, resolve date, topic, unit, step and bounds, in any order", () => {
    assert.deepEqual(
      parseInline("fc 3.1 / 3.4 / 3.8 What will CPI be? | #Econ | step 0.1 | kalshi:KXCPI-26DEC | unit % | min 0 | max 20 | 2027-01-15"),
      { kind: "range", dates: false, qs: [3.1, 3.4, 3.8], question: "What will CPI be?", topic: "Econ", step: 0.1, market: "kalshi:KXCPI-26DEC", unit: "%", min: 0, max: 20, resolves: "2027-01-15" },
    );
    const d = range("fc 100 / 200 / 300 Jobs? | Unit: thousand jobs | STEP: 1 | topic: Econ");
    assert.deepEqual([d.unit, d.step, d.topic], ["thousand jobs", 1, "Econ"]);
    assert.equal(range("fc 1 / 2 / 3 Q? | unit").unit, ""); // an empty unit is allowed
    assert.equal(range("fc 1 / 2 / 3 Q? | step 0").step, 0);
    assert.equal(range("fc 1 / 2 / 3 Q? | step 1 | step 0.5").step, 0.5); // the last one wins
  });

  it("allows equal points with a step, or with a market (whose step applies)", () => {
    assert.deepEqual(range("fc 2 / 2 / 3 Q? | step 1").qs, [2, 2, 3]);
    assert.deepEqual(range("fc 2 / 2 / 3 Q? | kalshi:KXA").qs, [2, 2, 3]);
    assert.match(error("fc 2 / 2 / 3 Q?"), /only be equal when answers come in steps/);
    assert.match(error("fc 2 / 2 / 3 Q? | step 0"), /only be equal when answers come in steps/);
  });

  it("refuses points out of order, outside the bounds, or the same with no step", () => {
    assert.match(error("fc 3 / 2 / 4 Q?"), /at least the one before/);
    assert.match(error("fc 3 / 2 / 4 Q? | kalshi:KXA"), /at least the one before/); // a market doesn't excuse order
    assert.match(error("fc -1 / 2 / 4 Q? | min 0"), /below the lowest possible value \(0\)/);
    assert.match(error("fc 1 / 2 / 40 Q? | max 20"), /above the highest possible value \(20\)/);
    assert.match(error("fc 1 / 2 / 4 Q? | min 5 | max 5"), /lowest possible value has to be below the highest/);
  });

  it("refuses the wrong number of points", () => {
    for (const raw of ["fc 1 / 2 Q?", "fc 1 / 2 / 3 / 4 Q?", "fc 1 / 2 / 3 / 4 / 5 / 6 Q?", "fc 50/50 Coin?"]) {
      assert.match(error(raw), /Give 3 points \(10% \/ median \/ 90%\) or 5/, raw);
    }
  });

  it("refuses a point that isn't a number, or mixed numbers and dates", () => {
    assert.match(error("fc 1 / two / 3 Q?"), /"two" isn't a number/);
    assert.match(error("fc 1 / 2 / 2027-01-01 Q?"), /"2027-01-01" isn't a number/);
    assert.match(error("fc 2027-01-01 / 2 / 3 Q?"), /"2" isn't a date \(YYYY-MM-DD\)/);
  });

  it("refuses a bad step or bound, and parts it doesn't understand", () => {
    assert.match(error("fc 1 / 2 / 3 Q? | step -1"), /The step has to be a number, 0 or more: "step -1"/);
    assert.match(error("fc 1 / 2 / 3 Q? | step"), /The step has to be a number/);
    assert.match(error("fc 1 / 2 / 3 Q? | min low"), /lowest possible value has to be a number: "min low"/);
    assert.match(error("fc 1 / 2 / 3 Q? | max ?"), /highest possible value has to be a number/);
    assert.match(error("fc 1 / 2 / 3 Q? | nonsense"), /Didn't understand "nonsense".*unit …, step …, min …, max …/);
  });

  it("needs a question after the points, not more slashes", () => {
    assert.match(error("fc 1 / 2 / 3"), /Add the question after your points/);
    assert.match(error("fc 1 / 2 / 3 | kalshi:KXA"), /Add the question after your points/);
    assert.match(error("fc 2027-01-01 / 2027-02-01 / 2027-03-01"), /Add the question after your points/);
    // "/ 3" isn't a question: the points can't stop early and leave the rest to it.
    assert.match(error("fc 1 / 2 / 3 / Q?"), /Add the question|Give 3 points|isn't a number/);
  });

  it("leaves yes/no drafts alone, even with a slash in the question", () => {
    assert.equal(parseInline("fc 30% Will the A/B test win?")?.kind, "draft");
    assert.equal(parseInline("fc 30% Will A / B happen?")?.kind, "draft");
    assert.equal(parseInline("fc 3:1 Q / R?")?.kind, "draft");
    assert.equal(parseInline("fc +150 Q?")?.kind, "draft");
    assert.equal(parseInline("fc [[Forecasts/X]]")?.kind, "saved");
  });

  it("only takes unit, step, min and max as settings in a number draft", () => {
    assert.match(error("fc 30% Q? | unit %"), /Didn't understand "unit %"\. .* a date \(YYYY-MM-DD\) or #topic\./);
    // A topic that happens to be a setting's name is still a topic.
    assert.equal(range("fc 1 / 2 / 3 Q? | #step").topic, "step");
  });

  it("points to the range form in the error for a draft it can't read", () => {
    assert.match(error("fc oops"), /fc 3 \/ 3\.5 \/ 4 What will X be\?/);
  });
});

describe("inline date forecasts (parseInline)", () => {
  it("reads dates as day numbers", () => {
    assert.deepEqual(parseInline("fc 2027-03-01 / 2027-06-01 / 2027-12-01 When will GPT-6 come out? | polymarket:gpt-6 | #AI"), {
      kind: "range", dates: true, qs: [D("2027-03-01"), D("2027-06-01"), D("2027-12-01")], question: "When will GPT-6 come out?", market: "polymarket:gpt-6", topic: "AI",
    });
    assert.equal(range("fc 2027-01-01/2027-01-02/2027-01-03/2027-01-04/2027-01-05 Q?").qs.length, 5);
  });

  it("allows the same date twice, and a resolve date part", () => {
    assert.deepEqual(range("fc 2027-03-01 / 2027-03-01 / 2027-04-01 Q?").qs, [D("2027-03-01"), D("2027-03-01"), D("2027-04-01")]);
    assert.equal(range("fc 2027-03-01 / 2027-06-01 / 2027-12-01 Q? | 2027-12-31").resolves, "2027-12-31");
  });

  it("refuses dates out of order, not real, or mixed with numbers", () => {
    assert.match(error("fc 2027-06-01 / 2027-03-01 / 2027-12-01 Q?"), /on or after the one before/);
    assert.match(error("fc 2027-02-30 / 2027-03-01 / 2027-12-01 Q?"), /"2027-02-30" isn't a number/); // not a date, so read as numbers
    assert.match(error("fc 2027-01-01 / 2027-02-30 / 2027-12-01 Q?"), /"2027-02-30" isn't a date/);
    assert.match(error("fc 2027-01-01 / 2027-02-01 / 12 Q?"), /"12" isn't a date/);
  });

  it("refuses unit, step, min and max", () => {
    for (const k of ["unit days", "step 7", "min 0", "max 9"]) {
      assert.match(error(`fc 2027-03-01 / 2027-06-01 / 2027-12-01 Q? | ${k}`), new RegExp(`Date forecasts don't take a ${k.split(" ")[0]}\\.`));
    }
  });

  it("refuses a 10% date before today, when it knows today", () => {
    const today = D("2027-03-02");
    assert.match(error("fc 2027-03-01 / 2027-06-01 / 2027-12-01 Q?", today), /Your 10% date is in the past/);
    assert.equal(range("fc 2027-03-02 / 2027-06-01 / 2027-12-01 Q?", today).qs[0], today); // today itself is fine
    assert.equal(range("fc 2027-03-01 / 2027-06-01 / 2027-12-01 Q?").kind, "range"); // no today given: not checked
  });
});

describe("draftRangeText", () => {
  it("shows a number draft's range with its unit, or a date draft's dates", () => {
    assert.equal(draftRangeText(range("fc 3.1 / 3.4 / 3.8 Q? | unit %")), "3.1 – 3.8% (median 3.4%)");
    assert.equal(draftRangeText(range("fc 3 / 4 / 5 Q?")), "3 – 5 (median 4)");
    assert.match(draftRangeText(range("fc 2027-03-01 / 2027-06-01 / 2027-12-01 Q?")), /Mar 1.*Dec 1, 2027 \(median Jun 1, 2027\)/);
  });
});

// ---------- Saving ----------

const km = (ticker: string, m: Record<string, unknown>) => ({ ticker, yes_bid_dollars: "0.40", yes_ask_dollars: "0.44", close_time: "2027-01-15T13:30:00Z", ...m });
const CPI = ok({ event: { event_ticker: "KXCPIYOY-26DEC", title: "CPI in December", mutually_exclusive: false }, markets: [
  km("T3.6", { strike_type: "greater", floor_strike: 3.6, yes_sub_title: "Above 3.6%", yes_bid_dollars: "0.70", yes_ask_dollars: "0.74" }),
  km("T3.8", { strike_type: "greater", floor_strike: 3.8, yes_sub_title: "Above 3.8%", yes_bid_dollars: "0.20", yes_ask_dollars: "0.24" }),
] });
const gm = (g: string, m: Record<string, unknown>) => ({ slug: g.replace(/\W+/g, "-"), groupItemTitle: g, question: `X by ${g}?`, active: true, ...m });
const LADDER = ok({ slug: "x-by", title: "X by...?", negRisk: false, markets: [
  gm("December 31, 2030", { bestBid: "0.20", bestAsk: "0.22", endDate: "2030-12-31T12:00:00Z" }),
  gm("June 30, 2031", { bestBid: "0.50", bestAsk: "0.52", endDate: "2031-06-30T12:00:00Z" }),
  gm("December 31, 2031", { bestBid: "0.70", bestAsk: "0.72", endDate: "2031-12-31T12:00:00Z" }),
] });

describe("saving inline number and date forecasts", () => {
  beforeEach(() => { Notice.log.length = 0; });
  afterEach(() => __setRequestHandler(() => ({ status: 404, json: null })));

  it("creates a number note without a market, with the draft's settings, and rewrites the draft", async () => {
    const app = new FakeApp();
    app.add("Daily/2026-12-08.md", null, "Jobs: `fc 100 / 150 / 220 How many jobs in December? | unit k | step 1 | min 0 | 2027-01-10 | #Econ` ok\n");
    const file = await saveDraft(host(app) as never, "fc 100 / 150 / 220 How many jobs in December? | unit k | step 1 | min 0 | 2027-01-10 | #Econ", "Daily/2026-12-08.md");
    assert.equal(file.path, "Forecasts/How many jobs in December.md");
    const fm = app.fm(file.path);
    assert.deepEqual(
      [fm.kind, fm.question, fm.quantiles, fm.value_unit, fm.value_step, fm.value_min, fm.resolves, fm.topic, fm.origin, "market" in fm, "value_max" in fm],
      ["number", "How many jobs in December?", [100, 150, 220], "k", 1, 0, "2027-01-10", "Econ", "[[Daily/2026-12-08]]", false, false],
    );
    assert.equal(app.read("Daily/2026-12-08.md"), "Jobs: `fc [[Forecasts/How many jobs in December]]` ok\n");
    const f = numericForFile(app as never, file)!;
    assert.deepEqual([f.kind, f.qs, f.status], ["number", [100, 150, 220], "open"]);
    assert.match(Notice.log.at(-1)!, /100 – 220 k \(median 150 k\)/);
  });

  it("defaults to no unit and any value (step 0), and keeps a max", async () => {
    const app = new FakeApp();
    const file = await saveDraft(host(app) as never, "fc 1.5 / 2 / 2.5 Q? | max 10", "n.md");
    const fm = app.fm(file.path);
    assert.deepEqual([fm.value_unit, fm.value_step, fm.value_max, "value_min" in fm, "resolves" in fm, "topic" in fm, "origin" in fm], ["", 0, 10, false, false, false, false]);
  });

  it("reads a Kalshi range event: its unit, step, lowest value, close date and prices", async () => {
    const app = new FakeApp();
    app.add("n.md", null, "`fc 3.5 / 3.7 / 3.9 CPI? | kalshi:KXCPIYOY-26DEC`");
    routes({ "/events/KXCPIYOY-26DEC": CPI });
    const file = await saveDraft(host(app) as never, "fc 3.5 / 3.7 / 3.9 CPI? | kalshi:KXCPIYOY-26DEC", "n.md");
    const fm = app.fm(file.path);
    assert.equal(fm.market, "kalshi:KXCPIYOY-26DEC");
    assert.equal(fm.value_unit, "%");
    assert.equal(fm.value_step, 0.1);
    assert.equal(fm.resolves, "2027-01-15");
    const f = numericForFile(app as never, file)!;
    assert.ok(f.history[0].mkt && f.history[0].mkt.edges.length === 2, JSON.stringify(f.history[0]));
    assert.match(Notice.log.at(-1)!, /3\.5 – 3\.9% \(median 3\.7%\).*market/i);
    assert.equal(app.read("n.md"), `\`fc [[${file.path.replace(/\.md$/, "")}]]\``);
  });

  it("keeps the draft's own unit, step and resolve date over the market's", async () => {
    const app = new FakeApp();
    routes({ "/events/KXCPIYOY-26DEC": CPI });
    const file = await saveDraft(host(app) as never, "fc 3.5 / 3.7 / 3.9 CPI? | kalshi:KXCPIYOY-26DEC | unit pct | step 0.05 | 2027-02-01", "n.md");
    const fm = app.fm(file.path);
    assert.deepEqual([fm.value_unit, fm.value_step, fm.resolves], ["pct", 0.05, "2027-02-01"]);
  });

  it("checks equal points against the market's step when saving", async () => {
    const app = new FakeApp();
    routes({ "/events/KXCPIYOY-26DEC": CPI });
    const file = await saveDraft(host(app) as never, "fc 3.6 / 3.6 / 3.9 CPI? | kalshi:KXCPIYOY-26DEC", "n.md");
    assert.deepEqual(app.fm(file.path).quantiles, [3.6, 3.6, 3.9]);
  });

  it("creates a date note from a Polymarket date ladder", async () => {
    const app = new FakeApp();
    app.add("n.md", null, "`fc 2031-01-15 / 2031-06-01 / 2032-03-01 When will X? | polymarket:x-by | #AI`");
    routes({ "/events/slug/x-by": LADDER });
    const file = await saveDraft(host(app) as never, "fc 2031-01-15 / 2031-06-01 / 2032-03-01 When will X? | polymarket:x-by | #AI", "n.md");
    const fm = app.fm(file.path);
    assert.deepEqual([fm.kind, fm.quantiles, fm.market, fm.topic, "value_unit" in fm], ["date", ["2031-01-15", "2031-06-01", "2032-03-01"], "polymarket:x-by", "AI", false]);
    const f = numericForFile(app as never, file)!;
    assert.deepEqual([f.kind, f.qs[0]], ["date", D("2031-01-15")]);
    assert.ok(f.history[0].mkt, "the ladder's reading is recorded");
    assert.match(app.read("n.md"), /^`fc \[\[Forecasts\/When will X\]\]`$/);
  });

  it("creates a date note without a market", async () => {
    const app = new FakeApp();
    const file = await saveDraft(host(app) as never, "fc 2031-01-15 / 2031-06-01 / 2032-03-01 When? | 2032-06-30", "n.md");
    const fm = app.fm(file.path);
    assert.deepEqual([fm.kind, fm.resolves, "market" in fm], ["date", "2032-06-30", false]);
  });

  it("refuses a date draft whose 10% date has passed", async () => {
    const app = new FakeApp();
    await assert.rejects(saveDraft(host(app) as never, "fc 2020-01-01 / 2031-06-01 / 2032-03-01 When?", "n.md"), /Your 10% date is in the past/);
    assert.equal(app.files.size, 0);
  });

  it("refuses a market that can't back it, and writes nothing", async () => {
    const app = new FakeApp();
    app.add("n.md", null, "x");
    const h = host(app) as never;
    routes({ "/events/slug/x-by": LADDER, "/events/KXCPIYOY-26DEC": CPI });
    // A date ladder for a number, a number event for a date, a Manifold question, an unknown market.
    await assert.rejects(saveDraft(h, "fc 1 / 2 / 3 Q? | polymarket:x-by", "n.md"));
    await assert.rejects(saveDraft(h, "fc 2031-01-15 / 2031-06-01 / 2032-03-01 Q? | kalshi:KXCPIYOY-26DEC", "n.md"));
    await assert.rejects(saveDraft(h, "fc 1 / 2 / 3 Q? | manifold:abc"));
    await assert.rejects(saveDraft(h, "fc 1 / 2 / 3 Q? | kalshi:KXNOPE", "n.md"));
    assert.deepEqual([...app.files.keys()], ["n.md"]);
  });

  it("refuses a step a bracket event can't be read at", async () => {
    const app = new FakeApp();
    const b = (t: string, lo: number, hi: number, p: string) => km(t, { yes_sub_title: `${lo} to ${hi}`, strike_type: "between", floor_strike: lo, cap_strike: hi, yes_bid_dollars: p, yes_ask_dollars: p });
    routes({ "/events/KXG": ok({ event: { event_ticker: "KXG", title: "GDP", mutually_exclusive: true }, markets: [b("A", 0.1, 0.5, "0.30"), b("B", 0.6, 1, "0.40"), b("C", 1.1, 1.5, "0.30")] }) });
    // Brackets 0.1–0.5, 0.6–1.0 and 1.1–1.5 fit together at a step of 0.1, not at 1.
    await assert.rejects(saveDraft(host(app) as never, "fc 0.4 / 0.8 / 1.2 GDP? | kalshi:KXG | step 1", "n.md"), /don't fit together/);
    assert.equal(app.files.size, 0);
    const file = await saveDraft(host(app) as never, "fc 0.4 / 0.8 / 1.2 GDP? | kalshi:KXG", "n.md");
    assert.equal(app.fm(file.path).value_step, 0.1);
  });

  it("refuses an inline error draft with its message", async () => {
    const h = host(new FakeApp()) as never;
    await assert.rejects(saveDraft(h, "fc 3 / 2 / 4 Q?", "n.md"), /at least the one before/);
    await assert.rejects(saveDraft(h, "fc 1 / 2 Q?", "n.md"), /Give 3 points/);
  });

  it("saveAllDrafts saves yes/no, number and date drafts together, and collects range errors", async () => {
    const app = new FakeApp();
    const note = app.add("n.md", null, [
      "`fc 30% Yes or no?`", "`fc 1 / 2 / 3 How many?`", "`fc 2031-01-15 / 2031-06-01 / 2032-03-01 When?`", "`fc 3 / 2 / 1 Backwards?`", "",
    ].join("\n"));
    const r = await saveAllDrafts(host(app) as never, note);
    assert.equal(r.saved, 3);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0], /^fc 3 \/ 2 \/ 1 Backwards\?: Each point has to be at least the one before/);
    assert.deepEqual(app.fm("Forecasts/How many.md").kind, "number");
    assert.deepEqual(app.fm("Forecasts/When.md").kind, "date");
    assert.equal(app.fm("Forecasts/Yes or no.md").forecast, 0.3);
    assert.match(app.read("n.md"), /^`fc \[\[Forecasts\/Yes or no\]\]`\n`fc \[\[Forecasts\/How many\]\]`\n`fc \[\[Forecasts\/When\]\]`\n`fc 3 \/ 2 \/ 1 Backwards\?`/);
  });
});
