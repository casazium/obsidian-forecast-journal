import { csvObjects } from "./csv";
import { HistoryPoint } from "./history";

/**
 * Importers for forecasts kept elsewhere. Each turns a file's text into ImportedForecasts, which
 * `importForecasts` (store.ts) writes as ordinary forecast notes. Only binary (yes/no) questions come in.
 *
 * - Fatebook: the CSV from "Export all your predictions" (one row per forecast, everyone's forecasts on
 *   every question you can see; you pick which forecaster you are).
 * - PredictionBook (retired in 2024): the JSON from its API (`/api/my_predictions`, every response you
 *   made), or the CSV from "My predictions" (`mine.csv`: one averaged confidence per prediction, no history).
 */

export type ImportSource = "fatebook" | "predictionbook";

export interface ImportedForecast {
  source: ImportSource;
  /** Stable id within the source, so importing the same file twice doesn't duplicate notes. */
  id: string;
  question: string;
  /** Your forecasts, oldest first; never empty. No market prices. */
  history: HistoryPoint[];
  /** YYYY-MM-DD */
  resolves?: string;
  status: "open" | "resolved" | "void";
  result?: "yes" | "no";
  /** ms */
  resolvedAt?: number;
  topic?: string;
  notes?: string;
}

export interface ImportResult {
  source: ImportSource;
  format: string;
  forecasts: ImportedForecast[];
  /** Why rows or questions were left out, with counts, for the preview. */
  skipped: { reason: string; n: number }[];
  /** Fatebook only: everyone who forecast in the file, most forecasts first. */
  forecasters?: string[];
}

export class ImportError extends Error {}

const FATEBOOK = {
  title: "question title", option: "multiple choice option", by: "forecast created by", p: "forecast (scale = 0-1)",
  at: "forecast created at", qAt: "question created at", resolveBy: "question resolve by", resolution: "resolution",
  resolvedAt: "resolved at", notes: "question notes", tags: "question tags",
} as const;

/**
 * Dates as Fatebook writes them ("2024-03-05 14:07:3", seconds unpadded, server time = UTC) or ISO 8601.
 * Without a zone they are read as UTC. Returns ms, or undefined if it isn't a date.
 */
export function parseUtc(s: string | null | undefined): number | undefined {
  if (!s) return undefined;
  const t = s.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(t);
  if (!m) return undefined;
  const [, y, mo, d, h = "0", mi = "0", sec = "0", zone] = m;
  if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31 || +h > 23 || +mi > 59 || +sec > 59) return undefined;
  let ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +sec);
  if (new Date(ms).getUTCDate() !== +d) return undefined; // Feb 30 and the like
  if (zone && zone.toUpperCase() !== "Z") {
    const z = /([+-])(\d{2}):?(\d{2})/.exec(zone)!;
    ms -= (z[1] === "-" ? -1 : 1) * (+z[2] * 60 + +z[3]) * 60_000;
  }
  return ms;
}

/** The YYYY-MM-DD (UTC) of a date string, for `resolves`. */
const utcDay = (s: string | null | undefined) => {
  const t = parseUtc(s);
  return t === undefined ? undefined : new Date(t).toISOString().slice(0, 10);
};

/** A probability from 0–1 (Fatebook) or 0–100 (PredictionBook, `percent`). */
const prob = (v: unknown, percent = false): number | undefined => {
  if (v === null || v === undefined || v === "") return undefined;
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.trim()) : NaN;
  if (!Number.isFinite(n)) return undefined;
  const p = percent ? n / 100 : n;
  return p >= 0 && p <= 1 ? Math.round(p * 1e6) / 1e6 : undefined;
};

