import { FakeApp } from "../helpers";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ImportError, describeImport, parseFatebook, parseImport, parsePredictionBookCsv, parsePredictionBookJson, parseUtc } from "../../src/journal/importers";
import { importForecasts } from "../../src/journal/store";
import { forecastForFile, listForecasts } from "../../src/journal/store";
import { summarize } from "../../src/journal/scoring";
import { stamp } from "../../src/journal/history";
import { TFile } from "obsidian";

const U = (s: string) => Date.parse(s);

describe("parseUtc", () => {
  it("reads Fatebook's dates as UTC, unpadded seconds and all", () => {
    assert.equal(parseUtc("2024-03-05 14:07:3"), U("2024-03-05T14:07:03Z"));
    assert.equal(parseUtc("2024-03-05 4:07:30"), U("2024-03-05T04:07:30Z"));
    assert.equal(parseUtc("2024-03-05"), U("2024-03-05T00:00:00Z"));
    assert.equal(parseUtc("2024-03-05 14:07"), U("2024-03-05T14:07:00Z"));
  });
  it("reads ISO 8601 with Z, offsets and fractions", () => {
    assert.equal(parseUtc("2015-01-02T03:04:05.000Z"), U("2015-01-02T03:04:05Z"));
    assert.equal(parseUtc("2015-01-02T03:04:05+02:00"), U("2015-01-02T01:04:05Z"));
    assert.equal(parseUtc("2015-01-02T03:04:05-0530"), U("2015-01-02T08:34:05Z"));
    assert.equal(parseUtc(" 2015-01-02T03:04:05z "), U("2015-01-02T03:04:05Z"));
  });
  it("rejects anything that isn't a real date", () => {
    for (const s of ["", "soon", "2024-13-01", "2024-02-30", "2024-00-10", "2024-01-01 24:00", "2024-01-01 10:60", "2024-01-01 10:00:60", "01/02/2024", "2024-01-01x", null, undefined]) {
      assert.equal(parseUtc(s), undefined, String(s));
    }
  });
});

const FB_HEAD = "Question title,Multiple choice option,Forecast created by,Forecast (scale = 0-1),Forecast created at,Question created by,Question created at,Question resolve by,Resolution,Resolved at,Your Brier score for this question,Your relative Brier score for this question,Question notes,Question shared with,Question shared publicly,Question comments,Question tags";
const fbRow = (o: Partial<Record<"title" | "option" | "by" | "p" | "at" | "qAt" | "resolveBy" | "res" | "resAt" | "notes" | "tags" | "brier", string>>) => {
  const q = (s = "") => `"${s.replace(/"/g, '""')}"`;
  return [q(o.title ?? "Will it rain?"), q(o.option), q(o.by ?? "Ann"), o.p ?? "0.7", q(o.at ?? "2024-03-01 10:00:0"), q("Ann"), q(o.qAt ?? "2024-03-01 09:00:0"),
    q(o.resolveBy ?? "2024-04-01 00:00:0"), q(o.res ?? ""), q(o.resAt ?? ""), o.brier ?? "", "", q(o.notes), q(""), "false", q(""), q(o.tags)].join(",");
};
const fb = (...rows: string[]) => [FB_HEAD, ...rows].join("\n") + "\n";

describe("parseFatebook", () => {
  it("groups your forecasts by question, oldest first, as UTC times", () => {
    const r = parseFatebook(fb(
      fbRow({ p: "0.7", at: "2024-03-02 10:00:0" }),
      fbRow({ p: "0.6", at: "2024-03-01 10:00:0" }),
      fbRow({ title: "Other?", qAt: "2024-03-05 00:00:0", p: "0.2", at: "2024-03-05 01:00:0" }),
    ));
    assert.equal(r.source, "fatebook");
    assert.deepEqual(r.forecasts.map((f) => [f.question, f.history.map((h) => [h.t, h.p])]), [
      ["Will it rain?", [[U("2024-03-01T10:00:00Z"), 0.6], [U("2024-03-02T10:00:00Z"), 0.7]]],
      ["Other?", [[U("2024-03-05T01:00:00Z"), 0.2]]],
    ]);
    assert.deepEqual(r.forecasts.map((f) => [f.status, f.resolves]), [["open", "2024-04-01"], ["open", "2024-04-01"]]);
    assert.deepEqual(r.skipped, []);
  });

  it("reads YES, NO and AMBIGUOUS (void) resolutions and their times", () => {
    const r = parseFatebook(fb(
      fbRow({ title: "A", res: "YES", resAt: "2024-03-10 12:00:0" }),
      fbRow({ title: "B", res: "no", resAt: "2024-03-11 12:00:0" }),
      fbRow({ title: "C", res: "AMBIGUOUS", resAt: "2024-03-12 12:00:0" }),
      fbRow({ title: "D", res: "YES" }),
    ));
    assert.deepEqual(r.forecasts.map((f) => [f.question, f.status, f.result, f.resolvedAt]), [
      ["A", "resolved", "yes", U("2024-03-10T12:00:00Z")], ["B", "resolved", "no", U("2024-03-11T12:00:00Z")],
      ["C", "void", undefined, U("2024-03-12T12:00:00Z")], ["D", "resolved", "yes", undefined],
    ]);
    assert.ok(!("result" in r.forecasts[2]));
  });

  it("keeps two questions with the same title apart by their creation time", () => {
    const r = parseFatebook(fb(fbRow({ qAt: "2024-01-01 00:00:0" }), fbRow({ qAt: "2024-02-01 00:00:0" })));
    assert.equal(r.forecasts.length, 2);
    assert.notEqual(r.forecasts[0].id, r.forecasts[1].id);
  });

  it("lists forecasters by how many forecasts they made, and imports the one you pick", () => {
    const text = fb(fbRow({ by: "Bo", p: "0.1" }), fbRow({ by: "Ann", at: "2024-03-02 00:00:0" }), fbRow({ by: "Ann" }), fbRow({ by: "Cy" }), fbRow({ by: "" }));
    const r = parseFatebook(text);
    assert.deepEqual(r.forecasters, ["Ann", "Bo", "Cy"]);
    assert.equal(r.forecasts[0].history.length, 2); // Ann by default: the most forecasts
    assert.deepEqual(r.skipped, [{ reason: "forecasts by other people", n: 3 }]);
    assert.deepEqual(parseFatebook(text, "Bo").forecasts[0].history.map((h) => h.p), [0.1]);
    assert.deepEqual(parseFatebook(text, "Nobody").forecasts, []);
  });

  it("skips unreadable rows, saying why", () => {
    const r = parseFatebook(fb(
      fbRow({ title: "Bad p", p: "1.5" }), fbRow({ title: "Bad p", p: "lots" }), fbRow({ title: "Bad date", at: "yesterday" }),
      fbRow({ title: "Fine" }),
    ));
    assert.deepEqual(r.forecasts.map((f) => f.question), ["Fine"]);
    assert.deepEqual(r.skipped, [{ reason: "questions with no readable forecast", n: 2 }]);
  });

  it("keeps one forecast per moment when the same time appears twice (the later row wins)", () => {
    const r = parseFatebook(fb(fbRow({ p: "0.3" }), fbRow({ p: "0.4" })));
    assert.deepEqual(r.forecasts[0].history.map((h) => h.p), [0.4]);
  });

  it("takes the first tag as the topic, and notes as reasoning", () => {
    const r = parseFatebook(fb(fbRow({ tags: "Politics; UK", notes: 'Base rate, "polls"\nsecond line' }), fbRow({ title: "No tags", tags: " ; " })));
    assert.deepEqual([r.forecasts[0].topic, r.forecasts[0].notes], ["Politics", 'Base rate, "polls"\nsecond line']);
    assert.ok(!("topic" in r.forecasts[1]) && !("notes" in r.forecasts[1]));
  });

  it("leaves out a resolve-by date it can't read", () => {
    assert.equal(parseFatebook(fb(fbRow({ resolveBy: "never" }))).forecasts[0].resolves, undefined);
  });

  it("names an untitled question, and reads an empty export as nothing", () => {
    assert.equal(parseFatebook(fb(fbRow({ title: "" }))).forecasts[0].question, "(untitled)");
    assert.deepEqual(parseFatebook(FB_HEAD).forecasts, []);
    assert.deepEqual(parseFatebook("").forecasts, []);
  });
});

