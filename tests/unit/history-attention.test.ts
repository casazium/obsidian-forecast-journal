import { at, forecast } from "../helpers";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatPoint, parseHistory, parseLog, parsePoint, parseStamp, stamp, synthesizeHistory } from "../../src/journal/history";
import { needsAttention, type AttentionSettings } from "../../src/journal/attention";

describe("stamps", () => {
  it("round-trip at minute precision", () => {
    const t = at("2026-12-06 11:04");
    assert.equal(stamp(t), "2026-12-06 11:04");
    assert.equal(parseStamp(stamp(t)), t);
  });
  it("accept a date alone, a T separator and trailing text", () => {
    assert.equal(parseStamp("2026-12-06"), at("2026-12-06 00:00"));
    assert.equal(parseStamp("2026-12-06T11:04"), at("2026-12-06 11:04"));
    assert.equal(parseStamp(" 2026-12-06 11:04:59Z "), at("2026-12-06 11:04"));
  });
  for (const s of ["", "yesterday", "06/12/2026", "2026-1-6", "2026-12"]) {
    it(`reject ${JSON.stringify(s)}`, () => assert.equal(parseStamp(s), undefined));
  }
  it("pad single-digit fields", () => assert.equal(stamp(new Date(2027, 0, 2, 3, 4).getTime()), "2027-01-02 03:04"));
});

describe("history points", () => {
  const t = at("2026-12-06 11:04");
  it("format with and without a market price", () => {
    assert.equal(formatPoint({ t, p: 0.33, m: 0.4105 }), "2026-12-06 11:04 · me 33% · mkt 41.05%");
    assert.equal(formatPoint({ t, p: 0.05 }), "2026-12-06 11:04 · me 5%");
    assert.equal(formatPoint({ t, p: 0.123456 }), "2026-12-06 11:04 · me 12.35%");
  });
  it("round-trip", () => {
    for (const pt of [{ t, p: 0.33, m: 0.4105 }, { t, p: 0.05 }, { t, p: 0, m: 1 }, { t, p: 1 }]) assert.deepEqual(parsePoint(formatPoint(pt)), pt);
  });
  it("tolerate spacing differences", () => assert.deepEqual(parsePoint("2026-12-06 11:04·me 33%·mkt 41%"), { t, p: 0.33, m: 0.41 }));
  it("drop an impossible market price but keep the point", () => assert.deepEqual(parsePoint("2026-12-06 11:04 · me 33% · mkt 141%"), { t, p: 0.33 }));
  for (const v of ["yesterday · me 5%", "2026-12-06 11:04 · me 150%", "2026-12-06 11:04 · you 5%", "2026-12-06 · me 5%", "", 42, null, { t: 1 }]) {
    it(`reject ${JSON.stringify(v)}`, () => assert.equal(parsePoint(v), undefined));
  }
  it("parseHistory keeps the valid points, sorted", () => {
    const h = parseHistory(["2026-12-02 10:00 · me 30%", "garbage", 7, "2026-12-01 10:00 · me 50%"]);
    assert.deepEqual(h.map((x) => x.p), [0.5, 0.3]);
  });
  it("parseHistory needs a list", () => {
    assert.deepEqual(parseHistory("2026-12-01 10:00 · me 50%"), []);
    assert.deepEqual(parseHistory(undefined), []);
  });
});

