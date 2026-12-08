import { dateMarketEnded, dateResolution } from "./date-markets";
import { lateWarning, present } from "./link";
import { MarketCdf, RangeSource, liveEdges, marketCdf, marketQuantile, rangeResolution, readable } from "./numeric-markets";
import { NumericForecast } from "./numeric-note";
import { fmtX, lastDeadline, marketX } from "./scale";
import { fmtDate, localDay } from "./dates";
import { parseMarketField } from "./schema";
import { lookupDateRange, lookupRange, parseMarketInput, specToString } from "./markets";

/**
 * Linking a number or date forecast made without a market to a range event or date ladder. Everything
 * here is pure: the checks and the warnings the Link window shows. numeric-store.ts writes the link;
 * numeric-scoring.ts compares you with the market from then on (only points with a market reading count).
 */

/**
 * Why this number or date forecast can't be linked, or undefined if it can. `fm` is the note's raw
 * frontmatter, to catch a market field that's there but couldn't be read (it'd be silently replaced).
 *
 * A date forecast whose 10% date is already past (`now`) is refused: the point written at the link starts
 * your chances on the day of the link, and dates before it can't hold any, so your forecast as it stands
 * can't be read from then on. Updating it (which asks for dates from today) fixes that.
 */
export function numericLinkProblem(f: NumericForecast, fm: Record<string, unknown>, now = Date.now()): string | undefined {
  if (f.status !== "open") return `Only open forecasts can be linked; this one is ${f.status === "void" ? "void" : "resolved"}.`;
  if (f.market) return "This forecast is already linked to a market.";
  if (present(fm.market)) {
    const spec = parseMarketField(fm.market, undefined);
    if (spec?.provider === "manifold") return `This note's market is a Manifold question, which can't back a ${f.kind} forecast. Remove it first.`;
    return `This note has a market field that can't be read ("${String(fm.market)}"). Fix it or remove it first.`;
  }
  if (!f.history.some((h) => h.t > 0)) return "This forecast has no dates (no created date or history), so when you made it is unknown. Add a created date first.";
  if (f.kind === "date" && f.qs[0] < localDay(now)) {
    return `Your 10% date (${fmtDate(f.qs[0])}) has passed, so your forecast no longer says what you expect from today. Update it first (Update this forecast), then link it.`;
  }
  return undefined;
}

/**
 * Why this event can't be linked to the forecast, or undefined if it can. `cdf` is the event read at the
 * forecast's step (a message when it can't be read as one number or date).
 */
export function rangeLinkProblem(f: NumericForecast, src: RangeSource, cdf: MarketCdf | string): string | undefined {
  if (f.kind === "date") {
    if (dateResolution(src)) return "This event has already settled.";
    if (dateMarketEnded(src) !== undefined) return "Every deadline in this event has settled NO, so there's nothing left to compare with.";
  } else if (rangeResolution(src, f.step)) {
    return "This event has already settled.";
  }
  if (typeof cdf === "string") return cdf;
  if (!readable(cdf)) return "The market has no prices to read yet, so there's nothing to compare with.";
  if (!liveEdges(cdf).edges.length) return "The market is already all but sure of the answer, so there's nothing to compare with.";
  return undefined;
}

/** Units compared without case, spaces or a leading "in". */
const normUnit = (u: string) => u.toLowerCase().replace(/^in\s+/, "").replace(/\s+/g, "");

/**
 * Warnings for linking (they don't stop the link): the market's unit isn't yours; your median is outside
 * the market's 80% range (maybe the wrong event); a date market's deadlines end before your 90% date; the
 * forecast resolves soon.
 */
export function rangeLinkWarnings(f: NumericForecast, src: RangeSource, cdf: MarketCdf, lateDays: number, now = Date.now()): string[] {
  const out: string[] = [];
  if (f.kind === "number" && src.unit && f.unit && normUnit(src.unit) !== normUnit(f.unit)) {
    out.push(`The market is in ${src.unit} and your forecast in ${f.unit}. Check they measure the same thing.`);
  }
  if (readable(cdf)) {
    const med = f.qs[Math.floor(f.qs.length / 2)];
    const lo = marketQuantile(cdf, 0.1), hi = marketQuantile(cdf, 0.9);
    if (med < lo || med > hi) {
      out.push(`Your median (${fmtX(f, med)}) is outside the market's 80% range (${marketX(f, lo, cdf)} to ${marketX(f, hi, cdf)}). Check the event asks your question.`);
    }
    if (f.kind === "date" && cdf.openTop && cdf.edges.length) {
      const last = lastDeadline(cdf);
      if (last < f.qs[f.qs.length - 1]) {
        out.push(`The market's last deadline is ${fmtDate(last)}, before your 90% date, so it can't say how likely anything after then is. You're compared with it only up to its deadlines.`);
      }
    }
  }
  const late = lateWarning(f, lateDays, now);
  if (late) out.push(late);
  return out;
}

/** What to tick before linking: the event has to ask your question. */
export function sameRangeLabel(f: NumericForecast): string {
  return f.kind === "date"
    ? "This event asks when the same thing happens as my question."
    : `This event asks my question${f.unit ? `, in the same unit (${f.unit})` : ""}.`;
}

// ---------- The Link window's steps ----------

/** A looked-up price older than this is read again before linking, so the link point pairs you with the market now. */
export const LOOKUP_FRESH_MS = 60_000;

/** An event read for linking: the event, and its CDF at the forecast's step or why it can't be read as one. */
export interface RangeRead { src: RangeSource; cdf: MarketCdf | string }

/**
 * Read an event typed in the Link window (kalshi:EVENT, polymarket:slug or a page link) for this forecast: a
 * range event for a number forecast, a date ladder for a date forecast. Throws with a message to show.
 */
export async function readForLink(f: NumericForecast, input: string, kalshiBase: string, now = Date.now()): Promise<RangeRead> {
  const spec = parseMarketInput(input);
  if (typeof spec === "string") throw new Error(spec);
  const src = f.kind === "date" ? await lookupDateRange(spec, kalshiBase, now) : await lookupRange(spec, kalshiBase);
  return { src, cdf: marketCdf(src, f.kind === "date" ? 1 : f.step) };
}

/** The CDF of a read, when it could be read as one. */
export const readCdf = (r: RangeRead | null): MarketCdf | undefined => (r && typeof r.cdf !== "string" ? r.cdf : undefined);

/** What stops the link (undefined if nothing), and the warnings that don't, for what the window shows now. */
export function linkCheck(f: NumericForecast, r: RangeRead | null, confirmed: boolean, lateDays: number, now = Date.now()): { problem?: string; warnings: string[] } {
  if (!r) return { problem: "Look up the event first.", warnings: [] };
  const c = readCdf(r);
  const warnings = c ? rangeLinkWarnings(f, r.src, c, lateDays, now) : [];
  const problem = rangeLinkProblem(f, r.src, r.cdf) ?? (confirmed ? undefined : "Check that the event asks the same question first.");
  return { ...(problem ? { problem } : {}), warnings };
}

/** The read is too old to link with (see LOOKUP_FRESH_MS). */
export const isStale = (readAt: number, now = Date.now()) => now - readAt > LOOKUP_FRESH_MS;

/** Reading again gave another event (a link that now leads elsewhere): stop, so you check it. Undefined if the same. */
export function changedEvent(before: RangeRead, after: RangeRead): string | undefined {
  return specToString(before.src.spec) === specToString(after.src.spec) ? undefined : "The market changed. Check it and link again.";
}