const pbJson = (preds: unknown[], user: unknown = { user_id: 7, name: "alice" }) => JSON.stringify({ user, predictions: preds });
const pred = (o: Record<string, unknown> = {}) => ({
  id: 123, uuid: "u-123", description: "X will happen", created_at: "2015-01-02T03:04:05.000Z", deadline: "2016-01-01T00:00:00.000Z",
  outcome: null, withdrawn: false, last_judgement_at: null, creator_id: 7, mean_confidence: 65,
  responses: [
    { id: 1, confidence: 60, created_at: "2015-01-02T03:04:05.000Z", user_id: 7 },
    { id: 2, confidence: 90, created_at: "2015-02-01T00:00:00.000Z", user_id: 8 },
    { id: 3, confidence: null, comment: "just a comment", created_at: "2015-02-02T00:00:00.000Z", user_id: 7 },
    { id: 4, confidence: 70, created_at: "2015-03-01T00:00:00.000Z", user_id: 7 },
  ],
  ...o,
});

describe("parsePredictionBookJson", () => {
  it("imports your confidences (percent → probability), not other people's or comments", () => {
    const r = parsePredictionBookJson(pbJson([pred()]));
    assert.equal(r.source, "predictionbook");
    const [f] = r.forecasts;
    assert.deepEqual(f.history, [{ t: U("2015-01-02T03:04:05Z"), p: 0.6 }, { t: U("2015-03-01T00:00:00Z"), p: 0.7 }]);
    assert.deepEqual([f.id, f.question, f.resolves, f.status], ["u-123", "X will happen", "2016-01-01", "open"]);
  });

  it("reads judged outcomes, and withdrawn predictions as void", () => {
    const r = parsePredictionBookJson(pbJson([
      pred({ uuid: "a", outcome: true, last_judgement_at: "2016-01-05T00:00:00Z" }),
      pred({ uuid: "b", outcome: false, last_judgement_at: "2016-01-06T00:00:00Z" }),
      pred({ uuid: "c", withdrawn: true }),
      pred({ uuid: "d", outcome: true }),
      pred({ uuid: "e", outcome: true, withdrawn: true }),
    ]));
    assert.deepEqual(r.forecasts.map((f) => [f.id, f.status, f.result, f.resolvedAt]), [
      ["a", "resolved", "yes", U("2016-01-05T00:00:00Z")], ["b", "resolved", "no", U("2016-01-06T00:00:00Z")],
      ["c", "void", undefined, undefined], ["d", "resolved", "yes", undefined],
      ["e", "void", undefined, undefined], // withdrawn wins over a judgement
    ]);
  });

  it("without a user in the file, takes the creator's responses", () => {
    const r = parsePredictionBookJson(JSON.stringify([pred({ creator_id: 8 })]));
    assert.deepEqual(r.forecasts[0].history.map((h) => h.p), [0.9]);
  });

  it("with no user or creator in the file, takes every confidence", () => {
    const r = parsePredictionBookJson(JSON.stringify([pred({ creator_id: undefined })]));
    assert.deepEqual(r.forecasts[0].history.map((h) => h.p), [0.6, 0.9, 0.7]);
  });

  it("ignores confidences that aren't numbers", () => {
    const r = parsePredictionBookJson(pbJson([pred({ responses: [
      { confidence: true, user_id: 7, created_at: "2015-01-01T00:00:00Z" }, { confidence: { v: 1 }, user_id: 7, created_at: "2015-01-02T00:00:00Z" },
      { confidence: "55", user_id: 7, created_at: "2015-01-03T00:00:00Z" }, { confidence: 0, user_id: 7, created_at: "2015-01-04T00:00:00Z" },
    ] })]));
    assert.deepEqual(r.forecasts[0].history.map((h) => h.p), [0.55, 0]);
  });

  it("merges an array of saved pages, skipping repeats", () => {
    const page = JSON.parse(pbJson([pred(), pred({ uuid: "other" })])) as unknown;
    const r = parsePredictionBookJson(JSON.stringify([page, page]));
    assert.deepEqual(r.forecasts.map((f) => f.id), ["u-123", "other"]);
  });

  it("falls back to id, then creation time and text, for the id", () => {
    const r = parsePredictionBookJson(pbJson([pred({ uuid: undefined }), pred({ uuid: undefined, id: undefined, description: "  " })]));
    assert.deepEqual(r.forecasts.map((f) => [f.id, f.question]), [["123", "X will happen"], ["2015-01-02T03:04:05.000Z|  ", "(untitled)"]]);
  });

  it("skips predictions you never gave a confidence on, and junk entries", () => {
    const r = parsePredictionBookJson(pbJson([pred({ uuid: "x", responses: [{ confidence: 50, user_id: 8, created_at: "2015-01-01T00:00:00Z" }] }), pred({ uuid: "y", responses: undefined }), null, "str", pred({ uuid: "z", responses: [{ confidence: 150, user_id: 7, created_at: "2015-01-01T00:00:00Z" }] })]));
    assert.deepEqual(r.forecasts, []);
    assert.deepEqual(r.skipped, [{ reason: "predictions with no confidence of yours", n: 3 }, { reason: "entries that aren't predictions", n: 2 }]);
  });

  it("explains files it can't use", () => {
    assert.throws(() => parsePredictionBookJson("{not json"), (e: Error) => e instanceof ImportError && /valid JSON/.test(e.message));
    assert.throws(() => parsePredictionBookJson('{"user":{}}'), (e: Error) => e instanceof ImportError && /No predictions/.test(e.message));
    assert.throws(() => parsePredictionBookJson("42"), ImportError);
  });
});

