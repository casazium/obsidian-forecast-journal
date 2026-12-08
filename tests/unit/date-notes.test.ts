import { FakeApp, at, host, ok, routes } from "../helpers";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { Notice, __setRequestHandler } from "obsidian";
import { numericAttention } from "../../src/journal/attention";
import { checkAllResolutions } from "../../src/journal/resolver";
import { dayOf, localDay } from "../../src/journal/dates";
import { cdf } from "../../src/journal/numeric";
import { liveEdges, marketCdfAt, marketQuantile, readable } from "../../src/journal/numeric-markets";
import {
  NumericForecast, distOf, fmDays, fmKind, formatNumericPoint, isNumericFm, numericFromFrontmatter, parseNumericPoint, parseResultRange,
} from "../../src/journal/numeric-note";
import { createNumeric, mktPart, numericForFile, resolveNumeric, reviewLines, updateNumeric } from "../../src/journal/numeric-store";
import { cellX, fmtX, lastDeadline, marketCell, marketMedian, marketMedianText, marketX, rangeText, resultText } from "../../src/journal/scale";
import { fromFrontmatter } from "../../src/journal/schema";
import { scoreNumeric } from "../../src/journal/numeric-scoring";

afterEach(() => { Notice.log.length = 0; __setRequestHandler(null); mock.timers.reset(); });

const D = (iso: string) => dayOf(iso)!;
const DATE = { kind: "date" as const, unit: "", step: 1 };

const base = (fm: Record<string, unknown> = {}) => ({
  type: "forecast", kind: "date", question: "When will GPT-6 be released?",
  quantiles: ["2027-02-15", "2027-05-01", "2027-10-01"], created: "2026-12-07", status: "open",
  history: ["2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01"], ...fm,
});
const dt = (fm: Record<string, unknown> = {}, path = "F/gpt6.md"): NumericForecast => {
  const f = numericFromFrontmatter(path, "gpt6", base(fm));
  if (!f) throw new Error(`not a date forecast: ${JSON.stringify(fm)}`);
  return f;
};

// A market reading on 2026-12-07: 8% by Dec 31, 2026, 31% by Mar 31, 2027, 55% by Jun 30, 2027.
const MKT = { edges: [D("2026-12-31") + 0.5, D("2027-03-31") + 0.5, D("2027-06-30") + 0.5], cum: [0.08, 0.31, 0.55] };
const MKT_LINE = "mkt 2026-12-31:8% 2027-03-31:31% 2027-06-30:55%";

