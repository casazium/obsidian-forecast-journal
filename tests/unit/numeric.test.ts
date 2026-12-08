import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  Dist, LEVELS_3, LEVELS_5, MAX_EXTRA_EDGES, atMost, cdf, central, clean, extendEdges, fmtValue, inRange, levelsFor, parseNumber, pit, pitHistogram, plain,
  quantile, quantileProblem, rps, stepDecimals,
} from "../../src/journal/numeric";

const near = (a: number | undefined, b: number, eps = 1e-9) => assert.ok(a !== undefined && Math.abs(a - b) < eps, `${a} ≈ ${b}`);
const dist = (qs: number[], d: Partial<Dist> = {}): Dist => ({ qs, levels: levelsFor(qs.length)!, step: 0, ...d });

describe("parseNumber", () => {
  it("reads plain, signed, decimal and grouped numbers", () => {
    assert.equal(parseNumber("42"), 42);
    assert.equal(parseNumber(" -3.25 "), -3.25);
    assert.equal(parseNumber("+3"), 3);
    assert.equal(parseNumber(".5"), 0.5);
    assert.equal(parseNumber("5."), 5);
    assert.equal(parseNumber("−0.5"), -0.5); // the minus sign Polymarket and Word use
    assert.equal(parseNumber("1,250"), 1250);
    assert.equal(parseNumber("12,345,678.5"), 12345678.5);
  });

  it("scales k, m, b, bn and t, in either case", () => {
    assert.equal(parseNumber("1.2k"), 1200);
    assert.equal(parseNumber("3.4M"), 3_400_000);
    assert.equal(parseNumber("2b"), 2e9);
    assert.equal(parseNumber("2 bn"), 2e9);
    assert.equal(parseNumber("1t"), 1e12);
    assert.equal(parseNumber("-75k"), -75000);
    assert.equal(parseNumber("0.1k"), 100); // no binary noise
  });

  it("ignores a unit or currency sign", () => {
    assert.equal(parseNumber("3.1%"), 3.1);
    assert.equal(parseNumber("4.00 %"), 4);
    assert.equal(parseNumber("53°F"), 53);
    assert.equal(parseNumber("$2b"), 2e9);
    assert.equal(parseNumber("-$5"), -5);
    assert.equal(parseNumber("$ 1,000"), 1000);
    assert.equal(parseNumber("150 jobs"), 150);
    assert.equal(parseNumber("25 bps"), 25); // b followed by letters is a unit, not billions
    assert.equal(parseNumber("5 meters"), 5);
    assert.equal(parseNumber("100 km/h"), 100);
  });

  it("refuses anything else", () => {
    for (const s of ["", "  ", "abc", "1.2.3", "--3", "3-4", "1e5", "12,34", "3 (25 bps)", "five", "$", "%", "1,2345"]) {
      assert.equal(parseNumber(s), undefined, s);
    }
  });
});

describe("formatting", () => {
  it("knows the decimals of a step", () => {
    assert.equal(stepDecimals(0.25), 2);
    assert.equal(stepDecimals(0.1), 1);
    assert.equal(stepDecimals(1000), 0);
    assert.equal(stepDecimals(0), 0);
    assert.equal(stepDecimals(-1), 0);
    assert.equal(stepDecimals(1e-7), 7);
  });

  it("writes plain numbers for the note", () => {
    assert.equal(plain(0.1 + 0.2), "0.3");
    assert.equal(plain(-75000), "-75000");
    assert.equal(plain(3.75), "3.75");
    assert.equal(clean(1.0000000000001), 1);
  });

  it("shows values with their unit, grouped from 10,000", () => {
    assert.equal(fmtValue(3.75, "%", 0.01), "3.75%");
    assert.equal(fmtValue(4, "%", 0.25), "4%");
    assert.equal(fmtValue(53, "°F", 1), "53°F");
    assert.equal(fmtValue(-6000, "jobs", 1000), "-6000 jobs");
    assert.equal(fmtValue(250000, "jobs", 1000), "250,000 jobs");
    assert.equal(fmtValue(95123.456, "$"), "$95,123");
    assert.equal(fmtValue(-12.5, "$"), "-$12.5");
    assert.equal(fmtValue(3.14159), "3.14");
    assert.equal(fmtValue(0.012345), "0.0123");
    assert.equal(fmtValue(1234.5), "1235");
    assert.equal(fmtValue(5, "  "), "5");
  });
});

