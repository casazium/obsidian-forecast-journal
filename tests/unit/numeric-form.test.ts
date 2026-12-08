import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  bucketRows, levelName, marketPoints, numericSavedMessage, parseAnswer, parsePoints, parseSettings, roundTo,
} from "../../src/journal/numeric-form";
import { Dist, LEVELS_3, LEVELS_5, levelsFor } from "../../src/journal/numeric";
import { MarketCdf } from "../../src/journal/numeric-markets";
import { buildNumericChartModel, niceTicks } from "../../src/journal/chart-model";
import { numericFromFrontmatter, NumericForecast } from "../../src/journal/numeric-note";
import { AttentionItem, NumericAttentionItem, mergeAttention } from "../../src/journal/attention";
import { isDue } from "../../src/journal/schema";

const near = (a: number | undefined, b: number, eps = 1e-9) => assert.ok(a !== undefined && Math.abs(a - b) < eps, `${a} ≈ ${b}`);
const dist = (qs: number[], d: Partial<Dist> = {}): Dist => ({ qs, levels: levelsFor(qs.length)!, step: 0, ...d });
const S = { unit: "%", step: 0.1 };

describe("parseSettings", () => {
  it("reads unit, step and bounds, trimming the unit", () => {
    assert.deepEqual(parseSettings(" % ", "0.1", "0", "20"), { unit: "%", step: 0.1, min: 0, max: 20 });
    assert.deepEqual(parseSettings("", "", "", ""), { unit: "", step: 0 });
    assert.deepEqual(parseSettings("$", "1k", "", ""), { unit: "$", step: 1000 });
    assert.deepEqual(parseSettings("°F", "1", "-40", ""), { unit: "°F", step: 1, min: -40 });
  });
  it("refuses a negative or unreadable step and unreadable bounds", () => {
    assert.match(parseSettings("", "-1", "", "") as string, /step/);
    assert.match(parseSettings("", "abc", "", "") as string, /step/);
    assert.match(parseSettings("", "1", "low", "") as string, /lowest/);
    assert.match(parseSettings("", "1", "", "high") as string, /highest/);
  });
  it("refuses bounds the wrong way round or equal", () => {
    assert.match(parseSettings("", "1", "10", "5") as string, /below the highest/);
    assert.match(parseSettings("", "1", "5", "5") as string, /below the highest/);
  });
});

describe("levelName", () => {
  it("names each level, the median specially", () => {
    assert.deepEqual(LEVELS_5.map(levelName), ["10%", "25%", "50% (median)", "75%", "90%"]);
    assert.equal(levelName(0.33), "33%");
  });
});

describe("parsePoints", () => {
  it("reads 3 or 5 points with units and suffixes", () => {
    assert.deepEqual(parsePoints(["3.4%", "3.7", " 4.1 % "], S), [3.4, 3.7, 4.1]);
    assert.deepEqual(parsePoints(["1k", "2k", "2.5k", "3k", "5k"], { unit: "", step: 0 }), [1000, 2000, 2500, 3000, 5000]);
  });
  it("names the missing or unreadable point", () => {
    assert.equal(parsePoints(["3.4", "", "4.1"], S), "Enter your 50% (median) point.");
    assert.equal(parsePoints(["3.4", "3.7", "x"], S), "Your 90% point isn't a number.");
    assert.equal(parsePoints(["3.4", "3.5", "", "3.9", "4.1"], S), "Enter your 50% (median) point.");
  });
  it("refuses the wrong count", () => {
    assert.match(parsePoints(["1", "2"], S) as string, /10%, 50% and 90%/);
    assert.match(parsePoints(["1", "2", "3", "4"], S) as string, /10%, 50% and 90%/);
  });
  it("passes on quantileProblem's checks: order, ties, bounds", () => {
    assert.match(parsePoints(["4", "3", "5"], S) as string, /at least the one before/);
    assert.match(parsePoints(["3", "3", "5"], { unit: "", step: 0 }) as string, /steps/);
    assert.deepEqual(parsePoints(["3", "3", "5"], { unit: "", step: 1 }), [3, 3, 5]);
    assert.match(parsePoints(["-1", "3", "5"], { unit: "", step: 1, min: 0 }) as string, /below the lowest/);
    assert.match(parsePoints(["1", "3", "50"], { unit: "", step: 1, max: 10 }) as string, /above the highest/);
  });
});

