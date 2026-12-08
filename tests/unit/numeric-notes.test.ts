import { FakeApp, KB, at, host, ok, routes } from "../helpers";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { Notice, __setRequestHandler } from "obsidian";
import {
  NumericForecast, distOf, fmNumber, fmNumbers, formatNumericPoint, isNumericFm, numericFromFrontmatter, parseNumericHistory, parseNumericPoint,
  parseResultRange,
} from "../../src/journal/numeric-note";
import {
  createNumeric, listNumeric, marketMedian, numericForFile, rangeText, resolveNumeric, resultText, reviewLines, updateNumeric,
} from "../../src/journal/numeric-store";
import { isLateNumeric, marketInRange, marketRps, pointRps, scoreNumeric, summarizeNumeric } from "../../src/journal/numeric-scoring";
import { numericAttention } from "../../src/journal/attention";
import { checkAllResolutions } from "../../src/journal/resolver";
import { fromFrontmatter } from "../../src/journal/schema";
import { forecastForFile, listForecasts, setExcluded, setResolves } from "../../src/journal/store";
import { LEVELS_3, LEVELS_5, cdf, rps } from "../../src/journal/numeric";

afterEach(() => { __setRequestHandler(null); Notice.log.length = 0; mock.timers.reset(); });

const near = (a: number | undefined, b: number, eps = 1e-9) => assert.ok(a !== undefined && Math.abs(a - b) < eps, `${a} ≈ ${b}`);
const DAY = 86_400_000;

const base = (fm: Record<string, unknown> = {}) => ({
  type: "forecast", kind: "number", question: "CPI YoY for November?", value_unit: "%", value_step: 0.1,
  quantiles: [3.4, 3.7, 4.1], created: "2026-12-01", status: "open",
  history: ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1"], ...fm,
});
const num = (fm: Record<string, unknown> = {}, path = "F/cpi.md"): NumericForecast => {
  const f = numericFromFrontmatter(path, "cpi", base(fm));
  if (!f) throw new Error(`not numeric: ${JSON.stringify(fm)}`);
  return f;
};

// ---------- Note format ----------

describe("numeric notes: reading", () => {
  it("reads every field", () => {
    const f = num({
      market: "kalshi:KXCPIYOY-26NOV", value_min: 0, value_max: 20, quantiles_initial: [3.3, 3.6, 4.2], resolves: "2026-12-10", topic: " Economy ",
      updated: "2026-12-02 09:00", blind: true, exclude_from_stats: "yes",
    });
    assert.equal(f.kind, "number");
    assert.deepEqual(f.market, { provider: "kalshi", id: "KXCPIYOY-26NOV" });
    assert.equal(f.unit, "%");
    assert.equal(f.step, 0.1);
    assert.equal(f.min, 0);
    assert.equal(f.max, 20);
    assert.deepEqual(f.qs, [3.4, 3.7, 4.1]);
    assert.deepEqual(f.levels, LEVELS_3);
    assert.deepEqual(f.qsInitial, [3.3, 3.6, 4.2]);
    assert.equal(f.resolves, "2026-12-10");
    assert.equal(f.topic, "Economy");
    assert.equal(f.status, "open");
    assert.equal(f.result, undefined);
    assert.equal(f.excluded, true);
    assert.equal(f.blind, true);
    assert.equal(f.history.length, 1);
    assert.deepEqual(f.history[0], { t: at("2026-12-01 10:00"), qs: [3.4, 3.7, 4.1] });
  });

  it("takes strings where the Properties panel writes them", () => {
    const f = num({ quantiles: ["3.4", "3.7", "4.1"], value_step: "0.1", value_min: "0", quantiles_initial: "3.3, 3.6, 4.2", status: "resolved", result_value: "3.7" });
    assert.deepEqual(f.qs, [3.4, 3.7, 4.1]);
    assert.equal(f.step, 0.1);
    assert.equal(f.min, 0);
    assert.deepEqual(f.qsInitial, [3.3, 3.6, 4.2]);
    assert.deepEqual(f.result, { value: 3.7 });
  });

  it("reads five points, and a resolved or void note", () => {
    const five = num({ quantiles: [3.4, 3.6, 3.7, 3.9, 4.1], history: [] });
    assert.deepEqual(five.levels, LEVELS_5);
    const r = num({ status: "resolved", result_value: 3.8, resolved: "2026-12-10", resolved_at: "2026-12-10 08:30", resolution_source: "kalshi" });
    assert.equal(r.status, "resolved");
    assert.deepEqual(r.result, { value: 3.8 });
    assert.equal(r.resolvedAt, at("2026-12-10 08:30"));
    assert.equal(r.source, "kalshi");
    const day = num({ status: "resolved", result_range: [66, 67], resolved: "2026-12-10" });
    assert.deepEqual(day.result, { lo: 66, hi: 67 });
    assert.equal(day.resolvedAt, at("2026-12-10 00:00"));
    assert.deepEqual(num({ status: "resolved", result_range: [null, 38000] }).result, { hi: 38000 });
    assert.deepEqual(num({ status: "resolved", result_range: ["", 38000], result_value: 5 }).result, { value: 5 }); // the value wins
    const v = num({ status: "void", resolved: "2026-12-10" });
    assert.equal(v.status, "void");
    assert.equal(v.result, undefined);
    assert.equal(v.resolvedAt, at("2026-12-10 00:00"));
  });

  it("stays open when it says resolved but has no answer, and has no resolution time while open", () => {
    const f = num({ status: "resolved", resolved_at: "2026-12-10 08:30" });
    assert.equal(f.status, "open");
    assert.equal(f.resolvedAt, undefined);
    assert.equal(num({ status: "RESOLVED", result_range: [1] }).status, "open");
  });

  it("makes a history from the latest points when it has none", () => {
    assert.deepEqual(num({ history: undefined, updated: "2026-12-02 09:00" }).history, [{ t: at("2026-12-02 09:00"), qs: [3.4, 3.7, 4.1] }]);
    assert.deepEqual(num({ history: [], updated: undefined }).history, [{ t: at("2026-12-01 00:00"), qs: [3.4, 3.7, 4.1] }]);
    assert.deepEqual(num({ history: "nope", updated: undefined, created: undefined }).history, [{ t: 0, qs: [3.4, 3.7, 4.1] }]);
    // Points with another count than the note's (edited by hand) are left out.
    assert.equal(num({ history: ["2026-12-01 10:00 · q 1 / 2 / 3 / 4 / 5"] }).history[0].t, at("2026-12-01 00:00"));
  });

  it("leaves out what doesn't fit, keeping the forecast", () => {
    const f = num({ market: "manifold:x", quantiles_initial: [5, 4, 3], value_step: -1, topic: "  ", value_unit: 5 });
    assert.equal(f.market, undefined);
    assert.equal(f.qsInitial, undefined);
    assert.equal(f.step, 0);
    assert.equal(f.topic, undefined);
    assert.equal(f.unit, "5");
    assert.equal(num({ quantiles_initial: [1, 2, 3, 4, 5] }).qsInitial, undefined);
    assert.equal(num({ question: undefined }).question, "cpi");
    assert.equal(num({ value_unit: undefined }).unit, "");
  });

  it("isn't a numeric forecast without the type, the kind, or valid points", () => {
    assert.equal(numericFromFrontmatter("p", "b", undefined), null);
    assert.equal(numericFromFrontmatter("p", "b", { ...base(), type: "note" }), null);
    assert.equal(numericFromFrontmatter("p", "b", { ...base(), kind: "yes/no" }), null);
    assert.equal(numericFromFrontmatter("p", "b", { ...base(), kind: undefined }), null);
    for (const quantiles of [undefined, [1, 2], [3, 2, 1], [1, "x", 3], "1 2 3", [1, 1, 2]]) {
      assert.equal(numericFromFrontmatter("p", "b", { ...base(), value_step: 0, quantiles }), null, JSON.stringify(quantiles));
    }
    assert.equal(numericFromFrontmatter("p", "b", { ...base(), value_min: 3.5 }), null); // 10% point below the minimum
    assert.equal(isNumericFm({ kind: " Number " }), true);
    assert.equal(isNumericFm({ kind: 1 }), false);
    assert.equal(isNumericFm(undefined), false);
  });

  it("is invisible to the yes/no and multiple-choice reader, even with fields those would read", () => {
    assert.equal(fromFrontmatter("p", "b", base()), null);
    assert.equal(fromFrontmatter("p", "b", { ...base(), forecast: 0.4, result: "yes" }), null);
    assert.equal(fromFrontmatter("p", "b", { ...base(), options: ["A", "B"], forecast: [0.5, 0.5] }), null);
  });

  it("reads numbers and lists of numbers", () => {
    assert.equal(fmNumber(3), 3);
    assert.equal(fmNumber(" 1,250 "), 1250);
    assert.equal(fmNumber("-0.5"), -0.5);
    for (const v of [NaN, Infinity, "", "  ", "x", null, undefined, [], {}]) assert.equal(fmNumber(v), undefined, String(v));
    assert.deepEqual(fmNumbers([1, "2", 3]), [1, 2, 3]);
    assert.deepEqual(fmNumbers("1, 2,3"), [1, 2, 3]);
    assert.equal(fmNumbers("1 2 3"), undefined);
    assert.equal(fmNumbers([1, null]), undefined);
    assert.equal(fmNumbers(5), undefined);
  });

  it("reads a result range with open ends", () => {
    assert.deepEqual(parseResultRange([1, 2]), { lo: 1, hi: 2 });
    assert.deepEqual(parseResultRange([null, 2]), { hi: 2 });
    assert.deepEqual(parseResultRange(["5", ""]), { lo: 5 });
    assert.deepEqual(parseResultRange([3, 3]), { lo: 3, hi: 3 });
    for (const v of [undefined, [], [1], [1, 2, 3], [null, null], ["", undefined], [2, 1], ["x", 2], "1,2"]) assert.equal(parseResultRange(v), undefined, JSON.stringify(v));
  });
});