describe("date notes: reading", () => {
  it("reads a date note as kind date, day numbers and a step of a day", () => {
    const f = dt({ market: "polymarket:gpt-6-released-by", quantiles_initial: ["2027-03-01", "2027-06-01", "2027-12-01"], resolves: "2027-12-31", value_unit: "cars", value_step: 5, value_min: 3 });
    assert.equal(f.kind, "date");
    assert.deepEqual(f.qs, [D("2027-02-15"), D("2027-05-01"), D("2027-10-01")]);
    assert.deepEqual(f.qsInitial, [D("2027-03-01"), D("2027-06-01"), D("2027-12-01")]);
    assert.equal(f.step, 1);
    assert.equal(f.unit, ""); // value_… fields don't apply to dates
    assert.equal(f.min, undefined);
    assert.deepEqual(f.market, { provider: "polymarket", id: "gpt-6-released-by" });
    assert.equal(f.resolves, "2027-12-31");
    assert.equal(f.history.length, 1);
  });

  it("accepts Date objects (unquoted YAML dates) and five points", () => {
    const f = dt({ quantiles: [new Date("2027-02-15"), "2027-03-15", new Date("2027-05-01"), "2027-07-01", "2027-10-01"], history: [] });
    assert.deepEqual(f.qs, ["2027-02-15", "2027-03-15", "2027-05-01", "2027-07-01", "2027-10-01"].map(D));
    assert.equal(f.levels.length, 5);
    assert.equal(f.history.length, 1); // synthesized from the points
  });

  it("reads a comma-separated string of dates", () => {
    assert.deepEqual(dt({ quantiles: "2027-02-15, 2027-05-01, 2027-10-01" }).qs, [D("2027-02-15"), D("2027-05-01"), D("2027-10-01")]);
  });

  it("allows equal dates (a step of a day)", () => {
    assert.deepEqual(dt({ quantiles: ["2027-05-01", "2027-05-01", "2027-05-02"], history: [] }).qs, [D("2027-05-01"), D("2027-05-01"), D("2027-05-02")]);
  });

  it("refuses notes whose points aren't dates, aren't in order, or are the wrong count", () => {
    for (const quantiles of [[3.4, 3.7, 4.1], ["2027-05-01", "2027-02-15", "2027-10-01"], ["2027-02-15", "2027-05-01"], ["2027-02-15", "2027-02-30", "2027-10-01"], "2027-02-15", undefined]) {
      assert.equal(numericFromFrontmatter("F/x.md", "x", base({ quantiles })), null, JSON.stringify(quantiles));
    }
  });

  it("drops bad initial points but keeps the note", () => {
    assert.equal(dt({ quantiles_initial: [1, 2, 3] }).qsInitial, undefined);
    assert.equal(dt({ quantiles_initial: ["2027-01-01", "2027-02-01"] }).qsInitial, undefined);
  });

  it("reads result_date and result_range as dates", () => {
    const f = dt({ status: "resolved", result_date: "2027-04-12" });
    assert.equal(f.status, "resolved");
    assert.deepEqual(f.result, { value: D("2027-04-12") });
    assert.deepEqual(dt({ status: "resolved", result_date: new Date("2027-04-12") }).result, { value: D("2027-04-12") });
    assert.deepEqual(dt({ status: "resolved", result_range: ["2027-04-01", "2027-04-30"] }).result, { lo: D("2027-04-01"), hi: D("2027-04-30") });
    assert.deepEqual(dt({ status: "resolved", result_range: ["2028-01-01", null] }).result, { lo: D("2028-01-01") });
    assert.deepEqual(dt({ status: "resolved", result_range: ["", "2027-06-30"] }).result, { hi: D("2027-06-30") });
    // A number result on a date note isn't an answer: it stays open.
    assert.equal(dt({ status: "resolved", result_value: 20939 }).status, "open");
    assert.equal(dt({ status: "resolved", result_range: [1, 2] }).status, "open");
    assert.equal(dt({ status: "resolved", result_range: ["2027-05-01", "2027-04-01"] }).status, "open");
  });

  it("needs type: forecast", () => {
    assert.equal(numericFromFrontmatter("F/x.md", "x", undefined), null);
    assert.equal(numericFromFrontmatter("F/x.md", "x", { ...base(), type: undefined }), null);
    assert.equal(numericFromFrontmatter("F/x.md", "x", { ...base(), type: "note" }), null);
  });

  it("is a number-or-date note to isNumericFm, by kind", () => {
    assert.equal(fmKind({ kind: " Date " }), "date");
    assert.equal(fmKind({ kind: "number" }), "number");
    assert.equal(fmKind({ kind: "binary" }), undefined);
    assert.equal(fmKind({ kind: 3 }), undefined);
    assert.equal(fmKind(undefined), undefined);
    assert.equal(isNumericFm({ kind: "date" }), true);
    assert.equal(isNumericFm({ kind: "dates" }), false);
  });

  it("is invisible to the yes/no and multiple-choice parser (and so to 0.6.0 and older)", () => {
    assert.equal(fromFrontmatter("F/x.md", "x", base()), null);
    // Even with fields an older version would read as a yes/no forecast.
    assert.equal(fromFrontmatter("F/x.md", "x", base({ forecast: 0.4 })), null);
    // 0.6.0 skipped kind: number only, and a date note has no `forecast` or `options`: nothing it reads.
    const fm = base() as Record<string, unknown>;
    assert.equal(fm.forecast, undefined);
    assert.equal(fm.options, undefined);
  });

  it("fmDays reads lists of dates and refuses anything else", () => {
    assert.deepEqual(fmDays(["2027-01-01", new Date("2027-01-02")]), [D("2027-01-01"), D("2027-01-02")]);
    assert.equal(fmDays(["2027-01-01", 5]), undefined);
    assert.equal(fmDays("2027-01-01"), undefined);
    assert.equal(fmDays(7), undefined);
  });

  it("parseResultRange reads dates only when asked", () => {
    assert.deepEqual(parseResultRange(["2027-01-01", "2027-01-31"], true), { lo: D("2027-01-01"), hi: D("2027-01-31") });
    assert.equal(parseResultRange(["2027-01-01", "2027-01-31"]), undefined);
    assert.equal(parseResultRange([1, 2], true), undefined);
  });
});

describe("date history lines", () => {
  it("writes dates and deadlines, and reads them back", () => {
    const t = at("2026-12-07 10:00");
    const line = formatNumericPoint({ t, qs: [D("2027-02-15"), D("2027-05-01"), D("2027-10-01")], mkt: MKT }, true);
    assert.equal(line, `2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · ${MKT_LINE}`);
    const back = parseNumericPoint(line, true)!;
    assert.equal(back.t, t);
    assert.deepEqual(back.qs, [D("2027-02-15"), D("2027-05-01"), D("2027-10-01")]);
    assert.deepEqual(back.mkt!.edges, MKT.edges);
    assert.deepEqual(back.mkt!.cum, MKT.cum);
    // The lower end is the day of the reading; the top is open.
    assert.equal(back.mkt!.lo, D("2026-12-07") - 0.5);
    assert.equal(back.mkt!.openTop, true);
  });

  it("keeps the lower end below a deadline that is the day of the reading", () => {
    const back = parseNumericPoint("2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · mkt 2026-12-07:3% 2027-01-31:20%", true)!;
    assert.equal(back.mkt!.edges[0], D("2026-12-07") + 0.5);
    assert.equal(back.mkt!.lo, D("2026-12-07") - 0.5);
    const earlier = parseNumericPoint("2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · mkt 2026-12-06:3%", true)!;
    assert.equal(earlier.mkt!.lo, D("2026-12-06") + 0.5 - 1);
  });

  it("refuses numbers in a date line and dates in a number line", () => {
    assert.equal(parseNumericPoint("2026-12-07 10:00 · q 3.4 / 3.7 / 4.1", true), undefined);
    assert.equal(parseNumericPoint("2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01"), undefined);
    assert.equal(parseNumericPoint("2026-12-07 10:00 · q 2027-02-15 / 2027-02-30 / 2027-10-01", true), undefined);
    // A market part of numbers on a date line is dropped, not the point.
    const p = parseNumericPoint("2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · mkt 3.5:20%", true)!;
    assert.equal(p.mkt, undefined);
    const q = parseNumericPoint("2026-12-07 10:00 · q 3.4 / 3.7 / 4.1 · mkt 2027-01-01:20%")!;
    assert.equal(q.mkt, undefined);
  });

  it("drops a market part with deadlines out of order", () => {
    const p = parseNumericPoint("2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · mkt 2027-03-31:31% 2026-12-31:8%", true)!;
    assert.equal(p.mkt, undefined);
  });

  it("is read as the note's history (time-weighting survives)", () => {
    const f = dt({ history: ["2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01", `2027-01-07 10:00 · q 2027-03-01 / 2027-05-15 / 2027-09-01 · ${MKT_LINE}`], quantiles: ["2027-03-01", "2027-05-15", "2027-09-01"] });
    assert.equal(f.history.length, 2);
    assert.ok(f.history[1].mkt?.openTop);
  });
});

