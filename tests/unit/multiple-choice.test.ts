import { FakeApp, at, forecast } from "../helpers";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TFile } from "obsidian";
import { formatPoint, parsePoint } from "../../src/journal/history";
import {
  MAX_OPTIONS, evenSplit, fromFrontmatter, leader, outcomeText, parseMultiInput, parseOptions, parseProbs, yourForecastText,
} from "../../src/journal/schema";
import { horizonParts, mcBrier, scoreOne, summarize, timeWeighted } from "../../src/journal/scoring";
import { createForecast, forecastForFile, resolveForecast, resolveMulti, roundProbs, updateForecast, updateMulti } from "../../src/journal/store";
import { FORECAST_COLUMNS, forecastTable, historyTable } from "../../src/journal/export";
import { buildChartModel } from "../../src/journal/chart-model";
import { shortName } from "../../src/journal/forecast-chart";

const close = (got: number | undefined, want: number, eps = 1e-9) =>
  assert.ok(got !== undefined && Math.abs(got - want) < eps, `got ${got}, want ${want}`);

const OPTS = ["Alice", "Bob", "Carol"];
const mc = (fm: Record<string, unknown> = {}, path?: string) => forecast({ question: "Who wins?", options: OPTS, forecast: [0.5, 0.3, 0.2], ...fm }, path);

describe("multiple-choice history entries", () => {
  it("round-trip one probability per option", () => {
    const pt = { t: at("2026-12-06 11:04"), p: 0.5, ps: [0.5, 0.3, 0.2] };
    assert.equal(formatPoint(pt), "2026-12-06 11:04 · me 50% / 30% / 20%");
    assert.deepEqual(parsePoint(formatPoint(pt)), pt);
  });
  it("take the largest as p, and accept loose spacing and decimals", () => {
    assert.deepEqual(parsePoint("2026-12-06 11:04 · me 12.5%/62.5% /25%"), { t: at("2026-12-06 11:04"), p: 0.625, ps: [0.125, 0.625, 0.25] });
  });
  it("never carry a market price", () => {
    const p = parsePoint("2026-12-06 11:04 · me 50% / 50% · mkt 40%")!;
    assert.ok(!("m" in p));
  });
  it("reject any value over 100%", () => assert.equal(parsePoint("2026-12-06 11:04 · me 50% / 150%"), undefined));
  it("leave yes/no entries as they were", () => assert.deepEqual(parsePoint("2026-12-06 11:04 · me 30% · mkt 40%"), { t: at("2026-12-06 11:04"), p: 0.3, m: 0.4 }));
});

describe("parseOptions", () => {
  it("takes 2 to MAX_OPTIONS distinct names, trimmed", () => {
    assert.deepEqual(parseOptions([" A ", "B"]), ["A", "B"]);
    assert.deepEqual(parseOptions([2026, 2027]), ["2026", "2027"]);
    assert.equal(parseOptions(Array.from({ length: MAX_OPTIONS }, (_, i) => `o${i}`))!.length, MAX_OPTIONS);
  });
  it("rejects too few, too many, blank, duplicate (any case) or non-text options", () => {
    for (const v of [undefined, "A, B", [], ["A"], Array.from({ length: MAX_OPTIONS + 1 }, (_, i) => `o${i}`), ["A", " "], ["A", "a"], ["A", null], ["A", { b: 1 }]]) {
      assert.equal(parseOptions(v), undefined, JSON.stringify(v));
    }
  });
});

describe("parseProbs", () => {
  it("reads fractions, percent strings and plain percentages", () => {
    assert.deepEqual(parseProbs([0.5, 0.3, 0.2], 3), [0.5, 0.3, 0.2]);
    assert.deepEqual(parseProbs(["50%", "30%", "20%"], 3), [0.5, 0.3, 0.2]);
    assert.deepEqual(parseProbs([50, 30, 20], 3), [0.5, 0.3, 0.2]);
    assert.deepEqual(parseProbs([1, 0], 2), [1, 0]);
  });
  it("rescales small rounding errors to sum to exactly 1", () => {
    const ps = parseProbs([0.33, 0.33, 0.33], 3)!;
    close(ps.reduce((a, b) => a + b, 0), 1, 1e-9);
    close(ps[0], 1 / 3, 1e-9);
  });
  it("rejects the wrong count, unreadable values, and sums off by more than 2 points", () => {
    for (const [v, n] of [[[0.5, 0.5], 3], ["0.5, 0.5", 2], [[0.5, "lots"], 2], [[0.5, 0.3, 0.1], 3], [[0.6, 0.6], 2], [[60, 60], 2], [[-0.5, 1.5], 2]] as [unknown, number][]) {
      assert.equal(parseProbs(v, n), undefined, JSON.stringify(v));
    }
  });
});

