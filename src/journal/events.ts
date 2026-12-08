import { MarketSpec, PROVIDER_NAME } from "../types";
import { MAX_OPTIONS, fmtPct } from "./schema";

/**
 * Market events for multiple-choice forecasts: a Kalshi event or Polymarket event is a set of yes/no
 * markets, one per answer ("Who will be the next Pope?" has one market per candidate). A Manifold multiple
 * choice question is read the same way, its answers standing in for the markets. Everything here
 * is pure, so it can be tested without the network; markets.ts reads the events.
 */

/** Where one answer's market stands: still trading, or settled YES / NO / void. */
export type AnswerState = "open" | "yes" | "no" | "void";

export interface EventAnswer {
  /** The answer's own market: Kalshi market ticker or Polymarket market slug (a Manifold answer's id). */
  id: string;
  /** What the answer is ("Pietro Parolin"). */
  name: string;
  /** Its YES price now (0..1), if it has one. */
  p?: number;
  state: AnswerState;
}

export interface MarketEvent {
  /** The event itself: Kalshi event ticker or Polymarket event slug. */
  spec: MarketSpec;
  title: string;
  /** Only one answer can win (Kalshi `mutually_exclusive`, Polymarket `negRisk`). */
  exclusive: boolean;
  answers: EventAnswer[];
  /** Expected resolution, YYYY-MM-DD. */
  endDate?: string;
  url?: string;
}

/** Name of the option that covers every answer you didn't pick (and "none of them"). */
export const OTHER = "Other";
/** Most answers you can pick: one option is kept for Other. */
export const MAX_PICKED = MAX_OPTIONS - 1;

/** Why an event can't back a multiple-choice forecast, or undefined if it can. */
export function eventProblem(e: MarketEvent): string | undefined {
  const manifold = e.spec.provider === "manifold";
  if (!e.exclusive) {
    return manifold
      ? "More than one answer to this question can win (its answers don't add up to 100%), so it can't be a multiple-choice forecast."
      : "More than one answer in this event can win, so it can't be a multiple-choice forecast. Link one of its markets to a yes/no forecast instead.";
  }
  if (e.answers.filter((a) => a.state === "open").length < 2) return `This ${manifold ? "question" : "event"} has fewer than two answers still trading.`;
  return undefined;
}

/**
 * The answers to offer, most likely first (by price; unpriced last, then by name), or alphabetically in
 * blind mode so the order can't hint at the market. Only answers still trading.
 */
export function answerChoices(e: MarketEvent, blind = false): EventAnswer[] {
  const open = e.answers.filter((a) => a.state === "open");
  const byName = (a: EventAnswer, b: EventAnswer) => a.name.localeCompare(b.name);
  return [...open].sort(blind ? byName : (a, b) => (b.p ?? -1) - (a.p ?? -1) || byName(a, b));
}

/** The answers ticked to start with: the most likely ones, up to MAX_PICKED. */
export function defaultPicks(e: MarketEvent): string[] {
  return answerChoices(e).slice(0, MAX_PICKED).map((a) => a.id);
}

const round4 = (p: number) => Math.round(p * 10000) / 10000;

/** Rounded to 4 places, the largest nudged so they still sum to exactly 1. */
export function roundToOne(ps: number[]): number[] {
  const r = ps.map(round4);
  const k = r.indexOf(Math.max(...r));
  r[k] = round4(r[k] + 1 - r.reduce((a, b) => a + b, 0));
  return r;
}

export interface EventOptions {
  /** Option names, in the order picked, then Other if any answer was left out. */
  options: string[];
  /** The market behind each option ("" for Other). */
  optionMarkets: string[];
}

/**
 * Options for the picked answers (ids, in the order given). Other is added unless every answer still
 * trading was picked. Names are made unique: a market called "Other" (Polymarket has them) becomes the
 * real answer, and the catch-all is then "Any other"; repeated names get " (2)", " (3)"...
 */
export function eventOptions(e: MarketEvent, picked: string[]): EventOptions | string {
  const ids = [...new Set(picked)];
  if (ids.length < 1) return "Pick at least one answer.";
  if (ids.length > MAX_PICKED) return `Pick at most ${MAX_PICKED} answers (the last option is kept for ${OTHER}).`;
  const byId = new Map(e.answers.map((a) => [a.id, a]));
  const chosen = ids.map((id) => byId.get(id));
  if (chosen.some((a) => !a)) return "That answer isn't in this event.";
  const openIds = e.answers.filter((a) => a.state === "open").map((a) => a.id);
  const withOther = openIds.some((id) => !ids.includes(id));
  if (!withOther && ids.length < 2) return "Pick at least two answers.";
  const names: string[] = [];
  const seen = new Set<string>();
  const unique = (n: string) => {
    let name = n, k = 2;
    while (seen.has(name.toLowerCase())) name = `${n} (${k++})`;
    seen.add(name.toLowerCase());
    return name;
  };
  for (const a of chosen) names.push(unique(a!.name.trim() || a!.id));
  const options = withOther ? [...names, unique(seen.has(OTHER.toLowerCase()) ? `Any ${OTHER.toLowerCase()}` : OTHER)] : names;
  return { options, optionMarkets: withOther ? [...ids, ""] : ids };
}