describe("distOf for dates", () => {
  it("starts the distribution on the day of the points", () => {
    const f = dt();
    const d = distOf(f);
    assert.equal(d.floor, D("2026-12-07") - 0.5);
    assert.equal(cdf(d, D("2026-12-06")), 0);
    assert.ok(cdf(d, D("2027-01-15")) > 0);
    // An earlier point's own day.
    const t = at("2026-11-01 09:00");
    assert.equal(distOf(f, f.qs, t).floor, localDay(t) - 0.5);
  });

  it("has no floor for number notes or undated points", () => {
    const f = dt({ history: [] });
    assert.equal(f.history[0].t > 0, true); // synthesized from `created`
    const undated = { ...f, history: [{ t: 0, qs: f.qs }] };
    assert.equal(distOf(undated).floor, undefined);
  });
});

describe("date text", () => {
  it("formats points, answers and the market's median as dates", () => {
    assert.equal(fmtX(DATE, D("2027-05-01")), "May 1, 2027");
    assert.equal(rangeText([D("2027-02-15"), D("2027-05-01"), D("2027-10-01")], DATE), "Feb 15 – Oct 1, 2027 (median May 1, 2027)");
    assert.equal(rangeText([D("2026-12-20"), D("2027-01-05"), D("2027-03-01")], DATE), "Dec 20, 2026 – Mar 1, 2027 (median Jan 5, 2027)");
    assert.equal(rangeText([D("2027-05-01"), D("2027-05-01"), D("2027-05-01")], DATE), "May 1, 2027");
    assert.equal(rangeText(["2027-02-15", "2027-03-15", "2027-05-01", "2027-07-01", "2027-10-01"].map(D), DATE), "Feb 15, 2027 / Mar 15, 2027 / May 1, 2027 / Jul 1, 2027 / Oct 1, 2027");
    assert.equal(resultText({ value: D("2027-04-12") }, DATE), "Apr 12, 2027");
    assert.equal(resultText({ lo: D("2027-04-01"), hi: D("2027-04-30") }, DATE), "Apr 1 – Apr 30, 2027");
    assert.equal(resultText({ hi: D("2027-06-30") }, DATE), "by Jun 30, 2027");
    assert.equal(resultText({ lo: D("2028-01-01") }, DATE), "after Dec 31, 2027");
    assert.equal(resultText({}, DATE), "unknown");
  });

  it("says 'after the last deadline' where a date market can't say", () => {
    const c = { ...MKT, lo: D("2026-12-07") - 0.5, openTop: true };
    assert.equal(lastDeadline(c), D("2027-06-30"));
    assert.ok(Number.isFinite(marketMedian(c)!)); // 55% by Jun 30: the median is before it
    assert.equal(marketX(DATE, Infinity, c), "after Jun 30, 2027");
  });

  it("gives the market's median inside the deadlines when it's there, else 'after …'", () => {
    const inside = { ...MKT, lo: D("2026-12-07") - 0.5, openTop: true };
    const m = marketMedian(inside)!;
    assert.ok(m > D("2027-03-31") && m < D("2027-06-30") + 1, String(m));
    assert.match(marketMedianText(DATE, inside)!, /^(Apr|May|Jun) \d+, 2027$/);
    const late = { edges: MKT.edges, cum: [0.08, 0.2, 0.4], lo: D("2026-12-07") - 0.5, openTop: true };
    assert.equal(marketMedian(late), Infinity);
    assert.equal(marketMedianText(DATE, late), "after Jun 30, 2027");
    assert.equal(marketX(DATE, Infinity, late), "after Jun 30, 2027");
    assert.equal(marketMedianText(DATE, undefined), undefined);
  });

  it("writes CSV cells as ISO dates", () => {
    const late = { edges: MKT.edges, cum: [0.08, 0.2, 0.4], openTop: true };
    assert.equal(cellX(DATE, D("2027-05-01")), "2027-05-01");
    assert.equal(cellX(DATE, Infinity, late), "after 2027-06-30");
    assert.equal(cellX(DATE, Infinity), "");
    assert.equal(cellX(DATE, undefined), "");
    assert.equal(cellX({ unit: "%", step: 0.1 }, 0.1 + 0.2), 0.3);
  });

  it("rounds a value read off the market to a tenth of the step, as the dashboard shows it", () => {
    assert.equal(marketCell({ unit: "%", step: 0.1 }, 2.71666666667), 2.72);
    assert.equal(marketCell({ unit: "$", step: 0.01 }, 3.02857142857), 3.029);
    assert.equal(marketCell({ unit: "k", step: 1 }, 149.5666), 149.6);
    assert.equal(marketCell({ unit: "", step: 25 }, 1012.4), 1012.5);
    assert.equal(marketCell({ unit: "%", step: 0.1 }, -0.04999), -0.05);
    assert.equal(marketCell({ unit: "%", step: 0.1 }, 3), 3);
  });

  it("leaves a market value as it is without a step, and dates, gaps and the open top as cellX writes them", () => {
    const late = { edges: MKT.edges, cum: [0.08, 0.2, 0.4], openTop: true };
    assert.equal(marketCell({ unit: "", step: 0 }, 2.71666666667), 2.71666666667);
    assert.equal(marketCell({ unit: "", step: NaN }, 2.5), 2.5);
    assert.equal(marketCell({ unit: "", step: -1 }, 2.55), 2.55);
    assert.equal(marketCell(DATE, D("2027-05-01")), "2027-05-01");
    assert.equal(marketCell(DATE, Infinity, late), "after 2027-06-30");
    assert.equal(marketCell(DATE, undefined), "");
    assert.equal(marketCell({ unit: "%", step: 0.1 }, undefined), "");
  });

  it("never shows a bare day number anywhere a date note's values are written", () => {
    const f = dt({ status: "resolved", result_date: "2027-04-12", market: "polymarket:x",
      history: [`2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · ${MKT_LINE}`] });
    const texts = [
      rangeText(f.qs, f), resultText(f.result!, f), marketMedianText(f, f.history[0].mkt)!, ...reviewLines(f),
      resultText({ lo: D("2027-04-01"), hi: D("2027-04-30") }, f), resultText({ hi: D("2027-04-01") }, f), resultText({ lo: D("2027-04-01") }, f),
    ];
    for (const s of texts) assert.doesNotMatch(s, /\b2\d,?\d{3}(?:\.\d+)?\b(?!-)/, s);
  });
});