describe("roundTo", () => {
  it("rounds to the step without float noise", () => {
    assert.equal(roundTo(3.7499, 0.1), 3.7);
    assert.equal(roundTo(3.75, 0.25), 3.75);
    assert.equal(roundTo(3.88, 0.25), 4);
    assert.equal(roundTo(0.30000000000000004, 0.1), 0.3);
    assert.equal(roundTo(123_456, 1000), 123_000);
  });
  it("keeps 4 significant digits for continuous answers", () => {
    assert.equal(roundTo(65_432.1, 0), 65_430);
    assert.equal(roundTo(0.0123456, 0), 0.01235);
    assert.equal(roundTo(0, 0), 0);
    assert.equal(roundTo(-2.34567, 0), -2.346);
  });
});

describe("marketPoints", () => {
  const c: MarketCdf = { edges: [3.35, 3.45, 3.55, 3.65, 3.75, 3.85, 3.95], cum: [0.05, 0.1, 0.3, 0.5, 0.7, 0.9, 0.95] };
  it("gives the market's points at your levels, rounded to the step", () => {
    assert.deepEqual(marketPoints(c, LEVELS_3, S), [3.45, 3.65, 3.85]);
    const five = marketPoints(c, LEVELS_5, S)!;
    assert.equal(five.length, 5);
    assert.deepEqual([five[0], five[2], five[4]], [3.45, 3.65, 3.85]);
  });
  it("clips to your bounds", () => {
    assert.deepEqual(marketPoints(c, LEVELS_3, { ...S, min: 3.6 }), [3.6, 3.65, 3.85]);
    assert.deepEqual(marketPoints(c, LEVELS_3, { ...S, max: 3.8 }), [3.45, 3.65, 3.8]);
  });
  it("reproduces the market's chances closely, even in a narrow market", () => {
    const narrow: MarketCdf = { edges: [3.55, 3.65, 3.75, 3.85], cum: [0.1, 0.38, 0.97, 0.99] };
    const qs = marketPoints(narrow, LEVELS_3, S)!;
    const rows = bucketRows(dist(qs, { step: 0.1 }), "%", narrow);
    assert.ok(Math.abs(rows[0].you - rows[0].market!) < 0.08, JSON.stringify(rows));
    assert.ok(Math.abs(rows[rows.length - 1].you - rows[rows.length - 1].market!) < 0.08, JSON.stringify(rows));
  });
  it("gives nothing without a reading, or when the points wouldn't be a valid forecast", () => {
    assert.equal(marketPoints(undefined, LEVELS_3, S), undefined);
    assert.equal(marketPoints({ edges: [3.65], cum: [0.5] }, LEVELS_3, S), undefined);
    // All the market's mass inside one step: with a continuous scale the points would tie.
    assert.equal(marketPoints({ edges: [1, 1.0001], cum: [0.05, 0.95] }, LEVELS_3, { unit: "", step: 0 }), undefined);
  });
});

