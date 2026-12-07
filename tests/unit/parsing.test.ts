import { forecast } from "../helpers";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseList, toNum } from "../../src/api";
import { headline, parseSpec, specKey, type Quote } from "../../src/types";
import { fmtPct, fromFrontmatter, isDue, nowStamp, oddsHint, parseForecastInput, parseMarketField, parseOdds, parseProbability, today, truthy } from "../../src/journal/schema";
import { parseMarketInput, specToString } from "../../src/journal/markets";
import { isInlineForecast, parseInline } from "../../src/journal/inline-parse";

describe("parseProbability", () => {
  const cases: [string, number | undefined][] = [
    ["35", 0.35], ["35%", 0.35], [" 35 % ", 0.35], ["0.35", 0.35], [".35", 0.35], ["35.5", 0.355],
    ["1%", 0.01], ["1", 0.01], ["0.5%", 0.005], ["100", 1], ["100%", 1], ["0", 0], ["0%", 0], ["1.0", 0.01],
    ["0.999", 0.999], ["99.9%", 0.999],
  ];
  for (const [input, want] of cases) {
    it(`reads ${JSON.stringify(input)} as ${want}`, () => assert.equal(parseProbability(input), want));
  }
  const bad = ["", " ", "%", "abc", "35x", "-5", "-0.1", "101", "150%", "1e9", "NaN", "Infinity", "35%%", "3 5"];
  for (const input of bad) {
    it(`rejects ${JSON.stringify(input)}`, () => assert.equal(parseProbability(input), undefined));
  }
});

describe("odds", () => {
  const good: [string, number][] = [
    ["3:1", 0.75], ["3 : 1", 0.75], ["3 to 1", 0.75], ["3 TO 1", 0.75], ["1:3", 0.25], ["1:1", 0.5],
    ["3:1 against", 0.25], ["3 to 1 against", 0.25], ["3:1 AGAINST", 0.25], ["1:3 against", 0.75],
    ["2.5:1", 0.7142857143], [".5:1.5", 0.25], [" 3:1 ", 0.75],
    ["1 in 4", 0.25], ["1 IN 4", 0.25], ["3 in 4", 0.75], ["1.5 in 2", 0.75], ["1 in 1", 1], ["0 in 4", 0],
    ["+150", 0.4], ["-200", 0.6666666667], ["+100", 0.5], ["-100", 0.5], ["+ 150", 0.4], ["+1000", 0.0909090909], ["-150.5", 0.6008],
    ["0:1", 0], ["1:0", 1],
  ];
  for (const [input, want] of good) {
    it(`reads ${JSON.stringify(input)} as ${want}`, () => {
      const got = parseOdds(input)!;
      assert.ok(Math.abs(got - want) < 1e-4, `got ${got}`);
      assert.equal(parseForecastInput(input), got);
    });
  }
  const notOdds = ["", "35", "35%", "0.35", "3:", ":1", "3:1:2", "3 in", "in 4", "3 of 4", "3/1", "1 in 0", "5 in 4", "0:0", "0 to 0",
    "+99", "-99.9", "+0", "+", "+-150", "150+", "3:1 for", "against 3:1", "3 : 1 against odds", "a:b", "1e2:1", "-3:1"];
  for (const input of notOdds) it(`${JSON.stringify(input)} isn't odds`, () => assert.equal(parseOdds(input), undefined));

  it("parseForecastInput falls back to a plain probability", () => {
    for (const [input, want] of [["35", 0.35], ["35%", 0.35], ["0.35", 0.35], ["1", 0.01]] as const) assert.equal(parseForecastInput(input), want);
  });
  it("parseForecastInput refuses a sign that isn't moneyline, rather than reading +35 as 35%", () => {
    for (const input of ["+35", "+35%", "-5", " -0.3", "+99"]) assert.equal(parseForecastInput(input), undefined, input);
  });
  it("parseForecastInput refuses what neither understands", () => {
    for (const input of ["", "abc", "5 in 4", "150%"]) assert.equal(parseForecastInput(input), undefined, input);
  });
  it("frontmatter stays strict: parseProbability doesn't read odds", () => {
    for (const input of ["3:1", "1 in 4", "+150"]) assert.equal(parseProbability(input), undefined, input);
  });

  it("oddsHint shows what odds work out to, and nothing for a probability", () => {
    assert.equal(oddsHint("3:1"), "= 75.0%");
    assert.equal(oddsHint("-200"), "= 66.7%");
    assert.equal(oddsHint("1 in 3"), "= 33.3%");
    for (const input of ["", "35", "35%", "nonsense", "+35"]) assert.equal(oddsHint(input), "", input);
  });
});