describe("date market CDF", () => {
  const c = { ...MKT, lo: D("2026-12-07") - 0.5, openTop: true };

  it("starts at the day of the reading and stops at the last deadline", () => {
    assert.equal(marketCdfAt(c, D("2026-12-06")), 0);
    assert.equal(marketCdfAt(c, c.edges[0]), 0.08);
    // Past the last deadline it stays at the last deadline's chance (a lower bound).
    assert.equal(marketCdfAt(c, D("2030-01-01")), 0.55);
    assert.equal(marketQuantile(c, 0.9), Infinity);
    assert.equal(marketQuantile(c, 0.55), c.edges[2]);
    assert.ok(marketQuantile(c, 0.04) > c.lo && marketQuantile(c, 0.04) < c.edges[0]);
  });

  it("is readable with one deadline", () => {
    const one = { edges: [D("2027-06-30") + 0.5], cum: [0.4], lo: D("2026-12-07") - 0.5, openTop: true };
    assert.equal(readable(one), true);
    assert.equal(readable({ edges: [5], cum: [0.4] }), false);
    assert.equal(readable({ edges: [5], cum: [0.4], openTop: true }), false); // no lower end
    assert.ok(Number.isFinite(marketQuantile(one, 0.2)));
    assert.equal(marketQuantile(one, 0.5), Infinity);
  });

  it("keeps its lower end and open top through liveEdges and mktPart", () => {
    const sure = { edges: [D("2026-12-10") + 0.5, ...MKT.edges], cum: [0.005, ...MKT.cum], lo: D("2026-12-07") - 0.5, openTop: true };
    const live = liveEdges(sure);
    assert.deepEqual(live.edges, MKT.edges);
    assert.equal(live.openTop, true);
    assert.equal(live.lo, D("2026-12-07") - 0.5);
    const part = mktPart(sure)!;
    assert.equal(part.openTop, true);
    assert.equal(part.lo, D("2026-12-07") - 0.5);
    // A number market keeps neither.
    const n = liveEdges({ edges: [1, 2, 3], cum: [0.2, 0.5, 0.8], lo: 0 });
    assert.equal(n.lo, undefined);
    assert.equal(n.openTop, undefined);
    assert.equal(mktPart({ edges: [1], cum: [0.999], openTop: true }), undefined);
  });
});

