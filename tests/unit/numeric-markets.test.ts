import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BRACKET_SUM_RANGE, Interval, LIVE_EDGE, MarketCdf, RangeMarket, RangeSource, SERIES_STEP, describeRange, edgeInterval, guessStep,
  isotonic, kalshiInterval, liveEdges, marketCdf, marketCdfAt, marketQuantile, parseBracket, polymarketIntervals, rangeResolution,
  unitOf, valueRange,
} from "../../src/journal/numeric-markets";

const near = (a: number | undefined, b: number, eps = 1e-9) => assert.ok(a !== undefined && Math.abs(a - b) < eps, `${a} ≈ ${b}`);
const nearAll = (a: number[], b: number[], eps = 1e-9) => { assert.equal(a.length, b.length, `${a} vs ${b}`); a.forEach((x, i) => near(x, b[i], eps)); };
const iv = (lo: number | undefined, loIncl: boolean, hi: number | undefined, hiIncl: boolean): Interval => ({
  ...(lo !== undefined ? { lo } : {}), loIncl, ...(hi !== undefined ? { hi } : {}), hiIncl,
});
const mk = (id: string, i: Interval, p?: number, state: RangeMarket["state"] = "open"): RangeMarket => ({ id, name: id, iv: i, p, state });
const src = (kind: RangeSource["kind"], markets: RangeMarket[], s: Partial<RangeSource> = {}): RangeSource => ({
  spec: { provider: "kalshi", id: "KXEV" }, title: "What number?", kind, markets, step: 0, unit: "", ...s,
});
const cdfOf = (s: RangeSource, step = s.step): MarketCdf => {
  const c = marketCdf(s, step);
  if (typeof c === "string") throw new Error(c);
  return c;
};

// Real titles (Polymarket, 2026-12-07).
const BTC = ["<38,000", "38,000-40,000", "40,000-42,000", "42,000-44,000", "44,000-46,000", "46,000-48,000", "48,000-50,000", "50,000-52,000", "52,000-54,000", "54,000-56,000", ">56,000"];
const NYC = ["55°F or below", "56-57°F", "58-59°F", "60-61°F", "62-63°F", "64-65°F", "66-67°F", "68-69°F", "70-71°F", "72-73°F", "74°F or higher"];
const CPI = ["≤3.3%", "3.4%", "3.5%", "3.6%", "3.7%", "3.8%", "3.9%", "4.0%", "4.1%", "4.2%", "4.3%", "≥4.4%"];
const CUTS = ["0 (0 bps)", "1 (25 bps)", "2 (50 bps)", "3 (75 bps)", "4 (100 bps)", "5 (125 bps)", "12+ (300+ bps)", "6 (150 bps)", "7 (175 bps)", "8 (200 bps)", "9 (225 bps)", "10 (250 bps)", "11 (275 bps)"];
const CHINA_GDP = ["<1.0%", "1.0–2.0%", "2.0–3.0%", "3.0–4.0%", "4.0–5.0%", "5.0–6.0%", "6.0-7.0%", "7.0–8.0%", "8.0–9.0%", "9.0%+"];
const US_GDP = ["<1.5%", "1.5% to 2.0%", "2.0% to 2.5%", "2.5% to 3.0%", "3.0% to 3.5%", "3.5% to 4.0%", "≥4.0%"];
const JAPAN = ["<-3.2%", "-3.2%– -2.4%", "-2.4%– -1.6%", "-1.6%– -0.8%", "-0.8%–0.0%", "0.0%–0.8%", "0.8%–1.6%", "1.6%–2.4%", "2.4%–3.2%", "3.2%+"];
const CHINA_CPI = ["<-1.0%", "-0.9 – -0.5%", "-0.4 – 0.0%", "0.1 – 0.5%", "0.6 – 1.0%", "1.1 – 1.5%", "1.6 – 2.0%", "2.5%+", "2.0-2.4%"];

const brackets = (titles: string[], ps?: number[], s: Partial<RangeSource> = {}): RangeSource => {
  const r = polymarketIntervals(titles);
  if (typeof r === "string") throw new Error(r);
  return src("brackets", titles.map((t, i) => ({ id: t, name: t, iv: r.ivs[i], p: ps ? ps[i] : 1 / titles.length, state: "open" })), {
    spec: { provider: "polymarket", id: "ev" }, step: guessStep(r.ivs), unit: r.unit, ...s,
  });
};

