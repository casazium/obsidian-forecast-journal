import { at, forecast } from "../helpers";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CHANCE_BRIER, CHANCE_LOG, HORIZONS, LOG_CLAMP, SPARSE_BIN, breakdown, brier, horizonBucket, horizonParts, horizonRows, isLate, logLoss, scoreOne, skill, summarize, timeWeighted, wilson } from "../../src/journal/scoring";

const close = (got: number | undefined, want: number, eps = 1e-9) =>
  assert.ok(got !== undefined && Math.abs(got - want) < eps, `got ${got}, want ${want}`);

const resolved = (p: number, m: number | undefined, r: "yes" | "no", topic?: string) =>
  forecast({ forecast: p, market_p: m, result: r, topic });

describe("brier", () => {
  it("is 0 for a perfect forecast and 1 for a perfectly wrong one", () => {
    assert.equal(brier(1, true), 0);
    assert.equal(brier(0, false), 0);
    assert.equal(brier(0, true), 1);
    assert.equal(brier(1, false), 1);
  });
  it("is 0.25 at 50% either way", () => {
    assert.equal(brier(0.5, true), 0.25);
    assert.equal(brier(0.5, false), 0.25);
  });
  it("is symmetric", () => close(brier(0.8, true), brier(0.2, false)));
});

describe("wilson interval", () => {
  const r4 = (x: number) => Math.round(x * 10000) / 10000;
  const w = (h: number, n: number) => { const c = wilson(h, n); return [r4(c.lo), r4(c.hi)]; };
  it("matches reference values", () => {
    assert.deepEqual(w(5, 10), [0.2366, 0.7634]);
    assert.deepEqual(w(1, 10), [0.0179, 0.4042]);
    assert.deepEqual(w(80, 100), [0.7112, 0.8666]);
  });
  it("stays inside [0, 1] at the extremes", () => {
    assert.deepEqual(w(0, 3), [0, 0.5615]);
    assert.deepEqual(w(3, 3), [0.4385, 1]);
    assert.deepEqual(w(0, 1), [0, 0.7935]);
  });
  it("is uninformative with no data", () => {
    assert.deepEqual(wilson(0, 0), { lo: 0, hi: 1 });
    assert.deepEqual(wilson(0, -1), { lo: 0, hi: 1 });
  });
  it("always contains the observed rate", () => {
    for (let n = 1; n <= 30; n++) for (let h = 0; h <= n; h++) {
      const c = wilson(h, n);
      assert.ok(c.lo <= h / n + 1e-12 && h / n <= c.hi + 1e-12, `${h}/${n}`);
    }
  });
  it("is symmetric: h/n mirrors (n-h)/n", () => {
    const a = wilson(2, 9), b = wilson(7, 9);
    close(a.lo, 1 - b.hi);
    close(a.hi, 1 - b.lo);
  });
  it("narrows as n grows", () => {
    const width = (h: number, n: number) => wilson(h, n).hi - wilson(h, n).lo;
    assert.ok(width(50, 100) < width(5, 10));
    assert.ok(width(5, 10) < width(1, 2));
  });
  it("widens with a larger z", () => assert.ok(wilson(5, 10, 2.58).hi > wilson(5, 10).hi));
});

describe("timeWeighted", () => {
  // 50% for 1 day, then 90% for 3 days, resolves YES: (1*.25 + 3*.01)/4 = .07
  const tw = forecast({
    forecast: 0.9, market_p: 0.8, result: "yes", resolved_at: "2026-12-05 10:00",
    history: ["2026-12-01 10:00 · me 50% · mkt 60%", "2026-12-02 10:00 · me 90% · mkt 80%"],
  });
  it("weights each point by how long it stood", () => {
    const r = timeWeighted(tw, true);
    close(r.you, (1 * 0.25 + 3 * 0.01) / 4);
    close(r.market!, (1 * 0.16 + 3 * 0.04) / 4);
    close(r.meanP, (0.5 + 3 * 0.9) / 4);
    assert.equal(r.points, 2);
  });
  it("scores NO outcomes from the other side", () => close(timeWeighted(tw, false).you, (1 * 0.25 + 3 * 0.81) / 4));
  it("has no market score unless every point has a market price", () => {
    const f = forecast({ forecast: 0.9, result: "yes", resolved_at: "2026-12-05 10:00", history: ["2026-12-01 10:00 · me 50%", "2026-12-02 10:00 · me 90% · mkt 80%"] });
    assert.equal(timeWeighted(f, true).market, undefined);
  });
  it("falls back to the latest point when no time passed", () => {
    const f = forecast({ forecast: 0.9, result: "no", resolved_at: "2026-12-01 10:00", history: ["2026-12-01 10:00 · me 90%"] });
    close(timeWeighted(f, false).you, 0.81);
    const two = forecast({ forecast: 0.9, result: "no", resolved_at: "2026-12-01 10:00", history: ["2026-12-01 10:00 · me 10%", "2026-12-01 10:00 · me 90%"] });
    close(timeWeighted(two, false).you, 0.81);
  });
  it("counts the last point until its own time if resolution is recorded earlier", () => {
    const f = forecast({ forecast: 0.9, result: "yes", resolved_at: "2026-11-01 10:00", history: ["2026-12-01 10:00 · me 50%", "2026-12-02 10:00 · me 90%"] });
    close(timeWeighted(f, true).you, 0.25); // only the first interval has any length
  });
  it("sorts history that is stored out of order", () => {
    const f = forecast({ forecast: 0.9, result: "yes", resolved_at: "2026-12-05 10:00", history: ["2026-12-02 10:00 · me 90%", "2026-12-01 10:00 · me 50%"] });
    close(timeWeighted(f, true).you, 0.07);
  });
  it("uses the last point's time as the end when there's no resolution time", () => {
    const f = forecast({ forecast: 0.9, history: ["2026-12-01 10:00 · me 50%", "2026-12-02 10:00 · me 90%"] });
    close(timeWeighted(f, true).you, 0.25);
  });
});