describe("date notes: writing", () => {
  it("creates a date note with dates, no value fields, and a dated history", async () => {
    const app = new FakeApp();
    const t = at("2026-12-07 10:00");
    const file = await createNumeric(app as never, "F", {
      kind: "date", question: "When will GPT-6 be released?", qs: [D("2027-02-15"), D("2027-05-01"), D("2027-10-01")], unit: "ignored", step: 7, min: 1,
      market: { provider: "polymarket", id: "gpt-6-released-by" }, mkt: { ...MKT, lo: D("2026-12-07") - 0.5, openTop: true },
    }, t);
    const fm = app.fm(file.path);
    assert.equal(fm.kind, "date");
    assert.deepEqual(fm.quantiles, ["2027-02-15", "2027-05-01", "2027-10-01"]);
    assert.deepEqual(fm.quantiles_initial, ["2027-02-15", "2027-05-01", "2027-10-01"]);
    for (const k of ["value_unit", "value_step", "value_min", "value_max"]) assert.equal(fm[k], undefined, k);
    assert.deepEqual(fm.history, [`2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · ${MKT_LINE}`]);
    assert.match(app.body(file.path), /created · me Feb 15 – Oct 1, 2027 \(median May 1, 2027\) · market median (Apr|May|Jun) \d+, 2027\n/);
    const f = numericForFile(app as never, file)!;
    assert.equal(f.kind, "date");
    assert.deepEqual(f.qs, [D("2027-02-15"), D("2027-05-01"), D("2027-10-01")]);
  });

  it("refuses fractional days and Manifold", async () => {
    const app = new FakeApp();
    await assert.rejects(createNumeric(app as never, "F", { kind: "date", question: "Q", qs: [D("2027-01-01") + 0.5, D("2027-02-01"), D("2027-03-01")], unit: "", step: 1 }), /has to be a date/);
    await assert.rejects(createNumeric(app as never, "F", { kind: "date", question: "Q", qs: [D("2027-01-01"), D("2027-02-01"), D("2027-03-01")], unit: "", step: 1, market: { provider: "manifold", id: "m" } }), /back a date forecast/);
    await assert.rejects(createNumeric(app as never, "F", { kind: "date", question: "Q", qs: [D("2027-03-01"), D("2027-02-01"), D("2027-01-01")], unit: "", step: 1 }), /at least the one before/);
  });

  it("updates with dates and keeps the history in dates", async () => {
    const app = new FakeApp();
    const file = app.add("F/gpt6.md", base({ market: "polymarket:x" }), "## Log\n");
    await updateNumeric(app as never, file, [D("2027-03-01"), D("2027-05-15"), D("2027-09-01")], { ...MKT, lo: D("2027-01-07") - 0.5, openTop: true }, "news", at("2027-01-07 10:00"));
    const fm = app.fm("F/gpt6.md");
    assert.deepEqual(fm.quantiles, ["2027-03-01", "2027-05-15", "2027-09-01"]);
    assert.deepEqual(fm.history, ["2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01", `2027-01-07 10:00 · q 2027-03-01 / 2027-05-15 / 2027-09-01 · ${MKT_LINE}`]);
    assert.match(app.body("F/gpt6.md"), /updated · me Mar 1 – Sep 1, 2027 \(median May 15, 2027\) · market median .* — news/);
    await assert.rejects(updateNumeric(app as never, file, [D("2027-03-01") + 0.25, D("2027-05-15"), D("2027-09-01")]), /has to be a date/);
  });

  it("resolves to a date, a window or 'not by', replacing an earlier answer", async () => {
    const app = new FakeApp();
    const file = app.add("F/gpt6.md", base({ market: "polymarket:x", history: [`2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · ${MKT_LINE}`] }), "## Log\n");
    await resolveNumeric(app as never, file, { value: D("2027-04-12") }, "polymarket", at("2027-04-13 09:00"));
    let fm = app.fm("F/gpt6.md");
    assert.equal(fm.result_date, "2027-04-12");
    assert.equal(fm.result_value, undefined);
    const body = app.body("F/gpt6.md");
    assert.match(body, /· resolved Apr 12, 2027 \(polymarket\)/);
    assert.match(body, /## Review\n- Resolved \*\*Apr 12, 2027\*\*.*Your last forecast: Feb 15 – Oct 1, 2027 \(median May 1, 2027\); the market's median then .*2027\./);
    assert.match(body, /- The answer was inside your 80% range/);
    assert.match(body, /- Against the market, last forecast/);
    assert.deepEqual(numericForFile(app as never, file)!.result, { value: D("2027-04-12") });

    await resolveNumeric(app as never, file, { lo: D("2028-01-01") }, "manual", at("2028-01-02 09:00"));
    fm = app.fm("F/gpt6.md");
    assert.equal(fm.result_date, undefined);
    assert.deepEqual(fm.result_range, ["2028-01-01", null]);
    assert.match(app.body("F/gpt6.md"), /resolved after Dec 31, 2027 \(manual\)/);
    assert.deepEqual(numericForFile(app as never, file)!.result, { lo: D("2028-01-01") });

    await resolveNumeric(app as never, file, { lo: D("2027-04-01"), hi: D("2027-04-30") }, "manual");
    assert.deepEqual(app.fm("F/gpt6.md").result_range, ["2027-04-01", "2027-04-30"]);
  });

  it("refuses an answer that isn't a whole date", async () => {
    const app = new FakeApp();
    const file = app.add("F/gpt6.md", base(), "## Log\n");
    await assert.rejects(resolveNumeric(app as never, file, { value: D("2027-04-12") + 0.5 }, "manual"), /as a date/);
    await assert.rejects(resolveNumeric(app as never, file, { value: NaN }, "manual"), /as a date/);
  });
});

describe("scoring a date forecast", () => {
  it("scores against the market at its deadlines, with coverage and PIT", () => {
    const f = dt({ status: "resolved", result_date: "2027-04-12", resolved_at: "2027-04-13 09:00", market: "polymarket:x",
      history: [`2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · ${MKT_LINE}`] });
    const s = scoreNumeric(f, "latest")!;
    // Happened Apr 12: not by Dec 31 or Mar 31, by Jun 30. Your 90% date (Oct 1) is past the last deadline,
    // so two more cut-offs at the market's usual spacing (90 days): Sep 28 and Dec 27, both after Apr 12.
    // Past its last deadline the market stays at 55%.
    const d = distOf(f);
    const extra = [MKT.edges[2] + 90, MKT.edges[2] + 180];
    const you = (cdf(d, MKT.edges[0]) ** 2 + cdf(d, MKT.edges[1]) ** 2 + [MKT.edges[2], ...extra].reduce((a, e) => a + (cdf(d, e) - 1) ** 2, 0)) / 5;
    const market = (0.08 ** 2 + 0.31 ** 2 + 3 * 0.45 ** 2) / 5;
    assert.ok(Math.abs(s.you! - you) < 1e-12);
    assert.ok(Math.abs(s.market! - market) < 1e-12);
    assert.equal(s.in80, 1);
    assert.ok(s.pit! > 0.1 && s.pit! < 0.5);
  });

  it("'not by the last deadline' scores the deadlines but leaves PIT out", () => {
    const f = dt({ status: "resolved", result_range: ["2027-07-01", null], resolved_at: "2027-07-02 09:00", market: "polymarket:x",
      history: [`2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · ${MKT_LINE}`] });
    const s = scoreNumeric(f, "latest")!;
    assert.ok(s.you !== undefined && s.market !== undefined);
    assert.equal(s.pit, undefined);
    assert.equal(s.in80, undefined); // straddles your 90% date
  });
});

describe("date reminders", () => {
  const S = { dueSoonDays: 7, staleDays: 30, driftPoints: 10 };
  const now = new Date(at("2027-01-10 12:00"));

  it("says when the market ended without it happening, even when snoozed", () => {
    const f = dt({ market: "polymarket:x", history: ["2027-01-05 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01"] });
    const items = numericAttention([f], { "F/gpt6.md": { p: 0.2, at: 0, ended: "2026-12-31" } }, { "F/gpt6.md": "2027-02-01" }, S, now);
    assert.equal(items.length, 1);
    assert.equal(items[0].reasons[0].kind, "overdue");
    assert.match(items[0].reasons[0].text, /Market ended: not by Dec 31, 2026\. Resolve it \("not by"\), or keep it open/);
    // Not for number notes, nor without `ended`.
    assert.equal(numericAttention([f], { "F/gpt6.md": { p: 0.2, at: 0 } }, {}, S, now).length, 0);
  });

  it("words a market move for dates", () => {
    const f = dt({ market: "polymarket:x", history: [`2027-01-05 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · ${MKT_LINE}`] });
    const moved = numericAttention([f], { "F/gpt6.md": { p: 0.9, at: at("2027-01-09 09:00") } }, {}, S, now);
    assert.equal(moved[0].reasons[0].kind, "drift");
    assert.match(moved[0].reasons[0].text, /its chance it happens within your 80% range \(as far as its deadlines go\) went up \d+ pts/);
  });
});

describe("checkAllResolutions with date forecasts", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  const runWithTimers = async <T>(p: Promise<T>) => {
    for (let i = 0; i < 60; i++) { await new Promise((r) => setImmediate(r)); mock.timers.tick(250); }
    return p;
  };
  const gm = (g: string, m: Record<string, unknown>) => ({ slug: g.replace(/\W+/g, "-"), groupItemTitle: g, question: `X by ${g}?`, active: true, ...m });
  const pmNo = (g: string, closedTime: string) => gm(g, { closed: true, closedTime, outcomePrices: '["0", "1"]' });
  const pmYes = (g: string, closedTime: string) => gm(g, { closed: true, closedTime, outcomePrices: '["1", "0"]' });

  it("resolves a happened ladder, records the market for an open one, and flags one that ended", async () => {
    const app = new FakeApp();
    app.add("F/done.md", base({ market: "polymarket:done" }), "## Log\n");
    app.add("F/open.md", base({ market: "polymarket:open", quantiles: ["2031-02-15", "2031-05-01", "2031-10-01"], history: ["2026-12-07 10:00 · q 2031-02-15 / 2031-05-01 / 2031-10-01"] }));
    app.add("F/ended.md", base({ market: "kalshi:KXEND" }), "## Log\n");
    routes({
      "/events/slug/done": ok({ slug: "done", title: "GPT-6 released by...?", negRisk: false, markets: [
        pmNo("December 31, 2026", "2027-01-01 06:00:00+00"), pmYes("March 31, 2027", "2027-02-12 03:00:00.123456+00"), pmYes("June 30, 2027", "2027-02-12 03:01:00+00"),
      ] }),
      "/events/slug/open": ok({ slug: "open", title: "X by...?", negRisk: false, markets: [
        gm("December 31, 2030", { bestBid: "0.20", bestAsk: "0.22" }), gm("June 30, 2031", { bestBid: "0.50", bestAsk: "0.52" }), gm("December 31, 2031", { bestBid: "0.70", bestAsk: "0.72" }),
      ] }),
      "/events/KXEND": ok({ event: { event_ticker: "KXEND", title: "When?", mutually_exclusive: false }, markets: [
        { ticker: "A", yes_sub_title: "Before Jan 1, 2026", result: "no" }, { ticker: "B", yes_sub_title: "Before Jul 1, 2026", result: "no" },
      ] }),
    });
    const observed: Record<string, unknown> = {};
    const h = { ...host(app), recordObserved: (p: string, v: unknown) => { observed[p] = v; }, saveState: async () => {}, notifyChanged: () => {} } as never;
    const r = await runWithTimers(checkAllResolutions(h));
    assert.equal(r.checked, 3);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.resolved, [{ question: "When will GPT-6 be released?", result: "Jan 1 – Mar 31, 2027", path: "F/done.md" }]);
    assert.deepEqual(app.fm("F/done.md").result_range, ["2027-01-01", "2027-03-31"]);
    assert.equal(app.fm("F/done.md").resolution_source, "polymarket");
    assert.ok(typeof observed["F/open.md"] === "number" && (observed["F/open.md"] as number) > 0);
    assert.deepEqual(observed["F/ended.md"], { ended: "2026-06-30" });
    assert.equal(app.fm("F/ended.md").status, "open");
  });

  it("reports a market that isn't a date ladder as an error", async () => {
    const app = new FakeApp();
    app.add("F/bad.md", base({ market: "polymarket:bad" }));
    routes({ "/events/slug/bad": ok({ slug: "bad", title: "Who wins?", negRisk: true, markets: [] }) });
    const h = { ...host(app), recordObserved: () => {}, saveState: async () => {}, notifyChanged: () => {} } as never;
    const r = await runWithTimers(checkAllResolutions(h));
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0].error, /Only one market/);
  });
});

