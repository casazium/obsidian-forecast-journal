import { requestUrl } from "obsidian";
import { MANIFOLD, toNum } from "../api";
import { ANY_TOPIC, manifoldTopic, notFoundMessage, topicsOf } from "./practice-topics";
import { CalibrationBin, brier, calibrationBins } from "./scoring";

/**
 * Practice mode: forecast questions that have already resolved on Manifold, then see the answer, your
 * Brier score, and what the market said a week before it closed. Practice records live in the plugin's
 * data, never as notes, so they never touch your real track record.
 */

/** A Manifold market from `search-markets` or `market/{id}` (only the fields used). */
export interface ManifoldResolved {
  id?: string;
  question?: string;
  url?: string;
  outcomeType?: string;
  isResolved?: boolean;
  resolution?: string | null;
  createdTime?: number;
  closeTime?: number;
  resolutionTime?: number;
  uniqueBettorCount?: number;
  textDescription?: string;
  /** Its Manifold topics (only on `market/{id}`). */
  groupSlugs?: unknown;
}

export interface PracticeQuestion {
  id: string;
  question: string;
  url?: string;
  yes: boolean;
  createdTime?: number;
  /** When trading stopped: the earlier of the close and the resolution (ms epoch). */
  closedTime: number;
  bettors: number;
}

export interface PracticeRecord {
  id: string;
  question: string;
  url?: string;
  /** Your probability of YES. */
  p: number;
  /** The market's probability a week before it closed, if known. */
  marketP?: number;
  yes: boolean;
  /** When you answered (ms epoch). */
  at: number;
  /** The practice topics it belongs to (see practice-topics.ts); absent on answers from before topics. */
  topics?: string[];
}

/** Questions with fewer traders than this make a poor benchmark. Questions open a week or less are left out too. */
export const MIN_BETTORS = 20;
/** The market's price this long before close is the benchmark (late prices mostly know the answer). */
export const BENCHMARK_DAYS = 7;
const DAY = 86_400_000;
const PAGE = 100;
/** Popular resolved questions are drawn from the first PAGES × PAGE results (Manifold allows offsets up to 1000). */
export const PAGES = 11;
const TRIES = 3;

async function getJson<T>(url: string): Promise<T> {
  const res = await requestUrl({ url, throw: false });
  if (res.status === 429) throw new Error("Manifold is rate limiting, try again shortly");
  if (res.status >= 400) throw new Error(`Manifold: HTTP ${res.status}`);
  return res.json as T;
}

/** A practice question from a Manifold market, or undefined if it isn't a usable one. */
export function toQuestion(m: ManifoldResolved): PracticeQuestion | undefined {
  if (!m || typeof m !== "object") return undefined;
  if (m.outcomeType !== "BINARY" || m.isResolved !== true) return undefined;
  if (m.resolution !== "YES" && m.resolution !== "NO") return undefined; // CANCEL / MKT don't score
  const id = typeof m.id === "string" ? m.id.trim() : "";
  const question = typeof m.question === "string" ? m.question.trim() : "";
  if (!id || !question) return undefined;
  const bettors = toNum(m.uniqueBettorCount) ?? 0;
  if (bettors < MIN_BETTORS) return undefined;
  const close = toNum(m.closeTime), resolved = toNum(m.resolutionTime);
  const times = [close, resolved].filter((t): t is number => t !== undefined && t > 0);
  if (!times.length) return undefined;
  const created = toNum(m.createdTime);
  const closedTime = Math.min(...times);
  // Open a week or less: no benchmark price, and usually a quick personal or joke question.
  if (created !== undefined && closedTime - created <= BENCHMARK_DAYS * DAY) return undefined;
  return {
    id, question, yes: m.resolution === "YES", closedTime, bettors,
    ...(typeof m.url === "string" && m.url ? { url: m.url } : {}),
    ...(created !== undefined && created > 0 ? { createdTime: created } : {}),
  };
}

/** A page of the most popular resolved yes/no questions, on a practice topic or any. */
export function searchUrl(offset: number, topic: string = ANY_TOPIC): string {
  const slug = manifoldTopic(topic);
  return `${MANIFOLD}/search-markets?term=&filter=resolved&contractType=BINARY&sort=most-popular&limit=${PAGE}&offset=${offset}${slug ? `&topicSlug=${encodeURIComponent(slug)}` : ""}`;
}

/**
 * A random popular resolved yes/no question you haven't practiced on, on a practice topic or any. Tries a
 * few random pages of the most popular resolved questions, then the first page.
 */
export async function fetchQuestion(seen: ReadonlySet<string>, rand: () => number = Math.random, topic: string = ANY_TOPIC): Promise<PracticeQuestion> {
  const pages = [...Array.from({ length: TRIES }, () => Math.min(PAGES - 1, Math.floor(rand() * PAGES))), 0];
  for (const page of pages) {
    const list = await getJson<ManifoldResolved[] | null>(searchUrl(page * PAGE, topic));
    if (!Array.isArray(list)) continue;
    const fresh = list.map(toQuestion).filter((q): q is PracticeQuestion => !!q && !seen.has(q.id));
    if (fresh.length) return fresh[Math.min(fresh.length - 1, Math.floor(rand() * fresh.length))];
  }
  throw new Error(notFoundMessage({ topic }));
}

/** When the benchmark price is taken: BENCHMARK_DAYS before close, or undefined if the question is younger than that. */
export function benchmarkTime(q: PracticeQuestion): number | undefined {
  const t = q.closedTime - BENCHMARK_DAYS * DAY;
  return q.createdTime !== undefined && t <= q.createdTime ? undefined : t;
}

