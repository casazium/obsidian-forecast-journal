import { FakeApp } from "../helpers";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dayOf } from "../../src/journal/dates";
import { exportCsv } from "../../src/journal/export";
import { parseCsv } from "../../src/journal/csv";
import { stamp } from "../../src/journal/history";
import { PracticeRecord } from "../../src/journal/practice";
import {
  PRACTICE_COLUMNS, RANGE_PRACTICE_COLUMNS, practiceTable, rangePracticeTable, rangeRows, readablePractice, verdictOf, yesNoRows,
} from "../../src/journal/practice-history";
import { RangePracticeRecord, readableRangeRecord, scoreRangePractice } from "../../src/journal/practice-ranges";

const DAY = 86_400_000;
const D = (iso: string) => dayOf(iso)!;
const near = (a: number | undefined, b: number, eps = 1e-9) => assert.ok(a !== undefined && Math.abs(a - b) < eps, `${a} ≈ ${b}`);
const T = (s: string) => new Date(s).getTime();

const YN = (over: Partial<PracticeRecord> = {}): PracticeRecord => ({
  id: "manifold:a", question: "Will A happen?", url: "https://manifold.markets/x/a", p: 0.7, marketP: 0.6, yes: true, at: T("2026-12-01T10:00:00"), ...over,
});

// CPI: you 0.1 / 0.3 / 0.5, the answer 0.3, and the market's reading then.
const NUM: RangePracticeRecord = {
  id: "kalshi:KXCPI-26OCT", title: "CPI in Oct 2026", kind: "number", unit: "%", step: 0.1, asOf: T("2026-11-05T12:00:00Z"), qs: [0.1, 0.3, 0.5],
  result: { value: 0.3 }, mkt: { edges: [0.15, 0.25, 0.35, 0.45], cum: [0.09, 0.39, 0.79, 0.94] }, at: T("2026-12-02T09:00:00"),
};
// A date ladder known only as "sometime in April", with a market whose top runs past its last deadline.
const DATE: RangePracticeRecord = {
  id: "polymarket:x-by", title: "X by...?", url: "https://polymarket.com/event/x-by", kind: "date", unit: "", step: 1, asOf: D("2026-03-25") * DAY + DAY / 2,
  qs: [D("2026-03-28"), D("2026-04-20"), D("2026-08-01")], result: { lo: D("2026-04-01"), hi: D("2026-04-30") },
  mkt: { edges: [D("2026-03-31") + 0.5, D("2026-04-30") + 0.5, D("2026-06-30") + 0.5], cum: [0.1, 0.4, 0.7], lo: D("2026-03-24") - 0.5, openTop: true },
  at: T("2026-12-03T09:00:00"),
};

describe("verdictOf", () => {
  it("says who scored lower, a tie within rounding, or nothing without both", () => {
    assert.equal(verdictOf(0.1, 0.2), "you");
    assert.equal(verdictOf(0.2, 0.1), "market");
    assert.equal(verdictOf(0.1, 0.1 + 1e-12), "tie");
    assert.equal(verdictOf(0, 0), "tie");
    assert.equal(verdictOf(undefined, 0.1), undefined);
    assert.equal(verdictOf(0.1, undefined), undefined);
  });
});

describe("yes/no practice rows", () => {
  it("reads a record's Brier scores and who did better", () => {
    const [r] = yesNoRows([YN()]);
    near(r.you, 0.09);
    near(r.market, 0.16);
    assert.equal(r.verdict, "you");
    const [lost] = yesNoRows([YN({ p: 0.2 })]);
    assert.equal(lost.verdict, "market");
    const [tie] = yesNoRows([YN({ p: 0.6 })]);
    assert.equal(tie.verdict, "tie");
  });

  it("has no market score or verdict without the market's price", () => {
    const [r] = yesNoRows([YN({ marketP: undefined })]);
    assert.equal(r.market, undefined);
    assert.equal(r.verdict, undefined);
    assert.ok(!("market" in r) && !("verdict" in r));
  });

  it("scores NO outcomes and the 0 and 1 ends", () => {
    const rows = yesNoRows([YN({ id: "a", p: 0, marketP: 1, yes: false, at: 2 }), YN({ id: "b", p: 1, marketP: 0, yes: false, at: 1 })]);
    assert.deepEqual(rows.map((r) => [r.you, r.market, r.verdict]), [[0, 1, "you"], [1, 0, "market"]]);
  });

  it("lists the newest first, with an unknown time last", () => {
    const rows = yesNoRows([YN({ id: "old", at: 1 }), YN({ id: "none", at: NaN }), YN({ id: "new", at: 3 }), YN({ id: "mid", at: 2 })]);
    assert.deepEqual(rows.map((r) => r.record.id), ["new", "mid", "old", "none"]);
    const odd = yesNoRows([YN({ id: "text", at: "yesterday" as unknown as number }), YN({ id: "t", at: 5 }), YN({ id: "missing", at: undefined as unknown as number })]);
    assert.equal(odd[0].record.id, "t");
  });

  it("reads a hand-edited null market price as none", () => {
    const r = YN({ marketP: null as unknown as number });
    assert.equal(readablePractice(r), true);
    const [row] = yesNoRows([r]);
    assert.ok(!("market" in row) && !("verdict" in row));
    assert.equal(practiceTable([r])[1][4], undefined);
  });

  it("leaves out records it can't read", () => {
    const bad = [
      YN({ p: NaN }), YN({ p: -0.1 }), YN({ p: 1.1 }), YN({ p: "0.5" as unknown as number }),
      YN({ yes: "yes" as unknown as boolean }), YN({ yes: undefined as unknown as boolean }),
      YN({ marketP: 2 }), YN({ marketP: NaN }), YN({ marketP: "0.4" as unknown as number }),
    ];
    for (const r of bad) assert.equal(readablePractice(r), false, JSON.stringify(r));
    assert.deepEqual(yesNoRows([...bad, YN({ id: "ok" })]).map((r) => r.record.id), ["ok"]);
    assert.deepEqual(yesNoRows([]), []);
  });
});