describe("fmtPct", () => {
  it("is a dash for no value", () => assert.equal(fmtPct(undefined), "—"));
  it("rounds to whole percent", () => assert.equal(fmtPct(0.354), "35%"));
  it("keeps one decimal near 0 and 100 so tiny prices don't read as 0%", () => {
    assert.equal(fmtPct(0.004), "0.4%");
    assert.equal(fmtPct(0.996), "99.6%");
  });
  it("shows exact 0 and 100 without decimals", () => {
    assert.equal(fmtPct(0), "0%");
    assert.equal(fmtPct(1), "100%");
  });
  it("honours explicit digits", () => assert.equal(fmtPct(0.35, 2), "35.00%"));
});

describe("parseMarketField", () => {
  it("reads kalshi tickers in upper case", () =>
    assert.deepEqual(parseMarketField("kalshi:kxwc-30-esp", undefined), { provider: "kalshi", id: "KXWC-30-ESP", outcome: undefined }));
  it("keeps the polymarket slug and outcome", () =>
    assert.deepEqual(parseMarketField(" Polymarket : some-slug ", "No"), { provider: "polymarket", id: "some-slug", outcome: "No" }));
  it("ignores outcome for kalshi", () => assert.equal(parseMarketField("kalshi:X", "No")?.outcome, undefined));
  it("ignores blank or non-string outcome", () => {
    assert.equal(parseMarketField("polymarket:s", "  ")?.outcome, undefined);
    assert.equal(parseMarketField("polymarket:s", 3)?.outcome, undefined);
  });
  it("keeps a manifold slug as written and ignores outcome", () =>
    assert.deepEqual(parseMarketField("Manifold:Will-AI-Pass", "No"), { provider: "manifold", id: "Will-AI-Pass", outcome: undefined }));
  for (const v of [undefined, null, 3, "", "metaculus:abc", "manifold:", "kalshi:", "polymarket:two words", ["kalshi:X"]]) {
    it(`rejects ${JSON.stringify(v)}`, () => assert.equal(parseMarketField(v, undefined), undefined));
  }
});