/** The market's probability at the benchmark time: the price after the last trade before it. */
export async function marketBefore(q: PracticeQuestion): Promise<number | undefined> {
  const t = benchmarkTime(q);
  if (t === undefined) return undefined;
  const bets = await getJson<{ probAfter?: unknown }[] | null>(`${MANIFOLD}/bets?contractId=${encodeURIComponent(q.id)}&beforeTime=${t}&limit=1`);
  const p = Array.isArray(bets) ? toNum(bets[0]?.probAfter) : undefined;
  return p !== undefined && p > 0 && p < 1 ? p : undefined;
}

/** What `market/{id}` adds: the description (resolution criteria, which can give the answer away) and its practice topics. */
export interface QuestionDetail { description: string; topics: string[] }

export async function fetchDetail(id: string): Promise<QuestionDetail> {
  const m = await getJson<ManifoldResolved | null>(`${MANIFOLD}/market/${encodeURIComponent(id)}`);
  return { description: typeof m?.textDescription === "string" ? m.textDescription.trim() : "", topics: topicsOf(m?.groupSlugs, "manifold") };
}

/** The question's description. */
export async function fetchDescription(id: string): Promise<string> {
  return (await fetchDetail(id)).description;
}

export interface PracticeStats {
  n: number;
  /** Mean Brier over every answer. */
  you?: number;
  /** Answers that have a market benchmark, and both means over just those. */
  vsMarketN: number;
  youVsMarket?: number;
  market?: number;
  /** How many you got on the right side of 50% (a 50% counts as half). */
  right: number;
  bins: CalibrationBin[];
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined);

export function practiceStats(records: PracticeRecord[], binCount = 5): PracticeStats {
  const ok = records.filter((r) => Number.isFinite(r.p) && r.p >= 0 && r.p <= 1);
  const h2h = ok.filter((r) => r.marketP !== undefined);
  return {
    n: ok.length,
    you: mean(ok.map((r) => brier(r.p, r.yes))),
    vsMarketN: h2h.length,
    youVsMarket: mean(h2h.map((r) => brier(r.p, r.yes))),
    market: mean(h2h.map((r) => brier(r.marketP!, r.yes))),
    right: ok.reduce((a, r) => a + (r.p === 0.5 ? 0.5 : (r.p > 0.5) === r.yes ? 1 : 0), 0),
    bins: calibrationBins(ok.map((r) => ({ p: r.p, yes: r.yes })), binCount),
  };
}

const b3 = (x: number) => x.toFixed(3);
const pct = (p: number) => { const v = p * 100; return `${v.toFixed(v > 0 && v < 100 && (v < 1 || v > 99) ? 1 : 0)}%`; };
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** One line on your practice so far, e.g. "12 practiced · your Brier 0.180 · market 0.150 on the same 10 (lower is better)". */
export function statsLine(s: PracticeStats): string {
  if (!s.n) return "No practice yet. Lower Brier is better: 0 is perfect, 0.25 is always saying 50%.";
  let out = `${s.n} practiced · your Brier ${b3(s.you!)}`;
  if (s.vsMarketN) {
    const same = s.vsMarketN === s.n ? "" : ` (you ${b3(s.youVsMarket!)} on those ${s.vsMarketN})`;
    out += ` · market a week out ${b3(s.market!)}${same}`;
  }
  return `${out} · right side of 50% on ${s.right % 1 ? s.right.toFixed(1) : s.right} of ${s.n} (lower Brier is better)`;
}

/** What you're shown before answering: when it was asked, and the date to forecast as of. */
export function askedLine(q: PracticeQuestion): string {
  const t = benchmarkTime(q);
  const asked = q.createdTime !== undefined ? `Asked ${date(q.createdTime)}; ` : "";
  return t === undefined
    ? `${asked}trading closed ${date(q.closedTime)}. It was open less than ${BENCHMARK_DAYS} days, so there's no market benchmark.`
    : `${asked}trading closed ${date(q.closedTime)}. Forecast as if it's ${date(t)}: the market's price then is your benchmark.`;
}

/** The reveal after answering: the outcome, your score and the market's. */
export function revealLines(q: PracticeQuestion, p: number, marketP: number | undefined): string[] {
  const you = brier(p, q.yes);
  const lines = [`Resolved ${q.yes ? "YES" : "NO"}.`, `You said ${pct(p)}: Brier ${b3(you)}.`];
  if (marketP === undefined) lines.push("No market price from a week before close to compare with.");
  else {
    const mkt = brier(marketP, q.yes);
    const verdict = Math.abs(you - mkt) < 1e-9 ? "A tie with the market." : you < mkt ? "You beat the market." : "The market did better.";
    lines.push(`The market a week before close said ${pct(marketP)}: Brier ${b3(mkt)}. ${verdict}`);
  }
  return lines;
}

export interface PracticeChange { record?: PracticeRecord; skipped?: string }
/** Skipped ids kept, newest last (older skips may come up again, which is harmless). */
export const MAX_SKIPPED = 500;

/**
 * The practice lists after an answer or a skip. A new answer to a question already answered replaces
 * the old one; a skip is remembered once.
 */
export function applyPractice(
  state: { practice?: PracticeRecord[]; practiceSkipped?: string[] }, change: PracticeChange,
): { practice: PracticeRecord[]; practiceSkipped: string[] } {
  let practice = state.practice ?? [];
  let practiceSkipped = state.practiceSkipped ?? [];
  const r = change.record;
  if (r) practice = [...practice.filter((x) => x.id !== r.id), r];
  const id = change.skipped;
  if (id && !practiceSkipped.includes(id)) practiceSkipped = [...practiceSkipped, id].slice(-MAX_SKIPPED);
  return { practice, practiceSkipped };
}