describe("reading a multiple-choice note", () => {
  it("reads options, probabilities and the leader", () => {
    const f = mc({ forecast_initial: [0.4, 0.4, 0.2] });
    assert.deepEqual([f.options, f.probs, f.probsInitial, f.forecast, f.forecastInitial, f.status], [OPTS, [0.5, 0.3, 0.2], [0.4, 0.4, 0.2], 0.5, 0.4, "open"]);
    assert.deepEqual(leader(f), { name: "Alice", p: 0.5 });
    assert.equal(yourForecastText(f), "Alice 50%");
    assert.equal(outcomeText(f), undefined);
  });
  it("picks the first option on a tie for the leader", () => assert.equal(leader(mc({ forecast: [0.4, 0.4, 0.2] }))!.name, "Alice"));
  it("finds a leader that isn't first", () => assert.deepEqual(leader(mc({ forecast: [0.2, 0.1, 0.7] })), { name: "Carol", p: 0.7 }));
  it("uses the file name without a question", () => assert.equal(fromFrontmatter("F/who.md", "who", { type: "forecast", options: OPTS, forecast: [0.5, 0.3, 0.2] })!.question, "who"));
  it("describes yes/no forecasts the usual way", () => {
    const yn = forecast({ forecast: 0.35, result: "no" });
    assert.deepEqual([leader(yn), yourForecastText(yn), yourForecastText(yn, 1), outcomeText(yn), outcomeText(forecast({ forecast: 0.35 }))], [undefined, "35%", "35.0%", "NO", undefined]);
  });
  it("resolves to the named option, ignoring case and spaces", () => {
    const f = mc({ result: " bob ", status: "resolved" });
    assert.deepEqual([f.status, f.winner, f.result, outcomeText(f)], ["resolved", 1, undefined, "Bob"]);
  });
  it("stays open with a result that isn't an option, and voids", () => {
    assert.deepEqual([mc({ result: "Dave" }).status, mc({ result: "Dave" }).winner], ["open", undefined]);
    assert.equal(mc({ status: "void", result: "Bob" }).status, "void");
    assert.ok(!("winner" in mc({ status: "void", result: "Bob" })));
  });
  it("isn't a forecast with bad options or probabilities", () => {
    for (const fm of [{ options: ["A"] }, { forecast: [0.5, 0.5] }, { forecast: 0.5 }, { forecast: [0.9, 0.3, 0.2] }]) {
      assert.equal(fromFrontmatter("F/x.md", "x", { type: "forecast", options: OPTS, forecast: [0.5, 0.3, 0.2], ...fm }), null, JSON.stringify(fm));
    }
  });
  it("ignores a bad forecast_initial rather than the whole note", () => assert.equal(mc({ forecast_initial: [1, 1, 1] }).probsInitial, undefined));
  it("keeps only history entries with one value per option", () => {
    const f = mc({ history: ["2026-12-01 10:00 · me 40% / 40% / 20%", "2026-12-02 10:00 · me 30%", "2026-12-03 10:00 · me 50% / 50%", "2026-12-04 10:00 · me 50% / 30% / 20%"] });
    assert.deepEqual(f.history.map((h) => h.ps), [[0.4, 0.4, 0.2], [0.5, 0.3, 0.2]]);
    assert.equal(f.hasStoredHistory, true);
  });
  it("builds a history from created/updated when there's none stored", () => {
    const two = mc({ created: "2026-12-01", updated: "2026-12-03 10:00", forecast_initial: [0.4, 0.4, 0.2] });
    assert.deepEqual(two.history.map((h) => [h.t, h.ps]), [[at("2026-12-01 00:00"), [0.4, 0.4, 0.2]], [at("2026-12-03 10:00"), [0.5, 0.3, 0.2]]]);
    assert.equal(two.hasStoredHistory, false);
    assert.deepEqual(mc({ created: "2026-12-01", updated: "2026-12-03 10:00", forecast_initial: [0.5, 0.3, 0.2] }).history.map((h) => h.t), [at("2026-12-03 10:00")]);
    assert.deepEqual(mc({ created: "2026-12-01" }).history.map((h) => h.t), [at("2026-12-01 00:00")]);
    assert.deepEqual(mc().history, [{ t: 0, p: 0.5, ps: [0.5, 0.3, 0.2] }]);
  });
  it("leaves yes/no notes alone when options is null", () => {
    const f = forecast({ forecast: 0.3, options: null });
    assert.deepEqual([f.options, f.forecast], [undefined, 0.3]);
  });
});

