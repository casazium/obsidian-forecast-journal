/**
 * Forecast history: every (your probability, market price) pair you've committed, with its time.
 *
 * Stored in frontmatter as readable strings so it shows sensibly in Obsidian's Properties panel:
 *   history:
 *     - "2026-12-06 11:04 · me 33% · mkt 41.05%"
 *     - "2026-12-09 08:30 · me 30% · mkt 44%"
 */
export interface HistoryPoint {
  /** ms epoch (local time) */
  t: number;
  /** Yes/no: your probability of YES. Multiple choice: the largest of `ps`. */
  p: number;
  m?: number;
  /** Multiple choice only: your probability for each option, in the note's `options` order. */
  ps?: number[];
  /** Multiple choice linked to a market event: the market's probability for each option, same order. */
  ms?: number[];
}

const pad = (n: number) => String(n).padStart(2, "0");

export function stamp(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "2026-12-06 11:04" or "2026-12-06" (local) -> ms. */
export function parseStamp(s: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(s.trim());
  if (!m) return undefined;
  const t = new Date(+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 0, m[5] ? +m[5] : 0).getTime();
  return Number.isFinite(t) ? t : undefined;
}

const pct = (p: number) => `${Number((p * 100).toFixed(2))}%`;

/**
 * "2026-12-06 11:04 · me 33% · mkt 41%", or for multiple choice "2026-12-06 11:04 · me 50% / 30% / 20%",
 * with " · mkt 45% / 35% / 20%" when it's linked to a market event.
 */
export function formatPoint(h: HistoryPoint): string {
  const me = h.ps ? h.ps.map(pct).join(" / ") : pct(h.p);
  const mkt = h.ps ? (h.ms?.length === h.ps.length ? h.ms.map(pct).join(" / ") : undefined) : h.m !== undefined ? pct(h.m) : undefined;
  return `${stamp(h.t)} · me ${me}${mkt !== undefined ? ` · mkt ${mkt}` : ""}`;
}

const LIST = String.raw`[\d.]+%(?:\s*\/\s*[\d.]+%)*`;
const POINT_RE = new RegExp(String.raw`^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2})\s*·\s*me\s*(${LIST})(?:\s*·\s*mkt\s*(${LIST}))?`);
const pcts = (s: string) => s.split("/").map((x) => Number(x.trim().replace(/%$/, "")) / 100);
const inRange = (xs: number[]) => xs.every((p) => p >= 0 && p <= 1);

export function parsePoint(s: unknown): HistoryPoint | undefined {
  if (typeof s !== "string") return undefined;
  const m = POINT_RE.exec(s.trim());
  if (!m) return undefined;
  const t = parseStamp(m[1]);
  const all = pcts(m[2]);
  const mk = m[3] !== undefined ? pcts(m[3]) : undefined;
  if (t === undefined || !inRange(all)) return undefined;
  // A market part that doesn't fit (wrong count, out of range) is dropped, keeping your own numbers.
  const fits = mk !== undefined && mk.length === all.length && inRange(mk);
  if (all.length > 1) return { t, p: Math.max(...all), ps: all, ...(fits ? { ms: mk } : {}) };
  return { t, p: all[0], ...(fits ? { m: mk[0] } : {}) };
}

export function parseHistory(v: unknown): HistoryPoint[] {
  if (!Array.isArray(v)) return [];
  return v.map(parsePoint).filter((x): x is HistoryPoint => !!x).sort((a, b) => a.t - b.t);
}

/** Log lines written by the plugin: "- 2026-12-06 11:04 · created · me 33.0% · market 41.0%". */
const LOG_RE = /^- (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) · (created|updated) · me ([\d.]+)%(?: · market ([\d.]+)%)?/;

export function parseLog(text: string): HistoryPoint[] {
  const out: HistoryPoint[] = [];
  for (const line of text.split("\n")) {
    const m = LOG_RE.exec(line.trim());
    if (!m) continue;
    const t = parseStamp(m[1]);
    if (t === undefined) continue;
    out.push({ t, p: Number(m[3]) / 100, ...(m[4] !== undefined ? { m: Number(m[4]) / 100 } : {}) });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * Best history we can build when a note has no `history` field: its Log lines (with the exact
 * first/last values from frontmatter, since the log rounds), or else just the initial and latest pairs.
 */
export function synthesizeHistory(
  fm: { created?: string; updated?: string; forecast: number; marketP?: number; forecastInitial?: number; marketPInitial?: number },
  logText?: string,
): HistoryPoint[] {
  const fromLog = logText ? parseLog(logText) : [];
  if (fromLog.length) {
    if (fm.forecastInitial !== undefined) { fromLog[0].p = fm.forecastInitial; if (fm.marketPInitial !== undefined) fromLog[0].m = fm.marketPInitial; }
    const last = fromLog[fromLog.length - 1];
    last.p = fm.forecast;
    if (fm.marketP !== undefined) last.m = fm.marketP; else delete last.m;
    return fromLog;
  }
  const t0 = parseStamp(fm.created ?? "") ?? parseStamp(fm.updated ?? "");
  const t1 = parseStamp(fm.updated ?? "") ?? t0;
  if (t0 === undefined || t1 === undefined) return [];
  const first: HistoryPoint = { t: t0, p: fm.forecastInitial ?? fm.forecast, ...(fm.marketPInitial ?? fm.marketP) !== undefined ? { m: (fm.marketPInitial ?? fm.marketP)! } : {} };
  const latest: HistoryPoint = { t: t1, p: fm.forecast, ...(fm.marketP !== undefined ? { m: fm.marketP } : {}) };
  return t1 > t0 && (latest.p !== first.p || latest.m !== first.m) ? [first, latest] : [latest.t >= first.t ? latest : first];
}
