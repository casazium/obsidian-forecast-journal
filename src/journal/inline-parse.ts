import { dayOf } from "./dates";
import { parseMarketInput } from "./markets";
import { levelsFor, parseNumber, quantileProblem } from "./numeric";
import { parseOdds, parseProbability } from "./schema";

/**
 * Pure parser for inline forecasts (no Obsidian or CodeMirror imports, so it can be tested in Node).
 *
 *   draft:  `fc 30% Will X happen by June? | polymarket:some-slug | 2027-06-30 | #Politics`
 *           (or odds instead of the percentage: `fc 3:1 …`, `fc 3:1 against …`, `fc +150 …`)
 *   number: `fc 3.1 / 3.4 / 3.8 What will CPI be in December? | kalshi:KXCPI-26DEC | unit % | step 0.1 | #Econ`
 *   date:   `fc 2027-03-01 / 2027-06-01 / 2027-12-01 When will GPT-6 come out? | polymarket:some-slug | #AI`
 *           (3 points, 10% / median / 90%, or 5 with the 25% and 75% points)
 *   saved:  `fc [[Forecasts/Will X happen by June]]`
 */
export type InlineParse =
  | { kind: "draft"; p: number; question: string; market?: string; resolves?: string; topic?: string }
  | InlineRangeDraft
  | { kind: "saved"; link: string }
  | { kind: "error"; message: string };

/** A number or date forecast written inline. Unit, step and bounds (numbers only) come from the market unless given. */
export interface InlineRangeDraft {
  kind: "range";
  dates: boolean;
  /** The points, ascending: numbers, or day numbers for dates. */
  qs: number[];
  question: string;
  market?: string;
  resolves?: string;
  topic?: string;
  unit?: string;
  step?: number;
  min?: number;
  max?: number;
}

const FC = /^fc\s+/i;
const N = String.raw`(?:\d+(?:\.\d+)?|\.\d+)`;
/**
 * Odds at the start of an inline forecast; group 1 is the odds, group 2 the question. Only the forms that
 * can't be mistaken for a percentage followed by the question: "3:1" (optionally "against") and moneyline
 * "+150". "1 in 4" and "3 to 1" aren't taken here, since `fc 30 in 2027 will X?` means 30%.
 */
const ODDS_HEAD = new RegExp(String.raw`^(${N}\s*:\s*${N}(?:\s+against)?|[+-]\d+(?:\.\d+)?)\s+(.+)$`, "i");

/** A real calendar date in YYYY-MM-DD form (rejects 2027-13-01 and 2027-02-30). */
export function isIsoDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

export function isInlineForecast(raw: string): boolean {
  return FC.test(raw);
}

/** Points at the start: two or more runs without spaces or slashes, joined by "/"; group 2 is the question. */
const POINTS_HEAD = /^([^\s/]+(?:\s*\/\s*[^\s/]+)+)\s+([^\s/].*)$/;
/** Points with nothing after them. */
const POINTS_ONLY = /^[^\s/]+(?:\s*\/\s*[^\s/]+)+$/;
const SETTING = /^(unit|step|min|max)\b\s*:?\s*(.*)$/i;

/** A part that isn't a setting, date, topic or market: what went wrong, for yes/no and range drafts alike. */
const didntUnderstand = (part: string, range: boolean) =>
  `Didn't understand "${part}". Use a market (kalshi:… / polymarket:… / manifold:… / link), a date (YYYY-MM-DD)${range ? ", unit …, step …, min …, max …" : ""} or #topic.`;

/** "#Politics" or "topic: Politics" as the topic; undefined if the part isn't one. */
function topicOf(part: string): string | undefined {
  return part.startsWith("#") ? part.slice(1).trim() : /^topic\s*:/i.test(part) ? part.replace(/^topic\s*:/i, "").trim() : undefined;
}

/**
 * A number or date draft: `points question | parts…`. `today` (a day number) refuses a 10% date before it,
 * as the date form does. With a market, the step comes from it, so equal points aren't refused here.
 */