describe("scoreOne", () => {
  it("skips open and void forecasts", () => {
    assert.equal(scoreOne(forecast({ forecast: 0.3 }), "time"), null);
    assert.equal(scoreOne(forecast({ forecast: 0.3, status: "void" }), "time"), null);
  });
  it("doesn't score a forecast marked resolved without its result (a hand-edited note)", () => {
    // Reading the note already treats it as open...
    const yesNo = forecast({ forecast: 0.3, status: "resolved" });
    const multi = forecast({ options: ["A", "B"], forecast: [0.6, 0.4], status: "resolved" });
    assert.deepEqual([yesNo.status, yesNo.result, multi.winner], ["open", undefined, undefined]);
    // ...and scoring refuses it anyway.
    assert.equal(scoreOne({ ...yesNo, status: "resolved" }, "time"), null);
    assert.equal(scoreOne({ ...multi, status: "resolved" }, "time"), null);
    assert.equal(scoreOne({ ...multi, status: "resolved", winner: 0, probs: undefined }, "time"), null);
    const unknown = forecast({ options: ["A", "B"], forecast: [0.6, 0.4], status: "resolved", result: "C" });
    assert.equal(scoreOne(unknown, "latest"), null);
  });
  it("latest mode uses the final pair", () => {
    const s = scoreOne(resolved(0.8, 0.6, "yes"), "latest")!;
    close(s.you, 0.04);
    close(s.market!, 0.16);
    assert.equal(s.p, 0.8);
  });
  it("has no market score without a market price", () => assert.equal(scoreOne(resolved(0.8, undefined, "yes"), "latest")!.market, undefined));
});