describe("bucketRows", () => {
  it("cuts at your points: 10 / 40 / 40 / 10", () => {
    const rows = bucketRows(dist([3, 4, 5]), "%");
    assert.deepEqual(rows.map((r) => r.label), ["below 3%", "3 – 4%", "4 – 5%", "above 5%"]);
    rows.forEach((r, i) => near(r.you, [0.1, 0.4, 0.4, 0.1][i]));
    assert.ok(rows.every((r) => r.market === undefined));
  });
  it("the same with a step, and with five points", () => {
    const rows = bucketRows(dist([3.4, 3.7, 4.1], { step: 0.1 }), "%");
    assert.deepEqual(rows.map((r) => r.label), ["below 3.4%", "3.4 – 3.7%", "3.7 – 4.1%", "above 4.1%"]);
    rows.forEach((r, i) => near(r.you, [0.1, 0.4, 0.4, 0.1][i]));
    const five = bucketRows(dist([1, 2, 3, 4, 5]), "");
    five.forEach((r, i) => near(r.you, [0.1, 0.15, 0.25, 0.25, 0.15, 0.1][i]));
  });
  it("puts $ on every number and other units once", () => {
    assert.deepEqual(bucketRows(dist([1, 2, 3]), "$").map((r) => r.label), ["below $1", "$1 – $2", "$2 – $3", "above $3"]);
    assert.deepEqual(bucketRows(dist([1, 2, 3]), "cars").map((r) => r.label), ["below 1 cars", "1 – 2 cars", "2 – 3 cars", "above 3 cars"]);
  });
  it("adds the market's chance for each stretch, summing to 1", () => {
    const c: MarketCdf = { edges: [2.5, 3.5, 4.5, 5.5], cum: [0.2, 0.5, 0.8, 0.95] };
    const rows = bucketRows(dist([3, 4, 5]), "", c);
    assert.ok(rows.every((r) => r.market !== undefined && r.market >= 0));
    near(rows.reduce((a, r) => a + r.market!, 0), 1);
    near(rows[0].market!, 0.35);
  });
  it("ignores a market with too little of a reading", () => {
    assert.ok(bucketRows(dist([3, 4, 5]), "", { edges: [4], cum: [0.5] }).every((r) => r.market === undefined));
  });
  it("merges equal points (allowed with a step)", () => {
    const rows = bucketRows(dist([2, 2, 3], { step: 1 }), "");
    assert.deepEqual(rows.map((r) => r.label), ["below 2", "2 – 3", "above 3"]);
    near(rows.reduce((a, r) => a + r.you, 0), 1);
  });
});

describe("numericSavedMessage", () => {
  it("mentions the market's median, after you saved in blind mode", () => {
    assert.equal(numericSavedMessage("3 – 5 (median 4)", undefined), "Forecast saved: 3 – 5 (median 4).");
    assert.equal(numericSavedMessage("3 – 5", "4.2"), "Forecast saved: 3 – 5 · market median 4.2.");
    assert.equal(numericSavedMessage("3 – 5", "4.2", true), "Forecast saved: 3 – 5. The market's median was 4.2.");
  });
});

describe("parseAnswer", () => {
  it("reads a single number, with units and suffixes", () => {
    assert.deepEqual(parseAnswer("3.7"), { value: 3.7 });
    assert.deepEqual(parseAnswer(" 3.7% "), { value: 3.7 });
    assert.deepEqual(parseAnswer("$65k"), { value: 65000 });
    assert.deepEqual(parseAnswer("-2"), { value: -2 });
    assert.deepEqual(parseAnswer("−2"), { value: -2 });
  });
  it("reads a range in several spellings", () => {
    assert.deepEqual(parseAnswer("66-67"), { lo: 66, hi: 67 });
    assert.deepEqual(parseAnswer("66 – 67"), { lo: 66, hi: 67 });
    assert.deepEqual(parseAnswer("64k to 66k"), { lo: 64000, hi: 66000 });
    assert.deepEqual(parseAnswer("-3 - -1"), { lo: -3, hi: -1 });
    assert.deepEqual(parseAnswer("5-5"), { value: 5 });
  });
  it("reads open ranges", () => {
    assert.deepEqual(parseAnswer("under 38000"), { hi: 38000 });
    assert.deepEqual(parseAnswer("< 3"), { hi: 3 });
    assert.deepEqual(parseAnswer("2.5% or less"), { hi: 2.5 });
    assert.deepEqual(parseAnswer("above 4.4"), { lo: 4.4 });
    assert.deepEqual(parseAnswer("4.4 or more"), { lo: 4.4 });
    assert.deepEqual(parseAnswer(">=100"), { lo: 100 });
    assert.deepEqual(parseAnswer("<= 7"), { hi: 7 });
  });
  it("refuses empty, words, and backwards ranges", () => {
    assert.equal(parseAnswer("  "), "Enter the answer.");
    assert.equal(parseAnswer("about four"), "The answer isn't a number.");
    assert.equal(parseAnswer("under lots"), "The answer isn't a number.");
    assert.equal(parseAnswer("lots or more"), "The answer isn't a number.");
    assert.equal(parseAnswer("a to b"), "The answer isn't a number.");
    assert.equal(parseAnswer("67-66"), "The range's low end is above its high end.");
  });
});

