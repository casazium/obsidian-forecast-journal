import { stamp } from "./history";
import { marketQuantile } from "./numeric-markets";
import { PracticeRecord } from "./practice";
import { RangePracticeRecord, asOfDay, eventUrl, marketReading, readableRangeRecord, scaleOf, scoreRangePractice } from "./practice-ranges";
import { isoOf } from "./dates";
import { cellX, rangeText, resultText } from "./scale";
import { brier } from "./scoring";
import { clean } from "./numeric";

/**
 * Your practice answers as lists to look back on (the dashboard's Practice section) and as CSV tables.
 * Pure, so it can be tested. Practice never counts in your real stats; this only shows it.
 */

/** How many of each kind of practice answer the dashboard lists (the export has them all). */
export const PRACTICE_ROWS = 20;

/** Who scored better on one answer (lower is better); undefined without a market to compare with. */
export type Verdict = "you" | "market" | "tie";

const EPS = 1e-9;

export function verdictOf(you: number | undefined, market: number | undefined): Verdict | undefined {
  if (you === undefined || market === undefined) return undefined;
  return Math.abs(you - market) < EPS ? "tie" : you < market ? "you" : "market";
}

/** When it was answered, for sorting: newest first, unknown times last. */
const when = (at: unknown) => (typeof at === "number" && Number.isFinite(at) ? at : -Infinity);
const newestFirst = <T extends { at: number }>(rs: T[]) => [...rs].sort((a, b) => when(b.at) - when(a.at));

/** A probability from 0 to 1. */
const isProb = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1;
/** The market's price, if it had one (a hand-edited `null` means none). */
const marketOf = (r: PracticeRecord) => (r.marketP === undefined || r.marketP === null ? undefined : r.marketP);

/** A yes/no answer that can be read: a probability from 0 to 1, a YES or NO outcome, and no bad market price. */
export function readablePractice(r: PracticeRecord): boolean {
  const m = marketOf(r);
  return isProb(r.p) && typeof r.yes === "boolean" && (m === undefined || isProb(m));
}

export interface YesNoRow {
  record: PracticeRecord;
  /** Brier scores (lower is better); the market's only when it had a price a week before close. */
  you: number;
  market?: number;
  verdict?: Verdict;
}

/** Yes/no practice answers, newest first, leaving out any it can't read. */
export function yesNoRows(records: PracticeRecord[]): YesNoRow[] {
  return newestFirst(records.filter(readablePractice)).map((r) => {
    const you = brier(r.p, r.yes);
    const m = marketOf(r);
    const market = m === undefined ? undefined : brier(m, r.yes);
    const verdict = verdictOf(you, market);
    return { record: r, you, ...(market !== undefined ? { market } : {}), ...(verdict ? { verdict } : {}) };
  });
}

export interface RangeRow {
  record: RangePracticeRecord;
  url?: string;
  /** Your range, the answer and the market's reading then, as the reveal words them. */
  yours: string;
  answer: string;
  market?: string;
  /** Your 80% and 50% ranges held the answer (undefined when it's only known as a range running across them). */
  in80?: boolean;
  in50?: boolean;
  /** Where the answer fell in your range (0–1), when it's known well enough. */
  pit?: number;
  /** RPS against the market (lower is better), when there's a reading. */
  you?: number;
  marketScore?: number;
  verdict?: Verdict;
}

/** Number and date practice answers, newest first, leaving out any it can't read. */
export function rangeRows(records: RangePracticeRecord[]): RangeRow[] {
  return newestFirst(records.filter(readableRangeRecord)).map((r) => {
    const s = scaleOf(r);
    const sc = scoreRangePractice(r);
    const url = eventUrl(r);
    const market = marketReading(r);
    const verdict = verdictOf(sc.you, sc.market);
    return {
      record: r, yours: rangeText(r.qs, s), answer: resultText(r.result, s),
      ...(url ? { url } : {}), ...(market ? { market } : {}),
      ...(sc.in80 !== undefined ? { in80: sc.in80 } : {}), ...(sc.in50 !== undefined ? { in50: sc.in50 } : {}),
      ...(sc.pit !== undefined ? { pit: sc.pit } : {}),
      ...(sc.you !== undefined && sc.market !== undefined ? { you: sc.you, marketScore: sc.market } : {}),
      ...(verdict ? { verdict } : {}),
    };
  });
}

// ---------------------------------------------------------------- CSV

/** Probabilities as fractions and scores, to 4 places, as in the forecast export. */
const p4 = (x: number | undefined) => (x === undefined ? undefined : Math.round(x * 10000) / 10000);
const time = (at: number) => (Number.isFinite(at) ? stamp(at) : undefined);
const yn = (b: boolean | undefined) => (b === undefined ? undefined : b ? 1 : 0);

export const PRACTICE_COLUMNS = ["question", "url", "answered", "you", "market", "outcome", "your_brier", "market_brier", "better"] as const;

/**
 * One row per yes/no practice answer, newest first: your probability and the market's a week before
 * close (fractions), the outcome, both Brier scores and who did better (`you`, `market` or `tie`).
 */
export function practiceTable(records: PracticeRecord[]): (string | number | undefined)[][] {
  const rows = yesNoRows(records).map(({ record: r, you, market, verdict }) => [
    r.question, r.url, time(r.at), p4(r.p), p4(marketOf(r)), r.yes ? "yes" : "no", p4(you), p4(market), verdict,
  ]);
  return [[...PRACTICE_COLUMNS], ...rows];
}

export const RANGE_PRACTICE_COLUMNS = [
  "question", "url", "kind", "unit", "step", "as_of", "answered", "quantiles", "result_value", "result_low", "result_high",
  "market_median", "market_low", "market_high", "in_80", "in_50", "pit", "your_rps", "market_rps", "better",
] as const;

/**
 * One row per number or date practice answer, newest first. `quantiles` are your 10%, median and 90%
 * ("; " between; dates as YYYY-MM-DD, like the answer), `market_median` / `market_low` / `market_high`
 * the market's median and 80% range as of `as_of` ("after YYYY-MM-DD" past a date market's last
 * deadline), `in_80` / `in_50` 1 or 0 (blank when it can't tell), `pit` where the answer fell in your
 * range, and the RPS of you and the market (lower is better).
 */
export function rangePracticeTable(records: RangePracticeRecord[]): (string | number | undefined)[][] {
  const rows = rangeRows(records).map(({ record: r, url, in80, in50, pit, you, marketScore, verdict }) => {
    const s = scaleOf(r);
    const res = r.result;
    const mq = (p: number) => (r.mkt ? cellX(s, marketQuantile(r.mkt, p), r.mkt) : undefined);
    const one = (x: number | undefined) => (x === undefined ? undefined : cellX(s, x));
    return [
      r.title, url, r.kind, r.kind === "date" ? undefined : r.unit || undefined, r.kind === "date" ? undefined : clean(r.step),
      Number.isFinite(r.asOf) ? isoOf(asOfDay(r)) : undefined, time(r.at),
      r.qs.map((x) => cellX(s, x)).join("; "),
      one("value" in res ? res.value : undefined), one("value" in res ? undefined : res.lo), one("value" in res ? undefined : res.hi),
      mq(0.5), mq(0.1), mq(0.9), yn(in80), yn(in50), p4(pit), p4(you), p4(marketScore), verdict,
    ];
  });
  return [[...RANGE_PRACTICE_COLUMNS], ...rows];
}