describe("levels and problems", () => {
  it("has levels for three or five points only", () => {
    assert.deepEqual(levelsFor(3), LEVELS_3);
    assert.deepEqual(levelsFor(5), LEVELS_5);
    for (const n of [0, 1, 2, 4, 6]) assert.equal(levelsFor(n), undefined);
  });

  it("accepts increasing points, and equal ones when answers come in steps", () => {
    assert.equal(quantileProblem([1, 2, 3], 0), undefined);
    assert.equal(quantileProblem([1, 1.5, 2, 2.5, 3], 0), undefined);
    assert.equal(quantileProblem([4, 4, 4], 0.25), undefined);
    assert.equal(quantileProblem([3.75, 4, 4], 0.25), undefined);
    assert.equal(quantileProblem([0, 2, 5], 1, 0), undefined);
    assert.equal(quantileProblem([1, 2, 3], 0, 1, 3), undefined); // on the bounds is fine
  });

  it("refuses the wrong count, missing numbers, a bad step or bounds, and points out of order or range", () => {
    assert.match(quantileProblem([1, 2], 0)!, /10%, 50% and 90%/);
    assert.match(quantileProblem([1, 2, 3, 4], 0)!, /10%, 50% and 90%/);
    assert.match(quantileProblem([1, NaN, 3], 0)!, /needs a number/);
    assert.match(quantileProblem([1, Infinity, 3], 0)!, /needs a number/);
    assert.match(quantileProblem([1, 2, 3], -1)!, /negative/);
    assert.match(quantileProblem([1, 2, 3], NaN)!, /negative/);
    assert.match(quantileProblem([1, 2, 3], 0, 5, 5)!, /lowest possible/);
    assert.match(quantileProblem([1, 3, 2], 0)!, /at least the one before/);
    assert.match(quantileProblem([1, 1, 2], 0)!, /come in steps/);
    assert.match(quantileProblem([1, 2, 2], 0)!, /come in steps/);
    assert.match(quantileProblem([-1, 2, 3], 1, 0)!, /below the lowest possible value \(0\)/);
    assert.match(quantileProblem([1, 2, 30], 1, 0, 10)!, /above the highest possible value \(10\)/);
  });
});

