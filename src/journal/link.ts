import { PROVIDER_NAME } from "../types";
import { EventAnswer, MarketEvent, OTHER, eventProblem, eventResolution, marketProbs } from "./events";
import type { MarketInfo } from "./markets";
import { Forecast, fmtPct } from "./schema";

/**
 * Linking a forecast you've already made to a market (yes/no) or a market event (multiple choice).
 * Everything here is pure: the checks, matching options to an event's answers, and the warnings the
 * Link window shows. store.ts writes the link; scoring.ts compares you with the market from then on.
 */

const DAY = 86_400_000;

/** A gap this big between your forecast and the market is worth a second look at the direction. */
export const GAP_WARNING = 0.4;

export const present = (v: unknown) => v !== undefined && v !== null && !(typeof v === "string" && !v.trim());

/**
 * Why this forecast can't be linked, or undefined if it can. `fm` is the note's raw frontmatter, to catch
 * market fields that are there but couldn't be read (they'd be silently replaced otherwise).
 */
export function linkProblem(f: Forecast, fm: Record<string, unknown>): string | undefined {
  if (f.status !== "open") return `Only open forecasts can be linked; this one is ${f.status === "void" ? "void" : "resolved"}.`;
  if (f.market) return "This forecast is already linked to a market.";
  if (present(fm.market)) return `This note has a market field that can't be read ("${String(fm.market)}"). Fix it or remove it first.`;
  if (f.options && present(fm.option_markets)) return "This note has an option_markets field without a market it fits. Fix it or remove it first.";
  if (!f.history.some((h) => h.t > 0)) return "This forecast has no dates (no created date or history), so when you made it is unknown. Add a created date first.";
  return undefined;
}

/** Why this market can't be linked to a yes/no forecast, or undefined if it can. */
export function marketProblem(i: MarketInfo): string | undefined {
  if (i.closed === "settled") return "This market has already settled.";
  if (i.closed === "closed") return "Trading on this market has closed, so its price no longer moves.";
  if (i.p === undefined) return "This market has no price yet, so there's nothing to compare with.";
  return undefined;
}

/** How many whole days from `now` to a YYYY-MM-DD date (local midnight). */
function daysUntil(date: string, now: number): number {
  const [y, m, d] = date.split("-").map(Number);
  return Math.floor((new Date(y, m - 1, d).getTime() - now) / DAY);
}

/** The late-link warning, if the forecast resolves within `lateDays` of now. */
export function lateWarning(f: { resolves?: string }, lateDays: number, now: number): string | undefined {
  if (!(lateDays > 0) || !f.resolves) return undefined;
  const d = daysUntil(f.resolves, now);
  if (d >= lateDays) return undefined;
  return `This resolves ${d <= 0 ? "about now" : `in ${d} day${d === 1 ? "" : "s"}`}, so the link is late: it will be marked "linked late" on the dashboard, since the outcome is nearly known.`;
}

/** Warnings for linking a yes/no forecast to this market (they don't stop the link). */
export function marketWarnings(f: Forecast, i: MarketInfo, lateDays: number, now = Date.now()): string[] {
  const out: string[] = [];
  if (i.p !== undefined && Math.abs(f.forecast - i.p) > GAP_WARNING) {
    out.push(`You're at ${fmtPct(f.forecast)} and the market at ${fmtPct(i.p)}. Check the market asks your question and not its opposite.`);
  }
  const late = lateWarning(f, lateDays, now);
  if (late) out.push(late);
  return out;
}

/**
 * What to tick before linking a yes/no forecast: your probability has to be for the same thing as the
 * market's YES (or the Polymarket outcome picked). Kalshi and Manifold only have YES to link.
 */
export function sameQuestionLabel(i: MarketInfo): string {
  const side = i.spec.outcome ? ` "${i.spec.outcome}"` : " YES";
  const only = i.spec.provider === "polymarket" ? "" : ` (on ${PROVIDER_NAME[i.spec.provider]} only YES can be linked, so a question that's the opposite of this market can't be)`;
  return `My probability is for this market's${side}${only}.`;
}

// ---------- Multiple choice ----------

