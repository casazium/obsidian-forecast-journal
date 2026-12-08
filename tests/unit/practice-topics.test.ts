import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ANY_TOPIC, PRACTICE_TOPICS, RANGE_KINDS, answerTopics, cleanTopics, kalshiFits, manifoldTopic, normalizeKind, normalizeTopic, notFoundMessage,
  polymarketTag, polymarketTagSlugs, topicById, topicLabel, topicsOf,
} from "../../src/journal/practice-topics";

describe("practice topics: the list", () => {
  it("has unique ids and labels, none of them 'any', each with a Manifold topic and a Polymarket tag", () => {
    const ids = PRACTICE_TOPICS.map((t) => t.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(new Set(PRACTICE_TOPICS.map((t) => t.label)).size, ids.length);
    assert.ok(!ids.includes(ANY_TOPIC));
    for (const t of PRACTICE_TOPICS) {
      assert.ok(t.manifold.length > 0 && t.polymarket.length > 0, t.id);
      for (const s of [...t.manifold, ...t.polymarket]) assert.match(s, /^[a-z0-9-]+$/, `${t.id}: ${s}`);
    }
  });

  it("counts Kalshi's series as the economy, and only that", () => {
    assert.deepEqual(PRACTICE_TOPICS.filter((t) => t.kalshi).map((t) => t.id), ["economy"]);
  });

  it("offers numbers and dates, numbers only, and dates only", () => {
    assert.deepEqual(RANGE_KINDS.map((k) => k.id), ["any", "number", "date"]);
  });
});

describe("practice topics: reading a stored choice", () => {
  it("keeps a known topic and kind", () => {
    assert.equal(normalizeTopic("crypto"), "crypto");
    assert.equal(normalizeTopic("any"), "any");
    assert.equal(normalizeKind("number"), "number");
    assert.equal(normalizeKind("date"), "date");
    assert.equal(normalizeKind("any"), "any");
  });

  it("falls back to any for anything else", () => {
    for (const x of [undefined, null, "", "Crypto", "astrology", 5, {}, ["crypto"]]) assert.equal(normalizeTopic(x), "any", String(x));
    for (const x of [undefined, null, "", "Number", "numbers", 1, {}]) assert.equal(normalizeKind(x), "any", String(x));
  });

  it("finds a topic by id only", () => {
    assert.equal(topicById("tech")?.label, "Technology and AI");
    assert.equal(topicById("Technology and AI"), undefined);
    assert.equal(topicById(undefined), undefined);
  });
});

describe("practice topics: labels", () => {
  it("words any topic, a topic, and answers without one", () => {
    assert.equal(topicLabel("any"), "Any topic");
    assert.equal(topicLabel("economy"), "Economy and finance");
    assert.equal(topicLabel(undefined), "Other");
    assert.equal(topicLabel("astrology"), "Other");
  });
});

describe("practice topics: which a question belongs to", () => {
  it("maps Manifold topic slugs to ours, in list order, each once", () => {
    assert.deepEqual(topicsOf(["ai", "technology-default", "openai", "us-politics"], "manifold"), ["politics", "tech"]);
    assert.deepEqual(topicsOf(["finance", "stocks", "crypto-speculation"], "manifold"), ["economy", "crypto"]);
  });

  it("maps Polymarket tag slugs to ours, ignoring case and spaces", () => {
    assert.deepEqual(topicsOf(["fed-rates", "Finance", " economy ", "politics"], "polymarket"), ["politics", "economy"]);
    assert.deepEqual(topicsOf(["geopolitics"], "polymarket"), ["world"]);
  });

  it("doesn't read one site's slugs as the other's", () => {
    assert.deepEqual(topicsOf(["politics-default"], "polymarket"), []);
    assert.deepEqual(topicsOf(["pop-culture"], "manifold"), []);
  });

  it("is empty for slugs it doesn't know, or anything that isn't a list of slugs", () => {
    assert.deepEqual(topicsOf(["memecoins", "s-trump"], "polymarket"), []);
    for (const x of [undefined, null, "politics", 5, { 0: "politics" }]) assert.deepEqual(topicsOf(x, "manifold"), []);
    assert.deepEqual(topicsOf([5, null, { slug: "ai" }, "ai"], "manifold"), ["tech"]);
  });

  it("reads Polymarket's tags as slugs, leaving out tags without one", () => {
    assert.deepEqual(polymarketTagSlugs([{ slug: "crypto", label: "Crypto" }, { label: "No slug" }, null, "politics", { slug: 5 }, { slug: "ai" }]), ["crypto", "ai"]);
    for (const x of [undefined, null, "crypto", {}]) assert.deepEqual(polymarketTagSlugs(x), []);
  });
});

describe("practice topics: what an answer records", () => {
  it("records the question's own topics when it has any", () => {
    assert.deepEqual(answerTopics(["tech", "economy"], "politics"), ["tech", "economy"]);
    assert.deepEqual(answerTopics(["tech"], "any"), ["tech"]);
  });

  it("falls back to the topic chosen, and to none with any topic", () => {
    assert.deepEqual(answerTopics([], "sports"), ["sports"]);
    assert.deepEqual(answerTopics([], "any"), []);
    assert.deepEqual(answerTopics([], "astrology"), []);
  });

  it("reads a stored record's topics: known ids only, each once, in list order", () => {
    assert.deepEqual(cleanTopics(["crypto", "politics", "crypto", "astrology", 5, null]), ["politics", "crypto"]);
    for (const x of [undefined, null, "politics", 5, {}]) assert.deepEqual(cleanTopics(x), []);
    assert.deepEqual(cleanTopics([]), []);
  });
});

describe("practice topics: where to look", () => {
  it("uses Kalshi for numbers on any topic or the economy, never for dates or other topics", () => {
    assert.equal(kalshiFits({ topic: "any", kind: "any" }), true);
    assert.equal(kalshiFits({ topic: "any", kind: "number" }), true);
    assert.equal(kalshiFits({ topic: "economy", kind: "any" }), true);
    assert.equal(kalshiFits({ topic: "economy", kind: "number" }), true);
    assert.equal(kalshiFits({ topic: "any", kind: "date" }), false);
    assert.equal(kalshiFits({ topic: "economy", kind: "date" }), false);
    for (const t of PRACTICE_TOPICS.filter((x) => x.id !== "economy")) assert.equal(kalshiFits({ topic: t.id, kind: "any" }), false, t.id);
  });

  it("searches Polymarket on one of the topic's tags, and on none for any topic", () => {
    assert.equal(polymarketTag("crypto"), "crypto");
    assert.equal(polymarketTag("world", () => 0), "world");
    assert.equal(polymarketTag("world", () => 0.99), "geopolitics");
    assert.equal(polymarketTag("world", () => 1), "geopolitics"); // a random number of 1 stays in range
    assert.equal(polymarketTag("any", () => 0), undefined);
    assert.equal(polymarketTag("astrology", () => 0), undefined);
  });

  it("searches Manifold on the topic's main slug, and on none for any topic", () => {
    assert.equal(manifoldTopic("politics"), "politics-default");
    assert.equal(manifoldTopic("any"), undefined);
    assert.equal(manifoldTopic("astrology"), undefined);
  });
});

describe("practice topics: when nothing is found", () => {
  it("says what was looked for and what to change", () => {
    assert.equal(notFoundMessage({}), "Couldn't find a new practice question. Try again later.");
    assert.equal(notFoundMessage({ topic: "any", kind: "any" }), "Couldn't find a new practice question. Try again later.");
    assert.equal(notFoundMessage({ topic: "sports" }), "Couldn't find a new practice question on Sports. Try again later, or choose another topic.");
    assert.equal(notFoundMessage({ topic: "any", kind: "date" }), "Couldn't find a new date practice question. Try again later, or choose another kind.");
    assert.equal(notFoundMessage({ topic: "crypto", kind: "number" }), "Couldn't find a new number practice question on Crypto. Try again later, or choose another topic or kind.");
  });

  it("ignores a topic it doesn't know", () => {
    assert.equal(notFoundMessage({ topic: "astrology" }), "Couldn't find a new practice question. Try again later.");
  });
});