describe("cdf and quantile", () => {
  const d = dist([10, 20, 40]);

  it("passes through your points, linear between them", () => {
    near(cdf(d, 10), 0.1);
    near(cdf(d, 20), 0.5);
    near(cdf(d, 40), 0.9);
    near(cdf(d, 15), 0.3);
    near(cdf(d, 30), 0.7);
    near(cdf(dist([1, 2, 3, 5, 9]), 4), 0.625);
  });

  it("has exponential tails that start with the outer segment's density and never reach 0 or 1", () => {
    // Left density 0.4/10 = 0.04: F = 0.1·exp(0.04·(x − 10)/0.1).
    near(cdf(d, 5), 0.1 * Math.exp(-2));
    near(cdf(d, 0), 0.1 * Math.exp(-4));
    const h = 1e-6;
    near((cdf(d, 10) - cdf(d, 10 - h)) / h, 0.04, 1e-5);
    // Right density 0.4/20 = 0.02: 1 − F = 0.1·exp(−0.02·(x − 40)/0.1).
    near(cdf(d, 50), 1 - 0.1 * Math.exp(-2));
    near((cdf(d, 40 + h) - cdf(d, 40)) / h, 0.02, 1e-5);
    assert.ok(cdf(d, -1000) >= 0);
    assert.ok(cdf(d, 1e6) <= 1);
    assert.ok(cdf(d, 0) < cdf(d, 5) && cdf(d, 5) < cdf(d, 10));
  });

  it("has thicker tails than a linear continuation would", () => {
    // A linear tail at the outer slope would hit 0 at 10 − 0.1/0.04 = 7.5.
    assert.ok(cdf(d, 7.5) > 0.03);
  });

  it("is the inverse of quantile, in the middle and the tails", () => {
    for (const p of [0.001, 0.05, 0.1, 0.2, 0.5, 0.77, 0.9, 0.95, 0.999]) near(cdf(d, quantile(d, p)), p, 1e-9);
    assert.equal(quantile(d, 0.5), 20);
    assert.equal(quantile(d, 0.1), 10);
    assert.equal(quantile(d, 0.9), 40);
    near(quantile(d, 0.3), 15);
    assert.ok(Number.isFinite(quantile(d, 0)) && Number.isFinite(quantile(d, 1)));
  });

  it("cuts the tails at hard bounds, with the mass beyond them at the bound", () => {
    const b = dist([1, 3, 8], { min: 0, max: 10 });
    assert.equal(cdf(b, -0.001), 0);
    near(cdf(b, 0), 0.1 * Math.exp((-1 * 0.2) / 0.1)); // the mass below 0 sits at 0
    assert.equal(cdf(b, 10), 1);
    assert.ok(cdf(b, 9.99) < 1);
    assert.equal(quantile(b, 0.001), 0);
    assert.equal(quantile(b, 0.9999), 10);
    near(quantile(b, 0.5), 3);
  });

  it("spreads equal points over their step", () => {
    const fed = dist([4, 4, 4], { step: 0.25 });
    near(cdf(fed, 3.875), 0.1);
    near(cdf(fed, 4), 0.5);
    near(cdf(fed, 4.125), 0.9);
    assert.ok(cdf(fed, 3.875 - 0.25) < 0.01); // a step below has almost nothing left
    assert.ok(1 - cdf(fed, 4.375) < 0.01);
    near(quantile(fed, 0.5), 4);

    const two = dist([3.75, 4, 4], { step: 0.25 }); // the 50–90% run spread over 4's step
    near(cdf(two, 3.875), 0.5);
    near(cdf(two, 4.125), 0.9);
    near(cdf(two, 3.8125), 0.3);
  });

  it("stops a spread point at its neighbour, making a jump there", () => {
    // 4 and 4 spread to [3.95, 4.05] with step 0.1… and 4.02 is inside: it's held at 4.05.
    const j = dist([4, 4, 4.02], { step: 0.1 });
    near(cdf(j, 3.95), 0.1);
    near(cdf(j, 4.049999), 0.1 + 0.4 * (4.049999 - 3.95) / 0.1, 1e-6);
    near(cdf(j, 4.05), 0.9);
    near(quantile(j, 0.7), 4.05);
    assert.ok(cdf(j, 4.1) < 1 && cdf(j, 4.1) > 0.9);
  });

  it("works for negative and huge values", () => {
    const pay = dist([-50000, 50000, 150000]);
    near(cdf(pay, 0), 0.3);
    near(quantile(pay, 0.7), 100000);
    const btc = dist([8e4, 9.5e4, 1.2e5], { min: 0 });
    near(cdf(btc, 9.5e4), 0.5);
    assert.ok(cdf(btc, 0) < 1e-6);
    const tiny = dist([1e-6, 2e-6, 3e-6]);
    near(cdf(tiny, 1.5e-6), 0.3);
  });
});