/** Same time twice (a double submit): keep the later entry in the file. Sorted oldest first. */
function dedupeHistory(h: HistoryPoint[]): HistoryPoint[] {
  const byT = new Map<number, HistoryPoint>();
  for (const pt of h) byT.set(pt.t, pt);
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

const count = (skipped: Map<string, number>, reason: string, n = 1) => skipped.set(reason, (skipped.get(reason) ?? 0) + n);
const skippedList = (m: Map<string, number>) => [...m.entries()].map(([reason, n]) => ({ reason, n }));

/** Fatebook's export CSV. Pass `who` (a name from `forecasters`) to import that person's forecasts. */
export function parseFatebook(text: string, who?: string): ImportResult {
  const rows = csvObjects(text);
  const byName = new Map<string, number>();
  for (const r of rows) if (r[FATEBOOK.by]) byName.set(r[FATEBOOK.by], (byName.get(r[FATEBOOK.by]) ?? 0) + 1);
  const forecasters = [...byName.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([n]) => n);
  const me = who ?? forecasters[0];

  const skipped = new Map<string, number>();
  const questions = new Map<string, { rows: Record<string, string>[] }>();
  for (const r of rows) {
    if (r[FATEBOOK.option]) { count(skipped, "multiple-choice forecasts (not supported)"); continue; }
    if (r[FATEBOOK.by] !== me) { count(skipped, "forecasts by other people"); continue; }
    // No question id in the export: title + creation time identifies a question.
    const key = `${r[FATEBOOK.qAt]}|${r[FATEBOOK.title]}`;
    if (!questions.has(key)) questions.set(key, { rows: [] });
    questions.get(key)!.rows.push(r);
  }

  const forecasts: ImportedForecast[] = [];
  for (const [key, { rows: qs }] of questions) {
    const first = qs[0];
    const history = dedupeHistory(qs.flatMap((r) => {
      const t = parseUtc(r[FATEBOOK.at]), p = prob(r[FATEBOOK.p]);
      return t !== undefined && p !== undefined ? [{ t, p }] : [];
    }));
    if (!history.length) { count(skipped, "questions with no readable forecast"); continue; }
    const res = first[FATEBOOK.resolution].toUpperCase();
    const status = res === "YES" || res === "NO" ? "resolved" : res === "AMBIGUOUS" ? "void" : "open";
    const tags = first[FATEBOOK.tags].split(";").map((s) => s.trim()).filter(Boolean);
    forecasts.push({
      source: "fatebook", id: key, question: first[FATEBOOK.title] || "(untitled)", history,
      resolves: utcDay(first[FATEBOOK.resolveBy]), status,
      ...(status === "resolved" ? { result: res === "YES" ? "yes" as const : "no" as const } : {}),
      ...(status !== "open" ? { resolvedAt: parseUtc(first[FATEBOOK.resolvedAt]) } : {}),
      ...(tags.length ? { topic: tags[0] } : {}),
      ...(first[FATEBOOK.notes] ? { notes: first[FATEBOOK.notes] } : {}),
    });
  }
  return { source: "fatebook", format: "Fatebook CSV", forecasts, skipped: skippedList(skipped), forecasters };
}

interface PbResponse { confidence?: number | null; created_at?: string; user_id?: number | string }
interface PbPrediction {
  id?: number | string; uuid?: string; description?: string; created_at?: string; deadline?: string;
  outcome?: boolean | null; withdrawn?: boolean; last_judgement_at?: string | null; creator_id?: number | string;
  mean_confidence?: number | string | null; responses?: PbResponse[];
}

/** PredictionBook's API JSON: `{ user, predictions: [...] }`, a bare array, or an array of such pages. */
export function parsePredictionBookJson(text: string): ImportResult {
  let data: unknown;
  try { data = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { throw new ImportError("This isn't valid JSON."); }
  const pages = Array.isArray(data) && data.every((d) => d && typeof d === "object" && "predictions" in d) ? data : [data];
  const skipped = new Map<string, number>();
  const forecasts: ImportedForecast[] = [];
  const seen = new Set<string>();
  for (const page of pages as unknown[]) {
    const userId = (page as { user?: { user_id?: number | string } })?.user?.user_id;
    const preds = Array.isArray(page) ? page : (page as { predictions?: unknown })?.predictions;
    if (!Array.isArray(preds)) throw new ImportError("No predictions found: expected PredictionBook's API JSON ({ \"predictions\": [...] }).");
    for (const raw of preds as PbPrediction[]) {
      if (!raw || typeof raw !== "object") { count(skipped, "entries that aren't predictions"); continue; }
      const id = String(raw.uuid ?? raw.id ?? `${raw.created_at}|${raw.description}`);
      if (seen.has(id)) continue;
      seen.add(id);
      // Your responses: the API user's if the file says who that is, else the prediction's creator's.
      const mine = String(userId ?? raw.creator_id ?? "");
      const history = dedupeHistory((raw.responses ?? []).flatMap((r) => {
        if (mine && String(r.user_id) !== mine) return [];
        const t = parseUtc(r.created_at), p = prob(r.confidence, true);
        return t !== undefined && p !== undefined ? [{ t, p }] : [];
      }));
      if (!history.length) { count(skipped, "predictions with no confidence of yours"); continue; }
      forecasts.push(pbForecast(raw, id, history));
    }
  }
  return { source: "predictionbook", format: "PredictionBook JSON", forecasts, skipped: skippedList(skipped) };
}

function pbForecast(raw: PbPrediction, id: string, history: HistoryPoint[]): ImportedForecast {
  const outcome = raw.outcome === true || String(raw.outcome).toLowerCase() === "true" ? "yes"
    : raw.outcome === false || String(raw.outcome).toLowerCase() === "false" ? "no" : undefined;
  const withdrawn = raw.withdrawn === true || String(raw.withdrawn).toLowerCase() === "true";
  const status = withdrawn ? "void" : outcome ? "resolved" : "open";
  return {
    source: "predictionbook", id, question: raw.description?.trim() || "(untitled)", history,
    resolves: utcDay(raw.deadline), status,
    ...(status === "resolved" ? { result: outcome } : {}),
    ...(status !== "open" ? { resolvedAt: parseUtc(raw.last_judgement_at ?? undefined) } : {}),
  };
}

/** PredictionBook's `mine.csv`: one row per prediction, with only the mean confidence. */
export function parsePredictionBookCsv(text: string): ImportResult {
  const skipped = new Map<string, number>();
  const forecasts: ImportedForecast[] = [];
  for (const r of csvObjects(text)) {
    const t = parseUtc(r.created_at), p = prob(r.mean_confidence, true);
    if (t === undefined || p === undefined) { count(skipped, "predictions with no confidence or date"); continue; }
    const id = r.uuid || r.id || `${r.created_at}|${r.description}`;
    forecasts.push(pbForecast(r, id, [{ t, p }]));
  }
  return { source: "predictionbook", format: "PredictionBook CSV (average confidence only)", forecasts, skipped: skippedList(skipped) };
}

/** Works out which export a file is and parses it. Throws ImportError if it's none of them. */
export function parseImport(text: string, who?: string): ImportResult {
  const body = text.replace(/^\uFEFF/, "").trimStart();
  if (body.startsWith("{") || body.startsWith("[")) return parsePredictionBookJson(body);
  const header = body.split(/\r?\n/, 1)[0].toLowerCase();
  if (header.includes(FATEBOOK.title) && header.includes(FATEBOOK.p)) return parseFatebook(body, who);
  if (header.includes("description") && header.includes("mean_confidence")) return parsePredictionBookCsv(body);
  throw new ImportError("Not a file this can import. Use Fatebook's \"Export all your predictions\" CSV, or PredictionBook's API JSON or \"mine.csv\".");
}

/** One line for the import preview: what's in the file and what was left out. */
export function describeImport(r: ImportResult): string {
  const n = r.forecasts.length;
  const by = (s: ImportedForecast["status"]) => r.forecasts.filter((f) => f.status === s).length;
  const parts = [[by("resolved"), "resolved"], [by("void"), "void"], [by("open"), "open"]].filter(([k]) => k).map(([k, w]) => `${k} ${w}`);
  const head = `${n} yes/no question${n === 1 ? "" : "s"}${parts.length ? ` (${parts.join(", ")})` : ""} in this ${r.format}.`;
  const skip = r.skipped.map((s) => `${s.n} ${s.reason}`).join(", ");
  return skip ? `${head} Left out: ${skip}.` : head;
}