import { numericHistoryTable, numericTable, NUMERIC_COLUMNS } from "../../src/journal/export";

describe("date CSV", () => {
  it("writes dates as YYYY-MM-DD, with kind and no step", () => {
    const f = dt({ status: "resolved", result_range: ["2028-01-01", null], resolved_at: "2028-01-02 09:00", market: "polymarket:x",
      quantiles_initial: ["2027-03-01", "2027-06-01", "2027-12-01"], history: [`2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · ${MKT_LINE}`] });
    const t = numericTable([f, dt({ status: "resolved", result_date: "2027-04-12" }, "F/b.md")], "latest");
    const row = (i: number) => Object.fromEntries(NUMERIC_COLUMNS.map((c, k) => [c, t[i][k]]));
    const a = row(1).file === "F/gpt6.md" ? row(1) : row(2), b = row(1).file === "F/b.md" ? row(1) : row(2);
    assert.equal(a.kind, "date");
    assert.equal(a.step, undefined);
    assert.equal(a.unit, undefined);
    assert.equal(a.quantiles, "2027-02-15; 2027-05-01; 2027-10-01");
    assert.equal(a.quantiles_initial, "2027-03-01; 2027-06-01; 2027-12-01");
    assert.equal(a.result_low, "2028-01-01");
    assert.equal(a.result_high, undefined);
    assert.equal(b.result_value, "2027-04-12");
    for (const r of t.slice(1)) for (const cell of r) assert.ok(typeof cell !== "number" || cell < 10_000, `bare day number in ${r}`);
  });

  it("gives the market's median as a date, or 'after' its last deadline", () => {
    const f = dt({ market: "polymarket:x", history: [
      `2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · ${MKT_LINE}`,
      "2026-12-08 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · mkt 2026-12-31:8% 2027-06-30:40%",
      "2026-12-09 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01",
    ] });
    const t = numericHistoryTable([f]);
    assert.equal(t[1][3], "2027-02-15; 2027-05-01; 2027-10-01");
    assert.match(String(t[1][4]), /^2027-0[4-6]-\d\d$/);
    assert.equal(t[2][4], "after 2027-06-30");
    assert.equal(t[3][4], undefined);
  });
});