describe("scoring", () => {
  const d = dist([10, 20, 40]);
  const F = (e: number) => cdf(d, e);

  it("knows whether an answer is at most an edge, or can't tell for a range across it", () => {
    assert.equal(atMost({ value: 3 }, 3), true);
    assert.equal(atMost({ value: 3.01 }, 3), false);
    assert.equal(atMost({ lo: 1, hi: 2 }, 2), true);
    assert.equal(atMost({ lo: 1, hi: 2 }, 0.5), false);
    assert.equal(atMost({ lo: 1, hi: 2 }, 1), undefined); // lo ≤ value: it could be exactly 1
    assert.equal(atMost({ lo: 1, hi: 2 }, 1.5), undefined);
    assert.equal(atMost({ hi: 52000 }, 60000), true);
    assert.equal(atMost({ hi: 52000 }, 40000), undefined);
    assert.equal(atMost({ lo: 122000 }, 100000), false);
    assert.equal(atMost({}, 0), undefined);
  });

  it("scores RPS as the mean squared gap at each edge", () => {
    // Edges 15, 25; answer 20: F(15)=0.3 → (0.3−0)², F(25)=0.6 → (0.6−1)².
    near(rps(F, [15, 25], { value: 20 }), (0.09 + 0.16) / 2);
    near(rps(() => 1, [5], { value: 5 }), 0); // certain and right
    near(rps(() => 0, [5], { value: 5 }), 1); // certain and wrong
    near(rps(() => 0.5, [1, 2, 3], { value: 2 }), 0.25); // always 50%: a coin flip's Brier
    assert.equal(rps(F, [], { value: 1 }), undefined);
  });

  it("leaves out edges a range result straddles, for both sides alike", () => {
    near(rps(F, [15, 25, 35], { lo: 20, hi: 30 }), ((cdf(d, 15) - 0) ** 2 + (cdf(d, 35) - 1) ** 2) / 2);
    assert.equal(rps(F, [25], { lo: 20, hi: 30 }), undefined);
    near(rps(F, [30, 50], { lo: 40 }), (cdf(d, 30) ** 2));
  });

  it("is lower for the forecast nearer the answer", () => {
    const edges = [5, 10, 15, 20, 25, 30, 35, 40, 45];
    const near20 = dist([17, 20, 23]), far = dist([30, 40, 50]);
    assert.ok(rps((e) => cdf(near20, e), edges, { value: 20 })! < rps((e) => cdf(far, e), edges, { value: 20 })!);
    assert.ok(rps((e) => cdf(near20, e), edges, { value: 20 })! < rps(F, edges, { value: 20 })!);
  });

  it("is proper: the truth's own CDF beats a shifted or squeezed copy on average", () => {
    const truth = dist([10, 20, 40]);
    const edges = [8, 12, 16, 20, 24, 30, 36, 44];
    const samples = Array.from({ length: 199 }, (_, i) => quantile(truth, (i + 1) / 200));
    const avg = (g: Dist) => samples.reduce((a, v) => a + rps((e) => cdf(g, e), edges, { value: v })!, 0) / samples.length;
    const own = avg(truth);
    for (const other of [dist([12, 22, 42]), dist([15, 20, 30]), dist([5, 20, 50]), dist([8, 18, 38])]) assert.ok(own < avg(other));
  });

  it("finds where the answer fell in your distribution", () => {
    near(pit(d, { value: 20 }), 0.5);
    near(pit(d, { value: 10 }), 0.1);
    near(pit(dist([4, 4, 4], { step: 0.25 }), { value: 4 }), 0.5);
    near(pit(dist([1, 2, 3], { step: 1 }), { value: 3 }), (cdf(dist([1, 2, 3], { step: 1 }), 2.5) + cdf(dist([1, 2, 3], { step: 1 }), 3.5)) / 2);
    near(pit(d, { lo: 15, hi: 30 }), (0.3 + 0.7) / 2);
    assert.equal(pit(d, { hi: 15 }), undefined);
    assert.equal(pit(d, { lo: 15 }), undefined);
  });

  it("knows whether the answer was inside a central range", () => {
    assert.deepEqual(central(0.8), [0.1, 0.9]);
    assert.deepEqual(central(0.5), [0.25, 0.75]);
    assert.equal(inRange(d, { value: 10 }, 0.1, 0.9), true);
    assert.equal(inRange(d, { value: 40 }, 0.1, 0.9), true);
    assert.equal(inRange(d, { value: 9.99 }, 0.1, 0.9), false);
    assert.equal(inRange(d, { value: 41 }, 0.1, 0.9), false);
    assert.equal(inRange(d, { value: 13 }, 0.25, 0.75), false); // the 25% point is 13.75
    assert.equal(inRange(d, { value: 25 }, 0.25, 0.75), true);
    // With a step, an answer is inside when its step holds some of the range's probability.
    assert.equal(inRange(dist([4, 4.25, 4.5], { step: 0.25 }), { value: 4 }, 0.1, 0.9), true);
    assert.equal(inRange(dist([4, 4.25, 4.5], { step: 0.25 }), { value: 3.75 }, 0.1, 0.9), false);
    assert.equal(inRange(dist([4.25, 4.5, 4.75], { step: 0.25 }), { value: 4 }, 0.1, 0.9), false);
    const held = dist([4, 4, 4], { step: 0.25 }); // 80% sure of exactly 4.00
    assert.equal(inRange(held, { value: 4 }, 0.1, 0.9), true);
    assert.equal(inRange(held, { value: 4.25 }, 0.1, 0.9), false);
    assert.equal(inRange(held, { value: 3.75 }, 0.1, 0.9), false);
    assert.equal(inRange(held, { lo: 3.75, hi: 4 }, 0.1, 0.9), undefined);
    assert.equal(inRange(held, { lo: 4, hi: 4 }, 0.1, 0.9), true);
    assert.equal(inRange(d, { lo: 12, hi: 30 }, 0.1, 0.9), true);
    assert.equal(inRange(d, { lo: 50, hi: 60 }, 0.1, 0.9), false);
    assert.equal(inRange(d, { hi: 5 }, 0.1, 0.9), false);
    assert.equal(inRange(d, { lo: 35, hi: 45 }, 0.1, 0.9), undefined);
    assert.equal(inRange(d, { lo: 15 }, 0.1, 0.9), undefined);
  });

  it("counts PIT values in equal bins", () => {
    assert.deepEqual(pitHistogram([0, 0.19, 0.2, 0.5, 0.99, 1]), [2, 1, 1, 0, 2]);
    assert.deepEqual(pitHistogram([], 4), [0, 0, 0, 0]);
    assert.deepEqual(pitHistogram([-0.1, 1.2], 2), [1, 1]);
  });
});

