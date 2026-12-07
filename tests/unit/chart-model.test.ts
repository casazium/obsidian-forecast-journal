import { at, forecast } from "../helpers";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildChartModel, chartFrame, pointAt, spreadLabels, timeTicks } from "../../src/journal/chart-model";

const DAY = 86_400_000;
const hist = ["2026-12-01 10:00 · me 40% · mkt 50%", "2026-12-03 10:00 · me 30%", "2026-12-05 10:00 · me 35% · mkt 45%"];

describe("buildChartModel", () => {
  it("draws step lines that hold each value until the next update, then until now", () => {
    const now = at("2026-12-08 10:00");
    const m = buildChartModel(forecast({ forecast: 0.35, history: hist }), now)!;
    assert.deepEqual(m.you.map((s) => [s.from, s.to, s.p]), [
      [at("2026-12-01 10:00"), at("2026-12-03 10:00"), 0.4],
      [at("2026-12-03 10:00"), at("2026-12-05 10:00"), 0.3],
      [at("2026-12-05 10:00"), now, 0.35],
    ]);
    assert.deepEqual(m.end, { t: now, kind: "now" });
    assert.deepEqual([m.t0, m.t1], [at("2026-12-01 10:00"), now]);
  });

  it("leaves a gap in the market line where no price was recorded", () => {
    const m = buildChartModel(forecast({ forecast: 0.35, history: hist }), at("2026-12-08 10:00"))!;
    assert.deepEqual(m.market.map((s) => [s.from, s.p]), [[at("2026-12-01 10:00"), 0.5], [at("2026-12-05 10:00"), 0.45]]);
    assert.deepEqual(m.points.map((p) => [p.you, p.market]), [[0.4, 0.5], [0.3, undefined], [0.35, 0.45]]);
    assert.ok(!("market" in m.points[1]));
  });

  it("ends at the resolution for resolved and void forecasts", () => {
    const r = buildChartModel(forecast({ forecast: 0.35, history: hist, result: "yes", resolved_at: "2026-12-06 09:00" }), at("2027-05-01 00:00"))!;
    assert.deepEqual(r.end, { t: at("2026-12-06 09:00"), kind: "resolved", result: "yes" });
    assert.equal(r.you.at(-1)!.to, at("2026-12-06 09:00"));
    const v = buildChartModel(forecast({ forecast: 0.35, history: hist, status: "void", resolved: "2026-12-07" }), at("2027-05-01 00:00"))!;
    assert.deepEqual(v.end, { t: at("2026-12-07 00:00"), kind: "void" });
  });

  it("never ends before the last forecast, even if the resolution time is earlier", () => {
    const m = buildChartModel(forecast({ forecast: 0.35, history: hist, result: "no", resolved_at: "2026-11-01 00:00" }), 0)!;
    assert.equal(m.end.t, at("2026-12-05 10:00"));
    const noTime = buildChartModel(forecast({ forecast: 0.35, history: hist, status: "void" }), 0)!;
    assert.equal(noTime.end.t, at("2026-12-05 10:00"));
  });

  it("gives a just-made forecast at least an hour of width", () => {
    const m = buildChartModel(forecast({ forecast: 0.3, history: ["2026-12-06 10:00 · me 30%"] }), at("2026-12-06 10:05"))!;
    assert.equal(m.t1 - m.t0, DAY / 24);
    assert.equal(buildChartModel(forecast({ forecast: 0.3, history: ["2026-12-06 10:00 · me 30%"] }), at("2026-12-06 13:00"))!.t1, at("2026-12-06 13:00"));
    assert.equal(m.end.t, at("2026-12-06 10:05"));
  });

  it("shows a newer market price seen by a background check, for open forecasts only", () => {
    const now = at("2026-12-08 10:00");
    const obs = { p: 0.6, at: at("2026-12-07 10:00") };
    assert.deepEqual(buildChartModel(forecast({ forecast: 0.35, history: hist }), now, obs)!.observed, { t: obs.at, p: 0.6 });
    assert.equal(buildChartModel(forecast({ forecast: 0.35, history: hist }), now, { p: 0.6, at: at("2026-12-04 10:00") })!.observed, undefined);
    assert.equal(buildChartModel(forecast({ forecast: 0.35, history: hist, result: "no", resolved_at: "2026-12-08 00:00" }), now, obs)!.observed, undefined);
    assert.ok(!("observed" in buildChartModel(forecast({ forecast: 0.35, history: hist }), now)!));
  });

  it("stretches to an observation stamped after now (clock skew)", () => {
    const m = buildChartModel(forecast({ forecast: 0.35, history: hist }), at("2026-12-06 00:00"), { p: 0.6, at: at("2026-12-09 00:00") })!;
    assert.equal(m.end.t, at("2026-12-09 00:00"));
    assert.equal(m.you.at(-1)!.to, at("2026-12-09 00:00"));
  });

  it("sorts history and ignores undated points", () => {
    const m = buildChartModel(forecast({ forecast: 0.35, history: [hist[2], hist[0]] }), at("2026-12-08 10:00"))!;
    assert.deepEqual(m.points.map((p) => p.you), [0.4, 0.35]);
    assert.equal(buildChartModel(forecast({ forecast: 0.35 }), at("2026-12-08 10:00")), null); // only the t=0 fallback point
  });

  it("has ticks inside the span", () => {
    const m = buildChartModel(forecast({ forecast: 0.35, history: hist }), at("2026-12-08 10:00"))!;
    assert.ok(m.ticks.length >= 2);
    for (const t of m.ticks) assert.ok(t.t >= m.t0 && t.t <= m.t1);
  });
});

