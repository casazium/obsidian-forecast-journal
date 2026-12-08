/**
 * Practice topics: what you can choose to practice on, how each maps to Manifold's topics, Polymarket's tags
 * and Kalshi's series, and which topics a question belongs to. Pure, so it can be tested.
 */

export interface PracticeTopic {
  id: string;
  label: string;
  /** Manifold topic slugs; the first is the one searched. A question with any of them is on this topic. */
  manifold: string[];
  /** Polymarket tag slugs; a search picks one of them. An event with any of them is on this topic. */
  polymarket: string[];
  /** Kalshi's economic series (CPI, jobs, GDP, gas, the Fed) count as this topic. */
  kalshi?: boolean;
}

export const ANY_TOPIC = "any";

export const PRACTICE_TOPICS: readonly PracticeTopic[] = [
  { id: "politics", label: "Politics", manifold: ["politics-default", "us-politics"], polymarket: ["politics"] },
  { id: "world", label: "World affairs", manifold: ["world-default"], polymarket: ["world", "geopolitics"] },
  { id: "economy", label: "Economy and finance", manifold: ["economics-default", "finance", "stocks"], polymarket: ["economy", "finance"], kalshi: true },
  { id: "tech", label: "Technology and AI", manifold: ["technology-default", "ai"], polymarket: ["tech", "ai"] },
  { id: "crypto", label: "Crypto", manifold: ["crypto-speculation"], polymarket: ["crypto"] },
  { id: "science", label: "Science", manifold: ["science-default"], polymarket: ["science"] },
  { id: "sports", label: "Sports", manifold: ["sports-default"], polymarket: ["sports"] },
  { id: "culture", label: "Culture", manifold: ["culture-default"], polymarket: ["pop-culture"] },
];

/** What a number or date practice question can be. */
export type RangeKindFilter = "any" | "number" | "date";

export const RANGE_KINDS: readonly { id: RangeKindFilter; label: string }[] = [
  { id: "any", label: "Numbers and dates" },
  { id: "number", label: "Numbers only" },
  { id: "date", label: "Dates only" },
];

/** What you've chosen to practice on. */
export interface PracticeFilter { topic: string; kind: RangeKindFilter }

export const topicById = (id: unknown): PracticeTopic | undefined => PRACTICE_TOPICS.find((t) => t.id === id);

/** A stored topic choice, or "any" if it isn't one (a hand edit, or a topic since removed). */
export const normalizeTopic = (x: unknown): string => (topicById(x) ? (x as string) : ANY_TOPIC);
export const normalizeKind = (x: unknown): RangeKindFilter => (x === "number" || x === "date" ? x : "any");

/** How a topic reads: "Any topic", a topic's label, or "Other" for answers without one. */
export function topicLabel(id: string | undefined): string {
  if (id === undefined) return "Other";
  if (id === ANY_TOPIC) return "Any topic";
  return topicById(id)?.label ?? "Other";
}

/** Our topics (in list order) that a question's Manifold topic slugs or Polymarket tag slugs belong to. */
export function topicsOf(slugs: unknown, site: "manifold" | "polymarket"): string[] {
  if (!Array.isArray(slugs)) return [];
  const have = new Set(slugs.filter((s): s is string => typeof s === "string").map((s) => s.trim().toLowerCase()));
  return PRACTICE_TOPICS.filter((t) => t[site].some((s) => have.has(s))).map((t) => t.id);
}

/** Polymarket's tag slugs from an event's `tags` ([{ slug }]). */
export function polymarketTagSlugs(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  return tags.map((t) => (t && typeof t === "object" ? (t as { slug?: unknown }).slug : undefined)).filter((s): s is string => typeof s === "string");
}

/**
 * The topics to record for an answer: those the question belongs to, or, when that isn't known, the topic you
 * chose (practicing on Politics, a question found under Politics is a politics question).
 */
export function answerTopics(found: string[], chosen: string): string[] {
  if (found.length) return found;
  return chosen !== ANY_TOPIC && topicById(chosen) ? [chosen] : [];
}

/** A stored record's topics: known topic ids only, each once, in list order. */
export function cleanTopics(x: unknown): string[] {
  if (!Array.isArray(x)) return [];
  const have = new Set(x);
  return PRACTICE_TOPICS.filter((t) => have.has(t.id)).map((t) => t.id);
}

/** Whether number and date practice can use Kalshi for this choice: its series are economic numbers. */
export function kalshiFits(f: PracticeFilter): boolean {
  if (f.kind === "date") return false;
  return f.topic === ANY_TOPIC || !!topicById(f.topic)?.kalshi;
}

/** The Polymarket tag to search for this choice (one of the topic's, picked with `rand`); undefined for any topic. */
export function polymarketTag(topic: string, rand: () => number = Math.random): string | undefined {
  const tags = topicById(topic)?.polymarket ?? [];
  return tags.length ? tags[Math.min(tags.length - 1, Math.floor(rand() * tags.length))] : undefined;
}

/** The Manifold topic slug to search for this choice; undefined for any topic. */
export const manifoldTopic = (topic: string): string | undefined => topicById(topic)?.manifold[0];

/** "Couldn't find …" with what you chose, so you know to try another topic. */
export function notFoundMessage(f: Partial<PracticeFilter>): string {
  const what = [
    f.kind === "number" ? "number" : f.kind === "date" ? "date" : "",
    f.topic && f.topic !== ANY_TOPIC && topicById(f.topic) ? `on ${topicLabel(f.topic)}` : "",
  ];
  const q = ["new", what[0], "practice question", what[1]].filter(Boolean).join(" ");
  const other = what[1] && what[0] ? "another topic or kind" : what[1] ? "another topic" : what[0] ? "another kind" : "";
  return `Couldn't find a ${q}. Try again later${other ? `, or choose ${other}` : ""}.`;
}