describe("parseMultiInput (the form)", () => {
  const row = (name: string, p: string) => ({ name, p });
  it("reads names and percentages, dropping blank rows", () => {
    assert.deepEqual(parseMultiInput([row(" A ", "50"), row("B", "30%"), row("", ""), row("C", " 20 ")]), { options: ["A", "B", "C"], probs: [0.5, 0.3, 0.2] });
    assert.deepEqual(parseMultiInput([row("A", "33.3"), row("B", "33.3"), row("C", "33.4")]), { options: ["A", "B", "C"], probs: [0.333, 0.333, 0.334] });
  });
  it("reads every number as a percentage, so 0.5 is half a percent", () => {
    assert.equal(typeof parseMultiInput([row("A", "0.5"), row("B", "0.5")]), "string");
  });
  it("says what to fix", () => {
    const cases: [ReturnType<typeof row>[], RegExp][] = [
      [[row("A", "100")], /at least two/],
      [[row("A", "50"), row("", "50")], /needs a name/],
      [[row("A", "50"), row("a", "50")], /different name/],
      [[row("A", "50"), row("B", "")], /Give "B"/],
      [[row("A", "50"), row("B", "lots")], /Give "B"/],
      [[row("A", "150"), row("B", "-50")], /Give "A"/],
      [[row("A", "50"), row("B", "40")], /add up to 90\.0%/],
      [Array.from({ length: MAX_OPTIONS + 1 }, (_, i) => row(`o${i}`, "1")), /At most 8/],
    ];
    for (const [rows, re] of cases) assert.match(parseMultiInput(rows) as string, re);
  });
  it("allows half a point of rounding, but no more", () => {
    assert.notEqual(typeof parseMultiInput([row("A", "33.3"), row("B", "33.3"), row("C", "33.3")]), "string");
    assert.match(parseMultiInput([row("A", "50"), row("B", "49")]) as string, /add up to 99\.0%/);
    assert.match(parseMultiInput([row("A", "50"), row("B", "51")]) as string, /add up to 101\.0%/);
  });
});

describe("evenSplit", () => {
  it("gives whole percentages adding to 100", () => {
    assert.deepEqual(evenSplit(3), ["34", "33", "33"]);
    assert.deepEqual(evenSplit(4), ["25", "25", "25", "25"]);
    for (let n = 2; n <= MAX_OPTIONS; n++) assert.equal(evenSplit(n).reduce((a, b) => a + Number(b), 0), 100);
  });
});