describe("summarize", () => {
  const set = [
    resolved(0.8, 0.6, "yes", "Tech"), resolved(0.2, 0.4, "no", "Tech"), resolved(0.7, 0.9, "no", "Politics"),
    resolved(0.5, undefined, "yes", "Politics"), forecast({ forecast: 0.3, market_p: 0.3 }), forecast({ forecast: 0.3, status: "void" }),
  ];
  const s = summarize(set, "latest");

  it("counts open, resolved and void", () => assert.deepEqual([s.open, s.resolved, s.voided, s.h2hN], [1, 4, 1, 3]));
  it("averages your score over all resolved, and head-to-head only where a market exists", () => {
    close(s.youAll!, (0.04 + 0.04 + 0.49 + 0.25) / 4);
    close(s.youH2H!, (0.04 + 0.04 + 0.49) / 3);
    close(s.marketH2H!, (0.16 + 0.16 + 0.81) / 3);
    close(s.edge!, s.marketH2H! - s.youH2H!);
  });
  it("counts wins, losses and (implicitly) ties", () => {
    assert.deepEqual([s.wins, s.losses], [3, 0]);
    const tie = summarize([resolved(0.6, 0.6, "yes")], "latest");
    assert.deepEqual([tie.wins, tie.losses], [0, 0]);
    const loss = summarize([resolved(0.4, 0.6, "yes")], "latest");
    assert.deepEqual([loss.wins, loss.losses], [0, 1]);
  });
  it("groups topics, busiest first then by name, untagged as (no topic)", () => {
    const t = summarize([...set, resolved(0.9, undefined, "yes")], "latest").topics;
    assert.deepEqual(t.map((x) => [x.topic, x.n, x.vsMarketN]), [["Politics", 2, 1], ["Tech", 2, 2], ["(no topic)", 1, 0]]);
    assert.equal(t[2].youVsMarket, undefined);
    assert.equal(t[2].market, undefined);
  });

  it("is empty but well-formed with nothing resolved", () => {
    const e = summarize([forecast({ forecast: 0.3 })]);
    assert.deepEqual([e.resolved, e.youAll, e.youH2H, e.marketH2H, e.edge, e.bins, e.topics, e.scored], [0, undefined, undefined, undefined, undefined, [], [], []]);
    assert.equal(summarize([]).open, 0);
  });

  it("defaults to time-weighted scoring", () => assert.equal(summarize([]).mode, "time"));

  describe("calibration bins", () => {
    it("bins by probability with [lo, hi) edges", () => {
      assert.deepEqual(s.bins.map((b) => [b.lo, b.n, b.hitRate]), [[0.2, 1, 0], [0.5, 1, 1], [0.7, 1, 0], [0.8, 1, 1]]);
      const edges = summarize([resolved(0, undefined, "no"), resolved(0.1, undefined, "no"), resolved(0.0999, undefined, "no")], "latest");
      assert.deepEqual(edges.bins.map((b) => [b.lo, b.n]), [[0, 2], [0.1, 1]]);
    });
    it("puts 100% in the last bin", () => assert.deepEqual(summarize([resolved(1, undefined, "yes")]).bins.map((b) => b.lo), [0.9]));
    it("supports other bin counts", () => assert.deepEqual(summarize(set, "latest", 2).bins.map((b) => [b.lo, b.n]), [[0, 1], [0.5, 3]]));
    it("reports the mean forecast and hit rate per bin", () => {
      const b = summarize([resolved(0.72, undefined, "yes"), resolved(0.78, undefined, "no"), resolved(0.75, undefined, "yes")], "latest").bins;
      assert.equal(b.length, 1);
      close(b[0].meanForecast, 0.75);
      close(b[0].hitRate, 2 / 3);
    });
    it("carries a Wilson interval around each hit rate", () => {
      for (const b of s.bins) {
        assert.ok(b.ciLo <= b.hitRate && b.hitRate <= b.ciHi);
        assert.deepEqual({ lo: b.ciLo, hi: b.ciHi }, wilson(Math.round(b.hitRate * b.n), b.n));
      }
    });
    it("time mode bins by the time-weighted mean probability", () => {
      const tw = forecast({ forecast: 0.9, result: "yes", resolved_at: "2026-12-05 10:00", history: ["2026-12-01 10:00 · me 50%", "2026-12-02 10:00 · me 90%"] });
      assert.deepEqual(summarize([tw], "time").bins.map((b) => b.lo), [0.8]);
      assert.deepEqual(summarize([tw], "latest").bins.map((b) => b.lo), [0.9]);
      close(summarize([tw], "time").youAll!, 0.07);
      close(summarize([tw], "latest").youAll!, 0.01);
    });
    it("SPARSE_BIN is a small positive count", () => assert.ok(Number.isInteger(SPARSE_BIN) && SPARSE_BIN > 1 && SPARSE_BIN <= 10));
  });

  it("handles a large record without drift", () => {
    const many = Array.from({ length: 1000 }, (_, i) => resolved(0.7, 0.6, i % 10 < 7 ? "yes" : "no"));
    const r = summarize(many, "latest");
    assert.equal(r.bins.length, 1);
    close(r.bins[0].hitRate, 0.7);
    close(r.youAll!, 0.21);
    assert.ok(r.bins[0].ciHi - r.bins[0].ciLo < 0.06);
  });
});

describe("logLoss", () => {
  it("is 0 for certainty that came true and ln 2 at 50%", () => {
    close(logLoss(0.5, true), Math.LN2);
    close(logLoss(0.5, false), CHANCE_LOG);
    close(logLoss(0.99, true), -Math.log(0.99));
  });
  it("scores the probability given to what happened", () => {
    close(logLoss(0.8, true), -Math.log(0.8));
    close(logLoss(0.8, false), -Math.log(0.2));
    close(logLoss(0.3, false), logLoss(0.7, true));
  });
  it("clamps so 0% and 100% misses stay finite", () => {
    close(logLoss(1, false), -Math.log(LOG_CLAMP));
    close(logLoss(0, true), -Math.log(LOG_CLAMP));
    close(logLoss(1, true), -Math.log(1 - LOG_CLAMP));
    close(logLoss(0.001, true), logLoss(0.01, true));
    assert.ok(Number.isFinite(logLoss(0, true)) && logLoss(0, true) < 4.61);
  });
  it("punishes confident misses more than Brier does", () => {
    // 95% wrong vs 70% wrong: log loss grows much faster.
    assert.ok(logLoss(0.95, false) / logLoss(0.7, false) > brier(0.95, false) / brier(0.7, false));
  });
});

describe("skill", () => {
  it("is 1 − yours / reference", () => {
    close(skill(0.2, 0.25)!, 0.2);
    close(skill(0.25, 0.25)!, 0);
    close(skill(0.3, 0.2)!, -0.5);
    close(skill(0, 0.1)!, 1);
  });
  it("is undefined without both numbers or against a perfect reference", () => {
    assert.equal(skill(undefined, 0.2), undefined);
    assert.equal(skill(0.2, undefined), undefined);
    assert.equal(skill(0.2, 0), undefined);
    assert.equal(skill(0, 0), undefined);
  });
});