import { bucketRows, marketPoints, parseDatePoints } from "../../src/journal/numeric-form";
import { summarizeNumeric } from "../../src/journal/numeric-scoring";

describe("parseDatePoints", () => {
  it("reads three or five picked dates", () => {
    assert.deepEqual(parseDatePoints(["2027-02-15", "2027-05-01", "2027-10-01"]), [D("2027-02-15"), D("2027-05-01"), D("2027-10-01")]);
    assert.equal((parseDatePoints(["2027-02-15", "2027-03-15", "2027-05-01", "2027-07-01", "2027-10-01"]) as number[]).length, 5);
    // Equal dates are fine (a day is the step).
    assert.deepEqual(parseDatePoints(["2027-05-01", "2027-05-01", "2027-05-01"]), [D("2027-05-01"), D("2027-05-01"), D("2027-05-01")]);
  });

  it("explains what's wrong", () => {
    assert.match(parseDatePoints(["2027-02-15", "2027-05-01"]) as string, /10%, 50% and 90% dates/);
    assert.equal(parseDatePoints(["2027-02-15", "", "2027-10-01"]), "Pick your 50% (median) date.");
    assert.equal(parseDatePoints(["2027-02-30", "2027-05-01", "2027-10-01"]), "Your 10% date isn't a date.");
    assert.match(parseDatePoints(["2027-05-01", "2027-02-15", "2027-10-01"]) as string, /on or after the one before/);
    assert.match(parseDatePoints(["2026-12-06", "2027-05-01", "2027-10-01"], D("2026-12-07")) as string, /in the past/);
    // Today itself is allowed.
    assert.ok(Array.isArray(parseDatePoints(["2026-12-07", "2027-05-01", "2027-10-01"], D("2026-12-07"))));
  });
});