describe("parsePredictionBookCsv", () => {
  const head = "created_at,creator_id,creator_label,deadline,description_with_group,description,group_id,id,mean_confidence,outcome,prediction_group_id,last_judgement_at,updated_at,uuid,version,visibility,withdrawn";
  it("imports one averaged forecast per prediction", () => {
    const r = parsePredictionBookCsv([head,
      '2015-01-02T03:04:05Z,7,alice,2016-01-01T00:00:00Z,"X, really",X really,,1,65,true,,2016-01-05T00:00:00Z,,u1,1,visible,false',
      "2015-01-03T00:00:00Z,7,alice,2016-02-01T00:00:00Z,Y,Y,,2,40,false,,,,u2,1,visible,false",
      "2015-01-04T00:00:00Z,7,alice,2016-03-01T00:00:00Z,Z,Z,,3,50,,,,,,1,visible,true",
      "2015-01-05T00:00:00Z,7,alice,,W,W,,4,,,,,,u4,1,visible,false",
      "2015-01-06T00:00:00Z,7,alice,,V,V,,,20,,,,,,1,visible,false",
    ].join("\n"));
    assert.deepEqual(r.forecasts.map((f) => [f.id, f.question, f.history.map((h) => h.p), f.status, f.result, f.resolves]), [
      ["u1", "X really", [0.65], "resolved", "yes", "2016-01-01"], ["u2", "Y", [0.4], "resolved", "no", "2016-02-01"], ["3", "Z", [0.5], "void", undefined, "2016-03-01"],
      ["2015-01-06T00:00:00Z|V", "V", [0.2], "open", undefined, undefined],
    ]);
    assert.equal(r.forecasts[0].resolvedAt, U("2016-01-05T00:00:00Z"));
    assert.deepEqual(r.skipped, [{ reason: "predictions with no confidence or date", n: 1 }]);
    assert.match(r.format, /average/);
  });
});

describe("parseImport", () => {
  it("recognises each format", () => {
    assert.equal(parseImport(fb(fbRow({}))).format, "Fatebook CSV");
    assert.equal(parseImport("\uFEFF" + fb(fbRow({}))).format, "Fatebook CSV");
    assert.equal(parseImport(`\n  ${pbJson([pred()])}`).format, "PredictionBook JSON");
    assert.equal(parseImport("[]").format, "PredictionBook JSON");
    assert.match(parseImport("created_at,description,mean_confidence\n").format, /PredictionBook CSV/);
  });
  it("puts the most frequent forecaster first, whatever the alphabet says", () => {
    assert.deepEqual(parseFatebook(fb(fbRow({ by: "Ann" }), fbRow({ by: "Zed" }), fbRow({ by: "Zed", at: "2024-03-02 00:00:0" }))).forecasters, ["Zed", "Ann"]);
  });
  it("passes the chosen forecaster through", () => assert.deepEqual(parseImport(fb(fbRow({ by: "Bo" }), fbRow({})), "Bo").forecasts.length, 1));
  it("refuses anything else with a helpful message", () => {
    for (const t of ["", "a,b,c\n1,2,3", "Question title,foo\n"]) assert.throws(() => parseImport(t), (e: Error) => e instanceof ImportError && /Fatebook/.test(e.message));
  });
});

