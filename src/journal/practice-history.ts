import { stamp } from "./history";
import { marketQuantile } from "./numeric-markets";
import { PracticeRecord } from "./practice";
import { RangePracticeRecord, asOfDay, eventUrl, marketReading, readableRangeRecord, scaleOf, scoreRangePractice } from "./practice-ranges";
import { isoOf } from "./dates";
import { cellX, marketCell, rangeText, resultText } from "./scale";
import { brier } from "./scoring";
import { clean } from "./numeric";
import { PRACTICE_TOPICS, cleanTopics, topicLabel } from "./practice-topics";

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

// ---------------------------------------------------------------- By topic

export interface TopicRow {
  /** The topic's id; undefined for answers without one ("Other"). */
  topic?: string;
  label: string;
  yesNo: number;
  /** Your mean Brier score on its yes/no answers. */
  brier?: number;
  ranges: number;
  /** Its 80% ranges that held the answer, of those it could tell. */
  held: number;
  decided: number;
  /** Answers of either kind where you or the market did better. */
  wins: number;
  losses: number;
}

/**
 * Your practice by topic, in the topics' order, then "Other" for answers without a topic (from before
 * topics, or on none of them). An answer on two topics counts in both. Empty unless some answer has a topic,
 * since otherwise it would be one "Other" row repeating the totals.
 */
export function topicRows(yesNo: YesNoRow[], ranges: RangeRow[]): TopicRow[] {
  const rows = new Map<string | undefined, TopicRow>();
  const row = (t: string | undefined) => {
    let r = rows.get(t);
    if (!r) rows.set(t, (r = { ...(t ? { topic: t } : {}), label: topicLabel(t), yesNo: 0, ranges: 0, held: 0, decided: 0, wins: 0, losses: 0 }));
    return r;
  };
  const keys = (x: unknown) => { const ts = cleanTopics(x); return ts.length ? ts : [undefined]; };
  let tagged = false;
  const briers = new Map<string | undefined, number[]>();
  const tally = (r: TopicRow, v: Verdict | undefined) => { if (v === "you") r.wins++; else if (v === "market") r.losses++; };
  for (const y of yesNo) {
    for (const t of keys(y.record.topics)) {
      tagged ||= t !== undefined;
      const r = row(t);
      r.yesNo++;
      briers.set(t, [...(briers.get(t) ?? []), y.you]);
      tally(r, y.verdict);
    }
  }
  for (const g of ranges) {
    for (const t of keys(g.record.topics)) {
      tagged ||= t !== undefined;
      const r = row(t);
      r.ranges++;
      if (g.in80 !== undefined) { r.decided++; if (g.in80) r.held++; }
      tally(r, g.verdict);
    }
  }
  if (!tagged) return [];
  for (const [t, bs] of briers) row(t).brier = bs.reduce((a, b) => a + b, 0) / bs.length;
  const order = [...PRACTICE_TOPICS.map((t) => t.id), undefined];
  return order.filter((t) => rows.has(t)).map((t) => rows.get(t)!);
}

/** A record's topics as the CSV gives them: labels, "; " between. */
const topicsCell = (x: unknown) => cleanTopics(x).map(topicLabel).join("; ") || undefined;

// ---------------------------------------------------------------- Trend

/** Latest answers compared with all of them: is practice making you better? */
export const TREND_WINDOWS = [20, 50] as const;

export interface TrendRow {
  /** How many of the latest answers of each kind; undefined for all of them. */
  size?: number;
  label: string;
  yesNo: number;
  /** Your mean Brier on those yes/no answers. */
  brier?: number;
  /** Those with a market price, and both means over just them. */
  vsMarketN: number;
  youVsMarket?: number;
  market?: number;
  ranges: number;
  /** 80% ranges that held the answer, of those it could tell. */
  held: number;
  decided: number;
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined);

/** One row of the trend over some yes/no and number and date answers. */
function trendRow(label: string, size: number | undefined, yn: YesNoRow[], rg: RangeRow[]): TrendRow {
  const h2h = yn.filter((r) => r.market !== undefined);
  const decided = rg.filter((r) => r.in80 !== undefined);
  return {
    ...(size !== undefined ? { size } : {}), label,
    yesNo: yn.length, brier: avg(yn.map((r) => r.you)),
    vsMarketN: h2h.length, youVsMarket: avg(h2h.map((r) => r.you)), market: avg(h2h.map((r) => r.market!)),
    ranges: rg.length, held: decided.filter((r) => r.in80).length, decided: decided.length,
  };
}

/**
 * Your latest 20 and 50 answers of each kind, then all of them (the rows come newest first, as `yesNoRows` and
 * `rangeRows` give them). A window is left out until some kind has more answers than it, since it would be the
 * same as all; with no window to show, there's no trend.
 */
export function practiceTrend(yesNo: YesNoRow[], ranges: RangeRow[]): TrendRow[] {
  const most = Math.max(yesNo.length, ranges.length);
  const windows = TREND_WINDOWS.filter((k) => most > k);
  if (!windows.length) return [];
  return [
    ...windows.map((k) => trendRow(`Latest ${k}`, k, yesNo.slice(0, k), ranges.slice(0, k))),
    trendRow("All", undefined, yesNo, ranges),
  ];
}

