import { TFile } from "obsidian";
import { checkMarket } from "./markets";
import { JournalHost } from "./modals";
import { listForecasts, resolveForecast } from "./store";

export interface ResolverHost extends JournalHost {
  /** Remember the latest market price seen for an open forecast (for drift reminders). */
  recordObserved(path: string, p: number): void;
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
        const r = await checkMarket(f.market!, host.kalshiBase());
        if (r.resolution) {
          const file = host.app.vault.getAbstractFileByPath(f.path);
          if (file instanceof TFile) {
            await resolveForecast(host.app, file, r.resolution.result, f.market!.provider);
            report.resolved.push({ question: f.question, result: r.resolution.result, path: f.path });
          }
        } else if (r.p !== undefined) {
          host.recordObserved(f.path, r.p);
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