describe("describeImport", () => {
  it("counts by status and lists what was left out", () => {
    const r = parseFatebook(fb(fbRow({ title: "A", res: "YES" }), fbRow({ title: "B", res: "AMBIGUOUS" }), fbRow({ title: "C" }), fbRow({ title: "D", p: "x" }), fbRow({ by: "Bo" })));
    assert.equal(describeImport(r), "3 yes/no questions (1 resolved, 1 void, 1 open) in this Fatebook CSV. Left out: 1 forecasts by other people, 1 questions with no readable forecast.");
  });
  it("counts multiple-choice questions apart from yes/no ones", () => {
    const mc = (title: string) => [fbRow({ title, option: "Red", p: "0.6" }), fbRow({ title, option: "Blue", p: "0.4" })];
    assert.equal(describeImport(parseFatebook(fb(fbRow({ title: "A" }), ...mc("M")))), "1 yes/no and 1 multiple-choice question (2 open) in this Fatebook CSV.");
    assert.equal(describeImport(parseFatebook(fb(fbRow({ title: "A" }), ...mc("M"), ...mc("N")))), "1 yes/no and 2 multiple-choice questions (3 open) in this Fatebook CSV.");
    assert.equal(describeImport(parseFatebook(fb(...mc("M")))), "1 multiple-choice question (1 open) in this Fatebook CSV.");
    assert.equal(describeImport(parseFatebook(fb(...mc("M"), ...mc("N")))), "2 multiple-choice questions (2 open) in this Fatebook CSV.");
  });
  it("handles one and none", () => {
    assert.equal(describeImport(parseFatebook(fb(fbRow({})))), "1 yes/no question (1 open) in this Fatebook CSV.");
    assert.equal(describeImport(parseFatebook(FB_HEAD)), "0 yes/no questions in this Fatebook CSV.");
  });
});