describe("number and date practice rows", () => {
  it("words a number answer as the reveal does, with the market's reading and the score", () => {
    const [r] = rangeRows([NUM]);
    assert.equal(r.yours, "0.1 – 0.5% (median 0.3%)");
    assert.equal(r.answer, "0.3%");
    assert.match(r.market!, /^median 0\.\d+%, 80% range .* to .*%$/);
    assert.deepEqual([r.in80, r.in50], [true, true]);
    const sc = scoreRangePractice(NUM);
    near(r.you, sc.you!);
    near(r.marketScore, sc.market!);
    near(r.pit, sc.pit!);
    assert.equal(r.verdict, sc.you! < sc.market! ? "you" : "market");
    assert.equal(r.url, "https://kalshi.com/markets/kxcpi/kxcpi-26oct");
  });

  it("words a date answer, and can't tell for a range answer that runs across yours", () => {
    const [r] = rangeRows([DATE]);
    assert.match(r.yours, /Mar 28 – Aug 1, 2026 \(median Apr 20, 2026\)/);
    assert.match(r.answer, /Apr 1 – (Apr )?30, 2026/);
    assert.equal(r.in50, undefined); // April runs across your 50% range's end
    assert.equal(r.url, DATE.url);
    assert.equal(r.pit, scoreRangePractice(DATE).pit);
  });

  it("has no market text, score or verdict without a reading", () => {
    const [r] = rangeRows([{ ...NUM, mkt: undefined }]);
    assert.ok(!("market" in r) && !("you" in r) && !("marketScore" in r) && !("verdict" in r));
  });

  it("has no link for a Polymarket event with no url", () => {
    const [r] = rangeRows([{ ...DATE, url: undefined }]);
    assert.ok(!("url" in r));
  });

  it("lists the newest first and leaves out records it can't read", () => {
    const bad = [
      { ...NUM, id: "five", qs: [1, 2, 3, 4, 5] }, { ...NUM, id: "nan", qs: [1, NaN, 3] }, { ...NUM, id: "noq", qs: undefined as unknown as number[] },
      { ...NUM, id: "nores", result: undefined as unknown as RangePracticeRecord["result"] }, { ...NUM, id: "strres", result: "0.3" as unknown as RangePracticeRecord["result"] },
    ];
    for (const r of bad) assert.equal(readableRangeRecord(r), false, r.id);
    const rows = rangeRows([...bad, { ...NUM, id: "a", at: 1 }, { ...DATE, id: "b", at: 2 }]);
    assert.deepEqual(rows.map((r) => r.record.id), ["b", "a"]);
  });
});

