import { forecast } from "../helpers";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SPARSE_BIN, brier, scoreOne, summarize, timeWeighted, wilson } from "../../src/journal/scoring";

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