describe("time-weighted log loss", () => {
  it("weights log loss over the same intervals as Brier, for you and the market", () => {
    const f = forecast({
      forecast: 0.9, result: "yes", resolved_at: "2026-12-05 10:00",
      history: ["2026-12-01 10:00 · me 50% · mkt 60%", "2026-12-02 10:00 · me 90% · mkt 80%"],
    });
    const r = timeWeighted(f, true);
    close(r.logYou, (1 * -Math.log(0.5) + 3 * -Math.log(0.9)) / 4);
    close(r.logMarket!, (1 * -Math.log(0.6) + 3 * -Math.log(0.8)) / 4);
  });
  it("has no market log loss unless every point has a price", () => {
    const f = forecast({ forecast: 0.9, result: "yes", resolved_at: "2026-12-05 10:00", history: ["2026-12-01 10:00 · me 50%", "2026-12-02 10:00 · me 90% · mkt 80%"] });
    assert.equal(timeWeighted(f, true).logMarket, undefined);
  });
  it("scoreOne picks log loss by mode", () => {
    const f = forecast({ forecast: 0.9, market_p: 0.8, result: "yes", resolved_at: "2026-12-05 10:00", history: ["2026-12-01 10:00 · me 50% · mkt 60%", "2026-12-02 10:00 · me 90% · mkt 80%"] });
    close(scoreOne(f, "latest")!.logYou, -Math.log(0.9));
    close(scoreOne(f, "latest")!.logMarket!, -Math.log(0.8));
    close(scoreOne(f, "time")!.logYou, timeWeighted(f, true).logYou);
    assert.equal(scoreOne(resolved(0.9, undefined, "yes"), "latest")!.logMarket, undefined);
  });
});

describe("summary skill and log scores", () => {
  const set = [resolved(0.8, 0.6, "yes"), resolved(0.2, 0.4, "no"), resolved(0.7, 0.9, "no"), resolved(0.5, undefined, "yes")];
  const s = summarize(set, "latest");
  it("skill vs the market is relative to the head-to-head Brier", () => close(s.skillVsMarket!, 1 - s.youH2H! / s.marketH2H!));
  it("skill vs chance compares your overall Brier with always saying 50%", () => close(s.skillVsChance!, 1 - s.youAll! / CHANCE_BRIER));
  it("averages log loss overall and head-to-head", () => {
    close(s.logAll!, (-Math.log(0.8) - Math.log(0.8) - Math.log(0.3) - Math.log(0.5)) / 4);
    close(s.logH2H!, (-Math.log(0.8) - Math.log(0.8) - Math.log(0.3)) / 3);
    close(s.marketLogH2H!, (-Math.log(0.6) - Math.log(0.6) - Math.log(0.1)) / 3);
  });
  it("leaves them out when there's nothing to compare", () => {
    const e = summarize([forecast({ forecast: 0.3 })]);
    assert.deepEqual([e.skillVsMarket, e.skillVsChance, e.logAll, e.logH2H, e.marketLogH2H, e.breakdown], [undefined, undefined, undefined, undefined, undefined, undefined]);
    const noMarket = summarize([resolved(0.7, undefined, "yes")], "latest");
    assert.equal(noMarket.skillVsMarket, undefined);
    assert.ok(noMarket.skillVsChance! > 0);
  });
  it("a perfect market leaves skill vs market undefined", () =>
    assert.equal(summarize([resolved(0.7, 1, "yes")], "latest").skillVsMarket, undefined));
  it("worse than chance is negative", () => assert.ok(summarize([resolved(0.9, undefined, "no")], "latest").skillVsChance! < 0));
});