describe("practice CSV tables", () => {
  it("has a header and one row per readable yes/no answer, newest first", () => {
    const t = practiceTable([YN({ id: "a", at: T("2026-12-01T10:00:00") }), YN({ id: "b", question: "Will B?", url: undefined, p: 0.25, marketP: undefined, yes: false, at: T("2026-12-04T08:30:00") }), YN({ p: NaN })]);
    assert.deepEqual(t[0], [...PRACTICE_COLUMNS]);
    assert.equal(t.length, 3);
    assert.deepEqual(t[1], ["Will B?", undefined, "2026-12-04 08:30", 0.25, undefined, "no", 0.0625, undefined, undefined]);
    assert.deepEqual(t[2], ["Will A happen?", "https://manifold.markets/x/a", "2026-12-01 10:00", 0.7, 0.6, "yes", 0.09, 0.16, "you"]);
  });

  it("is just the header with no practice", () => {
    assert.deepEqual(practiceTable([]), [[...PRACTICE_COLUMNS]]);
    assert.deepEqual(rangePracticeTable([]), [[...RANGE_PRACTICE_COLUMNS]]);
  });

  it("writes a number answer's points, answer, market reading and scores", () => {
    const [head, row] = rangePracticeTable([NUM]);
    const cell = (k: string) => row[head.indexOf(k)];
    assert.deepEqual(
      [cell("question"), cell("kind"), cell("unit"), cell("step"), cell("as_of"), cell("answered"), cell("quantiles"), cell("result_value"), cell("result_low"), cell("result_high")],
      ["CPI in Oct 2026", "number", "%", 0.1, "2026-11-05", stamp(NUM.at), "0.1; 0.3; 0.5", 0.3, undefined, undefined],
    );
    assert.equal(cell("url"), "https://kalshi.com/markets/kxcpi/kxcpi-26oct");
    assert.ok(typeof cell("market_median") === "number" && typeof cell("market_low") === "number" && typeof cell("market_high") === "number");
    assert.ok((cell("market_low") as number) < (cell("market_median") as number) && (cell("market_median") as number) < (cell("market_high") as number));
    assert.deepEqual([cell("in_80"), cell("in_50")], [1, 1]);
    const sc = scoreRangePractice(NUM);
    assert.equal(cell("your_rps"), Math.round(sc.you! * 10000) / 10000);
    assert.equal(cell("market_rps"), Math.round(sc.market! * 10000) / 10000);
    assert.equal(cell("pit"), 0.5);
  });

  it("writes a date answer as dates, a range answer as its ends, and the market past its last deadline as 'after'", () => {
    const [head, row] = rangePracticeTable([DATE]);
    const cell = (k: string) => row[head.indexOf(k)];
    assert.deepEqual([cell("kind"), cell("unit"), cell("step"), cell("as_of")], ["date", undefined, undefined, "2026-03-25"]);
    assert.equal(cell("quantiles"), "2026-03-28; 2026-04-20; 2026-08-01");
    assert.deepEqual([cell("result_value"), cell("result_low"), cell("result_high")], [undefined, "2026-04-01", "2026-04-30"]);
    assert.equal(cell("market_high"), "after 2026-06-30"); // only 70% by the last deadline
    assert.match(String(cell("market_low")), /^2026-\d\d-\d\d$/);
    assert.equal(cell("in_50"), undefined); // can't tell
    assert.equal(cell("url"), DATE.url);
  });

  it("leaves the market cells blank without a reading, and the answered time with a bad one", () => {
    const [head, row] = rangePracticeTable([{ ...NUM, mkt: undefined, at: NaN, asOf: NaN }]);
    const cell = (k: string) => row[head.indexOf(k)];
    assert.deepEqual([cell("market_median"), cell("market_low"), cell("market_high"), cell("your_rps"), cell("market_rps"), cell("better"), cell("answered"), cell("as_of")],
      [undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
  });

  it("leaves out the unit for a number with none", () => {
    const [head, row] = rangePracticeTable([{ ...NUM, unit: "" }]);
    assert.equal(row[head.indexOf("unit")], undefined);
  });
});

describe("exporting practice", () => {
  it("writes a file for each kind of practice that has answers", async () => {
    const app = new FakeApp();
    const paths = await exportCsv(app as never, "F", [], "time", [], { yesNo: [YN()], ranges: [NUM, DATE] });
    assert.equal(paths.length, 4);
    const yesNo = paths.find((p) => p.endsWith(" practice.csv"))!, ranges = paths.find((p) => p.endsWith(" practice ranges.csv"))!;
    assert.match(yesNo, /^F\/Forecast export \d{4}-\d\d-\d\d practice\.csv$/);
    const rows = parseCsv(app.read(yesNo));
    assert.deepEqual(rows[0], [...PRACTICE_COLUMNS]);
    assert.equal(rows[1][0], "Will A happen?");
    assert.equal(parseCsv(app.read(ranges)).length, 3);
  });

  it("writes no practice files without readable answers", async () => {
    const app = new FakeApp();
    const none = await exportCsv(app as never, "F", [], "time");
    assert.equal(none.length, 2);
    const bad = await exportCsv(app as never, "F", [], "time", [], { yesNo: [YN({ p: NaN })], ranges: [{ ...NUM, qs: [] }] });
    assert.equal(bad.length, 2);
    // Only range practice: its file, and no yes/no practice file.
    const one = await exportCsv(app as never, "F", [], "time", [], { ranges: [NUM] });
    assert.equal(one.length, 3);
    assert.ok(one[2].endsWith(" practice ranges.csv") && !one.some((p) => p.endsWith(" practice.csv")));
  });

  it("defuses a question a spreadsheet would read as a formula", async () => {
    const app = new FakeApp();
    const paths = await exportCsv(app as never, "F", [], "time", [], { yesNo: [YN({ question: "=HYPERLINK(\"x\")" })] });
    const text = app.read(paths.find((p) => p.endsWith(" practice.csv"))!);
    assert.ok(!/^=|,=/m.test(text), text);
  });
});