describe("Log parsing and history reconstruction", () => {
  const log = [
    "## Log",
    "- 2026-12-01 10:00 · created · me 40.0% · market 50.0%",
    "- 2026-12-03 10:00 · updated · me 30.0% — new poll",
    "  - 2026-12-02 10:00 · updated · me 35.0%",
    "- 2026-12-04 10:00 · resolved YES (manual)",
    "- 2026-12-05 · updated · me 1%",
    "",
  ].join("\n");

  it("reads created/updated lines (indented too) and ignores the rest", () =>
    assert.deepEqual(parseLog(log).map((h) => [h.p, h.m]), [[0.4, 0.5], [0.35, undefined], [0.3, undefined]]));
  it("reads CRLF logs", () => assert.equal(parseLog(log.replace(/\n/g, "\r\n")).length, 3));
  it("finds nothing in an empty or foreign note", () => {
    assert.deepEqual(parseLog(""), []);
    assert.deepEqual(parseLog("- 2026-12-01 10:00 · something · me 40%"), []);
  });

  it("patches the log's rounded ends with the exact frontmatter values", () =>
    assert.deepEqual(
      synthesizeHistory({ forecast: 0.305, forecastInitial: 0.4012, marketPInitial: 0.5 }, log).map((h) => [h.p, h.m]),
      [[0.4012, 0.5], [0.35, undefined], [0.305, undefined]],
    ));
  it("keeps the latest market price from frontmatter", () =>
    assert.equal(synthesizeHistory({ forecast: 0.3, marketP: 0.45 }, log).at(-1)!.m, 0.45));
  it("builds first and latest points from created/updated when there's no log", () =>
    assert.deepEqual(
      synthesizeHistory({ created: "2026-12-01", updated: "2026-12-05 08:00", forecast: 0.3, marketP: 0.2, forecastInitial: 0.5, marketPInitial: 0.4 }),
      [{ t: at("2026-12-01 00:00"), p: 0.5, m: 0.4 }, { t: at("2026-12-05 08:00"), p: 0.3, m: 0.2 }],
    ));
  it("collapses to one point when nothing changed", () =>
    assert.equal(synthesizeHistory({ created: "2026-12-01", updated: "2026-12-05 08:00", forecast: 0.3, forecastInitial: 0.3 }).length, 1));
  it("uses updated when created is missing, and vice versa", () => {
    assert.deepEqual(synthesizeHistory({ updated: "2026-12-05 08:00", forecast: 0.3 }), [{ t: at("2026-12-05 08:00"), p: 0.3 }]);
    assert.deepEqual(synthesizeHistory({ created: "2026-12-01", forecast: 0.3 }), [{ t: at("2026-12-01 00:00"), p: 0.3 }]);
  });
  it("gives up without any dates", () => assert.deepEqual(synthesizeHistory({ forecast: 0.3 }), []));
  it("keeps the later point if updated is before created", () =>
    assert.deepEqual(synthesizeHistory({ created: "2026-12-05", updated: "2026-12-01 08:00", forecast: 0.3, forecastInitial: 0.5 }),
      [{ t: at("2026-12-05 00:00"), p: 0.5 }]));
});

