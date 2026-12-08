import { FakeApp } from "../helpers";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { load } from "js-yaml";
import { BASE_FILE, ensureBase, recreateBase } from "../../src/journal/bases";

type View = { type: string; name: string; filters?: { and: string[] }; order: string[]; sort?: { property: string; direction: string }[]; groupBy?: { property: string }; summaries?: Record<string, string> };
type Base = { filters: { and: string[] }; formulas: Record<string, string>; properties: Record<string, { displayName: string }>; views: View[] };

describe("forecasts base", () => {
  const base = load(BASE_FILE) as Base;

  it("is valid YAML that picks out forecast notes", () => {
    assert.deepEqual(base.filters, { and: ['type == "forecast"'] });
  });

  it("has the four views, each a table", () => {
    assert.deepEqual(base.views.map((v) => [v.type, v.name]), [["table", "Open"], ["table", "Due"], ["table", "Resolved"], ["table", "By topic"]]);
    const by = Object.fromEntries(base.views.map((v) => [v.name, v]));
    assert.deepEqual(by.Open.filters, { and: ['status == "open"'] });
    assert.deepEqual(by.Due.filters, { and: ['status == "open"', "resolves <= today()"] });
    assert.deepEqual(by.Resolved.filters, { and: ['status == "resolved"'] });
    assert.equal(by["By topic"].groupBy!.property, "topic");
    assert.deepEqual(by.Resolved.sort, [{ property: "resolved", direction: "DESC" }]);
    assert.deepEqual(by.Resolved.summaries, { "formula.your_brier": "Average", "formula.market_brier": "Average" });
  });

  it("only refers to formulas it defines", () => {
    const used = new Set<string>();
    for (const v of base.views) for (const k of [...v.order, ...Object.keys(v.summaries ?? {})]) if (k.startsWith("formula.")) used.add(k.slice(8));
    for (const f of Object.values(base.formulas)) for (const m of f.matchAll(/formula\.(\w+)/g)) used.add(m[1]);
    for (const k of Object.keys(base.properties)) if (k.startsWith("formula.")) used.add(k.slice(8));
    for (const name of used) assert.ok(name in base.formulas, `formula.${name} isn't defined`);
  });

  it("names every column it shows", () => {
    // Columns may name a note property bare ("resolves"), but its display name only applies under "note.resolves".
    const key = (k: string) => (/^(note|file|formula)\./.test(k) ? k : `note.${k}`);
    for (const v of base.views) for (const k of v.order) assert.ok(base.properties[key(k)]?.displayName, `${v.name}: ${k}`);
  });

  it("keys display names by note., file. or formula. (Obsidian ignores bare names there)", () => {
    for (const k of Object.keys(base.properties)) assert.match(k, /^(note|file|formula)\./, k);
  });

  it("shows a number forecast's points and answer instead of calling it multiple choice", () => {
    assert.match(base.formulas.you, /if\(kind == "number", quantiles\.join\(" \/ "\)/);
    assert.match(base.formulas.answer, /if\(kind == "number", if\(result_value\.isType\("number"\)/);
    // Date forecasts too, not "multiple choice".
    assert.match(base.formulas.you, /if\(kind == "date", quantiles\.join\(" \/ "\), "multiple choice"\)/);
    assert.match(base.formulas.answer, /if\(kind == "date", if\(result_date, result_date, result_range\.join\(" – "\)\), result\)/);
    assert.match(base.formulas.answer, /result_range\.join\(" – "\)\), result\)\)$/);
    const resolved = base.views.find((v) => v.name === "Resolved")!;
    assert.equal(resolved.order[1], "formula.answer");
  });

  it("scores yes/no forecasts only (multiple choice results aren't yes or no)", () => {
    assert.match(base.formulas.outcome, /result == "yes", 1, if\(result == "no", 0/);
    assert.match(base.formulas.your_brier, /forecast\.isType\("number"\)/);
  });
});

describe("ensureBase", () => {
  it("creates the base in the forecast folder, making the folder if needed", async () => {
    const app = new FakeApp();
    const r = await ensureBase(app as never, "Forecasts");
    assert.deepEqual([r.file.path, r.created], ["Forecasts/Forecasts.base", true]);
    assert.ok(app.folders.has("Forecasts"));
    assert.equal(app.files.get("Forecasts/Forecasts.base"), BASE_FILE);
  });

  it("opens an existing base without overwriting your edits", async () => {
    const app = new FakeApp();
    app.folders.add("F");
    app.files.set("F/Forecasts.base", "views: []\n");
    const r = await ensureBase(app as never, "F/");
    assert.deepEqual([r.file.path, r.created], ["F/Forecasts.base", false]);
    assert.equal(app.files.get("F/Forecasts.base"), "views: []\n");
  });

  it("works at the vault root", async () => {
    const app = new FakeApp();
    const r = await ensureBase(app as never, "");
    assert.equal(r.file.path, "Forecasts.base");
    assert.equal(app.folders.size, 0);
  });

  it("refuses when a folder has the base's name", async () => {
    const app = new FakeApp();
    app.folders.add("F/Forecasts.base");
    await assert.rejects(ensureBase(app as never, "F"), /isn't a file/);
  });
});

describe("recreateBase", () => {
  it("keeps your old base beside the new one", async () => {
    const app = new FakeApp();
    app.folders.add("F");
    app.files.set("F/Forecasts.base", "views: []\n");
    const r = await recreateBase(app as never, "F");
    assert.equal(r.kept, "F/Forecasts (old).base");
    assert.equal(app.files.get("F/Forecasts (old).base"), "views: []\n");
    assert.equal(app.files.get("F/Forecasts.base"), BASE_FILE);
    app.files.set("F/Forecasts.base", "mine\n");
    const again = await recreateBase(app as never, "F");
    assert.equal(again.kept, "F/Forecasts (old 2).base");
    assert.equal(app.files.get("F/Forecasts (old 2).base"), "mine\n");
  });

  it("just creates one when there's none, and refuses a folder in the way", async () => {
    const app = new FakeApp();
    const r = await recreateBase(app as never, "G");
    assert.equal(r.kept, undefined);
    assert.equal(r.file.path, "G/Forecasts.base");
    app.folders.add("H/Forecasts.base");
    await assert.rejects(recreateBase(app as never, "H"), /isn't a file/);
  });
});