describe("floor (date forecasts: nothing before the day of the forecast)", () => {
  // Day numbers: forecast made on day 100 (floor 99.5); 10% at 114, median 180, 90% 300.
  const d = dist([114, 180, 300], { step: 1, floor: 99.5 });

  it("puts no chance before the floor and ramps linearly up to the 10% point", () => {
    assert.equal(cdf(d, 50), 0);
    assert.equal(cdf(d, 99.5), 0);
    near(cdf(d, 99.5 + 7.25), 0.05); // halfway between floor and the 10% point
    near(cdf(d, 114), 0.1);
    // The middle and the right tail are as without a floor.
    const free = dist([114, 180, 300], { step: 1 });
    for (const x of [114, 150, 180, 250, 300, 400, 800]) near(cdf(d, x), cdf(free, x));
  });

  it("inverts the ramp in quantile", () => {
    near(quantile(d, 0.05), 106.75);
    near(quantile(d, 0.1), 114);
    assert.equal(quantile(d, 0), 99.5);
    for (const p of [0.01, 0.03, 0.07, 0.099]) near(cdf(d, quantile(d, p)), p, 1e-9);
  });

  it("is less chance on past days than the exponential tail gives", () => {
    const free = dist([114, 180, 300], { step: 1 });
    assert.ok(cdf(free, 99.5) > 0.03); // ~7% before the forecast was even made
    assert.equal(cdf(d, 99.5), 0);
  });

  it("is ignored when it isn't below the lowest point", () => {
    const free = dist([114, 180, 300], { step: 1 });
    for (const floor of [114, 120, 500]) {
      const f = dist([114, 180, 300], { step: 1, floor });
      for (const x of [50, 100, 113, 114, 200]) near(cdf(f, x), cdf(free, x));
      near(quantile(f, 0.05), quantile(free, 0.05));
    }
  });

  it("is ignored when a tie at the 10% point spreads it back onto the floor", () => {
    // 10% = 50% = day 100 spread over [99.5, 100.5]: the first knot is the floor itself.
    const tie = dist([100, 100, 130], { step: 1, floor: 99.5 });
    const free = dist([100, 100, 130], { step: 1 });
    for (const x of [90, 99.5, 100, 101, 120]) near(cdf(tie, x), cdf(free, x));
    assert.ok(Number.isFinite(quantile(tie, 0.05)));
  });

  it("feeds pit and inRange", () => {
    // Happened two days after the forecast: low, but in the ramp, not the old tail.
    const u = pit(d, { value: 102 })!;
    near(u, (cdf(d, 101.5) + cdf(d, 102.5)) / 2);
    assert.ok(u > 0 && u < 0.05);
    assert.equal(inRange(d, { value: 102 }, 0.1, 0.9), false);
    assert.equal(inRange(d, { value: 150 }, 0.1, 0.9), true);
    // A window entirely before the floor has no chance at all.
    assert.equal(pit(d, { lo: 80, hi: 90 }), 0);
  });

  it("leaves number forecasts (no floor) exactly as they were", () => {
    const n = dist([3.4, 3.75, 4.1], { step: 0.1 });
    const same = dist([3.4, 3.75, 4.1], { step: 0.1, floor: undefined });
    for (const x of [2, 3, 3.4, 3.6, 4.1, 5]) assert.equal(cdf(same, x), cdf(n, x));
  });
});

