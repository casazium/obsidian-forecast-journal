import { parseMarketInput } from "./markets";
import { parseOdds, parseProbability } from "./schema";

/**
 * Pure parser for inline forecasts (no Obsidian or CodeMirror imports, so it can be tested in Node).
 *
 *   draft:  `fc 30% Will X happen by June? | polymarket:some-slug | 2027-06-30 | #Politics`
 *           (or odds instead of the percentage: `fc 3:1 …`, `fc 3:1 against …`, `fc +150 …`)
 *   saved:  `fc [[Forecasts/Will X happen by June]]`
 */
export type InlineParse =
  | { kind: "draft"; p: number; question: string; market?: string; resolves?: string; topic?: string }
  | { kind: "saved"; link: string }
  | { kind: "error"; message: string };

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

export function parseInline(raw: string): InlineParse | null {
  if (!FC.test(raw)) return null;
  const body = raw.replace(FC, "").trim();
  const saved = /^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/.exec(body);
  if (saved) return { kind: "saved", link: saved[1].trim() };

  const parts = body.split("|").map((x) => x.trim()).filter(Boolean);
  const first = parts[0] ?? "";
  // Odds first ("3:1", "3:1 against", "+150"), then a percentage.
  const odds = ODDS_HEAD.exec(first);
  const head = odds ? null : /^(\d+(?:\.\d+)?)\s*(%?)\s+(.+)$/.exec(first);
  if (!odds && !head) return { kind: "error", message: "Start with a probability or odds, then the question: `fc 30% Will X happen?` or `fc 3:1 Will X happen?`" };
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
    const topic = part.startsWith("#") ? part.slice(1).trim() : /^topic\s*:/i.test(part) ? part.replace(/^topic\s*:/i, "").trim() : undefined;
    if (isIsoDate(part)) out.resolves = part;
    else if (topic) out.topic = topic;
    else if (typeof parseMarketInput(part) !== "string") out.market = part;
    else return { kind: "error", message: `Didn't understand "${part}". Use a market (kalshi:… / polymarket:… / manifold:… / link), a date (YYYY-MM-DD) or #topic.` };
  }
  return out;
}

