import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  dateTicks, dayFromParts, dayOf, etDay, fmDay, fmtDate, fmtDateRange, isoOf, localDay, parseDateAnswer, parseLooseDate,
  partsOf, tickLabel, windowOf,
} from "../../src/journal/dates";

const D = (iso: string) => dayOf(iso)!;

describe("day numbers", () => {
  it("counts days from 1970-01-01", () => {
    assert.equal(dayOf("1970-01-01"), 0);
    assert.equal(dayOf("1970-01-02"), 1);
    assert.equal(dayOf("1969-12-31"), -1);
    assert.equal(dayOf("2027-05-01"), 20939);
  });

  it("round-trips every day from 1970 to 2100", () => {
    for (let d = 0; d <= D("2100-12-31"); d += 1) {
      const iso = isoOf(d);
      assert.equal(dayOf(iso), d, iso);
      const [y, m, dd] = partsOf(d);
      assert.equal(dayFromParts(y, m, dd), d);
    }
  });

  it("knows leap days", () => {
    assert.equal(dayOf("2028-02-29"), D("2028-02-28") + 1);
    assert.equal(dayOf("2027-02-29"), undefined);
    assert.equal(dayOf("2100-02-29"), undefined); // not a leap year
    assert.equal(dayOf("2000-02-29"), D("2000-02-28") + 1);
  });

  it("refuses dates that don't exist or aren't ISO", () => {
    for (const s of ["2027-02-30", "2027-13-01", "2027-00-10", "2027-04-31", "2027-5-1", "05/01/2027", "", "2027-05-01x", "tomorrow"]) {
      assert.equal(dayOf(s), undefined, s);
    }
    assert.equal(dayFromParts(2027, 1.5, 1), undefined);
    assert.equal(dayFromParts(999, 1, 1), undefined);
    assert.equal(dayFromParts(2027, 1, 0), undefined);
  });

  it("rounds a fractional day when writing it", () => {
    assert.equal(isoOf(D("2027-05-01") + 0.4), "2027-05-01");
    assert.equal(isoOf(D("2027-05-01") - 0.4), "2027-05-01");
  });
});

describe("fmDay", () => {
  it("reads ISO strings, with or without a time", () => {
    assert.equal(fmDay("2027-05-01"), D("2027-05-01"));
    assert.equal(fmDay(" 2027-05-01 "), D("2027-05-01"));
    assert.equal(fmDay("2027-05-01T10:00"), D("2027-05-01"));
    assert.equal(fmDay("2027-05-01 10:00"), D("2027-05-01"));
  });

  it("reads Date objects by their UTC date (what an unquoted YAML date becomes)", () => {
    assert.equal(fmDay(new Date("2027-05-01")), D("2027-05-01"));
    assert.equal(fmDay(new Date("2027-05-01T23:30:00Z")), D("2027-05-01"));
  });

  it("refuses anything else", () => {
    for (const v of [undefined, null, 20574, "", "May 1, 2027", "2027-02-30", "2027-05-01x", new Date("nope"), [], {}, 20939]) {
      assert.equal(fmDay(v), undefined, String(v));
    }
  });
});

describe("localDay and etDay", () => {
  it("gives the local calendar day", () => {
    const t = new Date(2027, 4, 1, 0, 5).getTime(); // 00:05 local on May 1
    assert.equal(localDay(t), D("2027-05-01"));
    assert.equal(localDay(new Date(2027, 4, 1, 23, 55).getTime()), D("2027-05-01"));
  });

  it("gives New York's day, whatever the local zone", () => {
    assert.equal(etDay(Date.parse("2027-05-01T03:59:00Z")), D("2027-04-30")); // 23:59 EDT
    assert.equal(etDay(Date.parse("2027-05-01T04:00:00Z")), D("2027-05-01"));
    assert.equal(etDay(Date.parse("2027-01-01T04:59:00Z")), D("2026-12-31")); // EST, UTC−5
    assert.equal(etDay(Date.parse("2027-01-01T05:00:00Z")), D("2027-01-01"));
    // Across the spring DST change (Mar 14, 2027).
    assert.equal(etDay(Date.parse("2027-03-14T12:00:00Z")), D("2027-03-14"));
  });
});

describe("fmtDate and fmtDateRange", () => {
  it("formats in plain English, independent of locale", () => {
    assert.equal(fmtDate(D("2027-05-01")), "May 1, 2027");
    assert.equal(fmtDate(D("2026-12-31")), "Dec 31, 2026");
  });

  it("shares the year in a range when it can", () => {
    assert.equal(fmtDateRange(D("2027-05-01"), D("2027-06-30")), "May 1 – Jun 30, 2027");
    assert.equal(fmtDateRange(D("2026-12-20"), D("2027-01-05")), "Dec 20, 2026 – Jan 5, 2027");
    assert.equal(fmtDateRange(D("2027-05-01"), D("2027-05-01")), "May 1, 2027");
  });
});