describe("scoring multiple choice", () => {
  it("mcBrier is half the sum of squared errors, so two options match yes/no Brier", () => {
    close(mcBrier([0.5, 0.3, 0.2], 1), (0.25 + 0.49 + 0.04) / 2);
    close(mcBrier([1, 0, 0], 0), 0);
    close(mcBrier([0, 1, 0], 0), 1);
    close(mcBrier([0.7, 0.3], 0), 0.09); // = brier(0.7, yes)
    close(mcBrier([0.25, 0.25, 0.25, 0.25], 2), 0.5 * (1 - 1 / 4));
  });

  const resolved = (fm: Record<string, unknown> = {}) => mc({ result: "Bob", resolved_at: "2026-12-05 10:00", history: ["2026-12-01 10:00 · me 50% / 30% / 20%", "2026-12-04 10:00 · me 20% / 70% / 10%"], forecast: [0.2, 0.7, 0.1], ...fm });

  it("latest mode: your last forecast, with every option as a calibration pair", () => {
    const s = scoreOne(resolved(), "latest")!;
    close(s.you, mcBrier([0.2, 0.7, 0.1], 1));
    close(s.logYou, -Math.log(0.7));
    assert.equal(s.market, undefined);
    assert.deepEqual([s.p, s.outcome, s.yes], [0.7, "Bob", false]);
    assert.deepEqual(s.pairs, [{ p: 0.2, yes: false }, { p: 0.7, yes: true }, { p: 0.1, yes: false }]);
  });

  it("time mode: each forecast for as long as it stood", () => {
    // 3 days at the first, 1 day at the second.
    const s = scoreOne(resolved(), "time")!;
    close(s.you, (3 * mcBrier([0.5, 0.3, 0.2], 1) + mcBrier([0.2, 0.7, 0.1], 1)) / 4);
    close(s.logYou, (3 * -Math.log(0.3) + -Math.log(0.7)) / 4);
    close(s.p, (3 * 0.3 + 0.7) / 4);
    s.pairs.forEach((pr, i) => close(pr.p, (3 * [0.5, 0.3, 0.2][i] + [0.2, 0.7, 0.1][i]) / 4));
    const tw = timeWeighted(resolved({ status: "resolved" }));
    assert.equal(tw.meanPs!.length, 3);
    assert.equal(tw.market, undefined);
  });

  it("isn't scored while open or void", () => {
    assert.equal(scoreOne(mc(), "time"), null);
    assert.equal(scoreOne(mc({ status: "void" }), "time"), null);
  });

  it("splits by horizon like yes/no forecasts", () => {
    const parts = horizonParts(resolved(), false, "time");
    assert.deepEqual(parts.map((p) => p.bucket), [0]);
    close(parts[0].you, (3 * mcBrier([0.5, 0.3, 0.2], 1) + mcBrier([0.2, 0.7, 0.1], 1)) / 4);
    assert.ok(!("market" in parts[0]));
    close(horizonParts(resolved(), false, "latest")[0].you, mcBrier([0.2, 0.7, 0.1], 1));
  });

  it("counts in the summary: one resolved question, three calibration pairs", () => {
    const yn = forecast({ forecast: 0.8, market_p: 0.6, result: "yes" });
    const s = summarize([resolved(), yn], "latest");
    assert.deepEqual([s.resolved, s.h2hN], [2, 1]);
    close(s.youAll!, (mcBrier([0.2, 0.7, 0.1], 1) + 0.04) / 2);
    assert.equal(s.bins.reduce((a, b) => a + b.n, 0), 4);
    assert.equal(s.breakdown!.n, 4);
    close(s.breakdown!.baseRate, 2 / 4);
    const b = s.breakdown!;
    close(b.reliability - b.resolution + b.uncertainty + b.withinBin, b.brier);
  });
});