describe("fromFrontmatter", () => {
  const fm = (o: Record<string, unknown> | undefined) => fromFrontmatter("F/x.md", "x", o);

  it("needs type: forecast (any case) and a valid probability", () => {
    assert.equal(fm(undefined), null);
    assert.equal(fm({ forecast: 0.3 }), null);
    assert.equal(fm({ type: "note", forecast: 0.3 }), null);
    assert.equal(fm({ type: "forecast" }), null);
    assert.equal(fm({ type: "forecast", forecast: 1.5 }), null);
    assert.equal(fm({ type: "forecast", forecast: -0.1 }), null);
    assert.equal(fm({ type: "forecast", forecast: "lots" }), null);
    assert.equal(fm({ type: ["forecast"], forecast: 0.3 }), null);
    assert.ok(fm({ type: "Forecast", forecast: 0.3 }));
  });

  it("reads exclude_from_stats as a yes/no flag, off by default", () => {
    const ex = (v: unknown) => fm({ type: "forecast", forecast: 0.3, ...(v === undefined ? {} : { exclude_from_stats: v }) })!.excluded;
    for (const v of [true, "true", "TRUE", "yes", " Yes ", "1", 1]) assert.equal(ex(v), true, String(v));
    for (const v of [undefined, false, "false", "no", "0", 0, "", "maybe", null, ["true"], { a: 1 }]) assert.equal(ex(v), false, JSON.stringify(v));
  });

  it("reads blind as a yes/no flag, absent unless set", () => {
    const b = (v: unknown) => fm({ type: "forecast", forecast: 0.3, ...(v === undefined ? {} : { blind: v }) })!;
    for (const v of [true, "yes", "true"]) assert.equal(b(v).blind, true);
    for (const v of [undefined, false, "no", ""]) assert.ok(!("blind" in b(v)), String(v));
  });

  it("truthy only accepts clear yeses", () => {
    assert.deepEqual([true, 1, "on"].map(truthy), [true, true, false]);
    assert.equal(truthy(2), false);
  });

  it("accepts percentages written as strings", () => assert.equal(fm({ type: "forecast", forecast: "30%" })!.forecast, 0.3));

  it("reads every field", () => {
    const f = fm({
      type: "forecast", question: "Q?", forecast: 0.3, market_p: "45%", market: "polymarket:abc", outcome: "No",
      forecast_initial: 0.25, market_p_initial: 0.5, created: "2026-12-01", updated: "2026-12-02 10:00",
      resolves: new Date("2027-01-02T00:00:00Z"), topic: "Politics", status: "resolved", result: "YES",
      resolved: "2027-01-03", resolved_at: "2027-01-03 09:15", resolution_source: "polymarket", origin: "[[Daily]]",
    })!;
    assert.deepEqual(
      [f.question, f.forecast, f.marketP, f.market, f.forecastInitial, f.marketPInitial, f.created, f.updated, f.resolves, f.topic,
        f.status, f.result, f.resolvedOn, f.source, f.origin],
      ["Q?", 0.3, 0.45, { provider: "polymarket", id: "abc", outcome: "No" }, 0.25, 0.5, "2026-12-01", "2026-12-02 10:00", "2027-01-02",
        "Politics", "resolved", "yes", "2027-01-03", "polymarket", "[[Daily]]"],
    );
    assert.equal(f.resolvedAt, new Date(2027, 0, 3, 9, 15).getTime());
  });

  it("falls back to the file name for the question", () => assert.equal(fm({ type: "forecast", forecast: 0.3 })!.question, "x"));

  it("derives status from result, not from the status field", () => {
    assert.equal(fm({ type: "forecast", forecast: 0.3, status: "resolved" })!.status, "open"); // no result yet
    assert.equal(fm({ type: "forecast", forecast: 0.3, result: "no" })!.status, "resolved");
    assert.equal(fm({ type: "forecast", forecast: 0.3, status: "VOID", result: "yes" })!.status, "void");
    assert.equal(fm({ type: "forecast", forecast: 0.3, result: "maybe" })!.result, undefined);
  });

  it("reads YAML 1.1 booleans as yes/no results", () => {
    assert.equal(fm({ type: "forecast", forecast: 0.3, result: true })!.result, "yes");
    assert.equal(fm({ type: "forecast", forecast: 0.3, result: false })!.result, "no");
  });

  it("drops out-of-range market prices instead of failing", () => {
    const f = fm({ type: "forecast", forecast: 0.3, market_p: 2, market_p_initial: "abc" })!;
    assert.equal(f.marketP, undefined);
    assert.equal(f.marketPInitial, undefined);
  });

  it("ignores non-date and list values for date fields", () => {
    const f = fm({ type: "forecast", forecast: 0.3, resolves: "someday", created: ["2026-12-01"], resolved: "" })!;
    assert.deepEqual([f.resolves, f.created, f.resolvedOn], [undefined, undefined, undefined]);
  });

  it("reads a resolved date without a time", () =>
    assert.equal(fm({ type: "forecast", forecast: 0.3, result: "yes", resolved: "2027-01-03" })!.resolvedAt, new Date(2027, 0, 3).getTime()));

  it("turns numbers and booleans into strings for text fields", () => assert.equal(fm({ type: "forecast", forecast: 0.3, topic: 2027 })!.topic, "2027"));

  it("always has a history, preferring the stored one", () => {
    const stored = fm({ type: "forecast", forecast: 0.3, history: ["2026-12-01 10:00 · me 50%", "2026-12-02 10:00 · me 30%"] })!;
    assert.equal(stored.history.length, 2);
    assert.equal(stored.hasStoredHistory, true);
    const none = fm({ type: "forecast", forecast: 0.3, market_p: 0.4 })!;
    assert.deepEqual(none.history, [{ t: 0, p: 0.3, m: 0.4 }]);
    assert.equal(none.hasStoredHistory, false);
    const junk = fm({ type: "forecast", forecast: 0.3, history: ["nonsense"] })!;
    assert.equal(junk.hasStoredHistory, false);
  });
});