describe("timeTicks", () => {
  const labels = (a: string, b: string, max?: number) => timeTicks(at(a), at(b), max).map((t) => t.label);

  it("uses hours for spans under two days, naming midnight by its date", () => {
    assert.deepEqual(labels("2026-12-06 10:00", "2026-12-06 11:00"), ["10:00", "11:00"]);
    assert.deepEqual(labels("2026-12-06 10:30", "2026-12-06 14:10"), ["11:00", "12:00", "13:00", "14:00"]);
    assert.deepEqual(labels("2026-12-06 10:00", "2026-12-07 09:00"), ["12:00", "18:00", "Dec 7", "06:00"]);
    assert.deepEqual(labels("2026-12-06 00:00", "2026-12-07 23:00"), ["Dec 6", "12:00", "Dec 7", "12:00"]);
  });
  it("uses local midnights for spans of days", () => {
    assert.deepEqual(labels("2026-12-01 10:00", "2026-12-05 12:00"), ["Dec 2", "Dec 3", "Dec 4", "Dec 5"]);
    assert.deepEqual(labels("2026-12-01 00:00", "2026-12-03 00:00"), ["Dec 1", "Dec 2", "Dec 3"]);
  });
  it("widens the step to stay at or under the maximum", () => {
    for (const [a, b] of [["2026-12-01", "2026-12-09"], ["2026-12-01", "2027-01-10"], ["2026-12-01", "2027-02-20"], ["2026-01-01", "2026-05-20"]]) {
      const ticks = timeTicks(at(a), at(b));
      assert.ok(ticks.length >= 2 && ticks.length <= 5, `${a}–${b}: ${ticks.length}`);
    }
    assert.deepEqual(labels("2026-12-01", "2026-12-15"), ["Dec 1", "Dec 8", "Dec 15"]);
  });
  it("adds the year to day labels when the span crosses New Year", () =>
    assert.deepEqual(labels("2026-12-25", "2027-01-08"), ["Dec 25 ’26", "Jan 1 ’27", "Jan 8 ’27"]));
  it("switches to months, then quarters and years, for long spans", () => {
    assert.deepEqual(labels("2026-06-15", "2026-11-20"), ["Jul 2026", "Sep 2026", "Nov 2026"]);
    assert.deepEqual(labels("2026-01-15", "2027-01-20"), ["Apr 2026", "Jul 2026", "Oct 2026", "Jan 2027"]);
    assert.deepEqual(labels("2025-02-01", "2028-03-01"), ["2026", "2027", "2028"]);
    assert.ok(timeTicks(at("2000-01-01"), at("2040-01-01")).length <= 21);
  });
  it("keeps month ticks at or after the start", () => {
    const t = timeTicks(at("2026-07-01"), at("2026-12-20"));
    assert.equal(t[0].label, "Jul 2026");
    assert.equal(t[0].t, at("2026-07-01"));
  });
  it("respects a smaller maximum", () => assert.ok(timeTicks(at("2026-12-01"), at("2026-12-30"), 3).length <= 3));
  it("falls back to the widest step when even that is too many", () => {
    assert.deepEqual(labels("2026-12-06 00:00", "2026-12-07 23:00", 1), ["Dec 6", "Dec 7"]);
    assert.deepEqual(labels("2026-12-01", "2026-12-31", 1), ["Dec 1", "Dec 29"]);
  });
});