describe("Brier breakdown (Murphy)", () => {
  const parts = (b: NonNullable<ReturnType<typeof breakdown>>) => b.reliability - b.resolution + b.uncertainty + b.withinBin;

  it("adds up exactly when each bin holds one forecast value", () => {
    // 70% four times (3 happened) and 20% five times (1 happened).
    const set = [
      ...[true, true, true, false].map((y) => resolved(0.7, undefined, y ? "yes" : "no")),
      ...[true, false, false, false, false].map((y) => resolved(0.2, undefined, y ? "yes" : "no")),
    ];
    const s = summarize(set, "latest");
    const b = s.breakdown!;
    const base = 4 / 9;
    close(b.baseRate, base);
    close(b.uncertainty, base * (1 - base));
    close(b.reliability, (4 * (0.7 - 0.75) ** 2 + 5 * (0.2 - 0.2) ** 2) / 9);
    close(b.resolution, (4 * (0.75 - base) ** 2 + 5 * (0.2 - base) ** 2) / 9);
    close(b.withinBin, 0);
    close(b.brier, s.youAll!);
    close(parts(b), b.brier);
    assert.equal(b.n, 9);
  });

  it("reports the within-bin spread so the parts always add up", () => {
    const set = [resolved(0.71, undefined, "yes"), resolved(0.79, undefined, "no"), resolved(0.15, undefined, "no"), resolved(0.05, undefined, "yes")];
    const b = summarize(set, "latest").breakdown!;
    assert.ok(Math.abs(b.withinBin) > 0);
    close(parts(b), b.brier);
  });

  it("is perfect calibration with no discrimination when you always say the base rate", () => {
    const set = [...Array(5)].map((_, i) => resolved(0.4, undefined, i < 2 ? "yes" : "no"));
    const b = summarize(set, "latest").breakdown!;
    close(b.reliability, 0);
    close(b.resolution, 0);
    close(b.brier, b.uncertainty);
  });

  it("is full discrimination when you're always right", () => {
    const b = summarize([resolved(1, undefined, "yes"), resolved(0, undefined, "no")], "latest").breakdown!;
    close(b.brier, 0);
    close(b.reliability, 0);
    close(b.resolution, b.uncertainty);
    close(b.uncertainty, 0.25);
  });

  it("has no difficulty when everything resolved the same way", () => {
    const b = summarize([resolved(0.6, undefined, "yes"), resolved(0.9, undefined, "yes")], "latest").breakdown!;
    close(b.uncertainty, 0);
    close(b.resolution, 0);
    close(parts(b), b.brier);
  });

  it("uses the time-weighted mean probability in time mode", () => {
    const f = forecast({ forecast: 0.9, result: "yes", resolved_at: "2026-12-05 10:00", history: ["2026-12-01 10:00 · me 50%", "2026-12-02 10:00 · me 90%"] });
    const b = summarize([f], "time").breakdown!;
    close(b.brier, (0.8 - 1) ** 2); // mean p = 0.8, not the time-weighted Brier of 0.07
  });

  it("is undefined with nothing resolved", () => assert.equal(breakdown([], []), undefined));
});

const DAY = 86_400_000;

describe("horizonBucket", () => {
  it("puts times at the lower edge in the higher bucket", () => {
    assert.deepEqual([0, 7 * DAY - 1, 7 * DAY, 30 * DAY - 1, 30 * DAY, 91 * DAY, 365 * DAY - 1, 365 * DAY, 5000 * DAY].map(horizonBucket), [0, 0, 1, 1, 2, 3, 3, 4, 4]);
  });
  it("treats a negative time (resolved before the forecast) as zero", () => assert.equal(horizonBucket(-DAY), 0));
  it("covers every time with no gaps or overlaps", () => {
    for (let k = 1; k < HORIZONS.length; k++) assert.equal(HORIZONS[k].from, HORIZONS[k - 1].to);
    assert.equal(HORIZONS[0].from, 0);
    assert.equal(HORIZONS.at(-1)!.to, Infinity);
  });
});