describe("dates", () => {
  it("today is YYYY-MM-DD and nowStamp adds HH:MM", () => {
    assert.match(today(), /^\d{4}-\d{2}-\d{2}$/);
    assert.match(nowStamp(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.ok(nowStamp().startsWith(today()));
  });
  it("isDue: open forecasts on or after their resolve date", () => {
    assert.equal(isDue(forecast({ forecast: 0.3, resolves: "2027-01-02" }), "2027-01-02"), true);
    assert.equal(isDue(forecast({ forecast: 0.3, resolves: "2027-01-02" }), "2027-01-01"), false);
    assert.equal(isDue(forecast({ forecast: 0.3 }), "2099-01-01"), false);
    assert.equal(isDue(forecast({ forecast: 0.3, resolves: "2027-01-02", result: "no" }), "2028-01-01"), false);
  });
});

describe("parseMarketInput", () => {
  const good: [string, unknown][] = [
    ["kalshi:kxwc-30-esp", { provider: "kalshi", id: "KXWC-30-ESP" }],
    ["KALSHI : KXWC-30-ESP", { provider: "kalshi", id: "KXWC-30-ESP" }],
    ["polymarket:Some-Slug", { provider: "polymarket", id: "Some-Slug" }],
    ["KXWC-30-ESP", { provider: "kalshi", id: "KXWC-30-ESP" }],
    ["kxhighny-26dec05-b65.5", { provider: "kalshi", id: "KXHIGHNY-26DEC05-B65.5" }],
    ["https://polymarket.com/event/foo-bar/baz-qux?tid=1", { provider: "polymarket", id: "baz-qux" }],
    ["https://polymarket.com/event/foo-bar", { provider: "polymarket", id: "foo-bar" }],
    ["https://polymarket.com/event/foo-bar#comments", { provider: "polymarket", id: "foo-bar" }],
    ["https://polymarket.com/market/foo", { provider: "polymarket", id: "foo" }],
    ["polymarket.com/es/event/foo-bar", { provider: "polymarket", id: "foo-bar" }],
    ["https://kalshi.com/markets/kxwc/world-cup/KXWC-30-ESP", { provider: "kalshi", id: "KXWC-30-ESP" }],
    ["https://kalshi.com/markets/kxhighny/x/kxhighny-26dec05-b65.5?ref=1", { provider: "kalshi", id: "KXHIGHNY-26DEC05-B65.5" }],
    ["https://kalshi.com/markets/kxwc/2030-fifa-world-cup-champion/kxwc-30", { provider: "kalshi", id: "KXWC-30" }],
    ["https://kalshi.com/markets/kxwc/world-cup/kxwc-30/", { provider: "kalshi", id: "KXWC-30" }],
    ["https://kalshi.com/markets/kxwc/world-cup/kxwc-30#rules", { provider: "kalshi", id: "KXWC-30" }],
    ["kalshi.com/markets/inx/s-and-p/inx-26dec31", { provider: "kalshi", id: "INX-26DEC31" }],
    ["https://kalshi.com/events/KXWC-30", { provider: "kalshi", id: "KXWC-30" }],
    ["https://KALSHI.com/Markets/kxwc/x/kxwc-30", { provider: "kalshi", id: "KXWC-30" }],
    ["manifold:will-ai-pass-the-bar", { provider: "manifold", id: "will-ai-pass-the-bar" }],
    ["MANIFOLD : Mixed-Case-Slug", { provider: "manifold", id: "Mixed-Case-Slug" }],
    ["https://manifold.markets/Jack1/bitcoin-above-55k", { provider: "manifold", id: "bitcoin-above-55k" }],
    ["https://manifold.markets/Jack1/bitcoin-above-55k?r=abc#comments", { provider: "manifold", id: "bitcoin-above-55k" }],
    ["manifold.markets/Jack1/bitcoin-above-55k/", { provider: "manifold", id: "bitcoin-above-55k" }],
    ["https://manifold.markets/embed/Jack1/bitcoin-above-55k", { provider: "manifold", id: "bitcoin-above-55k" }],
    ["https://www.manifold.markets/Jack1/bitcoin-above-55k", { provider: "manifold", id: "bitcoin-above-55k" }],
  ];
  for (const [input, want] of good) it(`parses ${input}`, () => assert.deepEqual(parseMarketInput(input), want));

  const bad: [string, RegExp][] = [
    ["", /Enter a market/],
    ["   ", /Enter a market/],
    ["hello", /Use kalshi/],
    ["metaculus:abc", /Use kalshi/],
    ["manifold:", /Use kalshi/],
    ["https://manifold.markets/Jack1", /For Manifold, paste a question's link/],
    ["https://manifold.markets/", /For Manifold/],
    ["https://manifold.markets/browse/a/b", /For Manifold/],
    ["https://manifold.markets/embed/Jack1", /For Manifold/],
    ["https://example.com/event/x", /Use kalshi/],
    ["https://kalshi.com/markets/kxwc/world-cup", /For Kalshi, paste an event's page link/],
    ["https://kalshi.com/markets/kxwc", /For Kalshi/],
    ["https://kalshi.com/markets", /For Kalshi/],
    ["https://kalshi.com/", /For Kalshi/],
    ["kalshi.com", /For Kalshi/],
    ["https://kalshi.com/events", /For Kalshi/],
    ["https://kalshi.com/portfolio/x/y", /For Kalshi/],
    ["https://kalshi.com/markets/kxwc/world-cup/kx wc", /For Kalshi/],
    ["https://kalshi.com/markets/kxwc/world-cup/-kxwc-30", /For Kalshi/],
    ["https://kalshi.com/markets/kxwc/2030-fifa-world-cup-champion", /For Kalshi/],
    ["https://kalshi.com/markets/kxwc/world-cup/kxnba-26", /For Kalshi/],
  ];
  for (const [input, msg] of bad) {
    it(`rejects ${JSON.stringify(input)} with a hint`, () => {
      const r = parseMarketInput(input);
      assert.equal(typeof r, "string");
      assert.match(r as string, msg);
    });
  }

  it("specToString round-trips through the parser", () => {
    for (const s of [{ provider: "kalshi" as const, id: "KXA-1" }, { provider: "polymarket" as const, id: "a-b" }, { provider: "manifold" as const, id: "c-d" }]) {
      assert.deepEqual(parseMarketInput(specToString(s)), s);
    }
  });
});

describe("api helpers", () => {
  it("parseList accepts arrays and JSON-encoded arrays", () => {
    assert.deepEqual(parseList(["a", 1]), ["a", "1"]);
    assert.deepEqual(parseList('["Yes","No"]'), ["Yes", "No"]);
  });
  for (const v of [undefined, null, 3, "", "not json", '{"a":1}', '"str"']) {
    it(`parseList(${JSON.stringify(v)}) is empty`, () => assert.deepEqual(parseList(v), []));
  }
  it("toNum reads numbers and numeric strings", () => {
    assert.equal(toNum("0.41"), 0.41);
    assert.equal(toNum(0), 0);
    assert.equal(toNum("0"), 0);
  });
  for (const v of [undefined, null, "", "abc", NaN, Infinity, {}]) {
    it(`toNum(${String(v)}) is undefined`, () => assert.equal(toNum(v), undefined));
  }
});

describe("market blocks (parseSpec)", () => {
  it("parses provider, id and outcome", () => {
    assert.deepEqual(parseSpec("polymarket:slug\noutcome: No\n"), { provider: "polymarket", id: "slug", outcome: "No" });
    assert.deepEqual(parseSpec("  kalshi : kxa-1  "), { provider: "kalshi", id: "KXA-1" });
  });
  it("ignores unknown keys and junk lines after the first", () =>
    assert.deepEqual(parseSpec("polymarket:slug\ncolor: red\n???"), { provider: "polymarket", id: "slug" }));
  it("explains an empty block", () => assert.match(parseSpec("\n  \n") as string, /Empty market block/));
  it("explains a bad first line", () => assert.match(parseSpec("metaculus:x") as string, /First line must be.*manifold:<slug>/));
  it("parses a manifold block, ignoring an outcome line (yes/no questions only)", () =>
    assert.deepEqual(parseSpec("manifold:Some-Slug\noutcome: No"), { provider: "manifold", id: "Some-Slug" }));
  it("ignores an outcome line for kalshi too", () => assert.deepEqual(parseSpec("kalshi:kxa\noutcome: No"), { provider: "kalshi", id: "KXA" }));
  it("takes a page link or a bare Kalshi ticker, as New forecast does", () => {
    assert.deepEqual(parseSpec("https://kalshi.com/markets/kxnewpope/next-pope/kxnewpope-70"), { provider: "kalshi", id: "KXNEWPOPE-70" });
    assert.deepEqual(parseSpec("https://polymarket.com/event/next-french-presidential-election"), { provider: "polymarket", id: "next-french-presidential-election" });
    assert.deepEqual(parseSpec("https://polymarket.com/event/ev/some-market\noutcome: No"), { provider: "polymarket", id: "some-market", outcome: "No" });
    assert.deepEqual(parseSpec("https://manifold.markets/user/some-question"), { provider: "manifold", id: "some-question" });
    assert.deepEqual(parseSpec("kxnewpope-70"), { provider: "kalshi", id: "KXNEWPOPE-70" });
  });
  it("explains a site link it can't use, and gives the usage for anything else", () => {
    assert.match(parseSpec("https://kalshi.com/markets/kxnewpope") as string, /For Kalshi, paste an event's page link/);
    assert.match(parseSpec("https://manifold.markets/user") as string, /For Manifold/);
    assert.match(parseSpec("https://example.com/x") as string, /First line must be .*page link, got: https:\/\/example.com\/x/);
  });
});

describe("specKey and headline", () => {
  it("keys include the outcome, case-insensitively", () => {
    assert.equal(specKey({ provider: "polymarket", id: "s", outcome: "No" }), "polymarket:s#no");
    assert.equal(specKey({ provider: "kalshi", id: "K" }), "kalshi:K");
    assert.equal(specKey({ provider: "kalshi", id: "K", kind: "event" }), "kalshi:K@event");
  });
  const q = (o: Partial<Quote>): Quote => ({ status: "live", transport: "poll", history: [], updates: 0, ...o });
  it("uses the mid when the spread is tight", () => assert.equal(headline(q({ bid: 0.4, ask: 0.5, last: 0.9 })), 0.45));
  it("still uses the mid at exactly 10 points", () => assert.equal(headline(q({ bid: 0, ask: 0.1, last: 0.9 })), 0.05));
  it("uses the last trade when the spread is wide", () => assert.equal(headline(q({ bid: 0.1, ask: 0.9, last: 0.3 })), 0.3));
  it("falls back to the mid of a wide spread when nothing has traded", () => assert.equal(headline(q({ bid: 0.1, ask: 0.9 })), 0.5));
  it("treats a last trade of 0 as no trade (Kalshi's \"0.0000\")", () => {
    assert.equal(headline(q({ bid: 0.02, ask: 0.22, last: 0 })), 0.12);
    assert.equal(headline(q({ bid: 0.4, ask: 0.5, last: 0 })), 0.45); // a tight mid doesn't care
  });
  it("a one-sided book, or an ask of 0, isn't a price", () => {
    assert.equal(headline(q({ ask: 0.7 })), undefined);
    assert.equal(headline(q({ bid: 0.1 })), undefined);
    assert.equal(headline(q({ bid: 0, ask: 0 })), undefined);
    assert.equal(headline(q({ bid: 0, ask: 0, last: 0.2 })), 0.2);
    assert.equal(headline(q({})), undefined);
  });
  it("has no headline for an event card", () =>
    assert.equal(headline(q({ bid: 0.4, ask: 0.5, event: { exclusive: true, answers: [], ordered: false } })), undefined));
});

describe("inline forecasts (parseInline)", () => {
  it("recognises fc at the start only", () => {
    assert.equal(isInlineForecast("fc 30% Q"), true);
    assert.equal(isInlineForecast("FC 30% Q"), true);
    assert.equal(isInlineForecast("fc"), false);
    assert.equal(isInlineForecast("fcc 30% Q"), false);
    assert.equal(isInlineForecast("x fc 30% Q"), false);
    assert.equal(parseInline("const x = 1"), null);
  });

  it("parses a full draft, parts in any order", () => {
    const want = { kind: "draft", p: 0.3, question: "Will X happen?", market: "polymarket:some-slug", resolves: "2027-06-30", topic: "Politics" };
    assert.deepEqual(parseInline("fc 30% Will X happen? | polymarket:some-slug | 2027-06-30 | #Politics"), want);
    assert.deepEqual(parseInline("fc 30% Will X happen? | #Politics | 2027-06-30 | polymarket:some-slug"), want);
  });

  const probs: [string, number][] = [
    ["fc 30 Q", 0.3], ["fc 30% Q", 0.3], ["fc 0.3 Q", 0.3], ["fc 0.5% Q", 0.005], ["fc 1 Q", 0.01], ["fc 1.5 Q", 0.015],
    ["fc 99.9% Q", 0.999], ["fc 30 % Q", 0.3],
  ];
  for (const [raw, p] of probs) it(`${raw} → ${p}`, () => assert.equal((parseInline(raw) as { p: number }).p, p));

  const odds: [string, number, string][] = [
    ["fc 3:1 Will X?", 0.75, "Will X?"], ["fc 3 : 1 Will X?", 0.75, "Will X?"], ["fc 1:3 against Will X?", 0.75, "Will X?"],
    ["fc 3:1 Against all odds?", 0.25, "all odds?"], // "against" right after odds always belongs to the odds
    ["fc +150 Will X?", 0.4, "Will X?"], ["fc -200 Will X?", 0.6666666667, "Will X?"],
  ];
  for (const [raw, p, q] of odds) {
    it(`${raw} reads odds`, () => {
      const d = parseInline(raw) as { p: number; question: string };
      assert.ok(Math.abs(d.p - p) < 1e-9);
      assert.equal(d.question, q);
    });
  }
  it("odds work with the other parts", () =>
    assert.deepEqual(parseInline("fc 3:1 Will X? | 2027-06-30 | #T"), { kind: "draft", p: 0.75, question: "Will X?", resolves: "2027-06-30", topic: "T" }));
  it("doesn't take 'N in M' or 'N to M' as odds inline, since the question can start that way", () => {
    assert.deepEqual(parseInline("fc 30 in 2027 will X?"), { kind: "draft", p: 0.3, question: "in 2027 will X?" });
    assert.deepEqual(parseInline("fc 40 to 50 people attend?"), { kind: "draft", p: 0.4, question: "to 50 people attend?" });
  });

  it("accepts topic: and Kalshi tickers with dots", () => {
    const d = parseInline("fc 12% Rain? | topic: Weather | KXHIGHNY-26DEC05-B65.5") as { topic: string; market: string };
    assert.equal(d.topic, "Weather");
    assert.equal(d.market, "KXHIGHNY-26DEC05-B65.5");
  });

  it("ignores empty parts", () => assert.deepEqual(parseInline("fc 30% Q | | "), { kind: "draft", p: 0.3, question: "Q" }));

  it("parses saved links, with or without an alias", () => {
    assert.deepEqual(parseInline("fc [[Forecasts/Will X]]"), { kind: "saved", link: "Forecasts/Will X" });
    assert.deepEqual(parseInline("fc [[ Forecasts/Will X |x]]"), { kind: "saved", link: "Forecasts/Will X" });
  });

  const errors: [string, RegExp][] = [
    ["fc Will X?", /Start with a probability/],
    ["fc 30%", /Start with a probability/],
    ["fc 30%Q", /Start with a probability/],
    ["fc -5% Q", /Start with a probability/],
    ["fc +50 Q", /above 0% and below 100%/],
    ["fc 0:1 Q", /above 0% and below 100%/],
    ["fc 1:0 Q", /above 0% and below 100%/],
    ["fc 3:1", /Start with a probability or odds/],
    ["fc 0% Q", /above 0% and below 100%/],
    ["fc 100% Q", /above 0% and below 100%/],
    ["fc 150 Q", /above 0% and below 100%/],
    ["fc 30% Q | whatever", /Didn't understand "whatever"/],
    ["fc 30% Q | 2027-13-01", /Didn't understand "2027-13-01"/],
    ["fc 30% Q | 2027-02-30", /Didn't understand "2027-02-30"/],
    ["fc 30% Q | 27-02-01", /Didn't understand/],
    ["fc 30% Q | 2027-04-31", /Didn't understand/],
    ["fc 30% Q | 2027-03-00", /Didn't understand/],
    ["fc 30% Q | 2027-1-05", /Didn't understand/],
    ["fc 30% Q | #", /Didn't understand "#"/],
    ["fc 30% Q | topic:", /Didn't understand "topic:"/],
    ["fc [[]]", /Start with a probability/],
    ["fc   ", /Start with a probability/],
    ["fc | #Topic", /Start with a probability/],
  ];
  for (const [raw, msg] of errors) {
    it(`explains ${JSON.stringify(raw)}`, () => {
      const r = parseInline(raw);
      assert.equal(r?.kind, "error");
      assert.match((r as { message: string }).message, msg);
    });
  }

  it("accepts a leap day", () => assert.equal((parseInline("fc 30% Q | 2028-02-29") as { resolves: string }).resolves, "2028-02-29"));
});