describe("date buckets", () => {
  const d = { qs: [D("2027-02-15"), D("2027-05-01"), D("2027-10-01")], levels: [0.1, 0.5, 0.9], step: 1, floor: D("2026-12-07") - 0.5 };
  const c = { ...MKT, lo: D("2026-12-07") - 0.5, openTop: true };

  it("labels stretches with dates", () => {
    const rows = bucketRows(d, DATE);
    assert.deepEqual(rows.map((r) => r.label), ["before Feb 15, 2027", "Feb 15 – May 1, 2027", "May 1 – Oct 1, 2027", "after Oct 1, 2027"]);
    assert.deepEqual(rows.map((r) => Math.round(r.you * 100)), [10, 40, 40, 10]);
  });

  it("gives no market chance for stretches past the market's last deadline", () => {
    const rows = bucketRows(d, DATE, c);
    // Deadlines run to Jun 30, 2027: the first two stretches are inside, the last two run past it.
    assert.ok(rows[0].market !== undefined && rows[1].market !== undefined);
    assert.equal(rows[2].market, undefined);
    assert.equal(rows[3].market, undefined);
    // Everything inside the deadlines: every stretch has one, and "after" is exactly what's left.
    const early = { ...d, qs: [D("2026-12-20"), D("2027-02-01"), D("2027-05-01")] };
    const all = bucketRows(early, DATE, c);
    assert.ok(all.every((r) => r.market !== undefined));
    assert.ok(Math.abs(all.reduce((a, r) => a + r.market!, 0) - 1) < 1e-9);
  });

  it("never starts you from the market's dates", () => {
    assert.equal(marketPoints(c, [0.1, 0.5, 0.9], { unit: "", step: 1 }), undefined);
  });
});

describe("coverage with 'not by' answers", () => {
  it("counts resolved forecasts it can't judge", () => {
    const notBy = dt({ status: "resolved", result_range: ["2027-07-01", null], resolved_at: "2027-07-02 09:00" }, "F/a.md");
    const known = dt({ status: "resolved", result_date: "2027-04-12", resolved_at: "2027-04-13 09:00" }, "F/b.md");
    const s = summarizeNumeric([notBy, known], "latest");
    assert.equal(s.undetermined, 1);
    assert.equal(s.cover80.n, 1);
    assert.equal(summarizeNumeric([known], "latest").undetermined, 0);
  });
});

import { buildNumericChartModel } from "../../src/journal/chart-model";

describe("date chart model", () => {
  it("puts dates on the value axis with date ticks and today's line", () => {
    const f = dt({ market: "polymarket:x", history: [`2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · ${MKT_LINE}`] });
    const m = buildNumericChartModel(f, at("2027-01-07 10:00"))!;
    assert.equal(m.today, true);
    assert.ok(m.yLabels && m.yLabels.length === m.yTicks.length);
    for (const l of m.yLabels!) assert.match(l, /^([A-Z][a-z]{2} )?\d{4}$|^[A-Z][a-z]{2} \d{1,2}$/, l);
    // Today (Dec 7) is on the chart, and so is the market's last deadline.
    assert.ok(m.y0 <= D("2026-12-07") && m.y1 >= D("2027-10-01"));
    // Your band starts at today: nothing below the floor.
    assert.ok(m.you[0].lo80 >= D("2026-12-07") - 0.5);
  });

  it("keeps the market's band, marking the part past its last deadline", () => {
    const late = "mkt 2026-12-31:8% 2027-03-31:20% 2027-06-30:40%";
    const f = dt({ market: "polymarket:x", history: [`2026-12-07 10:00 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · ${late}`] });
    const m = buildNumericChartModel(f, at("2027-01-07 10:00"))!;
    assert.equal(m.market.length, 1);
    const s = m.market[0];
    assert.equal(s.mid, Infinity);
    assert.equal(s.hi80, Infinity);
    assert.ok(Number.isFinite(s.lo80));
    assert.equal(s.last, D("2027-06-30"));
    assert.ok(Number.isFinite(m.y0) && Number.isFinite(m.y1));
    assert.ok(m.y1 >= D("2027-06-30"));
  });

  it("covers a resolved date on the axis", () => {
    const f = dt({ status: "resolved", result_date: "2028-03-01", resolved_at: "2028-03-02 09:00" });
    const m = buildNumericChartModel(f, at("2028-03-05 10:00"))!;
    assert.deepEqual(m.result, { lo: D("2028-03-01"), hi: D("2028-03-01") });
    assert.ok(m.y1 >= D("2028-03-01"));
  });

  it("is unchanged for numbers (no date labels, no today line)", () => {
    const f = numericFromFrontmatter("F/n.md", "n", { type: "forecast", kind: "number", question: "Q", value_step: 0.1, quantiles: [3.4, 3.7, 4.1], history: ["2026-12-01 10:00 · q 3.4 / 3.7 / 4.1"] })!;
    const m = buildNumericChartModel(f, at("2026-12-07 10:00"))!;
    assert.equal(m.today, undefined);
    assert.equal(m.yLabels, undefined);
  });
});
