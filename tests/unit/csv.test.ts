import { FakeApp, forecast } from "../helpers";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { csvCell, csvObjects, parseCsv, toCsv } from "../../src/journal/csv";
import { FORECAST_COLUMNS, HISTORY_COLUMNS, exportCsv, forecastTable, historyTable } from "../../src/journal/export";
import { today } from "../../src/journal/schema";

describe("csvCell", () => {
  it("leaves plain values alone", () => {
    assert.deepEqual(["abc", 0.35, 12, true, "", "a b"].map(csvCell), ["abc", "0.35", "12", "true", "", "a b"]);
  });
  it("writes nothing for missing and non-finite values", () => {
    assert.deepEqual([undefined, null, NaN, Infinity].map(csvCell), ["", "", "", ""]);
  });
  it("quotes commas, quotes and line breaks, doubling quotes", () => {
    assert.equal(csvCell("a,b"), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell("two\nlines"), '"two\nlines"');
    assert.equal(csvCell("cr\rhere"), '"cr\rhere"');
  });
  it("defuses text that a spreadsheet would run as a formula", () => {
    assert.deepEqual(["=1+1", "+cmd", "-x", "@SUM(A1)", "\tx"].map(csvCell), ["'=1+1", "'+cmd", "'-x", "'@SUM(A1)", "'\tx"]);
    assert.equal(csvCell("=a,b"), `"'=a,b"`);
  });
  it("doesn't touch negative numbers", () => {
    assert.deepEqual([-0.5, "-0.5", "-3"].map(csvCell), ["-0.5", "-0.5", "-3"]);
  });
});

describe("parseCsv", () => {
  it("reads simple rows with LF or CRLF endings, with or without a final newline", () => {
    for (const t of ["a,b\n1,2\n", "a,b\r\n1,2\r\n", "a,b\n1,2", "a,b\r1,2"]) assert.deepEqual(parseCsv(t), [["a", "b"], ["1", "2"]], JSON.stringify(t));
  });
  it("reads quoted fields with commas, doubled quotes and line breaks", () => {
    assert.deepEqual(parseCsv('"a,b","say ""hi""","two\r\nlines"\n'), [["a,b", 'say "hi"', "two\r\nlines"]]);
  });
  it("keeps empty fields, including trailing ones and quoted empties", () => {
    assert.deepEqual(parseCsv("a,,c,\n"), [["a", "", "c", ""]]);
    assert.deepEqual(parseCsv('""\n'), [[""]]);
    assert.deepEqual(parseCsv('x\n""'), [["x"], [""]]);
  });
  it("skips blank lines and a byte-order mark", () => {
    assert.deepEqual(parseCsv("\uFEFFa\n\n\nb\n\r\n"), [["a"], ["b"]]);
    assert.deepEqual(parseCsv(""), []);
  });
  it("treats a quote inside an unquoted field as text", () => assert.deepEqual(parseCsv('5" pipe,x\n'), [['5" pipe', "x"]]));
  it("tolerates an unterminated quote by reading to the end", () => assert.deepEqual(parseCsv('"abc,def'), [["abc,def"]]));
  it("strips the apostrophe that defused a formula, but no other", () => {
    assert.deepEqual(parseCsv("'=1+1,'-x,'hello,',''\n"), [["=1+1", "-x", "'hello", "'", "''"]]);
  });
  it("round-trips anything toCsv writes", () => {
    const rows = [["q", "p"], ['He said "no", then left', 0.35], ["=SUM(A1)", -0.5], ["multi\nline", ""], ["  spaced  ", "'quoted'"]];
    assert.deepEqual(parseCsv(toCsv(rows)), rows.map((r) => r.map(String)));
  });
});

describe("csvObjects", () => {
  it("keys rows by trimmed, lower-cased headers and trims values", () => {
    assert.deepEqual(csvObjects(" Question ,P\nWill it? , 30% \n"), [{ question: "Will it?", p: "30%" }]);
  });
  it("fills missing cells with empty strings and ignores extra ones", () => {
    assert.deepEqual(csvObjects("a,b\n1\n1,2,3\n"), [{ a: "1", b: "" }, { a: "1", b: "2" }]);
  });
  it("is empty without a header", () => assert.deepEqual(csvObjects(""), []));
});

