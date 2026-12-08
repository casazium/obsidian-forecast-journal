import { AnswerState } from "./events";
import { apiTime, dayFromParts, datesIn, etDay, partsOf, parseLooseDate, windowOf } from "./dates";
import { NumericResult } from "./numeric";
import { RangeMarket, RangeSource } from "./numeric-markets";

/**
 * Date ladders, for date forecasts ("When will X happen?"). Everything here is pure; markets.ts reads the
 * events.
 *
 * - **Polymarket** "…by …?" events: one market per deadline, "by December 31, 2026?" (on or before that
 *   day, New York time). Not negRisk: several can win, since a YES at one deadline is a YES at every later
 *   one. Each price is the market's chance it has happened by then.
 * - **Kalshi** "When will…?" events: markets "Before Jan 1, 2029" (by Dec 31, 2028), "Before 2028",
 *   "Before Oct 2026", or "By 2030" (by Dec 31, 2030). Not mutually exclusive.
 *
 * A deadline D ("by D") is the answer interval {hi: D, inclusive}: with a step of a day its edge is D + ½.
 * Ladders that count down to something *ending* ("ceasefire continues through …?", where YES means it
 * hasn't happened yet) aren't read.
 */

/** Days after a deadline that a market not yet settled is waited for before it's dropped as stale. */
export const STALE_DAYS = 7;

/** The deadline of a market as an interval: "by `day`" (inclusive). */
export const byDay = (day: number) => ({ hi: day, hiIncl: true, loIncl: false });

/** The last day a date market covers. */
export const deadlineOf = (m: RangeMarket): number => m.iv.hi!;

/** A Polymarket event's title asks "by when" (and not "how long it lasts"). */
export function polymarketDateTitle(title: string): string | undefined {
  if (/\b(continu\w*|holds?|remains?|still|lasts?)\b/i.test(title)) {
    return "That event asks how long something lasts (YES means it hasn't happened yet), which a date forecast can't read yet.";
  }
  if (!/\b(by|before)\b/i.test(title)) return "That Polymarket event's markets aren't dates (\"…by December 31?\"), so it can't back a date forecast.";
  return undefined;
}

interface PmMarket { groupItemTitle?: string; question?: string; createdAt?: string; startDate?: string }

/**
 * The deadline of a Polymarket market in a "by …?" event, as a day number; undefined if its answer isn't
 * a date. The day comes from its answer ("December 31", "December 31, 2026"). A missing year comes from
 * its question ("…by December 31, 2026?") or else is the first such day on or after the market was created
 * (markets are listed out of order, and some were added to an event long after it started).
 */
export function polymarketDeadline(m: PmMarket): number | undefined {
  const label = (m.groupItemTitle ?? "").trim();
  const r = label ? parseLooseDate(label) : undefined;
  if (!label) {
    // No answer label: a single date in the question.
    const ds = datesIn(m.question ?? "");
    return ds.length === 1 ? dayFromParts(ds[0].y, ds[0].m, ds[0].d) : undefined;
  }
  if (!r || r.m === undefined || r.d === undefined) return undefined;
  if (r.y !== undefined) return dayFromParts(r.y, r.m, r.d);
  const inQ = datesIn(m.question ?? "").find((x) => x.m === r.m && x.d === r.d);
  if (inQ) return dayFromParts(inQ.y, r.m, r.d);
  const created = apiTime(m.createdAt) ?? apiTime(m.startDate);
  if (created === undefined) return undefined;
  const from = etDay(created);
  const [y0] = partsOf(from);
  // Within four years (Feb 29 comes round by then; every other day within one).
  for (let y = y0; ; y++) {
    const d = dayFromParts(y, r.m, r.d);
    if (d !== undefined && d >= from) return d;
  }
}

/**
 * The deadline of a Kalshi market from its subtitle: "Before Jan 1, 2029" -> Dec 31, 2028, "Before 2028"
 * -> Dec 31, 2027, "Before Oct 2026" -> Sep 30, 2026, "By 2030" -> Dec 31, 2030. A subtitle without a year
 * ("Before Jan 1") takes the one nearest its close. Undefined for anything else ("Before the 2027-28 season").
 */
export function kalshiDeadline(subtitle: string, closeTime?: string): number | undefined {
  const m = /^(before|by)\s+(.+)$/i.exec(subtitle.trim());
  if (!m) return undefined;
  let r = parseLooseDate(m[2]);
  if (!r) return undefined;
  if (r.y === undefined) {
    const close = apiTime(closeTime);
    if (close === undefined || r.d === undefined) return undefined;
    const c = etDay(close);
    const [cy] = partsOf(c);
    const cands = [cy - 1, cy, cy + 1].map((y) => dayFromParts(y, r!.m!, r!.d!)).filter((d): d is number => d !== undefined);
    const best = cands.sort((a, b) => Math.abs(a - c) - Math.abs(b - c))[0];
    r = { ...r, y: partsOf(best)[0] };
  }
  const w = windowOf(r)!;
  return m[1].toLowerCase() === "before" ? w.lo - 1 : w.hi;
}

