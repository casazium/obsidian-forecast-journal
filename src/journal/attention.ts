import { Forecast, fmtPct } from "./schema";
import { biggestMove } from "./events";
import { ownPoints } from "./scoring";

/** Latest market price seen by a background check, per forecast path. */
export interface Observed {
  /** Yes/no: the market price. Multiple choice: the largest of `ps`. */
  p: number;
  /** Multiple choice: the market's probability for each option. */
  ps?: number[];
  /** ms */
  at: number;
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

    if (f.resolves && f.resolves < today) {
      reasons.push({ kind: "overdue", text: `Past its resolve date (${f.resolves}): resolve it, or move the date` });
    } else if (!quiet && f.resolves && daysBetween(today, f.resolves) <= s.dueSoonDays) {
      const d = daysBetween(today, f.resolves);
      reasons.push({ kind: "due-soon", text: d === 0 ? "Resolves today" : `Resolves in ${plural(d, "day")}` });
    }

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
      const mine = own[own.length - 1];
      if (mine && mine.t > 0) {
        const age = Math.floor((now.getTime() - mine.t) / DAY);
        if (age >= s.staleDays) reasons.push({ kind: "stale", text: `Not updated in ${plural(age, "day")}` });
      }
    }

    if (reasons.length) {
      reasons.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
      items.push({ f, reasons });
    }
  }
  const rank = (it: AttentionItem) => ORDER.indexOf(it.reasons[0].kind);
  return items.sort((a, b) => rank(a) - rank(b) || (a.f.resolves ?? "9999").localeCompare(b.f.resolves ?? "9999"));
}