describe("numeric history lines", () => {
  it("writes and reads points with and without the market", () => {
    const t = at("2026-12-07 17:39");
    const pt = { t, qs: [3.4, 3.75, 4.1], mkt: { edges: [3.55, 3.65, 3.75], cum: [0.12, 0.385, 0.7] } };
    const line = formatNumericPoint(pt);
    assert.equal(line, "2026-12-07 17:39 · q 3.4 / 3.75 / 4.1 · mkt 3.55:12% 3.65:38.5% 3.75:70%");
    assert.deepEqual(parseNumericPoint(line), pt);
    assert.equal(formatNumericPoint({ t, qs: [-50000, 0, 1e5] }), "2026-12-07 17:39 · q -50000 / 0 / 100000");
    assert.deepEqual(parseNumericPoint("2026-12-07 17:39 · q -50000 / 0 / 100000"), { t, qs: [-50000, 0, 100000] });
    assert.equal(formatNumericPoint({ t, qs: [1, 2, 3], mkt: { edges: [], cum: [] } }), "2026-12-07 17:39 · q 1 / 2 / 3");
  });

  it("can't be mistaken for a probability line, and vice versa", () => {
    assert.equal(parseNumericPoint("2026-12-07 17:39 · me 33% · mkt 41%"), undefined);
    assert.equal(parseNumericPoint("2026-12-07 17:39 · me 3.4% / 3.6% / 4%"), undefined);
  });

  it("drops a market part that doesn't read, keeping your points", () => {
    const t = at("2026-12-07 17:39");
    for (const m of ["3.55:12", "3.55:120%", "3.65:10% 3.55:20%", "3.55:30% 3.65:20%", "x:1%", "3.55:12% junk"]) {
      assert.deepEqual(parseNumericPoint(`2026-12-07 17:39 · q 1 / 2 / 3 · mkt ${m}`), { t, qs: [1, 2, 3] }, m);
    }
    assert.deepEqual(parseNumericPoint("2026-12-07 17:39 · q 1 / 2 / 3 · mkt 1e3:5% 2E3:6%")?.mkt, { edges: [1000, 2000], cum: [0.05, 0.06] });
  });

  it("refuses lines that aren't points", () => {
    for (const s of [undefined, 5, "", "2026-12-07 · q 1 / 2 / 3", "2026-12-07 17:39 · q 1 / 2", "2026-12-07 17:39 · q 1 / 2 / 3 / 4", "2026-12-07 17:39 · q a / b / c", "2026-13-45 17:39 · q 1 / 2 / 3x"]) {
      assert.equal(parseNumericPoint(s), undefined, String(s));
    }
  });

  it("sorts a history and skips bad lines", () => {
    const h = parseNumericHistory(["2026-12-02 10:00 · q 2 / 3 / 4", "junk", 7, "2026-12-01 10:00 · q 1 / 2 / 3"]);
    assert.deepEqual(h.map((x) => x.qs[0]), [1, 2]);
    assert.deepEqual(parseNumericHistory(undefined), []);
  });
});