describe("horizonParts", () => {
  // 20% (market 30%) from Jan 1 to Nov 20, then 80% (market 70%) until it resolves YES on Dec 1.
  const end = at("2026-12-01 00:00"), switchT = at("2026-11-20 00:00");
  const long = (fm: Record<string, unknown> = {}) => forecast({
    forecast: 0.8, market_p: 0.7, result: "yes", resolved_at: "2026-12-01 00:00",
    history: ["2026-01-01 00:00 · me 20% · mkt 30%", "2026-11-20 00:00 · me 80% · mkt 70%"], ...fm,
  });
  const byBucket = (parts: ReturnType<typeof horizonParts>) => Object.fromEntries(parts.map((p) => [p.bucket, p]));

  it("time mode: scores each stretch of the forecast's life in its own bucket", () => {
    const parts = byBucket(horizonParts(long(), true, "time"));
    assert.deepEqual(Object.keys(parts).map(Number), [0, 1, 2, 3]); // under a year from Jan 1 to Dec 1: nothing in "Over a year"
    // Last week: only the 80% stood.
    close(parts[0].you, 0.04);
    close(parts[0].market!, 0.09);
    // 7–30 days out: the 20% until Nov 20, then the 80%, weighted by time.
    const wA = switchT - (end - 30 * DAY), wB = end - 7 * DAY - switchT;
    close(parts[1].you, (wA * 0.64 + wB * 0.04) / (wA + wB));
    close(parts[1].market!, (wA * 0.49 + wB * 0.09) / (wA + wB));
    // Further out: only the 20%.
    close(parts[2].you, 0.64);
    close(parts[3].you, 0.64);
    close(parts[3].market!, 0.49);
  });

  it("time mode: a NO resolution scores from the other side", () => close(byBucket(horizonParts(long(), false, "time"))[0].you, 0.64));

  it("time mode: puts forecasts made over a year out in the last bucket", () => {
    const parts = horizonParts(long({ history: ["2024-06-01 00:00 · me 20% · mkt 30%", "2026-11-20 00:00 · me 80% · mkt 70%"] }), true, "time");
    assert.deepEqual(parts.map((p) => p.bucket), [0, 1, 2, 3, 4]);
    close(parts[4].you, 0.64);
  });

  it("time mode: leaves out the market only in buckets where a price is missing", () => {
    const parts = byBucket(horizonParts(long({ history: ["2026-01-01 00:00 · me 20%", "2026-11-20 00:00 · me 80% · mkt 70%"] }), true, "time"));
    close(parts[0].market!, 0.09);
    for (const k of [1, 2, 3]) assert.ok(!("market" in parts[k]), `bucket ${k}`);
  });

  it("latest mode: only the last forecast, in the bucket for how long before resolution it was made", () => {
    assert.deepEqual(horizonParts(long(), true, "latest").map((p) => [p.bucket, +p.you.toFixed(6), +p.market!.toFixed(6)]), [[1, 0.04, 0.09]]);
    const noMkt = horizonParts(long({ history: ["2026-01-01 00:00 · me 20% · mkt 30%", "2026-11-20 00:00 · me 80%"] }), true, "latest");
    assert.ok(!("market" in noMkt[0]));
  });

  it("falls back to the last forecast when the forecast had no duration", () => {
    const f = forecast({ forecast: 0.9, result: "no", resolved_at: "2026-12-01 10:00", history: ["2026-12-01 10:00 · me 90%"] });
    assert.deepEqual(horizonParts(f, false, "time").map((p) => [p.bucket, +p.you.toFixed(6)]), [[0, 0.81]]);
  });

  it("ends at the last forecast when the resolution time is missing or earlier", () => {
    const noTime = forecast({ forecast: 0.8, result: "yes", history: ["2026-11-01 00:00 · me 20%", "2026-11-20 00:00 · me 80%"] });
    const early = forecast({ forecast: 0.8, result: "yes", resolved_at: "2026-10-01 00:00", history: ["2026-11-01 00:00 · me 20%", "2026-11-20 00:00 · me 80%"] });
    for (const f of [noTime, early]) {
      const parts = byBucket(horizonParts(f, true, "time"));
      assert.deepEqual(Object.keys(parts).map(Number), [0, 1]);
      close(parts[0].you, 0.64); // the 20% stood for the last 7 days before Nov 20
    }
  });

  it("doesn't count a forecast in a bucket it only touches at the edge", () => {
    // Made exactly 7 days before it resolved: all of it is "Under a week", none of it "1–4 weeks".
    const f = forecast({ forecast: 0.7, result: "yes", resolved_at: "2026-12-08 00:00", history: ["2026-12-01 00:00 · me 70%"] });
    assert.deepEqual(horizonParts(f, true, "time").map((p) => p.bucket), [0]);
  });

  it("returns nothing for a forecast with no dated history", () => {
    assert.deepEqual(horizonParts(forecast({ forecast: 0.3, result: "yes" }), true, "time"), []);
    assert.deepEqual(horizonParts(forecast({ forecast: 0.3, result: "yes" }), true, "latest"), []);
  });

  it("sorts unsorted history first", () => {
    const f = long({ history: ["2026-11-20 00:00 · me 80% · mkt 70%", "2026-01-01 00:00 · me 20% · mkt 30%"] });
    assert.deepEqual(horizonParts(f, true, "time"), horizonParts(long(), true, "time"));
  });
});

describe("horizonRows", () => {
  const near = forecast({ forecast: 0.9, market_p: 0.5, result: "yes", resolved_at: "2026-12-05 00:00", history: ["2026-12-01 00:00 · me 90% · mkt 50%"] });
  const nearNoMkt = forecast({ forecast: 0.6, result: "no", resolved_at: "2026-12-05 00:00", history: ["2026-12-01 00:00 · me 60%"] });
  const far = forecast({ forecast: 0.3, market_p: 0.4, result: "no", resolved_at: "2026-12-31 00:00", history: ["2026-06-01 00:00 · me 30% · mkt 40%"] });
  const undated = forecast({ forecast: 0.3, result: "no" });

  it("averages per bucket, in bucket order, skipping empty buckets and undated forecasts", () => {
    const rows = horizonRows([far, near, nearNoMkt, undated].map((f) => scoreOne(f, "latest")!), "latest");
    assert.deepEqual(rows.map((r) => [r.label, r.n, r.vsMarketN]), [["Under a week", 2, 1], ["3–12 months", 1, 1]]);
    close(rows[0].you, (0.01 + 0.36) / 2);
    close(rows[0].youVsMarket!, 0.01);
    close(rows[0].market!, 0.25);
    close(rows[1].you, 0.09);
  });

  it("counts a forecast once in every bucket its life overlapped (time mode)", () => {
    const rows = horizonRows([far, near].map((f) => scoreOne(f, "time")!), "time");
    assert.deepEqual(rows.map((r) => [r.label, r.n]), [["Under a week", 2], ["1–4 weeks", 1], ["1–3 months", 1], ["3–12 months", 1]]);
  });

  it("is empty with nothing scored, and has no market figures without prices", () => {
    assert.deepEqual(horizonRows([], "time"), []);
    const [r] = horizonRows([scoreOne(nearNoMkt, "time")!], "time");
    assert.deepEqual([r.vsMarketN, r.youVsMarket, r.market], [0, undefined, undefined]);
  });
});