describe("parseLooseDate", () => {
  it("reads full dates in several forms", () => {
    assert.deepEqual(parseLooseDate("2027-05-01"), { y: 2027, m: 5, d: 1 });
    assert.deepEqual(parseLooseDate("May 1, 2027"), { y: 2027, m: 5, d: 1 });
    assert.deepEqual(parseLooseDate("May 1 2027"), { y: 2027, m: 5, d: 1 });
    assert.deepEqual(parseLooseDate("1 May 2027"), { y: 2027, m: 5, d: 1 });
    assert.deepEqual(parseLooseDate("December 31, 2026"), { y: 2026, m: 12, d: 31 });
    assert.deepEqual(parseLooseDate("Sept 30, 2027"), { y: 2027, m: 9, d: 30 });
    assert.deepEqual(parseLooseDate("Jan. 1, 2029"), { y: 2029, m: 1, d: 1 });
    assert.deepEqual(parseLooseDate("June 1st, 2027"), { y: 2027, m: 6, d: 1 });
    assert.deepEqual(parseLooseDate("  march   3 ,  2027 ".replace(" ,", ",")), { y: 2027, m: 3, d: 3 });
  });

  it("reads dates without a year, months and years", () => {
    assert.deepEqual(parseLooseDate("December 31"), { m: 12, d: 31 });
    assert.deepEqual(parseLooseDate("Feb 29"), { m: 2, d: 29 }); // some year has it
    assert.deepEqual(parseLooseDate("Oct 2026"), { y: 2026, m: 10 });
    assert.deepEqual(parseLooseDate("October, 2026"), { y: 2026, m: 10 });
    assert.deepEqual(parseLooseDate("2028"), { y: 2028 });
  });

  it("refuses ambiguous, impossible or non-date text", () => {
    for (const s of ["5/1/2027", "01/05/2027", "Feb 30", "Feb 29, 2027", "April 31, 2027", "May 32", "Week 10", "January 2027 Meeting",
      "the 2027-28 season", "November 4, 12:59 AM", "", "42", "1800", "Smarch 3, 2027", "2027-02-30"]) {
      assert.equal(parseLooseDate(s), undefined, s);
    }
  });
});

describe("windowOf", () => {
  it("covers a day, a month (any length) or a year", () => {
    assert.deepEqual(windowOf({ y: 2027, m: 5, d: 1 }), { lo: D("2027-05-01"), hi: D("2027-05-01") });
    assert.deepEqual(windowOf({ y: 2027, m: 4 }), { lo: D("2027-04-01"), hi: D("2027-04-30") });
    assert.deepEqual(windowOf({ y: 2028, m: 2 }), { lo: D("2028-02-01"), hi: D("2028-02-29") });
    assert.deepEqual(windowOf({ y: 2027, m: 12 }), { lo: D("2027-12-01"), hi: D("2027-12-31") });
    assert.deepEqual(windowOf({ y: 2028 }), { lo: D("2028-01-01"), hi: D("2028-12-31") });
  });

  it("needs a year", () => {
    assert.equal(windowOf({ m: 12, d: 31 }), undefined);
  });
});