describe("kalshiInterval", () => {
  it("reads each strike type", () => {
    assert.deepEqual(kalshiInterval({ strike_type: "greater", floor_strike: 3 }), iv(3, false, undefined, false));
    assert.deepEqual(kalshiInterval({ strike_type: "greater_or_equal", floor_strike: 3 }), iv(3, true, undefined, false));
    assert.deepEqual(kalshiInterval({ strike_type: "less", cap_strike: 66 }), iv(undefined, false, 66, false));
    assert.deepEqual(kalshiInterval({ strike_type: "less_or_equal", cap_strike: 66 }), iv(undefined, false, 66, true));
    assert.deepEqual(kalshiInterval({ strike_type: "between", floor_strike: 66, cap_strike: 67 }), iv(66, true, 67, true));
    assert.deepEqual(kalshiInterval({ strike_type: "GREATER", floor_strike: -100000 }), iv(-100000, false, undefined, false));
  });

  it("refuses other types and missing or bad strikes", () => {
    assert.equal(kalshiInterval({}), undefined);
    assert.equal(kalshiInterval({ strike_type: "custom", floor_strike: 1 }), undefined);
    assert.equal(kalshiInterval({ strike_type: "structured" }), undefined);
    assert.equal(kalshiInterval({ strike_type: "greater" }), undefined);
    assert.equal(kalshiInterval({ strike_type: "greater_or_equal", floor_strike: NaN }), undefined);
    assert.equal(kalshiInterval({ strike_type: "less" }), undefined);
    assert.equal(kalshiInterval({ strike_type: "less_or_equal", floor_strike: 2 }), undefined);
    assert.equal(kalshiInterval({ strike_type: "between", floor_strike: 66 }), undefined);
    assert.equal(kalshiInterval({ strike_type: "between", floor_strike: 68, cap_strike: 67 }), undefined);
  });
});

describe("parseBracket", () => {
  const p = (t: string) => parseBracket(t)?.iv;

  it("reads one-sided ranges in every spelling", () => {
    assert.deepEqual(p("<38,000"), iv(undefined, false, 38000, false));
    assert.deepEqual(p("< 1.5%"), iv(undefined, false, 1.5, false));
    assert.deepEqual(p("Under 50"), iv(undefined, false, 50, false));
    assert.deepEqual(p("≤3.3%"), iv(undefined, false, 3.3, true));
    assert.deepEqual(p("<=3.3%"), iv(undefined, false, 3.3, true));
    assert.deepEqual(p("55°F or below"), iv(undefined, false, 55, true));
    assert.deepEqual(p("8°C or below"), iv(undefined, false, 8, true));
    assert.deepEqual(p("2 or fewer"), iv(undefined, false, 2, true));
    assert.deepEqual(p(">56,000"), iv(56000, false, undefined, false));
    assert.deepEqual(p(">122k"), iv(122000, false, undefined, false));
    assert.deepEqual(p("Above 4%"), iv(4, false, undefined, false));
    assert.deepEqual(p("≥4.4%"), iv(4.4, true, undefined, false));
    assert.deepEqual(p("9.0%+"), iv(9, true, undefined, false));
    assert.deepEqual(p("400m+"), iv(4e8, true, undefined, false));
    assert.deepEqual(p("12+ (300+ bps)"), iv(12, true, undefined, false));
    assert.deepEqual(p("74°F or higher"), iv(74, true, undefined, false));
    assert.deepEqual(p("6 or more"), iv(6, true, undefined, false));
    assert.deepEqual(p("Negative"), iv(undefined, false, 0, false));
  });

  it("reads ranges with any dash or 'to', negatives and a suffix on one end", () => {
    assert.deepEqual(p("38,000-40,000"), iv(38000, true, 40000, true));
    assert.deepEqual(p("1.0–2.0%"), iv(1, true, 2, true));
    assert.deepEqual(p("1.5% to 2.0%"), iv(1.5, true, 2, true));
    assert.deepEqual(p("0 to 25k"), iv(0, true, 25000, true));
    assert.deepEqual(p("120–121k"), iv(120000, true, 121000, true));
    assert.deepEqual(p("1.2k-1.5k"), iv(1200, true, 1500, true));
    assert.deepEqual(p("-3.2%– -2.4%"), iv(-3.2, true, -2.4, true));
    assert.deepEqual(p("-0.9 – -0.5%"), iv(-0.9, true, -0.5, true));
    assert.deepEqual(p("-0.8%–0.0%"), iv(-0.8, true, 0, true));
    assert.deepEqual(p("−1.0 to 0"), iv(-1, true, 0, true));
    assert.deepEqual(p("56-57°F"), iv(56, true, 57, true));
    assert.deepEqual(p("$90,000 - $95,000"), iv(90000, true, 95000, true));
    assert.equal(parseBracket("56-57°F")!.dash, true);
  });

  it("reads single values, ignoring a note in brackets", () => {
    assert.deepEqual(p("3.4%"), iv(3.4, true, 3.4, true));
    assert.deepEqual(p("9°C"), iv(9, true, 9, true));
    assert.deepEqual(p("0 (0 bps)"), iv(0, true, 0, true));
    assert.equal(parseBracket("3.4%")!.dash, false);
  });

  it("knows the unit", () => {
    assert.equal(parseBracket("≤3.3%")!.unit, "%");
    assert.equal(parseBracket("56-57°F")!.unit, "°F");
    assert.equal(parseBracket("9°c")!.unit, "°C");
    assert.equal(parseBracket("$90,000 - $95,000")!.unit, "$");
    assert.equal(parseBracket("<38,000")!.unit, "");
    assert.equal(unitOf("65° or below"), "°");
  });

  it("refuses anything that isn't a number range", () => {
    for (const t of ["", "Other", "Person A", "No change", "50+ bps decrease", "Republican Wins", "Paxton 9-12%", "5-3", "3-3",
      "0.001 - 0.01 ETH", "<", ">abc", "≤x", "≥", "abc or more", "x or below", "EIP-4844 doesn't launch", "1-2-3"]) {
      assert.equal(parseBracket(t), undefined, t);
    }
  });
});

