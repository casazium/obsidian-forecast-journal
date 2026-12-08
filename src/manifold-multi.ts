import { ManifoldAnswer, ManifoldMarket } from "./api";

/**
 * Manifold multiple-choice questions: each answer's state and probability, read from `GET /v0/slug/{slug}`.
 * Shared by multiple-choice forecasts (journal/markets.ts) and live event cards (event-quote.ts). Pure, so
 * it can be tested without the network.
 */

/** Still trading; resolved YES / NO; or void (cancelled, or resolved to a probability, which can't be scored). */
export type ManifoldAnswerState = "open" | "yes" | "no" | "void";

export interface ManifoldAnswerRead {
  /** The answer's id on Manifold. */
  id: string;
  name: string;
  /** Its probability now (0..1): 1 or 0 once resolved YES or NO, none if void or unpriced. */
  p?: number;
  state: ManifoldAnswerState;
  /** Its place in the question's own order. */
  index?: number;
}

export const isManifoldMulti = (m: ManifoldMarket | null | undefined): boolean => m?.outcomeType === "MULTIPLE_CHOICE";

const prob = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1 ? v : undefined);

/** A resolution as an answer's state: YES, NO, or void for CANCEL and MKT (a probability, not an outcome). */
function stateOf(r: unknown): ManifoldAnswerState | undefined {
  const s = typeof r === "string" ? r.toUpperCase() : "";
  if (s === "YES") return "yes";
  if (s === "NO") return "no";
  if (s === "CANCEL" || s === "MKT") return "void";
  return undefined;
}

/**
 * The answers of a multiple-choice question. An answer resolved on its own uses that. Otherwise, once the
 * question resolves: the answer it names wins and the rest lose; cancelled, split between answers
 * (CHOOSE_MULTIPLE) or resolved to probabilities (MKT), every answer is void. A resolution naming no answer
 * here leaves them open rather than guess. Answers without an id are left out.
 */
export function manifoldAnswers(m: ManifoldMarket): ManifoldAnswerRead[] {
  const raw = (Array.isArray(m.answers) ? m.answers : []).filter((a): a is ManifoldAnswer & { id: string } => typeof a?.id === "string" && a.id !== "");
  const ids = new Set(raw.map((a) => a.id));
  const r = typeof m.resolution === "string" ? m.resolution : "";
  const winner = m.isResolved && ids.has(r) ? r : undefined;
  const allVoid = m.isResolved && !winner && ["CANCEL", "MKT", "CHOOSE_MULTIPLE"].includes(r.toUpperCase());
  return raw.map((a) => {
    const own = stateOf(a.resolution);
    const state: ManifoldAnswerState = own ?? (winner ? (a.id === winner ? "yes" : "no") : allVoid ? "void" : "open");
    const p = state === "yes" ? 1 : state === "no" ? 0 : state === "void" ? undefined : prob(a.probability);
    const text = typeof a.text === "string" ? a.text.trim() : "";
    return {
      id: a.id,
      name: text || a.id,
      state,
      ...(p !== undefined ? { p } : {}),
      ...(typeof a.index === "number" && Number.isFinite(a.index) ? { index: a.index } : {}),
    };
  });
}