describe("chartFrame", () => {
  for (const compact of [false, true]) {
    it(`adds up, with room for end labels and axis text (${compact ? "phone" : "wide"})`, () => {
      const g = chartFrame(compact);
      assert.equal(g.PW, g.W - g.L - g.R);
      assert.equal(g.PH, g.H - g.T - g.B);
      assert.ok(g.PW > 0 && g.PH > 0);
      assert.ok(g.R >= 70, "the right margin holds labels like 'Market 40%'");
      assert.ok(g.L >= 30 && g.B >= 20, "room for the % axis and the date ticks");
      assert.ok(g.maxTicks >= 3);
    });
  }
  it("is narrower on phones, so it scales down less and its text stays legible", () => {
    const wide = chartFrame(false), phone = chartFrame(true);
    assert.ok(phone.W < wide.W);
    // At a 350px column the phone frame draws at >= 0.9x, the wide one at well under 0.7x.
    assert.ok(350 / phone.W >= 0.9 && 350 / wide.W < 0.7);
    // Taller for its width, and no more ticks than fit.
    assert.ok(phone.H / phone.W > wide.H / wide.W);
    assert.ok(phone.maxTicks <= wide.maxTicks);
  });
  it("leaves at least 60 units between ticks at the most ticks allowed", () => {
    for (const g of [chartFrame(false), chartFrame(true)]) assert.ok(g.PW / g.maxTicks >= 60, `${g.W}`);
  });
});

describe("spreadLabels", () => {
  it("leaves labels that are far enough apart alone", () => assert.deepEqual(spreadLabels([50, 10], 12, 0, 100), [50, 10]));
  it("pushes close labels apart, keeping their order", () => {
    assert.deepEqual(spreadLabels([50, 45], 12, 0, 100), [57, 45]);
    assert.deepEqual(spreadLabels([45, 45], 12, 0, 100), [45, 57]);
  });
  it("keeps labels inside the plot", () => {
    assert.deepEqual(spreadLabels([-5, 3], 12, 0, 100), [0, 12]);
    assert.deepEqual(spreadLabels([99, 100], 12, 0, 100), [88, 100]);
    assert.deepEqual(spreadLabels([120], 12, 0, 100), [100]);
  });
  it("handles nothing and three-way pile-ups", () => {
    assert.deepEqual(spreadLabels([], 12, 0, 100), []);
    assert.deepEqual(spreadLabels([98, 99, 100], 12, 0, 100), [76, 88, 100]);
  });
  it("re-spaces a stack pushed above the top, never past the bottom", () => assert.deepEqual(spreadLabels([0, 0, 0], 12, 0, 10), [0, 10, 10]));
  it("squeezes into the room there is when the gap can't fit", () => assert.deepEqual(spreadLabels([0, 0], 12, 0, 5), [0, 5]));
});

describe("pointAt", () => {
  const pts = [{ t: 10, you: 0.1 }, { t: 20, you: 0.2 }, { t: 30, you: 0.3 }];
  it("finds the point in force at a time", () => {
    assert.equal(pointAt(pts, 5), 0);
    assert.equal(pointAt(pts, 10), 0);
    assert.equal(pointAt(pts, 19), 0);
    assert.equal(pointAt(pts, 20), 1);
    assert.equal(pointAt(pts, 99), 2);
    assert.equal(pointAt([pts[0]], 99), 0);
  });
});
