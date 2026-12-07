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
const fbRow = (o: Partial<Record<"title" | "option" | "by" | "p" | "at" | "qAt" | "resolveBy" | "res" | "resAt" | "notes" | "tags", string>>) => {
  const q = (s = "") => `"${s.replace(/"/g, '""')}"`;
  return [q(o.title ?? "Will it rain?"), q(o.option), q(o.by ?? "Ann"), o.p ?? "0.7", q(o.at ?? "2024-03-01 10:00:0"), q("Ann"), q(o.qAt ?? "2024-03-01 09:00:0"),
    q(o.resolveBy ?? "2024-04-01 00:00:0"), q(o.res ?? ""), q(o.resAt ?? ""), "", "", q(o.notes), q(""), "false", q(""), q(o.tags)].join(",");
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

  it("skips multiple-choice forecasts and unreadable rows, saying why", () => {
    const r = parseFatebook(fb(
      fbRow({ title: "MC", option: "Red" }), fbRow({ title: "MC", option: "Blue" }),
      fbRow({ title: "Bad p", p: "1.5" }), fbRow({ title: "Bad p", p: "lots" }), fbRow({ title: "Bad date", at: "yesterday" }),
      fbRow({ title: "Fine" }),
    ));
    assert.deepEqual(r.forecasts.map((f) => f.question), ["Fine"]);
    assert.deepEqual(r.skipped, [{ reason: "multiple-choice forecasts (not supported)", n: 2 }, { reason: "questions with no readable forecast", n: 2 }]);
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
    const r = parseFatebook(fb(fbRow({ title: "A", res: "YES" }), fbRow({ title: "B", res: "AMBIGUOUS" }), fbRow({ title: "C" }), fbRow({ title: "D", option: "x" }), fbRow({ by: "Bo" })));
    assert.equal(describeImport(r), "3 yes/no questions (1 resolved, 1 void, 1 open) in this Fatebook CSV. Left out: 1 multiple-choice forecasts (not supported), 1 forecasts by other people.");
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