describe("storing multiple-choice forecasts", () => {
  const make = async () => {
    const app = new FakeApp();
    const file = await createForecast(app as never, "Forecasts", { question: "Who wins?", forecast: 0, options: [" Alice", "Bob ", "Carol"], probs: [0.5, 0.3, 0.2], topic: "Politics", reasoning: "Polls." });
    return { app, file };
  };

  it("creates a note with options, probabilities, history and a chart, but no market", async () => {
    const { app, file } = await make();
    const fm = app.fm(file.path);
    assert.deepEqual([fm.options, fm.forecast, fm.forecast_initial, fm.status, fm.topic], [OPTS, [0.5, 0.3, 0.2], [0.5, 0.3, 0.2], "open", "Politics"]);
    assert.ok(!("market" in fm) && !("market_p" in fm));
    assert.match((fm.history as string[])[0], / · me 50% \/ 30% \/ 20%$/);
    const body = app.body(file.path);
    assert.match(body, /```forecast-chart/);
    assert.match(body, /## Reasoning\nPolls\./);
    assert.match(body, /## Log\n- .* · created · me 50\.0% \/ 30\.0% \/ 20\.0%\n/);
    assert.equal(forecastForFile(app as never, file)!.options!.length, 3);
  });

  it("writes resolves, topic and origin when given, and a placeholder without reasoning", async () => {
    const app = new FakeApp();
    const file = await createForecast(app as never, "F", { question: "Q?", forecast: 0, options: ["A", "B"], probs: [0.6, 0.4], resolves: "2027-01-01", origin: "[[Daily]]" });
    const fm = app.fm(file.path);
    assert.deepEqual([fm.resolves, fm.origin, "topic" in fm], ["2027-01-01", "[[Daily]]", false]);
    assert.match(app.body(file.path), /## Reasoning\n- \n/);
    const bare = app.fm((await createForecast(app as never, "F", { question: "R?", forecast: 0, options: ["A", "B"], probs: [0.6, 0.4] })).path);
    assert.ok(!("resolves" in bare) && !("origin" in bare));
  });

  it("refuses bad options or probabilities", async () => {
    const app = new FakeApp();
    const bad: [string[], number[], RegExp][] = [
      [["A"], [1], /2 to 8 options/], [["A", " "], [0.5, 0.5], /needs a name/], [["A", "a"], [0.5, 0.5], /different name/],
      [["A", "B"], [0.5], /0% to 100%/], [["A", "B"], [1.5, -0.5], /0% to 100%/], [["A", "B"], [0.5, 0.4], /add up to 90\.0%/],
    ];
    for (const [options, probs, re] of bad) {
      await assert.rejects(createForecast(app as never, "F", { question: "Q", forecast: 0, options, probs }), re);
    }
    await assert.rejects(createForecast(app as never, "F", { question: "Q", forecast: 0, options: ["A", "B"] }), /0% to 100%/);
    assert.equal(app.files.size, 0);
  });

  it("rounds to 4 places and keeps the sum exactly 1", () => {
    const r = roundProbs(["A", "B", "C"], [1 / 3, 1 / 3, 1 / 3]);
    assert.equal(r.reduce((a, b) => a + b, 0), 1);
    assert.deepEqual(r, [0.3334, 0.3333, 0.3333]);
  });

  it("updates every option's probability, keeping the history", async () => {
    const { app, file } = await make();
    await updateMulti(app as never, file, [0.2, 0.7, 0.1], "Debate");
    const f = forecastForFile(app as never, file)!;
    assert.deepEqual(f.probs, [0.2, 0.7, 0.1]);
    assert.deepEqual(f.probsInitial, [0.5, 0.3, 0.2]);
    assert.deepEqual(f.history.map((h) => h.ps), [[0.5, 0.3, 0.2], [0.2, 0.7, 0.1]]);
    assert.match(app.body(file.path), / · updated · me 20\.0% \/ 70\.0% \/ 10\.0% — Debate\n/);
    await assert.rejects(updateMulti(app as never, file, [0.5, 0.5]), /0% to 100%/);
  });

  it("resolves to an option, writing a review with its Brier", async () => {
    const { app, file } = await make();
    await updateMulti(app as never, file, [0.2, 0.7, 0.1]);
    await resolveMulti(app as never, file, 1, "manual");
    const fm = app.fm(file.path);
    assert.deepEqual([fm.status, fm.result, fm.resolution_source], ["resolved", "Bob", "manual"]);
    const body = app.body(file.path);
    assert.match(body, / · resolved Bob \(manual\)\n/);
    assert.match(body, /Resolved \*\*Bob\*\* on .*Your last forecast gave it 70\.0% \(Alice 20\.0%, Bob 70\.0%, Carol 10\.0%\)\./);
    assert.match(body, /Brier, last forecast: 0\.070 \(lower is better; spreading evenly over the 3 options would score 0\.333\)\./);
    assert.match(body, /averaged over time \(2 forecasts/);
    const f = forecastForFile(app as never, file)!;
    assert.deepEqual([f.winner, outcomeText(f)], [1, "Bob"]);
  });

  it("voids without a review, and refuses an option that doesn't exist", async () => {
    const { app, file } = await make();
    await assert.rejects(resolveMulti(app as never, file, 3, "manual"), /No such option/);
    await assert.rejects(resolveMulti(app as never, file, 0.5, "manual"), /No such option/);
    await resolveMulti(app as never, file, "void", "manual");
    const fm = app.fm(file.path);
    assert.deepEqual([fm.status, "result" in fm], ["void", false]);
    assert.match(app.body(file.path), /resolved VOID \(manual\)/);
    assert.doesNotMatch(app.body(file.path), /## Review/);
  });

  it("keeps yes/no and multiple-choice actions apart", async () => {
    const { app, file } = await make();
    await assert.rejects(updateForecast(app as never, file, 0.4, undefined), /multiple-choice/);
    await assert.rejects(resolveForecast(app as never, file, "yes", "manual"), /multiple-choice/);
    const yn = app.add("F/yn.md", { type: "forecast", forecast: 0.3 }, "");
    await assert.rejects(updateMulti(app as never, yn, [0.5, 0.5]), /Not a multiple-choice/);
    await assert.rejects(resolveMulti(app as never, yn, 0, "manual"), /Not a multiple-choice/);
    assert.equal(app.fm(file.path).status, "open");
  });

  it("writes a resolved note that scores", async () => {
    const { app, file } = await make();
    await resolveMulti(app as never, file, 0, "manual");
    const s = scoreOne(forecastForFile(app as never, file)!, "latest")!;
    close(s.you, mcBrier([0.5, 0.3, 0.2], 0));
    assert.equal(new TFile(file.path).path, file.path);
  });
});

describe("exporting multiple choice", () => {
  const f = mc({ result: "Bob", forecast_initial: [0.4, 0.4, 0.2], history: ["2026-12-01 10:00 · me 40% / 40% / 20%", "2026-12-04 10:00 · me 50% / 30% / 20%"] }, "F/mc.md");
  it("lists options and one probability per option", () => {
    const row = Object.fromEntries(FORECAST_COLUMNS.map((c, i) => [c, forecastTable([f], "latest")[1][i]]));
    assert.deepEqual([row.options, row.result, row.forecast, row.forecast_initial, row.market_p, row.your_brier], ["Alice; Bob; Carol", "Bob", "0.5; 0.3; 0.2", "0.4; 0.4; 0.2", undefined, 0.39]);
  });
  it("writes every option's probability in the history", () => {
    assert.deepEqual(historyTable([f]).slice(1).map((r) => r[3]), ["0.4; 0.4; 0.2", "0.5; 0.3; 0.2"]);
  });
});

describe("charting multiple choice", () => {
  it("has a step line per option and names the winner", () => {
    const f = mc({ result: "Carol", resolved_at: "2026-12-05 10:00", history: ["2026-12-01 10:00 · me 50% / 30% / 20%", "2026-12-04 10:00 · me 20% / 30% / 50%"] });
    const m = buildChartModel(f, at("2027-01-01 00:00"))!;
    assert.deepEqual(m.options!.map((o) => [o.name, o.steps.map((s) => s.p)]), [["Alice", [0.5, 0.2]], ["Bob", [0.3, 0.3]], ["Carol", [0.2, 0.5]]]);
    assert.deepEqual(m.options![0].steps.map((s) => [s.from, s.to]), [[at("2026-12-01 10:00"), at("2026-12-04 10:00")], [at("2026-12-04 10:00"), at("2026-12-05 10:00")]]);
    assert.deepEqual(m.points.map((p) => p.ps), [[0.5, 0.3, 0.2], [0.2, 0.3, 0.5]]);
    assert.deepEqual([m.end.kind, m.end.winner], ["resolved", "Carol"]);
  });
  it("has no option lines for yes/no forecasts", () => {
    const m = buildChartModel(forecast({ forecast: 0.3, history: ["2026-12-01 10:00 · me 30%"] }), at("2026-12-02 00:00"))!;
    assert.ok(!("options" in m) && !("ps" in m.points[0]));
    assert.ok(!("winner" in buildChartModel(forecast({ forecast: 0.3, result: "yes", history: ["2026-12-01 10:00 · me 30%"] }), 0)!.end));
  });
  it("shortens long option names for the end labels only", () => {
    assert.equal(shortName("Alexandria Ocasio-Cortez"), "Alexandria…");
    assert.equal(shortName("Bob"), "Bob");
    assert.equal(shortName("12345678901"), "12345678901");
    assert.equal(shortName("🇺🇸🇺🇸🇺🇸🇺🇸🇺🇸🇺🇸", 3).endsWith("…"), true);
  });
});