describe("needsAttention", () => {
  const now = new Date(2026, 11, 6, 12, 0); // 2026-12-06 12:00 local
  const S: AttentionSettings = { dueSoonDays: 7, staleDays: 30, driftPoints: 10 };
  const fresh = ["2026-12-05 10:00 · me 30% · mkt 40%"];
  const open = (path: string, extra: Record<string, unknown> = {}) =>
    forecast({ question: path, forecast: 0.3, history: fresh, resolves: "2027-06-01", ...extra }, path);
  const run = (fs: ReturnType<typeof open>[], obs = {}, snoozed = {}, s = S) => needsAttention(fs, obs, snoozed, s, now);
  const kinds = (fs: ReturnType<typeof open>[], obs = {}, snoozed = {}, s = S) => run(fs, obs, snoozed, s).map((a) => [a.f.path, a.reasons.map((r) => r.kind)]);
  const seen = (p: number, msAgo = 1000) => ({ p, at: now.getTime() - msAgo });

  it("is empty when nothing needs a look", () => assert.deepEqual(run([open("fine")], { fine: seen(0.45) }), []));
  it("ignores resolved and void forecasts, even overdue ones", () =>
    assert.deepEqual(run([open("r", { result: "no", resolves: "2026-01-01" }), open("v", { status: "void", resolves: "2026-01-01" })]), []));

  it("flags overdue (past the date) but not due today as overdue", () => {
    assert.deepEqual(kinds([open("o", { resolves: "2026-12-05" })]), [["o", ["overdue"]]]);
    const today = run([open("t", { resolves: "2026-12-06" })]);
    assert.deepEqual(today.map((a) => a.reasons.map((r) => [r.kind, r.text])), [[["due-soon", "Resolves today"]]]);
  });
  it("flags due soon up to and including the threshold", () => {
    assert.equal(run([open("a", { resolves: "2026-12-07" })])[0].reasons[0].text, "Resolves in 1 day");
    assert.equal(run([open("a", { resolves: "2026-12-13" })])[0].reasons[0].text, "Resolves in 7 days");
    assert.deepEqual(run([open("a", { resolves: "2026-12-14" })]), []);
    assert.deepEqual(kinds([open("a", { resolves: "2026-12-06" })], {}, {}, { ...S, dueSoonDays: 0 }), [["a", ["due-soon"]]]);
  });
  it("needs a resolve date for date reminders", () => assert.deepEqual(run([open("n", { resolves: undefined })]), []));

  it("flags a market move at or beyond the threshold, either way", () => {
    const up = run([open("d")], { d: seen(0.5) });
    assert.equal(up[0].reasons[0].kind, "drift");
    assert.match(up[0].reasons[0].text, /^Market moved up 10 pts since your last forecast \(40% → 50%; you're at 30%\)$/);
    assert.match(run([open("d")], { d: seen(0.25) })[0].reasons[0].text, /moved down 15 pts/);
    assert.deepEqual(run([open("d")], { d: seen(0.49) }), []);
  });
  it("ignores observations older than the last forecast", () =>
    assert.deepEqual(run([open("d")], { d: { p: 0.9, at: at("2026-12-04 10:00") } }), []));
  it("can't judge drift without a market price on the last forecast", () =>
    assert.deepEqual(run([open("d", { history: ["2026-12-05 10:00 · me 30%"] })], { d: seen(0.9) }), []));

  it("flags stale forecasts by the last update, in whole days", () => {
    const stale = open("s", { history: ["2026-11-06 12:00 · me 30% · mkt 40%"] });
    assert.deepEqual(run([stale]).map((a) => a.reasons[0].text), ["Not updated in 30 days"]);
    assert.deepEqual(run([open("s", { history: ["2026-11-06 12:01 · me 30% · mkt 40%"] })]), []);
    assert.deepEqual(run([stale], {}, {}, { ...S, staleDays: 31 }), []);
  });
  it("doesn't call a forecast with no dated history stale", () =>
    assert.deepEqual(run([forecast({ forecast: 0.3, resolves: "2027-06-01" }, "nodate")]), []));
  it("uses singular wording for one day", () =>
    assert.equal(run([open("s", { history: ["2026-12-05 11:00 · me 30% · mkt 40%"] })], {}, {}, { ...S, staleDays: 1 })[0].reasons[0].text, "Not updated in 1 day"));

  it("orders reasons within an item and items by their top reason, then date", () => {
    const fs = [
      open("stale", { history: ["2026-10-01 10:00 · me 30% · mkt 40%"] }),
      open("soon2", { resolves: "2026-12-12" }),
      open("soon1", { resolves: "2026-12-08" }),
      open("drift"),
      open("all", { resolves: "2026-12-01", history: ["2026-10-01 10:00 · me 30% · mkt 40%"] }),
    ];
    assert.deepEqual(kinds(fs, { drift: seen(0.6), all: seen(0.6) }), [
      ["all", ["overdue", "drift", "stale"]],
      ["drift", ["drift"]],
      ["soon1", ["due-soon"]],
      ["soon2", ["due-soon"]],
      ["stale", ["stale"]],
    ]);
  });

  it("snoozing silences everything but overdue, until the snooze date", () => {
    const fs = [open("o", { resolves: "2026-12-01" }), open("d"), open("s", { resolves: "2026-12-08" })];
    const obs = { d: seen(0.9), o: seen(0.9) };
    const until = { o: "2026-12-20", d: "2026-12-20", s: "2026-12-20" };
    assert.deepEqual(kinds(fs, obs, until), [["o", ["overdue"]]]);
    assert.deepEqual(kinds(fs, obs, { d: "2026-12-06" }).map((x) => x[0]), ["o", "d", "s"]); // snooze ends today
    assert.deepEqual(kinds(fs, obs, { d: "2026-12-07" }).map((x) => x[0]), ["o", "s"]);
  });

  it("lists items without a resolve date after dated ones of the same kind", () => {
    const old = ["2026-10-01 10:00 · me 30% · mkt 40%"];
    assert.deepEqual(run([open("undated", { resolves: undefined, history: old }), open("dated", { history: old })]).map((a) => a.f.path), ["dated", "undated"]);
    assert.deepEqual(run([open("dated", { history: old }), open("undated", { resolves: undefined, history: old })]).map((a) => a.f.path), ["dated", "undated"]);
  });

  it("defaults now to the current time", () => assert.deepEqual(needsAttention([], {}, {}, S), []));
});