/**
 * The market's probability for each option, summing to 1: each answer's price, scaled down if the
 * event's prices add up to more than 100% (they carry a margin), with Other taking what's left. Without
 * an Other option the picked prices are scaled to add up to 100%. Undefined if a picked answer has no
 * price, or nothing is priced.
 */
export function marketProbs(e: MarketEvent, optionMarkets: string[]): number[] | undefined {
  const byId = new Map(e.answers.map((a) => [a.id, a]));
  const prices = optionMarkets.map((id) => (id ? byId.get(id)?.p : 0));
  if (prices.some((p) => p === undefined || !(p >= 0 && p <= 1))) return undefined;
  const ps = prices as number[];
  const hasOther = optionMarkets.includes("");
  if (!hasOther) {
    const sum = ps.reduce((a, b) => a + b, 0);
    return sum > 0 ? roundToOne(ps.map((p) => p / sum)) : undefined;
  }
  const total = e.answers.filter((a) => a.state === "open").reduce((a, x) => a + (x.p ?? 0), 0);
  const scale = Math.max(1, total);
  const scaled = ps.map((p) => p / scale);
  const rest = Math.max(0, 1 - scaled.reduce((a, b) => a + b, 0));
  return roundToOne(optionMarkets.map((id, i) => (id ? scaled[i] : rest)));
}

export type EventResolution = { winner: number } | { result: "void" } | null;

/**
 * Has the event settled, and which option won? The option for the answer that settled YES; Other if it
 * was an answer you didn't pick, or every answer settled NO ("none of them"). Void if every answer was
 * voided, or if the winner has no option (no Other, e.g. an answer added after you picked). Still open
 * (null) while any answer trades, or if more than one settled YES (left for you to sort out).
 */
export function eventResolution(e: MarketEvent, optionMarkets: string[]): EventResolution {
  const yes = e.answers.filter((a) => a.state === "yes");
  const other = optionMarkets.indexOf("");
  if (yes.length > 1) return null;
  if (yes.length === 1) {
    const i = optionMarkets.indexOf(yes[0].id);
    if (i >= 0) return { winner: i };
    return other >= 0 ? { winner: other } : { result: "void" };
  }
  if (!e.answers.length || e.answers.some((a) => a.state === "open")) return null;
  if (e.answers.every((a) => a.state === "void")) return { result: "void" };
  return other >= 0 ? { winner: other } : { result: "void" };
}

/** The largest move of any option's market probability, from `before` to `now` (same length). */
export function biggestMove(before: number[], now: number[]): { i: number; delta: number } | undefined {
  if (before.length !== now.length || !before.length) return undefined;
  let best = { i: 0, delta: now[0] - before[0] };
  now.forEach((p, i) => { if (Math.abs(p - before[i]) > Math.abs(best.delta)) best = { i, delta: p - before[i] }; });
  return best;
}

/** The line New forecast shows after looking up an event: "Kalshi event: Who will … · 8 answers trading · ends 2027-01-01". */
export function describeEvent(e: MarketEvent): string {
  const n = e.answers.filter((a) => a.state === "open").length;
  return `${PROVIDER_NAME[e.spec.provider]} ${e.spec.provider === "manifold" ? "question" : "event"}: ${e.title} · ${n} answer${n === 1 ? "" : "s"} trading${e.endDate ? ` · ends ${e.endDate}` : ""}`;
}

/**
 * The message after saving a multiple-choice forecast: with the market's probabilities when it's
 * linked (in blind mode, the reveal of where the market was).
 */
export function savedMultiMessage(options: string[], ms: number[] | undefined, blind = false): string {
  if (!ms || ms.length !== options.length) return `Forecast saved: ${options.length} options`;
  const mk = options.map((o, i) => `${o} ${fmtPct(ms[i])}`).join(", ");
  return blind ? `Forecast saved. The market had ${mk}.` : `Forecast saved: ${options.length} options (market: ${mk})`;
}

/** Your probabilities kept by option name when the picked answers change (new ones start blank). */
export function carryOver(rows: { name: string; p: string }[], names: string[]): { name: string; p: string }[] {
  const typed = new Map(rows.map((r) => [r.name.toLowerCase(), r.p]));
  return names.map((name) => ({ name, p: typed.get(name.toLowerCase()) ?? "" }));
}

/** Picks kept from before (still trading in the refreshed event), in the event's choice order. */
export function keepPicks(e: MarketEvent, picks: string[], blind = false): string[] {
  const want = new Set(picks);
  return answerChoices(e, blind).filter((a) => want.has(a.id)).map((a) => a.id).slice(0, MAX_PICKED);
}