// ---------- Chart model ----------

const DAY = 86_400_000;
const nf = (fm: Record<string, unknown>): NumericForecast => numericFromFrontmatter("F/x.md", "x", {
  type: "forecast", kind: "number", question: "Q", value_unit: "%", value_step: 0.1, quantiles: [3.4, 3.7, 4.1], status: "open",
  history: ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1 · mkt 3.45:10% 3.55:30% 3.65:50% 3.75:70% 3.85:90%", "2026-12-03 10:00 · q 3.5 / 3.8 / 4.2"], ...fm,
})!;

describe("niceTicks", () => {
  it("gives round values inside the range", () => {
    assert.deepEqual(niceTicks(0, 100), [0, 25, 50, 75, 100]);
    assert.deepEqual(niceTicks(3.3, 4.3), [3.5, 3.75, 4, 4.25]);
    assert.deepEqual(niceTicks(3.3, 4.3, 6), [3.4, 3.6, 3.8, 4, 4.2]);
    assert.deepEqual(niceTicks(-1, 1), [-1, -0.5, 0, 0.5, 1]);
    for (const t of niceTicks(61_000, 69_500)) assert.ok(t >= 61_000 && t <= 69_500 && t % 500 === 0);
  });
  it("gives the one value for an empty range", () => {
    assert.deepEqual(niceTicks(5, 5), [5]);
    assert.deepEqual(niceTicks(5, 4), [5]);
  });
  it("never gives more than about max ticks", () => {
    for (const [lo, hi] of [[0, 1], [0, 7], [0.001, 0.0093], [12, 9876]]) assert.ok(niceTicks(lo, hi).length <= 6, `${lo}-${hi}`);
  });
});