describe("importForecasts", () => {
  const items = () => parseFatebook(fb(
    fbRow({ title: "Rain?", p: "0.6", at: "2024-03-01 10:00:0", res: "YES", resAt: "2024-03-10 12:00:0", tags: "Weather", notes: "Clouds." }),
    fbRow({ title: "Rain?", p: "0.8", at: "2024-03-05 10:00:0", res: "YES", resAt: "2024-03-10 12:00:0", tags: "Weather" }),
    fbRow({ title: "Snow?", qAt: "2024-03-02 00:00:0", p: "0.1", at: "2024-03-02 01:00:0", res: "AMBIGUOUS" }),
    fbRow({ title: "Open: soon?", qAt: "2024-03-03 00:00:0", at: "2024-03-03 01:00:0" }),
  )).forecasts;

  it("writes a forecast note for each, with history, resolution and source", async () => {
    const app = new FakeApp();
    const r = await importForecasts(app as never, "Forecasts", items());
    assert.deepEqual(r, { created: 3, existing: 0 });
    const rain = forecastForFile(app as never, new TFile("Forecasts/Rain.md"))!;
    assert.deepEqual([rain.question, rain.status, rain.result, rain.topic, rain.forecast, rain.forecastInitial, rain.marketP], ["Rain?", "resolved", "yes", "Weather", 0.8, 0.6, undefined]);
    assert.deepEqual(rain.history.map((h) => [h.t, h.p]), [[U("2024-03-01T10:00:00Z"), 0.6], [U("2024-03-05T10:00:00Z"), 0.8]]);
    assert.equal(rain.resolvedAt, U("2024-03-10T12:00:00Z"));
    assert.equal(rain.created, stamp(U("2024-03-01T10:00:00Z")).slice(0, 10));
    const fm = app.fm("Forecasts/Rain.md");
    assert.deepEqual([fm.imported_from, fm.import_id, fm.resolution_source], ["Fatebook", "fatebook:2024-03-01 09:00:0|Rain?", "fatebook"]);
    const body = app.body("Forecasts/Rain.md");
    assert.match(body, /```forecast-chart\n```/);
    assert.match(body, /## Reasoning\nClouds\.\n/);
    assert.match(body, /## Log\n- .* · imported from Fatebook \(2 forecasts, resolved YES\)\n/);
  });

  it("writes void and open forecasts without a result, and open ones without a resolution", async () => {
    const app = new FakeApp();
    await importForecasts(app as never, "Forecasts", items());
    const snow = app.fm("Forecasts/Snow.md"), open = app.fm("Forecasts/Open soon.md");
    assert.deepEqual([snow.status, "result" in snow, typeof snow.resolved_at], ["void", false, "string"]);
    assert.equal(snow.resolved_at, stamp(U("2024-03-02T01:00:00Z"))); // no resolution time: the last forecast's
    assert.deepEqual([open.status, "result" in open, "resolved" in open, "resolution_source" in open], ["open", false, false, false]);
    assert.match(app.body("Forecasts/Snow.md"), /\(1 forecast, void\)/);
    assert.match(app.body("Forecasts/Open soon.md"), /## Reasoning\n- \n/);
  });

  it("skips what's already imported, so re-importing is safe", async () => {
    const app = new FakeApp();
    await importForecasts(app as never, "Forecasts", items());
    assert.deepEqual(await importForecasts(app as never, "Forecasts", items()), { created: 0, existing: 3 });
    const twice = items();
    assert.deepEqual(await importForecasts(new FakeApp() as never, "F", [...twice, ...twice]), { created: 3, existing: 3 });
  });

  it("writes no resolves date when there isn't one", async () => {
    const app = new FakeApp();
    await importForecasts(app as never, "F", parsePredictionBookJson(pbJson([pred({ deadline: null })])).forecasts);
    assert.ok(!("resolves" in app.fm("F/X will happen.md")));
  });

  it("gives same-titled questions their own notes", async () => {
    const app = new FakeApp();
    const two = parseFatebook(fb(fbRow({ qAt: "2024-01-01 00:00:0" }), fbRow({ qAt: "2024-02-01 00:00:0" }))).forecasts;
    await importForecasts(app as never, "F", two);
    assert.ok(app.files.has("F/Will it rain.md") && app.files.has("F/Will it rain (2).md"));
  });

  it("imported forecasts score like any other", async () => {
    const app = new FakeApp();
    await importForecasts(app as never, "Forecasts", items());
    const s = summarize(listForecasts(app as never), "latest");
    assert.deepEqual([s.resolved, s.voided, s.open, s.h2hN], [1, 1, 1, 0]);
    assert.ok(Math.abs(s.youAll! - 0.04) < 1e-9);
  });
});

// Fatebook multiple choice: one row per option forecast.
const T1 = "2024-03-01 10:00:0", T2 = "2024-03-05 10:00:0";
const mcRows = (opts: [string, string][], o: Parameters<typeof fbRow>[0] = {}) =>
  opts.map(([option, p]) => fbRow({ title: "Who wins?", at: T1, ...o, option, p }));
const one = (text: string, who?: string) => {
  const r = parseFatebook(text, who);
  assert.equal(r.forecasts.length, 1, JSON.stringify(r.skipped));
  return r.forecasts[0];
};
const pss = (f: { history: { ps?: number[] }[] }) => f.history.map((h) => h.ps!.map((p) => Math.round(p * 1e6) / 1e6));

describe("parseFatebook: multiple choice, exclusive", () => {
  it("makes one multiple-choice forecast, options in the order they first appear, history per moment", () => {
    const f = one(fb(
      ...mcRows([["Ann", "0.5"], ["Bo", "0.3"], ["Cy", "0.2"]]),
      ...mcRows([["Ann", "0.6"], ["Bo", "0.2"], ["Cy", "0.2"]], { at: T2 }),
    ));
    assert.deepEqual([f.question, f.options, f.status, f.winner], ["Who wins?", ["Ann", "Bo", "Cy"], "open", undefined]);
    assert.deepEqual(f.history.map((h) => h.t), [U("2024-03-01T10:00:00Z"), U("2024-03-05T10:00:00Z")]);
    assert.deepEqual(pss(f), [[0.5, 0.3, 0.2], [0.6, 0.2, 0.2]]);
    assert.deepEqual(f.history.map((h) => h.p), [0.5, 0.6]); // the most likely option
    assert.equal(f.id, "2024-03-01 09:00:0|Who wins?");
    assert.equal(f.resolves, "2024-04-01");
  });

  it("adds Other for what your options leave", () => {
    const f = one(fb(...mcRows([["Ann", "0.5"], ["Bo", "0.3"]])));
    assert.deepEqual(f.options, ["Ann", "Bo", "Other"]);
    assert.deepEqual(pss(f), [[0.5, 0.3, 0.2]]);
  });

  it("adds Other when it had a share at any moment, even if zero now", () => {
    const f = one(fb(...mcRows([["Ann", "0.5"], ["Bo", "0.3"]]), ...mcRows([["Ann", "0.6"], ["Bo", "0.4"]], { at: T2 })));
    assert.deepEqual(f.options, ["Ann", "Bo", "Other"]);
    assert.deepEqual(pss(f), [[0.5, 0.3, 0.2], [0.6, 0.4, 0]]);
  });

  it("names Other so it doesn't clash with an option of yours", () => {
    assert.deepEqual(one(fb(...mcRows([["other", "0.5"], ["Bo", "0.3"]]))).options, ["other", "Bo", "Other answer"]);
    assert.deepEqual(one(fb(...mcRows([["Other", "0.4"], ["Other answer", "0.3"], ["Bo", "0.1"]]))).options, ["Other", "Other answer", "Bo", "Any other answer"]);
  });

  it("adds Other to a single option, so there are two", () => {
    const f = one(fb(...mcRows([["Ann", "1"]])));
    assert.deepEqual([f.options, pss(f)], [["Ann", "Other"], [[1, 0]]]);
  });

  it("gives Other everything when every option is at 0%", () => {
    const f = one(fb(...mcRows([["Ann", "0"], ["Bo", "0"]])));
    assert.deepEqual([f.options, pss(f), f.history[0].p], [["Ann", "Bo", "Other"], [[0, 0, 1]], 1]);
  });

  it("treats a little over 100% as rounding, scaling back to 100%", () => {
    const f = one(fb(...mcRows([["Ann", "0.334"], ["Bo", "0.334"], ["Cy", "0.334"]])));
    assert.deepEqual(f.options, ["Ann", "Bo", "Cy"]);
    const s = f.history[0].ps!.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(s - 1) < 1e-9);
  });

  it("starts the history once every option has a forecast, carrying older ones forward", () => {
    const f = one(fb(
      fbRow({ title: "Who wins?", option: "Ann", p: "0.5", at: "2024-03-01 10:00:0" }),
      fbRow({ title: "Who wins?", option: "Bo", p: "0.3", at: "2024-03-02 10:00:0" }),
      fbRow({ title: "Who wins?", option: "Ann", p: "0.6", at: "2024-03-03 10:00:0" }),
    ));
    assert.deepEqual(f.history.map((h) => h.t), [U("2024-03-02T10:00:00Z"), U("2024-03-03T10:00:00Z")]);
    assert.deepEqual(pss(f), [[0.5, 0.3, 0.2], [0.6, 0.3, 0.1]]);
  });

  it("takes options changed within a minute as one update, whichever came first", () => {
    const before = mcRows([["Ann", "0.6"], ["Bo", "0.4"]]);
    const change = (option: string, p: string, at: string) => fbRow({ title: "Who wins?", option, p, at });
    const bo = one(fb(...before, change("Bo", "0.6", "2024-03-05 10:00:0"), change("Ann", "0.4", "2024-03-05 10:01:0")));
    const ann = one(fb(...before, change("Ann", "0.4", "2024-03-05 10:00:0"), change("Bo", "0.6", "2024-03-05 10:01:0")));
    for (const f of [bo, ann]) {
      assert.deepEqual([f.options, pss(f)], [["Ann", "Bo"], [[0.6, 0.4], [0.4, 0.6]]]);
      assert.deepEqual(f.history.map((h) => h.t), [U("2024-03-01T10:00:00Z"), U("2024-03-05T10:01:00Z")]);
    }
  });

  it("keeps changes over a minute apart as their own updates", () => {
    const f = one(fb(
      ...mcRows([["Ann", "0.6"], ["Bo", "0.4"]]),
      fbRow({ title: "Who wins?", option: "Ann", p: "0.4", at: "2024-03-05 10:00:0" }),
      fbRow({ title: "Who wins?", option: "Bo", p: "0.6", at: "2024-03-05 10:01:1" }),
    ));
    assert.deepEqual([f.options, pss(f)], [["Ann", "Bo", "Other"], [[0.6, 0.4, 0], [0.4, 0.4, 0.2], [0.4, 0.6, 0]]]);
  });

  it("keeps the later row when an option has two at the same moment", () => {
    assert.deepEqual(pss(one(fb(...mcRows([["Ann", "0.5"], ["Bo", "0.3"], ["Ann", "0.6"]])))), [[0.6, 0.3, 0.1]]);
  });

  it("names the winner, with the time it resolved", () => {
    const res = (w: string) => (o: string) => (o === w ? "YES" : "NO");
    const rows = (w: string) => (["Ann", "Bo", "Cy"] as const).map((o, i) =>
      fbRow({ title: "Who wins?", option: o, p: ["0.5", "0.3", "0.2"][i], res: res(w)(o), resAt: "2024-03-20 12:00:0" }));
    const f = one(fb(...rows("Bo")));
    assert.deepEqual([f.status, f.winner, f.options![f.winner!], f.resolvedAt], ["resolved", 1, "Bo", U("2024-03-20T12:00:00Z")]);
  });

  it("reads a winner you didn't forecast, from someone else's row, as Other", () => {
    const f = one(fb(
      ...mcRows([["Ann", "0.6"], ["Bo", "0.4"]], { res: "NO", resAt: "2024-03-20 12:00:0" }),
      fbRow({ title: "Who wins?", option: "Cy", by: "Zed", p: "0.9", res: "YES", resAt: "2024-03-20 12:00:0" }),
      fbRow({ title: "Who wins?", option: "Cy", by: "Zed", p: "0.9", at: T2, res: "YES", resAt: "2024-03-20 12:00:0" }),
      ...mcRows([["Ann", "0.6"], ["Bo", "0.4"]], { at: T2, res: "NO", resAt: "2024-03-20 12:00:0" }),
    ), "Ann");
    assert.deepEqual([f.status, f.options, f.winner], ["resolved", ["Ann", "Bo", "Other"], 2]);
    assert.deepEqual(pss(f), [[0.6, 0.4, 0], [0.6, 0.4, 0]]);
    assert.equal(f.resolvedAt, U("2024-03-20T12:00:00Z"));
  });

  it("reads every option NO as Other winning when the question was scored", () => {
    const f = one(fb(...mcRows([["Ann", "0.5"], ["Bo", "0.3"]], { res: "NO", resAt: "2024-03-20 12:00:0", brier: "0.42" })));
    assert.deepEqual([f.status, f.options![f.winner!]], ["resolved", "Other"]);
  });

  it("reads every option NO as void when it wasn't scored: Other and ambiguous look the same", () => {
    for (const brier of ["", "n/a", " "]) {
      const f = one(fb(...mcRows([["Ann", "0.5"], ["Bo", "0.3"]], { res: "NO", resAt: "2024-03-20 12:00:0", brier })));
      assert.deepEqual([f.status, f.winner, f.resolvedAt], ["void", undefined, U("2024-03-20T12:00:00Z")], brier);
    }
  });

  it("is void when any option says AMBIGUOUS", () => {
    const f = one(fb(...mcRows([["Ann", "0.5"], ["Bo", "0.5"]], { res: "AMBIGUOUS", resAt: "2024-03-20 12:00:0", brier: "0.1" })));
    assert.deepEqual([f.status, f.winner], ["void", undefined]);
  });

  it("stays open while some options are unresolved and none won", () => {
    const f = one(fb(fbRow({ title: "Who wins?", option: "Ann", p: "0.5", res: "NO" }), fbRow({ title: "Who wins?", option: "Bo", p: "0.5" })));
    assert.deepEqual([f.status, f.winner, f.resolvedAt], ["open", undefined, undefined]);
  });

  it("matches option names across rows ignoring case and surrounding spaces", () => {
    const f = one(fb(
      fbRow({ title: "Who wins?", option: " Ann ", p: "0.5" }), fbRow({ title: "Who wins?", option: "Bo", p: "0.5" }),
      fbRow({ title: "Who wins?", option: "ANN", by: "Zed", p: "0.5", res: "YES" }),
    ), "Ann");
    assert.deepEqual([f.options, f.status, f.winner], [["Ann", "Bo"], "resolved", 0]);
  });

  it("takes the topic and reasoning from the question", () => {
    const f = one(fb(...mcRows([["Ann", "0.5"], ["Bo", "0.5"]], { tags: "Sport; Chess", notes: "Ratings." })));
    assert.deepEqual([f.topic, f.notes], ["Sport", "Ratings."]);
  });

  it("keeps two multiple-choice questions with the same title apart, and apart from yes/no ones", () => {
    const r = parseFatebook(fb(
      ...mcRows([["Ann", "0.5"], ["Bo", "0.5"]], { qAt: "2024-01-01 00:00:0" }),
      ...mcRows([["Ann", "0.5"], ["Bo", "0.5"]], { qAt: "2024-02-01 00:00:0" }),
      fbRow({ title: "Rain?" }),
    ));
    assert.deepEqual(r.forecasts.map((f) => [f.question, !!f.options]), [["Who wins?", true], ["Who wins?", true], ["Rain?", false]]);
    assert.equal(new Set(r.forecasts.map((f) => f.id)).size, 3);
  });
});

describe("parseFatebook: multiple choice, not exclusive", () => {
  it("makes each option a yes/no question when forecasts add up past 100%", () => {
    const r = parseFatebook(fb(
      ...mcRows([["Rain", "0.7"], ["Wind", "0.6"]]),
      ...mcRows([["Rain", "0.8"], ["Wind", "0.5"]], { at: T2 }),
    ));
    assert.deepEqual(r.forecasts.map((f) => [f.question, f.id, f.options, f.history.map((h) => h.p), f.status]), [
      ["Who wins?: Rain", "2024-03-01 09:00:0|Who wins?|Rain", undefined, [0.7, 0.8], "open"],
      ["Who wins?: Wind", "2024-03-01 09:00:0|Who wins?|Wind", undefined, [0.6, 0.5], "open"],
    ]);
    assert.ok(r.forecasts.every((f) => f.history.every((h) => h.ps === undefined)));
  });

  it("goes by any moment adding up past 100%, not just the last", () => {
    const r = parseFatebook(fb(...mcRows([["Rain", "0.7"], ["Wind", "0.6"]]), ...mcRows([["Rain", "0.3"], ["Wind", "0.2"]], { at: T2 })));
    assert.equal(r.forecasts.length, 2);
  });

  it("makes each option a yes/no question when more than one resolved YES, each with its own result", () => {
    const r = parseFatebook(fb(
      fbRow({ title: "Who wins?", option: "Rain", p: "0.3", res: "YES", resAt: "2024-03-10 00:00:0" }),
      fbRow({ title: "Who wins?", option: "Wind", p: "0.3", res: "YES", resAt: "2024-03-11 00:00:0" }),
      fbRow({ title: "Who wins?", option: "Hail", p: "0.1", res: "NO", resAt: "2024-03-12 00:00:0" }),
      fbRow({ title: "Who wins?", option: "Snow", p: "0.1", res: "AMBIGUOUS", resAt: "2024-03-13 00:00:0" }),
      fbRow({ title: "Who wins?", option: "Fog", p: "0.1" }),
    ));
    assert.deepEqual(r.forecasts.map((f) => [f.question, f.status, f.result, f.resolvedAt]), [
      ["Who wins?: Rain", "resolved", "yes", U("2024-03-10T00:00:00Z")],
      ["Who wins?: Wind", "resolved", "yes", U("2024-03-11T00:00:00Z")],
      ["Who wins?: Hail", "resolved", "no", U("2024-03-12T00:00:00Z")],
      ["Who wins?: Snow", "void", undefined, U("2024-03-13T00:00:00Z")],
      ["Who wins?: Fog", "open", undefined, undefined],
    ]);
    assert.ok(!("result" in r.forecasts[3]) && !("resolvedAt" in r.forecasts[4]));
  });

  it("gives each option the question's topic, reasoning and resolve-by date", () => {
    const r = parseFatebook(fb(...mcRows([["Rain", "0.7"], ["Wind", "0.6"]], { tags: "Weather", notes: "Forecast says so.", resolveBy: "2024-05-01 00:00:0" })));
    assert.deepEqual(r.forecasts.map((f) => [f.topic, f.notes, f.resolves]), [["Weather", "Forecast says so.", "2024-05-01"], ["Weather", "Forecast says so.", "2024-05-01"]]);
  });
});

describe("parseFatebook: multiple choice left out", () => {
  it("leaves out more options than a forecast can have, Other included", () => {
    const eight = Array.from({ length: 8 }, (_, i) => [`O${i}`, "0.1"] as [string, string]);
    const r = parseFatebook(fb(...mcRows(eight)));
    assert.deepEqual([r.forecasts, r.skipped], [[], [{ reason: "multiple-choice questions with more than 8 options", n: 1 }]]);
    const exact = Array.from({ length: 8 }, (_, i) => [`O${i}`, "0.125"] as [string, string]);
    assert.deepEqual(one(fb(...mcRows(exact))).options!.length, 8); // no Other needed
  });

  it("keeps many options when they're not exclusive (each its own question)", () => {
    const ten = Array.from({ length: 10 }, (_, i) => [`O${i}`, "0.5"] as [string, string]);
    assert.equal(parseFatebook(fb(...mcRows(ten))).forecasts.length, 10);
  });

  it("leaves out two options of the same name", () => {
    const r = parseFatebook(fb(fbRow({ title: "Q", option: "Ann", p: "0.5" }), fbRow({ title: "Q", option: "ann", p: "0.3", at: T2 })));
    assert.deepEqual(r.skipped, [{ reason: "multiple-choice questions with two options of the same name", n: 1 }]);
  });

  it("leaves out a question with no readable option forecast", () => {
    const r = parseFatebook(fb(fbRow({ title: "Q", option: "Ann", p: "lots" }), fbRow({ title: "Q", option: "Bo", at: "never" })));
    assert.deepEqual([r.forecasts, r.skipped], [[], [{ reason: "questions with no readable forecast", n: 1 }]]);
  });

  it("leaves out a question mixing yes/no and option rows", () => {
    const r = parseFatebook(fb(fbRow({ title: "Q", option: "Ann", p: "0.5" }), fbRow({ title: "Q", p: "0.5", at: T2 })));
    assert.deepEqual(r.skipped, [{ reason: "questions with both yes/no and multiple-choice forecasts", n: 1 }]);
  });

  it("doesn't make a forecast for a question only others forecast", () => {
    const r = parseFatebook(fb(fbRow({ title: "Mine" }), fbRow({ title: "Theirs", option: "Ann", by: "Zed", p: "0.5" })), "Ann");
    assert.deepEqual(r.forecasts.map((f) => f.question), ["Mine"]);
    assert.deepEqual(r.skipped, [{ reason: "forecasts by other people", n: 1 }]);
  });

  it("imports only the chosen forecaster's numbers", () => {
    const text = fb(...mcRows([["Ann", "0.5"], ["Bo", "0.5"]], { by: "Me" }), ...mcRows([["Ann", "0.9"], ["Bo", "0.1"]], { by: "Zed" }));
    assert.deepEqual(pss(one(text, "Zed")), [[0.9, 0.1]]);
    assert.deepEqual(pss(one(text, "Me")), [[0.5, 0.5]]);
  });
});

describe("importForecasts: multiple choice", () => {
  const exclusive = (o: Parameters<typeof fbRow>[0] = {}) => parseFatebook(fb(
    ...mcRows([["Ann", "0.5"], ["Bo", "0.3"]], { tags: "Chess", notes: "Ratings.", ...o }),
    ...mcRows([["Ann", "0.6"], ["Bo", "0.2"]], { at: T2, ...o }),
  )).forecasts;

  it("writes a multiple-choice note that reads back with its options, history and winner", async () => {
    const app = new FakeApp();
    assert.deepEqual(await importForecasts(app as never, "F", exclusive({ res: "NO", resAt: "2024-03-20 12:00:0" }).map((f) => ({ ...f, status: "resolved" as const, winner: 1 }))), { created: 1, existing: 0 });
    const fm = app.fm("F/Who wins.md");
    assert.deepEqual([fm.options, fm.forecast, fm.forecast_initial, fm.result, fm.status], [["Ann", "Bo", "Other"], [0.6, 0.2, 0.2], [0.5, 0.3, 0.2], "Bo", "resolved"]);
    assert.deepEqual([fm.imported_from, fm.import_id, fm.resolution_source, fm.topic], ["Fatebook", "fatebook:2024-03-01 09:00:0|Who wins?", "fatebook", "Chess"]);
    const f = forecastForFile(app as never, new TFile("F/Who wins.md"))!;
    assert.deepEqual([f.options, f.probs, f.status, f.winner, f.resolvedAt], [["Ann", "Bo", "Other"], [0.6, 0.2, 0.2], "resolved", 1, U("2024-03-20T12:00:00Z")]);
    assert.deepEqual(f.history.map((h) => [h.t, h.ps]), [[U("2024-03-01T10:00:00Z"), [0.5, 0.3, 0.2]], [U("2024-03-05T10:00:00Z"), [0.6, 0.2, 0.2]]]);
    assert.equal(f.hasStoredHistory, true);
    assert.match(app.body("F/Who wins.md"), /## Reasoning\nRatings\.\n/);
    assert.match(app.body("F/Who wins.md"), /imported from Fatebook \(2 forecasts, resolved Bo\)/);
  });

  it("writes Other as the winner when it won", async () => {
    const app = new FakeApp();
    await importForecasts(app as never, "F", exclusive({ res: "NO", resAt: "2024-03-20 12:00:0", brier: "0.3" }));
    assert.deepEqual([app.fm("F/Who wins.md").result, forecastForFile(app as never, new TFile("F/Who wins.md"))!.winner], ["Other", 2]);
    assert.match(app.body("F/Who wins.md"), /resolved Other\)/);
  });

  it("writes an open one without a result or resolution, and a void one without a result", async () => {
    const app = new FakeApp();
    await importForecasts(app as never, "Open", exclusive());
    const open = app.fm("Open/Who wins.md");
    assert.deepEqual([open.status, "result" in open, "resolved" in open], ["open", false, false]);
    assert.match(app.body("Open/Who wins.md"), /\(2 forecasts, open\)/);
    const app2 = new FakeApp(); // the same question: a second import into one vault would skip it
    await importForecasts(app2 as never, "Void", exclusive({ res: "AMBIGUOUS", resAt: "2024-03-20 12:00:0" }));
    const v = app2.fm("Void/Who wins.md");
    assert.deepEqual([v.status, "result" in v, v.resolved], ["void", false, stamp(U("2024-03-20T12:00:00Z")).slice(0, 10)]); // a local date
    assert.equal(forecastForFile(app2 as never, new TFile("Void/Who wins.md"))!.status, "void");
  });

  it("rounds probabilities so each point still adds up to 100%", async () => {
    const app = new FakeApp();
    await importForecasts(app as never, "F", parseFatebook(fb(...mcRows([["A", "0.333333"], ["B", "0.333333"], ["C", "0.333334"]]))).forecasts);
    const fm = app.fm("F/Who wins.md");
    assert.equal((fm.forecast as number[]).reduce((a, b) => a + b, 0), 1);
    assert.ok((fm.forecast as number[]).every((p) => p === 0.3333 || p === 0.3334));
  });

  it("writes not-exclusive options as yes/no notes", async () => {
    const app = new FakeApp();
    const r = await importForecasts(app as never, "F", parseFatebook(fb(...mcRows([["Rain", "0.7"], ["Wind", "0.6"]], { res: "YES" }))).forecasts);
    assert.equal(r.created, 2);
    const rain = forecastForFile(app as never, new TFile("F/Who wins Rain.md"))!;
    assert.deepEqual([rain.question, rain.options, rain.forecast, rain.status, rain.result], ["Who wins?: Rain", undefined, 0.7, "resolved", "yes"]);
    assert.equal(app.fm("F/Who wins Wind.md").import_id, "fatebook:2024-03-01 09:00:0|Who wins?|Wind");
  });

  it("skips multiple-choice questions already imported", async () => {
    const app = new FakeApp();
    await importForecasts(app as never, "F", exclusive());
    assert.deepEqual(await importForecasts(app as never, "F", exclusive()), { created: 0, existing: 1 });
  });

  it("writes a yes/no note if the options don't fit every history point", async () => {
    const app = new FakeApp();
    const [f] = exclusive();
    await importForecasts(app as never, "F", [{ ...f, history: [{ t: f.history[0].t, p: 0.4 }] }]);
    const fm = app.fm("F/Who wins.md");
    assert.deepEqual(["options" in fm, fm.forecast], [false, 0.4]);
  });

  it("scores imported multiple-choice forecasts like any other", async () => {
    const app = new FakeApp();
    await importForecasts(app as never, "F", exclusive({ res: "NO", resAt: "2024-03-20 12:00:0", brier: "0.3" }));
    const s = summarize(listForecasts(app as never), "latest");
    assert.deepEqual([s.resolved, s.open], [1, 0]);
    // Other won: (0.6² + 0.2² + 0.8²) / 2 = 0.52 on the latest forecast (multiple-choice Brier, halved to 0..1).
    assert.ok(s.youAll !== undefined && Math.abs(s.youAll - 0.52) < 1e-9, String(s.youAll));
  });
});