describe("exclude from stats", () => {
  const kept = [resolved(0.8, 0.6, "yes", "Tech"), resolved(0.2, 0.4, "no", "Tech")];
  const out = [
    forecast({ forecast: 0.99, market_p: 0.1, result: "no", topic: "Bad day", exclude_from_stats: true, history: ["2026-12-01 00:00 · me 99% · mkt 10%"], resolved_at: "2026-12-02 00:00" }),
    forecast({ forecast: 0.5, exclude_from_stats: "yes" }),
    forecast({ forecast: 0.5, status: "void", exclude_from_stats: true }),
  ];

  it("leaves excluded forecasts out of every score", () => {
    const withOut = summarize([...kept, ...out], "time"), without = summarize(kept, "time");
    for (const k of ["resolved", "youAll", "h2hN", "youH2H", "marketH2H", "skillVsMarket", "logAll", "wins", "losses", "bins", "topics", "horizons", "breakdown"] as const) {
      assert.deepEqual(withOut[k], without[k], k);
    }
    assert.deepEqual(withOut.scored.map((s) => s.f), without.scored.map((s) => s.f));
  });

  it("still counts them as open or void, and says how many there are", () => {
    const s = summarize([...kept, ...out], "time");
    assert.deepEqual([s.open, s.voided, s.excluded, s.excludedResolved], [1, 1, 3, 1]);
    assert.deepEqual([summarize(kept).excluded, summarize(kept).excludedResolved], [0, 0]);
  });

  it("scores nothing when everything is excluded", () => {
    const s = summarize([out[0]], "time");
    assert.deepEqual([s.resolved, s.youAll, s.breakdown, s.bins, s.horizons, s.excluded], [0, undefined, undefined, [], [], 1]);
  });
});

describe("isLate", () => {
  // First forecast Dec 1 00:00; resolves `resolvedAt`.
  const f = (resolvedAt?: string, history = ["2026-12-01 00:00 · me 90%"]) =>
    forecast({ forecast: 0.9, result: "yes", resolved_at: resolvedAt, history });

  it("is late when first made less than the cutoff before resolving", () => {
    assert.equal(isLate(f("2026-12-07 23:59"), 7), true);
    assert.equal(isLate(f("2026-12-01 00:00"), 7), true); // made and resolved at the same moment
  });
  it("is on time at exactly the cutoff, and after it", () => {
    assert.equal(isLate(f("2026-12-08 00:00"), 7), false);
    assert.equal(isLate(f("2027-03-01 00:00"), 7), false);
  });
  it("measures from the first forecast, not the latest, whatever order history is in", () => {
    const h = ["2026-12-20 00:00 · me 99%", "2026-11-01 00:00 · me 40%"];
    assert.equal(isLate(f("2026-12-21 00:00", h), 7), false);
    assert.equal(isLate(f("2026-11-05 00:00", h), 7), true);
  });
  it("counts a forecast first made after the question resolved as late", () => {
    assert.equal(isLate(f("2026-11-25 00:00"), 7), true);
  });
  it("takes fractional cutoffs", () => {
    assert.equal(isLate(f("2026-12-01 11:00"), 0.5), true);
    assert.equal(isLate(f("2026-12-01 12:00"), 0.5), false);
  });
  for (const off of [0, -1, NaN]) {
    it(`never calls anything late with a cutoff of ${off}, even a forecast made after it resolved`, () => {
      assert.equal(isLate(f("2026-12-01 00:00"), off), false);
      assert.equal(isLate(f("2026-11-25 00:00"), off), false);
    });
  }
  it("is never late without a resolve time, since there's nothing to measure against", () => {
    assert.equal(isLate(f(undefined), 7), false);
  });
  it("falls back to the resolved date when there's no resolve time", () => {
    const g = forecast({ forecast: 0.9, result: "yes", resolved: "2026-12-03", history: ["2026-12-01 00:00 · me 90%"] });
    assert.equal(isLate(g, 7), true);
  });
  it("ignores open forecasts' missing dates gracefully", () => {
    assert.equal(isLate(forecast({ forecast: 0.5 }), 7), false);
  });
});