/** Why a ladder's deadlines can't be read (none, or two markets for one day); undefined if they're fine. */
export function deadlineProblem(days: (number | undefined)[], provider: string): string | undefined {
  if (!days.length) return `That ${provider} event has no markets.`;
  if (days.some((d) => d === undefined)) return `Not every market in that ${provider} event is a date ("by December 31, 2026"), so it can't back a date forecast.`;
  if (new Set(days).size !== days.length) return `Two markets in that ${provider} event have the same deadline, so it can't be read as one date.`;
  return undefined;
}

export interface DateMarketIn {
  id: string;
  name: string;
  deadline: number;
  state: AnswerState;
  p?: number;
  /** When it closed (ms), if it has. */
  closedAt?: number;
}

/**
 * The ladder as a RangeSource, sorted by deadline. `todayEt` is New York's date now: a market whose
 * deadline has passed but hasn't settled is kept out of the market's reading (it's waiting on its
 * answer), and after STALE_DAYS, or once the whole event has closed, it's dropped (Polymarket leaves
 * some unsettled for good). `today` is your own date, where the market's reading starts.
 */
export function dateSource(
  base: Omit<RangeSource, "kind" | "markets" | "step" | "unit" | "dates">,
  ms: DateMarketIn[],
  todayEt: number,
  today: number,
  eventClosed = false,
): RangeSource {
  const dropped: string[] = [];
  const kept: RangeMarket[] = [];
  for (const m of [...ms].sort((a, b) => a.deadline - b.deadline)) {
    const past = m.deadline < todayEt;
    if (m.state === "open" && (eventClosed || (past && m.deadline < todayEt - STALE_DAYS))) { dropped.push(m.name); continue; }
    kept.push({
      id: m.id, name: m.name, iv: byDay(m.deadline), state: m.state,
      // Past its deadline: no longer a forecast of what's to come.
      ...(m.state === "open" && !past && m.p !== undefined ? { p: m.p } : {}),
      ...(m.closedAt !== undefined ? { closedAt: m.closedAt } : {}),
    });
  }
  return { ...base, kind: "ladder", markets: kept, step: 1, unit: "", dates: { today }, ...(dropped.length ? { dropped } : {}) };
}

export type DateResolution = NumericResult | { void: true } | null;

/**
 * Has it happened, by the markets? When some deadline settled YES and every earlier one has settled
 * (later ones may still be open): between the day after the last NO and the first YES. Void when every
 * market was voided. Null otherwise: still open, every deadline NO (the market has ended, but the answer
 * is still to come: you resolve it), settlements that disagree (a NO after a YES), or a NO that settled
 * before its own deadline (it may have been closed early, so the bound it gives isn't trusted).
 */
export function dateResolution(src: RangeSource): DateResolution {
  const ms = [...src.markets].sort((a, b) => deadlineOf(a) - deadlineOf(b));
  if (!ms.length) return null;
  const live = ms.filter((m) => m.state !== "void");
  if (!live.length) return { void: true };
  const k = live.findIndex((m) => m.state === "yes");
  if (k < 0) return null;
  if (live.slice(0, k).some((m) => m.state === "open")) return null;
  if (live.slice(k + 1).some((m) => m.state === "no")) return null;
  const nos = live.slice(0, k);
  if (nos.some((m) => m.closedAt !== undefined && etDay(m.closedAt) < deadlineOf(m))) return null;
  const hi = deadlineOf(live[k]);
  const lo = nos.length ? deadlineOf(nos[nos.length - 1]) + 1 : undefined;
  if (lo === hi) return { value: hi };
  return lo === undefined ? { hi } : { lo, hi };
}

/**
 * The last deadline, when every market has settled NO (none open, none YES): the market has ended
 * without it happening. The answer is then still to come, so it's yours to resolve ("not by …") or keep open.
 */
export function dateMarketEnded(src: RangeSource): number | undefined {
  const live = src.markets.filter((m) => m.state !== "void");
  if (!live.length || live.some((m) => m.state !== "no")) return undefined;
  return Math.max(...live.map(deadlineOf));
}

/** Roughly when it was confirmed: the New York day the first YES market closed (Polymarket closes them on confirmation). */
export function confirmedAround(src: RangeSource): number | undefined {
  const days = src.markets.filter((m) => m.state === "yes" && m.closedAt !== undefined).map((m) => etDay(m.closedAt!));
  return days.length ? Math.min(...days) : undefined;
}
