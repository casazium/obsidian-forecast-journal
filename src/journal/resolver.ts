import { TFile } from "obsidian";
import { checkEvent, checkMarket, lookupDateRange, lookupRange } from "./markets";
import { dateMarketEnded, dateResolution } from "./date-markets";
import { isoOf } from "./dates";
import { JournalHost } from "./modals";
import { listForecasts, resolveForecast, resolveMulti } from "./store";
import { marketCdf, rangeResolution } from "./numeric-markets";
import { listNumeric, resolveNumeric, resultText } from "./numeric-store";
import { marketInRange } from "./numeric-scoring";

export interface ResolverHost extends JournalHost {
  /**
   * Remember the latest market price seen for an open forecast (for drift reminders): one number for
   * yes/no, one per option for multiple choice.
   */
  recordObserved(path: string, p: number | number[] | { ended: string }): void;
  saveState(): Promise<void>;
  notifyChanged(): void;
}

export interface CheckReport {
  checked: number;
  resolved: { question: string; result: string; path: string }[];
  errors: { question: string; error: string }[];
}

/** How often the background timer asks whether a scheduled check is due. */
export const AUTO_CHECK_TICK_MS = 60_000;

/**
 * Whether the scheduled resolution check should run now: on, and at least `hours` since the last check
 * (or since startup). Asked every minute rather than baked into one long timer, so a change to the
 * setting takes effect without a restart: shorter runs as soon as it's due, 0 stops it.
 */
export function autoCheckDue(now: number, lastAt: number, hours: number): boolean {
  // NaN and Infinity come out false too.
  return hours > 0 && now - lastAt >= hours * 3_600_000;
}

let running: Promise<CheckReport> | null = null;
const GAP_MS = 250; // be gentle with the public APIs

/**
 * For every open, market-linked forecast: resolve it if its market has settled, otherwise record the
 * market's current price so reminders can flag big moves since your last forecast.
 */
export function checkAllResolutions(host: ResolverHost): Promise<CheckReport> {
  if (running) return running; // a second caller shares the run in progress
  running = (async () => {
    const report: CheckReport = { checked: 0, resolved: [], errors: [] };
    const open = listForecasts(host.app).filter((f) => f.status === "open" && f.market);
    for (const f of open) {
      report.checked++;
      try {
        const file = host.app.vault.getAbstractFileByPath(f.path);
        if (f.options && f.optionMarkets) {
          // A multiple-choice forecast's market is an event (see events.ts).
          const r = await checkEvent(f.market!, f.optionMarkets, host.kalshiBase());
          if (r.resolution && file instanceof TFile) {
            const w = "winner" in r.resolution ? r.resolution.winner : "void";
            await resolveMulti(host.app, file, w, f.market!.provider);
            report.resolved.push({ question: f.question, result: w === "void" ? "void" : f.options[w], path: f.path });
          } else if (!r.resolution && r.ps) {
            host.recordObserved(f.path, r.ps);
          }
        } else {
          const r = await checkMarket(f.market!, host.kalshiBase());
          if (r.resolution && file instanceof TFile) {
            await resolveForecast(host.app, file, r.resolution.result, f.market!.provider);
            report.resolved.push({ question: f.question, result: r.resolution.result, path: f.path });
          } else if (!r.resolution && r.p !== undefined) {
            host.recordObserved(f.path, r.p);
          }
        }
      } catch (e) {
        report.errors.push({ question: f.question, error: (e as Error).message });
      }
      await new Promise((res) => window.setTimeout(res, GAP_MS));
    }
    // Number and date forecasts: their market is a range event or a date ladder (numeric-markets.ts, date-markets.ts).
    for (const f of listNumeric(host.app).filter((x) => x.status === "open" && x.market)) {
      report.checked++;
      try {
        const file = host.app.vault.getAbstractFileByPath(f.path);
        const dates = f.kind === "date";
        const src = dates ? await lookupDateRange(f.market!, host.kalshiBase()) : await lookupRange(f.market!, host.kalshiBase());
        const r = dates ? dateResolution(src) : rangeResolution(src, f.step);
        const ended = dates && !r ? dateMarketEnded(src) : undefined;
        if (ended !== undefined) {
          host.recordObserved(f.path, { ended: isoOf(ended) });
        } else if (r && file instanceof TFile) {
          const result = "void" in r ? "void" : r;
          await resolveNumeric(host.app, file, result, f.market!.provider);
          report.resolved.push({ question: f.question, result: result === "void" ? "void" : resultText(result, f), path: f.path });
        } else if (!r) {
          const c = marketCdf(src, f.step);
          const inRange = typeof c === "string" ? undefined : marketInRange(f, c);
          if (inRange !== undefined) host.recordObserved(f.path, inRange);
        }
      } catch (e) {
        report.errors.push({ question: f.question, error: (e as Error).message });
      }
      await new Promise((res) => window.setTimeout(res, GAP_MS));
    }
    await host.saveState();
    host.notifyChanged();
    return report;
  })().finally(() => { running = null; });
  return running;
}