describe("buildNumericChartModel", () => {
  const now = new Date("2026-12-05T10:00").getTime();
  it("draws your bands per point and holds the last until now", () => {
    const m = buildNumericChartModel(nf({}), now)!;
    assert.equal(m.you.length, 2);
    assert.equal(m.you[0].to, m.you[1].from);
    assert.equal(m.you[1].to, now);
    assert.equal(m.end.kind, "now");
    near(m.you[0].lo80, 3.4); near(m.you[0].mid, 3.7); near(m.you[0].hi80, 4.1);
    assert.ok(m.you[0].lo80 < m.you[0].lo50 && m.you[0].lo50 < m.you[0].mid && m.you[0].mid < m.you[0].hi50 && m.you[0].hi50 < m.you[0].hi80);
    assert.equal(m.result, undefined);
  });
  it("has the market only where a point had a reading", () => {
    const m = buildNumericChartModel(nf({}), now)!;
    assert.equal(m.market.length, 1);
    near(m.market[0].mid, 3.65);
    assert.equal(m.market[0].from, m.you[0].from);
  });
  it("spans every band and the answer, padded, with ticks inside", () => {
    const m = buildNumericChartModel(nf({ status: "resolved", result_value: 4.6, resolved_at: "2026-12-04 12:00" }), now)!;
    assert.ok(m.y0 < 3.4 && m.y1 > 4.6);
    assert.ok(m.yTicks.every((t) => t >= m.y0 && t <= m.y1));
    assert.deepEqual(m.result, { lo: 4.6, hi: 4.6 });
    assert.equal(m.end.kind, "resolved");
    assert.equal(m.end.t, new Date("2026-12-04T12:00").getTime());
  });
  it("keeps a range answer's open end open, and stays inside the note's bounds", () => {
    const m = buildNumericChartModel(nf({ status: "resolved", result_range: [null, 3], value_min: 3.3, resolved_at: "2026-12-04 12:00" }), now)!;
    assert.deepEqual(m.result, { hi: 3 });
    assert.equal(m.y0, 3.3);
  });
  it("stays under the note's ceiling, and a range answer with both ends is kept as a range", () => {
    const m = buildNumericChartModel(nf({ status: "resolved", result_range: [4, 4.5], value_max: 4.3, resolved_at: "2026-12-04 12:00" }), now)!;
    assert.equal(m.y1, 4.3);
    assert.deepEqual(m.result, { lo: 4, hi: 4.5 });
  });
  it("pads a flat continuous-scale chart by a share of the value", () => {
    const f = nf({ history: ["2026-12-05 10:00 · q 99 / 100 / 101"], quantiles: [99, 100, 101], value_step: 0 });
    const m = buildNumericChartModel(f, now)!;
    assert.ok(m.y0 < 99 && m.y1 > 101);
  });
  it("ignores a market reading with a single edge", () => {
    const f = nf({ history: ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1 · mkt 3.65:50%"] });
    assert.equal(buildNumericChartModel(f, now)!.market.length, 0);
  });
  it("marks a void and draws no answer", () => {
    const m = buildNumericChartModel(nf({ status: "void", resolved_at: "2026-12-04 12:00" }), now)!;
    assert.equal(m.end.kind, "void");
    assert.equal(m.result, undefined);
  });
  it("gives a forecast made moments ago a readable span, and a flat one some height", () => {
    const f = nf({ history: ["2026-12-05 10:00 · q 5 / 5 / 5"], quantiles: [5, 5, 5], value_step: 1 });
    const m = buildNumericChartModel(f, new Date("2026-12-05T10:00").getTime())!;
    assert.ok(m.t1 - m.t0 >= 3_600_000);
    assert.ok(m.y1 > m.y0);
  });
  it("is null without a dated history", () => {
    const f = nf({ history: [], created: undefined, updated: undefined });
    assert.equal(buildNumericChartModel(f, now), null);
  });
  it("resolution never draws before the last point", () => {
    const m = buildNumericChartModel(nf({ status: "resolved", result_value: 4, resolved_at: "2026-11-01 00:00" }), now)!;
    assert.equal(m.end.t, m.you[1].from);
    assert.ok(DAY > 0);
  });
});

// ---------- Reminders and due dates ----------

describe("mergeAttention", () => {
  const item = (kind: "overdue" | "drift" | "due-soon" | "stale", resolves?: string, path = kind) =>
    ({ f: { path, resolves }, reasons: [{ kind, text: "" }] });
  it("sorts yes/no and number reminders together, most pressing first, then by date", () => {
    const a = [item("stale", "2026-12-20", "a1"), item("overdue", "2026-12-01", "a2")] as unknown as AttentionItem[];
    const b = [item("drift", undefined, "b1"), item("overdue", "2026-11-30", "b2")] as unknown as NumericAttentionItem[];
    assert.deepEqual(mergeAttention(a, b).map((x) => x.f.path), ["b2", "a2", "b1", "a1"]);
  });
  it("is empty for nothing", () => {
    assert.deepEqual(mergeAttention([], []), []);
  });
});

describe("isDue", () => {
  it("takes any open note with a resolve date on or before the day", () => {
    assert.equal(isDue({ status: "open", resolves: "2026-12-07" }, "2026-12-07"), true);
    assert.equal(isDue({ status: "open", resolves: "2026-12-08" }, "2026-12-07"), false);
    assert.equal(isDue({ status: "open" }, "2026-12-07"), false);
    assert.equal(isDue({ status: "resolved", resolves: "2026-12-01" }, "2026-12-07"), false);
  });
});