function parseRange(head: RegExpExecArray, parts: string[], today?: number): InlineRangeDraft | { kind: "error"; message: string } {
  const raw = head[1].split("/").map((x) => x.trim());
  const levels = levelsFor(raw.length);
  if (!levels) return { kind: "error", message: "Give 3 points (10% / median / 90%) or 5 (10% / 25% / median / 75% / 90%), then the question." };
  const dates = isIsoDate(raw[0]);
  const qs: number[] = [];
  for (const x of raw) {
    const v = dates ? (isIsoDate(x) ? dayOf(x) : undefined) : parseNumber(x);
    if (v === undefined) return { kind: "error", message: dates ? `"${x}" isn't a date (YYYY-MM-DD). Give every point as a date, or every point as a number.` : `"${x}" isn't a number.` };
    qs.push(v);
  }
  const out: InlineRangeDraft = { kind: "range", dates, qs, question: head[2].trim() };
  for (const part of parts) {
    const set = SETTING.exec(part);
    const topic = topicOf(part);
    if (set) {
      const key = set[1].toLowerCase() as "unit" | "step" | "min" | "max", val = set[2].trim();
      if (dates) return { kind: "error", message: `Date forecasts don't take a ${key}.` };
      if (key === "unit") { out.unit = val; continue; }
      const n = parseNumber(val);
      if (n === undefined || (key === "step" && n < 0)) return { kind: "error", message: key === "step" ? `The step has to be a number, 0 or more: "${part}".` : `The ${key === "min" ? "lowest" : "highest"} possible value has to be a number: "${part}".` };
      out[key] = n;
    } else if (isIsoDate(part)) out.resolves = part;
    else if (topic) out.topic = topic;
    else if (typeof parseMarketInput(part) !== "string") out.market = part;
    else return { kind: "error", message: didntUnderstand(part, true) };
  }
  if (dates) {
    for (let i = 1; i < qs.length; i++) if (qs[i] < qs[i - 1]) return { kind: "error", message: "Each date has to be on or after the one before: 10% ≤ 50% ≤ 90%." };
    if (today !== undefined && qs[0] < today) return { kind: "error", message: "Your 10% date is in the past. If it has already happened, it isn't a forecast." };
  } else {
    // Without a step of its own, a market's step applies, so check as if there is one (order and bounds still count).
    const problem = quantileProblem(qs, out.step ?? (out.market ? 1 : 0), out.min, out.max);
    if (problem) return { kind: "error", message: problem };
  }
  return out;
}

/**
 * Read an inline forecast's text (without the backticks); null if it isn't one. `today` (a day number)
 * refuses a date draft whose 10% date has passed.
 */
export function parseInline(raw: string, today?: number): InlineParse | null {
  if (!FC.test(raw)) return null;
  const body = raw.replace(FC, "").trim();
  const saved = /^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/.exec(body);
  if (saved) return { kind: "saved", link: saved[1].trim() };

  const parts = body.split("|").map((x) => x.trim()).filter(Boolean);
  const first = parts[0] ?? "";
  const points = POINTS_HEAD.exec(first);
  if (points) return parseRange(points, parts.slice(1), today);
  if (POINTS_ONLY.test(first)) return { kind: "error", message: "Add the question after your points: `fc 3 / 3.5 / 4 What will X be?`" };
  // Odds first ("3:1", "3:1 against", "+150"), then a percentage.
  const odds = ODDS_HEAD.exec(first);
  const head = odds ? null : /^(\d+(?:\.\d+)?)\s*(%?)\s+(.+)$/.exec(first);
  if (!odds && !head) return { kind: "error", message: "Start with a probability or odds, then the question: `fc 30% Will X happen?` or `fc 3:1 Will X happen?`. For a number or date, give your 10% / median / 90% points: `fc 3 / 3.5 / 4 What will X be?`" };
  let p: number | undefined;
  if (odds) p = parseOdds(odds[1]);
  else {
    // "30%" and "30" mean 30%; a bare decimal below 1 ("0.3") is a fraction; "0.5%" is half a percent.
    const asFraction = !head![2] && head![1].includes(".") && Number(head![1]) < 1;
    p = parseProbability(asFraction ? head![1] : `${head![1]}%`);
  }
  if (p === undefined || p <= 0 || p >= 1) return { kind: "error", message: "Probability must be above 0% and below 100%" };
  const out: Extract<InlineParse, { kind: "draft" }> = { kind: "draft", p, question: (odds ? odds[2] : head![3]).trim() };
  for (const part of parts.slice(1)) {
    const topic = topicOf(part);
    if (isIsoDate(part)) out.resolves = part;
    else if (topic) out.topic = topic;
    else if (typeof parseMarketInput(part) !== "string") out.market = part;
    else return { kind: "error", message: didntUnderstand(part, false) };
  }
  return out;
}

