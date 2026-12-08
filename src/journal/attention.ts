import { Forecast, fmtPct } from "./schema";
import { biggestMove } from "./events";
import { ownPoints } from "./scoring";
import { NumericForecast, ownNumericPoints } from "./numeric-note";
import { marketInRange } from "./numeric-scoring";
import { dayOf, fmtDate } from "./dates";

/** Latest market price seen by a background check, per forecast path. */
export interface Observed {
  /**
   * Yes/no: the market price. Multiple choice: the largest of `ps`. Number: the market's chance that the
   * answer lands in your 80% range.
   */
  p: number;
  /** Multiple choice: the market's probability for each option. */
  ps?: number[];
  /** ms */
  at: number;
  /**
   * Date forecasts: the market's last deadline (YYYY-MM-DD) once every deadline has settled NO. It
   * hasn't happened by then, but when it does is still to come, so that's yours to resolve.
   */
  ended?: string;
}

export interface AttentionSettings {
  dueSoonDays: number;
  staleDays: number;
  /** Minimum market move, in percentage points, since your last forecast. */
  driftPoints: number;
}

export type ReasonKind = "overdue" | "drift" | "due-soon" | "stale";

export interface Reason {
  kind: ReasonKind;
  text: string;
}

export interface AttentionItem {
  f: Forecast;
  reasons: Reason[];
}

export interface NumericAttentionItem {
  f: NumericForecast;
  reasons: Reason[];
}

const DAY = 86_400_000;
const ORDER: ReasonKind[] = ["overdue", "drift", "due-soon", "stale"];

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / DAY);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/**
 * Which open forecasts need a look, and why. Pure: everything time-dependent comes in through `now`.
 * `snoozed` maps a path to a YYYY-MM-DD date until which it stays quiet (overdue still shows).
 */
export function needsAttention(
  forecasts: Forecast[],
  observed: Record<string, Observed>,
  snoozed: Record<string, string>,
  s: AttentionSettings,
  now: Date = new Date(),
): AttentionItem[] {
  const today = ymd(now);
  const items: AttentionItem[] = [];
  for (const f of forecasts) {
    if (f.status !== "open") continue;
    const reasons: Reason[] = [];
    const snoozedUntil = snoozed[f.path];
    const quiet = !!snoozedUntil && snoozedUntil > today;

    dateReasons(reasons, f.resolves, today, quiet, s);

    if (!quiet) {
      const last = f.history[f.history.length - 1];
      const obs = observed[f.path];
      const move = f.options && obs?.ps && last?.ms && obs.at > last.t ? biggestMove(last.ms, obs.ps) : undefined;
      if (move && f.options && f.probs) {
        const moved = Math.round(move.delta * 100), k = move.i;
        if (Math.abs(moved) >= s.driftPoints) {
          reasons.push({
            kind: "drift",
            text: `Market moved ${moved > 0 ? "up" : "down"} ${Math.abs(moved)} pts on ${f.options[k]} since your last forecast (${fmtPct(last.ms![k])} → ${fmtPct(obs.ps![k])}; you're at ${fmtPct(f.probs[k])})`,
          });
        }
      } else if (!f.options && obs && last && last.m !== undefined && obs.at > last.t) {
        const moved = Math.round((obs.p - last.m) * 100);
        if (Math.abs(moved) >= s.driftPoints) {
          reasons.push({
            kind: "drift",
            text: `Market moved ${moved > 0 ? "up" : "down"} ${Math.abs(moved)} pts since your last forecast (${fmtPct(last.m)} → ${fmtPct(obs.p)}; you're at ${fmtPct(f.forecast)})`,
          });
        }
      }
      // When you last forecast: linking it to a market later isn't an update.
      const own = ownPoints(f);
      staleReason(reasons, own[own.length - 1]?.t, now, s);
    }

    if (reasons.length) items.push({ f, reasons: sortReasons(reasons) });
  }
  return sortItems(items);
}

function dateReasons(reasons: Reason[], resolves: string | undefined, today: string, quiet: boolean, s: AttentionSettings) {
  if (resolves && resolves < today) {
    reasons.push({ kind: "overdue", text: `Past its resolve date (${resolves}): resolve it, or move the date` });
  } else if (!quiet && resolves && daysBetween(today, resolves) <= s.dueSoonDays) {
    const d = daysBetween(today, resolves);
    reasons.push({ kind: "due-soon", text: d === 0 ? "Resolves today" : `Resolves in ${plural(d, "day")}` });
  }
}

function staleReason(reasons: Reason[], t: number | undefined, now: Date, s: AttentionSettings) {
  if (t === undefined || t <= 0) return;
  const age = Math.floor((now.getTime() - t) / DAY);
  if (age >= s.staleDays) reasons.push({ kind: "stale", text: `Not updated in ${plural(age, "day")}` });
}

const sortReasons = (rs: Reason[]) => rs.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));

function sortItems<T extends { f: { resolves?: string }; reasons: Reason[] }>(items: T[]): T[] {
  const rank = (it: T) => ORDER.indexOf(it.reasons[0].kind);
  return items.sort((a, b) => rank(a) - rank(b) || (a.f.resolves ?? "9999").localeCompare(b.f.resolves ?? "9999"));
}

/**
 * The same for numeric forecasts. The market has moved when its chance that the answer lands in your
 * 80% range has changed by `driftPoints` or more since your last forecast (`observed[path].p` holds
 * that chance, as the background check last saw it).
 */
export function numericAttention(
  forecasts: NumericForecast[],
  observed: Record<string, Observed>,
  snoozed: Record<string, string>,
  s: AttentionSettings,
  now: Date = new Date(),
): NumericAttentionItem[] {
  const today = ymd(now);
  const items: NumericAttentionItem[] = [];
  for (const f of forecasts) {
    if (f.status !== "open") continue;
    const reasons: Reason[] = [];
    const snoozedUntil = snoozed[f.path];
    const quiet = !!snoozedUntil && snoozedUntil > today;
    dateReasons(reasons, f.resolves, today, quiet, s);
    const obs = observed[f.path];
    if (f.kind === "date" && obs?.ended) {
      reasons.push({ kind: "overdue", text: `Market ended: not by ${fmtDate(dayOf(obs.ended) ?? 0)}. Resolve it ("not by"), or keep it open until it happens` });
    }
    if (!quiet) {
      const last = f.history[f.history.length - 1];
      const before = last.mkt ? marketInRange(f, last.mkt, last.qs) : undefined;
      if (obs && before !== undefined && obs.at > last.t) {
        const moved = Math.round((obs.p - before) * 100);
        if (Math.abs(moved) >= s.driftPoints) {
          const what = f.kind === "date" ? "it happens within your 80% range (as far as its deadlines go)" : "the answer lands in your 80% range";
          reasons.push({
            kind: "drift",
            text: `Market moved: its chance ${what} went ${moved > 0 ? "up" : "down"} ${Math.abs(moved)} pts since your last forecast (${fmtPct(before)} → ${fmtPct(obs.p)})`,
          });
        }
      }
      // The point written at a link isn't an update of yours.
      const own = ownNumericPoints(f);
      staleReason(reasons, own[own.length - 1]?.t, now, s);
    }
    if (reasons.length) items.push({ f, reasons: sortReasons(reasons) });
  }
  return sortItems(items);
}

export type AnyAttentionItem = AttentionItem | NumericAttentionItem;

/** Yes/no, multiple-choice and number reminders as one list, most pressing first. */
export function mergeAttention(a: AttentionItem[], b: NumericAttentionItem[]): AnyAttentionItem[] {
  return sortItems<AnyAttentionItem>([...a, ...b]);
}