describe("late forecasts in summarize", () => {
  // Two early forecasts (made months ahead) and one late, confident and right.
  const early1 = forecast({ forecast: 0.7, market_p: 0.6, result: "yes", topic: "Tech", resolved_at: "2026-12-01 00:00", history: ["2026-06-01 00:00 · me 70% · mkt 60%"] }, "F/e1.md");
  const early2 = forecast({ forecast: 0.4, result: "no", topic: "Tech", resolved_at: "2026-12-01 00:00", history: ["2026-06-01 00:00 · me 40%"] }, "F/e2.md");
  const late = forecast({ forecast: 0.98, market_p: 0.95, result: "yes", topic: "Sport", resolved_at: "2026-12-03 00:00", history: ["2026-12-01 00:00 · me 98% · mkt 95%"] }, "F/l.md");
  const lateNoMkt = forecast({ forecast: 0.97, result: "yes", topic: "Tech", resolved_at: "2026-12-03 00:00", history: ["2026-12-02 00:00 · me 97%"] }, "F/l2.md");
  const all = [early1, early2, late, lateNoMkt];

  for (const mode of ["time", "latest"] as const) {
    it(`${mode}: leaves late forecasts out of absolute scores exactly as if they weren't there`, () => {
      const withLate = summarize(all, mode, 10, 7), onlyEarly = summarize([early1, early2], mode, 10, 7);
      for (const k of ["youAll", "skillVsChance", "logAll", "bins", "breakdown", "topics"] as const) assert.deepEqual(withLate[k], onlyEarly[k], k);
    });
  }

  it("keeps them head-to-head with the market, in wins/losses and in the horizons table", () => {
    const on = summarize(all, "time", 10, 7), off = summarize(all, "time", 10, 0);
    for (const k of ["h2hN", "youH2H", "marketH2H", "edge", "skillVsMarket", "logH2H", "marketLogH2H", "wins", "losses", "horizons", "resolved"] as const) {
      assert.deepEqual(on[k], off[k], k);
    }
    assert.equal(on.h2hN, 2);
    assert.equal(on.wins, 2); // early1, and the late 98% vs 95%, which still beats the market
  });

  it("counts them, gives their mean Brier, and marks each one", () => {
    const s = summarize(all, "time", 10, 7);
    assert.equal(s.late, 2);
    close(s.lateYou, (brier(0.98, true) + brier(0.97, true)) / 2);
    assert.deepEqual(s.scored.map((x) => [x.f.path, x.late]), [["F/e1.md", false], ["F/e2.md", false], ["F/l.md", true], ["F/l2.md", true]]);
  });

  it("does make the absolute Brier less flattering, which is the point", () => {
    assert.ok(summarize(all, "time", 10, 7).youAll! > summarize(all, "time", 10, 0).youAll!);
  });

  it("changes nothing with the cutoff off (0), which is also the default", () => {
    const s = summarize(all, "time", 10, 0);
    assert.deepEqual([s.late, s.lateYou], [0, undefined]);
    assert.ok(s.scored.every((x) => !x.late));
    assert.deepEqual(summarize(all, "time"), s);
  });

  it("a wider cutoff catches more", () => {
    assert.equal(summarize(all, "time", 10, 365).late, 4);
    assert.equal(summarize(all, "time", 10, 1.5).late, 1); // only the one made a day before
  });

  it("when every resolved forecast is late, absolute scores are empty but the market comparison isn't", () => {
    const s = summarize([late, lateNoMkt], "time", 10, 7);
    assert.deepEqual([s.resolved, s.late, s.youAll, s.skillVsChance, s.logAll, s.breakdown, s.bins, s.topics], [2, 2, undefined, undefined, undefined, undefined, [], []]);
    assert.equal(s.h2hN, 1);
    assert.ok(s.skillVsMarket! > 0);
    assert.equal(s.scored.length, 2);
  });

  it("applies to multiple-choice forecasts too", () => {
    const mc = forecast({ options: ["A", "B", "C"], forecast: [0.9, 0.05, 0.05], status: "resolved", result: "A", resolved_at: "2026-12-02 00:00", history: ["2026-12-01 00:00 · me 90% / 5% / 5%"] }, "F/mc.md");
    const s = summarize([early1, mc], "time", 10, 7);
    assert.equal(s.late, 1);
    assert.deepEqual(s.bins, summarize([early1], "time", 10, 7).bins);
    assert.equal(summarize([early1, mc], "time", 10, 0).bins.reduce((n, b) => n + b.n, 0), 4);
  });

  it("leaves excluded forecasts out of the late count", () => {
    const ex = forecast({ forecast: 0.98, result: "yes", resolved_at: "2026-12-03 00:00", history: ["2026-12-01 00:00 · me 98%"], exclude_from_stats: true });
    assert.equal(summarize([early1, ex], "time", 10, 7).late, 0);
  });

  it("scoreOne alone never marks a forecast late", () => {
    assert.equal(scoreOne(late, "time")!.late, false);
  });
});