/** Lower case, no accents or punctuation, single spaces. */
export function normName(s: string): string {
  return s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Option names that mean the catch-all: every answer not picked, and none of them. */
const CATCH_ALL = new Set(["other", "any other", "others", "anything else", "someone else", "something else", "none of the above"].map(normName));
export const isCatchAll = (name: string) => CATCH_ALL.has(normName(name));

/** `needle` appears in `hay` as whole words. */
const hasWords = (hay: string, needle: string) => !!needle && ` ${hay} `.includes(` ${needle} `);

/**
 * A first guess at the answer behind each option: its id, "" for the catch-all (an option named Other,
 * Any other, …), or null when there's no single clear match. Matching ignores case, accents and
 * punctuation; failing an exact match, an option can match an answer whose name contains it as whole
 * words (Polymarket names some answers by the full question, "Will Alice win?"). An answer two options
 * would match, two answers with the same name, and two catch-all options are left for you to pick.
 */
export function suggestMapping(options: string[], e: MarketEvent): (string | null)[] {
  const answers = e.answers.filter((a) => a.state !== "void");
  const norm = answers.map((a) => normName(a.name));
  const guess = options.map((o): string | null => {
    // An option named like a catch-all is this plugin's Other, even if the event has a market called "Other".
    if (isCatchAll(o)) return "";
    const n = normName(o);
    const exact = answers.filter((_, k) => norm[k] === n);
    if (exact.length) return exact.length === 1 ? exact[0].id : null;
    const within = answers.filter((_, k) => hasWords(norm[k], n));
    return within.length === 1 ? within[0].id : null;
  });
  const counts = new Map<string, number>();
  for (const g of guess) if (g !== null) counts.set(g, (counts.get(g) ?? 0) + 1);
  return guess.map((g) => (g !== null && counts.get(g)! > 1 ? null : g));
}

/** Why this mapping can't be saved, or undefined if it can. `mapping` is as from `suggestMapping`. */
export function mappingProblem(options: string[], mapping: (string | null)[], e: MarketEvent): string | undefined {
  if (mapping.length !== options.length) return "Every option needs an answer.";
  const missing = mapping.findIndex((m) => m === null);
  if (missing >= 0) return `Pick an answer for "${options[missing]}", or make it ${OTHER}.`;
  const ids = mapping as string[];
  if (ids.filter((m) => m === "").length > 1) return `Only one option can be ${OTHER}.`;
  if (!ids.some(Boolean)) return "Match at least one option to an answer.";
  const byId = new Map(e.answers.map((a) => [a.id, a]));
  for (let i = 0; i < ids.length; i++) {
    if (!ids[i]) continue;
    const a = byId.get(ids[i]);
    if (!a) return `"${options[i]}" is matched to an answer that isn't in this event.`;
    const j = ids.indexOf(ids[i]);
    if (j !== i) return `"${options[j]}" and "${options[i]}" are matched to the same answer.`;
    if (a.state === "void") return `"${a.name}" was voided; match "${options[i]}" to another answer, or make it ${OTHER}.`;
  }
  // That's everything parseOptionMarkets (which reads it back) asks for.
  return undefined;
}

/** Why the event can't be linked with this mapping (once the mapping itself is fine), or undefined. */
export function eventLinkProblem(e: MarketEvent, optionMarkets: string[]): string | undefined {
  const p = eventProblem(e);
  if (p) return p;
  if (eventResolution(e, optionMarkets)) return "This event has already settled.";
  if (!marketProbs(e, optionMarkets)) return "Some of the matched answers have no price yet, so there's nothing to compare with.";
  return undefined;
}

const list = (names: string[], max = 4) =>
  names.length <= max ? names.join(", ") : `${names.slice(0, max).join(", ")} and ${names.length - max} more`;

/**
 * Warnings for a mapping (they don't stop the link): no catch-all, so a win by an answer without an
 * option voids the forecast; an option that isn't named like a catch-all standing for every other answer.
 */
export function mappingWarnings(f: Forecast, options: string[], mapping: (string | null)[], e: MarketEvent, lateDays: number, now = Date.now()): string[] {
  const out: string[] = [];
  const used = new Set(mapping.filter((m): m is string => !!m));
  const other = mapping.indexOf("");
  if (other < 0) {
    const left = e.answers.filter((a: EventAnswer) => a.state === "open" && !used.has(a.id)).map((a) => a.name);
    out.push(`No option is ${OTHER}, so the forecast will be voided if ${left.length ? `an answer without an option wins (${list(left)}), ` : ""}an answer added to the event later wins, or none of them does.`);
  } else if (!isCatchAll(options[other])) {
    out.push(`"${options[other]}" will stand for every answer not matched to an option (and for none of them winning), so your ${fmtPct(f.probs?.[other])} for it becomes your probability of all of those.`);
  }
  const late = lateWarning(f, lateDays, now);
  if (late) out.push(late);
  return out;
}

/**
 * The option names to save: the Other option renamed to "Other" (or "Any other", if another option is
 * already called Other) when `rename` is set and it isn't named like a catch-all already.
 */
export function renamedOptions(options: string[], mapping: (string | null)[], rename: boolean): string[] {
  const k = mapping.indexOf("");
  if (!rename || k < 0 || isCatchAll(options[k])) return options;
  const taken = new Set(options.filter((_, i) => i !== k).map((o) => o.toLowerCase()));
  const name = taken.has(OTHER.toLowerCase()) ? `Any ${OTHER.toLowerCase()}` : OTHER;
  return options.map((o, i) => (i === k ? name : o));
}

/**
 * Answers for an option's dropdown: every answer still trading or settled NO (its price is then 0),
 * most likely first, then by name. Voided answers can't be picked.
 */
export function mappingChoices(e: MarketEvent): EventAnswer[] {
  return e.answers.filter((a) => a.state === "open" || a.state === "no")
    .sort((a, b) => (b.p ?? -1) - (a.p ?? -1) || a.name.localeCompare(b.name));
}
