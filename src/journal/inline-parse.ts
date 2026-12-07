import { parseMarketInput } from "./markets";
import { parseProbability } from "./schema";

/**
 * Pure parser for inline forecasts (no Obsidian or CodeMirror imports, so it can be tested in Node).
 *
 *   draft:  `fc 30% Will X happen by June? | polymarket:some-slug | 2027-06-30 | #Politics`
 *   saved:  `fc [[Forecasts/Will X happen by June]]`
 */
export type InlineParse =
  | { kind: "draft"; p: number; question: string; market?: string; resolves?: string; topic?: string }
  | { kind: "saved"; link: string }
  | { kind: "error"; message: string };

const FC = /^fc\s+/i;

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
  const head = /^(\d+(?:\.\d+)?)\s*(%?)\s+(.+)$/.exec(parts[0] ?? "");
  if (!head) return { kind: "error", message: "Start with a probability, then the question: `fc 30% Will X happen?`" };
  // "30%" and "30" mean 30%; a bare decimal below 1 ("0.3") is a fraction; "0.5%" is half a percent.
  const asFraction = !head[2] && head[1].includes(".") && Number(head[1]) < 1;
  const p = parseProbability(asFraction ? head[1] : `${head[1]}%`);
  if (p === undefined || p <= 0 || p >= 1) return { kind: "error", message: "Probability must be above 0% and below 100%" };
  const out: Extract<InlineParse, { kind: "draft" }> = { kind: "draft", p, question: head[3].trim() };
  for (const part of parts.slice(1)) {
    const topic = part.startsWith("#") ? part.slice(1).trim() : /^topic\s*:/i.test(part) ? part.replace(/^topic\s*:/i, "").trim() : undefined;
    if (isIsoDate(part)) out.resolves = part;
    else if (topic) out.topic = topic;
    else if (typeof parseMarketInput(part) !== "string") out.market = part;
    else return { kind: "error", message: `Didn't understand "${part}". Use a market (kalshi:… / polymarket:… / manifold:… / link), a date (YYYY-MM-DD) or #topic.` };
  }
  return out;
}