describe("polymarketIntervals", () => {
  it("treats ranges that share their ends as [lo, hi)", () => {
    const r = polymarketIntervals(BTC);
    assert.ok(typeof r !== "string");
    assert.deepEqual(r.ivs[1], iv(38000, true, 40000, false));
    assert.deepEqual(r.ivs[0], iv(undefined, false, 38000, false));
    assert.equal(r.unit, "");
  });

  it("keeps both ends when ranges leave a step between them", () => {
    const r = polymarketIntervals(NYC);
    assert.ok(typeof r !== "string");
    assert.deepEqual(r.ivs[1], iv(56, true, 57, true));
    assert.equal(r.unit, "°F");
  });

  it("refuses a title it can't read, or mixed units", () => {
    assert.match(polymarketIntervals(["<1", "1-2", "Other"]) as string, /Can't read the range "Other".*multiple-choice/);
    assert.match(polymarketIntervals(["<5°F", "5-6°C", ">6°C"]) as string, /different units \(°F, °C\)/);
  });
});

describe("guessStep", () => {
  const ivs = (titles: string[]) => { const r = polymarketIntervals(titles); if (typeof r === "string") throw new Error(r); return r.ivs; };

  it("reads the gap between ranges that include their ends", () => {
    assert.equal(guessStep(ivs(NYC)), 1);
    assert.equal(guessStep(ivs(CPI)), 0.1);
    assert.equal(guessStep(ivs(CUTS)), 1);
    assert.equal(guessStep(ivs(["<0.7%", "0.7-0.9%", "1.0-1.2%", ">1.2%"])), 0.1);
  });

  it("is continuous when ranges share their ends", () => {
    assert.equal(guessStep(ivs(BTC)), 0);
    assert.equal(guessStep(ivs(CHINA_GDP)), 0);
    assert.equal(guessStep(ivs(JAPAN)), 0);
  });

  it("knows Kalshi series whose steps the strikes don't show, in any case", () => {
    const fed = [iv(3.75, false, undefined, false), iv(4, false, undefined, false)];
    assert.equal(guessStep(fed, "KXFED"), 0.25);
    assert.equal(guessStep(fed, "kxfed"), 0.25);
    assert.equal(guessStep([iv(0, false, undefined, false)], "KXPAYROLLS"), 1000);
    assert.equal(SERIES_STEP.KXCPIYOY, 0.1);
  });

  it("otherwise guesses from the decimals of the bounds", () => {
    assert.equal(guessStep([iv(3, false, undefined, false), iv(3.1, false, undefined, false)], "KXUNKNOWN"), 0.1);
    assert.equal(guessStep([iv(3.75, false, undefined, false), iv(4, false, undefined, false)]), 0.01);
    assert.equal(guessStep([iv(-100000, false, undefined, false), iv(0, false, undefined, false)]), 1);
    assert.equal(guessStep([]), 0);
    assert.equal(guessStep([iv(1, true, 2, true), iv(2, true, 3, true)]), 1); // touching inclusive ranges: no gap, whole numbers
  });
});

describe("edges", () => {
  it("puts each bound halfway between possible answers", () => {
    assert.deepEqual(edgeInterval(iv(3, false, undefined, false), 0.1), { lo: 3.05, hi: undefined }); // above 3.0
    assert.deepEqual(edgeInterval(iv(66, true, 67, true), 1), { lo: 65.5, hi: 67.5 });
    assert.deepEqual(edgeInterval(iv(undefined, false, 66, false), 1), { lo: undefined, hi: 65.5 }); // below 66
    assert.deepEqual(edgeInterval(iv(4, false, undefined, false), 0.25), { lo: 4.125, hi: undefined });
    assert.deepEqual(edgeInterval(iv(38000, true, 40000, false), 0), { lo: 38000, hi: 40000 });
    assert.deepEqual(edgeInterval(iv(undefined, false, 3.3, true), 0.1), { lo: undefined, hi: 3.35 });
  });

  it("knows the answers a range holds", () => {
    assert.deepEqual(valueRange(iv(73, false, undefined, false), 1), { lo: 74, hi: undefined });
    assert.deepEqual(valueRange(iv(undefined, false, 66, false), 1), { lo: undefined, hi: 65 });
    assert.deepEqual(valueRange(iv(66, true, 67, true), 1), { lo: 66, hi: 67 });
    assert.deepEqual(valueRange(iv(64000, true, 66000, false), 0), { lo: 64000, hi: 66000 });
  });
});

describe("isotonic", () => {
  it("leaves a non-decreasing sequence alone and pools the ones that aren't", () => {
    assert.deepEqual(isotonic([0.1, 0.2, 0.3]), [0.1, 0.2, 0.3]);
    nearAll(isotonic([0.09, 0.03, 0.08, 0.13]), [0.06, 0.06, 0.08, 0.13]);
    nearAll(isotonic([0.5, 0.4, 0.3]), [0.4, 0.4, 0.4]);
    nearAll(isotonic([0.2, 0.1, 0.4, 0.3]), [0.15, 0.15, 0.35, 0.35]);
    assert.deepEqual(isotonic([]), []);
    assert.deepEqual(isotonic([0.7]), [0.7]);
  });
});

describe("marketCdf", () => {
  // Kalshi KXCPIYOY-like ladder: above 3.0 … 4.0, step 0.1; prices noisy (not monotone).
  const ladder = src("ladder", [
    mk("T3.0", iv(3, false, undefined, false), 0.99), mk("T3.4", iv(3.4, false, undefined, false), 0.97),
    mk("T3.5", iv(3.5, false, undefined, false), 0.9), mk("T3.6", iv(3.6, false, undefined, false), 0.92),
    mk("T3.7", iv(3.7, false, undefined, false), 0.5), mk("T3.9", iv(3.9, false, undefined, false), 0.1),
    mk("T4.0", iv(4, false, undefined, false)), // no price: skipped
    mk("T2.9", iv(2.9, false, undefined, false), 0.99, "yes"), // settled: left out
  ], { step: 0.1 });

  it("reads a ladder as P(answer ≤ edge) = 1 − P(above), made non-decreasing", () => {
    const c = cdfOf(ladder);
    nearAll(c.edges, [3.05, 3.45, 3.55, 3.65, 3.75, 3.95]);
    nearAll(c.cum, [0.01, 0.03, 0.09, 0.09, 0.5, 0.9]);
    assert.equal(c.lo, undefined);
  });

  it("reads 'below' strikes in a ladder, and averages two strikes at one edge", () => {
    const c = cdfOf(src("ladder", [mk("B", iv(undefined, false, 66, false), 0.2), mk("A", iv(67, false, undefined, false), 0.7), mk("A2", iv(67, false, undefined, false), 0.9)], { step: 1 }));
    nearAll(c.edges, [65.5, 67.5]);
    nearAll(c.cum, [0.2, 0.2]); // 1 − 0.7 and 1 − 0.9 averaged
  });

  it("clamps a ladder to 0–1 and needs two thresholds", () => {
    const c = cdfOf(src("ladder", [mk("A", iv(1, false, undefined, false), 1.2), mk("B", iv(2, false, undefined, false), -0.1)]));
    nearAll(c.cum, [0, 0.95].map((x) => Math.max(0, x)), 0.06);
    assert.ok(c.cum.every((x) => x >= 0 && x <= 1));
    assert.match(marketCdf(src("ladder", [mk("A", iv(1, false, undefined, false), 0.5)]), 0) as string, /fewer than two thresholds/);
    assert.match(marketCdf(src("ladder", [mk("A", iv(1, false, undefined, false), 0.5), mk("B", iv(1, false, undefined, false), 0.4)]), 0) as string, /fewer than two/);
  });

  it("refuses a ladder with a bounded range in it", () => {
    assert.match(marketCdf(src("ladder", [mk("A", iv(1, false, undefined, false), 0.5), mk("B", iv(1, true, 2, true), 0.4)]), 0) as string, /mixes ranges with thresholds/);
  });

  it("reads Kalshi weather brackets with step 1, scaling the prices to 100%", () => {
    const s = src("brackets", [
      mk("T66", iv(undefined, false, 66, false), 0.05), mk("B66.5", iv(66, true, 67, true), 0.5),
      mk("B68.5", iv(68, true, 69, true), 0.3), mk("T69", iv(69, false, undefined, false), 0.25),
    ], { step: 1 });
    const c = cdfOf(s);
    nearAll(c.edges, [65.5, 67.5, 69.5]);
    nearAll(c.cum, [0.05 / 1.1, 0.55 / 1.1, 0.85 / 1.1]);
    assert.equal(c.lo, undefined);
    assert.equal(c.hi, undefined);
    assert.match(marketCdf(s, 0) as string, /Set the step/); // with step 0 they don't fit
  });

  it("reads Polymarket brackets of each kind", () => {
    const btc = cdfOf(brackets(BTC));
    assert.equal(btc.edges.length, 10);
    near(btc.edges[0], 38000);
    near(btc.cum[9], 10 / 11);
    const nyc = cdfOf(brackets(NYC));
    near(nyc.edges[0], 55.5);
    near(nyc.edges[1], 57.5);
    const cpi = cdfOf(brackets(CPI));
    nearAll(cpi.edges.slice(0, 3), [3.35, 3.45, 3.55]);
    const cuts = cdfOf(brackets(CUTS)); // out of order on the page; sorted
    nearAll(cuts.edges.slice(0, 2), [0.5, 1.5]);
    near(cuts.lo, -0.5); // closed lowest range: nothing below 0
    assert.equal(cuts.hi, undefined);
    for (const t of [CHINA_GDP, US_GDP, JAPAN]) assert.ok(typeof marketCdf(brackets(t), guessStep((polymarketIntervals(t) as { ivs: Interval[] }).ivs)) !== "string");
  });

  it("refuses brackets that overlap, leave a gap, are too few, or whose prices are far from 100%", () => {
    assert.match(marketCdf(brackets(CHINA_CPI), 0.1) as string, /don't fit together/);
    assert.match(marketCdf(brackets(NYC), 2) as string, /don't fit together.*Check the step/);
    assert.match(marketCdf(brackets(["<1", "1-2", ">2"], [0.5, 0.5, 0.5]), 0) as string, /add up to 150%/);
    assert.match(marketCdf(brackets(["<1", "1-2", ">2"], [0.2, 0.2, 0.2]), 0) as string, /add up to 60%/);
    const ok = brackets(["<1", "1-2", ">2"], [BRACKET_SUM_RANGE[1] / 3, BRACKET_SUM_RANGE[1] / 3, BRACKET_SUM_RANGE[1] / 3]);
    assert.ok(typeof marketCdf(ok, 0) !== "string");
    assert.match(marketCdf(brackets(["<1", ">1"]), 0) as string, /fewer than three/);
    const settled = brackets(["<1", "1-2", "2-3", ">3"]);
    settled.markets[0].state = "no";
    settled.markets[1].state = "no";
    assert.match(marketCdf(settled, 0) as string, /fewer than three/);
  });

  it("counts a range without a price as 0", () => {
    const c = cdfOf(brackets(["<1", "1-2", ">2"], [0.5, undefined as unknown as number, 0.5]));
    nearAll(c.cum, [0.5, 0.5]);
  });
});

describe("live edges and the market's quantiles", () => {
  it("keeps only the edges the market isn't sure about yet", () => {
    const c: MarketCdf = { edges: [1, 2, 3, 4, 5], cum: [0, 0.005, LIVE_EDGE, 0.99, 1], lo: 0 };
    assert.deepEqual(liveEdges(c), { edges: [3, 4], cum: [0.01, 0.99] });
  });

  it("interpolates inside ranges, with outer ranges as wide as their neighbours", () => {
    const c: MarketCdf = { edges: [10, 20, 30], cum: [0.2, 0.5, 0.9] };
    near(marketQuantile(c, 0.5), 20);
    near(marketQuantile(c, 0.35), 15);
    near(marketQuantile(c, 0.1), 5); // below 10: a range 10 wide holds 20%
    near(marketQuantile(c, 0), 0);
    near(marketQuantile(c, 0.95), 35);
    near(marketQuantile(c, 1), 40);
    near(marketQuantile(c, 1.5), 40);
    near(marketQuantile(c, -1), 0);
    near(marketCdfAt(c, 15), 0.35);
    near(marketCdfAt(c, 5), 0.1);
    assert.equal(marketCdfAt(c, -1), 0);
    assert.equal(marketCdfAt(c, 41), 1);
    near(marketCdfAt(c, 35), 0.95);
  });

  it("uses closed ends, and copes with flat stretches", () => {
    const c: MarketCdf = { edges: [0.5, 1.5], cum: [0.6, 0.9], lo: -0.5, hi: 2.5 };
    near(marketQuantile(c, 0.3), 0);
    near(marketQuantile(c, 0.95), 2);
    near(marketCdfAt(c, 0), 0.3);
    const flat: MarketCdf = { edges: [1, 2, 3], cum: [0.4, 0.4, 0.4] };
    near(marketQuantile(flat, 0.4), 0.0 + 1 * 1); // the first edge where it reaches 40%
    const zero: MarketCdf = { edges: [1, 2], cum: [0, 1] };
    near(marketQuantile(zero, 0), 0);
    near(marketQuantile(zero, 0.5), 1.5);
  });
});

describe("rangeResolution", () => {
  it("waits while anything trades, and uses Kalshi's value once settled", () => {
    const s = src("ladder", [mk("A", iv(3, false, undefined, false), 0.5), mk("B", iv(4, false, undefined, false), 0.1)], { step: 0.1 });
    assert.equal(rangeResolution(s, 0.1), null);
    assert.equal(rangeResolution(src("ladder", []), 0), null);
    const settled = { ...s, markets: s.markets.map((m) => ({ ...m, state: "no" as const })), value: 3.7 };
    assert.deepEqual(rangeResolution(settled, 0.1), { value: 3.7 });
  });

  it("is void when every market was voided", () => {
    assert.deepEqual(rangeResolution(src("brackets", [mk("A", iv(undefined, false, 1, false), undefined, "void"), mk("B", iv(1, true, undefined, false), undefined, "void")]), 0), { void: true });
  });

  it("takes the bracket that settled YES, pinned when it's one step wide", () => {
    const nyc = brackets(NYC);
    nyc.markets.forEach((m, i) => { m.state = i === 6 ? "yes" : "no"; });
    assert.deepEqual(rangeResolution(nyc, 1), { lo: 66, hi: 67 });
    const cpi = brackets(CPI);
    cpi.markets.forEach((m, i) => { m.state = i === 4 ? "yes" : "no"; });
    assert.deepEqual(rangeResolution(cpi, 0.1), { value: 3.7 });
    const btc = brackets(BTC);
    btc.markets.forEach((m, i) => { m.state = i === 0 ? "yes" : "no"; });
    assert.deepEqual(rangeResolution(btc, 0), { lo: undefined, hi: 38000 });
    btc.markets.forEach((m) => { m.state = "no"; });
    assert.equal(rangeResolution(btc, 0), null); // none won: left for you
    btc.markets[0].state = "yes"; btc.markets[1].state = "yes";
    assert.equal(rangeResolution(btc, 0), null); // two won
  });

  it("narrows a settled ladder from both sides", () => {
    const fed = src("ladder", [3.5, 3.75, 4, 4.25].map((k) => mk(`T${k}`, iv(k, false, undefined, false), undefined, k < 4 ? "yes" : "no")), { step: 0.25 });
    assert.deepEqual(rangeResolution(fed, 0.25), { value: 4 }); // above 3.75 yes, above 4 no → 4.00
    const pay = src("ladder", [0, 50000].map((k) => mk(`T${k}`, iv(k, false, undefined, false), undefined, k < 50000 ? "yes" : "no")), { step: 1000 });
    assert.deepEqual(rangeResolution(pay, 1000), { lo: 1000, hi: 50000 });
    const allYes = src("ladder", [1, 2].map((k) => mk(`T${k}`, iv(k, false, undefined, false), undefined, "yes")), { step: 0 });
    assert.deepEqual(rangeResolution(allYes, 0), { lo: 2, hi: undefined });
    const below = src("ladder", [mk("B5", iv(undefined, false, 5, false), undefined, "yes"), mk("B3", iv(undefined, false, 3, false), undefined, "no")], { step: 1 });
    assert.deepEqual(rangeResolution(below, 1), { lo: 3, hi: 4 });
    const contra = src("ladder", [mk("T3", iv(3, false, undefined, false), undefined, "no"), mk("T4", iv(4, false, undefined, false), undefined, "yes")], { step: 1 });
    assert.equal(rangeResolution(contra, 1), null); // says ≤ 3 and ≥ 5
    const someVoid = src("ladder", [mk("T3", iv(3, false, undefined, false), undefined, "void"), mk("T4", iv(4, false, undefined, false), undefined, "no")], { step: 0 });
    assert.deepEqual(rangeResolution(someVoid, 0), { lo: undefined, hi: 4 });
  });

  it("ignores a non-finite value", () => {
    const s = src("brackets", [mk("A", iv(undefined, false, 1, false), undefined, "yes"), mk("B", iv(1, true, undefined, false), undefined, "no")], { value: NaN });
    assert.deepEqual(rangeResolution(s, 0), { lo: undefined, hi: 1 });
  });
});

describe("describeRange", () => {
  it("says what kind of event and how many markets trade", () => {
    const s = src("ladder", [mk("A", iv(1, false, undefined, false), 0.5), mk("B", iv(2, false, undefined, false), 0.2, "no")], { title: "CPI", endDate: "2026-12-10" });
    assert.equal(describeRange(s, "Kalshi"), "Kalshi event: CPI · 1 threshold trading · ends 2026-12-10");
    assert.equal(describeRange(brackets(BTC), "Polymarket"), "Polymarket event: What number? · 11 ranges trading");
  });
});

// ---------- Lookups (fake HTTP) ----------

import { afterEach } from "node:test";
import { __setRequestHandler } from "obsidian";
import { KB, ok, routes } from "../helpers";
import { lookupRange } from "../../src/journal/markets";

describe("lookupRange", () => {
  afterEach(() => __setRequestHandler(null));
  const km = (ticker: string, m: Record<string, unknown>) => ({ ticker, yes_bid_dollars: "0.40", yes_ask_dollars: "0.44", expected_expiration_time: "2026-12-10T13:30:00Z", ...m });
  const kev = (event: Record<string, unknown>, markets: unknown[]) => ok({ event: { event_ticker: "KXCPIYOY-26NOV", title: "CPI YoY in November", mutually_exclusive: false, ...event }, markets });

  it("reads a Kalshi ladder, with the series step and the unit", async () => {
    routes({ "/events/KXCPIYOY-26NOV": kev({}, [
      km("KXCPIYOY-26NOV-T3.5", { strike_type: "greater", floor_strike: 3.5, yes_sub_title: "Above 3.5%" }),
      km("KXCPIYOY-26NOV-T3.6", { strike_type: "greater", floor_strike: 3.6, yes_sub_title: "Above 3.6%", yes_bid_dollars: "0.2", yes_ask_dollars: "0.24" }),
    ]) });
    const s = await lookupRange({ provider: "kalshi", id: "KXCPIYOY-26NOV" }, KB);
    assert.equal(s.kind, "ladder");
    assert.equal(s.step, 0.1);
    assert.equal(s.unit, "%");
    assert.equal(s.endDate, "2026-12-10");
    assert.equal(s.value, undefined);
    assert.deepEqual(s.markets.map((m) => [m.id, m.state]), [["KXCPIYOY-26NOV-T3.5", "open"], ["KXCPIYOY-26NOV-T3.6", "open"]]);
    near(s.markets[0].p, 0.42);
    near(s.markets[1].p, 0.22);
  });

  it("reads Kalshi brackets, and the value once settled", async () => {
    routes({ "/events/KXHIGHNY-26DEC07": kev({ event_ticker: "KXHIGHNY-26DEC07", title: "NYC high", mutually_exclusive: true }, [
      km("T66", { strike_type: "less", cap_strike: 66, yes_sub_title: "65° or below", result: "no", expiration_value: "67.00" }),
      km("B66.5", { strike_type: "between", floor_strike: 66, cap_strike: 67, yes_sub_title: "66° to 67°", result: "yes", expiration_value: "67.00" }),
      km("B68.5", { strike_type: "between", floor_strike: 68, cap_strike: 69, yes_sub_title: "68° to 69°", result: "no" }),
      km("T69", { strike_type: "greater", floor_strike: 69, yes_sub_title: "70° or above", result: "no" }),
    ]) });
    const s = await lookupRange({ provider: "kalshi", id: "KXHIGHNY-26DEC07" }, KB);
    assert.equal(s.kind, "brackets");
    assert.equal(s.step, 1);
    assert.equal(s.unit, "°");
    assert.equal(s.value, 67);
    assert.ok(s.markets.every((m) => m.p === undefined));
    assert.deepEqual(rangeResolution(s, s.step), { value: 67 });
  });

  it("follows a market ticker to its event", async () => {
    routes({
      "/events/KXFED-26DEC-T4.00": { status: 404, json: null },
      "/markets/KXFED-26DEC-T4.00": kalshiMarketOk({ ticker: "KXFED-26DEC-T4.00", event_ticker: "KXFED-26DEC" }),
      "/events/KXFED-26DEC": kev({ event_ticker: "KXFED-26DEC", title: "Fed rate" }, [
        km("KXFED-26DEC-T4.00", { strike_type: "greater", floor_strike: 4, yes_sub_title: "Above 4.00%" }),
        km("KXFED-26DEC-T4.25", { strike_type: "greater", floor_strike: 4.25, yes_sub_title: "Above 4.25%" }),
      ]),
    });
    const s = await lookupRange({ provider: "kalshi", id: "KXFED-26DEC-T4.00" }, KB);
    assert.equal(s.spec.id, "KXFED-26DEC");
    assert.equal(s.step, 0.25);
  });

  it("refuses Kalshi events that aren't ranges", async () => {
    routes({ "/events/KXWC-30": kev({ event_ticker: "KXWC-30", mutually_exclusive: true }, [km("KXWC-30-ESP", { yes_sub_title: "Spain" })]) });
    await assert.rejects(lookupRange({ provider: "kalshi", id: "KXWC-30" }, KB), /aren't number ranges/);
    routes({ "/events/KXE": kev({ event_ticker: "KXE", mutually_exclusive: false }, [km("A", { strike_type: "between", floor_strike: 1, cap_strike: 2 })]) });
    await assert.rejects(lookupRange({ provider: "kalshi", id: "KXE" }, KB), /more than one of which can win/);
    routes({ "/events/KXE": kev({ event_ticker: "KXE" }, []) });
    await assert.rejects(lookupRange({ provider: "kalshi", id: "KXE" }, KB), /has no markets/);
    routes({ "/events/KXE": kev({ event_ticker: "KXE" }, [km("A", { strike_type: "greater", floor_strike: 1, yes_sub_title: "Above 1%" }), km("B", { strike_type: "greater", floor_strike: 2, yes_sub_title: "Above 2°" })]) });
    assert.equal((await lookupRange({ provider: "kalshi", id: "KXE" }, KB)).unit, ""); // mixed: no guess
  });

  it("refuses Manifold", async () => {
    await assert.rejects(lookupRange({ provider: "manifold", id: "x" }, KB), /Manifold questions can't back a number forecast/);
  });

  const gm = (title: string, m: Record<string, unknown> = {}) => ({ slug: `btc-${title}`, groupItemTitle: title, bestBid: "0.1", bestAsk: "0.12", outcomePrices: '["0.11","0.89"]', closed: false, ...m });

  it("reads Polymarket brackets, leaving out placeholders and archived markets", async () => {
    routes({ "/events/slug/btc": ok({ slug: "btc", title: "Bitcoin on Dec 13", negRisk: true, endDate: "2026-12-13T17:00:00Z", markets: [
      gm("<38,000"), gm("38,000-40,000"), gm("40,000-42,000"), gm(">42,000"),
      gm("Person A", { active: false }), gm("old", { archived: true }),
    ] }) });
    const s = await lookupRange({ provider: "polymarket", id: "btc" }, KB);
    assert.equal(s.kind, "brackets");
    assert.equal(s.markets.length, 4);
    assert.equal(s.step, 0);
    assert.equal(s.min, undefined);
    assert.equal(s.url, "https://polymarket.com/event/btc");
    assert.equal(s.endDate, "2026-12-13");
    near(s.markets[0].p, 0.11);
  });

  it("knows the lowest possible answer and a settled bracket", async () => {
    routes({ "/events/slug/cuts": ok({ slug: "cuts", negRisk: true, markets: [
      gm("0 (0 bps)", { closed: true, outcomePrices: '["1","0"]' }), gm("1 (25 bps)", { closed: true, outcomePrices: '["0","1"]' }), gm("2+ (50+ bps)", { closed: true, outcomePrices: '["0","1"]' }),
    ] }) });
    const s = await lookupRange({ provider: "polymarket", id: "cuts" }, KB);
    assert.equal(s.min, 0);
    assert.equal(s.title, "cuts");
    assert.deepEqual(rangeResolution(s, s.step), { value: 0 });
  });

  it("refuses Polymarket events that aren't one number", async () => {
    routes({ "/events/slug/e": ok({ slug: "e", negRisk: false, markets: [gm("<1"), gm("1-2"), gm(">2")] }) });
    await assert.rejects(lookupRange({ provider: "polymarket", id: "e" }, KB), /More than one range/);
    routes({ "/events/slug/e": ok({ slug: "e", negRisk: true, markets: [gm("No change"), gm("25 bps decrease")] }) });
    await assert.rejects(lookupRange({ provider: "polymarket", id: "e" }, KB), /Can't read the range "No change"/);
    routes({ "/events/slug/e": ok({ slug: "e", negRisk: true, markets: [gm("", { question: "Up 1%?" }), gm("<1")] }) });
    await assert.rejects(lookupRange({ provider: "polymarket", id: "e" }, KB), /Can't read the range "Up 1%\?"/);
  });
});

const kalshiMarketOk = (m: Record<string, unknown>) => ok({ market: { title: "Test", ...m } });
