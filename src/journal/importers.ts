import { csvObjects } from "./csv";
import { HistoryPoint } from "./history";
import { MAX_OPTIONS } from "./schema";

/**
 * Importers for forecasts kept elsewhere. Each turns a file's text into ImportedForecasts, which
 * `importForecasts` (store.ts) writes as ordinary forecast notes: yes/no questions, and Fatebook's
 * multiple-choice questions (see `fatebookMulti`).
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
  /** Your forecasts, oldest first; never empty. No market prices. Multiple choice: each point has `ps`. */
  history: HistoryPoint[];
  /** Multiple choice only: the options, in the order of each point's `ps`. */
  options?: string[];
  /** Multiple choice only, when resolved: the index of the option that won. */
  winner?: number;
  /** YYYY-MM-DD */
  resolves?: string;
  status: "open" | "resolved" | "void";
  /** Yes/no only, when resolved. */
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
  resolvedAt: "resolved at", notes: "question notes", tags: "question tags", brier: "your brier score for this question",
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
  const questions = new Map<string, { rows: Record<string, string>[]; all: Record<string, string>[] }>();
  for (const r of rows) {
    // No question id in the export: title + creation time identifies a question.
    const key = `${r[FATEBOOK.qAt]}|${r[FATEBOOK.title]}`;
    if (!questions.has(key)) questions.set(key, { rows: [], all: [] });
    const q = questions.get(key)!;
    // Everyone's rows on a multiple-choice question say how each option resolved, even ones you didn't forecast.
    if (r[FATEBOOK.option]) q.all.push(r);
    if (r[FATEBOOK.by] !== me) { count(skipped, "forecasts by other people"); continue; }
    q.rows.push(r);
  }

  const forecasts: ImportedForecast[] = [];
  for (const [key, { rows: qs, all }] of questions) {
    if (!qs.length) continue;
    if (qs.some((r) => r[FATEBOOK.option])) {
      if (qs.some((r) => !r[FATEBOOK.option])) { count(skipped, "questions with both yes/no and multiple-choice forecasts"); continue; }
      const out = fatebookMulti(key, qs, all);
      if (typeof out === "string") count(skipped, out);
      else forecasts.push(...out);
      continue;
    }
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

/** How far your option forecasts may add up past 100% and still be one forecast for an exclusive question. */
const SUM_SLACK = 0.005;

/** Option forecasts made this close together (ms) are one update: you change options one by one, not all at once. */
const SAME_UPDATE = 60_000;

/** The last time of each update: a time starts a new one when it's over SAME_UPDATE after the current one's first. */
function updateTimes(times: number[]): number[] {
  const out: number[] = [];
  let start = -Infinity;
  for (const t of [...times].sort((a, b) => a - b)) {
    if (t - start > SAME_UPDATE) { out.push(t); start = t; }
    else out[out.length - 1] = t;
  }
  return out;
}

/** The question-level fields every note from a Fatebook question shares: resolve-by, topic and notes. */
function fatebookCommon(first: Record<string, string>): Pick<ImportedForecast, "resolves" | "topic" | "notes"> {
  const tags = first[FATEBOOK.tags].split(";").map((s) => s.trim()).filter(Boolean);
  const resolves = utcDay(first[FATEBOOK.resolveBy]);
  return {
    ...(resolves ? { resolves } : {}),
    ...(tags.length ? { topic: tags[0] } : {}),
    ...(first[FATEBOOK.notes] ? { notes: first[FATEBOOK.notes] } : {}),
  };
}

/**
 * A Fatebook multiple-choice question, from your rows (`mine`) and everyone's (`all`, which say how each
 * option resolved). The export has one row per option forecast and doesn't say whether the question is
 * exclusive (one answer wins) or not, so it's read from the forecasts and resolutions:
 *
 * - Not exclusive (more than one option resolved YES, or your forecasts after an update add up past 100%):
 *   each option is its own yes/no question, "Title: Option".
 * - Exclusive: one multiple-choice forecast over the options you forecast, plus Other for whatever's left
 *   (Fatebook adds an Other answer to every exclusive question). An option resolved YES wins; one you
 *   didn't forecast counts as Other. Every option resolved NO means Other won, or the question was
 *   ambiguous: Fatebook writes both the same way, but only a scored question has your Brier score, so
 *   without one it's void.
 *
 * Returns the forecasts, or why the question was left out.
 */
function fatebookMulti(key: string, mine: Record<string, string>[], all: Record<string, string>[]): ImportedForecast[] | string {
  const title = mine[0][FATEBOOK.title] || "(untitled)";
  const common = fatebookCommon(mine[0]);
  const opt = (r: Record<string, string>) => r[FATEBOOK.option].trim();
  const res = (r: Record<string, string>) => r[FATEBOOK.resolution].trim().toUpperCase();

  // Each option's forecasts (oldest first, one per moment), in the order the options first appear.
  const series = new Map<string, HistoryPoint[]>();
  for (const r of mine) {
    const t = parseUtc(r[FATEBOOK.at]), p = prob(r[FATEBOOK.p]);
    if (!opt(r) || t === undefined || p === undefined) continue;
    if (!series.has(opt(r))) series.set(opt(r), []);
    series.get(opt(r))!.push({ t, p });
  }
  for (const [o, h] of series) series.set(o, dedupeHistory(h));
  const options = [...series.keys()];
  if (!options.length) return "questions with no readable forecast";
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) return "multiple-choice questions with two options of the same name";

  // How each option resolved (any row on it says), and when.
  const state = new Map<string, { res: string; at?: number }>();
  for (const r of [...all, ...mine]) {
    if (!opt(r) || !res(r) || state.has(opt(r).toLowerCase())) continue;
    state.set(opt(r).toLowerCase(), { res: res(r), at: parseUtc(r[FATEBOOK.resolvedAt]) });
  }
  const yes = [...state.entries()].filter(([, s]) => s.res === "YES");

  // Your forecast after each update: every option's latest, once each has one. Halfway through an update
  // the options can add up to anything, so only where it ends counts.
  const times = updateTimes([...series.values()].flatMap((h) => h.map((x) => x.t)));
  const latest = (o: string, t: number) => series.get(o)!.filter((x) => x.t <= t).pop()?.p;
  const moments = times.map((t) => ({ t, ps: options.map((o) => latest(o, t)) }))
    .filter((m): m is { t: number; ps: number[] } => m.ps.every((p) => p !== undefined));
  const exclusive = yes.length <= 1 && moments.every((m) => m.ps.reduce((a, b) => a + b, 0) <= 1 + SUM_SLACK);

  if (!exclusive) {
    return options.map((o) => {
      const s = state.get(o.toLowerCase());
      const status = s?.res === "YES" || s?.res === "NO" ? "resolved" : s?.res === "AMBIGUOUS" ? "void" : "open";
      return {
        source: "fatebook" as const, id: `${key}|${o}`, question: `${title}: ${o}`, history: series.get(o)!, status,
        ...(status === "resolved" ? { result: s!.res === "YES" ? "yes" as const : "no" as const } : {}),
        ...(status !== "open" && s?.at !== undefined ? { resolvedAt: s.at } : {}),
        ...common,
      };
    });
  }

  // Exclusive. Who won: an option of yours, Other (an option you didn't forecast, or every one NO), or nobody yet.
  const seen = [...state.keys()];
  const allOptionNames = new Set([...options.map((o) => o.toLowerCase()), ...all.map((r) => opt(r).toLowerCase()).filter(Boolean)]);
  const everyNo = allOptionNames.size > 0 && [...allOptionNames].every((o) => state.get(o)?.res === "NO");
  const ambiguous = seen.some((o) => state.get(o)!.res === "AMBIGUOUS");
  const scored = [...all, ...mine].some((r) => (r[FATEBOOK.brier] ?? "").trim() !== "" && Number.isFinite(Number(r[FATEBOOK.brier])));
  const winnerName = yes[0]?.[0];
  type Outcome = { kind: "option"; i: number } | { kind: "other" } | { kind: "void" } | { kind: "open" };
  const outcome: Outcome = ambiguous ? { kind: "void" }
    : winnerName !== undefined ? (options.some((o) => o.toLowerCase() === winnerName) ? { kind: "option", i: options.findIndex((o) => o.toLowerCase() === winnerName) } : { kind: "other" })
    : everyNo ? (scored ? { kind: "other" } : { kind: "void" })
    : { kind: "open" };
  const resolvedAt = outcome.kind === "open" ? undefined
    : (winnerName !== undefined ? state.get(winnerName)?.at : undefined) ?? seen.map((o) => state.get(o)!.at).find((t) => t !== undefined);

  // Other gets what your options leave, and is an option when it ever had any, won, or is needed for two.
  const otherOf = (ps: number[]) => Math.max(0, 1 - ps.reduce((a, b) => a + b, 0));
  const withOther = outcome.kind === "other" || options.length < 2 || moments.some((m) => otherOf(m.ps) >= 0.00005);
  const otherName = ["Other", "Other answer", "Any other answer"].find((n) => !options.some((o) => o.toLowerCase() === n.toLowerCase()))!;
  const names = withOther ? [...options, otherName] : options;
  if (names.length > MAX_OPTIONS) return `multiple-choice questions with more than ${MAX_OPTIONS} options`;
  const history = moments.map(({ t, ps }) => {
    const full = withOther ? [...ps, otherOf(ps)] : ps;
    // Never 0: with nothing on your options, Other has it all.
    const sum = full.reduce((a, b) => a + b, 0);
    const norm = full.map((p) => p / sum);
    return { t, p: Math.max(...norm), ps: norm };
  });
  if (!history.length) return "questions with no readable forecast";
  const winner = outcome.kind === "option" ? outcome.i : outcome.kind === "other" ? names.length - 1 : undefined;
  const status = outcome.kind === "open" ? "open" : outcome.kind === "void" ? "void" : "resolved";
  return [{
    source: "fatebook", id: key, question: title, history, options: names, status,
    ...(winner !== undefined ? { winner } : {}),
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
    ...common,
  }];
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
  const m = r.forecasts.filter((f) => f.options).length, b = n - m;
  const plural = (k: number) => (k === 1 ? "" : "s");
  const kinds = !m ? `${n} yes/no question${plural(n)}` : !b ? `${m} multiple-choice question${plural(m)}`
    : `${b} yes/no and ${m} multiple-choice question${plural(m)}`;
  const head = `${kinds}${parts.length ? ` (${parts.join(", ")})` : ""} in this ${r.format}.`;
  const skip = r.skipped.map((s) => `${s.n} ${s.reason}`).join(", ");
  return skip ? `${head} Left out: ${skip}.` : head;
}