describe("CSV export", () => {
  const open = forecast({
    question: 'Will "X", happen?', forecast: 0.3, market_p: 0.4, forecast_initial: 0.25, market_p_initial: 0.35, market: "kalshi:KXA", created: "2026-12-02",
    resolves: "2027-01-01", topic: "Tech", history: ["2026-12-02 10:00 · me 25% · mkt 35%", "2026-12-03 10:00 · me 30% · mkt 40%"],
  }, "F/open.md");
  const done = forecast({
    question: "Done?", forecast: 0.8, result: "yes", resolved: "2026-12-05", resolved_at: "2026-12-05 10:00", created: "2026-12-01",
    history: ["2026-12-01 10:00 · me 80%"], exclude_from_stats: true,
  }, "F/done.md");
  const undated = forecast({ question: "Undated", forecast: 0.5, market: "polymarket:slug", outcome: "No" }, "F/undated.md");

  it("has a header row and one row per forecast, oldest first", () => {
    const t = forecastTable([open, undated, done], "time");
    assert.deepEqual(t[0], [...FORECAST_COLUMNS]);
    assert.deepEqual(t.slice(1).map((r) => r[0]), ["Undated", "Done?", 'Will "X", happen?']); // no created date sorts first
    for (const r of t) assert.equal(r.length, FORECAST_COLUMNS.length);
  });

  it("writes every field, scores only once resolved, and flags exclusions", () => {
    const row = (q: string) => Object.fromEntries(FORECAST_COLUMNS.map((c, i) => [c, forecastTable([open, done, undated], "latest").find((r) => r[0] === q)![i]]));
    assert.deepEqual(row('Will "X", happen?'), {
      question: 'Will "X", happen?', file: "F/open.md", topic: "Tech", options: undefined, market: "kalshi:KXA", outcome: undefined, status: "open", result: undefined,
      created: "2026-12-02", resolves: "2027-01-01", resolved: undefined, forecast: 0.3, market_p: 0.4, forecast_initial: 0.25, market_p_initial: 0.35,
      updates: 2, your_brier: undefined, market_brier: undefined, your_log_score: undefined, market_log_score: undefined, excluded: "", blind: "",
      linked_at: undefined, your_brier_vs_market: undefined, your_log_score_vs_market: undefined,
    });
    assert.equal(Object.fromEntries(FORECAST_COLUMNS.map((c, i) => [c, forecastTable([forecast({ forecast: 0.3, blind: true })], "time")[1][i]])).blind, "yes");
    const d = row("Done?");
    assert.deepEqual([d.status, d.result, d.resolved, d.your_brier, d.market_brier, d.excluded], ["resolved", "yes", "2026-12-05", 0.04, undefined, "yes"]);
    assert.equal(d.your_log_score, 0.2231);
    const u = row("Undated");
    assert.deepEqual([u.market, u.outcome, u.updates], ["polymarket:slug", "No", 0]);
  });

  it("orders forecasts made the same day by file path", () => {
    const a = forecast({ question: "A", forecast: 0.5, created: "2026-12-01" }, "F/b.md"), b = forecast({ question: "B", forecast: 0.5, created: "2026-12-01" }, "F/a.md");
    assert.deepEqual(forecastTable([a, b], "time").slice(1).map((r) => r[1]), ["F/a.md", "F/b.md"]);
  });

  it("uses the scoring mode for scores", () => {
    const f = forecast({ question: "Q", forecast: 0.9, result: "yes", resolved_at: "2026-12-05 00:00", history: ["2026-12-01 00:00 · me 50%", "2026-12-04 00:00 · me 90%"] });
    const col = FORECAST_COLUMNS.indexOf("your_brier");
    assert.equal(forecastTable([f], "latest")[1][col], 0.01);
    assert.equal(forecastTable([f], "time")[1][col], 0.19); // (3 days × 0.25 + 1 day × 0.01) / 4
  });

  it("lists every dated history entry, one per row", () => {
    const t = historyTable([open, done, undated]);
    assert.deepEqual(t, [[...HISTORY_COLUMNS],
      ["Done?", "F/done.md", "2026-12-01 10:00", 0.8, undefined],
      ['Will "X", happen?', "F/open.md", "2026-12-02 10:00", 0.25, 0.35],
      ['Will "X", happen?', "F/open.md", "2026-12-03 10:00", 0.3, 0.4]]);
  });

  it("is just the headers with nothing to export", () => {
    assert.deepEqual(forecastTable([], "time"), [[...FORECAST_COLUMNS]]);
    assert.deepEqual(historyTable([]), [[...HISTORY_COLUMNS]]);
  });

  it("writes both files into the folder, creating it, and overwrites a same-day export", async () => {
    const app = new FakeApp();
    const paths = await exportCsv(app as never, "Out/Sub", [open], "time");
    assert.deepEqual(paths, [`Out/Sub/Forecast export ${today()}.csv`, `Out/Sub/Forecast export ${today()} history.csv`]);
    assert.ok(app.folders.has("Out/Sub"));
    const rows = parseCsv(app.files.get(paths[0])!);
    assert.equal(rows[1][0], 'Will "X", happen?');
    assert.equal(parseCsv(app.files.get(paths[1])!).length, 3);
    await exportCsv(app as never, "Out/Sub", [open, done], "time");
    assert.equal(parseCsv(app.files.get(paths[0])!).length, 3);
    assert.equal(app.writes.filter((w) => w.startsWith("process")).length, 2);
  });

  it("writes to the vault root when the folder is empty", async () => {
    const app = new FakeApp();
    const [p] = await exportCsv(app as never, "", [], "time");
    assert.equal(p, `Forecast export ${today()}.csv`);
    assert.equal(app.files.get(p), FORECAST_COLUMNS.join(",") + "\r\n");
  });
});