const fmt3 = (x: number) => x.toFixed(3);
const pct0 = (x: number) => `${Math.round(x * 100)}%`;
/** Whether a Brier score is better than another, as rounded to the 3 places shown. */
function compared(latest: number, all: number): string {
  const d = Math.round(latest * 1000) - Math.round(all * 1000);
  return d < 0 ? "better than" : d > 0 ? "worse than" : "the same as";
}

/**
 * For the yes/no practice window, once there are more answers than the first window: your Brier on the
 * latest ones against all of them. Undefined before that.
 */
export function yesNoTrendLine(records: PracticeRecord[]): string | undefined {
  const rows = yesNoRows(records);
  const k = TREND_WINDOWS[0];
  if (rows.length <= k) return undefined;
  const latest = avg(rows.slice(0, k).map((r) => r.you))!, all = avg(rows.map((r) => r.you))!;
  return `Your latest ${k}: Brier ${fmt3(latest)}, ${compared(latest, all)} your ${fmt3(all)} over all ${rows.length} (lower is better).`;
}

/**
 * For the number and date practice window, likewise: how often your latest 80% ranges held the answer
 * against all of them. Undefined before that.
 */
export function rangeTrendLine(records: RangePracticeRecord[]): string | undefined {
  const rows = rangeRows(records);
  const k = TREND_WINDOWS[0];
  if (rows.length <= k) return undefined;
  const t = practiceTrend([], rows);
  const latest = t[0], all = t[t.length - 1];
  // Undecided: every answer was only known as a range running across one of your 80% points.
  if (!latest.decided) return `Your latest ${k}: can't tell yet whether your 80% ranges held the answers.`;
  const rate = (r: TrendRow) => `${r.held} of ${r.decided} (${pct0(r.held / r.decided)})`;
  return `Your latest ${k}: 80% ranges held ${rate(latest)}, against ${rate(all)} over all ${rows.length} (aim for 80%).`;
}

// ---------------------------------------------------------------- CSV

/** Probabilities as fractions and scores, to 4 places, as in the forecast export. */
const p4 = (x: number | undefined) => (x === undefined ? undefined : Math.round(x * 10000) / 10000);
const time = (at: number) => (Number.isFinite(at) ? stamp(at) : undefined);
const yn = (b: boolean | undefined) => (b === undefined ? undefined : b ? 1 : 0);

export const PRACTICE_COLUMNS = ["question", "url", "topics", "answered", "you", "market", "outcome", "your_brier", "market_brier", "better"] as const;

/**
 * One row per yes/no practice answer, newest first: your probability and the market's a week before
 * close (fractions), the outcome, both Brier scores and who did better (`you`, `market` or `tie`).
 */
export function practiceTable(records: PracticeRecord[]): (string | number | undefined)[][] {
  const rows = yesNoRows(records).map(({ record: r, you, market, verdict }) => [
    r.question, r.url, topicsCell(r.topics), time(r.at), p4(r.p), p4(marketOf(r)), r.yes ? "yes" : "no", p4(you), p4(market), verdict,
  ]);
  return [[...PRACTICE_COLUMNS], ...rows];
}

export const RANGE_PRACTICE_COLUMNS = [
  "question", "url", "topics", "kind", "unit", "step", "as_of", "answered", "quantiles", "result_value", "result_low", "result_high",
  "market_median", "market_low", "market_high", "in_80", "in_50", "pit", "your_rps", "market_rps", "better",
] as const;

/**
 * One row per number or date practice answer, newest first. `quantiles` are your 10%, median and 90%
 * ("; " between; dates as YYYY-MM-DD, like the answer), `market_median` / `market_low` / `market_high`
 * the market's median and 80% range as of `as_of`, rounded to a tenth of the step ("after YYYY-MM-DD" past a
 * date market's last deadline), `in_80` / `in_50` 1 or 0 (blank when it can't tell), `pit` where the answer fell in your
 * range, and the RPS of you and the market (lower is better).
 */
export function rangePracticeTable(records: RangePracticeRecord[]): (string | number | undefined)[][] {
  const rows = rangeRows(records).map(({ record: r, url, in80, in50, pit, you, marketScore, verdict }) => {
    const s = scaleOf(r);
    const res = r.result;
    const mq = (p: number) => (r.mkt ? marketCell(s, marketQuantile(r.mkt, p), r.mkt) : undefined);
    const one = (x: number | undefined) => (x === undefined ? undefined : cellX(s, x));
    return [
      r.title, url, topicsCell(r.topics), r.kind, r.kind === "date" ? undefined : r.unit || undefined, r.kind === "date" ? undefined : clean(r.step),
      Number.isFinite(r.asOf) ? isoOf(asOfDay(r)) : undefined, time(r.at),
      r.qs.map((x) => cellX(s, x)).join("; "),
      one("value" in res ? res.value : undefined), one("value" in res ? undefined : res.lo), one("value" in res ? undefined : res.hi),
      mq(0.5), mq(0.1), mq(0.9), yn(in80), yn(in50), p4(pit), p4(you), p4(marketScore), verdict,
    ];
  });
  return [[...RANGE_PRACTICE_COLUMNS], ...rows];
}