// ---------- Writing notes ----------

describe("createNumeric", () => {
  it("writes the note with the market's live edges and a log line", async () => {
    const app = new FakeApp();
    const t = at("2026-12-07 17:39");
    const file = await createNumeric(app as never, "Forecasts", {
      question: "CPI YoY for November?", qs: [3.4, 3.75, 0.1 + 4], unit: " % ", step: 0.1, min: 0, market: { provider: "kalshi", id: "KXCPIYOY-26NOV" },
      mkt: { edges: [3.05, 3.55, 3.65, 3.75, 3.85, 4.25], cum: [0.001, 0.12, 0.385, 0.7, 0.92, 0.999] }, resolves: "2026-12-10", topic: "Economy", reasoning: "Shelter cooling.", blind: true,
    }, t);
    assert.equal(file.path, "Forecasts/CPI YoY for November.md");
    const fm = app.fm(file.path);
    assert.deepEqual(fm, {
      type: "forecast", kind: "number", question: "CPI YoY for November?", market: "kalshi:KXCPIYOY-26NOV", value_unit: "%", value_step: 0.1, value_min: 0,
      quantiles: [3.4, 3.75, 4.1], quantiles_initial: [3.4, 3.75, 4.1], created: fm.created, updated: fm.updated, resolves: "2026-12-10", topic: "Economy",
      blind: true, status: "open", history: ["2026-12-07 17:39 · q 3.4 / 3.75 / 4.1 · mkt 3.55:12% 3.65:38.5% 3.75:70% 3.85:92%"],
    });
    const body = app.body(file.path);
    assert.match(body, /```forecast-chart\n```/);
    assert.match(body, /## Reasoning\nShelter cooling\./);
    assert.match(body, /## Log\n- \d{4}-\d{2}-\d{2} \d{2}:\d{2} · created · me 3.4 – 4.1% \(median 3.75%\) · market median 3.687%/);
    const f = numericForFile(app as never, file)!;
    assert.equal(f.market?.id, "KXCPIYOY-26NOV");
    assert.equal(forecastForFile(app as never, file), null); // not a yes/no forecast
  });

  it("writes a note without a market, and leaves blind off without one", async () => {
    const app = new FakeApp();
    const file = await createNumeric(app as never, "", { question: "Seats?", qs: [300, 320, 340], unit: "seats", step: 1, blind: true }, at("2026-12-07 10:00"));
    const fm = app.fm(file.path);
    assert.equal(fm.market, undefined);
    assert.equal(fm.blind, undefined);
    assert.equal(fm.value_min, undefined);
    assert.deepEqual(fm.history, ["2026-12-07 10:00 · q 300 / 320 / 340"]);
    assert.match(app.body(file.path), /## Reasoning\n- \n/);
    assert.match(app.body(file.path), /created · me 300 – 340 seats \(median 320 seats\)\n/);
  });

  it("keeps no market part when the market is sure at every edge or has no reading", async () => {
    const app = new FakeApp();
    const sure = await createNumeric(app as never, "F", { question: "A", qs: [1, 2, 3], unit: "", step: 0, market: { provider: "kalshi", id: "K" }, mkt: { edges: [1, 2], cum: [0, 1] } }, at("2026-12-07 10:00"));
    assert.deepEqual(app.fm(sure.path).history, ["2026-12-07 10:00 · q 1 / 2 / 3"]);
    const none = await createNumeric(app as never, "F", { question: "B", qs: [1, 2, 3], unit: "", step: 0, market: { provider: "polymarket", id: "p" } }, at("2026-12-07 10:00"));
    assert.equal(app.fm(none.path).market, "polymarket:p");
    // A market reading without a market isn't kept.
    const stray = await createNumeric(app as never, "F", { question: "C", qs: [1, 2, 3], unit: "", step: 0, mkt: { edges: [2], cum: [0.5] } }, at("2026-12-07 10:00"));
    assert.deepEqual(app.fm(stray.path).history, ["2026-12-07 10:00 · q 1 / 2 / 3"]);
  });

  it("refuses bad points and Manifold", async () => {
    const app = new FakeApp();
    await assert.rejects(createNumeric(app as never, "F", { question: "A", qs: [3, 2, 1], unit: "", step: 0 }), /at least the one before/);
    await assert.rejects(createNumeric(app as never, "F", { question: "A", qs: [1, 2, 3], unit: "", step: 0, min: 2 }), /below the lowest/);
    await assert.rejects(createNumeric(app as never, "F", { question: "A", qs: [1, 2, 3], unit: "", step: 0, market: { provider: "manifold", id: "m" } }), /Manifold/);
    assert.equal(app.files.size, 0);
  });

  it("clamps a negative step to 0", async () => {
    const app = new FakeApp();
    const f = await createNumeric(app as never, "F", { question: "A", qs: [1, 2, 3], unit: "", step: -1 });
    assert.equal(app.fm(f.path).value_step, 0);
  });
});

describe("updateNumeric", () => {
  it("adds a point with the market then and logs it", async () => {
    const app = new FakeApp();
    const file = app.add("F/cpi.md", base({ market: "kalshi:KX" }), "## Log\n- old\n");
    await updateNumeric(app as never, file, [3.5, 3.7, 3.9], { edges: [3.55, 3.65], cum: [0.2, 0.5] }, "New data", at("2026-12-05 08:00"));
    const fm = app.fm("F/cpi.md");
    assert.deepEqual(fm.quantiles, [3.5, 3.7, 3.9]);
    assert.equal(fm.updated, "2026-12-05 08:00");
    assert.deepEqual(fm.history, ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1", "2026-12-05 08:00 · q 3.5 / 3.7 / 3.9 · mkt 3.55:20% 3.65:50%"]);
    assert.match(app.body("F/cpi.md"), /- old\n- .* · updated · me 3.5 – 3.9% \(median 3.7%\) · market median 3.6\d*% — New data\n/);
  });

  it("never pairs a new forecast with an old market reading, and never goes back in time", async () => {
    const app = new FakeApp();
    const file = app.add("F/cpi.md", base({ market: "kalshi:KX", history: ["2026-12-09 10:00 · q 3.4 / 3.7 / 4.1 · mkt 3.55:20%"] }));
    await updateNumeric(app as never, file, [3.5, 3.7, 3.9], undefined, undefined, at("2026-12-05 08:00"));
    assert.deepEqual(app.fm("F/cpi.md").history, ["2026-12-09 10:00 · q 3.4 / 3.7 / 4.1 · mkt 3.55:20%", "2026-12-09 10:00 · q 3.5 / 3.7 / 3.9"]);
    assert.match(app.body("F/cpi.md"), /## Log\n- .* · updated · me 3.5 – 3.9% \(median 3.7%\)\n/);
  });

  it("ignores a market reading without a market, and a history synthesised from nothing", async () => {
    const app = new FakeApp();
    const file = app.add("F/n.md", base({ history: undefined, updated: undefined, created: undefined }));
    await updateNumeric(app as never, file, [1, 2, 3], { edges: [2], cum: [0.5] }, undefined, at("2026-12-05 08:00"));
    assert.deepEqual(app.fm("F/n.md").history, ["2026-12-05 08:00 · q 1 / 2 / 3"]);
  });

  it("refuses notes that aren't open numeric forecasts, and bad points", async () => {
    const app = new FakeApp();
    const yesno = app.add("F/y.md", { type: "forecast", forecast: 0.4 });
    await assert.rejects(updateNumeric(app as never, yesno, [1, 2, 3]), /Not a number or date forecast/);
    const done = app.add("F/d.md", base({ status: "resolved", result_value: 3.7 }));
    await assert.rejects(updateNumeric(app as never, done, [1, 2, 3]), /already resolved/);
    const file = app.add("F/c.md", base());
    await assert.rejects(updateNumeric(app as never, file, [1, 2, 3, 4, 5]), /same 3 points/);
    await assert.rejects(updateNumeric(app as never, file, [3, 2, 1]), /at least the one before/);
  });
});

describe("resolveNumeric", () => {
  it("records the value, logs it and writes a review against the market", async () => {
    const app = new FakeApp();
    const file = app.add("F/cpi.md", base({
      market: "kalshi:KX", history: ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1 · mkt 3.55:20% 3.65:50% 3.75:80%", "2026-12-05 10:00 · q 3.5 / 3.7 / 3.9 · mkt 3.55:10% 3.65:40% 3.75:85%"],
      quantiles: [3.5, 3.7, 3.9],
    }), "## Log\n");
    await resolveNumeric(app as never, file, { value: 3.7 }, "kalshi", at("2026-12-10 08:30"));
    const fm = app.fm("F/cpi.md");
    assert.equal(fm.status, "resolved");
    assert.equal(fm.result_value, 3.7);
    assert.equal(fm.result_range, undefined);
    assert.equal(fm.resolved_at, "2026-12-10 08:30");
    assert.equal(fm.resolution_source, "kalshi");
    const body = app.body("F/cpi.md");
    assert.match(body, /· resolved 3.7% \(kalshi\)/);
    assert.match(body, /## Review\n- Resolved \*\*3.7%\*\* on .*Your last forecast: 3.5 – 3.9% \(median 3.7%\); the market's median then 3.6\d*%\./);
    assert.match(body, /- The answer was inside your 80% range, at the 50th percentile of your forecast\./);
    assert.match(body, /- Against the market, last forecast \(ranked probability score, lower is better\): you 0\.\d{3} · market 0\.\d{3}\./);
    assert.match(body, /- Averaged over time \(2 forecasts, each counted for as long as it stood\): you /);
    const f = numericForFile(app as never, file)!;
    assert.deepEqual(f.result, { value: 3.7 });
  });

  it("records a range with open ends, replacing an earlier answer", async () => {
    const app = new FakeApp();
    const file = app.add("F/btc.md", base({ result_value: 5, value_unit: "", value_step: 0, quantiles: [40000, 46000, 54000] }));
    await resolveNumeric(app as never, file, { hi: 38000 }, "polymarket", at("2026-12-13 18:00"));
    const fm = app.fm("F/btc.md");
    assert.deepEqual(fm.result_range, [null, 38000]);
    assert.equal(fm.result_value, undefined);
    const body = app.body("F/btc.md");
    assert.match(body, /resolved 38,000 or less \(polymarket\)/);
    assert.match(body, /The answer was outside your 80% range\./); // no percentile for an open range
    assert.doesNotMatch(body, /Against the market/);
  });

  it("voids without a review", async () => {
    const app = new FakeApp();
    const file = app.add("F/v.md", base({ result_value: 3 }), "## Log\n");
    await resolveNumeric(app as never, file, "void", "manual");
    assert.equal(app.fm("F/v.md").status, "void");
    assert.equal(app.fm("F/v.md").result_value, undefined);
    assert.match(app.body("F/v.md"), /resolved VOID \(manual\)/);
    assert.doesNotMatch(app.body("F/v.md"), /## Review/);
  });

  it("says nothing about the range when a range answer straddles it", async () => {
    const app = new FakeApp();
    const file = app.add("F/r.md", base({ quantiles: [3, 4, 5], value_step: 0 }));
    await resolveNumeric(app as never, file, { lo: 4.5, hi: 6 }, "manual");
    assert.doesNotMatch(app.body("F/r.md"), /80% range/);
  });

  it("refuses bad answers and other notes", async () => {
    const app = new FakeApp();
    const file = app.add("F/c.md", base());
    await assert.rejects(resolveNumeric(app as never, file, { value: NaN }, "manual"), /as a number/);
    await assert.rejects(resolveNumeric(app as never, file, {}, "manual"), /as a number/);
    await assert.rejects(resolveNumeric(app as never, file, { lo: 5, hi: 4 }, "manual"), /low end is above/);
    const yesno = app.add("F/y.md", { type: "forecast", forecast: 0.4 });
    await assert.rejects(resolveNumeric(app as never, yesno, { value: 1 }, "manual"), /Not a number or date forecast/);
    assert.equal(app.fm("F/c.md").status, "open");
  });
});

describe("shared commands on numeric notes", () => {
  it("moves the resolve date and excludes from stats", async () => {
    const app = new FakeApp();
    const file = app.add("F/c.md", base({ resolves: "2026-12-10" }), "## Log\n");
    assert.equal(await setResolves(app as never, file, "2026-12-12"), true);
    assert.equal(app.fm("F/c.md").resolves, "2026-12-12");
    assert.equal(await setResolves(app as never, file, "2026-12-12"), false);
    await setExcluded(app as never, file, true);
    assert.equal(numericForFile(app as never, file)!.excluded, true);
  });

  it("are listed apart from the other forecasts", () => {
    const app = new FakeApp();
    app.add("F/c.md", base());
    app.add("F/y.md", { type: "forecast", forecast: 0.4 });
    app.add("F/bad.md", { ...base(), quantiles: [3, 2, 1] });
    assert.deepEqual(listNumeric(app as never).map((f) => f.path), ["F/c.md"]);
    assert.deepEqual(listForecasts(app as never).map((f) => f.path), ["F/y.md"]);
    assert.equal(numericForFile(app as never, null), null);
  });
});

describe("text", () => {
  it("describes your points and answers", () => {
    assert.equal(rangeText([3.4, 3.75, 4.1], { unit: "%", step: 0.01 }), "3.4 – 4.1% (median 3.75%)");
    assert.equal(rangeText([12000, 15000, 19000], { unit: "cars", step: 100 }), "12,000 – 19,000 cars (median 15,000 cars)");
    assert.equal(rangeText([60, 64, 70], { unit: "°F", step: 1 }), "60 – 70°F (median 64°F)");
    assert.equal(rangeText([1, 2, 3], { unit: "$", step: 1 }), "$1 – $3 (median $2)");
    assert.equal(rangeText([-3, -1, 2], { unit: "%", step: 1 }), "-3 – 2% (median -1%)");
    assert.equal(rangeText([1, 2, 3, 4, 5], { unit: "%", step: 1 }), "1 / 2 / 3 / 4 / 5%");
    assert.equal(rangeText([1, 2, 3, 4, 5], { unit: "$", step: 1 }), "$1 / $2 / $3 / $4 / $5");
    assert.equal(rangeText([4, 4, 4], { unit: "%", step: 0.25 }), "4%");
    assert.equal(rangeText([1, 2, 3, 4, 5], { unit: "", step: 1 }), "1 / 2 / 3 / 4 / 5");
    assert.equal(resultText({ value: 67 }, { unit: "°F", step: 1 }), "67°F");
    assert.equal(resultText({ lo: 66, hi: 67 }, { unit: "°F", step: 1 }), "66°F – 67°F");
    assert.equal(resultText({ lo: 4.4 }, { unit: "%", step: 0.1 }), "4.4% or more");
    assert.equal(resultText({ hi: 38000 }, { unit: "", step: 0 }), "38,000 or less");
    assert.equal(resultText({}, { unit: "", step: 0 }), "unknown");
    assert.equal(marketMedian(undefined), undefined);
    assert.equal(marketMedian({ edges: [1], cum: [0.5] }), undefined);
    near(marketMedian({ edges: [1, 2], cum: [0.25, 0.75] }), 1.5);
  });
});

// ---------- Scoring ----------

describe("numeric scoring", () => {
  const resolved = (fm: Record<string, unknown> = {}) => num({ status: "resolved", result_value: 3.7, resolved_at: "2026-12-11 10:00", market: "kalshi:KX", ...fm });

  it("scores you and the market at the market's edges, per point and over time", () => {
    const f = resolved({ history: ["2026-12-01 10:00 · q 3 / 3.5 / 4 · mkt 3.55:30% 3.65:45% 3.75:60%", "2026-12-06 10:00 · q 3.4 / 3.7 / 4.1 · mkt 3.55:10% 3.65:40% 3.75:85%"] });
    const [p1, p2] = f.history;
    const r1 = pointRps(f, p1, { value: 3.7 })!, r2 = pointRps(f, p2, { value: 3.7 })!;
    // Market at the second point: edges 3.55 (0), 3.65 (0), 3.75 (1), carried on 0.1 apart out to your 10%
    // point (3.4): 3.45 and 3.35 (0), and your 90% point (4.1): 3.85 to 4.15 (1). Past its ends the market
    // stays at 10% and 85%.
    const below = [3.35, 3.45], above = [3.85, 3.95, 4.05, 4.15];
    near(r2.market, (2 * 0.1 ** 2 + 0.1 ** 2 + 0.4 ** 2 + 0.15 ** 2 + 4 * 0.15 ** 2) / 9);
    const d = distOf(f, p2.qs);
    const sq = (es: number[], o: number) => es.reduce((a, e) => a + (cdf(d, e) - o) ** 2, 0);
    near(r2.you, (sq([...below, 3.55, 3.65], 0) + sq([3.75, ...above], 1)) / 9);
    const latest = scoreNumeric(f, "latest")!;
    near(latest.you, r2.you);
    near(latest.market, r2.market);
    const time = scoreNumeric(f, "time")!;
    near(time.you, (r1.you + r2.you) / 2); // five days each
    near(time.market, (r1.market + r2.market) / 2);
    assert.equal(time.points, 2);
    near(time.pit, (cdf(d, 3.65) + cdf(d, 3.75)) / 2); // the middle of 3.7's step
    assert.equal(time.in80, 1);
    assert.equal(latest.in80, 1);
    assert.equal(pointRps(f, { t: 0, qs: [1, 2, 3] }, { value: 1 }), undefined);
  });

  it("weights only the time the market had a reading, and finds coverage over all of it", () => {
    const f = resolved({ history: ["2026-12-01 10:00 · q 1 / 2 / 3", "2026-12-06 10:00 · q 3.4 / 3.7 / 4.1 · mkt 3.65:40%"] });
    const time = scoreNumeric(f, "time")!;
    near(time.market, pointRps(f, f.history[1], { value: 3.7 })!.market);
    near(time.in80, 0.5); // out for the first five days, in for the next five
    const none = scoreNumeric(resolved({ history: ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1"] }), "time")!;
    assert.equal(none.market, undefined);
    assert.equal(none.you, undefined);
  });

  it("falls back to the latest point when no time passed", () => {
    const f = resolved({ resolved_at: "2026-12-01 10:00", history: ["2026-12-01 10:00 · q 1 / 2 / 3 · mkt 3.65:40%", "2026-12-01 10:00 · q 3.4 / 3.7 / 4.1 · mkt 3.65:30%"] });
    const time = scoreNumeric(f, "time")!;
    near(time.market, pointRps(f, f.history[1], { value: 3.7 })!.market);
    assert.equal(time.in80, 1);
    const onlyFirst = resolved({ resolved_at: "2026-12-01 10:00", history: ["2026-12-01 10:00 · q 1 / 2 / 3 · mkt 3.65:40%", "2026-12-01 10:00 · q 3.4 / 3.7 / 4.1"] });
    near(scoreNumeric(onlyFirst, "time")!.market, 0.16); // the latest point with a reading
  });

  it("isn't scored until resolved with an answer", () => {
    assert.equal(scoreNumeric(num(), "time"), null);
    assert.equal(scoreNumeric(num({ status: "void" }), "time"), null);
  });

  it("knows a late forecast", () => {
    const f = resolved({ resolved_at: "2026-12-03 10:00" });
    assert.equal(isLateNumeric(f, 7), true);
    assert.equal(isLateNumeric(f, 1), false);
    assert.equal(isLateNumeric(f, 0), false);
    assert.equal(isLateNumeric(num(), 7), false);
  });

  it("summarizes coverage, PIT, and the edge over the market", () => {
    const win = resolved({ history: ["2026-12-01 10:00 · q 3.6 / 3.7 / 3.8 · mkt 3.55:30% 3.65:45% 3.75:60%"] }); // tight and right
    const loss = resolved({ result_value: 4.5, history: ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1 · mkt 3.55:5% 3.65:10% 3.75:20%"] }, ); // outside the range
    const noMkt = resolved({ market: undefined, result_value: 3.5 });
    const late = resolved({ resolved_at: "2026-12-02 10:00", result_value: 9, history: ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1 · mkt 3.65:50%"] });
    const s = summarizeNumeric([win, loss, noMkt, late, num(), num({ status: "void" }), resolved({ exclude_from_stats: true })], "latest", 7);
    assert.equal(s.open, 1);
    assert.equal(s.voided, 1);
    assert.equal(s.excluded, 1);
    assert.equal(s.resolved, 4);
    assert.equal(s.late, 1);
    assert.equal(s.cover80.n, 3); // late left out
    assert.equal(s.cover80.hits, 2);
    near(s.cover80.rate, 2 / 3);
    assert.ok(s.cover80.lo! < 2 / 3 && s.cover80.hi! > 2 / 3);
    assert.equal(s.pits.length, 3);
    assert.equal(s.pitBins.reduce((a, b) => a + b, 0), 3);
    assert.equal(s.h2hN, 3); // late kept against the market
    assert.equal(s.wins + s.losses, 3);
    assert.ok(s.edge !== undefined);
    near(s.edge, s.market! - s.you!);
    const empty = summarizeNumeric([]);
    assert.deepEqual(empty.cover80, { hits: 0, n: 0 });
    assert.equal(empty.edge, undefined);
  });

  it("knows the market's chance the answer lands in your 80% range", () => {
    const f = num({ quantiles: [3.5, 3.7, 3.9] });
    near(marketInRange(f, { edges: [3.45, 3.95], cum: [0.1, 0.8] }), 0.7);
    assert.equal(marketInRange(f, { edges: [3.65], cum: [0.5] }), undefined);
  });
});

describe("marketRps: scoring past the market's ends", () => {
  const d3 = (qs: number[], extra = {}) => ({ qs, levels: LEVELS_3, step: 0.01, ...extra });
  // US gas prices, July 2026: Kalshi's ladder a week out ran from 4.105 to 4.505; the answer was 4.106.
  const GAS = {
    edges: [4.105, 4.125, 4.145, 4.165, 4.185, 4.205, 4.225, 4.245, 4.265, 4.285, 4.305, 4.405, 4.505],
    cum: [0.015, 0.035, 0.085, 0.115, 0.195, 0.29, 0.415, 0.55, 0.705, 0.805, 0.84, 0.965, 0.985],
  };
  const ANS = { value: 4.106 };

  it("doesn't let a range far below the market's beat it (the gas-price case)", () => {
    const far = marketRps(d3([3, 3.2, 3.4]), GAS, ANS)!;
    assert.ok(far.you > far.market, `${far.you} > ${far.market}`);
    // At the market's own edges alone, the far-off range would have won.
    const own = rps((e) => cdf(d3([3, 3.2, 3.4]), e), GAS.edges, ANS)!;
    assert.ok(own < rps((e) => GAS.cum[GAS.edges.indexOf(e)], GAS.edges, ANS)!);
  });

  it("still lets a close range beat the market, and scores further off worse", () => {
    const close = marketRps(d3([4.0, 4.1, 4.2]), GAS, ANS)!;
    assert.ok(close.you < close.market);
    const offs = [[3.9, 4.0, 4.1], [3.5, 3.6, 3.7], [3, 3.2, 3.4], [2, 2.2, 2.4]].map((qs) => marketRps(d3(qs), GAS, ANS)!.you);
    for (let i = 1; i < offs.length; i++) assert.ok(offs[i] > offs[i - 1], `${offs[i]} > ${offs[i - 1]}`);
  });

  it("is the plain RPS at the market's edges when you and the answer are within them", () => {
    const d = d3([4.15, 4.2, 4.3]);
    const r = { value: 4.2 };
    const got = marketRps(d, GAS, r)!;
    near(got.you, rps((e) => cdf(d, e), GAS.edges, r)!);
    near(got.market, rps((e) => GAS.cum[GAS.edges.indexOf(e)], GAS.edges, r)!);
  });

  it("charges the market for an answer past its end, at the chance it gave there", () => {
    const M = { edges: [10, 20, 30], cum: [0.2, 0.5, 0.9] };
    const d = d3([42, 50, 58]);
    const got = marketRps(d, M, { value: 50 })!;
    // Edges carried on to 60 (past your 90% point, 58). The market stays at 90% past 30: wrong at 40 (the
    // answer is above it), right at 50 and 60.
    const edges = [10, 20, 30, 40, 50, 60];
    const mk = (e: number) => (e <= 30 ? M.cum[M.edges.indexOf(e)] : 0.9);
    near(got.market, rps(mk, edges, { value: 50 })!);
    near(got.you, rps((e) => cdf(d, e), edges, { value: 50 })!);
    assert.ok(got.you < got.market);
  });

  it("doesn't go below the lowest possible value", () => {
    const M = { edges: [10, 20, 30], cum: [0.2, 0.5, 0.9] };
    const d = d3([-40, 0, 5], { min: 0 });
    const withMin = marketRps(d, M, { value: 15 })!;
    near(withMin.you, rps((e) => cdf(d, e), [0, 10, 20, 30], { value: 15 })!);
    near(withMin.market, rps((e) => (e < 10 ? 0.2 : M.cum[M.edges.indexOf(e)]), [0, 10, 20, 30], { value: 15 })!);
  });

  it("doesn't carry on a market with a single edge (no spacing to go by)", () => {
    const M = { edges: [20], cum: [0.3] };
    const d = d3([50, 60, 70]);
    const got = marketRps(d, M, { value: 65 })!;
    near(got.you, cdf(d, 20) ** 2);
    near(got.market, 0.09);
  });

  it("skips edges a range answer runs across, and is undefined when that's all of them", () => {
    const M = { edges: [10, 20, 30], cum: [0.2, 0.5, 0.9] };
    const d = d3([5, 15, 25]);
    // Not by 30 (lo 31): 10, 20, 30 and your 10% point's extra edge (0) are decided; nothing above 30 is.
    const got = marketRps(d, M, { lo: 31 })!;
    near(got.market, rps((e) => (e < 10 ? 0.2 : M.cum[M.edges.indexOf(e)]), [0, 10, 20, 30], { lo: 31 })!);
    assert.equal(marketRps(d3([12, 15, 18]), { edges: [15], cum: [0.5] }, { lo: 10, hi: 20 }), undefined);
    assert.equal(marketRps(d, { edges: [], cum: [] }, { value: 1 }), undefined);
  });
});

describe("reviewLines", () => {
  it("leaves out the market when there was no reading", () => {
    const f = num({ status: "resolved", result_value: 3.7 });
    const lines = reviewLines(f);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /Your last forecast: 3.4 – 4.1% \(median 3.7%\)\.$/);
    assert.match(lines[1], /inside your 80% range, at the \d+(st|nd|rd|th) percentile/);
  });

  it("writes the percentile as an ordinal, kept between 1st and 99th", () => {
    // 10% at 0, 50% at 50, 90% at 100: the CDF is 0.1 + 0.4·v/50 below the median.
    const line = (v: number) => reviewLines(num({ status: "resolved", value_step: 0, value_unit: "", result_value: v, quantiles: [0, 50, 100] }))[1];
    for (const [v, want] of [[1.25, "11th"], [2.5, "12th"], [26.25, "31st"], [27.5, "32nd"], [28.75, "33rd"], [51.25, "51st"], [52.5, "52nd"], [53.75, "53rd"], [12.5, "20th"]] as const) {
      assert.match(line(v), new RegExp(`at the ${want} percentile`), `${v}`);
    }
    assert.match(line(-1000), /outside your 80% range, at the 1st percentile/);
    assert.match(line(1000), /outside your 80% range, at the 99th percentile/);
  });
});

// ---------- Reminders ----------

describe("numericAttention", () => {
  const S = { dueSoonDays: 7, staleDays: 30, driftPoints: 10 };
  const now = new Date(at("2026-12-08 12:00"));

  it("flags overdue, due soon and stale like the others", () => {
    const items = numericAttention([
      num({ resolves: "2026-12-01" }, "F/over.md"),
      num({ resolves: "2026-12-10", history: ["2026-12-07 10:00 · q 3.4 / 3.7 / 4.1"] }, "F/soon.md"),
      num({ history: ["2026-10-01 10:00 · q 3.4 / 3.7 / 4.1"] }, "F/stale.md"),
      num({ history: ["2026-12-07 10:00 · q 3.4 / 3.7 / 4.1"] }, "F/fine.md"),
      num({ status: "void" }, "F/void.md"),
    ], {}, { "F/stale.md": "2026-12-01" }, S, now);
    assert.deepEqual(items.map((i) => [i.f.path, i.reasons.map((r) => r.kind)]), [["F/over.md"], ["F/soon.md"], ["F/stale.md"]].map(([p]) => [p, p === "F/over.md" ? ["overdue"] : p === "F/soon.md" ? ["due-soon"] : ["stale"]]));
    const snoozed = numericAttention([num({ resolves: "2026-12-10", history: ["2026-12-07 10:00 · q 3.4 / 3.7 / 4.1"] }, "F/soon.md")], {}, { "F/soon.md": "2026-12-20" }, S, now);
    assert.equal(snoozed.length, 0);
  });

  it("flags the market moving against your range, and stays quiet otherwise", () => {
    const f = num({ market: "kalshi:KX", quantiles: [3.5, 3.7, 3.9], history: ["2026-12-07 10:00 · q 3.5 / 3.7 / 3.9 · mkt 3.45:10% 3.95:80%"] }, "F/m.md");
    const moved = numericAttention([f], { "F/m.md": { p: 0.45, at: at("2026-12-08 09:00") } }, {}, S, now);
    assert.equal(moved[0].reasons[0].kind, "drift");
    assert.match(moved[0].reasons[0].text, /went down 25 pts since your last forecast \(70% → 45%\)/);
    assert.equal(numericAttention([f], { "F/m.md": { p: 0.75, at: at("2026-12-08 09:00") } }, {}, S, now).length, 0);
    assert.equal(numericAttention([f], { "F/m.md": { p: 0.2, at: at("2026-12-06 09:00") } }, {}, S, now).length, 0); // seen before your forecast
    const noReading = num({ market: "kalshi:KX", history: ["2026-12-07 10:00 · q 3.4 / 3.7 / 4.1"] }, "F/n.md");
    assert.equal(numericAttention([noReading], { "F/n.md": { p: 0.1, at: at("2026-12-08 09:00") } }, {}, S, now).length, 0);
  });
});

// ---------- Background check ----------

describe("checkAllResolutions with numeric forecasts", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  const runWithTimers = async <T>(p: Promise<T>) => {
    for (let i = 0; i < 60; i++) { await new Promise((r) => setImmediate(r)); mock.timers.tick(250); }
    return p;
  };
  const km = (ticker: string, m: Record<string, unknown>) => ({ ticker, yes_bid_dollars: "0.40", yes_ask_dollars: "0.44", ...m });
  const ladder = (result?: string) => ok({ event: { event_ticker: "KXCPIYOY-26NOV", title: "CPI", mutually_exclusive: false }, markets: [
    km("T3.6", { strike_type: "greater", floor_strike: 3.6, yes_sub_title: "Above 3.6%", yes_bid_dollars: "0.70", yes_ask_dollars: "0.74", ...(result ? { result: "yes", expiration_value: result } : {}) }),
    km("T3.8", { strike_type: "greater", floor_strike: 3.8, yes_sub_title: "Above 3.8%", yes_bid_dollars: "0.20", yes_ask_dollars: "0.24", ...(result ? { result: "no", expiration_value: result } : {}) }),
  ] });

  it("resolves settled range events, records the market for open ones, and reports errors", async () => {
    const app = new FakeApp();
    app.add("F/settled.md", base({ market: "kalshi:KXCPIYOY-26OCT" }), "## Log\n");
    app.add("F/open.md", base({ market: "kalshi:KXCPIYOY-26NOV", quantiles: [3.5, 3.7, 3.9] }));
    app.add("F/broken.md", base({ market: "kalshi:KXGONE" }));
    app.add("F/void.md", base({ market: "polymarket:gone-void", value_step: 0, quantiles: [1, 2, 3] }), "## Log\n");
    app.add("F/nomarket.md", base());
    routes({
      "/events/KXCPIYOY-26OCT": () => ladder("3.7"),
      "/events/KXCPIYOY-26NOV": () => ladder(),
      "/events/slug/gone-void": ok({ slug: "gone-void", negRisk: true, markets: ["<1", "1-2", ">2"].map((t) => ({ slug: t, groupItemTitle: t, closed: true, outcomePrices: '["0.5","0.5"]' })) }),
    });
    const observed: Record<string, number> = {};
    const h = { ...host(app), recordObserved: (p: string, v: number) => { observed[p] = v; }, saveState: async () => {}, notifyChanged: () => {} } as never;
    const r = await runWithTimers(checkAllResolutions(h));
    assert.equal(r.checked, 4);
    assert.deepEqual(r.resolved, [{ question: "CPI YoY for November?", result: "3.7%", path: "F/settled.md" }, { question: "CPI YoY for November?", result: "void", path: "F/void.md" }]);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0].error, /not found/);
    assert.equal(app.fm("F/settled.md").result_value, 3.7);
    assert.equal(app.fm("F/void.md").status, "void");
    // Open: above 3.6 at 72% → P(≤3.65) = 28%; above 3.8 at 22% → P(≤3.85) = 78%. Your 80% range 3.5–3.9 → edges 3.45–3.95.
    assert.ok(observed["F/open.md"] > 0.5 && observed["F/open.md"] <= 1);
    assert.deepEqual(Object.keys(observed), ["F/open.md"]);
  });

  it("records nothing when the market can't be read as a distribution", async () => {
    const app = new FakeApp();
    app.add("F/open.md", base({ market: "kalshi:KXONE" }));
    routes({ "/events/KXONE": ok({ event: { event_ticker: "KXONE", mutually_exclusive: false }, markets: [km("T1", { strike_type: "greater", floor_strike: 1 })] }) });
    const observed: Record<string, number> = {};
    const h = { ...host(app), recordObserved: (p: string, v: number) => { observed[p] = v; }, saveState: async () => {}, notifyChanged: () => {} } as never;
    const r = await runWithTimers(checkAllResolutions(h));
    assert.equal(r.checked, 1);
    assert.deepEqual(observed, {});
    assert.deepEqual(r.errors, []);
  });
});

void KB; void DAY;

// ---------- Export ----------

import { NUMERIC_COLUMNS, NUMERIC_HISTORY_COLUMNS, exportCsv, numericHistoryTable, numericTable } from "../../src/journal/export";

describe("numeric CSV", () => {
  const f1 = num({
    market: "kalshi:KX", topic: "Economy", value_min: 0, quantiles_initial: [3.3, 3.6, 4.2], status: "resolved", result_value: 3.7, resolved: "2026-12-10", resolved_at: "2026-12-10 10:00",
    history: ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1 · mkt 3.55:20% 3.65:50% 3.75:80%"], blind: true,
  }, "F/a.md");
  const f2 = num({ created: "2026-11-01", status: "resolved", result_range: [null, 3], value_unit: "", exclude_from_stats: true, history: ["2026-11-01 10:00 · q 3.4 / 3.7 / 4.1", "2026-11-02 10:00 · q 3.3 / 3.7 / 4.1"] }, "F/b.md");

  it("has a row per forecast, oldest first, with scores once resolved", () => {
    const t = numericTable([f1, f2, num({}, "F/c.md")], "latest");
    assert.deepEqual(t[0], [...NUMERIC_COLUMNS]);
    const row = (i: number) => Object.fromEntries(NUMERIC_COLUMNS.map((c, k) => [c, t[i][k]]));
    const b = row(1), a = row(2), c = row(3);
    assert.equal(b.file, "F/b.md");
    assert.equal(b.result_high, 3);
    assert.equal(b.result_low, undefined);
    assert.equal(b.result_value, undefined);
    assert.equal(b.unit, undefined);
    assert.equal(b.excluded, "yes");
    assert.equal(b.updates, 2);
    assert.equal(b.in_80, 0);
    assert.equal(b.your_rps, undefined);
    assert.equal(a.market, "kalshi:KX");
    assert.equal(a.levels, "0.1; 0.5; 0.9");
    assert.equal(a.quantiles, "3.4; 3.7; 4.1");
    assert.equal(a.quantiles_initial, "3.3; 3.6; 4.2");
    assert.equal(a.min, 0);
    assert.equal(a.result_value, 3.7);
    assert.equal(a.in_80, 1);
    assert.equal(a.blind, "yes");
    assert.ok(typeof a.your_rps === "number" && typeof a.market_rps === "number" && typeof a.pit === "number");
    assert.equal(c.status, "open");
    assert.equal(c.pit, undefined);
  });

  it("has a row per point with the market's median then", () => {
    const t = numericHistoryTable([f2, f1, num({ history: [] , updated: undefined, created: undefined }, "F/z.md")]);
    assert.deepEqual(t[0], [...NUMERIC_HISTORY_COLUMNS]);
    assert.equal(t.length, 4); // the point with no time is left out
    assert.deepEqual(t[1].slice(0, 4), ["CPI YoY for November?", "F/a.md", "2026-12-01 10:00", "3.4; 3.7; 4.1"]);
    near(t[1][4] as number, 3.65);
    assert.equal(t[1][4], Math.round((t[1][4] as number) * 100) / 100); // rounded to a tenth of the 0.1 step
    assert.equal(t[2][4], undefined);
  });

  it("writes the number files only when there are number forecasts", async () => {
    const app = new FakeApp();
    const none = await exportCsv(app as never, "F", [], "time");
    assert.equal(none.length, 2);
    const paths = await exportCsv(app as never, "F", [], "time", [f1]);
    assert.equal(paths.length, 4);
    assert.match(paths[2], /F\/Forecast export \d{4}-\d{2}-\d{2} numbers\.csv$/);
    assert.match(paths[3], /numbers history\.csv$/);
    assert.match(app.read(paths[2]), /^question,file,topic,market,status,kind,unit/);
  });
});