describe("extendEdges", () => {
  const E = [10, 20, 30];

  it("leaves the edges as they are when lo and hi are within them (a copy, not the same array)", () => {
    const out = extendEdges(E, 12, 28);
    assert.deepEqual(out, E);
    assert.notEqual(out, E);
    assert.deepEqual(extendEdges(E, 10, 30), E); // exactly at the ends: nothing to add
  });

  it("carries the edges on at their spacing out to lo and hi", () => {
    assert.deepEqual(extendEdges(E, -5, 30), [-10, 0, 10, 20, 30]); // 15 below: two more, the last past lo
    assert.deepEqual(extendEdges(E, 10, 50), [10, 20, 30, 40, 50]); // exactly two spacings: no extra one
    assert.deepEqual(extendEdges(E, 9.9, 30.1), [0, 10, 20, 30, 40]); // a hair past an end: one more
  });

  it("goes by the median gap, so one wide outer bin doesn't stretch the spacing", () => {
    assert.deepEqual(extendEdges([0, 1, 2, 3, 13], -2, 15), [-2, -1, 0, 1, 2, 3, 13, 14, 15]);
    // Gaps 1, 2, 3, 10: the lower middle one, 2.
    assert.deepEqual(extendEdges([0, 1, 3, 6, 16], -1, 16), [-2, 0, 1, 3, 6, 16]);
  });

  it("keeps decimal edges clean (no 4.305000000000001)", () => {
    assert.deepEqual(extendEdges([4.105, 4.125, 4.145], 4.05, 4.2), [4.045, 4.065, 4.085, 4.105, 4.125, 4.145, 4.165, 4.185, 4.205]);
  });

  it("spaces them wider past MAX_EXTRA_EDGES on a side", () => {
    const out = extendEdges([0, 1], -1000, 1);
    assert.equal(out.length, MAX_EXTRA_EDGES + 2);
    assert.equal(out[0], -1000);
    near(out[1] - out[0], 10);
    assert.deepEqual(out.slice(-3), [-10, 0, 1]);
    assert.equal(extendEdges([0, 1], 0, 1e9).length, MAX_EXTRA_EDGES + 2);
  });

  it("leaves out edges below the lowest possible value and at or above the highest", () => {
    assert.deepEqual(extendEdges(E, -25, 30, { min: 0 }), [0, 10, 20, 30]); // 0 is possible, -10 and -20 aren't
    assert.deepEqual(extendEdges(E, 10, 55, { max: 50 }), [10, 20, 30, 40]); // everything is at most 50
    assert.deepEqual(extendEdges(E, -25, 55, { min: 0, max: 50 }), [0, 10, 20, 30, 40]);
  });

  it("can't tell a spacing from fewer than two distinct edges, or from no finite target", () => {
    assert.deepEqual(extendEdges([5], -100, 100), [5]);
    assert.deepEqual(extendEdges([], -100, 100), []);
    assert.deepEqual(extendEdges([5, 5], -100, 100), [5, 5]);
    assert.deepEqual(extendEdges(E, -Infinity, 40), E);
    assert.deepEqual(extendEdges(E, 0, NaN), E);
  });

  it("adds nothing when lo is above hi (both inside)", () => {
    assert.deepEqual(extendEdges(E, 25, 15), E);
  });
});