describe("parseDateAnswer", () => {
  it("reads one day", () => {
    assert.deepEqual(parseDateAnswer("2027-04-12"), { value: D("2027-04-12") });
    assert.deepEqual(parseDateAnswer("April 12, 2027"), { value: D("2027-04-12") });
    assert.deepEqual(parseDateAnswer(" 12 April 2027 "), { value: D("2027-04-12") });
  });

  it("reads a month or a year as a window", () => {
    assert.deepEqual(parseDateAnswer("April 2027"), { lo: D("2027-04-01"), hi: D("2027-04-30") });
    assert.deepEqual(parseDateAnswer("2027"), { lo: D("2027-01-01"), hi: D("2027-12-31") });
  });

  it("reads explicit windows", () => {
    assert.deepEqual(parseDateAnswer("Apr 1 – Apr 30, 2027"), { lo: D("2027-04-01"), hi: D("2027-04-30") });
    assert.deepEqual(parseDateAnswer("2027-04-01 to 2027-04-30"), { lo: D("2027-04-01"), hi: D("2027-04-30") });
    assert.deepEqual(parseDateAnswer("2027-04-01 - 2027-04-30"), { lo: D("2027-04-01"), hi: D("2027-04-30") });
    assert.deepEqual(parseDateAnswer("March 2027 – May 2027"), { lo: D("2027-03-01"), hi: D("2027-05-31") });
    assert.deepEqual(parseDateAnswer("Dec 20, 2026 — Jan 5, 2027"), { lo: D("2026-12-20"), hi: D("2027-01-05") });
    assert.deepEqual(parseDateAnswer("2027-04-12 to 2027-04-12"), { value: D("2027-04-12") });
  });

  it("reads before / by / after / not by", () => {
    assert.deepEqual(parseDateAnswer("before May 2027"), { hi: D("2027-04-30") });
    assert.deepEqual(parseDateAnswer("before May 1, 2027"), { hi: D("2027-04-30") });
    assert.deepEqual(parseDateAnswer("by May 2027"), { hi: D("2027-05-31") });
    assert.deepEqual(parseDateAnswer("By 2027-05-01"), { hi: D("2027-05-01") });
    assert.deepEqual(parseDateAnswer("no later than 2027-05-01"), { hi: D("2027-05-01") });
    assert.deepEqual(parseDateAnswer("not by 2027-12-31"), { lo: D("2028-01-01") });
    assert.deepEqual(parseDateAnswer("after June 2027"), { lo: D("2027-07-01") });
    assert.deepEqual(parseDateAnswer("later than 2027"), { lo: D("2028-01-01") });
  });

  it("explains what it can't read", () => {
    assert.equal(parseDateAnswer(""), "Enter the date.");
    assert.equal(parseDateAnswer("   "), "Enter the date.");
    for (const s of ["soon", "5/1/2027", "before soon", "after Week 10", "by Smarch", "April 12", "Feb 30, 2027", "2027-04-01 to later", "x to y"]) {
      assert.match(parseDateAnswer(s) as string, /isn't a date/, s);
    }
    assert.equal(parseDateAnswer("2027-05-01 to 2027-04-01"), "The first date is after the second.");
  });
});

describe("dateTicks and tickLabel", () => {
  it("uses days for a short span", () => {
    const t = dateTicks(D("2027-05-01"), D("2027-05-04"));
    assert.deepEqual(t.map(isoOf), ["2027-05-01", "2027-05-02", "2027-05-03", "2027-05-04"]);
    assert.equal(tickLabel(t[0], t), "May 1");
  });

  it("uses weeks or fortnights for a few weeks", () => {
    const t = dateTicks(D("2027-05-01"), D("2027-05-29"));
    assert.ok(t.length <= 5 && t.length >= 2);
    assert.ok(t.every((x, i) => i === 0 || x - t[i - 1] === t[1] - t[0]));
  });

  it("uses month starts for months, quarters for a year or two", () => {
    const m = dateTicks(D("2027-01-15"), D("2027-05-20"));
    assert.deepEqual(m.map(isoOf), ["2027-02-01", "2027-03-01", "2027-04-01", "2027-05-01"]);
    assert.equal(tickLabel(m[0], m), "Feb 2027");
    const q = dateTicks(D("2027-01-01"), D("2027-12-31"));
    assert.deepEqual(q.map(isoOf), ["2027-01-01", "2027-04-01", "2027-07-01", "2027-10-01"]);
  });

  it("uses years for long spans, labelled by the year", () => {
    const y = dateTicks(D("2026-06-01"), D("2030-06-01"));
    assert.deepEqual(y.map(isoOf), ["2027-01-01", "2028-01-01", "2029-01-01", "2030-01-01"]);
    assert.equal(tickLabel(y[0], y), "2027");
    const decades = dateTicks(D("2026-01-01"), D("2080-01-01"));
    assert.ok(decades.length <= 5 && decades.length >= 1);
  });

  it("respects max", () => {
    for (const [a, b] of [["2027-01-01", "2027-01-20"], ["2027-01-01", "2029-06-01"], ["2026-12-07", "2031-01-01"]]) {
      for (const max of [3, 5, 8]) assert.ok(dateTicks(D(a), D(b), max).length <= max, `${a}–${b} max ${max}`);
    }
  });

  it("falls back to one tick for an empty or sub-day span", () => {
    assert.deepEqual(dateTicks(D("2027-05-01"), D("2027-05-01")), [D("2027-05-01")]);
    assert.deepEqual(dateTicks(D("2027-05-01") + 0.2, D("2027-05-01") + 0.6), [D("2027-05-01")]);
    assert.deepEqual(dateTicks(5, 3), [5]);
  });
});
